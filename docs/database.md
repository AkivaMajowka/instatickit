# Database

InstaticKit keeps everything in one Postgres database: workspaces and people, sites and where
they run, hosting credentials (encrypted), and the queue of operations. The schema is defined
with Drizzle in `packages/db/src/schema.ts`; migrations are in `packages/db/migrations` and the
app applies them when it starts.

Each site's own content (its pages, media, settings) is **not** here: it stays in the site's own
database (SQLite on its volume, or its own Postgres), so a site keeps working without InstaticKit.

## Tables

### People and access

| Table | What it holds |
|---|---|
| `workspaces` | The workspace: its name and the sites' base domain. One per install. |
| `users` | People who can sign in; passwords as Argon2id hashes. |
| `workspace_members` | Each person's role in the workspace: owner, admin, developer or viewer. |
| `sessions` | Signed-in browsers. Only a hash of each session token. |
| `password_resets` | One-time links to set a new password. Only hashes; no email is sent. |
| `invitations` | One-time links to join with a set email and role. Only hashes. |

### Sites

| Table | What it holds |
|---|---|
| `projects` | One per website: name, slug, tags. The agency-level record. |
| `environments` | Each project has one, "production"; the column leaves room for staging later. |
| `instances` | The running site: where it runs (host or hosting account), Instatic version and image digest, database type, hostname, status, health, setup state, drift. |
| `instance_storage` | The site's volumes or disks, kept as rows after a delete that keeps the data, so retained data stays listable. |
| `instance_secrets` | The site's secrets, encrypted with `INSTATICKIT_MASTER_KEY`: its Instatic key, the claim token, and for Postgres sites the database password and URL. |
| `backups` | Docker backups: where the archive is, its size and checksum, the Instatic version, and the fingerprint of the site key it needs. |
| `domains` | Custom domains on sites, unique across the install while in use. |
| `clients` | Reserved for grouping projects by client; not used by the dashboard yet. |

### Hosting

| Table | What it holds |
|---|---|
| `provider_connections` | Railway and Render accounts: the token or key, encrypted, and the plan and limits from the last check. |
| `hosts` | Docker servers: the agent's public key, its reported facts and resources. No credentials for the server. |
| `host_enrollment_tokens` | One-time tokens for connecting or reconnecting a server. Only hashes; 15 minutes. |
| `agent_commands` | Work for an agent: a closed set of command types. Payloads name the secrets they need; values are attached only when the agent claims the command. |
| `agent_request_nonces` | Recently used nonces, so a signed agent request can't be replayed. |

### Operations and history

| Table | What it holds |
|---|---|
| `operations` | Every change: its type, input, status, lease (which worker runs it) and retries. See [operations-engine.md](operations-engine.md). |
| `operation_steps` | The steps of each operation, with their state, so a retry resumes where it stopped. |
| `operation_logs` | Each operation's output, sanitized of secrets, append-only. |
| `activity_events` | The activity log: who did what, when. Append-only. |

### The install itself

| Table | What it holds |
|---|---|
| `instatickit_domains` | Domains for InstaticKit's own address. They belong to the install, not the workspace: not exported, and kept when an import replaces everything else. |

## How they connect

```mermaid
erDiagram
  workspaces ||--o{ workspace_members : has
  users ||--o{ workspace_members : is
  users ||--o{ sessions : "signs in"
  workspaces ||--o{ projects : has
  projects ||--|{ environments : has
  environments ||--o{ instances : runs
  hosts ||--o{ instances : "Docker sites"
  provider_connections ||--o{ instances : "Railway and Render sites"
  instances ||--o{ instance_storage : keeps
  instances ||--o{ instance_secrets : keeps
  instances ||--o{ backups : has
  instances ||--o{ domains : has
  instances ||--o{ operations : changes
  hosts ||--o{ host_enrollment_tokens : "connects with"
  hosts ||--o{ agent_commands : runs
  operations ||--o{ operation_steps : has
  operations ||--o{ operation_logs : writes
  operations ||--o{ agent_commands : sends
```

## Rules the database enforces

- **A site's key can't be changed or deleted** by accident. A trigger rejects any update or
  delete of an `INSTATIC_SECRET_KEY` row, unless the transaction opts in through the one audited
  path (deleting a site together with its data). Losing the key would make the site's encrypted
  settings unreadable.
- **The activity log is append-only:** a trigger rejects updates and deletes.
- **Allowed values** (statuses, roles, providers, storage roles) are `CHECK` constraints, so a
  bad value fails in the database, not just in the code.
- **Hostnames in use are unique:** within sites, site domains and InstaticKit's own domains,
  each by a partial unique index that ignores removed ones. The API also checks across the three
  before adding, because the edge proxy routes by hostname.

## Changing the schema

1. Edit `packages/db/src/schema.ts`.
2. Generate a migration: `bun run db:generate --name <what-changed>`.
3. Run the checks; `apps/api/test/migrations.test.ts` applies every migration to an empty
   database.
4. Never edit a migration that has been released; add a new one instead. CI's **Upgrade from
   the previous release** job upgrades a real install across your migration.

New tables holding workspace data must also go into the export (`apps/api/src/transfer`), or an
export and import would lose them.
