import { createHash, randomBytes } from "node:crypto";

/** Long enough for someone to get to it; short enough that a forgotten link stops working (feasibility doc §29). */
export const INVITATION_TTL_MS = 7 * 24 * 3_600_000;

export const hashInvitationToken = (token: string) => createHash("sha256").update(token).digest("hex");

/** A random link token; only its hash is stored. */
export function createInvitationToken() {
  const token = randomBytes(32).toString("base64url");
  return { token, tokenHash: hashInvitationToken(token) };
}
