# 4. Durable operations in Postgres, with leases and fencing

**Status:** accepted, 2026-11-10 · [log §10](../history/feasibility-reconciliation.md#10-step-1-status-operations-engine-done) · [operations-engine.md](../operations-engine.md)

## Context
Creating a site takes minutes and many calls to Docker or a provider API. Any of them can fail or
time out, and the worker can be restarted half-way. Retrying blindly would create duplicate
projects, volumes or services.

## Decision
Every change is an operation stored in Postgres with ordered steps. Workers claim operations with
`FOR UPDATE SKIP LOCKED` and hold a renewed lease. Every write is conditioned on the lease owner
and attempt, so a worker that lost its lease can't write. Finished steps store their results as
checkpoints and are skipped on retry. A timeout is an unknown outcome that the step must
reconcile by looking before acting. Requests carry idempotency keys.

## Consequences
- No Redis or message broker to run: the self-hosted stack is the app, the worker, Postgres and
  the agent.
- Steps must be written to be idempotent; this is the main rule for contributors.
- Operation history and logs come for free and are shown in the dashboard.
