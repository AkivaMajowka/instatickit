import { afterAll, describe, expect, test } from "bun:test";
import { MANAGED_LABELS, generateAgentKeyPair } from "@instatickit/agent-protocol";
import { instanceStorage } from "@instatickit/db";
import { quietLogger } from "@instatickit/operations/testing";
import type { CreateHostResponse, CreateProjectResponse, OperationDto, ProjectDto } from "@instatickit/shared";
import { eq } from "drizzle-orm";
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
 * The Milestone 1 acceptance test, against real Docker and the real published
 * Instatic image. Instatic is amd64-only, so this runs in CI on amd64 runners:
 *
 *   E2E_REAL_INSTATIC=1 TEST_DOCKER_SOCKET=/var/run/docker.sock bun test apps/api/test/real-instatic.e2e.test.ts
 *
 * It uses Instatic's own first-run setup endpoints to prove the site works
 * through the edge proxy. That is test-only: InstaticKit itself never calls them.
 */
const socket = process.env.TEST_DOCKER_SOCKET;
const enabled = process.env.E2E_REAL_INSTATIC === "1" && Boolean(socket);
const PORTS = { httpPort: 18080, httpsPort: 18443, probeHostPort: 18099, probeAddress: "127.0.0.1:18099" };

describe.skipIf(!enabled)("real Instatic on real Docker (E2E_REAL_INSTATIC=1)", () => {
  const docker = createDockerClient(socket ?? "");
  const agentAbort = new AbortController();
  let agentLoop: Promise<void> | undefined;
  let worker: ReturnType<typeof createWorker> | undefined;
  let owner: TestClient;
  let hostId: string;

  afterAll(async () => {
    await worker?.stop(1000);
    agentAbort.abort();
    await agentLoop;
    // Leave the runner clean: everything InstaticKit created carries the label.
    const label = `${MANAGED_LABELS.managed}=true`;
    for (const container of await docker.listContainers({ all: true, label })) await docker.removeContainer(container.Id);
    for (const network of await docker.listNetworks(label)) await docker.removeNetwork(network.Name).catch(() => {});
    for (const volume of await docker.listVolumes(label)) await docker.removeVolume(volume.Name).catch(() => {});
  });

  async function settle(operationId: string, timeoutMs = 600_000): Promise<OperationDto> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const operation = (await (await owner.get(`/api/v1/operations/${operationId}`)).json()) as OperationDto;
      if (["succeeded", "failed", "needs_attention", "cancelled"].includes(operation.status)) {
        if (operation.status !== "succeeded") console.log(JSON.stringify(operation, null, 2));
        return operation;
      }
      await Bun.sleep(1000);
    }
    throw new Error(`operation ${operationId} did not finish`);
  }

  /** HTTPS through the real edge proxy, with the site's hostname resolved to this machine. */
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

  /**
   * The edge proxy's plain-HTTP probe listener. Used for hostnames with no
   * route: over HTTPS those fail at the TLS handshake (no certificate), so
   * there is no HTTP status to check.
   */
  async function probe(hostname: string) {
    const response = await fetch(`http://${PORTS.probeAddress}/health`, { headers: { Host: hostname } });
    await response.arrayBuffer();
    return response.status;
  }

  async function project(id: string) {
    return (await (await owner.get(`/api/v1/projects/${id}`)).json()) as ProjectDto;
  }

  async function claimCookie(instanceId: string, hostname: string) {
    const { url } = (await (await owner.get(`/api/v1/instances/${instanceId}/claim-link`)).json()) as { url: string };
    const claimed = await site(hostname, new URL(url).pathname + new URL(url).search);
    expect(claimed.status).toBe(302);
    return /set-cookie: (__instatickit_claim=[^;]+)/i.exec(claimed.headers)![1]!;
  }

  test("two isolated sites: create, set up, upgrade, survive InstaticKit stopping, delete", async () => {
    await resetSchema();
    const harness = makeApp();
    const fetchViaApp = (url: string, init: RequestInit) => Promise.resolve(harness.app.request(url, init));
    owner = harness.client();
    await owner.post("/api/v1/setup", OWNER);
    await owner.patch("/api/v1/workspace", { baseDomain: "sites.test" });

    const { host, enrollment } = (await (await owner.post("/api/v1/hosts", { name: "ci-runner" })).json()) as CreateHostResponse;
    hostId = host.id;
    const keys = generateAgentKeyPair();
    await enrollAgent({ fetch: fetchViaApp, baseUrl: ORIGIN, token: enrollment.token, keys, facts: await collectFacts(docker) });

    agentLoop = runAgentLoop({
      client: new InstaticKitClient({ baseUrl: ORIGIN, hostId, privateKeyPem: keys.privateKeyPem, fetch: fetchViaApp }),
      executor: {
        docker,
        journal: CommandJournal.inMemory(),
        edge: new EdgeController(docker, await EdgeStateStore.open(`${tmpdir()}/instatickit-e2e-${crypto.randomUUID()}`), PORTS),
      },
      log: quietLogger(),
      signal: agentAbort.signal,
      longPollMs: 1000,
    });
    worker = createWorker({
      db,
      log: quietLogger(),
      workerId: "ci-worker",
      handlers: [hostPreflightHandler(db), ...instanceHandlers({ db, secretBox: TEST_SECRET_BOX, edgeTls: { mode: "internal" } })],
    });
    worker.start();

    // --- Create two sites. Alpha starts on an older release so its update is a real upgrade.
    const create = async (name: string, version: string) => {
      const response = await owner.post("/api/v1/projects", { name, hostId, instaticVersion: version });
      expect(response.status).toBe(202);
      const created = (await response.json()) as CreateProjectResponse;
      expect((await settle(created.operationId)).status).toBe("succeeded");
      return (await project(created.project.id)) as ProjectDto & { instance: NonNullable<ProjectDto["instance"]> };
    };
    const alpha = await create("Alpha", "0.0.20");
    const beta = await create("Beta", "0.0.21");
    expect(alpha.instance).toMatchObject({ status: "awaiting_setup", health: "healthy", setupState: "gated" });
    expect(beta.instance).toMatchObject({ status: "awaiting_setup", health: "healthy" });
    const [ha, hb] = [alpha.instance.hostname!, beta.instance.hostname!];
    const [ia, ib] = [alpha.instance.id, beta.instance.id];

    // --- The gate: strangers get the holding page, the owner gets Instatic.
    expect((await site(ha, "/admin")).status).toBe(403);
    expect((await site(ha, "/admin/api/cms/setup/status")).status).toBe(403);
    const cookieA = await claimCookie(ia, ha);
    const status = await site(ha, "/admin/api/cms/setup/status", { cookie: cookieA });
    expect(status.status).toBe(200);
    expect(JSON.parse(status.body)).toMatchObject({ needsSetup: true });

    // Instatic's own first-run setup, through the edge proxy. This also proves PUBLIC_ORIGIN is right:
    // Instatic rejects mutations whose Origin does not match it.
    const setup = await site(ha, "/admin/api/cms/setup", {
      cookie: cookieA,
      method: "POST",
      json: { siteName: "Alpha", email: "owner@alpha.test", password: "a-long-test-password-123" },
    });
    expect([200, 201]).toContain(setup.status);
    expect(JSON.parse((await site(ha, "/admin/api/cms/setup/status", { cookie: cookieA })).body)).toMatchObject({ needsSetup: false });

    // An upload-directory marker, to check persistence of the second volume.
    const marker = await docker.exec(`instatickit-${ia}-app`, ["sh", "-c", "echo persisted > /app/uploads/e2e-marker.txt"]);
    expect(marker.exitCode).toBe(0);

    // --- Isolation: Alpha cannot reach Beta's container, and has none of Beta's storage.
    const reach = await docker.exec(`instatickit-${ia}-app`, [
      "bun",
      "-e",
      `await fetch("http://instatickit-${ib}-app:3001/health", { signal: AbortSignal.timeout(3000) }).then(() => process.exit(0), () => process.exit(7))`,
    ]);
    expect(reach.exitCode).toBe(7);
    const mounts = await docker.exec(`instatickit-${ia}-app`, ["sh", "-c", "cat /proc/mounts"]);
    expect(mounts.output).not.toContain(ib);
    const keyA = (await docker.exec(`instatickit-${ia}-app`, ["sh", "-c", "printenv INSTATIC_SECRET_KEY"])).output.trim();
    const keyB = (await docker.exec(`instatickit-${ib}-app`, ["sh", "-c", "printenv INSTATIC_SECRET_KEY"])).output.trim();
    expect(keyA).toHaveLength(44);
    expect(keyA).not.toBe(keyB);

    // --- Finish setup: the gate comes down for everyone.
    const release = (await (await owner.post(`/api/v1/instances/${ia}/setup-complete`)).json()) as { operationId: string };
    expect((await settle(release.operationId)).status).toBe("succeeded");
    expect((await site(ha, "/health")).status).toBe(200);

    // --- Upgrade Alpha 0.0.20 -> 0.0.21: new container, same volumes, same key, migrations run forward.
    const deploy = (await (await owner.post(`/api/v1/instances/${ia}/deploy`, { instaticVersion: "0.0.21" })).json()) as { operationId: string };
    const upgraded = await settle(deploy.operationId);
    expect(upgraded.status).toBe("succeeded");
    expect((await project(alpha.id)).instance).toMatchObject({ instaticVersion: "0.0.21", status: "running", health: "healthy" });
    expect(JSON.parse((await site(ha, "/admin/api/cms/setup/status")).body)).toMatchObject({ needsSetup: false });
    expect((await docker.exec(`instatickit-${ia}-app`, ["cat", "/app/uploads/e2e-marker.txt"])).output.trim()).toBe("persisted");
    expect((await docker.exec(`instatickit-${ia}-app`, ["sh", "-c", "printenv INSTATIC_SECRET_KEY"])).output.trim()).toBe(keyA);

    // --- Delete Beta, keeping its data: container and route go, volumes and key stay.
    const removal = (await (await owner.post(`/api/v1/projects/${beta.id}/delete`, {})).json()) as { operationIds: string[] };
    expect((await settle(removal.operationIds[0]!)).status).toBe("succeeded");
    expect(await docker.inspectContainer(`instatickit-${ib}-app`)).toBeNull();
    const kept = await docker.listVolumes(`${MANAGED_LABELS.instance}=${ib}`);
    expect(kept.map((volume) => volume.Name).sort()).toEqual([`instatickit-${ib}-data`, `instatickit-${ib}-uploads`]);
    const storage = await db.select().from(instanceStorage).where(eq(instanceStorage.instanceId, ib));
    expect(storage.every((row) => row.state === "retained")).toBe(true);
    expect(await probe(hb)).toBe(404);
    expect(await probe(ha)).toBe(200);

    // --- InstaticKit goes away entirely: worker and agent stop. Alpha keeps serving.
    await worker.stop(1000);
    agentAbort.abort();
    await agentLoop;
    expect((await site(ha, "/health")).status).toBe(200);
    expect((await site(ha, "/")).status).toBeLessThan(500);
    expect(JSON.parse((await site(ha, "/admin/api/cms/setup/status")).body)).toMatchObject({ needsSetup: false });
  }, 1_500_000);
});
