/**
 * Upgrades an install from an earlier version to this checkout, as docs/self-hosting.md
 * describes, with a real site on it. The earlier version is built from its own git checkout,
 * installed and given a site; then this checkout's stack replaces it on the same volumes.
 * Checks: migrations apply, sessions, the host's agent identity and the site's key survive,
 * the site keeps serving, and the new worker can still operate the site.
 *
 *   UPGRADE_FROM=v0.1.0 bun deploy/smoke/upgrade-smoke.ts
 *
 * Environment:
 *   UPGRADE_FROM            git ref to upgrade from (required; the CI job passes the previous release)
 *   COMPOSE, SMOKE_SITE, SMOKE_INSTATIC_VERSION, SMOKE_KEEP  as in compose-smoke.ts
 */
import { join } from "node:path";
import { KIT_HOST, agentStarted, createOpenSite, expect, prepareStack, setUpWithHost, sh, step, tearDown, waitFor } from "./lib";

const from = process.env.UPGRADE_FROM;
if (!from) throw new Error("Set UPGRADE_FROM to the git ref to upgrade from, for example v0.1.0");
const withSite = process.env.SMOKE_SITE !== "0";
const version = process.env.SMOKE_INSTATIC_VERSION ?? "0.0.21";

const stack = await prepareStack();
const { edge, operation } = stack;
const oldTree = join(stack.work, "previous");
await sh(["git", "worktree", "add", "--detach", oldTree, from]);
const before = stack.composeWith(join(oldTree, "deploy/docker-compose.yml"));
const after = stack.composeWith("deploy/docker-compose.yml");
const sqlWith = (dc: typeof after) => async (query: string) => (await dc("exec", "-T", "postgres", "psql", "-U", "instatickit", "-d", "instatickit", "-tAc", query)).stdout.trim();
const currentVersion = ((await Bun.file("package.json").json()) as { version: string }).version;
let failed = false;

try {
  step(`Install the earlier version (${from})`);
  await before("up", "-d", "--build", "--wait");
  await agentStarted();
  await waitFor("InstaticKit through the proxy", async () => (await edge(KIT_HOST, "/healthz")).status === 200, 60_000);
  // The previous release predates automatic connection: enroll with a token.
  const { hostId } = await setUpWithHost(stack, before, "token");
  const site = withSite ? await createOpenSite(stack, hostId, version) : null;

  const sql = sqlWith(before);
  const migrationsBefore = Number(await sql("select count(*) from drizzle.__drizzle_migrations"));
  const keyBefore = site ? await sql(`select fingerprint from instance_secrets where instance_id = '${site.instanceId}'`) : "";
  const agentKeyBefore = await sql(`select agent_key_fingerprint from hosts where id = '${hostId}'`);
  console.log(`  ${migrationsBefore} migrations applied`);

  step("Upgrade to this checkout on the same volumes");
  let siteDown = 0;
  let upgraded = false;
  const watching = site
    ? (async () => {
        // The site must keep serving while InstaticKit is replaced (it never depends on it).
        while (!upgraded) {
          if ((await edge(site.site, "/health")).status !== 200) siteDown++;
          await Bun.sleep(1000);
        }
      })()
    : Promise.resolve();
  await after("up", "-d", "--build", "--wait");
  await agentStarted();
  upgraded = true;
  await watching;
  await waitFor("InstaticKit through the proxy", async () => (await edge(KIT_HOST, "/healthz")).status === 200, 60_000);

  step("Data, sessions and identities survived");
  const sqlNow = sqlWith(after);
  const migrationsAfter = Number(await sqlNow("select count(*) from drizzle.__drizzle_migrations"));
  const migrationFiles = (await Array.fromAsync(new Bun.Glob("packages/db/migrations/*.sql").scan())).length;
  console.log(`  ${migrationsAfter} migrations applied (${migrationsAfter - migrationsBefore} by the upgrade)`);
  expect(migrationsAfter === migrationFiles, `all ${migrationFiles} migrations applied`);
  expect((await edge(KIT_HOST, "/api/v1/me")).status === 200, "the session from before the upgrade still works");
  const about = (await edge(KIT_HOST, "/api/v1/about")).json();
  expect(about.version === currentVersion, `reports version ${currentVersion} (got ${about.version})`);
  expect((await sqlNow(`select agent_key_fingerprint from hosts where id = '${hostId}'`)) === agentKeyBefore, "the agent kept its identity");
  await waitFor("the host to reconnect", async () => (await edge(KIT_HOST, "/api/v1/hosts")).json().items[0]?.connected === true, 90_000);

  if (site) {
    expect(siteDown === 0, `the site kept serving during the upgrade (${siteDown} failed checks)`);
    expect((await sqlNow(`select fingerprint from instance_secrets where instance_id = '${site.instanceId}'`)) === keyBefore, "the site's key is unchanged");

    step("The upgraded worker and agent still operate the site");
    const restart = (await edge(KIT_HOST, `/api/v1/instances/${site.instanceId}/restart`, { method: "POST", json: {} })).json();
    const restarted = await operation(restart.operationId, 300_000);
    expect(restarted.status === "succeeded", `restart ${restarted.status}`);
    await waitFor("the site after restart", async () => (await edge(site.site, "/health")).status === 200, 120_000);
  }

  console.log(`\n✓ Upgrade from ${from} works`);
} catch (error) {
  failed = true;
  console.error(`\n✗ ${error instanceof Error ? error.message : String(error)}`);
  console.error((await after("logs", "--tail", "60").catch(() => ({ stdout: "" }))).stdout);
} finally {
  if (process.env.SMOKE_KEEP !== "1") await tearDown(after);
  await sh(["git", "worktree", "remove", "--force", oldTree], { allowFail: true });
}
process.exit(failed ? 1 : 0);
