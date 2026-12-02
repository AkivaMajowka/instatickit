# API

InstaticKit has two HTTP APIs, both served by the `app` container:

- **The dashboard API**, under `/api/v1`, used by the web dashboard with a session cookie.
- **The agent API**, under `/agent/v1`, used only by host agents, with signed requests.

Neither is a public, versioned API for scripts yet; API tokens are on the
[roadmap](../ROADMAP.md). The routes live in `apps/api/src/routes`, and the request and response
types in `packages/shared/src/api.ts`, shared with the dashboard.

## Conventions

- **JSON in and out.** Bodies are validated with Zod; a request is limited to a small size
  (an uploaded export, to more).
- **Errors** always have the same shape, with a stable `code` and a message written for people:

  ```json
  { "error": { "code": "VALIDATION_FAILED", "message": "Check the highlighted fields.", "fields": { "name": "Choose a name." } } }
  ```

  Codes (`packages/shared/src/errors.ts`): `VALIDATION_FAILED` (400), `UNAUTHENTICATED` (401),
  `INVALID_CREDENTIALS` (401), `FORBIDDEN` (403), `CSRF_REJECTED` (403), `NOT_FOUND` (404),
  `CONFLICT` (409), `CAPABILITY_NOT_SUPPORTED` (409), `SETUP_REQUIRED`, `SETUP_ALREADY_COMPLETE`,
  `RATE_LIMITED` (429), `PROVIDER_UNAVAILABLE` (502), `INTERNAL_ERROR` (500).
- **Changes run as operations.** Anything that touches a server or a hosting account (create a
  site, update, back up, add a domain…) answers `202 Accepted` with an `operationId` straight
  away. The worker runs the operation; the dashboard follows it with `GET /operations/:id`,
  which lists its steps and logs. See [operations-engine.md](operations-engine.md).
- **Idempotency.** Requests that start an operation accept an `Idempotency-Key` header, so a
  retried request doesn't start the same work twice.
- **Every response** carries an `X-Request-Id`, also written to the logs. Query strings are
  never logged, since that is where tokens tend to end up.

## Security

- **Sessions:** an HTTP-only, `SameSite=Lax` cookie (`Secure` whenever the address is HTTPS), set
  by `POST /auth/login` or at setup. Only a SHA-256 hash of the session token is stored.
- **CSRF:** every `POST`, `PATCH`, `PUT` and `DELETE` must carry an `Origin` header that is
  InstaticKit's install address or one of its live domains (Settings → InstaticKit's address).
- **Roles:** `owner`, `admin`, `developer`, `viewer` (`packages/shared/src/domain.ts`). Viewers
  read; developers also deploy; owners and admins also manage hosting, members and settings,
  and delete. Each route checks the permission it needs.
- **First run:** until the owner account exists, only the setup routes work, and setup needs
  the setup code printed on the server.
- **Rate limits:** sign-in (per address and per email), password changes and reset links, setup,
  invitations, export and import, and agent enrollment. Behind the edge proxy, the address comes from `X-Forwarded-For`, trusted only from
  the proxy's network (`INSTATICKIT_TRUSTED_PROXY_CIDRS`).
- **Headers:** a strict Content Security Policy (`'self'` only), and no framing.

## Dashboard routes

All under `/api/v1`. "Op" marks routes that start an operation.

| Area | Routes |
|---|---|
| Setup and sign-in | `GET /setup/status`, `POST /setup`, `POST /setup/import`, `POST /auth/login`, `POST /auth/logout`, `POST /auth/password`, `POST /auth/reset-password`, `POST /auth/invitation`, `POST /auth/accept-invitation` |
| Account and workspace | `GET /me`, `GET /about`, `GET /workspace`, `PATCH /workspace` |
| Members | `GET /members`, `POST /members/:userId/role`, `POST /members/:userId/remove`, `POST /members/:userId/reset-link`, `GET /invitations`, `POST /invitations`, `POST /invitations/:id/revoke` |
| Projects | `GET /projects`, `GET /projects/:id`, `POST /projects` (Op), `POST /projects/:id/delete` (Op) |
| Bringing in sites | `GET /provider-connections/:id/existing-sites`, `POST /projects/adopt` (Op) |
| Site actions | `POST /instances/:id/deploy`, `/restart`, `/stop`, `/setup-complete` (Op); `POST /instances/:id/check` (drift); `GET /instances/:id/logs`; `GET /instances/:id/claim-link` |
| Docker backups | `GET` / `POST /instances/:id/backups` (Op), `POST /backups/:id/restore` (Op), `POST /backups/:id/delete` (Op) |
| Railway backups | `GET` / `POST /instances/:id/railway-backups`, `POST …/railway-backups/schedules`, `POST …/railway-backups/restore` (Op), `POST …/railway-backups/:backupId/delete` |
| Render snapshots | `GET /instances/:id/snapshots`, `POST /instances/:id/snapshots/restore` (Op) |
| Site domains | `GET` / `POST /instances/:id/domains` (Op), `POST /domains/:id/check` (Op), `POST /domains/:id/remove` (Op), `POST /instances/:id/primary-address` (Op) |
| Docker servers | `GET /hosts`, `POST /hosts`, `POST /hosts/:id/enrollment-token` (also Reconnect), `POST /hosts/:id/revoke`, `POST /hosts/:id/test` (Op) |
| Hosting accounts | `GET /provider-connections`, `POST /provider-connections/railway`, `POST /provider-connections/render/workspaces`, `POST /provider-connections/render`, `POST /provider-connections/:id/check`, `POST /provider-connections/:id/token`, `POST /provider-connections/:id/disconnect` |
| Operations and activity | `GET /operations`, `GET /operations/:id`, `POST /operations/:id/retry`, `POST /operations/:id/cancel`, `GET /activity` |
| InstaticKit's address | `GET /instatickit/addresses`, `POST /instatickit/domains` (Op), `POST /instatickit/domains/:id/check` (Op), `POST /instatickit/domains/:id/remove` (Op), `POST /instatickit/primary-address` |
| Moving InstaticKit | `POST /export`, `POST /import` |
| Releases | `GET /instatic/releases`, `GET /instatickit/update` |

Outside `/api/v1`: `GET /healthz` (checks the database) and the dashboard's static files.

## Agent routes

Under `/agent/v1`, for host agents only; see [host-agent.md](host-agent.md) for the protocol.

| Route | Purpose |
|---|---|
| `POST /agent/v1/enroll` | Bind the agent's new public key to a host, with a one-time token |
| `POST /agent/v1/local-enroll` | The agent on InstaticKit's own server connects by itself, with its local secret |
| `POST /agent/v1/heartbeat` | Report facts (Docker version, disk, architecture) and the managed resources |
| `POST /agent/v1/commands/claim` | Long-poll for the next command; secrets are attached only here |
| `POST /agent/v1/commands/result` | Report a command's outcome |

Every agent request is signed with the host's Ed25519 key over the method, path, query, body
hash, timestamp and a nonce. A request is valid once, within a short clock-skew window.

## A site's creation, end to end

```mermaid
sequenceDiagram
  participant D as Dashboard
  participant A as API
  participant DB as Postgres
  participant W as Worker
  participant G as Agent (Docker server)
  D->>A: POST /api/v1/projects
  A->>DB: project, instance, site key (encrypted), queued operation
  A-->>D: 202 { operationId }
  W->>DB: claim the operation (lease)
  loop each step
    W->>DB: queue an agent command
    G->>A: POST /agent/v1/commands/claim
    A-->>G: command (+ secrets it needs)
    G->>G: create network, volumes, container, route
    G->>A: POST /agent/v1/commands/result
    W->>DB: step done, logs
  end
  D->>A: GET /api/v1/operations/:id (polling)
  A-->>D: steps, logs, status
```

On Railway and Render, the worker calls the provider's API in place of the agent.
