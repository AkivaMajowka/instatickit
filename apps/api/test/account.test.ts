import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { passwordResets } from "@instatickit/db";
import type { MeResponse, PasswordResetLinkResponse } from "@instatickit/shared";
import { eq } from "drizzle-orm";
import { createResetLink } from "../src/password-reset";
import { ORIGIN, OWNER, db, makeApp, resetSchema, seedMember, truncateAll } from "./harness";

beforeAll(resetSchema);
beforeEach(truncateAll);

async function owned() {
  const app = makeApp();
  const owner = app.client();
  await owner.post("/api/v1/setup", OWNER);
  const me = (await (await owner.get("/api/v1/me")).json()) as MeResponse;
  return { app, owner, me };
}

const tokenOf = (url: string) => new URL(url).searchParams.get("token")!;

describe("changing your password", () => {
  test("needs the current password; signs out other sessions but keeps this one", async () => {
    const { app, owner } = await owned();
    const laptop = app.client();
    await laptop.post("/api/v1/auth/login", { email: OWNER.email, password: OWNER.password });
    expect((await laptop.get("/api/v1/me")).status).toBe(200);

    const wrong = await owner.post("/api/v1/auth/password", { currentPassword: "not-my-password", newPassword: "a-brand-new-password" });
    expect(wrong.status).toBe(400);
    expect(JSON.stringify(await wrong.json())).toContain("current password");
    expect((await owner.post("/api/v1/auth/password", { currentPassword: OWNER.password, newPassword: "short" })).status).toBe(400);

    expect((await owner.post("/api/v1/auth/password", { currentPassword: OWNER.password, newPassword: "a-brand-new-password" })).status).toBe(204);
    expect((await owner.get("/api/v1/me")).status).toBe(200);
    expect((await laptop.get("/api/v1/me")).status).toBe(401);
    expect((await app.client().post("/api/v1/auth/login", { email: OWNER.email, password: OWNER.password })).status).toBe(401);
    expect((await app.client().post("/api/v1/auth/login", { email: OWNER.email, password: "a-brand-new-password" })).status).toBe(204);
  });
});

describe("resetting a forgotten password", () => {
  test("an owner's link works once, signs the member out everywhere, and expires", async () => {
    const { app, owner, me } = await owned();
    const { user, password } = await seedMember(me.workspace.id, "developer", "dev@example.com");
    const dev = app.client();
    await dev.post("/api/v1/auth/login", { email: user.email, password });

    const made = await owner.post(`/api/v1/members/${user.id}/reset-link`);
    expect(made.status).toBe(201);
    const link = (await made.json()) as PasswordResetLinkResponse;
    expect(link.url).toStartWith(`${ORIGIN}/reset-password?token=`);
    // Stored only as a hash.
    const [row] = await db.select().from(passwordResets);
    expect(row!.tokenHash).not.toContain(tokenOf(link.url));

    const stranger = app.client();
    expect((await stranger.post("/api/v1/auth/reset-password", { token: tokenOf(link.url), password: "short" })).status).toBe(400);
    expect((await stranger.post("/api/v1/auth/reset-password", { token: tokenOf(link.url), password: "a-fresh-password-1" })).status).toBe(204);
    expect((await dev.get("/api/v1/me")).status).toBe(401);
    expect((await app.client().post("/api/v1/auth/login", { email: user.email, password: "a-fresh-password-1" })).status).toBe(204);
    // Used once.
    expect((await stranger.post("/api/v1/auth/reset-password", { token: tokenOf(link.url), password: "another-password-2" })).status).toBe(400);

    // An expired link doesn't work.
    const late = await createResetLink(db, { userId: user.id, publicOrigin: ORIGIN, createdBy: null });
    await db.update(passwordResets).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(passwordResets.userId, user.id));
    expect((await stranger.post("/api/v1/auth/reset-password", { token: tokenOf(late.url), password: "another-password-2" })).status).toBe(400);
    expect((await stranger.post("/api/v1/auth/reset-password", { token: "x".repeat(43), password: "another-password-2" })).status).toBe(400);
  });

  test("the server's link (reset-password command) works for the owner", async () => {
    const { app, me } = await owned();
    const link = await createResetLink(db, { userId: me.user.id, publicOrigin: ORIGIN, createdBy: null });
    expect((await app.client().post("/api/v1/auth/reset-password", { token: tokenOf(link.url), password: "owner-new-password" })).status).toBe(204);
    expect((await app.client().post("/api/v1/auth/login", { email: OWNER.email, password: "owner-new-password" })).status).toBe(204);
  });

  test("only owners and admins make links, and admins not for owners", async () => {
    const { app, me } = await owned();
    const admin = await seedMember(me.workspace.id, "admin", "admin@example.com");
    const dev = await seedMember(me.workspace.id, "developer", "dev@example.com");
    const asAdmin = app.client();
    await asAdmin.post("/api/v1/auth/login", { email: admin.user.email, password: admin.password });
    const asDev = app.client();
    await asDev.post("/api/v1/auth/login", { email: dev.user.email, password: dev.password });

    expect((await asAdmin.post(`/api/v1/members/${dev.user.id}/reset-link`)).status).toBe(201);
    expect((await asAdmin.post(`/api/v1/members/${me.user.id}/reset-link`)).status).toBe(403);
    expect((await asDev.post(`/api/v1/members/${admin.user.id}/reset-link`)).status).toBe(403);
    expect((await asAdmin.post(`/api/v1/members/00000000-0000-4000-8000-000000000000/reset-link`)).status).toBe(404);
  });
});

describe("InstaticKit's version", () => {
  test("is shown to signed-in users only, from the root package.json", async () => {
    const { app, owner } = await owned();
    const root = (await Bun.file(new URL("../../../package.json", import.meta.url)).json()) as { version: string };
    expect(await (await owner.get("/api/v1/about")).json()).toEqual({ version: root.version, commit: null });
    expect((await app.client().get("/api/v1/about")).status).toBe(401);
  });
});
