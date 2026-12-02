# Technical feasibility reconciliation

**Date:** 2026-11-10
**Instatic checked:** release `v0.0.21` (2026-10-12) and `main` at `2e6b426` (2026-10-29)
**Inputs:**
- [product-spec.md](product-spec.md), used as the requirements
- Instatic source and deployment docs, read directly
- Railway and Render API documentation
- Probes against the real `ghcr.io/corebunch/instatic:0.0.21` image

This document replaces the mismatch table in [implementation-plan.md](implementation-plan.md).
It does not change the product vision. Its purpose is to find architectural problems before
Milestone 1 code is written.

Evidence labels used below:
- **[src]**: read in Instatic source
- **[doc]**: Instatic docs
- **[probe]**: reproduced against the real image
- **[ext]**: provider documentation
- **[unverified]**: needs a spike before relying on it

---

## 1. Discrepancy report

### 1.1 Instatic runtime contract

| # | Spec assumption | Reality | Severity | Consequence |
|---|---|---|---|---|
| D1 | One storage layout: `sqlite:/app/storage/data/cms.db`, `UPLOADS_DIR=/app/storage/uploads` (spec §6.2) | Three official layouts. **VPS Compose:** two volumes, `/app/data` (SQLite) and `/app/uploads`. **Railway and Render:** one mount at `/app/storage` with `data/` and `uploads/` under it. [doc][src] | High | The spec's Docker sequence uses the Railway layout on Docker. **[probe]** On Docker that layout fails: a fresh volume at `/app/storage` is root-owned, the image runs as uid 1000, and the first write fails with `Permission denied`. Instatic's own `docker-image.md` example has this bug. The official VPS layout works with no extra step [probe], because the image creates `/app/data` and `/app/uploads` owned by `bun` and Docker copies that ownership into new named volumes. **Profiles must be per provider.** |
| D2 | Check that the image supports the host architecture | Every published tag (`latest`, `0.0.21`, `0.0.20`) is `linux/amd64` only [probe], and the release workflow pins `platforms: linux/amd64` [src]. There is no `linux-arm64` server tarball either. **[probe]** Under QEMU on arm64, Bun crashes at startup (`CPU lacks AVX support`, segfault). | High | Preflight must **block** a host whose architecture isn't in the image manifest. A warning is not enough: emulation does not "work slowly", it crashes. The developer Mac (arm64) cannot run real instances, so end-to-end tests need an amd64 runner. |
| D3 | `INSTATIC_SECRET_KEY` is optional at runtime and Instatic Studio generates it | It must be base64 of exactly 32 bytes [src `masterKey.ts`]. It is loaded lazily: boot succeeds without it, but in production saving AI credentials, plugin secrets or TOTP fails [src]. Every encrypted row stores a **key fingerprint** (first 16 hex chars of SHA-256 of the key) [src], so restoring with the wrong key fails visibly rather than silently. The Railway template (`${{secret(...)}}`) and the Render Blueprint (`generateValue: true`) let the **platform** generate the key. | High | If the platform generates the key, Instatic Studio never holds it, so it can't back it up or restore it. **Instatic Studio must generate the key on every provider and push it as a plain variable.** Store its fingerprint so a restore can be checked against Instatic's own fingerprints. |
| D4 | `PUBLIC_ORIGIN` only "when needed" | A comma-separated list. It sets CSRF's expected origin and the MCP OAuth issuer, and without it MCP OAuth discovery returns 503 [doc][src]. Railway and Render values are auto-detected from `RAILWAY_PUBLIC_DOMAIN` / `RENDER_EXTERNAL_URL`. | Medium | Always set it on Docker. On Railway, set it explicitly, as the official template does. On Render, auto-detection is acceptable until a custom domain exists. |
| D5 | `TRUSTED_PROXY_CIDRS` "only when the proxy network is known" | Used **only** to attribute client IPs (audit logs, rate-limit keys), never for CSRF [src][doc]. Instatic's TLS overlay defaults it to `172.16.0.0/12`. | Medium | Never derive one from the other. On Docker, set it to the exact subnet of the per-instance network that the edge proxy uses. That's known because we create the network. Never broader. On Railway and Render, omit it. |
| D6 | Runtime variables are the seven in spec §3.2 | The source also reads: `HOST`, `INSTATIC_SHUTDOWN_TOKEN`, `INSTATIC_FORM_SECRET` (falls back to `INSTATIC_SECRET_KEY`, then to a random value per process), `RUNTIME_CACHE_DIR` (defaults to the OS temp dir), `NPM_REGISTRY_URL`, `RENDER_CACHE_MAX_ENTRIES`, `IMAGE_VARIANT_WORKER_POOL_SIZE` [src]. | Low | Don't set any of them by default. The container must keep a writable `/tmp` (the runtime npm cache lives there), so **never run Instatic containers with a read-only root filesystem** unless a tmpfs is mounted. Form challenges are signed with the secret key, which is another reason to keep it stable. |
| D7 | Health check = `/health` | `/health` returns `{"status":"ok"}` from a static handler. It never touches the database [src `router.ts`]. Migrations run before the server listens, so a first `ok` does mean "booted and migrated". | Medium | `/health` is a liveness signal, not proof the site works. Instatic Studio should combine three things: container health, an internal `/health` probe, and a probe **through the edge proxy** by hostname, which checks routing and TLS. `running` requires all three. If container health passes but the routed probe fails, the status is `degraded`. |
| D8 | Postgres enables more admin writers and "more than one app container" (spec §3.2) | Instatic's architecture doc claims "multi-instance HA on Postgres" via advisory locks. But the source keeps a lot of state in one process: the collab WebSocket relay, row-write notifications, the Layer B render cache (each process evicts only its own copy), the form challenge store, and uploads on local disk [src][doc]. The Render guide itself says scale-out waits until "the app storage layer moves off local disk". | High | **Postgres does not enable horizontal scaling.** Never offer replicas or `numInstances > 1`. Postgres keeps uploads on a persistent filesystem and splits backups into two parts. |
| D9 | Backups: database + uploads + key (spec §10) | Correct, and Instatic documents the methods [doc `backup-restore.md`]: SQLite online snapshot via `VACUUM INTO` inside the container, a tar of uploads, and `pg_dump` for Postgres. The in-app **Export site** ZIP excludes accounts, secrets, plugins and config, and needs an admin session [doc `site-transfer.md`]. | Medium | Instatic Studio cannot use Export site (it would need Instatic admin credentials, which the spec forbids). Backups must be filesystem-level, done by the agent. The database snapshot and the uploads archive are not atomic together: take the database first, then uploads, so every referenced file exists. Document that limit. |
| D10 | `awaiting_setup` until setup is confirmed; no invented APIs | `GET /admin/api/cms/setup/status` and `POST /admin/api/cms/setup` exist, are **unauthenticated**, and are **undocumented** (internal to the admin SPA) [src]. | Medium | Don't depend on the status endpoint, since it isn't a published contract. Instatic Studio asks the user to confirm setup, as the spec says. If we ever want automatic detection, ask upstream to document the endpoint first. |
| D11 | (not in spec) | **Setup takeover.** The first person to call `POST /admin/api/cms/setup` on a fresh instance becomes its owner [src]. Instatic Studio would publish brand-new, unclaimed sites on predictable subdomains, and each hostname appears in Certificate Transparency logs once a certificate is issued. Scanners watch those logs. | **Critical** | On Docker, where Instatic Studio controls the proxy, **gate new instances at the edge proxy** until the user confirms Instatic setup is done. Only browsers holding a claim cookie, set by a one-time link from Instatic Studio, get through. No Instatic API is involved. Railway and Render can't be gated, so the UI must warn and push the user to finish setup immediately. Instatic Studio's own `/setup` has the same weakness (see §2.6). |
| D12 | Update, then "rollback if supported" | Migrations run forward-only on boot [src]. Running an older image against a migrated database is undefined. | Medium | Remove image rollback from the MVP. Recovery means restoring a backup taken before the update. |
| D13 | Version pinning | Git tags are `v0.0.21`, image tags `0.0.21` [probe]. The Render Blueprint ships `:latest` [src]. | Low | Already handled by `normalizeInstaticVersion`. Also record the **image digest** at deploy time, so a redeploy is reproducible even if a tag moves. |

### 1.2 Provider facts

| # | Topic | Finding |
|---|---|---|
| P1 | Railway API | GraphQL at `https://backboard.railway.com/graphql/v2` [ext]. Documented operations:<br>• projects: `projectCreate` (accepts `workspaceId`)<br>• services: `serviceCreate` with `source: { image }`, `serviceInstanceUpdate` (healthcheck path, region, `numReplicas`, restart policy), `serviceDelete`<br>• variables: `variableCollectionUpsert` (with `skipDeploys`)<br>• volumes: `volumeCreate`, `volumeDelete`<br>• volume backups: `volumeInstanceBackupCreate` / `Restore` / `List` / `Lock`<br>• domains: `serviceDomainCreate`, `customDomainCreate`<br>• deployments: `serviceInstanceDeploy(V2)`, `serviceInstanceRedeploy`, `deployments`, `deploymentLogs`<br>Errors arrive with HTTP 200 in an `errors` array. Rate limits: 1,000 requests/hour on Hobby, 10,000 on Pro. **[unverified]** Changing an existing service's image is not documented, and **updates depend on it**. Verify by introspecting the schema. |
| P2 | Railway auth | Token types: account, workspace, project, OAuth [ext]. OAuth 2.0 + OIDC, discovery at `https://backboard.railway.com/oauth/.well-known/openid-configuration`. Scopes: `workspace:viewer`, `workspace:member`, `workspace:admin`, `project:viewer`, `project:member`, plus `offline_access` (refresh tokens only with `prompt=consent`). Access tokens last 1 hour, and the user picks which workspaces or projects to share. **[unverified]**: PKCE support; whether `workspace:member` may call `projectCreate`. **Self-hosting conflict:** OAuth needs a registered OAuth app with a fixed redirect URL. With no central maintainer-run app (spec §15), each operator has to register their own. |
| P3 | Railway volumes | One volume per service. Replicas can't be used with volumes. Redeploys always have a short downtime because deployments can't overlap. Images that run as non-root need `RAILWAY_RUN_UID=0`. Volume sizes: 0.5 GB on Free, 5 GB on Hobby, 50 GB on Pro. Volumes can grow but not shrink [ext]. |
| P4 | Render API | REST, `Authorization: Bearer <key>`. `POST /v1/services` creates an image-backed web service with `serviceDetails` covering `runtime: image`, `plan`, `region`, `numInstances`, `healthCheckPath`, `disk {name, mountPath, sizeGB}`, and `envVars` (`generateValue` produces a base64 256-bit value) [ext]. Redeploy is `POST /v1/services/{id}/deploys` with an `imageUrl` that must keep the same repository. **[unverified]**: the endpoints for disk snapshot list/restore, restart, and suspend/resume. |
| P5 | Render disks | Paid services only. One instance, so **no scaling**. **No zero-downtime deploys**: the old instance stops before the new one starts, leaving a few seconds of downtime. Only the mount path persists. Daily automatic snapshots, kept for 7 days, restored all-or-nothing, and changes after the snapshot are lost. Disks grow but never shrink [ext]. |
| P6 | Render auth | API keys only, with no third-party OAuth. Classic keys reach **every** workspace the user belongs to. Workspace-scoped keys exist but are early access [ext]. Instatic Studio should recommend scoped keys and warn when a key can see several workspaces. |

---

## 2. Architectural problems in the current code (Milestone 0)

Problems found by reviewing the existing code against §1. None needs a rewrite. All of them
need fixing before Docker provisioning is built on top.

1. **Single storage layout baked into the profile** (`packages/instatic/src/profile.ts`).
   `INSTATIC_STORAGE_ROOT=/app/storage` is used for every target, and the Docker case is the
   one that breaks (D1). Fix: a `DeploymentProfile` per target that owns port, mounts,
   `DATABASE_URL`, `UPLOADS_DIR`, platform variables and the origin strategy.
2. **The earlier `chown` workaround is the wrong fix.** My implementation plan proposed a root
   init container to fix ownership on `/app/storage`. The official two-volume layout needs no
   root step [probe], so use that and drop the root init step entirely.
3. **The host model assumes Instatic Studio connects to Docker.** `hosts.connection_type` includes
   `remote_docker_tls`, and `connection_config_encrypted` assumes HQ holds credentials to
   reach the engine. Under the agent design (§3.2) HQ holds **no** Docker access at all. Fix:
   replace these with agent enrollment and identity columns.
4. **The edge proxy conflicts with how Instatic Studio is deployed.** `deploy/docker-compose.yml`
   publishes HQ on `127.0.0.1:8080` and the docs tell users to put their own reverse proxy in
   front. Instance routing needs a proxy that Instatic Studio manages on ports 80/443, so two proxies
   would fight over those ports on a single-VPS install. Fix: the agent-managed edge proxy owns
   80/443 on the host and also carries one static route for Instatic Studio's own hostname.
5. **Two sources of truth for status.** `projects.status` duplicates `instances.status`. Fix:
   status lives on instances. A project gets only `archived_at` / `deleted_at`.
6. **Instatic Studio's own setup can be taken over**, the same problem as D11. A fresh public
   install is claimable by whoever arrives first. Fix: require a setup token, printed in the
   app logs on first boot, to complete `/setup`. This is small and should happen before
   anything is exposed publicly.
7. **Rate limiting behind a proxy.** Login limits are keyed on the socket address. Once the
   edge proxy fronts Instatic Studio, every client shares the proxy's address. Fix: a trusted-proxy
   CIDR setting, mirroring Instatic's `TRUSTED_PROXY_CIDRS` semantics.
8. **Instance secrets can be changed.** `instance_secrets` allows `UPDATE` and `DELETE`, but
   `INSTATIC_SECRET_KEY` must be write-once (D3). Fix: a trigger that rejects changing or
   deleting it, a stored fingerprint, and a separate audited restore path.
9. **Global idempotency keys.** `operations.idempotency_key` is unique across all workspaces.
   Fix: make it unique per `(workspace_id, idempotency_key)`, and add lease and attempt columns
   for the worker.
10. **No agent channel in the API.** All of `/api/v1/*` uses cookie sessions and Origin checks.
    Agents need a separate `/agent/v1/*` surface authenticated by agent identity. It must not
    use cookies, and so it doesn't need CSRF checks.
11. **Encryption contexts are free-form strings.** `SecretBox` binds ciphertext to a
    caller-supplied context. Fix: one helper per table and column, so callers can't drift
    apart (for example `instance_secret:<instanceId>:<name>`).
12. **The read-only container hardening must not be copied to Instatic.** The Instatic Studio
    container runs with a read-only root filesystem. Instatic needs a writable `/tmp` (D6).
    The agent must give Instatic a normal writable filesystem, or a tmpfs on `/tmp` at least.

---

## 3. Revised technical architecture

```text
            Browser
               │ HTTPS
               ▼
┌──────── Docker host (every host, including the one running HQ) ─────────┐
│  edge proxy (Caddy, agent-managed, owns :80/:443)                       │
│    ├── studio.example.com      → studio-hq app        (static route)    │
│    ├── a.sites.example.com     → shq-<idA>-app  ┐  each instance on its │
│    └── b.sites.example.com     → shq-<idB>-app  ┘  own private network  │
│                                                                         │
│  studio-hq-agent (Docker socket; no inbound port)                       │
│    └── outbound HTTPS → HQ /agent/v1  (long-poll commands, report)      │
│                                                                         │
│  shq-<idA>-app   volumes: shq-<idA>-data → /app/data,                   │
│                           shq-<idA>-uploads → /app/uploads              │
│  shq-<idB>-app   volumes: shq-<idB>-data, shq-<idB>-uploads             │
└─────────────────────────────────────────────────────────────────────────┘

┌──────── Instatic Studio (modular monolith) ────────┐
│  api     /api/v1 (cookie sessions)           │
│          /agent/v1 (agent identity)          │
│  worker  operations engine; never touches    │
│          Docker; talks to providers via APIs │
│          and to hosts via agent commands     │
│  postgres                                    │
└──────────────────────────────────────────────┘
```

### 3.1 Principles

- **Sites are independent.** Instance containers use `restart: unless-stopped`. The edge proxy
  persists its own configuration, using Caddy's admin API with `--resume`. So stopping Instatic
  Studio or the agent never takes a site down.
- **Instatic Studio holds no host privileges.** No component of Instatic Studio, API or worker, can reach
  a Docker engine. A full Instatic Studio compromise can only ask agents to run their **closed set**
  of operations.
- **Provider adapters run in the worker.** The Docker adapter's job is to turn operation steps
  into agent commands. Railway and Render adapters call the provider APIs directly with
  decrypted credentials, and only inside the worker.

### 3.2 Docker host agent

**Enrollment**
1. An owner or admin creates a host in Instatic Studio and gets a one-time enrollment token. It
   expires after 15 minutes and only its hash is stored.
2. The operator runs `studio-hq-agent enroll --url <HQ> --token <t>` on the host.
3. The agent generates an Ed25519 key pair and stores it in its own volume. It sends the
   public key and the host's facts: architecture, Docker version, OS, free disk, and whether
   ports 80/443 are free.
4. Instatic Studio stores the public key and marks the token used.
5. Revoking the host deletes its key. The agent then gets 401 on every request.

**Transport**
- Only outbound HTTPS from agent to Instatic Studio: long-poll for commands, post results and
  heartbeats. This works behind NAT and needs no open port on the host.
- Every request is signed with the agent's key, including a timestamp and nonce.
- Secrets such as the Instatic key are decrypted at claim time and sent in the claim response
  only. They are never stored in the command payload.

**Policy, enforced in the agent and not trusted from Instatic Studio**
- The command set is closed and each command is schema-validated:
  - `preflight`
  - `pull_image`
  - `ensure_network`
  - `ensure_volumes`
  - `ensure_instance_container`
  - `remove_container`
  - `retain_or_delete_volumes`
  - `set_route`
  - `remove_route`
  - `set_claim_gate`
  - `probe_health`
  - `collect_logs`
  - `snapshot_sqlite` (a fixed `VACUUM INTO` command, M4)
  - `archive_uploads` (M4)
  - `list_managed_resources`
- Images: only `ghcr.io/corebunch/instatic:<semver>` or a digest of it. The agent refuses a
  tag whose manifest doesn't list the host's architecture.
- The agent derives every resource name from the instance ID (`shq-<uuid>-app`,
  `shq-<uuid>-data`, and so on) and never takes a name from the payload. Every resource is
  labelled `studio-hq.managed=true` and `studio-hq.instance=<uuid>`. The agent touches only
  resources with those labels.
- Containers get no bind mounts, no `privileged`, no host network or PID namespace, no added
  capabilities, `no-new-privileges`, memory and PID limits, and no published ports. Only the
  edge proxy publishes ports.
- Deleting data needs both `destroyData=true` on the command and the agent-local setting
  `allow_data_deletion`, which defaults to off. When either is missing, volumes are renamed to
  a retained name and listed as retained data.
- Every command is idempotent: it inspects by label or name before creating anything, so a
  retry after a timeout never makes duplicates (spec §6.5).

**Isolation**
- One Docker network per instance, joined only by that instance's container and the edge
  proxy. Instances can't reach each other or the agent.
- The network gets an explicit subnet, which becomes that instance's `TRUSTED_PROXY_CIDRS`.

**Setup gate (D11)**
- The edge proxy denies all requests to an instance unless they carry the
  `__shq_claim=<random>` cookie.
- The cookie is set by a one-time `/__studio-hq/claim?token=…` route on the instance's own
  hostname, which then redirects to `/admin`.
- Instatic Studio's **Open admin to finish setup** button uses that link.
- **I've finished Instatic setup** removes the gate.
- The gate lives entirely in proxy configuration, so no Instatic API is involved.

### 3.3 Deployment profiles (replaces the single profile)

| Profile | Port | Mounts | `DATABASE_URL` | `UPLOADS_DIR` | Origin | Extra |
|---|---|---|---|---|---|---|
| `docker-vps-v1` | 3001 | `data` → `/app/data`, `uploads` → `/app/uploads` | `sqlite:/app/data/cms.db` | `/app/uploads` | `PUBLIC_ORIGIN=https://<hostname>` | `TRUSTED_PROXY_CIDRS=<instance subnet>` |
| `railway-v1` | 8080 | one volume → `/app/storage` | `sqlite:/app/storage/data/cms.db` | `/app/storage/uploads` | `PUBLIC_ORIGIN=https://${{RAILWAY_PUBLIC_DOMAIN}}` | `RAILWAY_RUN_UID=0`, healthcheck path `/health` |
| `render-v1` | 10000 | disk → `/app/storage` | `sqlite:/app/storage/data/cms.db` | `/app/storage/uploads` | auto (`RENDER_EXTERNAL_URL`); explicit once a custom domain exists | `numInstances: 1`, paid plan, healthcheck path `/health` |

All profiles share these rules:
- `STATIC_DIR=/app/dist`
- `INSTATIC_SECRET_KEY` is generated by Instatic Studio, never by the platform
- the version is pinned, and the digest is recorded at deploy time

Postgres variants come later and change only `DATABASE_URL` plus the database resource.
Uploads storage stays exactly as above.

### 3.4 Instance status model

- **Lifecycle status**, from operations: the spec's `draft … failed`.
- **Health**, from probes: `healthy` / `unhealthy` / `unknown`, with timestamps.
- **Setup state**: `gated` → `acknowledged`.

The UI shows `running` only when lifecycle is `running` and health is `healthy`.
`awaiting_setup` means setup state is `gated`.

---

## 4. Database schema changes

All of these go in migration `0002`, before any Milestone 1 feature code.

| Table | Change | Why |
|---|---|---|
| `hosts` | Drop `connection_config_encrypted`, `connection_config_key_version`, and the `remote_docker_tls` value. Add `agent_public_key`, `agent_key_fingerprint`, `agent_version`, `docker_version`, `os`, `edge_proxy_state`, `enrolled_at`, `revoked_at`. `status` becomes `pending_enrollment \| online \| offline \| revoked`. | Agent identity instead of credentials held by HQ (§2.3) |
| `host_enrollment_tokens` (new) | `host_id`, `token_hash`, `expires_at`, `used_at`, `created_by` | One-time enrollment |
| `agent_commands` (new) | `host_id`, `operation_id`, `step_key`, `command_type`, `payload_json` (no secrets), `secret_refs`, `status`, `lease_expires_at`, `attempt`, `result_json`, `error_code` | Transport between worker and agent; resumable |
| `instances` | Add `deployment_profile`, `profile_version`, `runtime_config_json` (non-secret: port, mounts, origins, CIDRs), `image_ref`, `image_digest`, `previous_image_digest`, `hostname` (unique per workspace), `health`, `setup_state`, `desired_state` | Reproducible redeploys, reconciliation, health split from lifecycle, setup gate |
| `instance_storage` (new) | `instance_id`, `role` (`data \| uploads \| storage`), `provider_ref`, `mount_path`, `state` (`attached \| retained \| deleted`), `retained_at` | Makes "delete deployment, keep data" explicit, and lists orphans |
| `instance_secrets` | Add `fingerprint`. Add a trigger rejecting `UPDATE`/`DELETE` of `INSTATIC_SECRET_KEY` outside the restore function. | Write-once key (D3) |
| `projects` | Drop `status`. Add `archived_at`, `deleted_at`. | One source of truth (§2.5) |
| `operations` | Make the idempotency key unique on `(workspace_id, idempotency_key)`. Add `host_id`, `attempt`, `lease_owner`, `lease_expires_at`, `cancel_requested_at`. | Worker leases, retries, cancellation |
| `operation_steps` | Add `attempt`, `error_code`. Move `log_text` to `operation_logs`. | |
| `operation_logs` (new, append-only) | `operation_id`, `step_id`, `seq`, `ts`, `stream`, `line` (sanitized) | Cursor-paginated logs (spec §9) |
| `workspaces` | Add `setup_token_hash` (or keep it in memory until first-run setup completes) | Setup takeover (§2.6) |
| *Later*: `backups`, `backup_components` | Kinds: `sqlite_snapshot`, `uploads_archive`, `pg_dump`, `provider_snapshot`, plus a key fingerprint reference | Milestone 4 |
| *Later*: `provider_connections` | `auth_type` is `oauth \| workspace_token \| api_key`. Add encrypted refresh token, `expires_at`, `granted_scopes`, `visible_workspaces`. | Railway and Render milestones |

---

## 5. Provider capability matrix

What each adapter would truthfully report. ✅ = supported and planned. ⏳ = supported by the
platform but deferred. ❌ = not supported. ❓ = platform support unverified.

| Capability | Docker (agent) | Railway | Render |
|---|---|---|---|
| create | ✅ | ✅ | ✅ |
| deploy (update pinned image) | ✅ stop → start, same volumes | ❓ changing the image on an existing service is undocumented (P1) | ✅ `imageUrl`, same repository |
| restart | ✅ | ❓ | ❓ |
| stop | ✅ | ❓ | ❓ (suspend) |
| delete, keeping data | ✅ volumes retained | ⚠️ deleting the service deletes its volume, so back up first | ⚠️ the disk is deleted with the service, so back up first |
| delete data | ✅ only with agent policy enabled | ✅ | ✅ |
| status | ✅ container + routed probe | ✅ `deployments` | ✅ |
| logs | ✅ | ✅ `deploymentLogs` | ❓ |
| metrics | ⏳ | ⏳ | ⏳ |
| custom domains | ✅ through the base domain; arbitrary domains ⏳ | ⏳ `customDomainCreate` | ⏳ |
| provider-native backups | n/a | ⏳ volume backups | ⏳ daily disk snapshots, kept 7 days |
| Instatic Studio backup (database + uploads + key) | ✅ in M4 | ⏳ volume backup + key held by HQ | ⏳ snapshot + key held by HQ |
| restore | ✅ in M4 | ⏳ | ⏳ all-or-nothing |
| persistent storage | ✅ | ✅ 1 volume | ✅ 1 disk, paid plans only |
| Postgres | ⏳ | ⏳ | ⏳ |
| zero-downtime deploy | ❌ (SQLite can't have two writers) | ❌ (volume) | ❌ (disk) |
| multiple instances | ❌ | ❌ | ❌ |
| setup gate | ✅ | ❌ (show a warning) | ❌ (show a warning) |
| host architecture | must match the image manifest (amd64 today) | platform's choice (amd64) | platform's choice (amd64) |

---

## 6. Implementation roadmap, ordered by dependency

Railway and Render don't start until step 6 passes.

| Step | Work | Depends on | Exit criteria |
|---|---|---|---|
| 0 | Fix Milestone 0 issues §2.1–2.12. Schema migration `0002`. Per-provider profile module. Setup token for Instatic Studio. | — | Unit tests for every profile's environment. Migration tests. |
| 1 | **Operations engine** in `apps/worker`: lease-based claiming (`FOR UPDATE SKIP LOCKED`), steps, attempts, append-only logs, idempotency, cancellation, stuck-operation detection, graceful shutdown. | 0 | Tests with a fake provider: crash mid-step and resume, retry without duplicates, timeout treated as an unknown outcome until reconciled. |
| 2 | **Agent core** in `apps/agent`: enrollment, signed transport, claiming commands, policy enforcement, `preflight`, `list_managed_resources`. | 1 | Tests: a revoked agent is rejected, replays are rejected, and commands that break policy (other images, bind mounts, unlabelled resources) are refused. |
| 3 | **Docker lifecycle** through the agent: pull + digest, network with explicit subnet, two volumes, container, edge proxy route, setup gate, health (container + internal + routed), redeploy, restart, stop, delete keeping data, reconcile. | 2 | Integration tests on an **amd64** Docker host (CI runner). The arm64 preflight block is tested locally. |
| 4 | **API + minimal UI**: host enrollment screen, create-project wizard (Docker + SQLite only), project page with Open site / Open admin / finish setup, operation timeline, Activity list. | 3 | The flows work in the browser. |
| 5 | **Instatic Studio deployment v2**: Compose with app + worker + postgres + agent + edge proxy. HQ's own route through the edge proxy. Trusted-proxy setting. | 3 | Clean install on a fresh amd64 VPS by following the docs. |
| 6 | **Docker end-to-end acceptance** (spec §12 M1). | 4, 5 | All of: two instances with distinct containers, volumes, networks, keys and hostnames · instance A can't reach B's network or volumes · redeploy keeps the database, uploads and key fingerprint · stopping Instatic Studio and the agent leaves both sites serving · a failed image pull retries with no duplicates · killing the agent mid-operation resumes cleanly · `running` only after all health probes pass · the setup gate blocks unclaimed access. |
| 7 | **Docker backups**, SQLite first (spec M4, moved earlier): `VACUUM INTO` snapshot, then uploads tar, plus the key from HQ's secret store, as an encrypted archive. Restore checks the key fingerprint. | 6 | Back up, destroy, recreate and restore; content, media and encrypted settings all survive. |
| 8 | **Railway**: workspace token first. Spike first: introspect the schema to confirm image updates, OAuth with PKCE, and `projectCreate` under `workspace:member`. Add OAuth only after the spike passes. | 6 (7 recommended) | Spec M2 criteria against a real account. |
| 9 | **Render**: scoped API key, with a warning for multi-workspace keys. Paid-plan, single-instance and downtime limits shown before creation. | 6 | Spec M3 criteria. |

I put step 7 before Railway because a production SQLite site without a backup story is the
biggest risk after provisioning. That's a reorder of the spec's milestones, so it's your call;
the dependencies allow either order.

**Development environment:** real instances can't run on the arm64 Mac (D2). The authoritative
end-to-end suite runs on an amd64 CI runner or an amd64 VPS. Locally, either Colima with Rosetta
(`--vm-type vz --vz-rosetta`, untested) or an arm64 build from Instatic's source tag. Any such
build must be clearly labelled as an unverified development image, and preflight must never
accept it in production.

---

## 7. Remove or defer

| Item | Decision | Reason |
|---|---|---|
| Replicas / `numInstances > 1` / "Postgres for scale" | **Remove** | Not supported by Instatic or by volume and disk platforms (D8, P3, P5) |
| Image rollback after update | **Remove** from MVP | Migrations are forward-only (D12). Recover by restoring a backup. |
| `remote_docker_tls` and any direct Docker access from HQ | **Remove** | Replaced by the agent (§3.2) |
| Platform-generated `INSTATIC_SECRET_KEY` (Railway `secret()`, Render `generateValue`) | **Remove** | HQ must hold the key to back it up and restore it (D3) |
| Detecting Instatic setup via `/admin/api/cms/setup/status` | **Remove** | Undocumented internal API (D10). Users confirm setup manually. |
| Using Instatic's Export site for backups | **Remove** | Needs admin credentials, and the bundle is incomplete (D9) |
| Showing estimated provider charges | **Remove** | No reliable data. Use the text "provider billing varies". |
| Postgres on Docker | Defer (after step 7) | Needs per-project database lifecycle and `pg_dump` backups |
| Railway and Render adapters | Defer (steps 8–9) | Blocked on the Docker end-to-end tests |
| Railway OAuth | Defer until after the token-based adapter | Every self-hoster would need to register an app. PKCE and scope behaviour unverified. |
| Custom domains beyond the workspace base domain | Defer | Needs domain verification and TLS state tracking |
| Metrics / resource snapshots | Defer | Not needed for the MVP's definition of done |
| Staging / multiple environments | Defer (schema stays ready) | Spec non-goal |
| Invitations and member role changes | Defer until after step 6 | Not on the critical path for two working instances |
| Litestream continuous replication | Defer | Optional upgrade after snapshot backups |
| "Follow latest" auto-updates | Defer | Spec already marks it later |
| arm64 instance support | Defer until Instatic publishes an arm64 image | Can't be verified today (D2) |

---

## 8. Decisions (made 2026-11-10)

The user asked for decisions based on the best architecture and compatibility.

1. **Setup gate: yes.** New Docker instances are gated at the edge proxy until the user
   confirms Instatic setup. Without it, any new site can be claimed by a stranger (D11).
2. **Agent transport: outbound long-poll with Ed25519 identity.** It works behind NAT, needs no
   inbound port on hosts, and keeps all Docker access on the host.
3. **Docker backups before Railway: yes.** Roadmap step 7 stays ahead of step 8.
4. **End-to-end tests: GitHub Actions `ubuntu` (amd64) is the authoritative environment.** It
   runs the real published image without emulation. Colima with Rosetta on the Mac is tried as
   a convenience during step 3, not relied on. Pushing to GitHub needs a remote, and creating
   one is the user's call.
5. **Railway auth: workspace token first, OAuth second**, once the OAuth spike (PKCE,
   `projectCreate` under `workspace:member`) passes.

## 9. Step 0 status

| Item | Status |
|---|---|
| §2.1 profile per provider | Done: `packages/instatic/src/profiles.ts` (`docker-vps-v1`, `railway-v1`, `render-v1`) |
| §2.2 no root `chown` step | Done: the Docker profile uses Instatic's official two-volume layout |
| §2.3 agent identity instead of Docker credentials | Schema done (`hosts`, `host_enrollment_tokens`, `agent_commands`). Endpoints in step 2. |
| §2.4 edge proxy owns 80/443 | Open, planned for step 5 |
| §2.5 one source of truth for status | Done: `projects.status` removed; `archived_at` / `deleted_at` added |
| §2.6 Instatic Studio setup takeover | Done: a setup code is required (`HQ_SETUP_TOKEN` or a code printed at boot) |
| §2.7 rate limiting behind a proxy | Done: `HQ_TRUSTED_PROXY_CIDRS` with right-to-left `X-Forwarded-For` parsing |
| §2.8 write-once instance key | Done: trigger plus `fingerprint` column; the only escape is an explicit opt-in per transaction |
| §2.9 idempotency per workspace; worker leases | Done (schema) |
| §2.10 agent API surface | Planned for step 2 |
| §2.11 encryption contexts | Done: `encryptionContext` in `packages/security` |
| §2.12 Instatic needs a writable `/tmp` | Encoded in each profile (`requiresWritableTmp`). The agent applies it in step 3. |

The baseline migration was regenerated rather than migrated forward, because no Instatic Studio
installation existed yet.

## 10. Step 1 status: operations engine (done)

`packages/operations` and `apps/worker` implement the engine. The design is in
[operations-engine.md](../operations-engine.md). Migration `0002` adds `run_after`,
`attempt_limit` and `operation_steps.error_message`. Exit criteria are met, with 34 tests
against Postgres and a deliberately non-idempotent fake provider:

- **Crash mid-step:** resumes on another worker, and reconciliation prevents a duplicate resource.
- **Transient failures:** retry with backoff without re-running completed steps, and stop at the
  attempt limit.
- **Timeouts:** treated as unknown outcomes. They're reconciled before any retry, and stop for
  a human when reconciliation is impossible or inconclusive.
- **Concurrent workers:** never claim the same operation.
- **Fencing:** stolen leases fence off the old worker, and a step that ignores its signal can't
  wedge it.
- **Heartbeats:** keep long steps from being stolen.
- **Cancellation:** honoured only between steps, and refused for operations declared unsafe to
  stop.
- **Graceful shutdown:** hands the operation back. A worker that exceeds its grace period
  leaves it for lease-expiry recovery.
- **Unknown operation types:** fail rather than sit in the queue.

Not in this step: HTTP endpoints for listing, retrying and cancelling operations (step 4), and
adding the worker to the self-host Compose stack (step 5).

## 11. Step 2 status: Docker host agent core (done)

The design is in [host-agent.md](../host-agent.md). Migration `0003` adds `agent_request_nonces`,
`agent_commands.timeout_ms` / `not_after` / `error_retryable`, and the latest preflight on
`hosts`.

**Built:**
- **Enrollment:** one-time hashed tokens, Ed25519 proof of possession, and revocation.
- **Request authentication:** signed requests with a 60s skew window and database-backed
  replay protection.
- **Command channel:** long-polled, keyed per step, leased, fenced by attempt, with a delivery
  deadline and results validated on both sides.
- **Agent-side policy:** a closed command set, strict payloads, an image allowlist, derived
  names, and label-only access.
- **Replay safety:** a journal of successful results.
- **Operations:** the `host.preflight` operation, run by the worker, plus the
  `POST /api/v1/hosts/:id/test` endpoint and host management endpoints.

**Verified:**
- **Tests:** 309 pass. New ones cover the protocol (20), host server logic (25), the agent
  (39), host and agent API routes (21) and an in-process end-to-end test (3).
- **Real Docker:** the read-only integration tests against Colima read the real
  `instatic:0.0.21` manifest and block this arm64 machine with the stated reason.
- **Real processes:** a smoke test ran the actual API, worker and agent CLI as separate
  processes. It covered enrollment, a reused token refused, a check run end to end, revocation
  locking the agent out, and no token or key in any log.

**Found and fixed during testing:** with Docker down, a failing heartbeat stopped the agent
taking commands, so Instatic Studio saw only timeouts. Heartbeat failures are now non-blocking, and
Instatic Studio gets an explicit `DOCKER_UNAVAILABLE`.

**Not yet:**
- the agent container image and Compose service (step 5);
- the Infrastructure page for adding hosts (step 4);
- free-disk measurement when the agent runs in a container without Docker's data mounted. It
  reports "unknown" with a warning rather than guessing.

## Sources

- Instatic repository, read at commit `2e6b426`:
  - [docs/deployment/README.md](https://github.com/corebunch/instatic/blob/main/docs/deployment/README.md)
  - [docs/deployment/docker-image.md](https://github.com/corebunch/instatic/blob/main/docs/deployment/docker-image.md)
  - [docs/deployment/vps.md](https://github.com/corebunch/instatic/blob/main/docs/deployment/vps.md)
  - [docs/deployment/railway.md](https://github.com/corebunch/instatic/blob/main/docs/deployment/railway.md)
  - [docs/deployment/render.md](https://github.com/corebunch/instatic/blob/main/docs/deployment/render.md)
  - [docs/deployment/backup-restore.md](https://github.com/corebunch/instatic/blob/main/docs/deployment/backup-restore.md)
  - [docs/features/site-transfer.md](https://github.com/corebunch/instatic/blob/main/docs/features/site-transfer.md)
  - [docs/architecture.md](https://github.com/corebunch/instatic/blob/main/docs/architecture.md)
  - source files: `server/secrets/masterKey.ts`, `server/router.ts`, `server/handlers/cms/setup.ts`, `server/forms/challenge.ts`, `server/publish/runtime/dependencyCache.ts`, `compose.prod.yml`, `compose.sqlite.yml`, `compose.tls.yml`, `Dockerfile`, `.github/workflows/release.yml`
- Railway:
  - [Public API](https://docs.railway.com/integrations/api)
  - [OAuth](https://docs.railway.com/integrations/oauth)
  - [Scopes & user consent](https://docs.railway.com/integrations/oauth/scopes-and-user-consent)
  - [Manage services](https://docs.railway.com/integrations/api/manage-services)
  - [Manage volumes](https://docs.railway.com/integrations/api/manage-volumes)
  - [API cookbook](https://docs.railway.com/integrations/api/api-cookbook)
  - [Volumes reference](https://docs.railway.com/volumes/reference)
- Render:
  - [Persistent disks](https://render.com/docs/disks)
  - [Create service API](https://api-docs.render.com/reference/create-service)
  - [Blueprint spec](https://render.com/docs/blueprint-spec)
  - [Scoped API keys](https://render.com/docs/scoped-api-keys)
  - [The Render API](https://render.com/docs/api)

## 12. Step 3 status: Docker lifecycle

**Built:**
- **Agent commands** for the edge proxy, pulling images, networks, volumes, containers, routes,
  probes, restart, stop and removal (see [host-agent.md](../host-agent.md)). The agent assembles
  every container specification itself.
- **Claim-time secret delivery.** The instance key and claim token are never stored in a
  command.
- **Worker operations:**
  - `instance.provision`: preflight, edge proxy, pull, network, volumes, container, gated
    route, wait until healthy, record
  - `instance.redeploy`, `instance.restart`, `instance.stop`
  - `instance.release_gate`
  - `instance.delete`, which keeps data or destroys it
  - an `onFinish` hook that marks the instance failed when an operation ends badly
- **API endpoints:**
  - `POST /projects`, which creates the project, environment, instance, key and claim token,
    then provisions
  - `POST /instances/:id/deploy`, `/restart`, `/stop`, `/setup-complete`
  - `GET /instances/:id/claim-link`
  - `POST /projects/:id/delete`, where destroying data requires typing the slug
  - `GET /operations/:id`
- **Rules:** only one operation per instance at a time. New permissions: `projects:deploy`,
  `projects:delete`, `operations:read`.
- **Migration `0004`:** `operation_steps.position`.

**Found by testing against the real thing:**
- Caddy answers unmatched requests with an empty 200, which would have made probes of unrouted
  hostnames look healthy. Explicit 404 catch-all routes fix this.
- Busybox `wget` resolves `localhost` to `::1` first, while Caddy's admin API listened on IPv4
  only. Both now use `127.0.0.1`.
- Retries of a rejected Caddy configuration couldn't be interrupted, so a command timeout masked
  Caddy's actual error.

**Verification:**
- **Unit and in-process tests (fake Docker):** the agent lifecycle (31), the API, worker and
  agent together (10).
- **Real edge proxy on the Mac:** a real-Docker test with real Caddy and a stand-in upstream
  covers the gate, the claim cookie, the probe, the 404s and restart persistence. It passes
  locally on arm64.
- **Real Instatic, amd64 CI only:** `apps/api/test/real-instatic.e2e.test.ts`:
  - two sites, with Alpha starting on 0.0.20
  - Instatic's own first-run setup through the gate, which also proves `PUBLIC_ORIGIN`
  - network and storage isolation
  - an upgrade to 0.0.21 that keeps the database, uploads and key
  - deleting Beta while keeping its data
  - Alpha still serving after Instatic Studio's worker and agent stop

## 13. Step 4 status: dashboard

**Pages:**
- **Projects:** status, hostname, version and health, with Open admin / Open site or Finish setup.
- **New project:** host and pinned version, the resulting hostname, and a "what will happen"
  review.
- **Project detail:**
  - private-site setup (open the claim link, then "I've finished setup")
  - facts about the site
  - update, restart, start and stop
  - a live operation timeline with logs, retry and cancel
  - history
  - deletion that keeps data by default and requires the slug to destroy it
- **Infrastructure:** add a host with its one-time enrollment command, connection state and
  facts, the last check with per-check results, run a check, revoke.
- **Activity:** operations and workspace events.

**API added:** `GET /operations`, `POST /operations/:id/retry` (with `confirmStepNotApplied`
for unknown outcomes), `POST /operations/:id/cancel`, and `GET /activity`.

**Checked in a real browser:** headless Chromium against a throwaway stack, with the real agent
on Colima. The arm64 preflight failure provided real failure screens. Fixes from that pass:
- an error appeared twice
- Manage actions were offered for a site that was never deployed
- the facts column was cramped
- event times were squeezed next to long event descriptions

## 14. Hardening pass before step 5

A security review of the agent channel, secret delivery, the edge proxy and the setup gate,
done before these components run on real servers.

**Held up:**
- signatures bind method, path, time, nonce and body, and replays are rejected
- enrollment tokens are single-use, hashed and expiring, and enrollment requires proof that the
  agent holds its key
- secrets are released only for instances on the claiming host
- results are accepted only from the host that holds the claim, at its current attempt
- the agent enforces a closed command set, an image allowlist, derived names, label-only
  access, and host-controlled data deletion

**Fixed:**
- **Claim tokens visible to local users.** The edge configuration, which contains claim tokens,
  was posted to Caddy as a `wget` command-line argument. Any user on the host can read another
  process's arguments. It is now copied into the container as a private file and posted from
  there.
- **Query string unsigned.** The signed path now includes the query string, so no part of the
  request line can be altered.
- **Unbounded long-polls.** One agent could hold many concurrent long-polls, each polling the
  database. Only one claim per host now waits; extra ones return immediately.
- **No CPU limit.** Site containers had none; the default is now 2 CPUs.
- **Stale host checks on retry.** The host-check operation now uses the shared command helper,
  so a retried check inspects the host again.

**Documented** (server-level, in [host-agent.md](../host-agent.md)): blocking the cloud metadata
address from containers, not publishing services on `0.0.0.0`, and keeping the `docker` group
limited to the agent.

**Deferred to step 5:** the agent must refuse to route Instatic Studio's own hostname to a site.
That route only exists once step 5 adds it.

## 15. Step 5 status: self-host packaging

**Built:**
- **Agent image:** a single compiled executable (`bun build --compile`) in `debian:bookworm-slim`,
  with no source tree or package manager.
- **Compose stack:** `postgres`, `app`, `worker` (new, no Docker access) and `agent` (the only
  service with the socket).
- **Instatic Studio's own route:** the agent creates the edge proxy and serves Instatic Studio's hostname
  through it. The route comes from the host's own configuration, never from a command. Its
  hostname is reserved, and both the agent and the API refuse it for a project.
- **Bootstrap:** before enrollment, the agent brings up the edge proxy with Instatic Studio's route,
  so the dashboard is reachable to create the token. Enrollment is then
  `docker compose exec agent studio-hq-agent enroll --token …`, and the running agent picks it
  up by itself.
- **Probe access:** a containerized agent joins the edge network to reach the probe listener.
- **Free-disk check:** Docker's data directory is mounted read-only for it.
- **Other servers:** `deploy/agent-compose.yml` runs the agent alone on an additional server.
- **Guide:** `docs/self-hosting.md`, rewritten for this flow.

**Verified:**
- **Locally on Colima (arm64):** the full stack builds and starts.
  - Instatic Studio answers over HTTPS through the edge proxy before any agent is enrolled.
  - Setup works through the proxy, and the session cookie is `Secure`.
  - Enrolling via `compose exec` works, and a host check runs through the containerized agent.
  - The free-disk check reports real figures.
  - No secrets appear in container logs.
- **New CI job, `Self-host install (amd64)`:** runs `deploy/smoke/compose-smoke.ts`. It follows
  the documented install, then creates a real Instatic site and checks it is healthy, gated,
  claimable and finally open.

**Still needs a real server:** DNS, Let's Encrypt and public ports 80/443 can only be proven on
an amd64 VPS with a domain. CI uses Caddy's internal CA and high ports.


## 16. Step 5 acceptance on a real VPS (2026-11-12)

The documented install was run on a fresh 1 vCPU / 4 GB amd64 Ubuntu 24.04 VPS, with
`sslip.io` names for real DNS and real Let's Encrypt certificates (`EDGE_TLS=acme`).

**Passed:** install as documented, setup code from the logs, Instatic Studio over HTTPS before any
agent was enrolled, enrollment with `docker compose exec`, two real Instatic 0.0.21 sites with
their own certificates, the setup gate, opening each site, the two sites unable to reach each
other, distinct encryption keys, both sites serving while app, worker and agent were stopped,
and an agent rebuild that kept its enrollment. Two sites used about 1 GB of RAM.

**Found and fixed:**
- **CPU limit above the host's cores.** Every site asked for 2 CPUs, and Docker refuses a limit
  above the host's core count, so creation failed on a 1-vCPU server. CI runners have 4 cores,
  which hid it. The agent now caps the limit at the host's `NCPU`.
- **Dashboard enrollment command.** It showed the standalone-binary form (`--url`, then `run`),
  which doesn't apply to the Compose install. It now shows the documented `docker compose exec`
  commands for this server and for an additional one.
- **Host name placeholder** looked like a filled-in value next to a disabled Add button. It now
  reads "For example, vps-1".

**Not a bug:** a mobile carrier's web filter answered plain-HTTP requests to the `sslip.io`
name with its own 403 page. On the server, Caddy returns the expected 308 redirect to HTTPS.

## 17. Step 6 status: Docker end-to-end acceptance

Every acceptance item now runs against real Docker and the real Instatic image, in CI on
amd64 (`Real Instatic lifecycle` job, all `apps/api/test/real-instatic*.e2e.test.ts` files).
The same tests also passed on the 1 vCPU test VPS.

| Acceptance item | Real-Docker test |
|---|---|
| Two instances with distinct containers, volumes, networks, keys and hostnames | `real-instatic.e2e` |
| Instance A can't reach B's network or volumes | `real-instatic.e2e` (fetch from A to B fails; no B mounts in A) |
| Redeploy keeps the database, uploads and key | `real-instatic.e2e` (0.0.20 → 0.0.21 upgrade) |
| Stopping Instatic Studio and the agent leaves sites serving | `real-instatic.e2e`, and on the VPS |
| A failed image pull leaves the site untouched, no duplicates | `real-instatic.resilience.e2e` |
| Killing the agent mid-operation resumes cleanly | `real-instatic.agent-kill.e2e` (real process, SIGKILL, restart) |
| `running` only after all health probes pass | `real-instatic.e2e`; probe edge cases in `lifecycle.test.ts` |
| The setup gate blocks unclaimed access | `real-instatic.e2e`, `compose-smoke.ts`, and on the VPS |

The killed-agent test shortens the dead agent's command deadline instead of waiting it out;
the kill, the restart from on-disk identity and journal, and the resumed Docker work are real.

**Found on the VPS:** if the edge network is deleted while the agent container is stopped,
the container can't start until it is recreated. Documented in self-hosting troubleshooting.

**Next, decided 2026-11-12:** continue the roadmap as planned (step 7, Docker backups).
Custom domains per project, beyond the workspace base domain, come after the current roadmap.

## 18. Step 7 design: Docker backups (SQLite)

Decided 2026-11-13, following Instatic's own procedure (`docs/deployment/backup-restore.md`):
a `VACUUM INTO` snapshot taken while the site runs, then an archive of the uploads.

**What a backup is.** One `tar.gz` per backup holding the database snapshot and the uploads
directory, plus a manifest in Instatic Studio: Instatic version, image digest, the site key's
fingerprint, size, SHA-256, and when it was taken. The database is snapshotted first, then
uploads, so every file the snapshot references exists (D9: the two are not atomic together).

**Where it lives (this step).** On the site's own server, in a per-site labelled volume
`shq-<id>-backups`. The dashboard says so plainly: a backup on the same server protects
against mistakes, bad updates and corruption, not against losing the server. Copies to
S3-compatible storage the user owns are the follow-up step; they need the user's bucket.

**The site key is never written to the server.** It stays in Instatic Studio's secret store
(write-once, encrypted with the master key), and each backup records its fingerprint. On-host
archives are therefore not encrypted: they sit next to the live volumes they copy and contain
nothing those volumes don't. Archives that leave the server (the offsite step) will be
encrypted, with the data key wrapped by the master key.

**How the agent does it, within its closed command set:**
- `backup_instance`: a fixed `bun:sqlite` `VACUUM INTO` command executed in the site's
  container, writing `/app/data/.shq-snapshot-<backupId>.db`; then a short-lived helper
  container from the site's own image digest (no network, all capabilities dropped,
  data and uploads mounted read-only, the backups volume read-write) runs a fixed
  `tar` + `sha256sum`; then the snapshot file is removed. No new image joins the allowlist.
- `restore_instance`: stops the site, verifies the archive's SHA-256, replaces the database
  (removing `-wal`/`-shm`) and the uploads contents in a helper container running as the
  image's user, then starts the site. The worker then waits for it to be healthy.
- `remove_backup`: deletes one archive file.
- Backup IDs are UUIDs validated by the protocol; nothing user-supplied reaches a command.

**Restore rules.** Restore only into the same site, and only when the backup's key
fingerprint matches the site's current key, so encrypted settings stay readable. A restore
takes a safety backup first, so it can be undone. Restoring into a different or recreated
site (which needs the audited key-replacement path) comes later.

**Deleting a site.** The backups volume follows the same rule as data: kept by default,
destroyed only with the explicit data-deletion choice, which the server must allow.

**Out of this step:** schedules and retention, offsite copies, downloads, Postgres sites.

**Status, 2026-11-13: built.** Agent commands `backup_instance`, `restore_instance` and
`remove_backup`; the `backups` table and a `restoring` site status (migration 0006); operations
`instance.backup`, `instance.restore` (safety backup, restore, health wait) and
`instance.delete_backup`; API and a Backups panel on the project page. Developers can take
backups; restoring and deleting them needs `projects:delete`, and a restore needs the project's
slug typed out.

Tests: agent policy and behaviour on the fake Docker (helper lockdown, digest check before any
change, invalid IDs, stopped sites); API and worker end to end on the fake Docker (restore and
undo, key mismatch, damaged archive leaves the site untouched, permissions, workspace isolation,
deletion with data); and on real Docker with the real Instatic image
(`real-instatic.backups.e2e.test.ts`): a set-up site is backed up, loses its database and an
upload, and the restore brings back both with the same key and the right file ownership. It
passed on the 1 vCPU test VPS before CI.

## 19. Step 8 design: custom domains (Docker)

Decided 2026-11-13. The roadmap order is now: step 7 backups, step 8 custom domains on
Docker, then Railway and Render (user decision). Docker defines the domain model first;
Railway's `customDomainCreate` and Render's custom domains plug into it later.

**Model.** Every site keeps its default hostname (`<slug>.<base domain>`), so it always has a
working address. Users attach extra domains to a site. A `domains` row holds the hostname, the
site, a state, whether it is the primary address, and the certificate state:
`pending_dns` → `activating` → `active`, or `failed` with the reason; `removing` while it is
taken off. Hostnames are unique across the installation: the edge proxy routes by hostname.
Instatic Studio's own hostname, other sites' hostnames and names under the workspace base domain are
refused.

**DNS check.** Before anything changes on the server, the worker resolves the domain and
requires every address it returns to be one of the addresses of the site's default hostname
(which already points at the right server). So no server IP needs configuring, and a domain
still pointing elsewhere is caught before Let's Encrypt is asked. The dashboard shows the record
to create: an `A`/`AAAA` record to the server's addresses, or a `CNAME` to the default hostname.
A DNS proxy that hides the server's address (for example Cloudflare's orange cloud) fails the
check; the docs say to use DNS-only records.

**Activating** (`instance.add_domain`): DNS check; recreate the container with the domain added
to `PUBLIC_ORIGIN` (same volumes and key; a few seconds offline), because Instatic rejects
logins and edits from an origin it doesn't know; add the domain to the site's edge route; wait
until the site is healthy through the new hostname; then check the certificate.

**Certificates.** Caddy obtains them itself (`EDGE_TLS=acme`). A new agent observation,
`check_certificate`, opens TLS to the local edge with the domain as SNI and reports the issuer,
expiry and whether a public CA trusts it. Activation waits a bounded time for a trusted
certificate; if none arrives the domain is `active` with the certificate state `pending` or
`failed` and the likely causes (DNS, port 80 blocked, rate limits). **Check again** re-runs it.

**Primary address.** One address per site is primary: the default hostname until the user
picks a custom domain. It comes first in `PUBLIC_ORIGIN` and is what **Open site** and
**Open admin** use. Redirecting the other addresses to the primary is a later option.

**Removing** (`instance.remove_domain`): take it off the route, recreate the container without
it, mark it removed. Deleting a site removes its domains.

**Protocol.** `set_instance_route` gains `aliases` (extra hostnames, default empty), so an agent
that predates this step still accepts every route without aliases. The probe listener serves
every hostname of a route. New observation: `check_certificate`.

**Out of this step:** redirects to the primary, wildcard domains, apex `ALIAS` guidance per DNS
provider, domains on Railway and Render.

**Status, 2026-11-13: built.** Protocol: `set_instance_route.aliases` and the
`check_certificate` observation. Agent: aliases routed and probed like the hostname, clashes and
Instatic Studio's hostname refused, certificates read over TLS at the edge as the agent sees it
(`EDGE_TLS_ADDR`, derived by default), with the hostname checked explicitly. Instatic Studio: `domains`
table (migration 0007, hostnames unique while in use, one primary per site); operations
`instance.add_domain`, `instance.remove_domain`, `instance.apply_primary_domain` and
`instance.check_certificate`; every route and `PUBLIC_ORIGIN` now built from the site's
addresses, primary first; API endpoints and a Domains panel.

Tests: agent (aliases, clashes, the certificate command, the TLS address); API and worker end to
end on the fake Docker (DNS pointing elsewhere refused before any change, then fixed and checked
again; primary and back; removal frees the name; finishing setup keeps the domain routed;
reserved and taken names; deleting a site frees its domains; viewers read-only); and on real
Docker with the real Instatic image (`real-instatic.domains.e2e.test.ts`): Instatic's own setup
runs through the custom domain, which it accepts only because the domain is in `PUBLIC_ORIGIN`.

## 20. Railway spike results (2026-11-13)

Roadmap step 9 starts with a spike against Railway's real API. Run with a **workspace token**
on a Free-plan account; script: `scripts/spikes/railway-live.ts`.

**Schema (introspection):** every operation the design needs exists: `projectCreate` (with
`workspaceId`), `serviceCreate` (image source, variables), `serviceInstanceUpdate` (image,
`healthcheckPath`, `numReplicas`, `sleepApplication`), `serviceInstanceDeployV2` (returns the
deployment ID), `volumeCreate` (`mountPath`), `variableCollectionUpsert` (`skipDeploys`),
`serviceDomainCreate`, `customDomainCreate`, `projectDelete`, and native volume backups
(`volumeInstanceBackupCreate` / `Restore` / `ScheduleUpdate`).

**Live, with Instatic Studio's `railway-v1` profile, all passed:**
- A workspace token can create and delete projects in its workspace. It cannot read `me`.
- Project → empty service (no deploy yet) → volume at `/app/storage` → Railway domain on port
  8080 → variables with `skipDeploys` → image, health check and one replica → deploy. Instatic
  0.0.20 reached `SUCCESS` and `/health` answered 200.
- `PUBLIC_ORIGIN=https://${{RAILWAY_PUBLIC_DOMAIN}}` resolved to the Railway domain, and
  Instatic's own setup through that domain returned 201. That also proves the volume is
  writable with `RAILWAY_RUN_UID=0`.
- Upgrading by switching the image to 0.0.21 and deploying again reached `SUCCESS`, and the
  site's data on the volume survived (setup still complete).
- `projectDelete` removed everything.

**Constraints the adapter must handle:**
- **Free plan: one project** per workspace ("resource provision limit exceeded"). A user on Free
  can host one site. The dashboard should say so before creation, not fail half-way.
- **Free plan: services must sleep when idle** (`sleepApplication: true`), and every
  `serviceInstanceUpdate` must restate it. Sites then cold-start after idling. Show this as a
  plan limitation; paid plans can keep sites awake.
- **One new project per 30 seconds** per workspace. Creation retries after a pause.
- **No setup gate.** Railway can't be gated (D11): Instatic's setup is open on the public domain
  as soon as it deploys. Railway domains are random and under Railway's wildcard certificate,
  so unlike Docker sites they don't appear in certificate transparency logs one by one. The
  adapter should create the public domain only when the owner chooses **Open setup**, and the
  dashboard should push them to finish setup straight away.

**Decision:** Railway support proceeds with workspace tokens. OAuth stays deferred, as decided
earlier.

## 21. Step 9 design: Railway (workspace token)

Decided 2026-11-13, from the spike (§20) and Railway's schema. Scope is spec milestone 2:
connect an account securely, create sites with the Instatic Railway profile, show status, URL
and logs, support the actions Railway really offers, and handle revoked credentials.

**Connection.** Settings → Hosting providers → Railway takes a **workspace token**. Instatic Studio
verifies it (`apiToken { workspaces }`, then `workspace { plan, projectCount,
subscriptionPlanLimit }`), stores it encrypted with the master key
(`provider_credentials:<connection id>` context), and keeps the workspace ID, name, plan and
limits on the connection. The token is never shown again. **Check** re-verifies; a revoked
token marks the connection `invalid` and every Railway operation fails fast with
`RAILWAY_AUTH_FAILED` until the token is replaced. **Disconnect** is refused while sites use it.

**Capabilities come from the plan, not from the adapter alone.** From
`subscriptionPlanLimit`: room for another project (`projects` minus `projectCount`), backups
(`volumes.maxBackupsCount > 0`), custom domains (`networking.customDomains > 0`), volume size
and memory. The dashboard states each limit before creation instead of failing half-way. On
FREE, services must sleep when idle, so every service update sets `sleepApplication: true`
and the site page says sites cold-start after idling.

**Resources.** One Railway project per site (named after the site), with the `production`
environment, one service (`instatic`) from the pinned Instatic image, one volume at
`/app/storage`, and a Railway domain on port 8080. Their IDs are stored in
`instances.provider_resource_ref`. Variables come from the `railway-v1` profile, the site key
included; it is set once and kept by every redeploy.

**Operations** run in the worker as `railway.*` types (`provision`, `redeploy`, `restart`,
`stop`, `delete`), so Docker's `instance.*` handlers stay Docker-only. Each step stores what it
created before moving on, so a retry resumes instead of duplicating (projects are rate limited
to one per 30 seconds; creation waits and retries). A deploy is done when Railway reports
`SUCCESS` (its health check on `/health` passed) and the public URL answers `/health`.

**Updates.** Switch the image, deploy, wait. With a volume Railway stops the old container
before starting the new one, so an update has a short outage; a failed update leaves the site
`failed` with Railway's status, and recovery is redeploying a known version (D12).

**Deleting.** "Keep data" stops the deployment and leaves the Railway project and its volume in
the user's account (still billed by Railway; the dialog says so). "Delete data" deletes the
Railway project. The host-level `ALLOW_DATA_DELETION` rule is Docker's; on Railway the token's
owner is the one deciding.

**Setup.** Railway can't be gated (D11). The public domain is created during provisioning
(the spike showed `PUBLIC_ORIGIN` resolves at deploy time, and a domain added afterwards would
need another deploy). Railway domains are random and under Railway's wildcard certificate.
The site page opens `/admin` directly and tells the owner to finish setup now; **I've finished
setup** only records it.

**Logs.** The site page shows recent deployment logs from Railway (`deploymentLogs`).

**Network.** The worker needs to reach Railway's API, so it joins an `egress` network in
Compose (outbound only; nothing listens on it). Its earlier lack of internet access was not a
real boundary: the app container holds the same secrets and already has outbound access.
Custom-domain DNS lookups still run on the agent, because that is where they belong.

**Testing.** CI uses a fake Railway GraphQL API with the same rules (rate limit, FREE sleep
rule, plan limits). A live script drives Instatic Studio's own Railway code against a real account,
run by hand with a token.

**Out of this step:** Railway backups (FREE has none), custom domains on Railway (FREE has
none), Postgres, OAuth.

**Status, 2026-11-13: built.** `RailwayClient` in `packages/providers` (named operations, errors
mapped to retry or stop); provider connections (migration 0008: status incl. `disconnected`,
plan and limits in `details_json`, one connection per Railway workspace, and every non-Docker
site must belong to a connection); `railway.provision`, `redeploy`, `restart`, `stop`,
`confirm_setup` and `delete`; API endpoints, Settings → Hosting providers, a Railway option in
New project, and Railway's setup, logs and delete wording on the project page. The worker joins
an `egress` network in Compose.

**Found live, and handled:** Railway can supersede a requested deployment with a newer one of
its own (changing the image starts one), marking the first `REMOVED` within seconds. The worker
follows the service's newer deployment instead of reporting a failure.

Tests: client against a fake Railway API that enforces the live rules (FREE project limit and
sleep requirement, project rate limit, superseded deployments); API and worker end to end
(connection verified, encrypted and never returned; revoked token detected and replaced only
from the same workspace; admin-only; the official profile's variables, volume and health check;
update keeps variables and key; crash; plan full refused up front; rate limit waited out without
a second project; revoked token mid-life; stop, start, logs, setup; delete keeping or removing the
Railway project). **Live acceptance** (`railway.live.e2e.test.ts`, run by hand with a token)
passed against a real FREE workspace: connect, create, Instatic setup through the Railway address,
update to 0.0.21 with data kept, logs, delete.

## Before launch (tracked, 2026-11-15)

Not in the current roadmap, and not to be forgotten before Instatic Studio is launched:

1. ~~**Railway backups.**~~ Built (§28) from Railway's schema; **live test on a paid workspace
   still needed before launch.**
2. **Desktop app (Mac and Windows)** for people who don't want to self-host: planned for the
   **next public roadmap**. It can manage Railway and Render sites and Docker on the same
   machine, but not remote Docker hosts (their agents need Instatic Studio at a fixed public
   address). It builds on Instatic Studio export and import (planned after Render): a
   passphrase-encrypted `.studiohq` bundle whose import re-seals every secret under the new
   install's master key. That bundle is also how a desktop user moves to a self-hosted server
   when their team grows; the sites themselves never move.

3. ~~**Render disk snapshots.**~~ Done (§25): listed and restored from the site's Backups panel.
4. ~~**Custom domains on Railway.**~~ Built (§28) from Railway's schema; **live test on a paid
   workspace still needed before launch** (the TXT record's exact name and value format).

**Roadmap order from here (user decision, 2026-11-15):** Render (step 10), then Instatic Studio export
and import (step 11).

**Next public roadmap candidates (user ideas, for after launch):** the desktop app above, and a
**Plugin Library**: a private library of Instatic plugins installed and updated across many sites
from Instatic Studio. Assessment: build it as a fleet layer over Instatic's own plugin system (which
already has manifests, a sandbox, owner-approved permissions, per-site settings and versions),
not a new one; it needs an official Instatic API for plugin management first, because Instatic Studio
holds no Instatic admin credentials and Railway and Render offer no file access. Hard parts:
keeping the owner's permission approval in fleet rollouts, supply-chain safety (signed packages,
pinning, staged rollouts) and forward-only plugin migrations.

## 22. Changes made outside Instatic Studio (drift), 2026-11-15

Required by the user: if a site's resources are deleted or changed outside Instatic Studio (in
Railway's or Render's dashboard, or by hand on a Docker host), Instatic Studio notices and the
dashboard says so. Before this, a site's state only changed when Instatic Studio ran an operation, so
a deleted site kept showing "running".

**How it is observed.** Docker agents include their Instatic Studio resources (labelled containers,
volumes, networks) in every heartbeat; the host keeps the latest inventory. Railway is asked
directly (`project` with its services and volumes, then the latest deployment). Nothing is
changed while observing. A host whose inventory is older than three minutes, or an account whose
token was rejected, makes the site `unreachable`, not `drifted`.

**What counts as drift:** a missing container, network or volume; a container stopped while it
should run; a deleted Railway project, service or volume; a Railway deployment that crashed or
is gone while the site should run. A deleted volume, or project, is flagged as lost data.
Seen live on Railway: deleting a service leaves its volume in the project, detached; deleting a
volume leaves it listed, `isPendingDeletion`, until its deletion date (about two days later).
Instatic Studio reports both, with the date, because the data may still be restorable in Railway.

**When.** The worker checks every live site every five minutes
(`WORKER_DRIFT_INTERVAL_MS`), one worker at a time (a transaction-scoped advisory lock), and
skips sites an operation is changing. **Check again** on the site page runs it at once. The first
time a site drifts it goes in the activity log.

**What the dashboard offers:** restart for a stopped container or a crashed Railway deployment;
recreate the container (an update to the same version) when the container or network is gone
but the data is intact; and when data or the provider's project is gone, delete the site (with
its data, to remove what's left in Railway).

Render sites get the same checks when Render is added (step 10).

## 23. Render spike results, and the step 10 design (2026-11-15)

**Spike** (`scripts/spikes/render-live.ts`, an API key on a team workspace that already runs
paid services). Passed live with Instatic Studio's `render-v1` profile: an image-backed web service on
the **Starter** instance type with a **1 GB disk** at `/app/storage`, `/health` check, one
instance. It went `live`; Instatic's setup through the `onrender.com` address returned 201
without Instatic Studio setting `PUBLIC_ORIGIN` (Render provides the address); switching the image to
0.0.21 and deploying kept the data; deleting the service removed its disk.

**Constraints:**
- **A Render API key reaches every workspace the account belongs to.** Instatic Studio binds a
  connection to one workspace (owner) chosen when connecting, warns when the key reaches more
  than one, and only ever acts on services it created and recorded.
- **Disks need a paid instance type**, so a Render site always costs money; the dashboard says so.
  Render's API exposes no plan limits, so there is no up-front "room left" check as on Railway.
- **No setup gate** (D11). Render's address is `<service name>.onrender.com`, so service names
  carry part of the random instance ID (`<slug>-<8 hex>`): the address can't be guessed from
  the project slug. The site page pushes the owner to finish setup at once.
- A deploy with a disk stops the old instance before starting the new one (a short outage).
- Once, a request right after a deploy went `live` got Render's 502; two later runs didn't.
  The health step treats an early 502 as "not ready yet".

**Design.** The same shape as Railway (§21): a `RenderClient` (REST, errors mapped to retry or
stop), a connection holding the encrypted key plus the chosen workspace, `render.provision`,
`redeploy`, `restart`, `stop`, `confirm_setup` and `delete` operations that record what they
created so retries resume (a service is found again by its unique name), and the drift checks of
§22 for Render: the service deleted (with its disk and data), the disk gone, the service
suspended while it should run, or the latest deploy failed. "Keep data" on delete suspends the
service, keeping the disk (still billed by Render); "delete data" deletes the service and disk.

**Out of this step:** Render's disk snapshots (Render keeps daily ones on paid services;
restoring them through Instatic Studio goes on the before-launch list), custom domains on Render,
Postgres.

**Step 10 status, 2026-11-15: built.** `RenderClient` and `RENDER_CAPABILITIES` in
`packages/providers`; Render connections bound to one workspace (`/provider-connections/render`
with a workspace list step, warnings for multi-workspace keys and for billing); operations
`render.provision`, `redeploy`, `restart` (resumes a suspended service), `stop` (suspend),
`confirm_setup` and `delete` (suspend, or delete service and disk); Render's drift checks
(service deleted, disk gone, suspended, latest deploy failed); dashboard support in Settings,
New project and the project page.

Tests: client and API/worker end to end against a fake Render (auto-started first deploy, an
early 502 after going live, workspace scoping, free-plan disk refusal, outside changes);
**live acceptance** (`render.live.e2e.test.ts`, by hand with a key) passed against the user's
Render workspace: connect, create, Instatic setup through the Render address, update to 0.0.21
with data kept, logs, a suspension made in Render noticed by Instatic Studio, delete. The account was
left with only its own services.

## 24. Step 11 design: Instatic Studio export and import (2026-11-15)

A `.studiohq` file holds Instatic Studio's own records, so an install can be backed up, moved to
another server, and later moved from the desktop app to a self-hosted server (the before-launch
list). The sites themselves never move: they keep running on their hosts, Railway and Render.

**What is in it:** the workspace, users (with password hashes, so everyone signs in as before),
members, clients, projects, environments, provider connections, hosts (with agents' public
keys), sites, their storage, secrets, backups and domains, finished operations with their steps
and logs, and the activity log. **Not in it:** sessions (sign in again), one-time enrollment
tokens, and agent command and nonce tables, which are transient.

**Encryption.** Inside the file, secrets (site keys, claim tokens, provider tokens) are in plain
form, because the target install has a different master key. The whole document is therefore
encrypted with a **passphrase** the owner chooses (at least 12 characters): scrypt derives the key
(N=2^17, r=8, p=1, random salt) and AES-256-GCM encrypts the gzipped JSON. A short unencrypted
header carries the format version, KDF parameters and IV, and nothing about the workspace. A
wrong passphrase and a tampered file are both refused, because GCM authenticates the content.

**Export:** owner only, re-entering their password, from Settings. It is refused while an
operation is running, so no half-finished change is captured. It is logged in the activity log.

**Import:** only into a **fresh** install, in place of first-run setup, so it needs the setup
token (the same protection as setup, §2.6). Every row keeps its ID, so agents' identities,
provider resource IDs and encryption contexts stay valid, and every secret is sealed again under
the new install's master key. It runs in one transaction: it applies entirely or not at all. The
file's schema version must not be newer than the install's.

**Docker agents after a move:** their signatures still verify (their public keys moved with
the hosts). If Instatic Studio's address changed, run `studio-hq-agent set-url --url <new address>`
on each host and restart the agent; if DNS moved with it, nothing is needed.

**Step 11 status, 2026-11-15: built.** `apps/api/src/transfer/` (`bundle.ts`: the file format,
scrypt and AES-256-GCM; `snapshot.ts`: what is exported and how it is applied, in one transaction
under the first-run setup lock, with `operation_logs.seq` renumbered in order because it is an
identity column); `POST /export` (owner, password, passphrase of 12+) and `POST /setup/import`
(setup code, fresh install, uploads up to 100 MB); Settings → Export Instatic Studio; the first-run page's
**Restore from an export instead**; and `studio-hq-agent set-url`.

Tests: a full move into an install with a **different master key**: users sign in with their
old passwords, sites and their keys, provider tokens and the activity history come across, and
an agent's signed requests still verify. A wrong passphrase and a changed file are refused with
the same message; import needs the setup code and a fresh install; export needs the owner's
password and a long passphrase, and is refused while an operation is queued or running.

## 25. Render disk snapshots and custom domains (2026-11-15)

From the before-launch list, built ahead of the UI polish (user's order). Verified against
Render's published OpenAPI spec and its DNS guide.

**Snapshots.** Render takes a snapshot of a paid service's disk every day and keeps it for
seven days. `GET /disks/{diskId}/snapshots` lists them (`snapshotKey`, `createdAt`);
`POST /disks/{diskId}/snapshots/restore` with a key restores one. There is no way to take a
snapshot on demand, so a new site has none for up to a day, and a restore can't take a safety
copy first: the dialog says so, and needs the project's slug typed. The Backups panel of a Render
site lists Render's snapshots live (they are Render's, not stored by Instatic Studio) and offers
**Restore…**; `render.restore_snapshot` restores, waits for the site to answer again, and records
it.

**Custom domains.** The same `domains` rows and Domains panel as Docker sites. Render's API:
`POST /services/{id}/custom-domains` (adding an apex also adds a `www.` redirect, and the other
way round), `POST …/{name}/verify`, `DELETE …/{name}`; a domain is `verified` or `unverified`.
DNS instructions follow Render's guide: a `CNAME` to the site's `onrender.com` address; for a
root domain an `ALIAS`/`ANAME` to it, or else an `A` record to `216.24.57.1`; remove `AAAA`
records; Cloudflare must use a `CNAME`. Render does the DNS check itself, so no agent is involved.

`render.add_domain`: add the domain at Render and ask Render to verify it. Unverified: the domain
waits (`pending_dns`) with the instructions, and **Check again** asks Render again; nothing is
deployed. Verified: set `PUBLIC_ORIGIN` to every address of the site (primary first, the
`onrender.com` address always included), deploy, wait until the site answers through the
domain, and record it. Render issues the certificate itself; the check is that HTTPS to the
domain succeeds. `render.remove_domain` deletes it at Render, updates `PUBLIC_ORIGIN` (dropping it
once no custom domain is left, so Render's own address takes over again) and deploys;
`render.apply_primary_domain` reorders it and deploys.

**As built.** A restore Render refuses outright (the snapshot expired after it was listed) leaves
the site in its previous status; one whose outcome is unknown (a timeout) marks it failed, as the
disk may have changed. **Check again** on a live Render domain asks Render again and retries
HTTPS without redeploying, since its address is already in `PUBLIC_ORIGIN`. Removing a domain that
never went live doesn't redeploy either. If HTTPS doesn't work within five minutes of verifying,
the domain is live with its certificate "pending" and **Check again** re-tests it. Known limit: an
apex and its `www` twin are one pair at Render, so removing one of them, when both were added to
Instatic Studio, also removes the other at Render. Snapshot restores and domain changes are covered
against the fake Render; a live domain test needs a DNS record the user controls.

## 26. UI and UX overhaul (2026-11-15)

The user asked for serious UI/UX work, "not only UI", closer to Instatic's own admin. A first pass
(restyle, tabs) was followed by a critique of how Instatic Studio is actually used, by someone running
many client sites, and these changes.

**What was wrong**

1. **No answer to "is everything OK?"** Problems were spread over pages: a failed operation on a
   project page, drift on a card, an offline host on Infrastructure, a rejected key in Settings,
   a domain waiting for DNS inside a tab. Nothing collected them.
2. **Updating was blind.** The version was a free-text field. Nothing said a release existed, or
   which sites were behind.
3. **Where sites run was split**: Docker hosts in Infrastructure, Railway and Render accounts in
   Settings.
4. **Creating a site gave no guidance.** A select with "– not connected" suffixes; what each option
   meant (backups, domains, billing, privacy until setup) was only in a review list afterwards.
5. **Operations disappeared** when you left the project page.
6. **No way to jump** to a site quickly once there are many.

**What changed**

- **Dashboard** (the new home): a greeting, KPI tiles (sites, need attention, updates, backed up
  this week), a **Needs attention** list (`attention.ts`) built from data already in the API, most
  urgent first, each item linking to where it's fixed (failed or unhealthy sites, drift, setup not
  finished, domains not live, offline hosts, rejected keys, stale backups, available updates),
  **Where sites run**, **Recent activity** and the latest **Instatic** release. A **Get started**
  checklist shows on a fresh install until done or hidden.
- **Instatic releases**: `GET /instatic/releases` reads GitHub's public releases list
  (no credentials, nothing about the workspace sent; `user-agent: studio-hq`), cached an hour,
  failing soft to an empty list. Sites behind the latest release are marked on the dashboard,
  cards and project page, with **Update to x.y.z** (and a confirmation that mentions the last
  backup); version fields became selects of real releases, falling back to typing.
- **API additions for the dashboard**: each site's `lastBackupAt` and
  `domainsNeedingAttention`, and `GET /operations?active=true`.
- **Hosting** replaces Infrastructure and takes the Railway and Render accounts out of Settings
  (`/infrastructure` redirects). Settings keeps workspace, members and export.
- **New project**: hosting choices are tiles that say what each gives (private until setup,
  backups, domains, billing, sleeping on FREE), unusable ones shown disabled with the reason; the
  version defaults to the latest release.
- **Projects**: filters with counts (needs attention, awaiting setup, updates, per provider),
  linkable as `?filter=`; update markers on cards and rows.
- **Project page**: an Overview of **Status** (site, health, setup, backups, matches Instatic Studio,
  domains) and **Instatic** version tiles; tabs show a count when domains need you.
- **Activity**: one feed of operations and events, by day, filtered (operations, failures,
  changes).
- **Everywhere**: a top bar with a running-operations indicator (polls `active=true`), **⌘K**
  search over projects and pages, and an account menu.

**Visual language, following Instatic's `docs/design.md`**: top-bar navigation on black with the
page as a rounded sheet; large titles; borderless tiles separated by a 1px gap; uppercase widget
titles with a tint square; transparent bordered pill inputs; white primary buttons and overlay
fills for the rest; dot status rows; Inter, bundled with the app. Instatic Studio keeps its amber mark
and its own wording; providers take identity tints (Docker blue, Railway violet, Render mint).

**Not done (candidates):** updating several sites at once from the Updates filter; notifications
outside the app; a light theme (every colour is a token).

## 27. Import from Settings, passwords, hosting accounts, and the name (2026-11-15)

**The name.** The product is now **Instatic Studio** (user decision). Every user-facing mention
changed: the UI, page title, messages, CLI output, docs and the export file, now
`instatic-studio-<date>.istudio` (`.studiohq` files are still accepted). Internal identifiers
did not: the `@studio-hq/*` packages, `HQ_*` variables, container, image, database and cookie
names, the file format's magic line, and the repository. Renaming those would break existing
installs (the VPS) and exports for nothing a user sees.

**Import from Settings.** Besides first-run restore, an owner can replace a running install with
an export at any time (`POST /import`): their password, the file's passphrase and the typed word
`replace`. In one transaction, under the setup lock and refused while an operation runs, every
table in the schema is truncated (including what exports don't carry: sessions, agent commands,
nonces, reset links) and the snapshot applied, secrets sealed again under this install's master
key. Everyone is signed out (the cookie is cleared); the login page then says to sign in with an
imported account. Docker hosts enrolled only here lose their connection (their sites keep running,
unmanaged); hosts in the export keep their identity. The UI suggests exporting first, and the
import is recorded in the imported workspace's activity.

**Passwords.** Change in Settings (current password needed; other sessions and open reset links
end). Instatic Studio sends no email, so a forgotten password is reset with a one-time link
(`password_resets`, migration 0010, hashed token, 30 minutes, used once, claimed atomically). A
link is made by an owner or admin for a member (Settings → Members; admins not for owners), or on
the server with `apps/api/src/reset-password.ts <email>`, where printing it needs server access, the
same trust as the setup code. Using one signs that account out everywhere. SMTP-based reset can be
added later without changing this.

**Hosting.** One concept, "a place sites run", whatever it is: **Connected** shows every Docker
server and Railway or Render account as equal cards (status, sites, plan or system, actions);
below, **Add a place to run sites** offers the three options as tiles saying what each gives and
how many are connected, each opening its own form in a dialog (a server's enrollment commands
included). With nothing connected, the options are the page.

**Settings** was a wall of always-open forms. It now has a side menu (Your account, Workspace,
Members, Back up & move; each at `/settings/<section>`), and rare actions are a row with a
button opening a dialog: change password, export, import. Export and Import sit side by side;
Import's warnings and typed confirmation live in its dialog.

**Email.** Password reset by email is deferred to member invitations, which need email anyway.
The link approach is not weaker: a reset needs server access or an owner or admin, never a
mailbox that could itself be compromised. Limits: an admin can reset (and so enter) a
developer's account, which is within their authority and recorded in Activity; and the planned
desktop app will need its own recovery, since it has no server to run a command on.

**Tile corners (2026-11-15).** The joined look (borderless tiles with a 1px gap, the grid
clipping its outer corners) only works when tiles fill whole rows, as in the dashboard grids
with fixed column spans. Lists whose count varies (projects, hosting places) clipped a single
card, or a last row, into square right-hand corners. Those lists now use separate, fully rounded
cards with a normal gap; the joined look stays on the span-based dashboards.

**One card anatomy for hosting places (2026-11-16).** The Docker, Railway and Render cards
had three different shapes (a five-line preflight list on one, a plan-limits grid on another),
so the page read as noisy. Every card now has the same parts: a header (name, provider chip
and detail, status), a three-column facts row, one line of health or capability pills, detail
folded behind a disclosure (the preflight checklist opens by itself only when something needs
attention), and a footer with routine actions on the left and the destructive one (Revoke,
Disconnect) as a quiet ghost button on the right that turns red on hover.

## 28. Railway volume backups and custom domains (2026-11-16)

From the before-launch list. Both are plan-gated: Railway's FREE plan reports
`maxBackupsCount: 0` and `networking.customDomains: 0`, and the only connected workspace is FREE,
so the user chose to build from Railway's documentation and test live later. To lower that risk,
every query was checked against Railway's live schema: introspection is open without a token, and
an unauthenticated request with a wrong field fails validation (`GRAPHQL_VALIDATION_FAILED`)
before authorization, so all 30 named operations in `RailwayClient` were sent once and only
missing-variable or authorization errors came back. Shapes taken from the schema, not the docs:

- `volumeInstanceBackupCreate/Delete/Restore` return `WorkflowId { workflowId }`, followed with
  `workflowStatus(workflowId) { status error }` (`Complete | Error | NotFound | Running`). Backups
  are listed with `volumeInstanceBackupList` (`scheduleId` set when a schedule took it);
  schedules are `volumeInstanceBackupScheduleUpdate(volumeInstanceId, kinds: [DAILY|WEEKLY|MONTHLY])`.
- The backup API takes a **volume instance** ID, not the volume ID Instatic Studio stored at
  creation; it is looked up each time from the project's volumes (the instance mounted on the
  site's service).
- A custom domain's `status` carries `verified`, `verificationDnsHost`, `verificationToken`,
  `certificateStatus` and `dnsRecords { recordType fqdn requiredValue status purpose }`
  (`DNS_RECORD_STATUS_PROPAGATED` when Railway sees the record).

**Backups.** Railway takes and stores them, in the user's project, billed by Railway. Instatic
Studio lists them, takes one (`railway.backup`, an operation so it shows in history and holds
the site's operation lock), sets the three schedules, deletes one, and restores. Shown only
when the plan includes backups; otherwise the panel says which plan is needed.

**Restore** (`railway.restore_backup`): Railway restores into a *new* volume at the same mount
path and keeps the old one unmounted, so a restore loses nothing and needs no safety copy
(unlike Render, §25). In Railway's dashboard the restore is staged and applied by a deploy. The
operation: (1) refuses if the environment already has staged changes, because committing ours
would deploy someone's unrelated half-done change; (2) restores and waits for the workflow;
(3) commits the staged change if there is one, waits for the deployment that starts, and
deploys explicitly if none appears within a minute (covers the API applying the restore
directly); (4) records the new volume ID, so drift detection (§22) keeps seeing the site as
expected rather than "volume detached"; (5) health check. Before the deploy starts the site
still runs on its old volume, so a failure there returns it to its previous status.

**Domains** (`railway.add_domain`, `remove_domain`, `apply_primary_domain`): the same model and
panel as Render (§25). Differences: Railway gives each domain its own CNAME target and a TXT
ownership record, so the records are saved on the domain (`domains.dns_records_json`,
migration 0011) and shown under it with "Seen / Not yet". A domain is routed once `verified`
and its traffic records have propagated (or its certificate is already valid). Then
`PUBLIC_ORIGIN` becomes every origin, primary first; with no custom domains it goes back to
`https://${{RAILWAY_PUBLIC_DOMAIN}}`. The per-site allowance comes from the plan's
`customDomains` (Hobby 2, Pro 20 per Railway's docs) and is enforced before calling Railway;
`railway.app` addresses are refused.

**Known unknowns until the live test:** whether the API stages a restore or applies it directly
(both are handled); the TXT record's exact name format (shown as Railway returns it); whether
backup creation is refused on Hobby beyond `maxBackupsCount` (surfaced as Railway's message).

## 29. Member invitations (2026-11-16)

From the open-source launch audit: roles and permissions existed, but there was no way to add a
member, so every install was single-user while the target users are studios and agencies. The
user chose to ship invitations before launch.

**Design.** Same shape as password resets (§27), for the same reason: no email. An owner or
admin makes a one-time link for one email and role; it works once, for 7 days; only its SHA-256
is stored (`invitations`, migration 0012); claiming it is the same statement that checks it, so
it can't be used twice at once. The invitee sees the workspace, the inviter and the role, picks
a name and password, and is signed in. The email is fixed by the inviter, so a forwarded link
can't sign up someone else's address.

**Authority.** There is one owner. Owners hand out admin, developer and viewer; admins only
developer and viewer, and manage only those (`assignableRoles`, `canManageMember` in
`@studio-hq/shared`, used by both API and UI). Nobody changes their own membership. Inviting the
same email again revokes the earlier link; an admin can't cancel the owner's invitation of an
admin.

**Removing** deletes the membership, sessions and reset links and deactivates the user; activity
keeps their name. Inviting them back reactivates the same user with the new password.
**Export** doesn't carry pending invitations: their links point at the old address.

Not included (later): ownership transfer, email delivery, invitation to more than one workspace.

## 30. Bringing in existing Railway and Render sites (2026-11-16)

User request, moved ahead of launch for adoption: most early users already run an Instatic site
somewhere, and should be able to manage it from Instatic Studio without moving it.

**Finding sites** (read-only, `packages/providers/src/adopt.ts`): Railway via one `projects` query
(services, volumes with mount paths, each service instance's image, sleep setting and domains) plus
`variables` per Instatic service (references resolved); Render via `GET /services` in the connected
workspace, then each Instatic service's `env-vars`, `disks/{id}` and `custom-domains`. A service is
Instatic when its image is `ghcr.io/corebunch/instatic` (tag or digest). Verified live, read-only,
against the user's Railway workspace (found its one Instatic service with volume, key, version and
address) and Render workspace (listing works; it holds no Instatic service, so the per-service
Render reads are verified against the API reference and the fake only).

**Judging.** Blocked: no volume/disk; an external database; a SQLite file outside the volume; no
Railway address; a suspended Render service; already in this workspace. Noted: no readable or a
malformed `INSTATIC_SECRET_KEY` (Studio then holds no key), an unpinned image (`latest`: the next
update pins a release, and the UI counts it as older than any release), uploads outside the volume,
custom domains that come along, other services in the Railway project.

**Recording.** The API judges the site again (never trusting the list the browser saw) and records
project, instance, encrypted key and domains in one transaction, so a failure leaves nothing half
recorded; then `<provider>.adopt` only checks the site answers (an unanswering site is still
brought in, marked unhealthy). Nothing at the provider changes. The instance keeps the provider's
IDs plus `adopted`, and on Railway the service's own `sleep` setting, which updates now keep
instead of forcing it off on paid plans.

**Removing** (user decision: every option should be available, as for created sites). A
brought-in site's delete offers: leave it running (default; nothing changes at the provider), stop
it and keep its data (Railway stops the deployment, Render suspends), or delete its data. On
Railway, deleting data removes only its own service and volume (`serviceDelete`, `volumeDelete`)
unless the user explicitly picks the whole project, which may hold other services; a project
holding only the site is deleted whole, as for created sites. A
second Instatic Studio managing the same site can't be detected; the UI says not to do it.

