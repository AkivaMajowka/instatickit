import { invitations, passwordResets, sessions, users, workspaceMembers, workspaces } from "@instatickit/db";
import {
  AppError,
  assignableRoles,
  can,
  canManageMember,
  changeMemberRoleRequestSchema,
  createInvitationRequestSchema,
  type CreateInvitationResponse,
  type InvitationDto,
  type PasswordResetLinkResponse,
  updateWorkspaceRequestSchema,
  type ListResponse,
  type AboutResponse,
  type MeResponse,
  type MemberDto,
  type WorkspaceDto,
} from "@instatickit/shared";
import { and, asc, desc, eq, gt, isNull } from "drizzle-orm";
import { z } from "zod";
import { Hono, type Context } from "hono";
import { recordActivity } from "../activity";
import { assertAllowed, parseBody } from "../http";
import { INVITATION_TTL_MS, createInvitationToken } from "../invitations";
import { createResetLink } from "../password-reset";
import type { AppEnv, RouteDeps } from "../types";
import { instaticKitVersion } from "../version";

export function workspaceRoutes({ db, addresses }: RouteDeps) {
  const routes = new Hono<AppEnv>();

  routes.get("/me", (c) => {
    const { user, role, workspace } = c.get("auth");
    const body: MeResponse = { user, role, workspace };
    return c.json(body);
  });

  const about: AboutResponse = instaticKitVersion();
  routes.get("/about", (c) => c.json(about));

  routes.get("/workspace", (c) => {
    const { role, workspace } = c.get("auth");
    assertAllowed(can(role, "workspace:read"));
    return c.json(workspace);
  });

  routes.patch("/workspace", async (c) => {
    const auth = c.get("auth");
    assertAllowed(can(auth.role, "workspace:update"));
    const input = await parseBody(c, updateWorkspaceRequestSchema);

    const updated = await db.transaction(async (tx) => {
      const [row] = await tx
        .update(workspaces)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.baseDomain !== undefined ? { baseDomain: input.baseDomain } : {}),
        })
        .where(eq(workspaces.id, auth.workspace.id))
        .returning();
      if (!row) throw new Error("Authenticated workspace no longer exists");

      await recordActivity(tx, {
        workspaceId: row.id,
        actorUserId: auth.user.id,
        eventType: "workspace.updated",
        summary: `${auth.user.name} updated workspace settings`,
        metadata: { fields: Object.keys(input) },
      });
      return row;
    });

    const body: WorkspaceDto = {
      id: updated.id,
      name: updated.name,
      slug: updated.slug,
      baseDomain: updated.baseDomain,
    };
    return c.json(body);
  });

  routes.get("/members", async (c) => {
    const { role, workspace } = c.get("auth");
    assertAllowed(can(role, "members:read"));

    const items: MemberDto[] = await db
      .select({
        id: workspaceMembers.id,
        userId: users.id,
        name: users.name,
        email: users.email,
        role: workspaceMembers.role,
      })
      .from(workspaceMembers)
      .innerJoin(users, eq(users.id, workspaceMembers.userId))
      .where(eq(workspaceMembers.workspaceId, workspace.id))
      .orderBy(asc(workspaceMembers.createdAt));

    const body: ListResponse<MemberDto> = { items };
    return c.json(body);
  });

  /**
   * A one-time link for a member to set a new password, shown once to the owner
   * or admin who asks (feasibility doc §27): there's no email to send it by.
   * Admins can't make one for an owner.
   */
  routes.post("/members/:userId/reset-link", async (c) => {
    const { role, workspace, user } = c.get("auth");
    assertAllowed(role === "owner" || role === "admin");
    const notFound = new AppError("NOT_FOUND", 404, "Member not found.");
    const userId = z.uuid().safeParse(c.req.param("userId"));
    if (!userId.success) throw notFound;
    const [member] = await db
      .select({ userId: users.id, name: users.name, role: workspaceMembers.role })
      .from(workspaceMembers)
      .innerJoin(users, eq(users.id, workspaceMembers.userId))
      .where(and(eq(workspaceMembers.workspaceId, workspace.id), eq(workspaceMembers.userId, userId.data)));
    if (!member) throw notFound;
    assertAllowed(role === "owner" || member.role !== "owner");
    const link = await createResetLink(db, { userId: member.userId, publicOrigin: await addresses.primaryOrigin(), createdBy: user.id });
    await recordActivity(db, { workspaceId: workspace.id, actorUserId: user.id, eventType: "auth.reset_link_created", summary: `${user.name} made a password reset link for ${member.name}` });
    const body: PasswordResetLinkResponse = link;
    return c.json(body, 201);
  });

  // ---- Inviting and managing members (feasibility doc §29) ----

  /** A member of this workspace other than the caller, whom the caller's role lets them manage. */
  async function manageableMember(c: Context<AppEnv>) {
    const { role, workspace, user } = c.get("auth");
    assertAllowed(assignableRoles(role).length > 0);
    const notFound = new AppError("NOT_FOUND", 404, "Member not found.");
    const userId = z.uuid().safeParse(c.req.param("userId"));
    if (!userId.success) throw notFound;
    const [member] = await db
      .select({ id: workspaceMembers.id, userId: users.id, name: users.name, role: workspaceMembers.role })
      .from(workspaceMembers)
      .innerJoin(users, eq(users.id, workspaceMembers.userId))
      .where(and(eq(workspaceMembers.workspaceId, workspace.id), eq(workspaceMembers.userId, userId.data)));
    if (!member) throw notFound;
    if (member.userId === user.id) throw new AppError("CONFLICT", 409, "You can't change your own membership.");
    assertAllowed(canManageMember(role, member.role));
    return member;
  }

  const pendingInvitations = (workspaceId: string) =>
    and(eq(invitations.workspaceId, workspaceId), isNull(invitations.acceptedAt), isNull(invitations.revokedAt), gt(invitations.expiresAt, new Date()));

  const toInvitationDto = (row: { id: string; email: string; role: InvitationDto["role"]; expiresAt: Date; createdAt: Date; invitedBy: string | null }): InvitationDto => ({
    id: row.id,
    email: row.email,
    role: row.role,
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    invitedBy: row.invitedBy,
  });

  routes.get("/invitations", async (c) => {
    const { role, workspace } = c.get("auth");
    assertAllowed(assignableRoles(role).length > 0);
    const rows = await db
      .select({ id: invitations.id, email: invitations.email, role: invitations.role, expiresAt: invitations.expiresAt, createdAt: invitations.createdAt, invitedBy: users.name })
      .from(invitations)
      .leftJoin(users, eq(users.id, invitations.createdBy))
      .where(pendingInvitations(workspace.id))
      .orderBy(desc(invitations.createdAt));
    return c.json({ items: rows.map(toInvitationDto) } satisfies ListResponse<InvitationDto>);
  });

  /** Makes a one-time link for one email and role. Inviting the same email again replaces the earlier link. */
  routes.post("/invitations", async (c) => {
    const { role, workspace, user } = c.get("auth");
    assertAllowed(assignableRoles(role).length > 0);
    const input = await parseBody(c, createInvitationRequestSchema);
    if (!assignableRoles(role).includes(input.role)) {
      throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", { role: "Only the owner can invite admins" });
    }
    const [member] = await db
      .select({ id: workspaceMembers.id })
      .from(users)
      .innerJoin(workspaceMembers, eq(workspaceMembers.userId, users.id))
      .where(and(eq(users.email, input.email), eq(workspaceMembers.workspaceId, workspace.id)));
    if (member) throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", { email: "This person is already a member" });

    const { token, tokenHash } = createInvitationToken();
    const expiresAt = new Date(Date.now() + INVITATION_TTL_MS);
    const created = await db.transaction(async (tx) => {
      await tx.update(invitations).set({ revokedAt: new Date() }).where(and(pendingInvitations(workspace.id), eq(invitations.email, input.email)));
      const [row] = await tx.insert(invitations).values({ workspaceId: workspace.id, email: input.email, role: input.role, tokenHash, expiresAt, createdBy: user.id }).returning();
      await recordActivity(tx, { workspaceId: workspace.id, actorUserId: user.id, eventType: "member.invited", summary: `${user.name} invited ${input.email} as ${input.role}` });
      return row!;
    });
    const body: CreateInvitationResponse = {
      invitation: toInvitationDto({ ...created, invitedBy: user.name }),
      url: `${(await addresses.primaryOrigin()).replace(/\/$/, "")}/invite?token=${token}`,
    };
    return c.json(body, 201);
  });

  routes.post("/invitations/:invitationId/revoke", async (c) => {
    const { role, workspace, user } = c.get("auth");
    assertAllowed(assignableRoles(role).length > 0);
    const id = z.uuid().safeParse(c.req.param("invitationId"));
    const notFound = new AppError("NOT_FOUND", 404, "Invitation not found.");
    if (!id.success) throw notFound;
    const [pending] = await db.select().from(invitations).where(and(eq(invitations.id, id.data), pendingInvitations(workspace.id)));
    if (!pending) throw notFound;
    // Same rule as making one: admins can't cancel the owner's invitation of an admin.
    assertAllowed(assignableRoles(role).includes(pending.role));
    const [revoked] = await db.update(invitations).set({ revokedAt: new Date() }).where(and(eq(invitations.id, pending.id), isNull(invitations.revokedAt))).returning({ email: invitations.email });
    if (!revoked) throw notFound;
    await recordActivity(db, { workspaceId: workspace.id, actorUserId: user.id, eventType: "member.invitation_revoked", summary: `${user.name} cancelled the invitation for ${revoked.email}` });
    return c.body(null, 204);
  });

  routes.post("/members/:userId/role", async (c) => {
    const { role, workspace, user } = c.get("auth");
    const member = await manageableMember(c);
    const input = await parseBody(c, changeMemberRoleRequestSchema);
    if (!assignableRoles(role).includes(input.role)) {
      throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", { role: "Only the owner can make someone an admin" });
    }
    await db.update(workspaceMembers).set({ role: input.role }).where(eq(workspaceMembers.id, member.id));
    await recordActivity(db, { workspaceId: workspace.id, actorUserId: user.id, eventType: "member.role_changed", summary: `${user.name} made ${member.name} ${input.role === "admin" ? "an admin" : `a ${input.role}`}` });
    return c.body(null, 204);
  });

  /** Removes someone from the workspace and signs them out everywhere. Their past activity stays. */
  routes.post("/members/:userId/remove", async (c) => {
    const { workspace, user } = c.get("auth");
    const member = await manageableMember(c);
    await db.transaction(async (tx) => {
      await tx.delete(workspaceMembers).where(eq(workspaceMembers.id, member.id));
      await tx.delete(sessions).where(eq(sessions.userId, member.userId));
      await tx.delete(passwordResets).where(eq(passwordResets.userId, member.userId));
      await tx.update(users).set({ isActive: false, updatedAt: new Date() }).where(eq(users.id, member.userId));
      await recordActivity(tx, { workspaceId: workspace.id, actorUserId: user.id, eventType: "member.removed", summary: `${user.name} removed ${member.name} from the workspace` });
    });
    return c.body(null, 204);
  });

  return routes;
}
