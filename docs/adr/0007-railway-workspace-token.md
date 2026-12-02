# 7. Railway through a workspace token, OAuth later

**Status:** accepted, 2026-11-10 · [log §20, §21](../history/feasibility-reconciliation.md#21-step-9-design-railway-workspace-token)

## Context
Railway offers OAuth and workspace tokens. OAuth would require every self-hoster to register their
own Railway app, and its behaviour with PKCE and project creation was unverified.

## Decision
Connect Railway with a workspace token, verified on entry and stored encrypted. Read the plan's
limits from `subscriptionPlanLimit` and expose them as capabilities, so the dashboard offers
only what the plan allows (the free plan has no backups or custom domains and sleeps idle
services). One Railway project per site.

## Consequences
- Simple to connect; the token's scope is the whole workspace, which [SECURITY.md](../../SECURITY.md)
  states.
- OAuth can be added later without changing how sites are managed.
