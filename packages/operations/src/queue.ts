import { operations, operationSteps, type Db } from "@instatickit/db";
import { redact } from "@instatickit/security";
import type { ProviderId } from "@instatickit/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { ClaimedOperation, OperationRow } from "./types";

export const DEFAULT_ATTEMPT_LIMIT = 5;

export type EnqueueInput = {
  workspaceId: string;
  operationType: string;
  providerId: ProviderId;
  idempotencyKey: string;
  projectId?: string | null;
  instanceId?: string | null;
  hostId?: string | null;
  requestedBy?: string | null;
  /** Stored after redaction. Never put secret values here; reference them instead. */
  input?: Record<string, unknown>;
  attemptLimit?: number;
};

export class IdempotencyConflictError extends Error {
  constructor(key: string) {
    super(`Idempotency key "${key}" was already used for a different request`);
    this.name = "IdempotencyConflictError";
  }
}

/**
 * Creates an operation, or returns the existing one when the same request is
 * repeated with the same idempotency key. Reusing a key for a different
 * request is an error rather than a silent no-op.
 */
export async function enqueueOperation(
  db: Db,
  input: EnqueueInput,
): Promise<{ operation: OperationRow; created: boolean }> {
  const values = {
    workspaceId: input.workspaceId,
    operationType: input.operationType,
    providerId: input.providerId,
    idempotencyKey: input.idempotencyKey,
    projectId: input.projectId ?? null,
    instanceId: input.instanceId ?? null,
    hostId: input.hostId ?? null,
    requestedBy: input.requestedBy ?? null,
    inputJson: redact.value(input.input ?? {}) as Record<string, unknown>,
    attemptLimit: input.attemptLimit ?? DEFAULT_ATTEMPT_LIMIT,
  };

  const [created] = await db
    .insert(operations)
    .values(values)
    .onConflictDoNothing({ target: [operations.workspaceId, operations.idempotencyKey] })
    .returning();
  if (created) return { operation: created, created: true };

  const [existing] = await db
    .select()
    .from(operations)
    .where(and(eq(operations.workspaceId, input.workspaceId), eq(operations.idempotencyKey, input.idempotencyKey)));
  if (!existing) throw new Error("Idempotency conflict reported but no operation found");

  const same =
    existing.operationType === values.operationType &&
    existing.providerId === values.providerId &&
    existing.projectId === values.projectId &&
    existing.instanceId === values.instanceId &&
    existing.hostId === values.hostId;
  if (!same) throw new IdempotencyConflictError(input.idempotencyKey);
  return { operation: existing, created: false };
}

/**
 * Takes the next runnable operation: a queued one whose backoff has elapsed,
 * or a running one whose lease expired because its worker died. SKIP LOCKED
 * lets several workers claim concurrently without blocking or double-claiming.
 * Lease times use the database clock, so worker clock skew does not matter.
 */
export async function claimNextOperation(
  db: Db,
  workerId: string,
  leaseMs: number,
): Promise<ClaimedOperation | null> {
  const rows = await db.execute<{ id: string }>(sql`
    update operations
    set status = 'running',
        lease_owner = ${workerId},
        lease_expires_at = now() + make_interval(secs => ${leaseMs / 1000}::double precision),
        attempt = attempt + 1,
        started_at = coalesce(started_at, now())
    where id = (
      select id from operations
      where (status = 'queued' and run_after <= now())
         or (status = 'running' and lease_expires_at < now())
      order by run_after, created_at
      for update skip locked
      limit 1
    )
    returning id`);
  const id = rows[0]?.id;
  if (!id) return null;

  const [operation] = await db.select().from(operations).where(eq(operations.id, id));
  return (operation as ClaimedOperation | undefined) ?? null;
}

export type CancelResult = "cancelled" | "requested" | "finished" | "not_found";

/**
 * Cancels an operation that has not started yet, or asks a running one to stop
 * at its next step boundary. A queued operation that already made progress
 * (a retry waiting on backoff) is only asked, so its handler decides.
 */
export async function requestCancel(db: Db, workspaceId: string, operationId: string): Promise<CancelResult> {
  const scope = and(eq(operations.id, operationId), eq(operations.workspaceId, workspaceId));

  const cancelled = await db
    .update(operations)
    .set({ status: "cancelled", finishedAt: new Date(), cancelRequestedAt: new Date() })
    .where(and(scope, eq(operations.status, "queued"), eq(operations.attempt, 0)))
    .returning({ id: operations.id });
  if (cancelled.length > 0) {
    await db
      .update(operationSteps)
      .set({ status: "cancelled" })
      .where(and(eq(operationSteps.operationId, operationId), eq(operationSteps.status, "queued")));
    return "cancelled";
  }

  const requested = await db
    .update(operations)
    .set({ cancelRequestedAt: new Date() })
    .where(and(scope, inArray(operations.status, ["queued", "running"])))
    .returning({ id: operations.id });
  if (requested.length > 0) return "requested";

  const [exists] = await db.select({ id: operations.id }).from(operations).where(scope);
  return exists ? "finished" : "not_found";
}

export type RetryResult = "queued" | "not_retryable" | "not_found";

/**
 * Re-queues a failed or needs_attention operation. Steps that succeeded are
 * not run again. `confirmStepNotApplied` is for a step whose outcome could not
 * be determined automatically: an operator who has checked the provider
 * declares it safe to run again.
 */
export async function retryOperation(
  db: Db,
  workspaceId: string,
  operationId: string,
  options: { confirmStepNotApplied?: boolean; attemptBudget?: number } = {},
): Promise<RetryResult> {
  const scope = and(eq(operations.id, operationId), eq(operations.workspaceId, workspaceId));

  return db.transaction(async (tx) => {
    const [operation] = await tx.select().from(operations).where(scope).for("update");
    if (!operation) return "not_found";
    if (operation.status !== "failed" && operation.status !== "needs_attention") return "not_retryable";

    if (options.confirmStepNotApplied) {
      await tx
        .update(operationSteps)
        .set({ status: "failed" })
        .where(and(eq(operationSteps.operationId, operationId), eq(operationSteps.status, "needs_attention")));
    }

    await tx
      .update(operations)
      .set({
        status: "queued",
        runAfter: sql`now()`,
        attemptLimit: operation.attempt + (options.attemptBudget ?? DEFAULT_ATTEMPT_LIMIT),
        errorCode: null,
        errorMessage: null,
        finishedAt: null,
        cancelRequestedAt: null,
        leaseOwner: null,
        leaseExpiresAt: null,
      })
      .where(scope);
    return "queued";
  });
}
