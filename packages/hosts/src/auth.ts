import { AGENT_HEADERS, MAX_CLOCK_SKEW_MS, verifyAgentSignature } from "@instatickit/agent-protocol";
import { agentRequestNonces, hosts, type Db } from "@instatickit/db";
import { and, eq, lt, sql } from "drizzle-orm";
import { AgentAuthError } from "./errors";
import type { HostRow } from "./enrollment";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Authenticates one agent request: the host must be enrolled and not revoked,
 * the signature must match its registered key, the timestamp must be fresh,
 * and the nonce must not have been seen within the skew window.
 */
export async function authenticateAgentRequest(
  db: Db,
  request: {
    headers: (name: string) => string | undefined;
    method: string;
    path: string;
    body: string;
  },
): Promise<HostRow> {
  const hostId = request.headers(AGENT_HEADERS.host);
  if (!hostId || !UUID.test(hostId)) throw new AgentAuthError("missing_headers");

  const [host] = await db.select().from(hosts).where(eq(hosts.id, hostId));
  if (!host) throw new AgentAuthError("unknown_host");
  if (host.status === "revoked") throw new AgentAuthError("revoked");
  if (!host.agentPublicKey) throw new AgentAuthError("not_enrolled");

  const check = verifyAgentSignature({
    publicKey: host.agentPublicKey,
    headers: request.headers,
    method: request.method,
    path: request.path,
    body: request.body,
  });
  if (!check.ok) throw new AgentAuthError(check.reason);

  // A nonce only needs remembering while its timestamp is still acceptable.
  const expiresAt = new Date(check.timestamp + MAX_CLOCK_SKEW_MS * 2);
  const inserted = await db
    .insert(agentRequestNonces)
    .values({ hostId: host.id, nonce: check.nonce, expiresAt })
    .onConflictDoNothing()
    .returning({ nonce: agentRequestNonces.nonce });
  if (inserted.length === 0) throw new AgentAuthError("replay");

  await db
    .delete(agentRequestNonces)
    .where(and(eq(agentRequestNonces.hostId, host.id), lt(agentRequestNonces.expiresAt, sql`now()`)));
  await db.update(hosts).set({ lastSeenAt: sql`now()` }).where(eq(hosts.id, host.id));

  return host;
}
