/**
 * Shared by the install and upgrade smoke tests: a throwaway env file, shell and Compose
 * helpers, and HTTPS through the edge proxy with the test hostnames resolved locally.
 * High ports and Caddy's internal CA, so the stack can run beside other services.
 */
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

export const PORTS = { http: 18080, https: 18443, probe: 18099, app: 18090 };
export const KIT_HOST = "instatickit.test";
export const ORIGIN = `https://${KIT_HOST}:${PORTS.https}`;
export const SITE_BASE = "sites.test";
export const compose = (process.env.COMPOSE ?? "docker compose").split(" ");

export type Stack = Awaited<ReturnType<typeof prepareStack>>;

/** A temporary directory with the env file, cookie jar and generated secrets. */
export async function prepareStack() {
  const work = await mkdtemp(join(tmpdir(), "instatickit-smoke-"));
  const envFile = join(work, "smoke.env");
  const jar = join(work, "cookies.txt");
  const setupToken = `smoke-${randomBytes(12).toString("hex")}`;
  const masterKey = randomBytes(32).toString("base64");
  await writeFile(
    envFile,
    [
      `INSTATICKIT_HOSTNAME=${KIT_HOST}`,
      `INSTATICKIT_PUBLIC_ORIGIN=${ORIGIN}`,
      `POSTGRES_PASSWORD=${randomBytes(24).toString("hex")}`,
      `INSTATICKIT_MASTER_KEY=${masterKey}`,
      `INSTATICKIT_SETUP_TOKEN=${setupToken}`,
      "EDGE_TLS=internal",
      `EDGE_HTTP_PORT=${PORTS.http}`,
      `EDGE_HTTPS_PORT=${PORTS.https}`,
      `EDGE_PROBE_PORT=${PORTS.probe}`,
      `INSTATICKIT_PORT=${PORTS.app}`,
    ].join("\n"),
    { mode: 0o600 },
  );

  /** Compose against a given compose file (an older checkout's, for the upgrade test). */
  const composeWith = (file: string) => (...args: string[]) => sh([...compose, "-f", file, "--env-file", envFile, ...args]);

  /** HTTPS through the edge proxy, with the hostname resolved to this machine. */
  async function edge(hostname: string, path: string, options: { method?: string; json?: unknown; cookie?: string } = {}) {
    const args = ["curl", "-sk", "-D", "-", "-b", jar, "-c", jar, "--resolve", `${hostname}:${PORTS.https}:127.0.0.1`, "-X", options.method ?? "GET"];
    if (options.cookie) args.push("-H", `Cookie: ${options.cookie}`);
    if (options.json !== undefined) {
      args.push("-H", "content-type: application/json", "-H", `origin: ${ORIGIN}`, "--data", JSON.stringify(options.json));
    }
    args.push(`https://${hostname}:${PORTS.https}${path}`);
    const { stdout } = await sh(args, { allowFail: true });
    const [head = "", ...rest] = stdout.split("\r\n\r\n");
    const body = rest.join("\r\n\r\n");
    return { status: Number(head.split(" ")[1]), headers: head, body, json: () => JSON.parse(body) };
  }

  /** Waits for an operation to finish and returns it. */
  async function operation(id: string, timeoutMs: number) {
    return waitFor(
      `operation ${id}`,
      async () => {
        const op = (await edge(KIT_HOST, `/api/v1/operations/${id}`)).json();
        return ["succeeded", "failed", "needs_attention", "cancelled"].includes(op.status) ? op : undefined;
      },
      timeoutMs,
    );
  }

  return { work, envFile, jar, setupToken, masterKey, composeWith, edge, operation };
}

export async function sh(cmd: string[], options: { allowFail?: boolean } = {}) {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0 && !options.allowFail) throw new Error(`${cmd.join(" ")} exited ${code}\n${stderr || stdout}`);
  return { code, stdout, stderr };
}

export async function waitFor<T>(label: string, read: () => Promise<T | undefined | false>, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read().catch(() => undefined);
    if (value) return value;
    await Bun.sleep(2000);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

export function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Check failed: ${message}`);
}

export const step = (message: string) => console.log(`\n▶ ${message}`);

/** Until the agent has brought up the edge proxy and waits to be enrolled (or reconnected). */
export async function agentStarted(timeoutMs = 120_000) {
  await waitFor(
    "the agent to start the edge proxy",
    async () => {
      const { stdout, stderr } = await sh(["docker", "logs", "instatickit-agent"]);
      return /waiting for enrollment|agent started/.test(stdout + stderr);
    },
    timeoutMs,
  );
}

/** Removes the stack, and every site resource the agent created. */
export async function tearDown(dc: (...args: string[]) => Promise<unknown>) {
  await dc("down", "-v").catch(() => {});
  for (const kind of ["container", "network", "volume"] as const) {
    const ids = (await sh(["docker", kind, "ls", "-q", ...(kind === "container" ? ["-a"] : []), "--filter", "label=instatickit.managed=true"], { allowFail: true })).stdout
      .split("\n")
      .filter(Boolean);
    if (ids.length) await sh(["docker", kind, "rm", ...(kind === "container" ? ["-f"] : []), ...ids], { allowFail: true });
  }
  await sh(["docker", "network", "rm", "instatickit"], { allowFail: true });
}

/**
 * First-run setup, the sites' base domain, and this server connected as a host. `auto`: the
 * agent connects by itself after setup (no command). `token`: added in Hosting and enrolled
 * with `docker compose exec`, as releases before automatic connection need.
 */
export async function setUpWithHost(stack: Stack, dc: (...args: string[]) => Promise<unknown>, connect: "auto" | "token" = "auto") {
  const { edge } = stack;
  const setup = await edge(KIT_HOST, "/api/v1/setup", {
    method: "POST",
    json: { setupToken: stack.setupToken, name: "Smoke", email: "smoke@example.com", password: "a-long-smoke-password", workspaceName: "Smoke" },
  });
  expect(setup.status === 201, `setup returned ${setup.status}`);
  expect(/set-cookie:.*Secure/i.test(setup.headers), "session cookie is Secure");
  expect((await edge(KIT_HOST, "/api/v1/workspace", { method: "PATCH", json: { baseDomain: SITE_BASE } })).status === 200, "base domain saved");

  if (connect === "token") {
    const host = (await edge(KIT_HOST, "/api/v1/hosts", { method: "POST", json: { name: "this server" } })).json();
    await dc("exec", "-T", "agent", "instatickit-agent", "enroll", "--token", host.enrollment.token);
  }
  await waitFor("the host to connect", async () => (await edge(KIT_HOST, "/api/v1/hosts")).json().items[0]?.connected === true, 60_000);
  const hosts = (await edge(KIT_HOST, "/api/v1/hosts")).json().items as { id: string }[];
  expect(hosts.length === 1, `exactly one host, got ${hosts.length}`);
  return { hostId: hosts[0]!.id };
}

/** Creates a Docker site, claims it and opens it to visitors. Needs amd64. */
export async function createOpenSite(stack: Stack, hostId: string, version: string, name = "Alpha") {
  const { edge, operation } = stack;
  const created = (await edge(KIT_HOST, "/api/v1/projects", { method: "POST", json: { name, hostId, instaticVersion: version } })).json();
  const provisioned = await operation(created.operationId, 900_000);
  if (provisioned.status !== "succeeded") console.log(JSON.stringify(provisioned, null, 2));
  expect(provisioned.status === "succeeded", `provisioning ${provisioned.status}`);

  const site = `${name.toLowerCase()}.${SITE_BASE}`;
  const instanceId = created.project.instance.id as string;
  const probe = await fetch(`http://127.0.0.1:${PORTS.probe}/health`, { headers: { Host: site } });
  expect(probe.status === 200, `probe listener returned ${probe.status}`);
  expect((await edge(site, "/")).status === 403, "unclaimed site is gated");

  const { url } = (await edge(KIT_HOST, `/api/v1/instances/${instanceId}/claim-link`)).json();
  const claim = await edge(site, new URL(url).pathname + new URL(url).search);
  expect(claim.status === 302, "claim link redirects");
  const cookie = /set-cookie: (__instatickit_claim=[^;]+)/i.exec(claim.headers)?.[1];
  expect(cookie, "claim cookie set");
  const status = await edge(site, "/admin/api/cms/setup/status", { cookie });
  expect(status.status === 200 && status.json().needsSetup === true, "Instatic's setup is reachable for the owner");

  const release = (await edge(KIT_HOST, `/api/v1/instances/${instanceId}/setup-complete`, { method: "POST", json: {} })).json();
  expect((await operation(release.operationId, 120_000)).status === "succeeded", "gate released");
  expect((await edge(site, "/health")).status === 200, "site open to visitors");
  return { site, instanceId, projectId: created.project.id as string };
}
