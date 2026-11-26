import { invitations, passwordResets, sessions, users, workspaceMembers, workspaces } from "@instatickit/db";
import {
  AppError,
  acceptInvitationRequestSchema,
  changePasswordRequestSchema,
  invitationPreviewRequestSchema,
  type InvitationPreviewResponse,
  loginRequestSchema,
  resetPasswordRequestSchema,
  setupRequestSchema,
  slugify,
  type MeResponse,
  type SetupStatusResponse,
} from "@instatickit/shared";
import { and, asc, eq, gt, isNull, ne, sql } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { createHash, timingSafeEqual } from "node:crypto";
import { requestClientAddress } from "../client-address";
import { recordActivity } from "../activity";
import { parseBody } from "../http";
import {
  authenticate,
  clearSessionCookie,
  endSession,
  hashPassword,
  startSession,
  verifyAgainstDecoy,
  verifyPassword,
} from "../session";
import { hashInvitationToken } from "../invitations";
import { hashResetToken } from "../password-reset";
import { SETUP_LOCK_ID } from "../transfer/snapshot";
import type { AppDeps, AppEnv } from "../types";


const WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS_PER_EMAIL = 10;
const MAX_ATTEMPTS_PER_ADDRESS = 100;

const digest = (value: string) => createHash("sha256").update(value).digest();

function setupTokenMatches(supplied: string, expected: string): boolean {
  return timingSafeEqual(digest(supplied), digest(expected));
}

const rateLimited = () =>
  new AppError("RATE_LIMITED", 429, "Too many attempts. Wait a few minutes and try again.");

const setupComplete = () =>
  new AppError("SETUP_ALREADY_COMPLETE", 409, "This InstaticKit installation is already set up.");

export function authRoutes(deps: AppDeps) {
  const { db, limiter, publicOrigin, setupToken, trustedProxies } = deps;
  const routes = new Hono<AppEnv>();

  const clientAddress = (c: Context) => requestClientAddress(c, trustedProxies);

  async function anyUserExists() {
    const [row] = await db.select({ id: users.id }).from(users).limit(1);
    return row !== undefined;
  }

  routes.get("/setup/status", async (c) => {
    const body: SetupStatusResponse = { needsSetup: !(await anyUserExists()) };
    return c.json(body);
  });

  routes.post("/setup", async (c) => {
    if (!limiter.consume(`setup:${clientAddress(c)}`, 20, WINDOW_MS)) throw rateLimited();
    const input = await parseBody(c, setupRequestSchema);
    if (await anyUserExists()) throw setupComplete();
    if (!setupTokenMatches(input.setupToken, setupToken)) {
      throw new AppError("VALIDATION_FAILED", 400, "The setup code is not correct.", {
        setupToken: "Copy the setup code exactly as printed in the InstaticKit logs",
      });
    }

    const passwordHash = await hashPassword(input.password);

    const { user, workspace } = await db.transaction(async (tx) => {
      // Serializes concurrent first-run requests so only one can become owner.
      await tx.execute(sql`select pg_advisory_xact_lock(${SETUP_LOCK_ID})`);
      const [existing] = await tx.select({ id: users.id }).from(users).limit(1);
      if (existing) throw setupComplete();

      const [user] = await tx
        .insert(users)
        .values({ email: input.email, name: input.name, passwordHash, lastLoginAt: new Date() })
        .returning();
      const [workspace] = await tx
        .insert(workspaces)
        .values({
          name: input.workspaceName,
          slug: slugify(input.workspaceName) || "workspace",
          baseDomain: input.baseDomain ?? null,
        })
        .returning();
      if (!user || !workspace) throw new Error("Insert returned no row");

      await tx.insert(workspaceMembers).values({
        workspaceId: workspace.id,
        userId: user.id,
        role: "owner",
      });
      await recordActivity(tx, {
        workspaceId: workspace.id,
        actorUserId: user.id,
        eventType: "workspace.created",
        summary: `${user.name} set up the ${workspace.name} workspace`,
      });
      return { user, workspace };
    });

    await startSession(c, db, user.id, publicOrigin);

    const body: MeResponse = {
      user: { id: user.id, email: user.email, name: user.name },
      role: "owner",
      workspace: {
        id: workspace.id,
        name: workspace.name,
        slug: workspace.slug,
        baseDomain: workspace.baseDomain,
      },
    };
    return c.json(body, 201);
  });

  routes.post("/auth/login", async (c) => {
    const input = await parseBody(c, loginRequestSchema);

    // Checked before hashing so that floods cannot consume hashing capacity.
    const addressAllowed = limiter.consume(
      `login:ip:${clientAddress(c)}`,
      MAX_ATTEMPTS_PER_ADDRESS,
      WINDOW_MS,
    );
    const emailAllowed = limiter.consume(
      `login:email:${input.email}`,
      MAX_ATTEMPTS_PER_EMAIL,
      WINDOW_MS,
    );
    if (!addressAllowed || !emailAllowed) throw rateLimited();

    const [user] = await db.select().from(users).where(eq(users.email, input.email)).limit(1);

    const verified = user
      ? await verifyPassword(input.password, user.passwordHash)
      : (await verifyAgainstDecoy(input.password), false);

    if (!user || !verified || !user.isActive) {
      c.get("log").warn("login rejected");
      throw new AppError("INVALID_CREDENTIALS", 401, "Email or password is incorrect.");
    }

    const [membership] = await db
      .select({ workspaceId: workspaceMembers.workspaceId })
      .from(workspaceMembers)
      .where(eq(workspaceMembers.userId, user.id))
      .orderBy(asc(workspaceMembers.createdAt))
      .limit(1);
    if (!membership) {
      throw new AppError("INVALID_CREDENTIALS", 401, "Email or password is incorrect.");
    }

    await db.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, user.id));
    await startSession(c, db, user.id, publicOrigin);
    await recordActivity(db, {
      workspaceId: membership.workspaceId,
      actorUserId: user.id,
      eventType: "auth.login",
      summary: `${user.name} signed in`,
    });

    return c.body(null, 204);
  });

  /** Changes the signed-in user's password; their other sessions are signed out. */
  routes.post("/auth/password", async (c) => {
    const auth = c.get("auth");
    if (!limiter.consume(`password:${auth.user.id}`, 10, WINDOW_MS)) throw rateLimited();
    const input = await parseBody(c, changePasswordRequestSchema);
    const [user] = await db.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.id, auth.user.id));
    if (!user || !(await verifyPassword(input.currentPassword, user.passwordHash))) {
      throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", { currentPassword: "That isn't your current password" });
    }
    const passwordHash = await hashPassword(input.newPassword);
    await db.transaction(async (tx) => {
      await tx.update(users).set({ passwordHash, updatedAt: new Date() }).where(eq(users.id, auth.user.id));
      await tx.delete(sessions).where(and(eq(sessions.userId, auth.user.id), ne(sessions.id, auth.sessionId)));
      await tx.delete(passwordResets).where(eq(passwordResets.userId, auth.user.id));
    });
    await recordActivity(db, { workspaceId: auth.workspace.id, actorUserId: auth.user.id, eventType: "auth.password_changed", summary: `${auth.user.name} changed their password` });
    return c.body(null, 204);
  });

  /** Sets a new password with a one-time reset link. Every session of that user is signed out. */
  routes.post("/auth/reset-password", async (c) => {
    if (!limiter.consume(`reset:ip:${clientAddress(c)}`, 20, WINDOW_MS)) throw rateLimited();
    const input = await parseBody(c, resetPasswordRequestSchema);
    const invalid = new AppError("VALIDATION_FAILED", 400, "This reset link is invalid, used or expired. Ask for a new one.", { token: "This reset link is invalid, used or expired" });
    const [reset] = await db
      .select()
      .from(passwordResets)
      .where(and(eq(passwordResets.tokenHash, hashResetToken(input.token)), isNull(passwordResets.usedAt), gt(passwordResets.expiresAt, new Date())));
    if (!reset) throw invalid;
    const passwordHash = await hashPassword(input.password);
    const user = await db.transaction(async (tx) => {
      // Claimed in the same statement that checks it, so a link can't be used twice at once.
      const claimed = await tx.update(passwordResets).set({ usedAt: new Date() }).where(and(eq(passwordResets.id, reset.id), isNull(passwordResets.usedAt))).returning();
      if (!claimed.length) throw invalid;
      const [updated] = await tx.update(users).set({ passwordHash, updatedAt: new Date() }).where(eq(users.id, reset.userId)).returning({ id: users.id, name: users.name });
      await tx.delete(sessions).where(eq(sessions.userId, reset.userId));
      await tx.delete(passwordResets).where(and(eq(passwordResets.userId, reset.userId), ne(passwordResets.id, reset.id)));
      return updated!;
    });
    const [membership] = await db.select({ workspaceId: workspaceMembers.workspaceId }).from(workspaceMembers).where(eq(workspaceMembers.userId, user.id)).limit(1);
    if (membership) {
      await recordActivity(db, { workspaceId: membership.workspaceId, actorUserId: user.id, eventType: "auth.password_reset", summary: `${user.name} set a new password with a reset link` });
    }
    return c.body(null, 204);
  });

  // ---- Joining with an invitation (feasibility doc §29) ----

  const invitationGone = () =>
    new AppError("VALIDATION_FAILED", 400, "This invitation is invalid, used, cancelled or expired. Ask for a new one.", { token: "This invitation is invalid, used, cancelled or expired" });

  async function openInvitation(token: string) {
    const [row] = await db
      .select({ invitation: invitations, workspaceName: workspaces.name, invitedBy: users.name })
      .from(invitations)
      .innerJoin(workspaces, eq(workspaces.id, invitations.workspaceId))
      .leftJoin(users, eq(users.id, invitations.createdBy))
      .where(and(eq(invitations.tokenHash, hashInvitationToken(token)), isNull(invitations.acceptedAt), isNull(invitations.revokedAt), gt(invitations.expiresAt, new Date())));
    if (!row) throw invitationGone();
    return row;
  }

  /** What an invitation is for, so the page can say who is joining what, before an account exists. */
  routes.post("/auth/invitation", async (c) => {
    if (!limiter.consume(`invite:ip:${clientAddress(c)}`, 30, WINDOW_MS)) throw rateLimited();
    const { token } = await parseBody(c, invitationPreviewRequestSchema);
    const { invitation, workspaceName, invitedBy } = await openInvitation(token);
    return c.json({ workspaceName, email: invitation.email, role: invitation.role, invitedBy, expiresAt: invitation.expiresAt.toISOString() } satisfies InvitationPreviewResponse);
  });

  /** Creates the account (or brings back a removed member's) with the invitation's email and role, and signs in. */
  routes.post("/auth/accept-invitation", async (c) => {
    if (!limiter.consume(`invite:ip:${clientAddress(c)}`, 30, WINDOW_MS)) throw rateLimited();
    const input = await parseBody(c, acceptInvitationRequestSchema);
    const { invitation, workspaceName } = await openInvitation(input.token);
    const passwordHash = await hashPassword(input.password);
    const user = await db.transaction(async (tx) => {
      // Claimed in the same statement that checks it, so a link can't be used twice at once.
      const claimed = await tx
        .update(invitations)
        .set({ acceptedAt: new Date() })
        .where(and(eq(invitations.id, invitation.id), isNull(invitations.acceptedAt), isNull(invitations.revokedAt)))
        .returning();
      if (!claimed.length) throw invitationGone();
      const [existing] = await tx.select().from(users).where(eq(users.email, invitation.email));
      if (existing) {
        const [membership] = await tx.select({ id: workspaceMembers.id }).from(workspaceMembers).where(eq(workspaceMembers.userId, existing.id));
        if (membership) throw new AppError("CONFLICT", 409, "This email already belongs to a member. Sign in instead.");
      }
      const [user] = existing
        ? await tx.update(users).set({ name: input.name, passwordHash, isActive: true, lastLoginAt: new Date(), updatedAt: new Date() }).where(eq(users.id, existing.id)).returning()
        : await tx.insert(users).values({ email: invitation.email, name: input.name, passwordHash, lastLoginAt: new Date() }).returning();
      await tx.insert(workspaceMembers).values({ workspaceId: invitation.workspaceId, userId: user!.id, role: invitation.role });
      await recordActivity(tx, { workspaceId: invitation.workspaceId, actorUserId: user!.id, eventType: "member.joined", summary: `${user!.name} joined as ${invitation.role}` });
      return user!;
    });
    await startSession(c, db, user.id, publicOrigin);
    const [workspace] = await db.select().from(workspaces).where(eq(workspaces.id, invitation.workspaceId));
    const body: MeResponse = {
      user: { id: user.id, email: user.email, name: user.name },
      role: invitation.role,
      workspace: { id: workspace!.id, name: workspaceName, slug: workspace!.slug, baseDomain: workspace!.baseDomain },
    };
    return c.json(body, 201);
  });

  routes.post("/auth/logout", async (c) => {
    const auth = c.get("auth");
    await endSession(db, auth.sessionId);
    clearSessionCookie(c, publicOrigin);
    await recordActivity(db, {
      workspaceId: auth.workspace.id,
      actorUserId: auth.user.id,
      eventType: "auth.logout",
      summary: `${auth.user.name} signed out`,
    });
    return c.body(null, 204);
  });

  return routes;
}

export { authenticate };
