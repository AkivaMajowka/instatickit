import { sessions, users, workspaceMembers, workspaces, type Db } from "@instatickit/db";
import { AppError } from "@instatickit/shared";
import { and, asc, eq, gt } from "drizzle-orm";
import { createHash, randomBytes } from "node:crypto";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { AuthContext } from "./types";

export const SESSION_COOKIE = "instatickit_session";
const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;

const ARGON2 = { algorithm: "argon2id", memoryCost: 65536, timeCost: 3 } as const;

export function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(password, ARGON2);
}

export function verifyPassword(password: string, hash: string): Promise<boolean> {
  return Bun.password.verify(password, hash);
}

let decoyHash: Promise<string> | undefined;

/** Spends the same time as a real check, so unknown emails are not distinguishable by timing. */
export async function verifyAgainstDecoy(password: string): Promise<void> {
  decoyHash ??= hashPassword(randomBytes(32).toString("hex"));
  await Bun.password.verify(password, await decoyHash);
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

const isSecureOrigin = (publicOrigin: string) => publicOrigin.startsWith("https:");

export async function startSession(
  c: Context,
  db: Pick<Db, "insert">,
  userId: string,
  publicOrigin: string,
): Promise<void> {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await db.insert(sessions).values({ userId, tokenHash: hashToken(token), expiresAt });

  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "Lax",
    secure: isSecureOrigin(publicOrigin),
    path: "/",
    expires: expiresAt,
  });
}

export function clearSessionCookie(c: Context, publicOrigin: string): void {
  deleteCookie(c, SESSION_COOKIE, { path: "/", secure: isSecureOrigin(publicOrigin) });
}

export async function endSession(db: Db, sessionId: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.id, sessionId));
}

export async function authenticate(c: Context, db: Db): Promise<AuthContext> {
  const token = getCookie(c, SESSION_COOKIE);
  const unauthenticated = new AppError("UNAUTHENTICATED", 401, "Sign in to continue.");
  if (!token) throw unauthenticated;

  const [row] = await db
    .select({
      sessionId: sessions.id,
      userId: users.id,
      email: users.email,
      name: users.name,
      role: workspaceMembers.role,
      workspaceId: workspaces.id,
      workspaceName: workspaces.name,
      workspaceSlug: workspaces.slug,
      baseDomain: workspaces.baseDomain,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .innerJoin(workspaceMembers, eq(workspaceMembers.userId, users.id))
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .where(
      and(
        eq(sessions.tokenHash, hashToken(token)),
        gt(sessions.expiresAt, new Date()),
        eq(users.isActive, true),
      ),
    )
    .orderBy(asc(workspaceMembers.createdAt))
    .limit(1);

  if (!row) throw unauthenticated;

  return {
    sessionId: row.sessionId,
    user: { id: row.userId, email: row.email, name: row.name },
    role: row.role,
    workspace: {
      id: row.workspaceId,
      name: row.workspaceName,
      slug: row.workspaceSlug,
      baseDomain: row.baseDomain,
    },
  };
}
