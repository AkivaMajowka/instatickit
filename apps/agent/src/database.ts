import { MANAGED_LABELS, type AgentSecretName, type CommandPayload, type CommandResult } from "@instatickit/agent-protocol";
import { createHash } from "node:crypto";
import { normalizeArchitecture, type DockerApi, type DockerContainerDetails } from "./docker";
import { SecretMissingError, assertOwnedBy, hostPlatform } from "./instance";
import { PolicyViolation, instanceResourceNames, managedLabels } from "./policy";

/**
 * Postgres sites (Instatic's compose.prod.yml): a database container next to the site, on
 * the site's own private network, with its own volume. The image, the user, the database
 * name and the container settings are fixed here; InstaticKit only supplies the password,
 * as a secret delivered at claim time.
 */

/** The same major Instatic's own Compose file uses (postgres:16), pinned to a release. */
export const POSTGRES_IMAGE = "postgres:16.15-alpine";
export const POSTGRES_USER = "instatic";
export const POSTGRES_DB = "instatic";
export const POSTGRES_MOUNT = "/var/lib/postgresql/data";
const PGDATA = `${POSTGRES_MOUNT}/pgdata`;

export async function ownedDatabase(docker: DockerApi, instanceId: string, signal?: AbortSignal): Promise<DockerContainerDetails | null> {
  const name = instanceResourceNames(instanceId).database;
  const container = await docker.inspectContainer(name, signal);
  if (container) assertOwnedBy("container", name, container.Config.Labels, instanceId);
  return container;
}

/** The password the database container was started with: helpers reach it over the site's network. */
export function databasePassword(container: DockerContainerDetails): string {
  const entry = container.Config.Env?.find((item) => item.startsWith("POSTGRES_PASSWORD="));
  if (!entry) throw new PolicyViolation("The site's database container has no password");
  return entry.slice("POSTGRES_PASSWORD=".length);
}

/** Pulls the agent's Postgres image for this host, refusing one built for another architecture. */
export async function ensurePostgresImage(docker: DockerApi, signal?: AbortSignal) {
  const { platform, architecture } = await hostPlatform(docker, signal);
  let image = await docker.inspectImage(POSTGRES_IMAGE, signal);
  if (!image) {
    await docker.pullImage(POSTGRES_IMAGE, platform, signal);
    image = await docker.inspectImage(POSTGRES_IMAGE, signal);
  }
  if (!image) throw new Error(`${POSTGRES_IMAGE} is missing after pulling`);
  if (normalizeArchitecture(image.Architecture) !== architecture) {
    throw new PolicyViolation(`${POSTGRES_IMAGE} is built for ${image.Architecture}, but this host is ${architecture}`);
  }
}

export function buildDatabaseContainerSpec(payload: CommandPayload<"ensure_instance_database">, password: string) {
  const names = instanceResourceNames(payload.instanceId);
  const spec = {
    Image: POSTGRES_IMAGE,
    Env: [`PGDATA=${PGDATA}`, `POSTGRES_DB=${POSTGRES_DB}`, `POSTGRES_PASSWORD=${password}`, `POSTGRES_USER=${POSTGRES_USER}`],
    Labels: managedLabels(payload.instanceId, "db") as Record<string, string>,
    Healthcheck: {
      Test: ["CMD-SHELL", `pg_isready -U ${POSTGRES_USER} -d ${POSTGRES_DB}`],
      Interval: 5_000_000_000,
      Timeout: 5_000_000_000,
      Retries: 10,
      StartPeriod: 10_000_000_000,
    },
    HostConfig: {
      Mounts: [{ Type: "volume", Source: names.volume("postgres"), Target: POSTGRES_MOUNT, ReadOnly: false }],
      // Only the site's own network: the site reaches it by name, nothing else can.
      NetworkMode: names.network,
      RestartPolicy: { Name: "unless-stopped" },
      // The image's entrypoint starts as root to own its data directory, then drops to
      // the postgres user. These are the only capabilities that needs.
      CapDrop: ["ALL"],
      CapAdd: ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID"],
      SecurityOpt: ["no-new-privileges:true"],
      Memory: payload.memoryLimitMb * 1024 * 1024,
      PidsLimit: 512,
      LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } },
    },
  };
  // Secrets included, so a changed password or image means a new container (on the same volume).
  const configHash = createHash("sha256").update(JSON.stringify(spec)).digest("hex");
  spec.Labels[MANAGED_LABELS.configHash] = configHash;
  return { name: names.database, spec, configHash };
}

/** Waits for Postgres to accept connections (Docker's healthcheck: pg_isready). */
export async function waitForDatabase(docker: DockerApi, instanceId: string, options: { timeoutMs?: number; intervalMs?: number } = {}, signal?: AbortSignal) {
  const deadline = Date.now() + (options.timeoutMs ?? 120_000);
  let last = "missing";
  while (Date.now() < deadline) {
    const container = await ownedDatabase(docker, instanceId, signal);
    last = container ? (container.State.Running ? (container.State.Health?.Status ?? "none") : "stopped") : "missing";
    if (last === "healthy") return;
    // Docker reports unhealthy only once its retries are used up: waiting longer won't help.
    if (last === "missing" || last === "stopped" || last === "unhealthy") break;
    await Bun.sleep(options.intervalMs ?? 1000);
  }
  throw new Error(`The site's database did not become ready (${last}).`);
}

export async function ensureDatabase(
  docker: DockerApi,
  payload: CommandPayload<"ensure_instance_database">,
  secrets: Partial<Record<AgentSecretName, string>>,
  options: { readyIntervalMs?: number } = {},
  signal?: AbortSignal,
): Promise<CommandResult<"ensure_instance_database">> {
  const password = secrets.POSTGRES_PASSWORD;
  if (!password) throw new SecretMissingError("POSTGRES_PASSWORD was not delivered with the command");
  const names = instanceResourceNames(payload.instanceId);
  const network = await docker.inspectNetwork(names.network, signal);
  if (!network) throw new PolicyViolation(`Network ${names.network} must exist before the database`);
  assertOwnedBy("network", names.network, network.Labels, payload.instanceId);
  const volume = await docker.inspectVolume(names.volume("postgres"), signal);
  if (!volume) throw new PolicyViolation(`Volume ${names.volume("postgres")} must exist before the database`);
  assertOwnedBy("volume", names.volume("postgres"), volume.Labels, payload.instanceId);

  await ensurePostgresImage(docker, signal);
  const { name, spec, configHash } = buildDatabaseContainerSpec(payload, password);
  const existing = await ownedDatabase(docker, payload.instanceId, signal);
  let action: CommandResult<"ensure_instance_database">["action"];
  if (existing && existing.Config.Labels[MANAGED_LABELS.configHash] === configHash) {
    action = existing.State.Running ? "unchanged" : "started";
    if (!existing.State.Running) await docker.startContainer(name, signal);
  } else if (existing) {
    // Same volume, new container: the data carries over.
    await docker.stopContainer(name, signal);
    await docker.removeContainer(name, signal);
    await docker.createContainer(name, spec, signal);
    await docker.startContainer(name, signal);
    action = "recreated";
  } else {
    await docker.createContainer(name, spec, signal);
    await docker.startContainer(name, signal);
    action = "created";
  }
  await waitForDatabase(docker, payload.instanceId, { intervalMs: options.readyIntervalMs }, signal);
  return { containerName: name, action, image: POSTGRES_IMAGE };
}

/** Starts a stopped database and waits for it, before the site that needs it. */
export async function startDatabaseIfStopped(docker: DockerApi, instanceId: string, options: { readyIntervalMs?: number } = {}, signal?: AbortSignal) {
  const database = await ownedDatabase(docker, instanceId, signal);
  if (!database) return;
  if (!database.State.Running) await docker.startContainer(instanceResourceNames(instanceId).database, signal);
  await waitForDatabase(docker, instanceId, { intervalMs: options.readyIntervalMs }, signal);
}
