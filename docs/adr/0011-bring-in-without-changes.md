# 11. Bring in existing sites without changing them

**Status:** accepted, 2026-11-16 · [log §30](../history/feasibility-reconciliation.md#30-bringing-in-existing-railway-and-render-sites-2026-11-16)

## Context
Most early users already run an Instatic site on Railway or Render. Asking them to recreate it
would stop them from trying InstaticKit.

## Decision
InstaticKit lists services in a connected account that run the Instatic image, and judges each:
blocked when it can't be managed safely (no volume, an external database, already managed), noted
when something differs (unreadable key, unpinned version, custom domains). Bringing one in
records it in one transaction and only checks that it answers; nothing changes at the provider.
Removal offers to leave it running (default), stop it, or delete it; on a shared Railway project,
deletion is limited to the site's own service and volume unless the user picks the whole project.

## Consequences
- Low-risk adoption: trying InstaticKit can't break an existing site.
- A second InstaticKit managing the same site can't be detected; the dashboard warns against it.
- Docker sites set up by hand can't be brought in, because the agent only touches its own labelled
  resources.
