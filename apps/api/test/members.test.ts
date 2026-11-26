import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { activityEvents, invitations } from "@instatickit/db";
import type { CreateInvitationResponse, InvitationDto, InvitationPreviewResponse, ListResponse, MeResponse, MemberDto } from "@instatickit/shared";
import { ORIGIN, OWNER, db, makeApp, resetSchema, seedMember, truncateAll } from "./harness";

/** Inviting people and managing members (feasibility doc §29). */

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

async function invite(client: ReturnType<ReturnType<typeof makeApp>["client"]>, email: string, role: string) {
  const response = await client.post("/api/v1/invitations", { email, role });
  return { status: response.status, body: (await response.json()) as CreateInvitationResponse };
}

describe("invitations", () => {
  test("an invited person sees what they're joining, sets a password, and is signed in with the invited role", async () => {
    const { app, owner } = await owned();
    const { status, body } = await invite(owner, "Dev@Example.com", "developer");
    expect(status).toBe(201);
    expect(body.invitation).toMatchObject({ email: "dev@example.com", role: "developer", invitedBy: OWNER.name });
    expect(body.url).toStartWith(`${ORIGIN}/invite?token=`);
    // Only the hash is stored.
    const [row] = await db.select().from(invitations);
    expect(row!.tokenHash).not.toContain(tokenOf(body.url));

    const visitor = app.client();
    const preview = (await (await visitor.post("/api/v1/auth/invitation", { token: tokenOf(body.url) })).json()) as InvitationPreviewResponse;
    expect(preview).toMatchObject({ workspaceName: OWNER.workspaceName, email: "dev@example.com", role: "developer", invitedBy: OWNER.name });

    expect((await visitor.post("/api/v1/auth/accept-invitation", { token: tokenOf(body.url), name: "Dev", password: "short" })).status).toBe(400);
    const accepted = await visitor.post("/api/v1/auth/accept-invitation", { token: tokenOf(body.url), name: "Dev", password: "a-long-dev-password" });
    expect(accepted.status).toBe(201);
    const me = (await (await visitor.get("/api/v1/me")).json()) as MeResponse;
    expect(me).toMatchObject({ role: "developer", user: { email: "dev@example.com", name: "Dev" } });

    // The link works once.
    expect((await app.client().post("/api/v1/auth/accept-invitation", { token: tokenOf(body.url), name: "Again", password: "a-long-dev-password" })).status).toBe(400);
    expect((await app.client().post("/api/v1/auth/login", { email: "dev@example.com", password: "a-long-dev-password" })).status).toBe(204);
    const members = (await (await owner.get("/api/v1/members")).json()) as ListResponse<MemberDto>;
    expect(members.items.map((member) => member.role)).toEqual(["owner", "developer"]);
    expect((await db.select().from(activityEvents)).map((event) => event.eventType)).toEqual(expect.arrayContaining(["member.invited", "member.joined"]));
  });

  test("inviting again replaces the earlier link; a cancelled or expired link stops working", async () => {
    const { app, owner } = await owned();
    const first = await invite(owner, "dev@example.com", "developer");
    const second = await invite(owner, "dev@example.com", "viewer");
    expect((await app.client().post("/api/v1/auth/invitation", { token: tokenOf(first.body.url) })).status).toBe(400);
    const pending = (await (await owner.get("/api/v1/invitations")).json()) as ListResponse<InvitationDto>;
    expect(pending.items).toHaveLength(1);
    expect(pending.items[0]).toMatchObject({ role: "viewer" });

    expect((await owner.post(`/api/v1/invitations/${second.body.invitation.id}/revoke`)).status).toBe(204);
    expect((await app.client().post("/api/v1/auth/invitation", { token: tokenOf(second.body.url) })).status).toBe(400);
    expect(((await (await owner.get("/api/v1/invitations")).json()) as ListResponse<InvitationDto>).items).toHaveLength(0);

    const third = await invite(owner, "dev@example.com", "developer");
    await db.update(invitations).set({ expiresAt: new Date(Date.now() - 1000) });
    expect((await app.client().post("/api/v1/auth/accept-invitation", { token: tokenOf(third.body.url), name: "Dev", password: "a-long-dev-password" })).status).toBe(400);
  });

  test("nobody becomes owner, admins can't create admins, and existing members can't be invited", async () => {
    const { app, owner, me } = await owned();
    expect((await invite(owner, "x@example.com", "owner")).status).toBe(400);
    expect((await invite(owner, OWNER.email, "viewer")).status).toBe(400);

    const { password } = await seedMember(me.workspace.id, "admin", "admin@example.com");
    const admin = app.client();
    await admin.post("/api/v1/auth/login", { email: "admin@example.com", password });
    expect((await invite(admin, "second-admin@example.com", "admin")).status).toBe(400);
    expect((await invite(admin, "dev@example.com", "developer")).status).toBe(201);
    // The owner's invitation of an admin can't be cancelled by an admin.
    const ownersAdmin = await invite(owner, "boss@example.com", "admin");
    expect((await admin.post(`/api/v1/invitations/${ownersAdmin.body.invitation.id}/revoke`)).status).toBe(403);

    await seedMember(me.workspace.id, "developer", "d2@example.com", "another-long-password");
    const developer = app.client();
    await developer.post("/api/v1/auth/login", { email: "d2@example.com", password: "another-long-password" });
    expect((await invite(developer, "friend@example.com", "viewer")).status).toBe(403);
    expect((await developer.get("/api/v1/invitations")).status).toBe(403);
  });
});

describe("managing members", () => {
  test("roles change within the caller's authority; removing signs the person out and lets them be invited back", async () => {
    const { app, owner, me } = await owned();
    const dev = await seedMember(me.workspace.id, "developer", "dev@example.com");
    const admin = await seedMember(me.workspace.id, "admin", "admin@example.com");
    const devClient = app.client();
    await devClient.post("/api/v1/auth/login", { email: "dev@example.com", password: dev.password });
    const adminClient = app.client();
    await adminClient.post("/api/v1/auth/login", { email: "admin@example.com", password: admin.password });

    // Admins manage developers and viewers, never admins or the owner, and never promote to admin.
    expect((await adminClient.post(`/api/v1/members/${dev.user.id}/role`, { role: "viewer" })).status).toBe(204);
    expect((await adminClient.post(`/api/v1/members/${dev.user.id}/role`, { role: "admin" })).status).toBe(400);
    expect((await adminClient.post(`/api/v1/members/${me.user.id}/role`, { role: "viewer" })).status).toBe(403);
    expect((await adminClient.post(`/api/v1/members/${admin.user.id}/remove`)).status).toBe(409);
    expect((await owner.post(`/api/v1/members/${me.user.id}/remove`)).status).toBe(409);
    expect((await owner.post(`/api/v1/members/${admin.user.id}/role`, { role: "developer" })).status).toBe(204);
    expect((await owner.post(`/api/v1/members/${admin.user.id}/role`, { role: "admin" })).status).toBe(204);
    expect(((await (await devClient.get("/api/v1/me")).json()) as MeResponse).role).toBe("viewer");

    expect((await owner.post(`/api/v1/members/${dev.user.id}/remove`)).status).toBe(204);
    expect((await devClient.get("/api/v1/me")).status).toBe(401);
    expect((await app.client().post("/api/v1/auth/login", { email: "dev@example.com", password: dev.password })).status).toBe(401);

    // A removed person can be invited back and gets a fresh password.
    const again = await invite(owner, "dev@example.com", "developer");
    expect(again.status).toBe(201);
    const back = app.client();
    expect((await back.post("/api/v1/auth/accept-invitation", { token: tokenOf(again.body.url), name: "Dev again", password: "a-new-long-password" })).status).toBe(201);
    expect(((await (await back.get("/api/v1/me")).json()) as MeResponse).user.name).toBe("Dev again");
    expect((await app.client().post("/api/v1/auth/login", { email: "dev@example.com", password: dev.password })).status).toBe(401);
  });
});
