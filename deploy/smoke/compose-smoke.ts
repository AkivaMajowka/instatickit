/**
 * Installs InstaticKit exactly as docs/self-hosting.md describes, then checks it
 * works: the stack comes up, InstaticKit answers through the edge proxy, setup
 * completes, the agent connects this server by itself, and (on amd64) a
 * real Instatic site is created, gated, claimed and opened.
 *
 *   bun deploy/smoke/compose-smoke.ts
 *
 * Environment:
 *   COMPOSE                 compose command (default "docker compose")
 *   SMOKE_SITE              "0" to skip creating a real site (needed on arm64)
 *   SMOKE_INSTATIC_VERSION  release to deploy (default 0.0.21)
 *   SMOKE_KEEP              "1" to leave the stack running afterwards
 */
import { KIT_HOST, agentStarted, createOpenSite, expect, prepareStack, setUpWithHost, sh, step, tearDown, waitFor } from "./lib";

const withSite = process.env.SMOKE_SITE !== "0";
const version = process.env.SMOKE_INSTATIC_VERSION ?? "0.0.21";

const stack = await prepareStack();
const { edge, operation } = stack;
const dc = stack.composeWith("deploy/docker-compose.yml");
let failed = false;

try {
  step("Build and start the stack");
  await dc("up", "-d", "--build", "--wait");
  await agentStarted();

  step("InstaticKit answers through the edge proxy, before any agent is enrolled");
  await waitFor("InstaticKit through the proxy", async () => (await edge(KIT_HOST, "/healthz")).status === 200, 60_000);
  expect((await edge(KIT_HOST, "/")).status === 200, "dashboard served");

  step("First-run setup through the proxy; this server's agent connects by itself");
  const { hostId } = await setUpWithHost(stack, dc, "auto");
  const localSecret = (await sh(["docker", "exec", "instatickit-agent", "cat", "/var/lib/instatickit-local/secret"])).stdout.trim();
  expect(localSecret.length === 64, "the agent wrote its local secret");

  step("Run a host check through the agent");
  const check = (await edge(KIT_HOST, `/api/v1/hosts/${hostId}/test`, { method: "POST", json: { instaticVersion: version } })).json();
  const checked = await operation(check.operationId, 180_000);
  expect(checked.status === "succeeded", `host check ${checked.status}`);
  const preflight = (await edge(KIT_HOST, "/api/v1/hosts")).json().items[0].lastPreflight;
  console.log(`  host can run Instatic ${version}: ${preflight.ok}`);

  if (withSite) {
    step(`Create a real Instatic ${version} site, gated until claimed, then open it`);
    expect(preflight.ok, "the host passes preflight (amd64 required)");
    await createOpenSite(stack, hostId, version);
  }

  step("No secrets in container logs");
  const logs = (await dc("logs", "app", "worker", "agent")).stdout;
  expect(!logs.includes(stack.masterKey), "master key not logged");
  expect(!logs.includes(localSecret), "local secret not logged");

  console.log("\n✓ Self-host install works");
} catch (error) {
  failed = true;
  console.error(`\n✗ ${error instanceof Error ? error.message : String(error)}`);
  console.error((await dc("logs", "--tail", "60").catch(() => ({ stdout: "" }))).stdout);
  console.error((await sh(["docker", "logs", "--tail", "40", "instatickit-edge"], { allowFail: true })).stderr);
} finally {
  if (process.env.SMOKE_KEEP !== "1") await tearDown(dc);
}
process.exit(failed ? 1 : 0);
