# Instatic Studio — Product & Technical Specification

**Working title:** Instatic Studio  
**Status:** MVP specification / implementation brief  
**Product type:** Open-source, self-hosted agency workspace and deployment control plane  
**First supported application:** [Instatic](https://github.com/corebunch/instatic)  
**Audience:** Freelancers, small studios, and agencies managing multiple independent Instatic websites

---

## 1. Product summary

Instatic Studio is a self-hosted workspace for managing multiple website projects from one dashboard. Its first job is to make it easy to create, deploy, access, and operate independent Instatic installations without repeating the same setup work for every site.

A user signs in to one Instatic Studio workspace and sees all their projects. From there, they can create a new Instatic project, choose where it should run, monitor its deployment, open its public website or Instatic admin, and perform supported operational actions.

**Instatic Studio is a control plane, not a replacement CMS and not a hosting company.** Instatic remains an independent application. Each project owns its own Instatic process, database, uploads, secrets, and deployment lifecycle. The project can run on the user's VPS/Docker host, Railway, Render, or another supported target in the future. The hosting provider account and its charges remain the user's responsibility.

The product must be useful to a single-person studio on one VPS, while being architecturally capable of managing projects spread across multiple hosting accounts and servers.

### Core promise

> One workspace for all your websites. Create a new Instatic project, choose where it runs, and manage every project from one place.

### Product principles

1. **Independent sites:** A project must keep running if Instatic Studio is temporarily unavailable.
2. **No hosting lock-in:** Users own the infrastructure, domains, databases, media, and backups.
3. **Use Instatic's deployment contract:** Do not fork or rewrite Instatic's runtime setup. Use its published image, documented environment variables, storage rules, health check, and existing provider templates.
4. **Provider-neutral control plane:** A provider is an adapter. The product's project model must not depend on Railway, Render, or Docker-specific fields.
5. **Safe by default:** Persistent data and encryption keys must survive redeploys. Destructive operations require explicit confirmation.
6. **Honest capabilities:** Only show actions a provider adapter actually supports. Never display a fake universal “restart”, “backup”, or “custom domain” capability.
7. **Progressive complexity:** A beginner can create a default SQLite site. Advanced users can choose Postgres, a VPS, a provider account, a pinned Instatic version, and custom domains.

---

## 2. Product scope and terminology

Use these terms consistently in the UI and code:

- **Workspace:** One Instatic Studio installation and its agency/team account. The initial release supports one workspace per installation, while database records should carry `workspace_id` for future multi-workspace support.
- **Project:** The agency-level record representing a website/client engagement. It contains metadata and can have one or more environments.
- **Environment:** A named deployment of a project, typically `production` or `staging`.
- **Instance:** The actual Instatic application deployment behind an environment. It has a provider, provider resource IDs, URLs, status, runtime configuration, and persistent data.
- **Provider connection:** Credentials/configuration allowing Instatic Studio to interact with a Railway account, Render workspace, or Docker host.
- **Host:** A Docker host/server registered with Instatic Studio. It may be the same server that runs Instatic Studio or a remote server.
- **Deployment operation:** An asynchronous create, update, restart, stop, restore, or delete job with progress and logs.

A project can eventually have multiple environments, but the MVP should create one production environment by default. The schema should not make staging impossible later.

---

## 3. Supported deployment model

### 3.1 Three distinct ways to run a project

Instatic Studio must not force every Instatic instance onto the Instatic Studio server. It should provide a common project dashboard over multiple deployment targets.

| Target | What Instatic Studio does | Where the site runs | MVP status |
|---|---|---|---|
| **Managed Docker host** | Provisions and operates an Instatic container on a registered Docker host; creates persistent storage and routing | User's VPS or server | First fully automated provider |
| **Railway** | Uses Railway's API to create/manage resources using Instatic's documented image/runtime configuration | User's Railway account | First managed-platform integration; implement after Docker vertical slice |
| **Render** | Uses Render's API/Blueprint capabilities and Instatic's official Render configuration | User's Render workspace | Managed-platform integration after Railway or in parallel if API testing supports it |
| **External Docker host** | Connects to another Docker Engine and provisions the same documented image contract | User's remote VPS/server | Supported by the Docker provider architecture; may follow local-host MVP |
| **Other providers** | Future provider adapters | User's chosen platform | Extension point only; not an MVP promise |

Instatic Studio itself can run on a VPS using Docker Compose. That is separate from where project instances run.

### 3.2 Instatic facts the implementation must respect

Instatic is one Bun server that serves the admin, CMS API, publisher, and public website. It is distributed as a Docker image and supports SQLite or PostgreSQL through `DATABASE_URL`. Its documented runtime contract includes:

- `PORT`
- `DATABASE_URL`
- `UPLOADS_DIR`
- `STATIC_DIR`
- `INSTATIC_SECRET_KEY`
- `PUBLIC_ORIGIN`
- `TRUSTED_PROXY_CIDRS` (optional, for client IP attribution)

The image defaults include `STATIC_DIR=/app/dist` and `UPLOADS_DIR=/app/uploads`, but providers may mount storage elsewhere and override those values. Instatic runs database migrations on boot. Its health endpoint is `/health`.

**Persistence is not optional:** `UPLOADS_DIR` contains media, fonts, plugin/module packages, and published artefacts. SQLite deployments must persist the SQLite file as well. A Postgres deployment must persist the Postgres database and the uploads directory separately.

**Secret key is critical:** `INSTATIC_SECRET_KEY` must be generated once per instance and retained across redeploys/restores. Instatic uses it to encrypt reversible server-side secrets, including AI provider credentials, plugin secrets, and MFA TOTP seeds. Replacing or losing it can make existing secrets unreadable.

**Database default:** SQLite is appropriate for a normal single-site installation. PostgreSQL is appropriate when an installation needs multiple simultaneous admin writers, more than one app container, or managed database backups. The MVP should default to SQLite and make Postgres an advanced option where supported.

**Versioning:** Deploy a pinned Instatic release/tag by default, not a floating `latest` tag. Offer an explicit “follow latest” option later. Before deployment, check that the selected image supports the host architecture. Do not hardcode a repository version or CPU architecture in the application.

### 3.3 Provider capability model

Provider actions are not identical. Define a capability set returned by every adapter, for example:

```ts
export type ProviderCapabilities = {
  create: boolean;
  deploy: boolean;
  restart: boolean;
  stop: boolean;
  delete: boolean;
  status: boolean;
  logs: boolean;
  metrics: boolean;
  customDomains: boolean;
  backups: boolean;
  restore: boolean;
  persistentStorage: boolean;
  postgres: boolean;
};
```

The UI must hide or disable actions that are not supported. A provider may support “redeploy” but not a generic “restart”; keep those concepts distinct.

### 3.4 Recommended rollout of providers

**Release 0.1:** Fully automate a Docker deployment on the local/registered Docker host. Support creating, checking status, opening, restarting/redeploying, and deleting an Instatic instance. This proves the end-to-end lifecycle and data isolation.

**Release 0.2:** Add Railway and Render provider adapters. Both platforms expose programmatic infrastructure APIs, and Instatic maintains deployment configurations for both. The integration must use provider APIs and the official Instatic image/runtime contract rather than scraping or simulating browser clicks.

**Release 0.3:** Add external Docker hosts over a secure remote connection, provider-level logs/metrics, backup/restore workflows, and project environments.

The provider interface and database model must be present from the start, even though all provider adapters are not delivered in 0.1.

---

## 4. Primary user journeys

### Journey A: First-time setup

1. User deploys Instatic Studio on their own server with the provided Docker Compose installation.
2. User opens the Instatic Studio URL and creates the initial owner account.
3. Setup wizard asks for the workspace name and a base domain (for example, `studio.example.com`).
4. User connects a Docker host or confirms the local Docker host is available.
5. Instatic Studio runs a preflight check: Docker access, disk space, hostname/DNS instructions, ports, and proxy readiness.
6. User reaches the empty projects dashboard with a clear “Create project” action.

### Journey B: Create a new Instatic project on Docker

1. Click **New project**.
2. Enter project name and optional client/description.
3. Choose `Production` as the initial environment.
4. Choose **Docker host** and select an available host.
5. Select a project subdomain, such as `northstar.studio.example.com`.
6. Choose database: SQLite (default) or PostgreSQL (advanced; only where the adapter supports the required lifecycle).
7. Choose Instatic version: stable pinned release (default).
8. Review a summary of resources and ownership. Clearly state that the instance is hosted on the selected user's server.
9. Confirm creation.
10. A deployment activity view shows each operation step and relevant logs.
11. On successful health check, show **Open site** and **Open Instatic admin**.
12. Because Instatic has its own first-run owner setup, the first admin visit may show Instatic's setup wizard. Instatic Studio must not pretend that an Instatic admin user has been created unless the Instatic project explicitly supports a documented bootstrap method.

### Journey C: Create a project on Railway or Render

1. Click **New project** and select Railway or Render.
2. If no provider connection exists, connect the user's provider account or enter a scoped API token using the provider's supported authentication flow.
3. Select account/workspace and region/options exposed by the provider.
4. Instatic Studio creates the resources from Instatic's documented configuration: image, required variables, persistent volume/disk, health check, and optional managed Postgres resources.
5. Wait for provider deployment and `/health` to pass.
6. Save provider resource IDs, public URL, and current deployment metadata in Instatic Studio.
7. Link to the provider dashboard as well as the Instatic admin.

If a provider API cannot fully automate part of this flow, the adapter must present a clearly labeled guided handoff and a checklist. Do not represent a manual template launch as a completed automated provisioning operation.

### Journey D: Return to an existing project

1. User searches or filters the projects list.
2. Opens a project overview.
3. Sees environment, public URL, Instatic admin URL, hosting provider, deployment version, health state, last operation, and available actions.
4. Opens the public site or Instatic admin in a new tab, or opens provider logs/settings where supported.

### Journey E: Update an Instatic project

1. User opens a project and selects **Update**.
2. Instatic Studio shows current version and target version.
3. It confirms that persistent storage is attached and the encryption key will remain unchanged.
4. It starts a redeploy using the selected image tag.
5. It waits for the platform's deployment result and Instatic health check.
6. It marks the deployment successful only after health check passes.
7. If the deployment fails, show logs and keep the previous persistent data intact. Rollback to the prior image is offered only if the provider supports it and the database migration compatibility is understood.

### Journey F: Delete a project

1. User chooses **Delete project**.
2. Confirmation clearly distinguishes deleting the deployment from deleting persistent data.
3. Default action should be **Remove deployment, preserve backup/data where possible** or require an explicit data-destruction checkbox before permanent volume/database deletion.
4. Instatic Studio runs provider cleanup and records the result.
5. If provider deletion fails partially, show remaining resource IDs and a retry action.

---

## 5. Information architecture and screens

### 5.1 Global navigation

Keep the primary navigation small:

- **Projects** — main dashboard and project list.
- **Infrastructure** — provider connections, Docker hosts, and account status.
- **Activity** — deployment operations and workspace activity.
- **Settings** — workspace details, users, domain, security, and backups for Instatic Studio itself.

Do not turn the MVP into a full agency CRM, time tracker, invoicing app, or generic project management tool.

### 5.2 Projects dashboard

Purpose: answer “What websites do I have, and are they healthy?” at a glance.

Components:

- Page heading and **New project** button.
- Search by project name, domain, or client label.
- Filters: provider, status, environment, tag.
- Project cards or compact table, user-selectable later.
- Each item displays: project name, public URL, provider, environment, Instatic version, status, and last deployment.
- Quick actions: open site, open admin, view project.
- Empty state with a prominent create action and a brief explanation.

Avoid showing invented metrics such as visitor counts. Only show resource usage when the provider exposes reliable data.

### 5.3 New project wizard

Use a short, progressive wizard:

**Step 1 — Basics**
- Project name (required)
- Slug (generated, editable, unique within workspace)
- Client/organization label (optional; lightweight grouping only)
- Description/tags (optional)

**Step 2 — Hosting**
- Provider: Docker host / Railway / Render
- Provider connection or host
- Display cost/ownership caveat: billing belongs to the user's provider account

**Step 3 — Instatic configuration**
- Environment name (default Production)
- Instatic version (pinned stable release default)
- Database (SQLite default; Postgres where supported)
- Public hostname (provider-generated URL or custom subdomain)
- Advanced variables hidden under an advanced section

**Step 4 — Review & create**
- Provider and account/host
- Database type
- Storage requirements
- Domain/URL
- Version
- Operations that will be performed
- Any estimated provider charges only when returned by provider data; otherwise say “provider billing varies”

### 5.4 Project overview

Header:
- Project name and status
- Public site URL
- **Open site** and **Open admin** buttons
- Provider badge and environment switcher (future)

Sections/tabs:
1. **Overview:** deployment status, version, provider, hostname, created date, last successful deploy, latest operation.
2. **Deployments:** history, versions, status, logs, initiated by, timestamp.
3. **Infrastructure:** provider resource IDs, instance/storage configuration, available metrics.
4. **Settings:** project metadata, environment variables (secrets masked), domain, version policy.
5. **Backups:** later release; list snapshots, create, restore, download/export where supported.
6. **Activity:** project-specific event log.

MVP can combine the sections into one page if that produces a simpler implementation; the concepts should remain separated.

### 5.5 Infrastructure screen

- List connected Docker hosts and managed-provider accounts.
- Show connection state, last verified time, provider identity, and project count.
- Add/edit/remove a connection.
- Test connection.
- Show warnings for expired or insufficient credentials.
- Never show full tokens after saving.

### 5.6 Activity screen

- Filter by project, provider, operation type, status, and date.
- Show queued/running/succeeded/failed operations.
- Open operation details with step timeline and sanitized logs.
- Provide retry only when the operation is safe to retry.

---

## 6. Provisioning lifecycle

Provisioning must run asynchronously in a worker. An HTTP request should create an operation and return an operation ID; it must not hold a browser request open while provisioning occurs.

### 6.1 State model

Project/instance statuses:

- `draft`
- `provisioning`
- `awaiting_setup` — infrastructure is healthy, but initial Instatic setup may still be incomplete
- `running`
- `degraded`
- `stopped`
- `updating`
- `deleting`
- `failed`
- `unknown`

Operation statuses:

- `queued`
- `running`
- `succeeded`
- `failed`
- `cancelled`
- `needs_attention`

### 6.2 Docker provisioning sequence

1. Validate project slug and requested hostname.
2. Validate host connectivity, Docker API version, architecture, available disk, and required network/proxy configuration.
3. Pull the pinned official Instatic image (`ghcr.io/corebunch/instatic:<tag>`).
4. Create an isolated persistent storage volume/directory for the instance.
5. Generate a unique `INSTATIC_SECRET_KEY` for the instance and store it encrypted in Instatic Studio's secret store.
6. Configure environment:
   - `PORT` set to the container's internal port.
   - `DATABASE_URL=sqlite:/app/storage/data/cms.db` for the default SQLite profile.
   - `UPLOADS_DIR=/app/storage/uploads`.
   - `STATIC_DIR=/app/dist`.
   - `INSTATIC_SECRET_KEY` generated once and persisted.
   - `PUBLIC_ORIGIN=https://<assigned-hostname>` when needed for the reverse-proxy/public-origin setup.
   - `TRUSTED_PROXY_CIDRS` only when the actual proxy network is known and needs client-IP attribution; never set broad trust by default.
7. Attach the container to the private application network and reverse proxy. Do not expose the container's admin port directly to the public internet when proxy routing is available.
8. Start the container.
9. Wait for `/health` to return healthy, with bounded retries and timeout.
10. Save the generated public/admin URLs and provider resource IDs.
11. Mark the infrastructure healthy and set project status to `awaiting_setup` until first-run setup is confirmed or explicitly acknowledged; do not infer owner-account creation from health alone.
12. Record operation success and an audit event.

For the first Docker MVP, use SQLite by default. PostgreSQL can be a later Docker profile once per-project database creation, credential rotation, and backup/restore are implemented. Do not share one SQLite file between projects.

### 6.3 Railway provisioning sequence

Use the official Railway GraphQL API and a user's explicitly connected account. Build resources to match the official Instatic Railway template:

- App service from the official Instatic image.
- `PORT` matching the public target port.
- Persistent app volume mounted at `/app/storage`.
- SQLite database at `/app/storage/data/cms.db`, or managed Railway Postgres with upload volume when Postgres is selected.
- `UPLOADS_DIR=/app/storage/uploads` and `STATIC_DIR=/app/dist`.
- Unique `INSTATIC_SECRET_KEY` generated for the instance.
- Public origin configured consistently with the Railway public domain; preserve any custom-domain origins if added.
- Health check path `/health`.
- Railway-specific runtime settings required by the official template (including `RAILWAY_RUN_UID=0` where the current template requires it for volume permissions).

Do not assume Railway uses the same ports, volume paths, or runtime variables as Docker/Render. Derive these from the provider adapter's tested template/configuration.

### 6.4 Render provisioning sequence

Use Render's API/Blueprint capabilities and the official Instatic Render configuration. Support the documented SQLite profile first; add the Postgres profile with the required Render Postgres resource and persistent uploads disk.

The adapter must account for Render's service port, generated environment variables, persistent disk, health check path `/health`, and custom-domain origin behavior. Do not copy Railway's assumptions into Render.

### 6.5 Failure handling and compensation

Provisioning is a saga, not one atomic transaction. Every step must be recorded.

- Each operation has a stable idempotency key.
- Provider resource IDs are persisted as soon as they are created.
- Retrying a failed operation must inspect existing provider resources before creating duplicates.
- If step 6 fails after step 4 created a volume, the system should either safely clean up the orphan or leave a visible `needs_attention` state with a cleanup action.
- Never automatically delete persistent data as compensation for an application container failure.
- Provider API timeouts must be treated as an unknown outcome until reconciled by querying the provider.
- Error messages shown to users should be understandable; detailed sanitized logs remain available to operators.

---

## 7. Technical architecture

### 7.1 Recommended shape: modular monolith + worker

Start with one repository and one deployable product, split into clear modules. Do not introduce microservices for the MVP.

```text
studio-hq/
  apps/
    web/                 React dashboard
    api/                 HTTP API and authentication
    worker/              background operation runner
  packages/
    db/                  schema, migrations, repositories
    providers/           provider interface and adapters
    instatic/            Instatic deployment contract/templates
    security/            encryption, secret handling, audit helpers
    shared/              types, validation, errors
  deploy/
    docker-compose.yml   Instatic Studio deployment
    proxy/               reverse-proxy examples/config
  docs/
```

The API and worker can share one codebase and packages. They may initially run in the same container with separate process commands, but keeping worker execution separate from HTTP request handlers is mandatory.

### 7.2 Stack recommendation

| Layer | Recommendation | Reason |
|---|---|---|
| Dashboard | React + TypeScript + Vite | Lightweight admin SPA; familiar tooling |
| API | Bun + TypeScript | Matches Instatic's runtime ecosystem; fast and simple |
| Validation | TypeBox or Zod | Validate all API and provider boundaries |
| HQ database | PostgreSQL | Reliable central metadata, operations, and team records |
| DB access | Drizzle or Kysely | Typed SQL and migrations |
| Jobs | PostgreSQL-backed job table for MVP | Avoid Redis/queue infrastructure initially |
| Docker provider | Docker Engine API through a restricted host agent/socket boundary | Native container lifecycle management |
| Reverse proxy | Traefik or Caddy | Route project subdomains and terminate TLS |
| Secrets | AES-256-GCM envelope encryption using an HQ master key | Encrypt provider tokens and per-instance secret material at rest |
| Packaging | Docker Compose | Easy self-host installation |

Do not mount the Docker socket into a publicly reachable API container without an isolation boundary. Docker socket access is effectively host-root access. Preferred options:

1. A small local provisioning agent with a narrowly scoped authenticated API; or
2. A dedicated worker process with Docker socket access, isolated from the public web/API process, with strict authorization and network controls.

For remote hosts, prefer a restricted agent or mutually authenticated TLS connection. Avoid exposing an unauthenticated Docker TCP socket or storing reusable root SSH passwords.

### 7.3 Provider adapter interface

The interface should model capabilities and asynchronous operations rather than pretend all providers behave identically.

```ts
export type ProviderId = "docker" | "railway" | "render";

export interface DeploymentProvider {
  id: ProviderId;
  getCapabilities(connectionId: string): Promise<ProviderCapabilities>;
  validateConnection(connectionId: string): Promise<ConnectionCheck>;
  createInstance(input: CreateInstanceInput): Promise<ProviderResourceRef>;
  getInstanceStatus(ref: ProviderResourceRef): Promise<InstanceStatus>;
  deploy?(ref: ProviderResourceRef, input: DeployInput): Promise<ProviderOperationRef>;
  restart?(ref: ProviderResourceRef): Promise<ProviderOperationRef>;
  stop?(ref: ProviderResourceRef): Promise<ProviderOperationRef>;
  delete?(ref: ProviderResourceRef, options: DeleteOptions): Promise<ProviderOperationRef>;
  getLogs?(ref: ProviderResourceRef, options?: LogOptions): Promise<LogPage>;
  getMetrics?(ref: ProviderResourceRef): Promise<MetricsSnapshot>;
  attachDomain?(ref: ProviderResourceRef, domain: string): Promise<DomainResult>;
}
```

Optional methods are deliberate. The UI should render actions based on returned capabilities. In production code, use discriminated result types and typed provider errors; do not let raw provider payloads leak into the domain model.

### 7.4 Instatic deployment definition

Create a versioned, tested Instatic deployment profile separate from provider adapters:

```ts
export type InstaticDeploymentConfig = {
  version: string;                  // pinned release tag
  database: "sqlite" | "postgres";
  port: number;
  databaseUrl: SecretValue;
  uploadsDir: string;
  staticDir: string;
  secretKey: SecretValue;
  publicOrigin: string;
  trustedProxyCidrs?: string[];
  healthPath: "/health";
};
```

Provider adapters translate this canonical profile into provider-specific resource and environment configuration. Keep provider-specific overrides out of project business logic.

### 7.5 Domains and routing

For Docker-hosted sites, allow a workspace to configure a base domain such as `sites.example.com`. Each project receives a subdomain such as `project-slug.sites.example.com`.

The installation guide must explain DNS requirements. A wildcard DNS record can point project subdomains at the host, while a reverse proxy routes each hostname to the correct private container. TLS must be automatic or clearly configurable.

For Railway and Render, use the provider-generated URL initially. Custom domains can be added through provider capabilities in a later release.

Every instance must have a correct `PUBLIC_ORIGIN`. This is important because Instatic uses it for CSRF origin checks when TLS terminates at a proxy. Do not confuse `PUBLIC_ORIGIN` with `TRUSTED_PROXY_CIDRS`; the latter is for client-IP attribution and is not a substitute for the public origin.

### 7.6 Authentication and access

Instatic Studio authentication is separate from each Instatic site's owner login.

MVP:
- Instatic Studio owner account created at first launch.
- Email/password login with secure, HTTP-only, same-site cookies.
- Invite additional studio users.
- Roles: `owner`, `admin`, `developer`, `viewer`.
- Enforce workspace membership and project-level access in every API request.
- Audit create/update/delete, provider connection changes, secret access, and deployment actions.

**No SSO assumption:** Instatic does not become SSO-enabled merely because Instatic Studio tracks it. In the MVP, “Open admin” opens the separate Instatic admin URL; users authenticate with that Instatic installation. Do not store Instatic admin passwords in Instatic Studio, scrape sessions, or embed the admin in an iframe. Cross-instance SSO is a future integration requiring an explicit supported authentication mechanism.

---

## 8. Database schema

Use PostgreSQL for Instatic Studio itself. All primary keys should be UUIDs. Include `created_at`, `updated_at`, and `workspace_id` where applicable. Store provider payloads only as sanitized JSON metadata; do not duplicate secrets in raw JSON.

### 8.1 Core tables

#### `workspaces`
- `id`
- `name`
- `slug`
- `base_domain` nullable
- `settings_json`
- `created_at`
- `updated_at`

#### `users`
- `id`
- `email` unique
- `name`
- `password_hash`
- `is_active`
- `last_login_at`
- `created_at`
- `updated_at`

#### `workspace_members`
- `id`
- `workspace_id`
- `user_id`
- `role` (`owner`, `admin`, `developer`, `viewer`)
- `created_at`
- unique (`workspace_id`, `user_id`)

#### `clients` (lightweight grouping, not CRM)
- `id`
- `workspace_id`
- `name`
- `notes` nullable
- `created_at`
- `updated_at`

#### `projects`
- `id`
- `workspace_id`
- `client_id` nullable
- `name`
- `slug`
- `description` nullable
- `status`
- `tags_json`
- `created_by`
- `created_at`
- `updated_at`
- unique (`workspace_id`, `slug`)

#### `environments`
- `id`
- `workspace_id`
- `project_id`
- `name` (`production`, `staging`, or custom)
- `environment_type`
- `is_default`
- `created_at`
- `updated_at`

#### `instances`
- `id`
- `workspace_id`
- `project_id`
- `environment_id`
- `provider_id` (`docker`, `railway`, `render`)
- `provider_connection_id` nullable
- `host_id` nullable
- `provider_resource_ref` JSON (resource IDs only; no credentials)
- `public_url` nullable
- `admin_url` nullable
- `custom_domain` nullable
- `instatic_version`
- `database_type`
- `status`
- `last_health_check_at` nullable
- `last_healthy_at` nullable
- `created_at`
- `updated_at`

#### `provider_connections`
- `id`
- `workspace_id`
- `provider_id`
- `display_name`
- `auth_type`
- `encrypted_credentials`
- `credential_key_version`
- `provider_account_ref` nullable
- `status`
- `last_verified_at` nullable
- `created_at`
- `updated_at`

#### `hosts`
- `id`
- `workspace_id`
- `name`
- `connection_type` (`local_agent`, `remote_agent`, `remote_docker_tls`)
- `connection_config_encrypted`
- `status`
- `last_seen_at` nullable
- `architecture` nullable
- `available_disk_bytes` nullable
- `created_at`
- `updated_at`

#### `instance_secrets`
- `id`
- `workspace_id`
- `instance_id`
- `secret_name`
- `encrypted_value`
- `key_version`
- `created_at`
- `updated_at`
- unique (`instance_id`, `secret_name`)

Store `INSTATIC_SECRET_KEY`, database credentials, provider tokens, and any other secret values here or in a dedicated secrets service. The value must never be returned to the browser after creation.

#### `operations`
- `id`
- `workspace_id`
- `project_id` nullable
- `instance_id` nullable
- `provider_id`
- `operation_type`
- `status`
- `idempotency_key` unique
- `requested_by` nullable
- `input_json` (redacted)
- `result_json` (sanitized resource IDs/status only)
- `error_code` nullable
- `error_message` nullable
- `started_at` nullable
- `finished_at` nullable
- `created_at`

#### `operation_steps`
- `id`
- `operation_id`
- `step_key`
- `label`
- `status`
- `progress_percent` nullable
- `log_text` (sanitized; consider append-only log storage for large output)
- `started_at` nullable
- `finished_at` nullable
- `created_at`

#### `activity_events`
- `id`
- `workspace_id`
- `project_id` nullable
- `actor_user_id` nullable
- `event_type`
- `summary`
- `metadata_json` (sanitized)
- `created_at`

### 8.2 Later tables

Add only when the feature is being implemented:
- `backups` — provider, backup type, object location, size, checksum, status, retention, encryption metadata.
- `domains` — hostname, instance, verification state, DNS instructions, TLS state.
- `project_members` — project-level user access overrides.
- `resource_snapshots` — provider CPU/memory/disk snapshots where supported.
- `webhook_events` — provider webhook delivery IDs and processing state.

### 8.3 Data constraints

- Provider credential values must be encrypted at rest using an HQ master key supplied outside the database.
- Never store raw Docker socket paths, SSH private keys, API tokens, or database passwords in unencrypted `JSONB` fields.
- Encrypt `INSTATIC_SECRET_KEY` and all generated database credentials.
- Back up the HQ master key separately from the database. If it is lost, encrypted provider credentials and instance secrets may be unrecoverable.
- Do not put secret values in operation inputs, logs, error messages, analytics, or browser payloads.
- Use soft deletion for project metadata where useful, but deleting provider resources must be an explicit operation with clear data-retention behavior.

---

## 9. API outline

Use versioned endpoints under `/api/v1`. Exact response shapes can be finalized during implementation, but maintain consistent validation and error envelopes.

### Workspace and users
- `GET /api/v1/me`
- `GET /api/v1/workspace`
- `PATCH /api/v1/workspace`
- `GET /api/v1/members`
- `POST /api/v1/invitations`
- `PATCH /api/v1/members/:id`

### Projects
- `GET /api/v1/projects`
- `POST /api/v1/projects`
- `GET /api/v1/projects/:projectId`
- `PATCH /api/v1/projects/:projectId`
- `POST /api/v1/projects/:projectId/delete` (creates an asynchronous operation)

### Instances and deployments
- `GET /api/v1/projects/:projectId/instances`
- `POST /api/v1/projects/:projectId/instances`
- `GET /api/v1/instances/:instanceId`
- `GET /api/v1/instances/:instanceId/status`
- `POST /api/v1/instances/:instanceId/deploy`
- `POST /api/v1/instances/:instanceId/restart`
- `POST /api/v1/instances/:instanceId/stop`
- `GET /api/v1/instances/:instanceId/logs`

Unsupported actions should return a structured `CAPABILITY_NOT_SUPPORTED` error, though the UI should normally hide those actions first.

### Providers and hosts
- `GET /api/v1/providers`
- `GET /api/v1/provider-connections`
- `POST /api/v1/provider-connections`
- `POST /api/v1/provider-connections/:id/test`
- `DELETE /api/v1/provider-connections/:id`
- `GET /api/v1/hosts`
- `POST /api/v1/hosts`
- `POST /api/v1/hosts/:id/test`

### Operations
- `GET /api/v1/operations`
- `GET /api/v1/operations/:operationId`
- `POST /api/v1/operations/:operationId/retry`
- `POST /api/v1/operations/:operationId/cancel` (only for cancellable steps)

### API behavior
- Require authentication and authorization on all non-public routes.
- Validate every request and provider response at boundaries.
- Use cursor pagination for logs and activity.
- Return `202 Accepted` plus an operation ID for asynchronous operations.
- Use idempotency keys for create/deploy/delete requests.
- Do not return secret values in any endpoint.

---

## 10. Security and operational requirements

### Security baseline

1. Instatic Studio must be private by default and require authentication before exposing project controls.
2. Use secure session cookies, CSRF protection, rate limiting, and password hashing with a modern password-hashing algorithm.
3. Encrypt provider credentials and instance secrets at rest. The HQ master key must come from an environment variable or mounted secret, not a DB row.
4. Redact `Authorization`, passwords, database URLs, `INSTATIC_SECRET_KEY`, and provider tokens from logs.
5. Treat Docker host access as privileged host administration. Separate public API from privileged provisioning execution.
6. Use per-project networks/volumes and least-privilege access wherever the host/provider permits.
7. Verify workspace and project authorization on every read and write; do not trust project IDs from the browser.
8. Record security-sensitive actions in an append-only activity log.
9. Never run arbitrary shell commands supplied by project names, tags, environment values, or browser input.
10. Do not expose container admin ports publicly when reverse-proxy routing is configured.

### Reliability baseline

- Periodic health checks for each instance, with provider polling/backoff.
- Clear distinction between `unknown` (could not verify) and `failed` (verified failure).
- Bounded retries with exponential backoff for transient provider errors.
- Operation timeouts and stuck-operation detection.
- Database transactions for Instatic Studio metadata updates; provider operations handled through idempotent jobs.
- Structured logs with correlation IDs (`operation_id`, `instance_id`).
- Graceful shutdown of the worker without losing queued jobs.

### Backup principles

The product must not claim that a site is backed up just because its container or database is healthy. A complete Instatic backup includes both the database and uploads. For SQLite, include the database file and uploads directory. For Postgres, back up the database and uploads independently. Preserve `INSTATIC_SECRET_KEY` securely so encrypted settings remain usable after restore.

MVP may rely on provider-native persistence and backups, but it must state that clearly and not present it as an integrated Instatic Studio backup. A later backup feature should create coordinated, verifiable snapshots and test restoration.

---

## 11. Non-goals for the MVP

Do not build these in the first release:

- A replacement for Instatic's page editor, CMS, media library, or publishing workflow.
- A generic arbitrary-container PaaS or Kubernetes control plane.
- A full client CRM, invoicing, proposals, contracts, or time tracking suite.
- Global content search across all Instatic databases.
- Shared login/SSO into Instatic installations.
- Automatic DNS registrar management across every DNS vendor.
- Fully automated migration between hosting providers.
- Advanced multi-region, autoscaling, or clustered Instatic deployment.
- Full staging/preview deployment workflow.
- Billing or resale of hosting resources.

These may become future modules, but should not delay the core create/manage/open workflow.

---

## 12. MVP milestones and acceptance criteria

### Milestone 0 — Foundation

Deliver:
- Repository structure and local development environment.
- Instatic Studio Docker Compose deployment with PostgreSQL.
- First-run owner setup and authentication.
- Workspace and user/member model.
- Initial dashboard shell.
- Encryption and secret-redaction utilities.

Acceptance criteria:
- A new operator can deploy Instatic Studio using the documented self-host instructions.
- The first account can be created without a preconfigured user in the database.
- Unauthorized users cannot access workspace/project API data.
- A test confirms secrets never appear in browser responses or logs.

### Milestone 1 — Project registry and Docker provider

Deliver:
- Projects dashboard and create-project wizard.
- Local Docker host connection/preflight.
- Docker provider adapter.
- Instatic deployment profile for a pinned release and SQLite.
- Persistent volume, per-instance secret key, hostname routing, and health checks.
- Operation queue, step timeline, logs, retry, and reconciliation.
- Open public site and open Instatic admin links.

Acceptance criteria:
- Create two Instatic projects on one host; each has a unique container, volume, secret key, and hostname.
- Restart/redeploy either instance without losing its database or uploaded media.
- Restarting Instatic Studio does not stop already-running Instatic containers.
- One project cannot access another project's storage through the normal application/container path.
- A failed deployment is visible and retryable without creating duplicate resources.
- The app only reports `running` after `/health` succeeds.
- The initial Instatic owner setup is clearly communicated.

### Milestone 2 — Railway integration

Deliver:
- Secure Railway account connection.
- Resource creation using the documented Instatic Railway image/volume/environment profile.
- Deployment status, URL, logs, and supported operations.
- Provider connection health and credential revocation handling.

Acceptance criteria:
- A user can provision a new Instatic site into their own Railway account from Instatic Studio.
- The app, storage volume, environment variables, and health check match the current official Instatic Railway guide.
- Redeploy preserves data and `INSTATIC_SECRET_KEY`.
- Instatic Studio stores Railway resource IDs and never stores tokens in plaintext.

### Milestone 3 — Render integration

Deliver:
- Secure Render workspace connection.
- Resource creation from the official Instatic Render Blueprint configuration.
- Status, deployment, logs, provider URL, and supported operations.

Acceptance criteria:
- A user can provision a new Instatic site into their own Render workspace.
- The correct Render disk/database configuration is used for the selected database profile.
- The app health check and public origin behavior match the current official Instatic Render guide.
- Repeated operations are idempotent and do not create duplicate services/databases.

### Milestone 4 — Reliability and backups

Deliver:
- Instance health polling and status history.
- Backup/restore support for Docker-hosted SQLite first.
- Version update UI and safe redeploy flow.
- Operation cleanup/reconciliation tools.
- Documentation for disaster recovery and master-key backup.

Acceptance criteria:
- A test site can be backed up, deleted/recreated, and restored with content/media intact.
- A restored site can decrypt its previously stored Instatic secrets when the original `INSTATIC_SECRET_KEY` is restored.
- The operator can see the exact backup scope and last successful backup time.

---

## 13. Testing strategy

### Unit tests
- Slug normalization and uniqueness.
- Provider capability mapping.
- Instatic environment/profile generation.
- Secret encryption/decryption and key-version handling.
- Authorization policy checks.
- Operation state transitions and idempotency.
- Provider error normalization and log redaction.

### Integration tests
- Docker create/start/health/logs/restart/delete lifecycle.
- Persistent SQLite database and uploads across container replacement.
- Reverse-proxy hostname routing and TLS in a test environment.
- Provider API token validation and resource reconciliation using mocked APIs.
- Migration tests for HQ database schema.

### End-to-end tests
- First-time workspace setup.
- Create two projects and open each admin/public URL.
- Failed image pull and retry.
- Provider connection expires.
- User without permission attempts to delete a project.
- Delete deployment while preserving backup/data.

### Manual release checklist
- Verify current Instatic image tag and architecture.
- Verify official Instatic deployment docs/templates have not changed.
- Confirm persistent storage paths and health endpoint.
- Confirm `PUBLIC_ORIGIN` and proxy behavior.
- Confirm generated `INSTATIC_SECRET_KEY` is retained across redeploy.
- Confirm no secrets are present in logs, API output, crash reports, or activity metadata.

---

## 14. UX and visual direction

The interface should feel like a calm, professional studio control center, not a crowded hosting control panel.

- Dark mode can be the initial default, with a light theme available later.
- Prioritize project names, domain, status, and quick access over infrastructure jargon.
- Use provider icons/labels as secondary metadata.
- Make **Open admin** and **Open site** the most immediate project actions.
- Keep logs and resource details one level deeper.
- Use clear deployment progress steps and useful error explanations.
- Use confirmation dialogs for deletion, credential changes, and restore operations.
- Avoid fake success animations or vague “deploying...” states without visible steps.

### Example project card

```text
┌──────────────────────────────────────────────────────────────┐
│ Northstar                 RUNNING                 Railway     │
│ northstar.example.com                                         │
│ Instatic 0.x · Production · SQLite                            │
│ Last deploy: 2 hours ago                                      │
│                                                              │
│ [Open admin]  [Open site]  [Project settings]                 │
└──────────────────────────────────────────────────────────────┘
```

---

## 15. Open-source and self-hosting requirements

- Use a permissive open-source license compatible with the project goals (MIT or Apache-2.0; choose before publishing).
- Include a complete Docker Compose self-host installation.
- Include `.env.example` with descriptions and safe placeholders.
- Include upgrade and backup instructions for Instatic Studio itself.
- Include a no-cloud-dependency mode: Instatic Studio must function without any account or service owned by the original maintainers.
- Provider API connections belong to the person self-hosting the application.
- No mandatory telemetry. If optional anonymous telemetry is ever added, it must be opt-in and documented.
- Include threat model, security policy, contribution guide, issue templates, and supported-provider matrix.
- Document that users pay their own Railway, Render, VPS, domain, database, and storage bills.
- Pin dependencies and container images for releases; provide a clear update path.

---

## 16. Key product decisions (treat as defaults unless deliberately changed)

1. **Instatic Studio is a control plane, not a host.** It can provision on user-owned infrastructure but does not sell or subsidize hosting.
2. **Instatic instances remain independent.** They must continue to serve sites if Instatic Studio is offline.
3. **Docker is the first fully automated deployment target.** Railway and Render adapters follow the same provider interface and use their official APIs/templates.
4. **One project has one production instance by default.** The schema supports more environments later.
5. **SQLite is the default Instatic database.** PostgreSQL is an advanced option based on actual Instatic guidance and provider support.
6. **Use the official Instatic image and runtime settings.** No fork, custom bootstrap, or unsupported environment variables are required for normal provisioning.
7. **No SSO in MVP.** Instatic Studio links to the separate Instatic admin.
8. **No automatic client portal or CRM in MVP.** Keep the product centered on projects and deployments.
9. **Backups must cover database + uploads + secret key.** Provider-native storage alone is not a complete backup story.
10. **Provider operations are asynchronous, observable, and idempotent.**

---

## 17. Reference documentation

These sources were checked while preparing this specification. Re-check them during implementation because Instatic is pre-1.0 and its APIs/deployment workflow may change.

### Instatic
- [Repository README](https://github.com/corebunch/instatic)
- [Deployment overview and runtime contract](https://github.com/corebunch/instatic/blob/main/docs/deployment/README.md)
- [Railway deployment guide](https://github.com/corebunch/instatic/blob/main/docs/deployment/railway.md)
- [Render deployment guide](https://github.com/corebunch/instatic/blob/main/docs/deployment/render.md)
- [VPS deployment guide](https://github.com/corebunch/instatic/blob/main/docs/deployment/vps.md)
- [Generic Docker image guide](https://github.com/corebunch/instatic/blob/main/docs/deployment/docker-image.md)
- [Architecture overview](https://github.com/corebunch/instatic/blob/main/docs/architecture.md)
- [Site export/import and transfer](https://github.com/corebunch/instatic/blob/main/docs/features/site-transfer.md)

### Provider APIs
- [Railway API and integrations](https://docs.railway.com/integrations/api)
- [Railway OAuth and integration options](https://docs.railway.com/integrations)
- [Render API](https://render.com/docs/api)

---

## 18. Implementation instruction for an AI coding agent

Before writing code:

1. Read the current Instatic deployment docs linked above, especially the runtime contract, Railway, Render, VPS, and Docker image guides.
2. Inspect the current Instatic release/tag and deployment templates. Treat the repository as the source of truth; do not rely only on this specification if the repo has changed.
3. Create a short implementation plan and identify any mismatch between this document and current provider APIs/templates.
4. Build the project as a modular monolith with a worker and a provider adapter boundary.
5. Implement the Docker-host vertical slice end to end before expanding to Railway and Render.
6. Add tests for persistence, secret retention, idempotency, isolation, and health checks before adding UI polish.
7. Do not invent an Instatic API for bootstrapping users, configuring SSO, or performing admin actions. Use only documented interfaces; otherwise leave those actions inside Instatic.
8. Keep the product self-hostable and functional without access to the original author's infrastructure.

**Definition of done for the first public MVP:** A user can self-host Instatic Studio, connect a Docker host, create two isolated Instatic projects with separate persistent storage and secrets, see their status in one dashboard, open both sites/admins, and redeploy either one without losing its content or media. The sites continue running when Instatic Studio is stopped.
