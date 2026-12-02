import { assertEd25519PublicKey, publicKeyFingerprint, type HostFacts, type ManagedResource } from "@instatickit/agent-protocol";
import { activityEvents, agentCommands, hostEnrollmentTokens, hosts, workspaces, type Db } from "@instatickit/db";
import { and, asc, eq, gt, inArray, isNull, ne, sql } from "drizzle-orm";
import { createHash, randomBytes } from "node:crypto";
import { HostError } from "./errors";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type HostRow = typeof hosts.$inferSelect;

export const ENROLLMENT_TOKEN_TTL_MS = 15 * 60 * 1000;
const TOKEN_PREFIX = "ike_";

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export type IssuedToken = { token: string; expiresAt: Date };

/**
 * Issues a one-time enrollment token. Earlier unused tokens for the host stop
 * working, so only the most recently shown command can enroll it.
 */
async function issueToken(tx: Tx, host: HostRow, createdBy: string | null): Promise<IssuedToken> {
  await tx
    .update(hostEnrollmentTokens)
    .set({ expiresAt: sql`now()` })
    .where(and(eq(hostEnrollmentTokens.hostId, host.id), isNull(hostEnrollmentTokens.usedAt)));

  const token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  const expiresAt = new Date(Date.now() + ENROLLMENT_TOKEN_TTL_MS);
  await tx.insert(hostEnrollmentTokens).values({
    workspaceId: host.workspaceId,
    hostId: host.id,
    tokenHash: hashToken(token),
    expiresAt,
    createdBy,
  });
  return { token, expiresAt };
}

export async function createHost(
  db: Db,
  input: { workspaceId: string; name: string; createdBy: string | null },
): Promise<{ host: HostRow; enrollment: IssuedToken }> {
  return db.transaction(async (tx) => {
    const [host] = await tx.insert(hosts).values({ workspaceId: input.workspaceId, name: input.name }).returning();
    if (!host) throw new Error("Insert returned no row");
    const enrollment = await issueToken(tx, host, input.createdBy);
    await tx.insert(activityEvents).values({
      workspaceId: host.workspaceId,
      actorUserId: input.createdBy,
      eventType: "host.created",
      summary: `Added Docker host ${host.name}`,
      metadataJson: { hostId: host.id },
    });
    return { host, enrollment };
  });
}

export async function reissueEnrollmentToken(
  db: Db,
  input: { workspaceId: string; hostId: string; createdBy: string | null },
): Promise<IssuedToken> {
  return db.transaction(async (tx) => {
    const [host] = await tx
      .select()
      .from(hosts)
      .where(and(eq(hosts.id, input.hostId), eq(hosts.workspaceId, input.workspaceId)))
      .for("update");
    if (!host) throw new HostError("HOST_NOT_FOUND", "Host not found.");
    // An enrolled host gets a token too: enrolling with it reconnects the host with a new agent
    // key, for an agent that lost its data or was reinstalled. Its sites stay attached.
    if (host.status === "revoked") {
      throw new HostError("HOST_REVOKED", "This host was removed. Add it again instead.");
    }
    return issueToken(tx, host, input.createdBy);
  });
}

function factColumns(facts: HostFacts) {
  return {
    agentVersion: facts.agentVersion,
    dockerVersion: facts.dockerVersion,
    os: facts.os,
    architecture: facts.architecture,
    availableDiskBytes: facts.availableDiskBytes,
    allowDataDeletion: facts.allowDataDeletion ?? null,
    instaticKitHostname: facts.instaticKitHostname ?? null,
  };
}

/**
 * Binds an agent's public key to a host: a pending one, or an enrolled one being reconnected
 * (its earlier key stops working). The caller must already have verified that the request was
 * signed by the matching private key.
 */
export async function enrollHost(
  db: Db,
  input: { token: string; publicKey: string; facts: HostFacts },
): Promise<HostRow> {
  try {
    assertEd25519PublicKey(input.publicKey);
  } catch {
    throw new HostError("INVALID_AGENT_KEY", "The agent's public key is not a valid Ed25519 key.");
  }
  const fingerprint = publicKeyFingerprint(input.publicKey);

  return db.transaction(async (tx) => {
    // Single use: only the first request with a valid, unexpired token gets a row back.
    const [token] = await tx
      .update(hostEnrollmentTokens)
      .set({ usedAt: sql`now()` })
      .where(
        and(
          eq(hostEnrollmentTokens.tokenHash, hashToken(input.token)),
          isNull(hostEnrollmentTokens.usedAt),
          gt(hostEnrollmentTokens.expiresAt, sql`now()`),
        ),
      )
      .returning({ hostId: hostEnrollmentTokens.hostId });
    if (!token) {
      throw new HostError("INVALID_ENROLLMENT_TOKEN", "The enrollment token is invalid, expired, or already used.");
    }

    const [host] = await tx.select().from(hosts).where(eq(hosts.id, token.hostId)).for("update");
    if (!host || host.status === "revoked") {
      throw new HostError("HOST_NOT_PENDING", "This host was removed.");
    }
    const reconnecting = host.status !== "pending_enrollment";

    const [keyOwner] = await tx.select({ id: hosts.id }).from(hosts).where(eq(hosts.agentKeyFingerprint, fingerprint));
    if (keyOwner) throw new HostError("AGENT_KEY_IN_USE", "This agent key is already enrolled for another host.");

    const [enrolled] = await tx
      .update(hosts)
      .set({
        status: "online",
        agentPublicKey: input.publicKey,
        agentKeyFingerprint: fingerprint,
        enrolledAt: sql`now()`,
        lastSeenAt: sql`now()`,
        ...factColumns(input.facts),
      })
      .where(eq(hosts.id, host.id))
      .returning();
    await tx.insert(activityEvents).values({
      workspaceId: host.workspaceId,
      eventType: reconnecting ? "host.reconnected" : "host.enrolled",
      summary: reconnecting
        ? `Reconnected ${host.name} with a new agent (${input.facts.architecture}, Docker ${input.facts.dockerVersion})`
        : `Agent enrolled on ${host.name} (${input.facts.architecture}, Docker ${input.facts.dockerVersion})`,
      metadataJson: { hostId: host.id, keyFingerprint: fingerprint },
    });
    return enrolled!;
  });
}

/** What the server InstaticKit runs on is called when it connects by itself. */
export const INSTATICKIT_SERVER_NAME = "InstaticKit's server";

/**
 * The agent on InstaticKit's own server connects by itself, once the workspace exists. The
 * caller has checked the agent's local secret (it runs next to the app) and its signature.
 * If the server is already listed, say after a restore or a lost agent volume, the agent
 * reconnects to it with its new key, so its sites stay attached.
 */
export async function enrollLocalHost(
  db: Db,
  input: { publicKey: string; facts: HostFacts; installHostname: string },
): Promise<HostRow> {
  try {
    assertEd25519PublicKey(input.publicKey);
  } catch {
    throw new HostError("INVALID_AGENT_KEY", "The agent's public key is not a valid Ed25519 key.");
  }
  if (input.facts.instaticKitHostname !== input.installHostname) {
    throw new HostError("NOT_INSTATICKIT_SERVER", "Only the agent on InstaticKit's own server can connect this way.");
  }
  const fingerprint = publicKeyFingerprint(input.publicKey);

  return db.transaction(async (tx) => {
    const [workspace] = await tx.select({ id: workspaces.id }).from(workspaces).orderBy(asc(workspaces.createdAt)).limit(1);
    if (!workspace) throw new HostError("SETUP_PENDING", "InstaticKit isn't set up yet.");
    const [keyOwner] = await tx.select({ id: hosts.id }).from(hosts).where(eq(hosts.agentKeyFingerprint, fingerprint));
    if (keyOwner) throw new HostError("AGENT_KEY_IN_USE", "This agent key is already enrolled for another host.");

    const [existing] = await tx
      .select()
      .from(hosts)
      .where(and(eq(hosts.workspaceId, workspace.id), eq(hosts.instaticKitHostname, input.installHostname), ne(hosts.status, "revoked")))
      .orderBy(asc(hosts.createdAt))
      .limit(1)
      .for("update");
    const columns = {
      status: "online" as const,
      agentPublicKey: input.publicKey,
      agentKeyFingerprint: fingerprint,
      enrolledAt: sql`now()`,
      lastSeenAt: sql`now()`,
      ...factColumns(input.facts),
    };
    let host: HostRow;
    if (existing) {
      [host] = (await tx.update(hosts).set(columns).where(eq(hosts.id, existing.id)).returning()) as [HostRow];
      await tx
        .update(hostEnrollmentTokens)
        .set({ expiresAt: sql`now()` })
        .where(and(eq(hostEnrollmentTokens.hostId, existing.id), isNull(hostEnrollmentTokens.usedAt)));
    } else {
      [host] = (await tx.insert(hosts).values({ workspaceId: workspace.id, name: INSTATICKIT_SERVER_NAME, ...columns }).returning()) as [HostRow];
    }
    await tx.insert(activityEvents).values({
      workspaceId: workspace.id,
      eventType: existing ? "host.reconnected" : "host.enrolled",
      summary: existing
        ? `${host.name} reconnected by itself with a new agent`
        : `Connected ${host.name} by itself (${input.facts.architecture}, Docker ${input.facts.dockerVersion})`,
      metadataJson: { hostId: host.id, keyFingerprint: fingerprint, local: true },
    });
    return host;
  });
}

/** Revoking deletes nothing on the host; it stops the agent from authenticating. */
export async function revokeHost(
  db: Db,
  input: { workspaceId: string; hostId: string; actorUserId: string | null },
): Promise<HostRow> {
  return db.transaction(async (tx) => {
    const [host] = await tx
      .update(hosts)
      .set({ status: "revoked", revokedAt: sql`now()` })
      .where(and(eq(hosts.id, input.hostId), eq(hosts.workspaceId, input.workspaceId)))
      .returning();
    if (!host) throw new HostError("HOST_NOT_FOUND", "Host not found.");

    await tx
      .update(hostEnrollmentTokens)
      .set({ expiresAt: sql`now()` })
      .where(and(eq(hostEnrollmentTokens.hostId, host.id), isNull(hostEnrollmentTokens.usedAt)));
    await tx
      .update(agentCommands)
      .set({ status: "cancelled", finishedAt: sql`now()`, errorCode: "HOST_REVOKED", errorMessage: "The host was revoked." })
      .where(and(eq(agentCommands.hostId, host.id), inArray(agentCommands.status, ["queued", "claimed"])));
    await tx.insert(activityEvents).values({
      workspaceId: host.workspaceId,
      actorUserId: input.actorUserId,
      eventType: "host.revoked",
      summary: `Revoked Docker host ${host.name}`,
      metadataJson: { hostId: host.id },
    });
    return host;
  });
}

export async function recordHeartbeat(db: Db, hostId: string, facts: HostFacts, inventory?: ManagedResource[]): Promise<void> {
  await db
    .update(hosts)
    .set({ lastSeenAt: sql`now()`, ...factColumns(facts), ...(inventory ? { inventoryJson: inventory, inventoryAt: sql`now()` } : {}) })
    .where(and(eq(hosts.id, hostId), eq(hosts.status, "online")));
}
