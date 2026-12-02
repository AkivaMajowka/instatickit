import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { generateAgentKeyPair } from "@instatickit/agent-protocol";
import { activityEvents, hosts, instanceSecrets, operations, providerConnections, instaticKitDomains } from "@instatickit/db";
import { createSecretBox, encryptionContext } from "@instatickit/security";
import type { CreateHostResponse, ListResponse, MeResponse, ProjectDto } from "@instatickit/shared";
import { and, eq } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { InstaticKitClient, enrollAgent } from "../../agent/src/instatickit-client";
import { ORIGIN, OWNER, SETUP_TOKEN, TEST_SECRET_BOX, db, makeApp, resetSchema, seedMember, seedWorkspace, truncateAll } from "./harness";
import { openBundle, sealBundle } from "../src/transfer/bundle";
import { applySnapshot, buildSnapshot } from "../src/transfer/snapshot";
import { createSite, decryptedKey, stopSystems, system } from "./system";

beforeAll(resetSchema);
beforeEach(truncateAll);
afterEach(stopSystems);

const PASSPHRASE = "a long export passphrase";
/** The install the export goes to has its own master key. */
const OTHER_BOX = createSecretBox(new Map([[1, randomBytes(32)]]), 1);

type App = ReturnType<typeof makeApp>;

async function exportFrom(ctx: { owner: ReturnType<App["client"]> }, body = { password: OWNER.password, passphrase: PASSPHRASE }) {
  return ctx.owner.request("POST", "/api/v1/export", body);
}

function replaceWith(client: ReturnType<App["client"]>, app: App, file: Blob, fields: { password?: string; passphrase?: string; confirm?: string } = {}) {
  const form = new FormData();
  form.set("password", fields.password ?? "target-owner-password");
  form.set("passphrase", fields.passphrase ?? PASSPHRASE);
  form.set("confirm", fields.confirm ?? "replace");
  form.set("file", new File([file], "instatickit.instatickit"));
  return app.app.request("/api/v1/import", { method: "POST", headers: { origin: ORIGIN, cookie: `instatickit_session=${client.cookie}` }, body: form });
}

function importInto(app: App, file: Blob, options: { passphrase?: string; setupToken?: string } = {}) {
  const form = new FormData();
  form.set("setupToken", options.setupToken ?? SETUP_TOKEN);
  form.set("passphrase", options.passphrase ?? PASSPHRASE);
  form.set("file", new File([file], "instatickit.instatickit"));
  return app.app.request("/api/v1/setup/import", { method: "POST", headers: { origin: ORIGIN }, body: form });
}

describe("exporting and importing InstaticKit", () => {
  test("a full move: accounts, sites, keys, provider tokens and agent identities survive a new master key", async () => {
    const ctx = await system();
    const alpha = await createSite(ctx, "Alpha");
    const siteKey = await decryptedKey(alpha.project.instance!.id);
    const me = (await (await ctx.owner.get("/api/v1/me")).json()) as MeResponse;
    await seedMember(me.workspace.id, "developer", "dev@example.com");
    // A provider account, and an agent enrolled with keys this test holds.
    const sealed = TEST_SECRET_BOX.seal("railway-token-123", encryptionContext.providerCredentials("00000000-0000-4000-8000-000000000001"));
    await db.insert(providerConnections).values({
      id: "00000000-0000-4000-8000-000000000001",
      workspaceId: me.workspace.id,
      providerId: "railway",
      displayName: "Railway · Test",
      authType: "workspace_token",
      encryptedCredentials: sealed.value,
      credentialKeyVersion: sealed.keyVersion,
      providerAccountRef: "ws_test",
      status: "valid",
    });
    const { host, enrollment } = (await (await ctx.owner.post("/api/v1/hosts", { name: "second" })).json()) as CreateHostResponse;
    const keys = generateAgentKeyPair();
    await enrollAgent({ fetch: (url, init) => Promise.resolve(ctx.app.request(url, init)), baseUrl: ORIGIN, token: enrollment.token, keys, facts: { agentVersion: "0.1.0", dockerVersion: "29", dockerApiVersion: "1.54", os: "Linux", architecture: "amd64", availableDiskBytes: null } });

    const exported = await exportFrom(ctx);
    expect(exported.status).toBe(200);
    expect(exported.headers.get("content-disposition")).toMatch(/instatickit-\d{4}-\d{2}-\d{2}\.instatickit/);
    const file = await exported.blob();
    const text = await file.text();
    // Encrypted: none of the secrets or names are readable in the file.
    for (const secret of [siteKey, "railway-token-123", OWNER.email, "Alpha"]) expect(text).not.toContain(secret);
    await stopSystems();

    // A fresh install with a different master key.
    await resetSchema();
    const target = makeApp({ secretBox: OTHER_BOX });
    const imported = await importInto(target, file);
    expect(imported.status).toBe(201);
    expect(await imported.json()).toMatchObject({ users: 2, sites: 1 });

    // Everyone signs in as before, and sees the same sites.
    const owner = target.client();
    expect((await owner.post("/api/v1/auth/login", { email: OWNER.email, password: OWNER.password })).ok).toBe(true);
    const projects = (await (await owner.get("/api/v1/projects")).json()) as ListResponse<ProjectDto>;
    expect(projects.items.map((project) => project.instance?.hostname)).toEqual(["alpha.sites.test"]);

    // Secrets were sealed again under the new master key, unchanged.
    const [secret] = await db
      .select()
      .from(instanceSecrets)
      .where(and(eq(instanceSecrets.instanceId, alpha.project.instance!.id), eq(instanceSecrets.secretName, "INSTATIC_SECRET_KEY")));
    expect(OTHER_BOX.open({ value: secret!.encryptedValue, keyVersion: secret!.keyVersion }, encryptionContext.instanceSecret(alpha.project.instance!.id, "INSTATIC_SECRET_KEY"))).toBe(siteKey);
    expect(() => TEST_SECRET_BOX.open({ value: secret!.encryptedValue, keyVersion: secret!.keyVersion }, encryptionContext.instanceSecret(alpha.project.instance!.id, "INSTATIC_SECRET_KEY"))).toThrow();
    const [connection] = await db.select().from(providerConnections);
    expect(OTHER_BOX.open({ value: connection!.encryptedCredentials, keyVersion: connection!.credentialKeyVersion }, encryptionContext.providerCredentials(connection!.id))).toBe("railway-token-123");

    // The agent's identity moved with its host: its signed requests are accepted.
    const agent = new InstaticKitClient({ baseUrl: ORIGIN, hostId: host.id, privateKeyPem: keys.privateKeyPem, fetch: (url, init) => Promise.resolve(target.app.request(url, init)) });
    await agent.heartbeat({ agentVersion: "0.1.0", dockerVersion: "29", dockerApiVersion: "1.54", os: "Linux", architecture: "amd64", availableDiskBytes: null });

    // History came along (the export's own entry is written after the file is made, so it stays behind).
    const events = await db.select().from(activityEvents).where(eq(activityEvents.eventType, "project.created"));
    expect(events).toHaveLength(1);
    expect((await db.select().from(operations)).length).toBeGreaterThan(0);
  }, 120_000);

  test("a wrong passphrase and a changed file are both refused, without saying which", async () => {
    const ctx = await system();
    const file = await (await exportFrom(ctx)).blob();
    await stopSystems();
    await resetSchema();
    const target = makeApp();

    const wrong = await importInto(target, file, { passphrase: "not the passphrase at all" });
    expect(wrong.status).toBe(400);
    expect(JSON.stringify(await wrong.json())).toContain("passphrase is wrong, or the file was changed");

    const lines = (await file.text()).split("\n");
    const body = lines[2]!;
    lines[2] = `${body.slice(0, 40)}${body[40] === "A" ? "B" : "A"}${body.slice(41)}`;
    const tampered = await importInto(target, new Blob([lines.join("\n")]));
    expect(tampered.status).toBe(400);

    expect((await importInto(target, new Blob(["just some text"]))).status).toBe(400);
  }, 120_000);

  test("import needs the setup code and a fresh install", async () => {
    const ctx = await system();
    const file = await (await exportFrom(ctx)).blob();
    // This install is set up already.
    expect((await importInto(ctx, file)).status).toBe(409);
    await stopSystems();

    await resetSchema();
    const target = makeApp();
    expect((await importInto(target, file, { setupToken: "wrong-code" })).status).toBe(400);
    expect((await importInto(target, file)).status).toBe(201);
    // Once restored, a second import (or setup) is refused.
    expect((await importInto(target, file)).status).toBe(409);
    expect((await target.client().post("/api/v1/setup", OWNER)).status).toBe(409);
  }, 120_000);

  test("export is the owner's, with their password and a long enough passphrase, and not mid-operation", async () => {
    const ctx = await system();
    expect((await exportFrom(ctx, { password: "wrong password!!", passphrase: PASSPHRASE })).status).toBe(400);
    expect((await exportFrom(ctx, { password: OWNER.password, passphrase: "short" })).status).toBe(400);

    const me = (await (await ctx.owner.get("/api/v1/me")).json()) as MeResponse;
    const { user, password } = await seedMember(me.workspace.id, "admin", "admin@example.com");
    const admin = ctx.client();
    await admin.post("/api/v1/auth/login", { email: user.email, password });
    expect((await admin.request("POST", "/api/v1/export", { password, passphrase: PASSPHRASE })).status).toBe(403);

    // An operation still queued: exporting now would capture a half-done change.
    await db.insert(operations).values({ workspaceId: me.workspace.id, providerId: "docker", operationType: "host.preflight", idempotencyKey: "pending-check", hostId: ctx.hostId });
    const busy = await exportFrom(ctx);
    expect(busy.status).toBe(409);
    expect(JSON.stringify(await busy.json())).toContain("still running");
  }, 120_000);

  test("from Settings, an owner replaces everything here with another install's export", async () => {
    const ctx = await system();
    const alpha = await createSite(ctx, "Alpha");
    const file = await (await exportFrom(ctx)).blob();
    await stopSystems();

    // Another install, already in use, with its own owner and data.
    await resetSchema();
    const target = makeApp({ secretBox: OTHER_BOX });
    const owner = target.client();
    await owner.post("/api/v1/setup", { ...OWNER, email: "other@example.com", password: "target-owner-password", workspaceName: "Other" });
    const me = (await (await owner.get("/api/v1/me")).json()) as MeResponse;
    const { user: dev, password: devPassword } = await seedMember(me.workspace.id, "developer", "dev2@example.com");
    // A domain for this install itself: it belongs to the install and its proxy, not to the data being replaced.
    await db.insert(instaticKitDomains).values({ hostname: "studio.agency.example", status: "active", isPrimary: true });
    const asDev = target.client();
    await asDev.post("/api/v1/auth/login", { email: dev.email, password: devPassword });

    // Owner only, with the typed confirmation, their password and the passphrase.
    expect((await replaceWith(asDev, target, file, { password: devPassword })).status).toBe(403);
    expect((await replaceWith(owner, target, file, { confirm: "yes" })).status).toBe(400);
    expect((await replaceWith(owner, target, file, { password: "wrong-password!!" })).status).toBe(400);
    expect((await replaceWith(owner, target, file, { passphrase: "not the passphrase at all" })).status).toBe(400);

    // Not while an operation is running.
    const busy = await db.insert(operations).values({ workspaceId: me.workspace.id, providerId: "docker", operationType: "host.preflight", idempotencyKey: "busy", status: "running" }).returning();
    expect((await replaceWith(owner, target, file)).status).toBe(409);
    await db.delete(operations).where(eq(operations.id, busy[0]!.id));

    const replaced = await replaceWith(owner, target, file);
    expect(replaced.status).toBe(200);
    expect(await replaced.json()).toMatchObject({ users: 1, sites: 1 });
    expect(replaced.headers.get("set-cookie")).toContain("instatickit_session=;");

    // Everyone here was signed out; this install's accounts are gone; the imported owner signs in.
    expect((await owner.get("/api/v1/me")).status).toBe(401);
    expect((await target.client().post("/api/v1/auth/login", { email: "other@example.com", password: "target-owner-password" })).status).toBe(401);
    const imported = target.client();
    expect((await imported.post("/api/v1/auth/login", { email: OWNER.email, password: OWNER.password })).status).toBe(204);
    const projects = (await (await imported.get("/api/v1/projects")).json()) as ListResponse<ProjectDto>;
    expect(projects.items.map((project) => project.instance?.id)).toEqual([alpha.project.instance!.id]);
    const events = await db.select().from(activityEvents).where(eq(activityEvents.eventType, "workspace.imported"));
    expect(events).toHaveLength(1);
    expect(await db.select({ hostname: instaticKitDomains.hostname, isPrimary: instaticKitDomains.isPrimary }).from(instaticKitDomains)).toEqual([
      { hostname: "studio.agency.example", isPrimary: true },
    ]);
  }, 120_000);
});

describe("export files from before the rename to InstaticKit", () => {
  test("open with their old first line and snapshot format", async () => {
    const passphrase = "a long enough passphrase";
    const sealed = (await sealBundle({ format: "studio-hq-snapshot", tables: {} }, passphrase)).toString("utf8");
    const legacy = sealed.replace(/^INSTATICKIT-EXPORT\n/, "STUDIOHQ-EXPORT\n");
    expect(legacy.startsWith("STUDIOHQ-EXPORT\n")).toBe(true);
    expect(await openBundle(legacy, passphrase)).toEqual({ format: "studio-hq-snapshot", tables: {} });
  });

  test("keep which server runs InstaticKit, under its old field name", async () => {
    const workspace = await seedWorkspace("agency");
    await db.insert(hosts).values({ workspaceId: workspace.id, name: "vps-1", instaticKitHostname: "kit.agency.example" });
    const snapshot = await buildSnapshot(db, TEST_SECRET_BOX);
    // As an export made before the rename looks.
    const legacy = {
      ...snapshot,
      format: "studio-hq-snapshot",
      tables: { ...snapshot.tables, hosts: snapshot.tables.hosts.map(({ instaticKitHostname, ...row }) => ({ ...row, studioHostname: instaticKitHostname })) },
    };
    await truncateAll();
    await applySnapshot(db, TEST_SECRET_BOX, JSON.parse(JSON.stringify(legacy)));
    const [host] = await db.select().from(hosts);
    expect(host?.instaticKitHostname).toBe("kit.agency.example");
  });
});
