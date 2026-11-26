# Architecture

InstaticKit is a control plane for [Instatic](https://github.com/corebunch/instatic) sites.
It creates and manages sites, but never serves them. Each site runs on its own, on a Docker host
you own or in your own Railway or Render account, with its own database, uploads and key. If
InstaticKit stops, every site keeps serving.

This page is the map. The reasons behind each choice are in [docs/adr](docs/adr). The full
working log, with the evidence gathered against Instatic's source and the provider APIs, is in
[docs/history](docs/history/feasibility-reconciliation.md).

## The pieces

```mermaid
flowchart LR
  browser([Browser])
  subgraph studio[InstaticKit]
    api[api<br/>HTTP API + dashboard]
    worker[worker<br/>operations engine]
    db[(Postgres)]
  end
  subgraph host[Each Docker host]
    agent[instatickit-agent]
    edge[edge proxy<br/>Caddy, :80/:443]
    siteA[site A]
    siteB[site B]
  end
  railway[(Railway API)]
  render[(Render API)]

  browser -- HTTPS --> edge
  edge --> api
  edge --> siteA
  edge --> siteB
  api --> db
  worker --> db
  agent -- "outbound HTTPS, signed<br/>long-poll for commands" --> api
  agent -- Docker socket --> siteA
  agent -- Docker socket --> siteB
  agent --> edge
  worker -- workspace token --> railway
  worker -- API key --> render
```

| Component | Where | What it does |
|---|---|---|
| `apps/api` | InstaticKit server | Hono HTTP API under `/api/v1` (cookie sessions) and `/agent/v1` (signed agent requests). Serves the built dashboard. Validates requests and queues operations; never does slow work itself. |
| `apps/worker` | InstaticKit server | Runs operations: calls Railway and Render APIs, and turns Docker steps into agent commands. Checks live sites for drift every five minutes. Has no HTTP server and no Docker access. |
| `apps/agent` | Each Docker host | The only component with the Docker socket. Connects out to InstaticKit, claims commands from a closed set, enforces its own policy, manages the edge proxy. |
| `apps/web` | Browser | React + Vite dashboard. |
| Postgres | InstaticKit server | All of InstaticKit's state, including the operations queue. No Redis or separate queue. |

The packages under `packages/` hold the shared logic: `db` (Drizzle schema and migrations),
`operations` (the engine), `providers` (Railway and Render clients, bringing in existing sites),
`instatic` (deployment profiles and keys), `security` (encryption, redaction, logging),
`agent-protocol` (signed request format and command schemas), `hosts` (enrollment and the
command queue), `drift` (comparing observed state with what should exist) and `shared` (types,
roles and API schemas used by both the API and the dashboard).

## How a change happens

Every change to a site (create, update, restart, stop, back up, add a domain, delete) is an
**operation**: a row in Postgres with ordered steps. Nothing slow runs inside an HTTP request.

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as api
  participant W as worker
  participant G as agent
  B->>A: POST /api/v1/projects (idempotency key)
  A->>A: validate, check role and what the host or account allows
  A->>A: insert project, instance, operation (one transaction)
  A-->>B: 202 + operation id
  W->>A: claim operation (FOR UPDATE SKIP LOCKED, lease)
  loop each step
    W->>A: queue agent command
    G->>A: long-poll, claim command (signed)
    G->>G: check policy, run Docker calls
    G->>A: report result (signed)
    W->>W: checkpoint step result
  end
  W->>A: operation succeeded, activity recorded
  B->>A: poll operation, show progress and log
```

- **Leases and fencing.** A worker holds a lease on the operation and renews it. Every write
  is conditioned on the lease owner and attempt number, so a worker that lost its lease can't
  write anything. Another worker picks the operation up where it stopped.
- **Checkpoints.** Each finished step's result is stored, and later attempts skip finished
  steps. A step that times out counts as "unknown outcome" and must be reconciled, never
  blindly repeated.
- **Idempotency.** Repeating a request with the same key returns the original operation.
  Agent commands and provider calls look before they create, so retries never make duplicates.

Details: [docs/operations-engine.md](docs/operations-engine.md).

## Providers

Each provider has a **deployment profile** that follows Instatic's own official setup for it:
port, storage mounts, `DATABASE_URL`, `UPLOADS_DIR` and origin. Sites use SQLite on a volume,
or Postgres: on a Docker server, a Postgres container next to the site; on Railway, a Railway
Postgres service. Postgres sites on Render are planned.

| | Docker host | Railway | Render |
|---|---|---|---|
| Credentials | Agent enrolled with a one-time token (on InstaticKit's own server, it connects by itself); Ed25519 key per host | Workspace token | API key |
| Resources per site | Container, private network, data and uploads volumes, edge route (plus a Postgres container and volume) | Project, service, volume, Railway domain (plus a Postgres service) | Web service, disk |
| Setup protection | Gated at the edge proxy until you confirm setup | Warning only | Warning only |
| Backups | SQLite snapshot or `pg_dump`, plus an uploads archive, on the server | Railway volume backups (Pro plan) | Render disk snapshots |
| Custom domains | Through the edge proxy, with automatic HTTPS | Railway custom domains (paid plans) | Render custom domains |

What an account can do depends on its plan: checking a Railway account records its plan and
limits (projects, backups, custom domains). The API refuses an action the site's host or
account can't do with `CAPABILITY_NOT_SUPPORTED` and a reason, and the dashboard shows that
reason instead of the button.

## Secrets

- InstaticKit generates each site's `INSTATIC_SECRET_KEY`, so it can back the site up and
  restore it. The key is write-once: a database trigger refuses changes outside restore.
- Site keys and provider credentials are encrypted with AES-256-GCM under `INSTATICKIT_MASTER_KEY`, with
  a key version for rotation.
- Docker commands never carry secrets in their stored payload. The agent receives them only in
  the response that hands it the command.
- Logs and operation inputs pass through redaction before they're stored or shown.

More in [SECURITY.md](SECURITY.md) and [docs/host-agent.md](docs/host-agent.md).

## Drift

Sites can be changed outside InstaticKit: a container removed by hand, a Railway service
deleted in Railway's dashboard. The worker compares what should exist with what does: agents
report their labelled resources with every heartbeat, and Railway and Render are asked
directly. A site whose resources are missing or stopped is shown as **changed outside
InstaticKit**, with what's missing and whether data was lost. Observation never changes
anything; the dashboard offers repairs for the user to choose.

## Moving InstaticKit

InstaticKit's own records can be exported to a `.instatickit` file, encrypted with a passphrase
(scrypt + AES-256-GCM), and imported into a fresh install. Sites don't move; agents reconnect to
the new address, and secrets are sealed again under the new install's master key.

## Repository layout

```
apps/api            HTTP API; serves the dashboard
apps/worker         Operations engine and drift checks
apps/agent          Host agent (the only component with Docker access)
apps/web            Dashboard
packages/db         Schema and migrations
packages/operations Queue, leases, steps, logs
packages/providers  Railway and Render clients, bring-in
packages/instatic   Deployment profiles, image tags, site keys
packages/security   Encryption, redaction, logger
packages/agent-protocol  Signed requests and command schemas
packages/hosts      Enrollment and agent command queue
packages/drift      Drift detection
packages/shared     Types, roles, API schemas
deploy/             Compose stack, agent image, install smoke test
docs/               Self-hosting, API, database, host agent, operations engine, testing, ADRs, history
```
