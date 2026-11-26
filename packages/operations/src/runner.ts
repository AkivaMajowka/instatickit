import { activityEvents, operationLogs, operations, operationSteps, type Db } from "@instatickit/db";
import { createRedactor, type Logger } from "@instatickit/security";
import type { LogStream, OperationStatus } from "@instatickit/shared";
import { and, eq, sql } from "drizzle-orm";
import {
  StepFailure,
  type ClaimedOperation,
  type FailureKind,
  type OperationHandler,
  type OperationState,
  type RunOutcome,
  type StepContext,
  type StepDefinition,
} from "./types";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export type RunnerOptions = {
  workerId: string;
  leaseMs: number;
  log: Logger;
  defaultStepTimeoutMs?: number;
  /** Delay before the next attempt after a retryable failure. */
  backoffMs?: (attempt: number) => number;
  /** Checked between steps; when true the operation is handed back to the queue. */
  shouldStop?: () => boolean;
};

const DEFAULT_STEP_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_LOG_LINE = 8 * 1024;
const MAX_ERROR_MESSAGE = 1000;

export function defaultBackoffMs(attempt: number): number {
  const base = Math.min(5 * 60 * 1000, 2000 * 2 ** Math.max(0, attempt - 1));
  return Math.round(base * (0.8 + Math.random() * 0.4));
}

export class LeaseLostError extends Error {
  constructor(operationId: string) {
    super(`Lost the lease on operation ${operationId}`);
    this.name = "LeaseLostError";
  }
}

class StepTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`Step did not finish within ${Math.round(timeoutMs / 1000)}s`);
    this.name = "StepTimeoutError";
  }
}

/** Every write is conditioned on still holding the lease at the claimed attempt. */
function fence(operation: ClaimedOperation) {
  return and(
    eq(operations.id, operation.id),
    eq(operations.status, "running"),
    eq(operations.leaseOwner, operation.leaseOwner),
    eq(operations.attempt, operation.attempt),
  );
}

async function withFence<T>(db: Db, operation: ClaimedOperation, write: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    const [held] = await tx.select({ id: operations.id }).from(operations).where(fence(operation)).for("update");
    if (!held) throw new LeaseLostError(operation.id);
    return write(tx);
  });
}

/**
 * Settles when the work does, when it times out, or as soon as the controller
 * aborts (lease loss), so a step that ignores its signal cannot keep a runner
 * waiting after the operation has passed to another worker.
 */
function withTimeout<T>(work: Promise<T>, timeoutMs: number, controller: AbortController): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    if (controller.signal.aborted) reject(controller.signal.reason);
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
    timer = setTimeout(() => {
      const error = new StepTimeoutError(timeoutMs);
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

type Classified = { kind: FailureKind; code: string; message: string; retryAfterMs?: number };

/**
 * Unexpected errors are treated as an unknown outcome: the step may have done
 * part of its work. Only steps declared idempotent are simply retried.
 */
function classify(error: unknown, step: StepDefinition<unknown>): Classified {
  if (error instanceof StepFailure) {
    return { kind: error.kind, code: error.code, message: error.message, retryAfterMs: error.retryAfterMs };
  }
  if (error instanceof StepTimeoutError) {
    return { kind: step.idempotent ? "retryable" : "unknown_outcome", code: "STEP_TIMEOUT", message: error.message };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { kind: step.idempotent ? "retryable" : "unknown_outcome", code: "STEP_ERROR", message };
}

/** Finishes an operation that has no handler (for example an unknown type). */
export async function failClaimedOperation(
  db: Db,
  operation: ClaimedOperation,
  code: string,
  message: string,
): Promise<void> {
  await withFence(db, operation, async (tx) => {
    await tx
      .update(operations)
      .set({ status: "failed", errorCode: code, errorMessage: message, finishedAt: new Date(), leaseOwner: null, leaseExpiresAt: null })
      .where(eq(operations.id, operation.id));
    await tx.insert(activityEvents).values({
      workspaceId: operation.workspaceId,
      projectId: operation.projectId,
      actorUserId: operation.requestedBy,
      eventType: "operation.failed",
      summary: `${operation.operationType} failed: ${message}`,
      metadataJson: { operationId: operation.id, operationType: operation.operationType, errorCode: code },
    });
  });
}

/**
 * Runs a claimed operation's remaining steps. Safe to call on an operation
 * that was interrupted part-way: completed steps are skipped, and an
 * interrupted step is reconciled before anything is repeated.
 */
export async function runOperation<I>(
  db: Db,
  operation: ClaimedOperation,
  handler: OperationHandler<I>,
  options: RunnerOptions,
): Promise<RunOutcome> {
  const log = options.log.child({ operationId: operation.id, instanceId: operation.instanceId });
  const secrets: string[] = [];
  const sanitize = (text: string, limit: number) => createRedactor(secrets).string(text).slice(0, limit);
  const lease = new AbortController();
  let leaseLost = false;

  const heartbeat = setInterval(async () => {
    try {
      const renewed = await db
        .update(operations)
        .set({ leaseExpiresAt: sql`now() + make_interval(secs => ${options.leaseMs / 1000}::double precision)` })
        .where(fence(operation))
        .returning({ id: operations.id });
      if (renewed.length === 0) {
        leaseLost = true;
        clearInterval(heartbeat);
        lease.abort(new LeaseLostError(operation.id));
      }
    } catch (error) {
      // A transient database error is not proof the lease is gone; the next beat retries.
      log.warn("lease renewal failed", { error });
    }
  }, Math.max(50, Math.floor(options.leaseMs / 3)));

  const appendLog = async (line: string, stream: LogStream = "system", stepId: string | null = null) => {
    await db.insert(operationLogs).values({ operationId: operation.id, stepId, stream, line: sanitize(line, MAX_LOG_LINE) });
  };

  async function finish(status: OperationStatus, code?: string, message?: string): Promise<RunOutcome> {
    const safeMessage = message ? sanitize(message, MAX_ERROR_MESSAGE) : null;
    await withFence(db, operation, async (tx) => {
      await tx
        .update(operations)
        .set({
          status,
          errorCode: code ?? null,
          errorMessage: safeMessage,
          finishedAt: new Date(),
          leaseOwner: null,
          leaseExpiresAt: null,
        })
        .where(eq(operations.id, operation.id));
      if (status === "cancelled") {
        await tx
          .update(operationSteps)
          .set({ status: "cancelled" })
          .where(and(eq(operationSteps.operationId, operation.id), eq(operationSteps.status, "queued")));
      }
      await tx.insert(activityEvents).values({
        workspaceId: operation.workspaceId,
        projectId: operation.projectId,
        actorUserId: operation.requestedBy,
        eventType: `operation.${status}`,
        summary: safeMessage ? `${handler.label}: ${status.replace("_", " ")} (${safeMessage})` : `${handler.label}: ${status.replace("_", " ")}`,
        metadataJson: { operationId: operation.id, operationType: operation.operationType, ...(code ? { errorCode: code } : {}) },
      });
      // In the same transaction, so the hook's effects appear together with the final status.
      // A savepoint keeps a failing hook from undoing the status itself.
      if (handler.onFinish) {
        try {
          await tx.transaction(async (savepoint) =>
            handler.onFinish!({
              operationId: operation.id,
              workspaceId: operation.workspaceId,
              projectId: operation.projectId,
              instanceId: operation.instanceId,
              hostId: operation.hostId,
              status: status as "succeeded" | "failed" | "cancelled" | "needs_attention",
              errorCode: code ?? null,
              errorMessage: safeMessage,
              state,
              // The transaction offers the same query API the hooks use.
              db: savepoint as unknown as Db,
            }),
          );
        } catch (error) {
          log.error("onFinish hook failed", { error });
        }
      }
    });
    log.info("operation finished", { status, errorCode: code });
    return status as RunOutcome;
  }

  async function requeue(delayMs: number): Promise<RunOutcome> {
    await withFence(db, operation, (tx) =>
      tx
        .update(operations)
        .set({
          status: "queued",
          leaseOwner: null,
          leaseExpiresAt: null,
          runAfter: sql`now() + make_interval(secs => ${delayMs / 1000}::double precision)`,
        })
        .where(eq(operations.id, operation.id)),
    );
    return "requeued";
  }

  async function setStep(
    step: StepDefinition<I>,
    status: OperationStatus,
    extra: { code?: string; message?: string; statePatch?: OperationState; starting?: boolean } = {},
  ) {
    await withFence(db, operation, async (tx) => {
      await tx
        .update(operationSteps)
        .set({
          status,
          ...(extra.starting
            ? { attempt: sql`${operationSteps.attempt} + 1`, startedAt: new Date(), finishedAt: null, errorCode: null, errorMessage: null }
            : { finishedAt: new Date() }),
          ...(extra.code ? { errorCode: extra.code, errorMessage: extra.message ? sanitize(extra.message, MAX_ERROR_MESSAGE) : null } : {}),
        })
        .where(and(eq(operationSteps.operationId, operation.id), eq(operationSteps.stepKey, step.key)));
      if (extra.statePatch) await mergeState(tx, extra.statePatch);
    });
  }

  let state: OperationState = { ...(operation.resultJson ?? {}) };

  async function mergeState(tx: Tx, patch: OperationState) {
    const safe = createRedactor(secrets).value(patch) as OperationState;
    await tx
      .update(operations)
      .set({ resultJson: sql`coalesce(${operations.resultJson}, '{}'::jsonb) || ${JSON.stringify(safe)}::jsonb` })
      .where(eq(operations.id, operation.id));
    state = { ...state, ...safe };
  }

  try {
    if (operation.attempt > operation.attemptLimit) {
      return await finish(
        "needs_attention",
        "ATTEMPTS_EXHAUSTED",
        `Stopped after ${operation.attempt - 1} attempts, which can mean the worker kept crashing on this operation.`,
      );
    }

    let input: I;
    try {
      input = handler.parseInput(operation.inputJson);
    } catch (error) {
      return await finish("failed", "INVALID_INPUT", error instanceof Error ? error.message : String(error));
    }

    // Lay out the full timeline up front so progress is visible from the first step.
    await withFence(db, operation, (tx) =>
      tx
        .insert(operationSteps)
        .values(
          handler.steps.map((step, position) => ({
            operationId: operation.id,
            stepKey: step.key,
            label: step.label,
            position,
            status: "queued" as const,
          })),
        )
        .onConflictDoNothing({ target: [operationSteps.operationId, operationSteps.stepKey] }),
    );
    const rows = await db.select().from(operationSteps).where(eq(operationSteps.operationId, operation.id));
    const rowByKey = new Map(rows.map((row) => [row.stepKey, row]));

    for (const step of handler.steps) {
      const row = rowByKey.get(step.key);
      if (row?.status === "succeeded") continue;

      const [current] = await db
        .select({ cancelRequestedAt: operations.cancelRequestedAt })
        .from(operations)
        .where(eq(operations.id, operation.id));
      if (current?.cancelRequestedAt) {
        if (handler.cancellable) return await finish("cancelled");
        await appendLog("Cancellation was requested, but this operation cannot be cancelled safely. Continuing.");
      }

      if (options.shouldStop?.()) {
        await withFence(db, operation, (tx) =>
          tx
            .update(operations)
            .set({ status: "queued", leaseOwner: null, leaseExpiresAt: null, runAfter: sql`now()` })
            .where(eq(operations.id, operation.id)),
        );
        log.info("operation released for another worker");
        return "released";
      }

      const controller = new AbortController();
      const abortOnLeaseLoss = () => controller.abort(lease.signal.reason);
      lease.signal.addEventListener("abort", abortOnLeaseLoss, { once: true });

      const ctx: StepContext<I> = {
        operation: {
          id: operation.id,
          workspaceId: operation.workspaceId,
          type: operation.operationType,
          providerId: operation.providerId,
          projectId: operation.projectId,
          instanceId: operation.instanceId,
          hostId: operation.hostId,
          attempt: operation.attempt,
          input,
        },
        get state() {
          return state;
        },
        signal: controller.signal,
        log: (line, stream) => appendLog(line, stream, row?.id ?? null),
        checkpoint: (patch) => withFence(db, operation, (tx) => mergeState(tx, patch)),
        registerSecret: (value) => {
          if (value) secrets.push(value);
        },
      };
      const timeoutMs = step.timeoutMs ?? options.defaultStepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;

      try {
        // The previous attempt of this step was interrupted or timed out.
        const interrupted = row?.status === "running" || row?.status === "needs_attention";
        if (interrupted && !step.idempotent) {
          if (!step.reconcile) {
            await setStep(step, "needs_attention", {
              code: "STEP_OUTCOME_UNKNOWN",
              message: "Interrupted with no way to check whether it took effect",
            });
            return await finish(
              "needs_attention",
              "STEP_OUTCOME_UNKNOWN",
              `"${step.label}" was interrupted and may have partially completed. Check the provider, then retry.`,
            );
          }
          await appendLog(`Checking whether "${step.label}" completed before the interruption`);
          const reconciled = await withTimeout(step.reconcile(ctx), timeoutMs, controller);
          if (reconciled.status === "done") {
            await setStep(step, "succeeded", { statePatch: reconciled.state ?? {} });
            await appendLog(`"${step.label}" had already completed`);
            continue;
          }
          if (reconciled.status === "unknown") {
            await setStep(step, "needs_attention", { code: "STEP_OUTCOME_UNKNOWN", message: "Reconciliation was inconclusive" });
            return await finish(
              "needs_attention",
              "STEP_OUTCOME_UNKNOWN",
              `Could not determine whether "${step.label}" took effect. Check the provider, then retry.`,
            );
          }
          await appendLog(`"${step.label}" had not completed; running it again`);
        }

        await setStep(step, "running", { starting: true });
        const patch = await withTimeout(step.run(ctx), timeoutMs, controller);
        await setStep(step, "succeeded", { statePatch: patch ?? {} });
      } catch (error) {
        if (leaseLost || error instanceof LeaseLostError) throw new LeaseLostError(operation.id);
        const failure = classify(error, step as StepDefinition<unknown>);
        await appendLog(`"${step.label}" failed: ${failure.message}`);
        log.warn("step failed", { step: step.key, kind: failure.kind, code: failure.code });

        if (failure.kind === "fatal") {
          await setStep(step, "failed", failure);
          return await finish("failed", failure.code, failure.message);
        }

        const exhausted = operation.attempt >= operation.attemptLimit;
        if (failure.kind === "retryable") {
          await setStep(step, "failed", failure);
          if (exhausted) return await finish("failed", "RETRIES_EXHAUSTED", failure.message);
          return await requeue(failure.retryAfterMs ?? (options.backoffMs ?? defaultBackoffMs)(operation.attempt));
        }

        // Unknown outcome: retrying is only safe after reconciling.
        await setStep(step, "needs_attention", failure);
        if (step.reconcile && !exhausted) {
          return await requeue((options.backoffMs ?? defaultBackoffMs)(operation.attempt));
        }
        return await finish(
          "needs_attention",
          "STEP_OUTCOME_UNKNOWN",
          `"${step.label}" may have partially completed (${failure.message}). Check the provider, then retry.`,
        );
      } finally {
        lease.signal.removeEventListener("abort", abortOnLeaseLoss);
      }
    }

    return await finish("succeeded");
  } catch (error) {
    if (error instanceof LeaseLostError) {
      log.warn("lease lost; another worker owns this operation now");
      return "lease_lost";
    }
    throw error;
  } finally {
    clearInterval(heartbeat);
  }
}
