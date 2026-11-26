import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { activityEvents, sessions, users, workspaceMembers, workspaces } from "@instatickit/db";
import type { MeResponse } from "@instatickit/shared";
import { eq } from "drizzle-orm";
import { OWNER, db, makeApp, resetSchema, truncateAll } from "./harness";

beforeAll(resetSchema);
beforeEach(truncateAll);

describe("first-run setup", () => {
  test("reports that setup is needed on a fresh install", async () => {
    const response = await makeApp().client().get("/api/v1/setup/status");
    expect(await response.json()).toEqual({ needsSetup: true });
  });

  test("creates the owner, workspace, membership, session, and audit event", async () => {
    const client = makeApp().client();
    const response = await client.post("/api/v1/setup", { ...OWNER, baseDomain: "Sites.Example.com" });

    expect(response.status).toBe(201);
    const me = (await response.json()) as MeResponse;
    expect(me.user.email).toBe(OWNER.email);
    expect(me.role).toBe("owner");
    expect(me.workspace).toMatchObject({
      name: OWNER.workspaceName,
      slug: "northstar-studio",
      baseDomain: "sites.example.com",
    });

    expect(await db.select().from(workspaces)).toHaveLength(1);
    const [member] = await db.select().from(workspaceMembers);
    expect(member?.role).toBe("owner");
    const [event] = await db.select().from(activityEvents);
    expect(event?.eventType).toBe("workspace.created");

    expect((await client.get("/api/v1/me")).status).toBe(200);
    expect(await (await client.get("/api/v1/setup/status")).json()).toEqual({ needsSetup: false });
  });

  test("hashes the password with argon2id", async () => {
    await makeApp().client().post("/api/v1/setup", OWNER);
    const [user] = await db.select().from(users);
    expect(user?.passwordHash).toStartWith("$argon2id$");
  });

  test("cannot be repeated", async () => {
    const { client } = makeApp();
    await client().post("/api/v1/setup", OWNER);
    const response = await client().post("/api/v1/setup", { ...OWNER, email: "evil@example.com" });
    expect(response.status).toBe(409);
    expect(await db.select().from(users)).toHaveLength(1);
  });

  test("concurrent requests produce exactly one owner", async () => {
    const { client } = makeApp();
    const responses = await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        client().post("/api/v1/setup", { ...OWNER, email: `owner${index}@example.com` }),
      ),
    );
    expect(responses.map((response) => response.status).sort()).toEqual([201, 409, 409, 409, 409]);
    expect(await db.select().from(users)).toHaveLength(1);
    expect(await db.select().from(workspaces)).toHaveLength(1);
  });

  test("requires the setup code, so a stranger cannot claim a fresh install", async () => {
    const { client } = makeApp();
    for (const setupToken of ["wrong-code", `${OWNER.setupToken} `.repeat(2)]) {
      const response = await client().post("/api/v1/setup", { ...OWNER, setupToken });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { fields: { setupToken: expect.any(String) } } });
    }
    const { setupToken: _omitted, ...withoutCode } = OWNER;
    expect((await client().post("/api/v1/setup", withoutCode)).status).toBe(400);
    expect(await db.select().from(users)).toHaveLength(0);
  });

  test("validates input and reports fields", async () => {
    const response = await makeApp().client().post("/api/v1/setup", { ...OWNER, password: "short" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: "VALIDATION_FAILED", fields: { password: expect.any(String) } },
    });
  });

  test("rejects malformed JSON", async () => {
    const { app } = makeApp();
    const response = await app.request("/api/v1/setup", {
      method: "POST",
      headers: { origin: "http://studio.test", "content-type": "application/json" },
      body: "{",
    });
    expect(response.status).toBe(400);
  });
});

describe("sessions", () => {
  const credentials = { email: OWNER.email, password: OWNER.password };

  test("cookie is HttpOnly and SameSite=Lax, and Secure only on https", async () => {
    const http = await makeApp().client().post("/api/v1/setup", OWNER);
    const httpCookie = http.headers.get("set-cookie")!;
    expect(httpCookie).toContain("HttpOnly");
    expect(httpCookie).toContain("SameSite=Lax");
    expect(httpCookie).not.toContain("Secure");

    const secureApp = makeApp({ publicOrigin: "https://studio.test" });
    const https = await secureApp.client().request("POST", "/api/v1/auth/login", credentials, {
      origin: "https://studio.test",
    });
    expect(https.status).toBe(204);
    expect(https.headers.get("set-cookie")).toContain("Secure");
  });

  test("stores only a hash of the session token", async () => {
    const client = makeApp().client();
    await client.post("/api/v1/setup", OWNER);
    const [session] = await db.select().from(sessions);
    expect(client.cookie).toBeString();
    expect(session?.tokenHash).not.toBe(client.cookie!);
    expect(session?.tokenHash).toMatch(/^[0-9a-f]{64}$/);
  });

  test("logs in and records the event", async () => {
    const { client } = makeApp();
    await client().post("/api/v1/setup", OWNER);

    const second = client();
    expect((await second.post("/api/v1/auth/login", { ...credentials, email: "ADA@example.com" })).status).toBe(204);
    expect((await second.get("/api/v1/me")).status).toBe(200);

    const events = await db.select().from(activityEvents).where(eq(activityEvents.eventType, "auth.login"));
    expect(events).toHaveLength(1);
  });

  test("a wrong password and an unknown email are indistinguishable", async () => {
    const { client } = makeApp();
    await client().post("/api/v1/setup", OWNER);

    const wrong = await client().post("/api/v1/auth/login", { ...credentials, password: "not-the-password" });
    const unknown = await client().post("/api/v1/auth/login", { ...credentials, email: "nobody@example.com" });

    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(await wrong.json()).toEqual(await unknown.json());
  });

  test("logout invalidates the session on the server", async () => {
    const client = makeApp().client();
    await client.post("/api/v1/setup", OWNER);
    const stolen = client.cookie;

    expect((await client.post("/api/v1/auth/logout")).status).toBe(204);
    expect(client.cookie).toBeUndefined();

    client.cookie = stolen;
    expect((await client.get("/api/v1/me")).status).toBe(401);
  });

  test("expired sessions are rejected", async () => {
    const client = makeApp().client();
    await client.post("/api/v1/setup", OWNER);
    await db.update(sessions).set({ expiresAt: new Date(Date.now() - 1000) });
    expect((await client.get("/api/v1/me")).status).toBe(401);
  });

  test("deactivating a user ends access immediately and blocks login", async () => {
    const { client } = makeApp();
    const active = client();
    await active.post("/api/v1/setup", OWNER);
    await db.update(users).set({ isActive: false });

    expect((await active.get("/api/v1/me")).status).toBe(401);
    expect((await client().post("/api/v1/auth/login", credentials)).status).toBe(401);
  });

  test("rate limits repeated attempts per email", async () => {
    const { client } = makeApp();
    await client().post("/api/v1/setup", OWNER);

    const bad = { ...credentials, password: "not-the-password" };
    for (let attempt = 0; attempt < 10; attempt++) {
      expect((await client().post("/api/v1/auth/login", bad)).status).toBe(401);
    }
    // Blocked even with the right password, so guessing cannot continue.
    expect((await client().post("/api/v1/auth/login", credentials)).status).toBe(429);
  });
});
