/**
 * Runs deploy/install.sh as a new user would, on a CI server: it must write the settings with
 * fresh secrets, start InstaticKit behind the edge proxy, and print a setup code that works.
 * Running it again must keep every secret and the data. High ports and Caddy's internal CA, as
 * in compose-smoke.ts.
 *
 *   sudo -E bun deploy/smoke/install-script-smoke.ts     (needs root, like the script)
 *
 * By default it builds from this checkout (--source). With SMOKE_RELEASE=X.Y.Z (or "latest") it
 * does what the README says instead: pipes the published script from INSTALL_SCRIPT_URL into
 * sh, which downloads that release to /opt/instatickit and runs the published images.
 *
 * SMOKE_KEEP=1 leaves the stack running afterwards.
 */
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { DEFAULT_INSTALL_DIR, INSTALL_SCRIPT_URL } from "../../packages/shared/src/install";
import { KIT_HOST, ORIGIN, PORTS, expect, sh, step, waitFor } from "./lib";

const release = process.env.SMOKE_RELEASE;
const checkout = resolve(import.meta.dir, "../..");
const dir = release ? DEFAULT_INSTALL_DIR : checkout;
const envFile = `${dir}/deploy/.env`;
const composeFiles = release
  ? ["-f", `${dir}/deploy/docker-compose.yml`, "-f", `${dir}/deploy/docker-compose.release.yml`]
  : ["-f", `${dir}/deploy/docker-compose.yml`];
const compose = ["docker", "compose", ...composeFiles, "--env-file", envFile];
const source = release ? (release === "latest" ? [] : ["--version", release]) : ["--source", checkout];

/** Runs the install script with these options: from the checkout, or piped from its URL. */
function install(args: string[], opts: { allowFail?: boolean } = {}) {
  if (!release) return sh(["sh", `${checkout}/deploy/install.sh`, ...args], opts);
  const quoted = args.map((arg) => `'${arg.replaceAll("'", `'\\''`)}'`).join(" ");
  return sh(["sh", "-c", `curl -fsSL ${INSTALL_SCRIPT_URL} | sh -s -- ${quoted}`], opts);
}

const options = [
  ...source,
  "--yes",
  "--domain", KIT_HOST,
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
  const args = ["curl", "-sk", "-o", "-", "-w", "\n%{http_code}", "--resolve", `${KIT_HOST}:${PORTS.https}:127.0.0.1`];
  if (init.cookie) args.push("-H", `cookie: ${init.cookie}`, "-D", "/dev/stderr");
  if (init.json !== undefined) args.push("-H", "content-type: application/json", "-H", `origin: ${ORIGIN}`, "--data", JSON.stringify(init.json));
  const { stdout, stderr } = await sh([...args, `${ORIGIN}${path}`], { allowFail: true });
  const status = Number(stdout.slice(stdout.lastIndexOf("\n") + 1));
  return { status, body: stdout.slice(0, stdout.lastIndexOf("\n")), headers: stderr };
}

let failed = false;
try {
  if (await stat(envFile).catch(() => null)) throw new Error(`${envFile} already exists; this test needs a server without an install.`);
  if (release) console.log(`Installing release ${release} with ${INSTALL_SCRIPT_URL}`);
  const hadDocker = (await sh(["sh", "-c", "command -v docker"], { allowFail: true })).code === 0;
  if (!hadDocker) console.log("Docker isn't installed: the script must install it.");

  step("Without --domain, on a server with no public address, the script asks for one and changes nothing");
  const refused = await install([...source, "--yes"], { allowFail: true });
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
  const first = await install(options);
  console.log(first.stdout.split("\n").map((line) => `  | ${line}`).join("\n"));
  const settings = await env();
  expect(settings.INSTATICKIT_HOSTNAME === KIT_HOST && settings.ACME_EMAIL === "ops@example.com", "the address and email are saved");
  expect(/^[0-9a-f]{64}$/.test(settings.POSTGRES_PASSWORD ?? ""), "a database password was generated");
  expect(Buffer.from(settings.INSTATICKIT_MASTER_KEY ?? "", "base64").length === 32, "a 32-byte master key was generated");
  expect(((await stat(envFile)).mode & 0o777) === 0o600, "deploy/.env is readable by root only");
  expect(first.stdout.includes(settings.INSTATICKIT_SETUP_TOKEN!), "the setup code is printed");
  expect(first.stdout.includes(`InstaticKit is running at https://${KIT_HOST}:${PORTS.https}`), "the address is printed");
  if (!hadDocker) expect((await sh(["docker", "info"], { allowFail: true })).code === 0, "the script installed Docker and it runs");
  if (release) {
    const images = (await sh([...compose, "ps", "--format", "{{.Image}}"])).stdout.split("\n").filter(Boolean);
    const published = (name: string) => images.some((image) => new RegExp(`^ghcr\\.io/[^/]+/${name}:`).test(image));
    expect(published("instatickit") && published("instatickit-agent"), `the published images run (${images.join(", ")})`);
    expect(settings.INSTATICKIT_VERSION !== undefined && (release === "latest" || settings.INSTATICKIT_VERSION === release), `the release version is saved (${settings.INSTATICKIT_VERSION})`);
  }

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
  const again = await install(options);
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
