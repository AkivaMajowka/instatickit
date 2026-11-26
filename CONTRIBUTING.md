# Contributing

Thanks for helping with InstaticKit. Bug reports, fixes, documentation and tests are all welcome.

## Before you start

- **Bugs:** open an issue with what you did, what you expected, what happened, and your version
  and hosting (Docker, Railway or Render). Leave out real keys, tokens, addresses and site data.
- **Features:** open an issue or discussion first, so we can agree on the approach before you
  write code. InstaticKit is a control plane, not a host: each site must keep running on its own
  if InstaticKit is down, and the host agent's command set stays closed. Changes that weaken
  either are unlikely to be accepted.
- **Security problems:** don't open an issue; see [SECURITY.md](SECURITY.md).

## Set up

You need Bun 1.3+ and Docker.

```sh
bun install
bun run dev:db                      # Postgres on 127.0.0.1:54329 (dev and test databases)
cp .env.example apps/api/.env.local # set INSTATICKIT_MASTER_KEY: openssl rand -base64 32
bun run dev:api                     # API on :8080
bun run dev:worker                  # operations worker
bun run dev:web                     # dashboard on http://localhost:5173
```

The published Instatic image is amd64-only. On Apple Silicon, everything except running real
Instatic sites works locally; the end-to-end Docker suites run in CI on amd64.

## Checks

Run these before opening a pull request. CI runs them too, along with the real-Instatic and
self-host install suites.

```sh
bun run check       # typecheck, tests (needs dev:db), build, and the agent against your Docker
```

Or one at a time: `bun run typecheck`, `bun run test`, `bun run build`, `bun run test:docker`.

Integration tests reset their database's schema and refuse to run against a database whose
name doesn't end in `_test`. How the test suites fit together, and how to write a test:
[docs/testing.md](docs/testing.md).

## The product name

The name people see lives in `brand.json`. Write it as is in UI text and docs. To rename the
product, run `bun scripts/rename-product.ts "New Name"` on a clean working tree, then the checks.

## Pull requests

- Keep each one to a single change, and include tests for behaviour you add or fix.
- Changing the database schema: edit `packages/db/src/schema.ts`, then generate a migration with
  `bun run db:generate --name <what-changed>`. Never edit a migration that has been released.
  See [docs/database.md](docs/database.md).
- Provider changes (Railway, Render) need a fake in `packages/providers/test` that the tests use.
  Say in the pull request whether you also tried it against the real provider. A new provider:
  [docs/adding-a-provider.md](docs/adding-a-provider.md).
- User-facing text is short, plain and specific: say what happened and what to do next.
- Architecture and the reasons behind it: [ARCHITECTURE.md](ARCHITECTURE.md) and
  [docs/adr](docs/adr). The HTTP API: [docs/api.md](docs/api.md).
- What happens to your pull request after you open it: [MAINTAINING.md](MAINTAINING.md).

By contributing, you agree that your contributions are licensed under the
[Apache License 2.0](LICENSE).
