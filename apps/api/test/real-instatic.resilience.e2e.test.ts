import { afterAll, describe, expect, test } from "bun:test";
import { MANAGED_LABELS, generateAgentKeyPair } from "@instatickit/agent-protocol";
import { quietLogger } from "@instatickit/operations/testing";
import type { CreateHostResponse, CreateProjectResponse, OperationDto, ProjectDto } from "@instatickit/shared";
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
 * Roadmap step 6, on real Docker and the real published Instatic image (amd64
 * only, so this runs in CI):
 *
 *   E2E_REAL_INSTATIC=1 TEST_DOCKER_SOCKET=/var/run/docker.sock bun test apps/api/test/real-instatic.resilience.e2e.test.ts
 *
 * The fake-Docker suite proves the failure handling; this proves it against
 * the real engine, with a real registry pull that fails.
 */
const socket = process.env.TEST_DOCKER_SOCKET;
const enabled = process.env.E2E_REAL_INSTATIC === "1" && Boolean(socket);
const PORTS = { httpPort: 18080, httpsPort: 18443, probeHostPort: 18099, probeAddress: "127.0.0.1:18099" };
/** A release tag that is not published, so the pull fails at the registry. */
const MISSING_RELEASE = "0.0.0-does-not-exist";

describe.skipIf(!enabled)("real Docker failure handling (E2E_REAL_INSTATIC=1)", () => {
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

  async function site(hostname: string, path: string, options: { cookie?: string } = {}) {
    const args = ["curl", "-sk", "-D", "-", "--resolve", `${hostname}:${PORTS.httpsPort}:127.0.0.1`];
    if (options.cookie) args.push("-H", `Cookie: ${options.cookie}`);
    args.push(`https://${hostname}:${PORTS.httpsPort}${path}`);
    const output = await new Response(Bun.spawn(args, { stdout: "pipe" }).stdout).text();
    const [head = "", ...rest] = output.split("\r\n\r\n");
    return { status: Number(head.split(" ")[1]), headers: head, body: rest.join("\r\n\r\n") };
  }

  async function project(id: string) {
    return (await (await owner.get(`/api/v1/projects/${id}`)).json()) as ProjectDto;
  }

  test("an update whose release cannot be pulled leaves the running site untouched", async () => {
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
        edge: new EdgeController(docker, await EdgeStateStore.open(`${tmpdir()}/instatickit-resilience-${crypto.randomUUID()}`), PORTS),
      },
      log: quietLogger(),
      signal: agentAbort.signal,
      longPollMs: 1000,
    });
    worker = createWorker({
      db,
      log: quietLogger(),
      workerId: "ci-worker-resilience",
      handlers: [hostPreflightHandler(db), ...instanceHandlers({ db, secretBox: TEST_SECRET_BOX, edgeTls: { mode: "internal" } })],
    });
    worker.start();

    // A running site: created, set up, and open to visitors.
    const response = await owner.post("/api/v1/projects", { name: "Alpha", hostId: host.id, instaticVersion: "0.0.21" });
    const created = (await response.json()) as CreateProjectResponse;
    expect((await settle(created.operationId)).status).toBe("succeeded");
    const alpha = await project(created.project.id);
    const instanceId = alpha.instance!.id;
    const hostname = alpha.instance!.hostname!;
    const containerName = `instatickit-${instanceId}-app`;
    const before = await docker.inspectContainer(containerName);
    expect(before).not.toBeNull();
    const release = (await (await owner.post(`/api/v1/instances/${instanceId}/setup-complete`)).json()) as { operationId: string };
    expect((await settle(release.operationId)).status).toBe("succeeded");
    expect((await site(hostname, "/health")).status).toBe(200);

    // The update names a release that does not exist: the pull fails at the registry.
    const deploy = (await (await owner.post(`/api/v1/instances/${instanceId}/deploy`, { instaticVersion: MISSING_RELEASE })).json()) as {
      operationId: string;
    };
    const failed = await settle(deploy.operationId);
    expect(failed.status).toBe("failed");
    expect(failed.errorCode).not.toBeNull();

    // The old container never stopped: same container, still running, still serving.
    const after = await docker.inspectContainer(containerName);
    expect(after?.Id).toBe(before!.Id);
    expect(after?.State?.Running).toBe(true);
    expect((await site(hostname, "/health")).status).toBe(200);
    expect((await project(alpha.id)).instance).toMatchObject({ instaticVersion: "0.0.21", status: "running", health: "healthy" });
    expect((await docker.listVolumes(`${MANAGED_LABELS.instance}=${instanceId}`)).map((volume) => volume.Name).sort()).toEqual([
      `instatickit-${instanceId}-data`,
      `instatickit-${instanceId}-uploads`,
    ]);
  }, 1_500_000);
});
