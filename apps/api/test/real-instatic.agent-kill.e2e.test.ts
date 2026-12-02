import { afterAll, describe, expect, test } from "bun:test";
import { MANAGED_LABELS } from "@instatickit/agent-protocol";
import { agentCommands, operationSteps, operations } from "@instatickit/db";
import { quietLogger } from "@instatickit/operations/testing";
import type { CreateHostResponse, CreateProjectResponse, OperationDto, ProjectDto } from "@instatickit/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDockerClient } from "../../agent/src/docker";
import { hostPreflightHandler } from "../../worker/src/handlers/host-preflight";
import { instanceHandlers } from "../../worker/src/handlers/instances";
import { createWorker } from "../../worker/src/worker";
import { OWNER, TEST_SECRET_BOX, db, makeApp, resetSchema, type TestClient } from "./harness";

/**
 * Roadmap step 6: the real agent process is killed (SIGKILL, no shutdown) in
 * the middle of creating a site on real Docker, then started again. The
 * operation must finish, with exactly one of each resource and a healthy site.
 *
 *   E2E_REAL_INSTATIC=1 TEST_DOCKER_SOCKET=/var/run/docker.sock bun test apps/api/test/real-instatic.agent-kill.e2e.test.ts
 *
 * The agent runs as a separate process, as in production, talking to InstaticKit
 * over HTTP and keeping its key and command journal on disk.
 */
const socket = process.env.TEST_DOCKER_SOCKET;
const enabled = process.env.E2E_REAL_INSTATIC === "1" && Boolean(socket);
const PORTS = { http: 18080, https: 18443, probe: 18099 };
const AGENT_ENTRY = join(import.meta.dir, "../../agent/src/index.ts");

describe.skipIf(!enabled)("real agent killed mid-operation (E2E_REAL_INSTATIC=1)", () => {
  const docker = createDockerClient(socket ?? "");
  let server: ReturnType<typeof Bun.serve> | undefined;
  let worker: ReturnType<typeof createWorker> | undefined;
  let agent: ReturnType<typeof Bun.spawn> | undefined;
  let owner: TestClient;
  let stateDir = "";

  afterAll(async () => {
    agent?.kill("SIGTERM");
    await agent?.exited;
    await worker?.stop(1000);
    server?.stop(true);
    const label = `${MANAGED_LABELS.managed}=true`;
    for (const container of await docker.listContainers({ all: true, label })) await docker.removeContainer(container.Id);
    for (const network of await docker.listNetworks(label)) await docker.removeNetwork(network.Name).catch(() => {});
    for (const volume of await docker.listVolumes(label)) await docker.removeVolume(volume.Name).catch(() => {});
  });

  function agentEnv(instaticKitUrl: string) {
    return {
      ...process.env,
      AGENT_STATE_DIR: stateDir,
      DOCKER_SOCKET: socket!,
      INSTATICKIT_URL: instaticKitUrl,
      EDGE_TLS: "internal",
      EDGE_HTTP_PORT: String(PORTS.http),
      EDGE_HTTPS_PORT: String(PORTS.https),
      EDGE_PROBE_PORT: String(PORTS.probe),
    };
  }

  function startAgent(instaticKitUrl: string) {
    return Bun.spawn([process.execPath, AGENT_ENTRY, "run"], { env: agentEnv(instaticKitUrl), stdout: "ignore", stderr: "inherit" });
  }

  async function waitFor<T>(label: string, read: () => Promise<T | undefined | null | false>, timeoutMs = 600_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await read();
      if (value) return value;
      await Bun.sleep(200);
    }
    throw new Error(`Timed out waiting for ${label}`);
  }

  async function settle(operationId: string): Promise<OperationDto> {
    return waitFor("the operation to finish", async () => {
      const operation = (await (await owner.get(`/api/v1/operations/${operationId}`)).json()) as OperationDto;
      return ["succeeded", "failed", "needs_attention", "cancelled"].includes(operation.status) ? operation : undefined;
    });
  }

  async function stepStatus(operationId: string, key: string) {
    const [step] = await db
      .select()
      .from(operationSteps)
      .where(and(eq(operationSteps.operationId, operationId), eq(operationSteps.stepKey, key)));
    return step;
  }

  test("a SIGKILLed agent, restarted, finishes the site without duplicates", async () => {
    await resetSchema();
    const harness = makeApp();
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: harness.app.fetch });
    const instaticKitUrl = `http://127.0.0.1:${server.port}`;
    owner = harness.client();
    await owner.post("/api/v1/setup", OWNER);
    await owner.patch("/api/v1/workspace", { baseDomain: "sites.test" });
    stateDir = await mkdtemp(join(tmpdir(), "instatickit-agent-kill-"));

    // Enroll a real agent process, exactly as a host operator would.
    const { host, enrollment } = (await (await owner.post("/api/v1/hosts", { name: "ci-runner" })).json()) as CreateHostResponse;
    const enroll = Bun.spawn([process.execPath, AGENT_ENTRY, "enroll", "--token", enrollment.token], { env: agentEnv(instaticKitUrl), stdout: "pipe", stderr: "pipe" });
    expect(await enroll.exited).toBe(0);

    worker = createWorker({
      db,
      log: quietLogger(),
      workerId: "ci-worker-agent-kill",
      handlers: [hostPreflightHandler(db), ...instanceHandlers({ db, secretBox: TEST_SECRET_BOX, edgeTls: { mode: "internal" } })],
    });
    worker.start();
    agent = startAgent(instaticKitUrl);

    const response = await owner.post("/api/v1/projects", { name: "Alpha", hostId: host.id, instaticVersion: "0.0.21" });
    expect(response.status).toBe(202);
    const { operationId, project: created } = (await response.json()) as CreateProjectResponse;

    // Partway through, kill the agent outright: no signal handler, no cleanup.
    await waitFor("the network step", async () => (await stepStatus(operationId, "network"))?.status === "succeeded");
    agent.kill("SIGKILL");
    expect(await agent.exited).not.toBe(0);

    // Whatever the dead agent held, or had yet to claim, sits until its deadline.
    // Bring the deadline forward rather than wait it out.
    await waitFor("an undelivered command", async () => {
      const pending = await db
        .select()
        .from(agentCommands)
        .where(and(eq(agentCommands.operationId, operationId), inArray(agentCommands.status, ["queued", "claimed"])));
      return pending.length > 0;
    }, 60_000);
    const [before] = await db.select({ attempt: operations.attempt }).from(operations).where(eq(operations.id, operationId));
    await db
      .update(agentCommands)
      .set({ notAfter: sql`now() - interval '1 second'`, leaseExpiresAt: sql`now() - interval '1 second'` })
      .where(and(eq(agentCommands.operationId, operationId), inArray(agentCommands.status, ["queued", "claimed"])));
    // Requeued: either waiting in the queue, or already picked up again for its next attempt
    // (the retry delay can be shorter than this poll, so "queued" alone can be missed).
    await waitFor("the operation to be requeued", async () => {
      const [row] = await db.select().from(operations).where(eq(operations.id, operationId));
      return row && (row.status === "queued" || row.attempt > before!.attempt) ? row : undefined;
    }, 60_000);

    // The agent comes back with the same identity and journal, and the operation resumes.
    agent = startAgent(instaticKitUrl);
    await db.update(operations).set({ runAfter: sql`now()` }).where(eq(operations.id, operationId));
    const finished = await settle(operationId);
    if (finished.status !== "succeeded") console.log(JSON.stringify(finished, null, 2));
    expect(finished.status).toBe("succeeded");

    const project = (await (await owner.get(`/api/v1/projects/${created.id}`)).json()) as ProjectDto;
    const id = project.instance!.id;
    expect(project.instance).toMatchObject({ status: "awaiting_setup", health: "healthy" });
    // Exactly one of each resource for the site; nothing left over from the first attempt.
    const byInstance = `${MANAGED_LABELS.instance}=${id}`;
    expect((await docker.listContainers({ all: true, label: byInstance })).length).toBe(1);
    expect((await docker.listNetworks(byInstance)).length).toBe(1);
    expect((await docker.listVolumes(byInstance)).map((volume) => volume.Name).sort()).toEqual([`instatickit-${id}-data`, `instatickit-${id}-uploads`]);
    expect((await docker.inspectContainer(`instatickit-${id}-app`))?.State?.Running).toBe(true);
    // Steps finished before the kill were not repeated.
    expect((await stepStatus(operationId, "network"))?.attempt).toBe(1);
    expect((await stepStatus(operationId, "preflight"))?.attempt).toBe(1);

    // Routed and gated through the real edge proxy.
    const probe = await fetch(`http://127.0.0.1:${PORTS.probe}/health`, { headers: { Host: project.instance!.hostname! } });
    expect(probe.status).toBe(200);
  }, 1_500_000);
});
