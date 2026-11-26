import { describe, expect, test } from "bun:test";
import { ProviderError, RenderClient } from "../src/index";
import { FakeRender } from "./fake-render";

const client = (render: FakeRender, key = render.apiKey) => new RenderClient(key, { fetch: render.fetch as typeof fetch });
const kindOf = (promise: Promise<unknown>) => promise.then(() => "resolved", (error: unknown) => (error instanceof ProviderError ? error.kind : `other: ${String(error)}`));
const input = (ownerId: string, name = "alpha-0b6f8f9e") => ({
  ownerId,
  name,
  imagePath: "ghcr.io/corebunch/instatic:0.0.21",
  env: { PORT: "10000" },
  plan: "starter",
  region: "oregon",
  healthCheckPath: "/health",
  disk: { name: "storage", mountPath: "/app/storage", sizeGB: 1 },
});

describe("Render client", () => {
  test("lists the workspaces a key reaches; a rejected key is an auth failure", async () => {
    const render = new FakeRender();
    expect(await client(render).owners()).toEqual([{ id: "tea_test", name: "Test team", type: "team" }]);
    expect(await kindOf(client(render, "rnd_revoked").owners())).toBe("auth_failed");
  });

  test("creates a service with a disk that starts deploying, and finds it again by name", async () => {
    const render = new FakeRender();
    const c = client(render);
    const service = await c.createService(input("tea_test"));
    expect(service).toMatchObject({ name: "alpha-0b6f8f9e", url: "https://alpha-0b6f8f9e.onrender.com", suspended: false, imagePath: "ghcr.io/corebunch/instatic:0.0.21" });
    expect(service.diskId).toBeTruthy();
    expect((await c.latestDeploy(service.id))?.status).toBe("created");
    expect((await c.findService("tea_test", "alpha-0b6f8f9e"))?.id).toBe(service.id);
    expect(await c.findService("tea_test", "other")).toBeNull();
  });

  test("errors map to kinds that say whether retrying helps", async () => {
    const render = new FakeRender();
    const c = client(render);
    await c.createService(input("tea_test"));
    expect(await kindOf(c.createService(input("tea_test")))).toBe("conflict");
    expect(await kindOf(c.createService(input("tea_someone_else", "x")))).toBe("auth_failed");
    expect(await kindOf(c.createService({ ...input("tea_test", "free-one"), plan: "free" }))).toBe("invalid_request");
    expect(await c.getService("srv-missing")).toBeNull();
    expect(await kindOf(c.restart("srv-missing"))).toBe("not_found");
  });

  test("unreachable Render is transient", async () => {
    const offline = new RenderClient("k", { fetch: (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch });
    expect(await kindOf(offline.owners())).toBe("transient");
  });
});
