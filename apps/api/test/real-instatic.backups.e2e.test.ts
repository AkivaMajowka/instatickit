import { afterAll, describe, expect, test } from "bun:test";
import { MANAGED_LABELS, generateAgentKeyPair } from "@instatickit/agent-protocol";
import { quietLogger } from "@instatickit/operations/testing";
import type { BackupDto, CreateBackupResponse, CreateHostResponse, CreateProjectResponse, ListResponse, OperationDto, ProjectDto } from "@instatickit/shared";
import { tmpdir } from "node:os";
import { runAgentLoop } from "../../agent/src/agent";
import { createDockerClient } from "../../agent/src/docker";
import { EdgeController, EdgeStateStore } from "../../agent/src/edge";
import { InstaticKitClient, enrollAgent } from "../../agent/src/instatickit-client";
import { collectFacts } from "../../agent/src/inspect";
import { CommandJournal } from "../../agent/src/journal";
import { hostPreflightHandler } from "../../worker/src/handlers/host-preflight";
import { instanceHandlers } from "../../worker/src/handlers/instances";
import { createWorker } from "../../worker/src/worker";
import { ORIGIN, OWNER, TEST_SECRET_BOX, db, makeApp, resetSchema, type TestClient } from "./harness";

/**
 * Roadmap step 7 acceptance (spec M4), on real Docker and the real published
 * Instatic image (amd64 only, so this runs in CI):
 *
 *   E2E_REAL_INSTATIC=1 TEST_DOCKER_SOCKET=/var/run/docker.sock bun test apps/api/test/real-instatic.backups.e2e.test.ts
 *
 * A site is set up, backed up, then loses its database and an upload. The
 * restore must bring back both, with the same key, through the real helper
 * containers and Instatic's own SQLite snapshot.
 */
const socket = process.env.TEST_DOCKER_SOCKET;
const enabled = process.env.E2E_REAL_INSTATIC === "1" && Boolean(socket);
const PORTS = { httpPort: 18080, httpsPort: 18443, probeHostPort: 18099, probeAddress: "127.0.0.1:18099" };

describe.skipIf(!enabled)("real backups and restore (E2E_REAL_INSTATIC=1)", () => {
  const docker = createDockerClient(socket ?? "");
  const agentAbort = new AbortController();
  let agentLoop: Promise<void> | undefined;
  let worker: ReturnType<typeof createWorker> | undefined;
  let owner: TestClient;

  afterAll(async () => {
    await worker?.stop(1000);
    agentAbort.abort();
    await agentLoop;
    const label = `${MANAGED_LABELS.managed}=true`;
    for (const container of await docker.listContainers({ all: true, label })) await docker.removeContainer(container.Id);
    for (const network of await docker.listNetworks(label)) await docker.removeNetwork(network.Name).catch(() => {});
    for (const volume of await docker.listVolumes(label)) await docker.removeVolume(volume.Name).catch(() => {});
  });

  async function settle(operationId: string, timeoutMs = 600_000): Promise<OperationDto> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const operation = (await (await owner.get(`/api/v1/operations/${operationId}`)).json()) as OperationDto;
      if (["succeeded", "failed", "needs_attention", "cancelled"].includes(operation.status)) return operation;
      await Bun.sleep(1000);
    }
    throw new Error(`operation ${operationId} did not finish`);
  }

  async function site(hostname: string, path: string, options: { cookie?: string; method?: string; json?: unknown } = {}) {
    const args = ["curl", "-sk", "-D", "-", "--resolve", `${hostname}:${PORTS.httpsPort}:127.0.0.1`, "-X", options.method ?? "GET"];
    if (options.cookie) args.push("-H", `Cookie: ${options.cookie}`);
    if (options.json !== undefined) {
      args.push("-H", "Content-Type: application/json", "-H", `Origin: https://${hostname}`, "--data", JSON.stringify(options.json));
    }
    args.push(`https://${hostname}:${PORTS.httpsPort}${path}`);
    const output = await new Response(Bun.spawn(args, { stdout: "pipe" }).stdout).text();
    const [head = "", ...rest] = output.split("\r\n\r\n");
    return { status: Number(head.split(" ")[1]), headers: head, body: rest.join("\r\n\r\n") };
  }

  async function project(id: string) {
    return (await (await owner.get(`/api/v1/projects/${id}`)).json()) as ProjectDto;
  }

  test("back up a set-up site, lose its database and an upload, restore both", async () => {
    await resetSchema();
    const harness = makeApp();
    const fetchViaApp = (url: string, init: RequestInit) => Promise.resolve(harness.app.request(url, init));
    owner = harness.client();
    await owner.post("/api/v1/setup", OWNER);
    await owner.patch("/api/v1/workspace", { baseDomain: "sites.test" });

    const { host, enrollment } = (await (await owner.post("/api/v1/hosts", { name: "ci-runner" })).json()) as CreateHostResponse;
    const keys = generateAgentKeyPair();
    await enrollAgent({ fetch: fetchViaApp, baseUrl: ORIGIN, token: enrollment.token, keys, facts: await collectFacts(docker) });
    agentLoop = runAgentLoop({
      client: new InstaticKitClient({ baseUrl: ORIGIN, hostId: host.id, privateKeyPem: keys.privateKeyPem, fetch: fetchViaApp }),
      executor: {
        docker,
        journal: CommandJournal.inMemory(),
        edge: new EdgeController(docker, await EdgeStateStore.open(`${tmpdir()}/instatickit-backups-${crypto.randomUUID()}`), PORTS),
      },
      log: quietLogger(),
      signal: agentAbort.signal,
      longPollMs: 1000,
    });
    worker = createWorker({
      db,
      log: quietLogger(),
      workerId: "ci-worker-backups",
      handlers: [hostPreflightHandler(db), ...instanceHandlers({ db, secretBox: TEST_SECRET_BOX, edgeTls: { mode: "internal" } })],
    });
    worker.start();

    // A real site, set up through Instatic's own first-run setup, then opened.
    const created = (await (await owner.post("/api/v1/projects", { name: "Alpha", hostId: host.id, instaticVersion: "0.0.21" })).json()) as CreateProjectResponse;
    expect((await settle(created.operationId)).status).toBe("succeeded");
    const alpha = await project(created.project.id);
    const id = alpha.instance!.id;
    const hostname = alpha.instance!.hostname!;
    const app = `instatickit-${id}-app`;
    const { url } = (await (await owner.get(`/api/v1/instances/${id}/claim-link`)).json()) as { url: string };
    const claimed = await site(hostname, new URL(url).pathname + new URL(url).search);
    const cookie = /set-cookie: (__instatickit_claim=[^;]+)/i.exec(claimed.headers)![1]!;
    const setup = await site(hostname, "/admin/api/cms/setup", {
      cookie,
      method: "POST",
      json: { siteName: "Alpha", email: "owner@alpha.test", password: "a-long-test-password-123" },
    });
    expect([200, 201]).toContain(setup.status);
    const release = (await (await owner.post(`/api/v1/instances/${id}/setup-complete`)).json()) as { operationId: string };
    expect((await settle(release.operationId)).status).toBe("succeeded");
    const needsSetup = async () => JSON.parse((await site(hostname, "/admin/api/cms/setup/status")).body).needsSetup as boolean;
    expect(await needsSetup()).toBe(false);
    expect((await docker.exec(app, ["sh", "-c", "echo persisted > /app/uploads/e2e-marker.txt"])).exitCode).toBe(0);
    const key = (await docker.exec(app, ["sh", "-c", "printenv INSTATIC_SECRET_KEY"])).output.trim();

    // Back up while the site serves.
    const backup = (await (await owner.post(`/api/v1/instances/${id}/backups`)).json()) as CreateBackupResponse;
    const backedUp = await settle(backup.operationId);
    if (backedUp.status !== "succeeded") console.log(JSON.stringify(backedUp, null, 2));
    expect(backedUp.status).toBe("succeeded");
    const listed = (await (await owner.get(`/api/v1/instances/${id}/backups`)).json()) as ListResponse<BackupDto>;
    expect(listed.items[0]).toMatchObject({ id: backup.backup.id, status: "available", restorable: true });
    expect(listed.items[0]!.sizeBytes).toBeGreaterThan(0);
    // The snapshot file was cleaned out of the live data volume.
    expect((await docker.exec(app, ["sh", "-c", "ls -A /app/data"])).output).not.toContain(".instatickit-snapshot");

    // Disaster: the upload and the whole database are gone. Instatic boots fresh, wanting setup again.
    await docker.exec(app, ["sh", "-c", "rm -f /app/uploads/e2e-marker.txt /app/data/cms.db /app/data/cms.db-wal /app/data/cms.db-shm"]);
    const restart = (await (await owner.post(`/api/v1/instances/${id}/restart`)).json()) as { operationId: string };
    expect((await settle(restart.operationId)).status).toBe("succeeded");
    expect(await needsSetup()).toBe(true);

    // Restore.
    const restore = await owner.post(`/api/v1/backups/${backup.backup.id}/restore`, { confirmSlug: "alpha" });
    expect(restore.status).toBe(202);
    const restored = await settle(((await restore.json()) as { operationId: string }).operationId);
    if (restored.status !== "succeeded") console.log(JSON.stringify(restored, null, 2));
    expect(restored.status).toBe("succeeded");

    expect(await needsSetup()).toBe(false);
    expect((await docker.exec(app, ["cat", "/app/uploads/e2e-marker.txt"])).output.trim()).toBe("persisted");
    expect((await docker.exec(app, ["sh", "-c", "printenv INSTATIC_SECRET_KEY"])).output.trim()).toBe(key);
    expect((await site(hostname, "/health")).status).toBe(200);
    expect((await project(alpha.id)).instance).toMatchObject({ status: "running", health: "healthy" });
    // Restored files belong to the site's user, so Instatic can keep writing them.
    expect((await docker.exec(app, ["sh", "-c", "stat -c %U /app/data/cms.db /app/uploads/e2e-marker.txt"])).output.trim().split("\n")).toEqual(["bun", "bun"]);

    // The state just before the restore (the empty, fresh database) was kept too.
    const after = (await (await owner.get(`/api/v1/instances/${id}/backups`)).json()) as ListResponse<BackupDto>;
    expect(after.items.find((item) => item.trigger === "pre_restore")).toMatchObject({ status: "available" });
    // No helper containers are left behind.
    expect(await docker.inspectContainer(`instatickit-${id}-helper`)).toBeNull();
  }, 1_500_000);
});
