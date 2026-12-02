# 1. InstaticKit is a control plane; sites never depend on it

**Status:** accepted, 2026-11-10 · [log §3](../history/feasibility-reconciliation.md#3-revised-technical-architecture)

## Context
InstaticKit manages many websites for one team or agency. If it also served them, an outage
or a bad InstaticKit update would take every site down at once.

## Decision
InstaticKit creates, updates and observes sites, and never sits in their request path. Each
site has its own process, database, uploads and key. Docker sites use `restart: unless-stopped`,
and the edge proxy keeps its own configuration (Caddy's `--resume`), so stopping InstaticKit
or the agent leaves every site serving. Railway and Render sites run entirely at the provider.

## Consequences
- Tested in CI: with InstaticKit and the agent stopped, both test sites keep serving.
- InstaticKit must observe sites, not assume their state (see [0009](0009-drift-observe-only.md)).
- Features that would need InstaticKit in the request path (shared caching, a central CDN) are out
  of scope.
