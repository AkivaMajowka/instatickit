# Testing

InstaticKit manages other people's servers and hosting accounts, so most of its tests run the
real code paths end to end and fake only what sits outside the repository: Docker, Railway's and
Render's APIs, DNS. Every test uses [Bun's test runner](https://bun.sh/docs/cli/test)
(`bun:test`).

## Running them

```sh
bun run dev:db       # Postgres on 127.0.0.1:54329, for the dev and test databases
bun run typecheck
bun run test         # unit and integration tests, against instatickit_test (.env.test)
bun run test:docker  # the agent against a real Docker Engine (TEST_DOCKER_SOCKET)
```

Run one file or one test with `bun test --env-file=.env.test apps/api/test/members.test.ts -t
"invitations"`.

The integration tests reset their database's schema. The harness refuses any database whose
name doesn't end in `_test`, so a wrong `TEST_DATABASE_URL` can't wipe real data.

## The suites

| Suite | Where | What it covers | Runs |
|---|---|---|---|
| Unit | `packages/*/test` | Pure logic: deployment profiles, the agent protocol's signing, secret encryption and redaction, the operations engine, provider clients against their fakes. | `bun run test` |
| API integration | `apps/api/test/*.test.ts` | The real API on a real Postgres, through HTTP requests: sign-in, roles, members, servers, migrations, schema rules, export and import. | `bun run test` |
| End to end, faked edges | `apps/api/test/*.e2e.test.ts` | API, worker and agent in one process (`system()`), with Docker, Railway or Render faked: site lifecycles, backups, domains, drift, failures and retries. | `bun run test` |
| Agent | `apps/agent/test` | The agent's commands against `FakeDocker` (`lifecycle.test.ts`), and against a real Docker Engine (`*.integration.test.ts`). | `bun run test`, `bun run test:docker` |
| Worker | `apps/worker/test` | The worker loop: sharing the queue between workers, leases, graceful shutdown. | `bun run test` |
| Real Instatic | `apps/api/test/real-instatic*.e2e.test.ts` | The real Instatic image on real Docker: sites created and set up, SQLite and Postgres, backups and restore, domains, a killed agent. amd64 only, several minutes. | `E2E_REAL_INSTATIC=1 TEST_DOCKER_SOCKET=/var/run/docker.sock bun test --env-file=.env.test --timeout 1500000 apps/api/test/real-instatic` |
| Live providers | `apps/api/test/*.live.e2e.test.ts` | Real Railway and Render accounts. **Creates billed resources** and deletes them at the end. | `RAILWAY_LIVE_TOKEN_FILE=…` or `RENDER_LIVE_KEY_FILE=…`, by hand only |
| Install smoke tests | `deploy/smoke` | A real install on a clean machine: Docker Compose as documented, `install.sh`, and an upgrade from the previous release, each ending with a real site. | CI only (they need root and a disposable machine) |

Tests that need something unusual (a Docker socket, a token file) skip themselves with
`describe.skipIf` when it's missing, so `bun run test` always works on a laptop.

## CI

Pull requests that change code run five jobs (`.github/workflows/ci.yml`):

1. **Typecheck, test, build**: everything `bun run test` runs, the agent against the runner's
   Docker, and the dashboard build.
2. **Real Instatic lifecycle (amd64)**: the real-Instatic suite.
3. **Install script (amd64)**: `shellcheck`, then `install.sh` as a new user would run it, twice.
4. **Self-host install (amd64)**: Docker Compose as in the self-hosting guide.
5. **Upgrade from the previous release (amd64)**: a real install of the last release with a
   site, upgraded to the pull request's code.

**Secret scan** (gitleaks over the full history) runs for every change, in its own workflow.
**Install from a release** is started by hand after a release: the README's install command on a
fresh machine without Docker, with the published images (see [releasing.md](releasing.md)).
Changes to docs and the website skip the five jobs. A merge to `main` doesn't run them again; a
weekly run, and **Run workflow** in Actions, cover `main` itself.

`bun run check` runs the first job locally: typecheck, tests, build, and the agent against your
Docker. The amd64 jobs need an amd64 machine with Docker, so they run in CI.

Live provider tests never run in CI: they cost money and need the maintainer's accounts. Say in
the pull request whether you ran one.

## Writing a test

**Pick the lowest level that shows the behaviour.** A rule in a deployment profile is a unit
test; a permission is an API integration test; anything that crosses the worker or the agent is
an end-to-end test with `system()`.

**API integration tests** use the harness in `apps/api/test/harness.ts`:

```ts
import { beforeAll, beforeEach, expect, test } from "bun:test";
import { OWNER, makeApp, resetSchema, truncateAll } from "./harness";

beforeAll(resetSchema);   // migrate an empty test database once per file
beforeEach(truncateAll);  // every test starts from no data

test("a viewer can't rename the workspace", async () => {
  const { client } = makeApp();
  const owner = client();
  await owner.post("/api/v1/setup", OWNER);
  // …seed a viewer with seedMember(), sign in as them, and expect a 403
});
```

`makeApp()` builds the real app with a test master key and returns `client()`, a browser stand-in
that keeps its session cookie and sends the right `Origin`. It also records every response
(`exchanges`) and log line (`logs`), so a test can check that a secret never reaches either.
`seedMember`, `seedWorkspace`, `seedProject` and `seedInstance` insert rows directly when going
through the API would only add noise.

**End-to-end tests** use `apps/api/test/system.ts`:

```ts
import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { resetSchema, truncateAll } from "./harness";
import { createSite, project, stopSystems, system } from "./system";

beforeAll(resetSchema);
beforeEach(truncateAll);
afterEach(stopSystems);

test("a new site waits for its owner's setup", async () => {
  const ctx = await system();                 // API, worker and an enrolled agent on FakeDocker
  const site = await createSite(ctx, "Alpha"); // POST /projects, then wait for the operation
  expect(site.operation.status).toBe("succeeded");
  const { instance } = await project(ctx.owner, site.project.id);
  expect(instance).toMatchObject({ status: "awaiting_setup", hostname: "alpha.sites.test" });
});
```

`system()` takes a `FakeDocker` to start from or to inspect afterwards, agent options, and a DNS
map for custom domains. `ctx.stopAgent()` and `ctx.startAgent()` simulate a server dropping off.
`settle(owner, operationId)` waits for any operation to finish.

**Fakes must be faithful.** `FakeDocker` (`apps/agent/test/fake-docker.ts`), `fake-railway.ts` and
`fake-render.ts` (`packages/providers/test`) behave like the real thing where it matters: unknown
IDs fail, names are unique, state persists between calls, and failures can be injected. When a
real system surprises us, the fake learns it first, then the fix.

**Test what can go wrong.** For anything that changes a server or an account, add a test where it
fails halfway and is retried, and check that nothing is created twice and nothing is lost. See
`failure-modes.e2e.test.ts`.

**Never put real values in tests**: no real tokens, hosts, addresses or emails. Use
`example.com`, `203.0.113.0/24` and made-up keys; the secret scan will flag anything that looks
real.

The dashboard has no automated UI tests yet; check UI changes by hand and describe what you
checked in the pull request. UI smoke tests are on the [roadmap](../ROADMAP.md).
