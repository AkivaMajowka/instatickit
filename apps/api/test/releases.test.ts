import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { InstaticKitUpdateResponse, InstaticReleasesResponse, ListResponse, OperationSummaryDto } from "@instatickit/shared";
import { operations } from "@instatickit/db";
import { compareVersions, isNewer } from "../src/routes/releases";
import { instaticKitVersion } from "../src/version";
import { OWNER, db, makeApp, resetSchema, truncateAll } from "./harness";

beforeAll(resetSchema);
beforeEach(truncateAll);

const github = (rows: unknown[]) => {
  const calls: string[] = [];
  const fetcher = (async (url: string) => {
    calls.push(String(url));
    return new Response(JSON.stringify(rows), { status: 200 });
  }) as unknown as typeof fetch;
  return { fetcher, calls };
};

async function signedIn(releasesFetch: typeof fetch) {
  const app = makeApp({ releasesFetch });
  const owner = app.client();
  await owner.post("/api/v1/setup", OWNER);
  return { app, owner };
}

describe("Instatic releases", () => {
  test("versions compare numerically", () => {
    expect(compareVersions("0.0.9", "0.0.10")).toBeLessThan(0);
    expect(compareVersions("0.1.0", "0.0.21")).toBeGreaterThan(0);
    expect(compareVersions("1.2.3", "1.2.3")).toBe(0);
  });

  test("published releases newest first, without drafts or prereleases, cached between requests", async () => {
    const { fetcher, calls } = github([
      { tag_name: "v0.0.20", published_at: "2026-09-13T21:00:03Z", html_url: "https://example.test/20", draft: false, prerelease: false },
      { tag_name: "v0.0.22-beta", published_at: "2026-11-01T00:00:00Z", html_url: "https://example.test/beta", draft: false, prerelease: true },
      { tag_name: "v0.0.21", published_at: "2026-10-12T17:53:45Z", html_url: "https://example.test/21", draft: false, prerelease: false },
      { tag_name: "v0.0.23", published_at: "2026-11-10T00:00:00Z", html_url: "https://example.test/23", draft: true, prerelease: false },
    ]);
    const { owner } = await signedIn(fetcher);
    const body = (await (await owner.get("/api/v1/instatic/releases")).json()) as InstaticReleasesResponse;
    expect(body.latest).toBe("0.0.21");
    expect(body.items.map((item) => item.version)).toEqual(["0.0.21", "0.0.20"]);
    expect(body.error).toBeNull();
    await owner.get("/api/v1/instatic/releases");
    expect(calls).toHaveLength(1);
  });

  test("GitHub being unreachable gives an empty list and a message, not an error", async () => {
    const { owner } = await signedIn((async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch);
    const response = await owner.get("/api/v1/instatic/releases");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ items: [], latest: null, error: expect.stringContaining("GitHub") });
  });

  test("needs a signed-in user", async () => {
    const { app } = await signedIn(github([]).fetcher);
    expect((await app.client().get("/api/v1/instatic/releases")).status).toBe(401);
  });
});

describe("InstaticKit update", () => {
  const release = (version: string) => ({ tag_name: `v${version}`, published_at: "2026-12-10T00:00:00Z", html_url: `https://example.test/${version}`, draft: false, prerelease: false });
  const { version: current } = instaticKitVersion();

  test("a release is newer than its own pre-releases and than older versions only", () => {
    expect(isNewer("0.2.0", "0.1.1")).toBe(true);
    expect(isNewer("0.1.10", "0.1.9")).toBe(true);
    expect(isNewer("0.1.1", "0.1.1")).toBe(false);
    expect(isNewer("0.1.0", "0.1.1")).toBe(false);
    expect(isNewer("0.2.0", "0.2.0-rc.1")).toBe(true);
    expect(isNewer("0.1.9", "0.2.0-rc.1")).toBe(false);
  });

  test("says when a newer InstaticKit is out, from InstaticKit's own repository", async () => {
    const { fetcher, calls } = github([release(current), release("99.0.0")]);
    const { owner } = await signedIn(fetcher);
    const body = (await (await owner.get("/api/v1/instatickit/update")).json()) as InstaticKitUpdateResponse;
    expect(body).toMatchObject({ current, available: true, latest: { version: "99.0.0", url: "https://example.test/99.0.0" }, error: null });
    expect(calls).toEqual(["https://api.github.com/repos/AkivaMajowka/instatickit/releases?per_page=30"]);
  });

  test("the newest release is not an update", async () => {
    const { owner } = await signedIn(github([release(current)]).fetcher);
    expect(await (await owner.get("/api/v1/instatickit/update")).json()).toMatchObject({ available: false, latest: { version: current } });
  });

  test("GitHub being unreachable is not an update either", async () => {
    const { owner } = await signedIn((async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch);
    const response = await owner.get("/api/v1/instatickit/update");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ available: false, latest: null, error: expect.stringContaining("InstaticKit") });
  });

  test("needs a signed-in user", async () => {
    const { app } = await signedIn(github([]).fetcher);
    expect((await app.client().get("/api/v1/instatickit/update")).status).toBe(401);
  });
});

describe("operations in progress", () => {
  test("?active=true lists only queued and running operations", async () => {
    const { owner } = await signedIn(github([]).fetcher);
    const me = (await (await owner.get("/api/v1/me")).json()) as { workspace: { id: string } };
    await db.insert(operations).values([
      { workspaceId: me.workspace.id, providerId: "docker", operationType: "host.preflight", idempotencyKey: "a", status: "running" },
      { workspaceId: me.workspace.id, providerId: "docker", operationType: "host.preflight", idempotencyKey: "b", status: "succeeded" },
      { workspaceId: me.workspace.id, providerId: "docker", operationType: "host.preflight", idempotencyKey: "c", status: "queued" },
    ]);
    const active = (await (await owner.get("/api/v1/operations?active=true")).json()) as ListResponse<OperationSummaryDto>;
    expect(active.items.map((item) => item.status).sort()).toEqual(["queued", "running"]);
  });
});
