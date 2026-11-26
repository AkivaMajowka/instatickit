# 5. InstaticKit generates and holds each site's secret key

**Status:** accepted, 2026-11-10 · [log D3, §7](../history/feasibility-reconciliation.md#7-remove-or-defer)

## Context
`INSTATIC_SECRET_KEY` encrypts a site's stored settings. Without the same key, a restored
database is unreadable. Railway and Render can generate secrets themselves, but then InstaticKit
couldn't back the key up.

## Decision
InstaticKit generates the key (base64 of 32 random bytes), stores it encrypted with
`INSTATICKIT_MASTER_KEY` (AES-256-GCM, versioned for rotation) and records its fingerprint. It's
write-once: a database trigger refuses changes outside restore. Backups record the fingerprint,
and restore checks it.

## Consequences
- Backups and restores work across providers.
- `INSTATICKIT_MASTER_KEY` becomes critical and must be backed up separately from the database.
- A brought-in site whose key can't be read is managed without one, and the dashboard says so.
