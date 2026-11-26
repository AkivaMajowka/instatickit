# Implementation plan

> **Superseded in part (2026-11-10):** [feasibility-reconciliation.md](feasibility-reconciliation.md) replaces the mismatch table and the Milestone 1 plan below. In particular, finding 3's root `chown` step is wrong; use Instatic's official two-volume layout instead.

Working notes that go with [product-spec.md](product-spec.md). Spec section 18 asks for this
plan and a list of mismatches between the spec and current Instatic before any code is written.

Checked against Instatic **v0.0.21** (released 2026-10-12) and `main` as of 2026-11-09.

## Where the spec and current Instatic differ

Findings 2 and 3 were reproduced against the real image. The rest come from reading the docs and source.

| # | Spec says | Instatic actually does | What Instatic Studio does |
|---|---|---|---|
| 1 | Pull `ghcr.io/corebunch/instatic:<tag>` | GitHub release tags are `v0.0.21`, image tags are `0.0.21`. `:v0.0.21` does not exist. | `normalizeInstaticVersion` strips the `v` and rejects floating tags like `latest`. |
| 2 | "Check that the selected image supports the host architecture" | Only `linux/amd64` is published. Under emulation on arm64, Bun crashes immediately (`CPU lacks AVX support`, segfault). | Docker preflight **must** block arm64 hosts instead of warning. Local development on Apple Silicon needs an amd64 Docker host, or Colima with Rosetta (`--vm-type vz --vz-rosetta`). Not tried yet. |
| 3 | Mount persistent storage at `/app/storage` | The image runs as uid 1000 (`bun`) and never creates `/app/storage`. A fresh named volume there is owned by root, so the first write fails (`Permission denied`). Instatic's own `docker-image.md` example has this bug. | Docker provisioning adds a step that runs `chown 1000:1000 /app/storage` once as root on the new volume before the app starts. This is verified to fix it. |
| 4 | Set `PUBLIC_ORIGIN` "when needed" | Without it, MCP OAuth discovery returns 503 and CSRF falls back to the `Host` header. It accepts a comma-separated list. | Always set. The profile takes a list (`publicOrigins`) and normalizes it the way Instatic's `normalizeOrigin` does. |
| 5 | One shared port contract | Image default `3001`, Railway template `8080`, Render `10000`. | The profile takes `port` as input. Each adapter supplies its own. |
| 6 | Render: use the official Blueprint | The checked-in Blueprints use `:latest`. Release bundles rewrite them to a semver tag. | The Render adapter must override the image tag so it stays pinned. |
| 7 | Admin URL | The admin lives at `/admin`. The first visit runs Instatic's own owner setup. | `instaticAdminUrl()`. Status stays `awaiting_setup`, and Instatic Studio never claims an owner account exists. |
| 8 | Instatic runtime | Requires Bun `>=1.4.0 <1.5.0`, but only inside its image. | Not relevant to Instatic Studio, which runs on its own Bun. |

### Additions to the spec's schema

- `sessions`: needed for the HTTP-only cookie sessions the spec requires. It stores a SHA-256 of the token, never the token itself.
- `hosts.connection_config_key_version`: `connection_config_encrypted` needs a key version so master keys can rotate, like the other encrypted columns.
- `activity_events` is enforced as append-only by a database trigger (security baseline item 8).

## Milestone 0: Foundation (done)

- [x] Bun workspace monorepo laid out as in spec §7.1
- [x] Full §8.1 schema with Drizzle migrations, plus a migration test
- [x] AES-256-GCM envelope encryption with versioned master keys and per-row context binding
- [x] Redacting structured logger, `SecretValue` wrapper, key-based and pattern-based redaction
- [x] First-run owner setup, safe against concurrent requests (advisory lock)
- [x] argon2id passwords, hashed session tokens, `HttpOnly` + `SameSite=Lax` cookies, `Secure` on https
- [x] Origin-checked CSRF protection, login rate limiting, body size limit, CSP
- [x] Default-deny API auth: only three routes are public, and a test walks every route
- [x] Role policy and workspace-scoped queries
- [x] Dashboard shell: setup, login, Projects, Infrastructure, Activity, Settings
- [x] Self-host Docker Compose stack (non-root, read-only root filesystem, no Docker socket)
- [x] Provider interface, capability gating (`CAPABILITY_NOT_SUPPORTED`), Instatic deployment profile

**Deferred from §7.6:** invitations and member role changes (`POST /invitations`, `PATCH /members/:id`).
The schema and roles are in place. Only the endpoints and UI are missing.

## Milestone 1: Docker provider (next)

Build these in order, each with tests, before any UI polish:

1. **Worker process** (`apps/worker`): claims `operations` with `FOR UPDATE SKIP LOCKED`, runs
   each step as a saga, persists provider resource IDs as soon as they exist, shuts down
   gracefully, and detects stuck operations.
2. **Provisioning boundary**: the worker alone holds Docker access, through a socket proxy that
   allows only the endpoints we need. The public API container never gets the socket.
3. **Docker adapter**:
   - preflight (API version, architecture, which must be amd64, and disk)
   - pull the pinned image
   - create the volume and run the ownership init step
   - start the container on a per-project network
   - wait for `/health` with bounded retries
   - redeploy with the same volume and the same secret key
   - delete, keeping data unless the user opts in
4. **Routing**: Caddy or Traefik with wildcard subdomains under the workspace base domain.
5. **Operations API and UI**: create-project wizard, step timeline, sanitized logs, retry.
6. **Acceptance**: the integration test from §12 M1 (two projects, isolation, redeploy keeps data,
   sites survive Instatic Studio stopping). This must run on an amd64 Docker host; see finding 2.

## Open decisions

- **License**: MIT or Apache-2.0 (spec §15). Instatic is MIT.
- **Setup takeover**: on a fresh public install, whoever reaches `/` first becomes owner.
  Consider an optional `HQ_SETUP_TOKEN` printed in the container logs.
- **Rate limiting behind a proxy**: limits are keyed on the socket address, which is the proxy's
  address when one fronts Instatic Studio. That needs a trusted-proxy setting once routing exists.
