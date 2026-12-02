import type { Db, operations } from "@instatickit/db";
import type { LogStream, ProviderId } from "@instatickit/shared";

export type OperationRow = typeof operations.$inferSelect;

/** A row this worker currently holds the lease on. */
export type ClaimedOperation = OperationRow & { leaseOwner: string };

/** Resource IDs and other non-secret facts carried between steps and across restarts. */
export type OperationState = Record<string, unknown>;

/**
 * What a step tells the engine when it cannot finish.
 * - `retryable`: nothing lasting happened, or the step is safe to repeat. Retried with backoff.
 * - `fatal`: retrying cannot help. The operation fails.
 * - `unknown_outcome`: the step may or may not have taken effect (for example a
 *   provider timeout). The engine checks with `reconcile` before doing anything else.
 */
export type FailureKind = "retryable" | "fatal" | "unknown_outcome";

export class StepFailure extends Error {
  constructor(
    readonly kind: FailureKind,
    readonly code: string,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "StepFailure";
  }
}

export const retryable = (code: string, message: string, retryAfterMs?: number) =>
  new StepFailure("retryable", code, message, retryAfterMs);
export const fatal = (code: string, message: string) => new StepFailure("fatal", code, message);
export const unknownOutcome = (code: string, message: string) =>
  new StepFailure("unknown_outcome", code, message);

export type StepContext<I> = {
  operation: {
    id: string;
    workspaceId: string;
    type: string;
    providerId: ProviderId;
    projectId: string | null;
    instanceId: string | null;
    hostId: string | null;
    attempt: number;
    input: I;
  };
  /** Everything checkpointed so far, including by earlier attempts. */
  state: Readonly<OperationState>;
  /** Aborted on step timeout or lease loss. Long-running steps must honour it. */
  signal: AbortSignal;
  /** Appends a sanitized line to the operation's log. */
  log(line: string, stream?: LogStream): Promise<void>;
  /**
   * Persists state immediately, under the lease. Call it as soon as a provider
   * returns a resource ID, so a crash right after cannot lose track of it.
   */
  checkpoint(patch: OperationState): Promise<void>;
  /** Values that must be redacted from this operation's logs and errors. */
  registerSecret(value: string): void;
};

export type ReconcileResult =
  | { status: "done"; state?: OperationState }
  | { status: "not_done" }
  | { status: "unknown" };

export type StepDefinition<I> = {
  key: string;
  label: string;
  timeoutMs?: number;
  /** Running it twice has the same effect as once, so it may be re-run without checking. */
  idempotent?: boolean;
  run(ctx: StepContext<I>): Promise<OperationState | void>;
  /**
   * Called before re-running a step whose previous attempt was interrupted or
   * timed out. Inspects the provider and reports whether the step took effect.
   */
  reconcile?(ctx: StepContext<I>): Promise<ReconcileResult>;
};

export type OperationHandler<I = unknown> = {
  type: string;
  label: string;
  /** Validates the stored input at the boundary; throw to fail the operation. */
  parseInput(raw: unknown): I;
  /** Whether a cancel request is honoured. Cancellation only happens between steps. */
  cancellable: boolean;
  steps: readonly StepDefinition<I>[];
  /**
   * Called once the operation reaches a final status, after it is recorded.
   * Use it to reflect the outcome on the resource (for example, mark an
   * instance failed). Errors here are logged and do not change the outcome.
   */
  onFinish?(event: FinishEvent): Promise<void>;
};

export type FinishEvent = {
  operationId: string;
  workspaceId: string;
  projectId: string | null;
  instanceId: string | null;
  hostId: string | null;
  status: "succeeded" | "failed" | "cancelled" | "needs_attention";
  errorCode: string | null;
  errorMessage: string | null;
  state: Readonly<OperationState>;
  /**
   * Write through this, not a separate connection: it is the transaction that
   * records the final status, so what the hook changes becomes visible at the
   * same moment (a client never sees a finished operation with stale effects).
   */
  db: Db;
};

/**
 * A handler of any input type. A worker's registry holds handlers with
 * different inputs; this is safe because each handler validates its own
 * stored input through parseInput before any step sees it.
 */
// biome-ignore lint/suspicious/noExplicitAny: existential type for a heterogeneous registry
export type AnyOperationHandler = OperationHandler<any>;

export function defineOperation<I>(handler: OperationHandler<I>): OperationHandler<I> {
  const keys = new Set<string>();
  for (const step of handler.steps) {
    if (keys.has(step.key)) throw new Error(`${handler.type} defines step "${step.key}" twice`);
    keys.add(step.key);
  }
  if (keys.size === 0) throw new Error(`${handler.type} defines no steps`);
  return handler;
}

export type RunOutcome =
  | "succeeded"
  | "failed"
  | "cancelled"
  | "needs_attention"
  | "requeued"
  | "released"
  | "lease_lost";
