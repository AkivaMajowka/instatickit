# 8. Docker backups on the site's own server first

**Status:** accepted, 2026-11-13 · [log §18](../history/feasibility-reconciliation.md#18-step-7-design-docker-backups-sqlite)

## Context
A production SQLite site without backups was the biggest risk after provisioning. Instatic
documents an online backup: a `VACUUM INTO` snapshot, then an archive of the uploads.

## Decision
A backup is one `tar.gz` with the database snapshot (taken first) and the uploads, stored in a
per-site volume on the same host, with a manifest in InstaticKit: version, image digest, key
fingerprint, size and SHA-256. The agent does it inside its closed command set: a fixed snapshot
command in the site's container, then a short-lived helper from the site's own image with no
network and read-only mounts. The site key never touches the server.

## Consequences
- Protects against mistakes, bad updates and corruption, not against losing the server. The
  dashboard says so.
- Off-site copies to storage the user owns are the next step, encrypted with a key wrapped by the
  master key.
