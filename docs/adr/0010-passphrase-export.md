# 10. Move InstaticKit with a passphrase-encrypted export

**Status:** accepted, 2026-11-15 · [log §24](../history/feasibility-reconciliation.md#24-step-11-design-instatic-studio-export-and-import-2026-11-15)

## Context
People need to back up InstaticKit itself, move it to a new server, and later move from a
desktop app to a server. The target install has a different master key.

## Decision
Export writes a `.instatickit` file with all of InstaticKit's records (not sessions or transient
tables), encrypted with a passphrase the owner chooses: scrypt for the key, AES-256-GCM over
the gzipped JSON. Import works only on a fresh install, in place of first-run setup, and seals
every secret again under the new master key. Sites don't move; agents reconnect.

## Consequences
- The export holds secrets in plain form inside the encryption, so the passphrase matters.
- Export is owner-only, needs the password again, and is refused while an operation runs.
