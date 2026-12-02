# 9. Notice changes made outside InstaticKit; never repair on its own

**Status:** accepted, 2026-11-15 · [log §22](../history/feasibility-reconciliation.md#22-changes-made-outside-instatic-studio-drift-2026-11-15)

## Context
Before this, a site's state only changed when InstaticKit ran an operation, so a site deleted in
Railway's dashboard kept showing "running".

## Decision
The worker checks every live site every five minutes, read-only: agents report their labelled
resources with each heartbeat, and Railway and Render are queried directly. Missing or stopped
resources mark the site as changed outside InstaticKit, with whether data was lost. A stale
heartbeat or rejected token means "unreachable", not "changed". Repairs (restart, recreate,
delete) are offered, never run automatically.

## Consequences
- The dashboard stays truthful about sites people also manage elsewhere.
- Automatic repair could fight a deliberate change, so it's left to the user.
