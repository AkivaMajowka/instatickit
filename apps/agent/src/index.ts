#!/usr/bin/env bun
import { generateAgentKeyPair, hostnameSchema } from "@instatickit/agent-protocol";
import { createLogger, redact } from "@instatickit/security";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { runAgentLoop } from "./agent";
import { createDockerClient } from "./docker";
import { DEFAULT_EDGE_SETTINGS, EdgeController, EdgeStateStore, type EdgeSettings, type TlsSettings } from "./edge";
import { hostPlatform } from "./instance";
import { InstaticKitClient, InstaticKitError, enrollAgent, localEnrollAgent } from "./instatickit-client";
import { normalizeInstaticKitUrl } from "./instatickit-url";
import { collectFacts } from "./inspect";
import { CommandJournal } from "./journal";
import { loadState, saveState } from "./state";

const USAGE = `instatickit-agent: connects this Docker host to InstaticKit

Usage:
  instatickit-agent enroll --url <instatickit-url> --token <enrollment-token> [--replace]
                    --replace: reconnect with a new identity (a token from Reconnect in Hosting);
                    restart the agent afterwards
  instatickit-agent run
  instatickit-agent set-url --url <instatickit-url>   after InstaticKit moved to a new address; restart the agent afterwards

Environment:
  AGENT_STATE_DIR   where the agent keeps its key and journal (default /var/lib/instatickit-agent)
  DOCKER_SOCKET     Docker Engine socket (default /var/run/docker.sock)
  AGENT_DISK_PATH   path on the filesystem holding Docker's data, for free-space checks
  ALLOW_DATA_DELETION  "true" to let InstaticKit destroy site volumes (default: volumes are always kept)
  EDGE_HTTP_PORT / EDGE_HTTPS_PORT  host ports for the edge proxy (default 80 / 443)
  EDGE_PROBE_PORT   loopback port for the edge proxy's health-probe listener (default 8099)
  EDGE_PROBE_ADDR   where the agent reaches that listener (default 127.0.0.1:<EDGE_PROBE_PORT>)
  EDGE_TLS_ADDR     where the agent reaches the HTTPS listener to check certificates
                    (default: 127.0.0.1:<EDGE_HTTPS_PORT>, or <probe host>:443 across the edge network)
  INSTATICKIT_URL      default InstaticKit URL for "enroll"
  AGENT_CONTAINER_NAME  this agent's container name, when it runs in Docker
  AGENT_LOCAL_SECRET_DIR  on InstaticKit's own server: a volume shared with the app, so the
                    agent connects by itself once InstaticKit is set up (no token needed)

On the server that runs InstaticKit itself:
  INSTATICKIT_HOSTNAME       InstaticKit's public hostname, routed through the edge proxy (reserved: no site can use it)
  INSTATICKIT_UPSTREAM       where the proxy reaches InstaticKit (default app:8080)
  INSTATICKIT_NETWORK        the Docker network InstaticKit is on (default instatickit)
  EDGE_TLS          "acme" (Let's Encrypt, default) or "internal" (Caddy's own CA, for testing)
  ACME_EMAIL        contact address for Let's Encrypt
`;

const log = createLogger();
const stateDir = process.env.AGENT_STATE_DIR ?? "/var/lib/instatickit-agent";
const docker = createDockerClient(process.env.DOCKER_SOCKET ?? "/var/run/docker.sock");
const inspect = { diskPath: process.env.AGENT_DISK_PATH };
const allowDataDeletion = process.env.ALLOW_DATA_DELETION === "true";

function port(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`${name} must be a port number`);
  return value;
}

function edgeSettings(): EdgeSettings {
  const probeHostPort = port("EDGE_PROBE_PORT", DEFAULT_EDGE_SETTINGS.probeHostPort);
  const hostname = process.env.INSTATICKIT_HOSTNAME?.trim().toLowerCase();
  if (hostname && !hostnameSchema.safeParse(hostname).success) throw new Error("INSTATICKIT_HOSTNAME must be a hostname such as instatickit.example.com");
  return {
    httpPort: port("EDGE_HTTP_PORT", DEFAULT_EDGE_SETTINGS.httpPort),
    httpsPort: port("EDGE_HTTPS_PORT", DEFAULT_EDGE_SETTINGS.httpsPort),
    probeHostPort,
    probeAddress: process.env.EDGE_PROBE_ADDR ?? `127.0.0.1:${probeHostPort}`,
    ...(process.env.EDGE_TLS_ADDR ? { tlsAddress: process.env.EDGE_TLS_ADDR } : {}),
    ...(hostname
      ? {
          staticRoute: {
            hostname,
            upstream: process.env.INSTATICKIT_UPSTREAM ?? "app:8080",
            network: process.env.INSTATICKIT_NETWORK ?? "instatickit",
          },
        }
      : {}),
    ...(process.env.AGENT_CONTAINER_NAME ? { selfContainer: process.env.AGENT_CONTAINER_NAME } : {}),
  };
}

function edgeTls(): TlsSettings {
  if (process.env.EDGE_TLS === "internal") return { mode: "internal" };
  return { mode: "acme", ...(process.env.ACME_EMAIL ? { email: process.env.ACME_EMAIL } : {}) };
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });

/**
 * On InstaticKit's own server, the edge proxy carries InstaticKit's route, so it
 * comes up on every start: before enrollment the dashboard must be reachable
 * to create the enrollment token, and a changed hostname should apply.
 */
async function ensureInstaticKitRoute(edge: EdgeController, signal: AbortSignal) {
  if (!edge.settings.staticRoute) return;
  for (let attempt = 1; !signal.aborted; attempt++) {
    try {
      await edge.ensure(edgeTls(), (await hostPlatform(docker, signal)).platform, signal);
      log.info("edge proxy ready", { hostname: edge.settings.staticRoute.hostname });
      return;
    } catch (error) {
      log.warn("could not start the edge proxy yet", { error, attempt });
      await sleep(Math.min(30_000, 2000 * attempt), signal);
    }
  }
}

/**
 * The secret this agent shares with the app on InstaticKit's own server: created once, in a
 * volume only the two of them mount (the app reads it, read-only).
 */
async function localSecret(): Promise<string | null> {
  const dir = process.env.AGENT_LOCAL_SECRET_DIR;
  if (!dir) return null;
  const file = join(dir, "secret");
  const existing = (await readFile(file, "utf8").catch(() => "")).trim();
  if (existing) return existing;
  await mkdir(dir, { recursive: true });
  const secret = randomBytes(32).toString("hex");
  await writeFile(file, `${secret}\n`, { mode: 0o644 });
  // Readable by the app's non-root user; the volume is mounted by nothing else.
  await chmod(file, 0o644);
  return secret;
}

/**
 * Waits to be enrolled. On InstaticKit's own server the agent connects by itself as soon as
 * InstaticKit is set up; elsewhere, `instatickit-agent enroll --token` (for example with
 * `docker compose exec`) does it.
 */
async function waitForEnrollment(signal: AbortSignal) {
  const instaticKitHostname = edgeSettings().staticRoute?.hostname;
  const instaticKitUrl = process.env.INSTATICKIT_URL;
  const secret = instaticKitHostname && instaticKitUrl ? await localSecret() : null;
  log.info("waiting for enrollment", {
    next: secret
      ? "This server connects by itself once InstaticKit is set up."
      : "Add this server under Hosting in InstaticKit, then run: instatickit-agent enroll --token <token>",
  });
  let keys = secret ? generateAgentKeyPair() : null;
  for (let attempt = 0; !signal.aborted; attempt++) {
    const state = await loadState(stateDir);
    if (state) return state;
    if (secret && keys && instaticKitUrl) {
      try {
        const baseUrl = normalizeInstaticKitUrl(instaticKitUrl);
        const facts = await collectFacts(docker, { ...inspect, allowDataDeletion, instaticKitHostname });
        const enrolled = await localEnrollAgent({ baseUrl, localSecret: secret, keys, facts });
        await saveState(stateDir, { version: 1, hostId: enrolled.hostId, instaticKitUrl: baseUrl, ...keys });
        log.info("connected by itself", { hostId: enrolled.hostId, hostName: enrolled.hostName });
        continue;
      } catch (error) {
        // Not set up yet is the normal wait; anything else is worth a line now and then.
        const settingUp = error instanceof InstaticKitError && error.status === 409 && /set up/.test(error.message);
        if (error instanceof InstaticKitError && error.code === "CONFLICT" && /key/.test(error.message)) keys = generateAgentKeyPair();
        if (!settingUp && attempt % 20 === 0) log.warn("could not connect by itself yet", { error });
      }
    }
    await sleep(secret ? 5000 : 3000, signal);
  }
  return null;
}

async function enroll(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: { url: { type: "string" }, token: { type: "string" }, replace: { type: "boolean" } } });
  const url = values.url ?? process.env.INSTATICKIT_URL;
  if (!url || !values.token) throw new Error(`Both --url (or INSTATICKIT_URL) and --token are required.\n\n${USAGE}`);
  if (!values.replace && (await loadState(stateDir))) {
    throw new Error(`This agent is already enrolled (state in ${stateDir}). To reconnect it, use a token from Reconnect in Hosting with --replace.`);
  }
  const baseUrl = normalizeInstaticKitUrl(url);
  const instaticKitHostname = edgeSettings().staticRoute?.hostname;
  const facts = await collectFacts(docker, { ...inspect, allowDataDeletion, ...(instaticKitHostname ? { instaticKitHostname } : {}) });
  const keys = generateAgentKeyPair();
  const enrolled = await enrollAgent({ baseUrl, token: values.token, keys, facts });
  // Only once InstaticKit accepted the new key: a failed reconnect leaves the old identity in place.
  await saveState(stateDir, { version: 1, hostId: enrolled.hostId, instaticKitUrl: baseUrl, ...keys });
  console.log(
    values.replace
      ? `Reconnected as "${enrolled.hostName}" (${enrolled.hostId}). Restart the agent to use the new identity.`
      : `Enrolled as "${enrolled.hostName}" (${enrolled.hostId}). A running agent picks this up by itself; otherwise start it with: instatickit-agent run`,
  );
}

/**
 * Points an enrolled agent at InstaticKit's new address, after InstaticKit was moved
 * with an export and import. The agent's identity is unchanged: InstaticKit kept
 * its public key, so its signatures still verify.
 */
async function setUrl(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: { url: { type: "string" } } });
  if (!values.url) throw new Error(`--url is required.\n\n${USAGE}`);
  const state = await loadState(stateDir);
  if (!state) throw new Error(`This agent isn't enrolled yet (no state in ${stateDir}). Use enroll instead.`);
  const instaticKitUrl = normalizeInstaticKitUrl(values.url);
  await saveState(stateDir, { ...state, instaticKitUrl });
  console.log(`InstaticKit address set to ${instaticKitUrl}. Restart the agent for it to take effect.`);
}

async function run() {
  const controller = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      log.info("shutting down", { signal });
      controller.abort();
    });
  }
  const edge = new EdgeController(docker, await EdgeStateStore.open(stateDir), edgeSettings());
  await ensureInstaticKitRoute(edge, controller.signal);
  const state = (await loadState(stateDir)) ?? (await waitForEnrollment(controller.signal));
  if (!state) return;
  log.info("agent started", { hostId: state.hostId, instaticKitUrl: state.instaticKitUrl });
  await runAgentLoop({
    client: new InstaticKitClient({ baseUrl: normalizeInstaticKitUrl(state.instaticKitUrl), hostId: state.hostId, privateKeyPem: state.privateKeyPem }),
    executor: {
      docker,
      journal: await CommandJournal.open(stateDir),
      edge,
      inspect,
      allowDataDeletion,
    },
    log,
    signal: controller.signal,
  });
}

try {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "enroll") await enroll(rest);
  else if (command === "run") await run();
  else if (command === "set-url") await setUrl(rest);
  else {
    console.log(USAGE);
    process.exit(command ? 1 : 0);
  }
} catch (error) {
  console.error(redact.string(error instanceof Error ? error.message : String(error)));
  process.exit(1);
}
