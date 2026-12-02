import { expect } from "bun:test";
import { generateAgentKeyPair } from "@instatickit/agent-protocol";
import { instanceSecrets } from "@instatickit/db";
import { quietLogger } from "@instatickit/operations/testing";
import { encryptionContext } from "@instatickit/security";
import type { CreateHostResponse, CreateProjectResponse, OperationDto, ProjectDto } from "@instatickit/shared";
import { and, eq } from "drizzle-orm";
import { runAgentLoop } from "../../agent/src/agent";
import { factsOptions, type ExecutorDeps } from "../../agent/src/executor";
import { InstaticKitClient, enrollAgent } from "../../agent/src/instatickit-client";
import { collectFacts } from "../../agent/src/inspect";
import { FakeDocker } from "../../agent/test/fake-docker";
import { deps } from "../../agent/test/helpers";
import { hostPreflightHandler } from "../../worker/src/handlers/host-preflight";
import { instanceHandlers } from "../../worker/src/handlers/instances";
import { instaticKitDomainHandlers } from "../../worker/src/handlers/instatickit-domains";
import { createWorker } from "../../worker/src/worker";
import { ORIGIN, OWNER, TEST_SECRET_BOX, db, makeApp, type TestClient } from "./harness";

const running: (() => Promise<void>)[] = [];

/** Stops every worker and agent started by system(). Call from afterEach. */
export async function stopSystems() {
  while (running.length) await running.pop()!();
}

/**
 * The whole system in one process: API, worker and agent, with only Docker
 * faked. The agent can be stopped and started again to simulate a host that
 * drops off; its journal and route table survive, as they would on disk.
 */
/** The server's address in tests: every default site hostname resolves to it. */
export const TEST_SERVER_IP = "203.0.113.10";

export async function system(options: { docker?: FakeDocker; agent?: Partial<ExecutorDeps>; dns?: Map<string, string[] | Error> } = {}) {
  // The agent's DNS for custom domains: default hostnames point at the server; tests add
  // their own names, or an Error to simulate a failing lookup.
  const dns = options.dns ?? new Map<string, string[] | Error>();
  const resolveHost = async (hostname: string) => {
    const answer = dns.get(hostname);
    if (answer instanceof Error) throw answer;
    return answer ?? (hostname.endsWith(".sites.test") ? [TEST_SERVER_IP] : []);
  };
  const docker = options.docker ?? new FakeDocker();
  const harness = makeApp();
  const fetchViaApp = (url: string, init: RequestInit) => Promise.resolve(harness.app.request(url, init));
  const owner = harness.client();
  await owner.post("/api/v1/setup", OWNER);
  await owner.patch("/api/v1/workspace", { baseDomain: "sites.test" });

  const { host, enrollment } = (await (await owner.post("/api/v1/hosts", { name: "vps-1" })).json()) as CreateHostResponse;
  const keys = generateAgentKeyPair();
  const executor = deps(docker, { resolveHost, ...options.agent });
  await enrollAgent({ fetch: fetchViaApp, baseUrl: ORIGIN, token: enrollment.token, keys, facts: await collectFacts(docker, factsOptions(executor)) });

  const client = new InstaticKitClient({ baseUrl: ORIGIN, hostId: host.id, privateKeyPem: keys.privateKeyPem, fetch: fetchViaApp });
  let agent: { abort: AbortController; loop: Promise<void> } | null = null;

  const startAgent = () => {
    if (agent) return;
    const abort = new AbortController();
    const loop = runAgentLoop({ client, executor, log: quietLogger(), signal: abort.signal, longPollMs: 100, heartbeatMs: 2000 });
    agent = { abort, loop };
  };
  const stopAgent = async () => {
    if (!agent) return;
    agent.abort.abort();
    await agent.loop;
    agent = null;
  };

  const worker = createWorker({
    db,
    log: quietLogger(),
    workerId: "e2e-worker",
    pollMs: 20,
    handlers: [
      hostPreflightHandler(db),
      ...instanceHandlers({ db, secretBox: TEST_SECRET_BOX, edgeTls: { mode: "internal" }, healthWaitMs: 500, certificateWaitMs: 0 }),
      ...instaticKitDomainHandlers({ db, edgeTls: { mode: "internal" }, certificateWaitMs: 0 }),
    ],
  });

  startAgent();
  worker.start();
  running.push(async () => {
    await worker.stop(500);
    await stopAgent();
  });
  return { ...harness, owner, docker, hostId: host.id, startAgent, stopAgent, dns };
}

export type System = Awaited<ReturnType<typeof system>>;

export async function settle(owner: TestClient, operationId: string, timeoutMs = 30_000): Promise<OperationDto> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const operation = (await (await owner.get(`/api/v1/operations/${operationId}`)).json()) as OperationDto;
    if (["succeeded", "failed", "needs_attention", "cancelled"].includes(operation.status)) return operation;
    await Bun.sleep(100);
  }
  throw new Error(`operation ${operationId} did not finish`);
}

export async function createSite(ctx: System, name: string, version = "v0.0.21") {
  const response = await ctx.owner.post("/api/v1/projects", { name, hostId: ctx.hostId, instaticVersion: version });
  expect(response.status).toBe(202);
  const created = (await response.json()) as CreateProjectResponse;
  return { ...created, operation: await settle(ctx.owner, created.operationId) };
}

export async function project(owner: TestClient, id: string) {
  return (await (await owner.get(`/api/v1/projects/${id}`)).json()) as ProjectDto;
}

export async function decryptedKey(instanceId: string) {
  const [row] = await db
    .select()
    .from(instanceSecrets)
    .where(and(eq(instanceSecrets.instanceId, instanceId), eq(instanceSecrets.secretName, "INSTATIC_SECRET_KEY")));
  return TEST_SECRET_BOX.open(
    { value: row!.encryptedValue, keyVersion: row!.keyVersion },
    encryptionContext.instanceSecret(instanceId, "INSTATIC_SECRET_KEY"),
  );
}
