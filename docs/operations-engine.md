# Operations engine

How InstaticKit runs provisioning work (`packages/operations`, run by `apps/worker`). Read this
before writing a provider step.

## Lifecycle

1. **Queueing.** The API calls `enqueueOperation` with an idempotency key. Repeating a request
   with the same key returns the original operation. Reusing a key for a different request is
   an error.
2. **Claiming.** A worker claims the next runnable operation with `FOR UPDATE SKIP LOCKED`.
   That means a queued operation whose backoff has elapsed, or a running one whose lease
   expired because its worker died.
3. **Leases.** Each claim increments `attempt`, which never resets. The lease is renewed every
   third of its length.
4. **Fencing.** Every write is conditioned on `lease_owner` + `attempt`. A worker that lost its
   lease can't write anything more, and stops waiting on its step immediately.
5. **Steps.** Steps run in order. Succeeded steps are skipped on later attempts. Their results
   are merged into `operations.result_json`, which serves as the checkpoint between steps and
   across restarts.
6. **Finishing.** The operation ends `succeeded`, `failed`, `cancelled` or `needs_attention`,
   with an activity event recorded.

## Writing a step

```ts
{
  key: "create_volume",
  label: "Create volume",
  timeoutMs: 60_000,
  idempotent: false,                       // true only if running twice == running once
  async run(ctx) {                         // honour ctx.signal
    const id = await api.createVolume(name, { signal: ctx.signal });
    return { volumeId: id };               // non-secret state only
  },
  async reconcile(ctx) {                   // "did my interrupted attempt take effect?"
    const found = await api.findVolumesByLabel(ctx.operation.id);
    if (found.length === 0) return { status: "not_done" };
    if (found.length === 1) return { status: "done", state: { volumeId: found[0] } };
    return { status: "unknown" };
  },
}
```

Rules:

- **Checkpoint resource IDs immediately.** If a step keeps working after the provider returns
  an ID (for example, waiting for a deploy), call `ctx.checkpoint({ id })` straight away.
- **Classify failures.** Throw `retryable(...)` when nothing lasting happened, `fatal(...)` when
  retrying can't help, and `unknownOutcome(...)` when the provider may have acted. An
  unexpected exception or a timeout counts as an unknown outcome, unless the step is idempotent.
- **An unknown outcome is never retried blindly.** Before a non-idempotent step is re-run after
  an interruption, a timeout or a crash, the engine calls `reconcile`.
  - With no `reconcile`, or an inconclusive one, the operation stops as `needs_attention`.
  - An operator who has checked the provider can then retry with `confirmStepNotApplied`.
- **Tag what you create** so `reconcile` can find it, for example by labelling resources with the
  operation or instance ID.
- **Secrets never go in operation input or state.** Load them by reference inside the step and
  call `ctx.registerSecret(value)` so logs and errors redact them.
- **Cancellation happens only between steps.** A step is never interrupted half-way.
  Operations that aren't safe to stop declare `cancellable: false`.

## Retries and limits

- Retryable failures back off exponentially (2s doubling, capped at 5 minutes, with jitter),
  unless a step sets `retryAfterMs`.
- After `attempt_limit` attempts (default 5), retryable failures end as `failed`
  (`RETRIES_EXHAUSTED`). Repeated crashes end as `needs_attention` (`ATTEMPTS_EXHAUSTED`).
- `retryOperation` raises the limit by another budget.

## Worker shutdown

On SIGTERM the worker stops claiming and lets the current step finish. It then puts the
operation back in the queue, so another worker continues immediately. If the step outlasts
`WORKER_SHUTDOWN_GRACE_MS`, the worker exits anyway. The lease then expires and the next worker
reconciles the interrupted step.
