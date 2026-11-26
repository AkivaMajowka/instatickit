/**
 * Runs deploy/install.sh as a new user would, on a CI server, from this checkout (--source):
 * it must write the settings with fresh secrets, start InstaticKit behind the edge proxy,
 * and print a setup code that works. Running it again must keep every secret and the data.
 * High ports and Caddy's internal CA, as in compose-smoke.ts.
 *
 *   sudo -E bun deploy/smoke/install-script-smoke.ts     (needs root, like the script)
 *
 * SMOKE_KEEP=1 leaves the stack running afterwards.
 */
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { HQ, ORIGIN, PORTS, expect, sh, step, waitFor } from "./lib";

const checkout = resolve(import.meta.dir, "../..");
const envFile = `${checkout}/deploy/.env`;
const script = `${checkout}/deploy/install.sh`;
const compose = ["docker", "compose", "-f", `${checkout}/deploy/docker-compose.yml`, "--env-file", envFile];
const options = [
  "--source", checkout,
  "--yes",
  "--domain", HQ,
  "--email", "ops@example.com",
  "--set", "EDGE_TLS=internal",
  "--set", `EDGE_HTTP_PORT=${PORTS.http}`,
  "--set", `EDGE_HTTPS_PORT=${PORTS.https}`,
  "--set", `EDGE_PROBE_PORT=${PORTS.probe}`,
  "--set", `INSTATICKIT_PORT=${PORTS.app}`,
  "--set", `INSTATICKIT_PUBLIC_ORIGIN=${ORIGIN}`,
];

async function env() {
  const lines = (await readFile(envFile, "utf8")).split("\n");
  return Object.fromEntries(lines.filter((line) => /^[A-Z_]+=/.test(line)).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
}

async function https(path: string, init: { json?: unknown; cookie?: string } = {}) {
  const args = ["curl", "-sk", "-o", "-", "-w", "\n%{http_code}", "--resolve", `${HQ}:${PORTS.https}:127.0.0.1`];
  if (init.cookie) args.push("-H", `cookie: ${init.cookie}`, "-D", "/dev/stderr");
  if (init.json !== undefined) args.push("-H", "content-type: application/json", "-H", `origin: ${ORIGIN}`, "--data", JSON.stringify(init.json));
  const { stdout, stderr } = await sh([...args, `${ORIGIN}${path}`], { allowFail: true });
  const status = Number(stdout.slice(stdout.lastIndexOf("\n") + 1));
  return { status, body: stdout.slice(0, stdout.lastIndexOf("\n")), headers: stderr };
}

let failed = false;
try {
  if (await stat(envFile).catch(() => null)) throw new Error("deploy/.env already exists; this test needs a checkout without one.");

  step("Without --domain, on a server with no public address, the script asks for one and changes nothing");
  const refused = await sh(["sh", script, "--source", checkout, "--yes"], { allowFail: true });
  // GitHub's runners have a public address only behind NAT; elsewhere an sslip.io address is offered.
  if (refused.code !== 0) {
    expect(`${refused.stdout}${refused.stderr}`.includes("--domain"), "the refusal says to pass --domain");
    expect(!(await stat(envFile).catch(() => null)), "no settings were written");
  } else {
    console.log("  (this server has a public address; an sslip.io address was used)");
    await sh([...compose, "down", "-v"], { allowFail: true });
    await sh(["rm", "-f", envFile]);
  }

  step("Install");
  const first = await sh(["sh", script, ...options]);
  console.log(first.stdout.split("\n").map((line) => `  | ${line}`).join("\n"));
  const settings = await env();
  expect(settings.INSTATICKIT_HOSTNAME === HQ && settings.ACME_EMAIL === "ops@example.com", "the address and email are saved");
  expect(/^[0-9a-f]{64}$/.test(settings.POSTGRES_PASSWORD ?? ""), "a database password was generated");
  expect(Buffer.from(settings.INSTATICKIT_MASTER_KEY ?? "", "base64").length === 32, "a 32-byte master key was generated");
  expect(((await stat(envFile)).mode & 0o777) === 0o600, "deploy/.env is readable by root only");
  expect(first.stdout.includes(settings.INSTATICKIT_SETUP_TOKEN!), "the setup code is printed");
  expect(first.stdout.includes(`InstaticKit is running at https://${HQ}:${PORTS.https}`), "the address is printed");

  await waitFor("InstaticKit through the edge proxy", async () => (await https("/healthz")).status === 200, 120_000);
  const setup = await https("/api/v1/setup", {
    json: { setupToken: settings.INSTATICKIT_SETUP_TOKEN, workspaceName: "Smoke", name: "Owner", email: "owner@example.com", password: "a-long-owner-password" },
  });
  expect(setup.status === 201, `setup with the printed code works (got ${setup.status}: ${setup.body})`);
  // No command to run: the agent on InstaticKit's own server connects by itself once set up.
  await waitFor(
    "this server to connect by itself",
    async () => /connected by itself/.test(Object.values(await sh(["docker", "logs", "instatickit-agent"], { allowFail: true })).join("")),
    60_000,
  );

  step("Run it again: the secrets and the data stay");
  const again = await sh(["sh", script, ...options]);
  expect(again.stdout.includes("Keeping the settings"), "the existing settings are kept");
  expect(!again.stdout.includes(settings.INSTATICKIT_SETUP_TOKEN!), "no setup code once set up");
  const after = await env();
  for (const key of ["POSTGRES_PASSWORD", "INSTATICKIT_MASTER_KEY", "INSTATICKIT_SETUP_TOKEN", "INSTATICKIT_HOSTNAME"]) expect(after[key] === settings[key], `${key} is unchanged`);
  await waitFor("InstaticKit after the re-run", async () => (await https("/healthz")).status === 200, 120_000);
  const login = await https("/api/v1/auth/login", { json: { email: "owner@example.com", password: "a-long-owner-password" } });
  expect(login.status === 204, `the owner still signs in (got ${login.status})`);
  console.log("\nInstall script smoke test passed.");
} catch (error) {
  failed = true;
  console.error(`\nInstall script smoke test failed: ${error instanceof Error ? error.message : error}`);
  await sh([...compose, "logs", "--tail", "80"], { allowFail: true }).then(({ stdout }) => console.error(stdout));
} finally {
  if (process.env.SMOKE_KEEP !== "1") {
    await sh([...compose, "down", "-v"], { allowFail: true });
    await sh(["rm", "-f", envFile], { allowFail: true });
  }
}
process.exit(failed ? 1 : 0);
