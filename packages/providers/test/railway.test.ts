import { describe, expect, test } from "bun:test";
import { ProviderError, RailwayClient, railwayHasRoom } from "../src/index";
import { FakeRailway } from "./fake-railway";

const client = (railway: FakeRailway, token = railway.token) => new RailwayClient(token, { fetch: railway.fetch as typeof fetch });
const kindOf = (promise: Promise<unknown>) => promise.then(() => "resolved", (error: unknown) => (error instanceof ProviderError ? error.kind : `other: ${String(error)}`));

describe("Railway client", () => {
  test("reads the token's workspace, plan and limits", async () => {
    const railway = new FakeRailway();
    const workspace = await client(railway).workspace();
    expect(workspace).toMatchObject({ id: "ws_test", plan: "FREE", projectCount: 0, limits: { projects: 1, maxBackups: 0, customDomains: 0 } });
    expect(railwayHasRoom(workspace)).toBe(true);
  });

  test("a rejected token is an auth failure, so callers stop instead of retrying", async () => {
    expect(await kindOf(client(new FakeRailway(), "revoked").workspace())).toBe("auth_failed");
  });

  test("Railway's errors map to kinds that say whether retrying helps", async () => {
    const railway = new FakeRailway();
    const c = client(railway);
    const ws = await c.workspace();
    await c.createProject("one", ws.id);
    // FREE allows one project: a plan limit is a conflict, not something to retry.
    expect(await kindOf(c.createProject("two", ws.id))).toBe("conflict");
    expect(railwayHasRoom(await c.workspace())).toBe(false);

    railway.projectLimit = 0;
    railway.projectRateLimitMs = 30_000;
    expect(await kindOf(c.createProject("three", ws.id))).toBe("rate_limited");
    expect(await kindOf(c.deploymentStatus("dep_missing"))).toBe("not_found");
  });

  test("on FREE every service update must keep the service sleeping", async () => {
    const railway = new FakeRailway();
    const c = client(railway);
    const { projectId, environmentId } = await c.createProject("site", (await c.workspace()).id);
    const serviceId = await c.createService(projectId, environmentId, "instatic");
    expect(await kindOf(c.updateService(serviceId, environmentId, { image: "ghcr.io/corebunch/instatic:0.0.21", sleep: false }))).toBe("invalid_request");
    await c.updateService(serviceId, environmentId, { image: "ghcr.io/corebunch/instatic:0.0.21", healthcheckPath: "/health", replicas: 1, sleep: true });
    expect(railway.service(serviceId)).toMatchObject({ image: "ghcr.io/corebunch/instatic:0.0.21", healthcheckPath: "/health", replicas: 1, sleep: true });
  });

  test("a request Railway refuses as invalid is not retried", async () => {
    const c = client(new FakeRailway());
    expect(await kindOf(c.createProject("x".repeat(33), (await c.workspace()).id))).toBe("invalid_request");
  });

  test("unreachable Railway is transient", async () => {
    const offline = new RailwayClient("t", { fetch: (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch });
    expect(await kindOf(offline.workspace())).toBe("transient");
  });
});
