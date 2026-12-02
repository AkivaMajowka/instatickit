# Adding a hosting provider

InstaticKit runs sites on Docker servers (through the host agent), on Railway and on Render.
This guide is for adding another platform, say Fly.io or Coolify. Read
[ARCHITECTURE.md](../ARCHITECTURE.md) first; Render (`render-v1`) is the most recent provider
and the best one to copy.

Open an issue before starting: a provider is a lot of code to review and maintain, and we should
agree that it fits.

## Ground rules

- **Follow Instatic's own setup for that platform.** If Instatic documents how to deploy to it
  (a template, a blueprint, a compose file), a site made by InstaticKit must look like one made
  that way: same image, port, storage paths and environment. Then a site can be brought in, or
  left, without changes. If Instatic has no setup for it, propose one in the issue first.
- **InstaticKit holds the site's key.** It generates `INSTATIC_SECRET_KEY`, stores it encrypted
  and sets it as a variable, never letting the platform generate it
  ([ADR 0005](adr/0005-instatickit-holds-site-keys.md)); otherwise backups can't be restored.
- **The user's account, the user's bill.** Credentials are the user's own token for their own
  account, stored encrypted with `INSTATICKIT_MASTER_KEY`. Say clearly what the platform will charge.
- **Every change is an operation** with idempotent steps, so a crash or retry never creates
  things twice. Look a resource up by name before creating it.
- **Never invent a capability.** Offer domains, backups or Postgres only once they work against
  the real platform, and label anything tested only against a fake as beta.

## What to add

| Piece | Where | What it does |
|---|---|---|
| Provider ID | `packages/shared/src/domain.ts` (`PROVIDER_IDS`), plus a migration for the `CHECK` constraints | Names the provider everywhere. |
| Deployment profile | `packages/instatic/src/profiles.ts` | Port, storage mounts, `DATABASE_URL`, `UPLOADS_DIR`, how `PUBLIC_ORIGIN` is set, platform variables. Versioned: change the version when the definition changes. |
| API client | `packages/providers/src/<provider>.ts` | A small typed client for the platform's API: find, create, deploy, restart, stop, delete, logs. Map its errors to `ProviderError` kinds (`auth_failed`, `rate_limited`, `not_found`, `conflict`, `transient`, `unknown_outcome`), so callers know whether retrying helps. |
| Connecting an account | `apps/api/src/routes/providers.ts` | Check the token against the API, store it encrypted, keep the plan and limits in `details_json`. |
| Creating a site | `apps/api/src/routes/projects.ts` | The new placement kind, the profile, refusing what the account can't do (with a reason). |
| Operations | `apps/worker/src/handlers/<provider>.ts`, registered in `apps/worker/src/index.ts` | `<provider>.provision`, `.redeploy`, `.restart`, `.stop`, `.confirm_setup`, `.delete`, then domains and backups if supported. Store the platform's IDs in `instances.provider_resource_ref` as soon as each resource exists. |
| Drift | `packages/drift/src/index.ts` | Notice the service, storage or domain being deleted or stopped on the platform, outside InstaticKit. Read-only ([ADR 0009](adr/0009-drift-observe-only.md)). |
| Bringing in sites | `packages/providers/src/adopt.ts`, `apps/worker/src/handlers/adopt.ts` | Optional: find Instatic sites already running in the account and recognise how they were set up. |
| Dashboard | `apps/web/src/components/HostingProviders.tsx`, `pages/NewProject.tsx`, `pages/ProjectDetail.tsx` | The connect form, the choice in New project with what it costs and what it can't do, and the site's actions. |
| Docs | `README.md` feature table, `docs/self-hosting.md` | What works, what is beta, what the platform charges. |

## Tests

- **A fake of the platform's API** in `packages/providers/test/fake-<provider>.ts`, faithful
  enough to catch mistakes: unknown IDs fail, names are unique, state changes stick. See
  `fake-railway.ts` and `fake-render.ts`.
- **Client tests** in `packages/providers/test`, including how errors map to kinds.
- **End-to-end API tests** in `apps/api/test/<provider>.e2e.test.ts`: connect, create, update,
  stop and start, delete keeping and removing data, drift, and a retry in the middle of
  provisioning that must not create anything twice.
- **A live test** against a real account, `apps/api/test/<provider>.live.e2e.test.ts`, skipped
  unless a token file is given (see `RENDER_LIVE_KEY_FILE`). It creates real, billed resources
  and deletes them at the end. Run it before the provider is called tested; say in the pull
  request whether you did.

See [testing.md](testing.md) for how the suites fit together.
