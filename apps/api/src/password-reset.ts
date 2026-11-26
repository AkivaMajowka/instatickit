import { passwordResets, type Db } from "@instatickit/db";
import { createHash, randomBytes } from "node:crypto";

/** Long enough to open the link and choose a password; short enough that a leaked link soon stops working. */
export const RESET_LINK_TTL_MS = 30 * 60_000;

export const hashResetToken = (token: string) => createHash("sha256").update(token).digest("hex");

/**
 * Makes a one-time link that lets `userId` set a new password (feasibility doc
 * §27). Only its hash is stored; the link is shown once to whoever made it.
 */
export async function createResetLink(db: Db, input: { userId: string; publicOrigin: string; createdBy: string | null }) {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + RESET_LINK_TTL_MS);
  await db.insert(passwordResets).values({ userId: input.userId, tokenHash: hashResetToken(token), expiresAt, createdBy: input.createdBy });
  return { url: `${input.publicOrigin.replace(/\/$/, "")}/reset-password?token=${token}`, expiresAt: expiresAt.toISOString() };
}
