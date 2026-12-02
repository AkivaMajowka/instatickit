import { beforeAll, beforeEach, expect, test } from "bun:test";
import { providerConnections, sessions, users, type Db } from "@instatickit/db";
import { createSecretBox, encryptionContext } from "@instatickit/security";
import type { MeResponse } from "@instatickit/shared";
import { randomBytes } from "node:crypto";
import { OWNER, SETUP_TOKEN, db, makeApp, resetSchema, seedInstance, seedProject, truncateAll } from "./harness";

beforeAll(resetSchema);
beforeEach(truncateAll);

const masterKey = randomBytes(32);
const box = createSecretBox(new Map([[1, masterKey]]), 1);

const PROVIDER_TOKEN = "railway-token-abcdef123456";
const INSTATIC_KEY = randomBytes(32).toString("base64");

/**
 * Milestone 0 acceptance: drive every kind of API path with secrets present in
 * the database and in requests, then search everything a browser or log
 * collector could have seen.
 */
test("secrets never appear in browser responses or logs", async () => {
  const { client, exchanges, logs } = makeApp();
  const owner = client();

  const me = (await (await owner.post("/api/v1/setup", OWNER)).json()) as MeResponse;
  const workspaceId = me.workspace.id;
  const project = await seedProject(workspaceId, "northstar");

  const sealedToken = box.seal(PROVIDER_TOKEN, encryptionContext.providerCredentials("seed"));
  const [connection] = await db
    .insert(providerConnections)
    .values({
      workspaceId,
      providerId: "railway",
      displayName: "Railway",
      authType: "token",
      encryptedCredentials: sealedToken.value,
      credentialKeyVersion: sealedToken.keyVersion,
      status: "valid",
    })
    .returning();
  const { sealed: sealedKey } = await seedInstance(workspaceId, project.id, {
    connectionId: connection!.id,
    secretKey: INSTATIC_KEY,
  });

  await owner.get("/api/v1/me");
  await owner.get("/api/v1/workspace");
  await owner.get("/api/v1/members");
  await owner.get("/api/v1/projects");
  await owner.get(`/api/v1/projects/${project.id}`);
  await owner.patch("/api/v1/workspace", { name: "Renamed" });

  const visitor = client();
  await visitor.post("/api/v1/auth/login", { email: OWNER.email, password: "wrong-password-value" });
  await visitor.post("/api/v1/auth/login", { email: OWNER.email, password: OWNER.password });
  await visitor.post("/api/v1/setup", { ...OWNER, password: "short" });
  await visitor.request("GET", "/api/v1/projects?token=query-string-secret", undefined, {
    authorization: "Bearer header-secret-value",
  });
  await visitor.post("/api/v1/auth/logout");

  const [user] = await db.select().from(users);
  const allSessions = await db.select().from(sessions);

  const forbidden = [
    SETUP_TOKEN,
    OWNER.password,
    "wrong-password-value",
    "query-string-secret",
    "header-secret-value",
    user!.passwordHash,
    ...allSessions.map((session) => session.tokenHash),
    masterKey.toString("base64"),
    PROVIDER_TOKEN,
    sealedToken.value,
    INSTATIC_KEY,
    sealedKey.value,
  ];

  const browserVisible = exchanges.map((exchange) => exchange.body).join("\n");
  const logOutput = logs.join("\n");

  expect(exchanges.length).toBeGreaterThan(10);
  expect(logs.length).toBeGreaterThan(10);
  for (const secret of forbidden) {
    expect(browserVisible).not.toContain(secret);
    expect(logOutput).not.toContain(secret);
  }

  // The session cookie is the single secret a response may carry, and only in Set-Cookie.
  expect(browserVisible).not.toContain(owner.cookie!);
  expect(logOutput).not.toContain(owner.cookie!);
});

test("unexpected errors reach the browser generically and the log redacted", async () => {
  const connectionError = new Error("connect failed: postgres://hq:hunter2@db:5432/instatickit");
  const failing = new Proxy({} as Db, {
    get() {
      throw connectionError;
    },
  });

  const { client, logs } = makeApp({ db: failing });
  const response = await client().get("/api/v1/setup/status");

  expect(response.status).toBe(500);
  const body = await response.text();
  expect(body).not.toContain("hunter2");
  expect(body).not.toContain("postgres://");
  expect(JSON.parse(body)).toMatchObject({ error: { code: "INTERNAL_ERROR" } });

  expect(logs.join("\n")).toContain("unhandled error");
  expect(logs.join("\n")).not.toContain("hunter2");
});

test("the health endpoint hides database errors", async () => {
  const failing = new Proxy({} as Db, {
    get() {
      throw new Error("connect failed: postgres://hq:hunter2@db:5432/instatickit");
    },
  });
  const { client, logs } = makeApp({ db: failing });

  const response = await client().get("/healthz");
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain("hunter2");
  expect(logs.join("\n")).not.toContain("hunter2");
});
