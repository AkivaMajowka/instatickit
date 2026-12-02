# 6. One deployment profile per provider, following Instatic's official setups

**Status:** accepted, 2026-11-10 · [log D1, §3.3](../history/feasibility-reconciliation.md#33-deployment-profiles-replaces-the-single-profile)

## Context
The original spec assumed one storage layout. Instatic actually documents three: two volumes on
a VPS, and one volume under `/app/storage` on Railway and Render, with different ports and
origin handling. Diverging from them would make Instatic's own docs and support wrong for
InstaticKit's sites.

## Decision
Each provider has a versioned profile (`docker-vps-v1`, `railway-v1`, `render-v1`) that matches
Instatic's official setup: port, mounts, `DATABASE_URL`, `UPLOADS_DIR` and origin. Versions
are pinned and the image digest is recorded at deploy time. Sites use SQLite on a volume.

## Consequences
- A site created by InstaticKit looks exactly like one set up by hand, which also makes bringing
  in existing sites possible ([0011](0011-bring-in-without-changes.md)).
- No replicas or zero-downtime deploys: SQLite allows one writer, and Instatic doesn't support
  more than one app container.
- Postgres-backed sites are a later profile variant.
