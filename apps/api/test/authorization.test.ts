import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { activityEvents, type Db } from "@instatickit/db";
import type { MeResponse, Role } from "@instatickit/shared";
import { PUBLIC_API_ROUTES } from "../src/app";
import {
  ORIGIN,
  OWNER,
  db,
  makeApp,
  resetSchema,
  seedMember,
  seedProject,
  seedWorkspace,
  truncateAll,
  type TestClient,
} from "./harness";

beforeAll(resetSchema);
beforeEach(truncateAll);

async function setup() {
  const harness = makeApp();
  const owner = harness.client();
  const response = await owner.post("/api/v1/setup", OWNER);
  const me = (await response.json()) as MeResponse;
  return { ...harness, owner, workspaceId: me.workspace.id };
}

async function signedInAs(client: TestClient, workspaceId: string, role: Role) {
  const { user, password } = await seedMember(workspaceId, role, `${role}@example.com`);
  await client.post("/api/v1/auth/login", { email: user.email, password });
  return client;
}

describe("unauthenticated access", () => {
  test("every API route outside the public allowlist returns 401", async () => {
    const { app, client } = await setup();
    const routes = app.routes.filter(
      (route) => route.path.startsWith("/api/v1") && route.method !== "ALL",
    );
    expect(routes.length).toBeGreaterThanOrEqual(9);

    const anonymous = client();
    for (const route of routes) {
      if (PUBLIC_API_ROUTES.has(`${route.method} ${route.path}`)) continue;
      const path = route.path.replace(/:\w+/g, "00000000-0000-0000-0000-000000000000");
      const response = await anonymous.request(route.method, path, route.method === "GET" ? undefined : {});
      expect([route.path, response.status]).toEqual([route.path, 401]);
    }
  });

  test("an unknown API path does not reveal itself without a session", async () => {
    const { client } = await setup();
    expect((await client().get("/api/v1/does-not-exist")).status).toBe(401);
  });

  test("a forged session cookie is rejected", async () => {
    const { client } = await setup();
    const forged = client();
    forged.cookie = "forged-value";
    expect((await forged.get("/api/v1/projects")).status).toBe(401);
  });
});

describe("roles", () => {
  test.each<[Role, number]>([
    ["admin", 200],
    ["developer", 403],
    ["viewer", 403],
  ])("%s updating the workspace gets %d", async (role, expected) => {
    const { client, workspaceId } = await setup();
    const member = await signedInAs(client(), workspaceId, role);
    const response = await member.patch("/api/v1/workspace", { name: "Renamed" });
    expect(response.status).toBe(expected);
  });

  test("a viewer can read projects and members", async () => {
    const { client, workspaceId } = await setup();
    const viewer = await signedInAs(client(), workspaceId, "viewer");
    expect((await viewer.get("/api/v1/projects")).status).toBe(200);
    expect((await viewer.get("/api/v1/members")).status).toBe(200);
  });

  test("clearing the base domain works and is audited with field names only", async () => {
    const { owner } = await setup();
    const response = await owner.patch("/api/v1/workspace", { baseDomain: null });
    expect(await response.json()).toMatchObject({ baseDomain: null });
    const events = await db.select().from(activityEvents);
    expect(events.at(-1)?.metadataJson).toEqual({ fields: ["baseDomain"] });
  });
});

describe("workspace isolation", () => {
  test("projects from another workspace are invisible", async () => {
    const { owner, workspaceId } = await setup();
    const other = await seedWorkspace("other-studio");
    const mine = await seedProject(workspaceId, "mine");
    const theirs = await seedProject(other.id, "theirs");

    const list = (await (await owner.get("/api/v1/projects")).json()) as { items: { id: string }[] };
    expect(list.items.map((project) => project.id)).toEqual([mine.id]);

    expect((await owner.get(`/api/v1/projects/${mine.id}`)).status).toBe(200);
    expect((await owner.get(`/api/v1/projects/${theirs.id}`)).status).toBe(404);
  });

  test("members from another workspace are invisible", async () => {
    const { owner } = await setup();
    const other = await seedWorkspace("other-studio");
    await seedMember(other.id, "owner", "outsider@example.com");

    const list = await (await owner.get("/api/v1/members")).text();
    expect(list).not.toContain("outsider@example.com");
  });

  test("a malformed project ID is a 404, not a server error", async () => {
    const { owner } = await setup();
    expect((await owner.get("/api/v1/projects/not-a-uuid")).status).toBe(404);
  });
});

describe("CSRF", () => {
  test("rejects mutations from another origin even with a valid session", async () => {
    const { owner } = await setup();
    const response = await owner.request("PATCH", "/api/v1/workspace", { name: "Hijacked" }, {
      origin: "https://evil.example",
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "CSRF_REJECTED" } });
  });

  test("rejects mutations with no origin", async () => {
    const { app } = await setup();
    const response = await app.request("/api/v1/auth/login", { method: "POST", body: "{}" });
    expect(response.status).toBe(403);
  });

  test("accepts the configured origin", async () => {
    const { owner } = await setup();
    const response = await owner.request("PATCH", "/api/v1/workspace", { name: "Fine" }, { origin: ORIGIN });
    expect(response.status).toBe(200);
  });
});

/** Drizzle wraps driver errors; the database's own message is on `cause`. */
async function rejectionCause(query: PromiseLike<unknown>): Promise<string> {
  try {
    await query;
  } catch (error) {
    return String((error as { cause?: unknown }).cause ?? error);
  }
  throw new Error("expected the query to be rejected");
}

describe("activity log", () => {
  async function seededEvent() {
    await setup();
    expect(await db.select().from(activityEvents)).toHaveLength(1);
  }

  test("rejects UPDATE", async () => {
    await seededEvent();
    expect(await rejectionCause(db.update(activityEvents).set({ summary: "tampered" }))).toContain("append-only");
  });

  test("rejects DELETE", async () => {
    await seededEvent();
    expect(await rejectionCause(db.delete(activityEvents))).toContain("append-only");
    expect(await db.select().from(activityEvents)).toHaveLength(1);
  });
});

test("oversized bodies are rejected", async () => {
  const { client } = makeApp();
  const response = await client().post("/api/v1/setup", { ...OWNER, name: "x".repeat(70_000) });
  expect(response.status).toBe(400);
});

test("responses carry a restrictive CSP and deny framing", async () => {
  const response = await makeApp().client().get("/api/v1/setup/status");
  const csp = response.headers.get("content-security-policy");
  expect(csp).toContain("default-src 'self'");
  expect(csp).toContain("frame-ancestors 'none'");
});

export type { Db };
