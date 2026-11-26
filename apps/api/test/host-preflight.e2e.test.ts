import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { generateAgentKeyPair } from "@instatickit/agent-protocol";
import { operations } from "@instatickit/db";
import { quietLogger } from "@instatickit/operations/testing";
import type { CreateHostResponse, HostDto, ListResponse } from "@instatickit/shared";
import { eq } from "drizzle-orm";
import { runAgentLoop } from "../../agent/src/agent";
import { InstaticKitClient, enrollAgent } from "../../agent/src/instatickit-client";
import { collectFacts } from "../../agent/src/inspect";
import { FakeDocker } from "../../agent/test/fake-docker";
import { deps } from "../../agent/test/helpers";
import { hostPreflightHandler } from "../../worker/src/handlers/host-preflight";
import { createWorker } from "../../worker/src/worker";
import { ORIGIN, OWNER, db, makeApp, resetSchema, truncateAll } from "./harness";

beforeAll(resetSchema);
beforeEach(truncateAll);

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function waitFor<T>(read: () => Promise<T | undefined>, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(50);
  }
  throw new Error("condition not met in time");
}

/**
 * Every component in one process: the API (via app.request), the worker, and
 * the agent loop over a fake Docker. Nothing is mocked between them.
 */
async function runPreflightThroughEverything(docker: FakeDocker) {
  const { app, client } = makeApp();
  const fetchViaApp = (url: string, init: RequestInit) => Promise.resolve(app.request(url, init));
  const owner = client();
  await owner.post("/api/v1/setup", OWNER);

  const { host, enrollment } = (await (await owner.post("/api/v1/hosts", { name: "vps-1" })).json()) as CreateHostResponse;

  const keys = generateAgentKeyPair();
  await enrollAgent({ fetch: fetchViaApp, baseUrl: ORIGIN, token: enrollment.token, keys, facts: await collectFacts(docker) });

  const agentAbort = new AbortController();
  const agentLoop = runAgentLoop({
    client: new InstaticKitClient({ baseUrl: ORIGIN, hostId: host.id, privateKeyPem: keys.privateKeyPem, fetch: fetchViaApp }),
    executor: deps(docker),
    log: quietLogger(),
    signal: agentAbort.signal,
    longPollMs: 300,
    heartbeatMs: 1000,
  });
  cleanups.push(async () => {
    agentAbort.abort();
    await agentLoop;
  });

  const worker = createWorker({ db, log: quietLogger(), workerId: "e2e-worker", handlers: [hostPreflightHandler(db)], pollMs: 20 });
  worker.start();
  cleanups.push(() => worker.stop(500));

  const response = await owner.post(`/api/v1/hosts/${host.id}/test`, { instaticVersion: "v0.0.21" });
  expect(response.status).toBe(202);
  const { operationId } = (await response.json()) as { operationId: string };

  const operation = await waitFor(async () => {
    const [row] = await db.select().from(operations).where(eq(operations.id, operationId));
    return row && ["succeeded", "failed", "needs_attention"].includes(row.status) ? row : undefined;
  });
  const list = (await (await owner.get("/api/v1/hosts")).json()) as ListResponse<HostDto>;
  return { operation, host: list.items[0]! };
}

test("an amd64 host passes the check end to end", async () => {
  const { operation, host } = await runPreflightThroughEverything(new FakeDocker());
  expect(operation.status).toBe("succeeded");
  expect(host).toMatchObject({ status: "online", connected: true, architecture: "amd64" });
  expect(host.lastPreflight?.ok).toBe(true);
  expect(host.lastPreflight?.imagePlatforms).toEqual(["linux/amd64"]);
});

test("an arm64 host is reported as unable to run the amd64-only release", async () => {
  const docker = new FakeDocker();
  docker.arch = "arm64";
  const { operation, host } = await runPreflightThroughEverything(docker);

  // The check ran successfully; its finding is that the host cannot run this version.
  expect(operation.status).toBe("succeeded");
  expect(host.architecture).toBe("arm64");
  expect(host.lastPreflight?.ok).toBe(false);
  const platform = host.lastPreflight?.checks.find((check) => check.key === "image_platform");
  expect(platform?.status).toBe("fail");
  expect(platform?.message).toContain("linux/arm64");
});

test("a host whose Docker is down produces a retrying operation, not a false pass", async () => {
  const docker = new FakeDocker();
  const { app, client } = makeApp();
  const fetchViaApp = (url: string, init: RequestInit) => Promise.resolve(app.request(url, init));
  const owner = client();
  await owner.post("/api/v1/setup", OWNER);
  const { host, enrollment } = (await (await owner.post("/api/v1/hosts", { name: "vps-1" })).json()) as CreateHostResponse;
  const keys = generateAgentKeyPair();
  await enrollAgent({ fetch: fetchViaApp, baseUrl: ORIGIN, token: enrollment.token, keys, facts: await collectFacts(docker) });
  const agentClient = new InstaticKitClient({ baseUrl: ORIGIN, hostId: host.id, privateKeyPem: keys.privateKeyPem, fetch: fetchViaApp });

  docker.available = false;
  const agentAbort = new AbortController();
  const agentLoop = runAgentLoop({
    client: agentClient,
    executor: deps(docker),
    log: quietLogger(),
    signal: agentAbort.signal,
    longPollMs: 300,
    heartbeatMs: 1000,
    maxBackoffMs: 100,
  });
  cleanups.push(async () => {
    agentAbort.abort();
    await agentLoop;
  });
  const worker = createWorker({ db, log: quietLogger(), workerId: "e2e-worker", handlers: [hostPreflightHandler(db)], pollMs: 20, backoffMs: () => 60_000 });
  worker.start();
  cleanups.push(() => worker.stop(500));

  const { operationId } = (await (await owner.post(`/api/v1/hosts/${host.id}/test`)).json()) as { operationId: string };
  const operation = await waitFor(async () => {
    const [row] = await db.select().from(operations).where(eq(operations.id, operationId));
    return row?.status === "queued" && row.attempt === 1 ? row : undefined;
  });
  // Re-queued for a later attempt with the agent's reason, rather than marked as passed.
  expect(operation.status).toBe("queued");
  const list = (await (await owner.get("/api/v1/hosts")).json()) as ListResponse<HostDto>;
  expect(list.items[0]?.lastPreflight).toBeNull();
});
