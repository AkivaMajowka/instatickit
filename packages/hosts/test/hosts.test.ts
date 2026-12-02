import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  AGENT_PATHS,
  generateAgentKeyPair,
  signAgentRequest,
  type AgentKeyPair,
  type HostFacts,
} from "@instatickit/agent-protocol";
import { agentCommands, hostEnrollmentTokens, hosts, operations, workspaces } from "@instatickit/db";
import { resetTestDatabase, testDb, truncateAllTables } from "@instatickit/db/testing";
import { eq, sql } from "drizzle-orm";
import {
  AgentAuthError,
  HostError,
  authenticateAgentRequest,
  claimAgentCommand,
  completeAgentCommand,
  createHost,
  dispatchAgentCommand,
  enrollHost,
  reissueEnrollmentToken,
  revokeHost,
  waitForAgentCommand,
} from "../src";

const db = testDb();
let workspaceId: string;

const facts: HostFacts = {
  agentVersion: "0.1.0",
  dockerVersion: "29.5.2",
  dockerApiVersion: "1.54",
  os: "Ubuntu 24.04",
  architecture: "amd64",
  availableDiskBytes: 50_000_000_000,
};

beforeAll(resetTestDatabase);
beforeEach(async () => {
  await truncateAllTables(db);
  const [workspace] = await db.insert(workspaces).values({ name: "Studio", slug: "studio" }).returning();
  workspaceId = workspace!.id;
});

async function enrolledHost(name = "vps-1") {
  const { host, enrollment } = await createHost(db, { workspaceId, name, createdBy: null });
  const keys = generateAgentKeyPair();
  await enrollHost(db, { token: enrollment.token, publicKey: keys.publicKey, facts });
  return { hostId: host.id, keys };
}

function signedRequest(hostId: string, keys: AgentKeyPair, body = "{}", path: string = AGENT_PATHS.heartbeat, now?: number) {
  const headers = signAgentRequest({ privateKeyPem: keys.privateKeyPem, hostId, method: "POST", path, body, now });
  return { headers: (name: string) => headers[name], method: "POST", path, body };
}

async function operationFor(hostId: string, key = "op") {
  const [operation] = await db
    .insert(operations)
    .values({ workspaceId, providerId: "docker", operationType: "host.preflight", idempotencyKey: key, hostId })
    .returning();
  return operation!;
}

describe("enrollment", () => {
  test("binds the agent key and facts to the host", async () => {
    const { hostId, keys } = await enrolledHost();
    const [host] = await db.select().from(hosts).where(eq(hosts.id, hostId));
    expect(host).toMatchObject({ status: "online", agentPublicKey: keys.publicKey, architecture: "amd64", dockerVersion: "29.5.2" });
    expect(host?.agentKeyFingerprint).toStartWith("SHA256:");
  });

  test("stores only a hash of the token", async () => {
    const { enrollment } = await createHost(db, { workspaceId, name: "vps", createdBy: null });
    const [row] = await db.select().from(hostEnrollmentTokens);
    expect(enrollment.token).toStartWith("ike_");
    expect(row?.tokenHash).not.toContain(enrollment.token);
  });

  test("a token works only once", async () => {
    const { enrollment } = await createHost(db, { workspaceId, name: "vps", createdBy: null });
    await enrollHost(db, { token: enrollment.token, publicKey: generateAgentKeyPair().publicKey, facts });
    await expect(enrollHost(db, { token: enrollment.token, publicKey: generateAgentKeyPair().publicKey, facts })).rejects.toThrow(
      "invalid, expired, or already used",
    );
  });

  test("concurrent enrollments with one token: exactly one wins", async () => {
    const { enrollment } = await createHost(db, { workspaceId, name: "vps", createdBy: null });
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => enrollHost(db, { token: enrollment.token, publicKey: generateAgentKeyPair().publicKey, facts })),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  });

  test("an expired token is rejected", async () => {
    const { enrollment } = await createHost(db, { workspaceId, name: "vps", createdBy: null });
    await db.update(hostEnrollmentTokens).set({ expiresAt: sql`now() - interval '1 second'` });
    await expect(enrollHost(db, { token: enrollment.token, publicKey: generateAgentKeyPair().publicKey, facts })).rejects.toThrow(HostError);
  });

  test("reissuing a token invalidates the previous one", async () => {
    const { host, enrollment } = await createHost(db, { workspaceId, name: "vps", createdBy: null });
    const fresh = await reissueEnrollmentToken(db, { workspaceId, hostId: host.id, createdBy: null });
    await expect(enrollHost(db, { token: enrollment.token, publicKey: generateAgentKeyPair().publicKey, facts })).rejects.toThrow(HostError);
    await enrollHost(db, { token: fresh.token, publicKey: generateAgentKeyPair().publicKey, facts });
  });

  test("an enrolled host can be given a token to reconnect, a revoked one cannot", async () => {
    const { hostId } = await enrolledHost();
    const reconnect = await reissueEnrollmentToken(db, { workspaceId, hostId, createdBy: null });
    expect(reconnect.token).toStartWith("ike_");
    await revokeHost(db, { workspaceId, hostId, actorUserId: null });
    await expect(reissueEnrollmentToken(db, { workspaceId, hostId, createdBy: null })).rejects.toThrow("removed");
  });

  test("one agent key cannot enroll two hosts", async () => {
    const { keys } = await enrolledHost("a");
    const { enrollment } = await createHost(db, { workspaceId, name: "b", createdBy: null });
    await expect(enrollHost(db, { token: enrollment.token, publicKey: keys.publicKey, facts })).rejects.toThrow("already enrolled for another host");
  });

  test("non-Ed25519 keys are rejected", async () => {
    const { enrollment } = await createHost(db, { workspaceId, name: "vps", createdBy: null });
    await expect(enrollHost(db, { token: enrollment.token, publicKey: "bm90LWEta2V5", facts })).rejects.toThrow("Ed25519");
  });
});

describe("agent request authentication", () => {
  async function failure(request: ReturnType<typeof signedRequest>) {
    try {
      await authenticateAgentRequest(db, request);
    } catch (error) {
      return (error as AgentAuthError).reason;
    }
    return "accepted";
  }

  test("accepts a signed request and records the host as seen", async () => {
    const { hostId, keys } = await enrolledHost();
    await db.update(hosts).set({ lastSeenAt: sql`now() - interval '1 hour'` });
    const host = await authenticateAgentRequest(db, signedRequest(hostId, keys));
    expect(host.id).toBe(hostId);
    const [row] = await db.select().from(hosts);
    expect(Date.now() - row!.lastSeenAt!.getTime()).toBeLessThan(5000);
  });

  test("rejects a replayed request", async () => {
    const { hostId, keys } = await enrolledHost();
    const request = signedRequest(hostId, keys);
    expect(await failure(request)).toBe("accepted");
    expect(await failure(request)).toBe("replay");
  });

  test("rejects another host's key", async () => {
    const a = await enrolledHost("a");
    const b = await enrolledHost("b");
    expect(await failure(signedRequest(a.hostId, b.keys))).toBe("bad_signature");
  });

  test("rejects a stale timestamp", async () => {
    const { hostId, keys } = await enrolledHost();
    expect(await failure(signedRequest(hostId, keys, "{}", AGENT_PATHS.heartbeat, Date.now() - 120_000))).toBe("clock_skew");
  });

  test("rejects a request signed for a different endpoint", async () => {
    const { hostId, keys } = await enrolledHost();
    const request = signedRequest(hostId, keys, "{}", AGENT_PATHS.heartbeat);
    expect(await failure({ ...request, path: AGENT_PATHS.claim })).toBe("bad_signature");
  });

  test("rejects hosts that are revoked, pending, or unknown", async () => {
    const { hostId, keys } = await enrolledHost();
    await revokeHost(db, { workspaceId, hostId, actorUserId: null });
    expect(await failure(signedRequest(hostId, keys))).toBe("revoked");

    const { host: pending } = await createHost(db, { workspaceId, name: "pending", createdBy: null });
    expect(await failure(signedRequest(pending.id, keys))).toBe("not_enrolled");
    expect(await failure(signedRequest(crypto.randomUUID(), keys))).toBe("unknown_host");
  });
});

describe("commands", () => {
  test("dispatching the same step twice attaches to one command", async () => {
    const { hostId } = await enrolledHost();
    const operation = await operationFor(hostId);
    const input = { workspaceId, hostId, operationId: operation.id, stepKey: "run_preflight", type: "preflight" as const, payload: {} };
    const first = await dispatchAgentCommand(db, input);
    const second = await dispatchAgentCommand(db, input);
    expect(second.id).toBe(first.id);
    expect(await db.select().from(agentCommands)).toHaveLength(1);
  });

  test("payloads are validated before they are queued", async () => {
    const { hostId } = await enrolledHost();
    const operation = await operationFor(hostId);
    await expect(
      dispatchAgentCommand(db, {
        workspaceId,
        hostId,
        operationId: operation.id,
        stepKey: "s",
        type: "preflight",
        payload: { imageRef: "docker.io/library/alpine:3" },
      }),
    ).rejects.toThrow("Invalid preflight payload");
  });

  test("claim, answer, and read back", async () => {
    const { hostId } = await enrolledHost();
    const operation = await operationFor(hostId);
    const command = await dispatchAgentCommand(db, { workspaceId, hostId, operationId: operation.id, stepKey: "s", type: "list_managed_resources", payload: {} });

    const claimed = await claimAgentCommand(db, hostId);
    expect(claimed).toMatchObject({ id: command.id, attempt: 1, type: "list_managed_resources" });
    expect(await claimAgentCommand(db, hostId)).toBeNull();

    expect(await completeAgentCommand(db, hostId, { commandId: command.id, attempt: 1, status: "succeeded", result: { resources: [] } })).toBe("accepted");
    expect(await waitForAgentCommand(db, command.id)).toEqual({ status: "succeeded", result: { resources: [] } });
  });

  test("a host only receives its own commands", async () => {
    const a = await enrolledHost("a");
    const b = await enrolledHost("b");
    const operation = await operationFor(a.hostId);
    await dispatchAgentCommand(db, { workspaceId, hostId: a.hostId, operationId: operation.id, stepKey: "s", type: "list_managed_resources", payload: {} });
    expect(await claimAgentCommand(db, b.hostId)).toBeNull();
  });

  test("a late answer from an earlier delivery is discarded", async () => {
    const { hostId } = await enrolledHost();
    const operation = await operationFor(hostId);
    const command = await dispatchAgentCommand(db, { workspaceId, hostId, operationId: operation.id, stepKey: "s", type: "list_managed_resources", payload: {} });
    await claimAgentCommand(db, hostId);
    // The first delivery's lease runs out and the command is delivered again.
    await db.update(agentCommands).set({ leaseExpiresAt: sql`now() - interval '1 second'` });
    expect((await claimAgentCommand(db, hostId))?.attempt).toBe(2);

    expect(await completeAgentCommand(db, hostId, { commandId: command.id, attempt: 1, status: "succeeded", result: { resources: [] } })).toBe("stale");
    expect(await completeAgentCommand(db, hostId, { commandId: command.id, attempt: 2, status: "succeeded", result: { resources: [] } })).toBe("accepted");
  });

  test("a result that does not match the protocol fails the command", async () => {
    const { hostId } = await enrolledHost();
    const operation = await operationFor(hostId);
    const command = await dispatchAgentCommand(db, { workspaceId, hostId, operationId: operation.id, stepKey: "s", type: "preflight", payload: {} });
    await claimAgentCommand(db, hostId);
    expect(await completeAgentCommand(db, hostId, { commandId: command.id, attempt: 1, status: "succeeded", result: { ok: "yes" } })).toBe("invalid_result");
    expect(await waitForAgentCommand(db, command.id)).toMatchObject({ status: "failed", error: { code: "INVALID_RESULT", retryable: false } });
  });

  test("a command nobody picked up expires and is never delivered", async () => {
    const { hostId } = await enrolledHost();
    const operation = await operationFor(hostId);
    const command = await dispatchAgentCommand(db, { workspaceId, hostId, operationId: operation.id, stepKey: "s", type: "list_managed_resources", payload: {} });
    await db.update(agentCommands).set({ notAfter: sql`now() - interval '1 second'` });

    expect(await claimAgentCommand(db, hostId)).toBeNull();
    expect(await waitForAgentCommand(db, command.id)).toEqual({ status: "expired" });
  });

  test("a failed command is re-queued in place when its step is retried", async () => {
    const { hostId } = await enrolledHost();
    const operation = await operationFor(hostId);
    const input = { workspaceId, hostId, operationId: operation.id, stepKey: "s", type: "list_managed_resources" as const, payload: {} };
    const command = await dispatchAgentCommand(db, input);
    await claimAgentCommand(db, hostId);
    await completeAgentCommand(db, hostId, {
      commandId: command.id,
      attempt: 1,
      status: "failed",
      error: { code: "DOCKER_UNAVAILABLE", message: "socket missing", retryable: true },
    });

    const again = await dispatchAgentCommand(db, input);
    expect(again).toMatchObject({ id: command.id, status: "queued" });
    expect((await claimAgentCommand(db, hostId))?.attempt).toBe(2);
  });

  test("revoking a host cancels its pending commands", async () => {
    const { hostId } = await enrolledHost();
    const operation = await operationFor(hostId);
    const command = await dispatchAgentCommand(db, { workspaceId, hostId, operationId: operation.id, stepKey: "s", type: "list_managed_resources", payload: {} });
    await revokeHost(db, { workspaceId, hostId, actorUserId: null });
    expect(await waitForAgentCommand(db, command.id)).toMatchObject({ status: "failed", error: { code: "HOST_REVOKED" } });
  });

  test("waiting can be aborted", async () => {
    const { hostId } = await enrolledHost();
    const operation = await operationFor(hostId);
    const command = await dispatchAgentCommand(db, { workspaceId, hostId, operationId: operation.id, stepKey: "s", type: "list_managed_resources", payload: {} });
    const controller = new AbortController();
    const waiting = waitForAgentCommand(db, command.id, { signal: controller.signal, pollMs: 20 });
    controller.abort(new Error("step timed out"));
    await expect(waiting).rejects.toThrow("step timed out");
  });
});
