import {
  MANAGED_LABELS,
  type AgentSecretName,
  type CommandPayload,
  type CommandResult,
  type ProbeResult,
} from "@instatickit/agent-protocol";
import { createHash } from "node:crypto";
import { normalizeArchitecture, type DockerApi, type DockerContainerDetails } from "./docker";
import { PolicyViolation, assertAllowedImage, instanceResourceNames, managedLabels } from "./policy";
import { ownedDatabase, startDatabaseIfStopped } from "./database";

export class SecretMissingError extends Error {}

/** Throws unless the resource is managed and belongs to this instance. */
export function assertOwnedBy(kind: string, name: string, labels: Record<string, string>, instanceId: string) {
  if (labels[MANAGED_LABELS.managed] !== "true" || labels[MANAGED_LABELS.instance] !== instanceId) {
    throw new PolicyViolation(`Refusing to use ${kind} "${name}": it does not belong to instance ${instanceId}`);
  }
}

export async function hostPlatform(docker: DockerApi, signal?: AbortSignal): Promise<{ platform: string; architecture: string }> {
  const version = await docker.version(signal);
  const architecture = normalizeArchitecture(version.Arch);
  return { platform: `linux/${architecture}`, architecture };
}

/**
 * Pulls the image for this host's platform and returns its digest. Refuses an
 * image built for another architecture: Docker would run it under emulation,
 * where Instatic crashes.
 */
export async function pullImage(
  docker: DockerApi,
  payload: CommandPayload<"pull_image">,
  signal?: AbortSignal,
): Promise<CommandResult<"pull_image">> {
  const imageRef = assertAllowedImage(payload.imageRef);
  const { platform, architecture } = await hostPlatform(docker, signal);
  await docker.pullImage(imageRef, platform, signal);
  const image = await docker.inspectImage(imageRef, signal);
  if (!image) throw new Error(`${imageRef} is missing after pulling`);
  if (normalizeArchitecture(image.Architecture) !== architecture) {
    throw new PolicyViolation(`${imageRef} is built for ${image.Architecture}, but this host is ${architecture}`);
  }
  const digestRef = image.RepoDigests.find((digest) => digest.startsWith("ghcr.io/corebunch/instatic@sha256:"));
  if (!digestRef) throw new Error(`${imageRef} has no registry digest`);
  return { imageRef, digestRef };
}

export async function ensureNetwork(
  docker: DockerApi,
  payload: CommandPayload<"ensure_instance_network">,
  signal?: AbortSignal,
): Promise<CommandResult<"ensure_instance_network">> {
  const networkName = instanceResourceNames(payload.instanceId).network;
  let network = await docker.inspectNetwork(networkName, signal);
  let created = false;
  if (network) {
    assertOwnedBy("network", networkName, network.Labels, payload.instanceId);
  } else {
    await docker.createNetwork(networkName, managedLabels(payload.instanceId, "network"), signal);
    network = await docker.inspectNetwork(networkName, signal);
    created = true;
  }
  const subnet = network?.IPAM.Config?.find((config) => config.Subnet)?.Subnet;
  if (!subnet) throw new Error(`Network ${networkName} has no IPv4 subnet`);
  return { networkName, subnet, created };
}

export async function ensureVolumes(
  docker: DockerApi,
  payload: CommandPayload<"ensure_instance_volumes">,
  signal?: AbortSignal,
): Promise<CommandResult<"ensure_instance_volumes">> {
  const names = instanceResourceNames(payload.instanceId);
  const volumes: CommandResult<"ensure_instance_volumes">["volumes"] = [];
  for (const role of payload.roles) {
    const name = names.volume(role);
    const existing = await docker.inspectVolume(name, signal);
    if (existing) {
      assertOwnedBy("volume", name, existing.Labels, payload.instanceId);
      volumes.push({ role, name, created: false });
    } else {
      await docker.createVolume(name, managedLabels(payload.instanceId, role), signal);
      volumes.push({ role, name, created: true });
    }
  }
  return { volumes };
}

function resolveEnv(
  env: CommandPayload<"ensure_instance_container">["env"],
  secrets: Partial<Record<AgentSecretName, string>>,
): string[] {
  return Object.entries(env).map(([key, value]) => {
    if (typeof value === "string") return `${key}=${value}`;
    // A secret goes only into the variable of the same name: the password never lands in, say, PUBLIC_ORIGIN.
    if (value!.secret !== key) throw new PolicyViolation(`${key} can't be set from ${value!.secret}`);
    const secret = secrets[value!.secret];
    if (!secret) throw new SecretMissingError(`${value!.secret} was not delivered with the command`);
    return `${key}=${secret}`;
  });
}

/**
 * The container specification is assembled here, from a validated high-level
 * request. InstaticKit cannot add bind mounts, published ports, capabilities,
 * privileged mode or host namespaces: none of them can be expressed.
 */
export function buildInstanceContainerSpec(
  payload: CommandPayload<"ensure_instance_container">,
  secrets: Partial<Record<AgentSecretName, string>>,
  hostCpus?: number,
) {
  // Docker refuses a CPU limit above the host's core count, so a small server
  // gets "all of its cores" rather than a failed deployment.
  const cpus = hostCpus ? Math.min(payload.cpuLimit, hostCpus) : payload.cpuLimit;
  const names = instanceResourceNames(payload.instanceId);
  // The database's files belong to its own container; the site reaches it over the network.
  if (payload.mounts.some((mount) => mount.role === "postgres")) throw new PolicyViolation("The site's container can't mount its database volume");
  const spec = {
    Image: assertAllowedImage(payload.imageRef),
    Env: resolveEnv(payload.env, secrets).sort(),
    ExposedPorts: { [`${payload.port}/tcp`]: {} },
    Labels: managedLabels(payload.instanceId, "app") as Record<string, string>,
    HostConfig: {
      Mounts: payload.mounts.map((mount) => ({
        Type: "volume",
        Source: names.volume(mount.role),
        Target: mount.path,
        ReadOnly: false,
      })),
      NetworkMode: names.network,
      RestartPolicy: { Name: "unless-stopped" },
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      Memory: payload.memoryLimitMb * 1024 * 1024,
      NanoCpus: Math.round(cpus * 1e9),
      PidsLimit: 1024,
      LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } },
    },
  };
  // A hash of everything, secrets included, so any change means a new container.
  const configHash = createHash("sha256").update(JSON.stringify(spec)).digest("hex");
  spec.Labels[MANAGED_LABELS.configHash] = configHash;
  return { name: names.container, spec, configHash };
}

/** Creates, recreates (on any configuration change) or starts the instance's container. */
export async function ensureContainer(
  docker: DockerApi,
  payload: CommandPayload<"ensure_instance_container">,
  secrets: Partial<Record<AgentSecretName, string>>,
  signal?: AbortSignal,
  options: { readyIntervalMs?: number } = {},
): Promise<CommandResult<"ensure_instance_container">> {
  const names = instanceResourceNames(payload.instanceId);
  const network = await docker.inspectNetwork(names.network, signal);
  if (!network) throw new PolicyViolation(`Network ${names.network} must exist before the container`);
  assertOwnedBy("network", names.network, network.Labels, payload.instanceId);
  for (const mount of payload.mounts) {
    const volumeName = names.volume(mount.role);
    const volume = await docker.inspectVolume(volumeName, signal);
    if (!volume) throw new PolicyViolation(`Volume ${volumeName} must exist before the container`);
    assertOwnedBy("volume", volumeName, volume.Labels, payload.instanceId);
  }

  const hostCpus = (await docker.info(signal)).NCPU;
  const { name, spec, configHash } = buildInstanceContainerSpec(payload, secrets, hostCpus);
  // A Postgres site needs its database running before it boots (say, after Stop).
  await startDatabaseIfStopped(docker, payload.instanceId, options, signal);
  const existing = await docker.inspectContainer(name, signal);
  let action: CommandResult<"ensure_instance_container">["action"];

  if (existing) {
    assertOwnedBy("container", name, existing.Config.Labels, payload.instanceId);
    if (existing.Config.Labels[MANAGED_LABELS.configHash] === configHash) {
      action = existing.State.Running ? "unchanged" : "started";
      if (!existing.State.Running) await docker.startContainer(name, signal);
    } else {
      // Same volumes, new container: the data and the instance key carry over.
      await docker.stopContainer(name, signal);
      await docker.removeContainer(name, signal);
      await docker.createContainer(name, spec, signal);
      await docker.startContainer(name, signal);
      action = "recreated";
    }
  } else {
    await docker.createContainer(name, spec, signal);
    await docker.startContainer(name, signal);
    action = "created";
  }

  const current = await docker.inspectContainer(name, signal);
  return { containerName: name, containerId: current?.Id ?? "", action, configHash };
}

export async function ownedContainer(docker: DockerApi, instanceId: string, signal?: AbortSignal): Promise<DockerContainerDetails | null> {
  const name = instanceResourceNames(instanceId).container;
  const container = await docker.inspectContainer(name, signal);
  if (container) assertOwnedBy("container", name, container.Config.Labels, instanceId);
  return container;
}

export async function restartInstance(docker: DockerApi, instanceId: string, signal?: AbortSignal, options: { readyIntervalMs?: number } = {}) {
  const container = await ownedContainer(docker, instanceId, signal);
  if (!container) throw new PolicyViolation(`Instance ${instanceId} has no container on this host`);
  // A Postgres site needs its database first.
  await startDatabaseIfStopped(docker, instanceId, options, signal);
  await docker.restartContainer(instanceResourceNames(instanceId).container, signal);
  return { running: (await ownedContainer(docker, instanceId, signal))?.State.Running ?? false };
}

export async function stopInstance(docker: DockerApi, instanceId: string, signal?: AbortSignal) {
  const container = await ownedContainer(docker, instanceId, signal);
  if (container) await docker.stopContainer(instanceResourceNames(instanceId).container, signal);
  // Then its database, if it has one: the site no longer needs it.
  if (await ownedDatabase(docker, instanceId, signal)) await docker.stopContainer(instanceResourceNames(instanceId).database, signal);
  return { running: false };
}

export type ProbeFetch = (url: string, init: RequestInit) => Promise<Response>;

async function probeOnce(
  docker: DockerApi,
  payload: CommandPayload<"probe_instance">,
  probeAddress: string,
  probeFetch: ProbeFetch,
  signal?: AbortSignal,
): Promise<ProbeResult> {
  const container = await ownedContainer(docker, payload.instanceId, signal);
  const health = !container
    ? "missing"
    : ((container.State.Health?.Status ?? "none") as ProbeResult["container"]["health"]);

  let routed: ProbeResult["routed"];
  try {
    const response = await probeFetch(`http://${probeAddress}/health`, {
      headers: { Host: payload.hostname },
      signal: AbortSignal.any([AbortSignal.timeout(5000), ...(signal ? [signal] : [])]),
    });
    await response.arrayBuffer();
    routed = { ok: response.status === 200, status: response.status, error: null };
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    routed = { ok: false, status: null, error: (error instanceof Error ? error.message : String(error)).slice(0, 500) };
  }

  const running = container?.State.Running ?? false;
  return {
    container: {
      exists: Boolean(container),
      running,
      health: ["healthy", "unhealthy", "starting", "none"].includes(health) ? health : "none",
      restartCount: container?.RestartCount ?? 0,
      imageDigest: container?.Config.Image.includes("@sha256:") ? container.Config.Image : null,
    },
    routed,
    // Healthy means: running, Docker's own healthcheck passes, and the site answers through the edge proxy.
    healthy: running && (health === "healthy" || health === "none") && routed.ok,
  };
}

/** Probes once, or keeps probing until healthy or the wait runs out. */
export async function probeInstance(
  docker: DockerApi,
  payload: CommandPayload<"probe_instance">,
  options: { probeAddress: string; probeFetch?: ProbeFetch; intervalMs?: number },
  signal?: AbortSignal,
): Promise<ProbeResult> {
  const deadline = Date.now() + payload.waitUntilHealthyMs;
  const probeFetch = options.probeFetch ?? fetch;
  for (;;) {
    const result = await probeOnce(docker, payload, options.probeAddress, probeFetch, signal);
    if (result.healthy || Date.now() >= deadline) return result;
    await Bun.sleep(Math.min(options.intervalMs ?? 2000, Math.max(0, deadline - Date.now())));
  }
}

/**
 * Removes the deployment. Volumes are kept unless destruction is requested and
 * the host operator has allowed it in the agent's own configuration.
 */
export async function removeInstance(
  docker: DockerApi,
  payload: CommandPayload<"remove_instance">,
  options: { allowDataDeletion: boolean; removeRoute: (instanceId: string) => Promise<boolean> },
  signal?: AbortSignal,
): Promise<CommandResult<"remove_instance">> {
  if (payload.data === "destroy" && !options.allowDataDeletion) {
    throw new PolicyViolation("This agent does not allow deleting site data. Set ALLOW_DATA_DELETION=true on the host to permit it.");
  }
  const names = instanceResourceNames(payload.instanceId);
  const route = await options.removeRoute(payload.instanceId);

  const container = await ownedContainer(docker, payload.instanceId, signal);
  if (container) await docker.removeContainer(names.container, signal);
  // Its database container too; the database's volume follows the data choice below.
  if (await ownedDatabase(docker, payload.instanceId, signal)) await docker.removeContainer(names.database, signal);

  const network = await docker.inspectNetwork(names.network, signal);
  if (network) {
    assertOwnedBy("network", names.network, network.Labels, payload.instanceId);
    await docker.removeNetwork(names.network, signal);
  }

  const volumes = await docker.listVolumes(`${MANAGED_LABELS.instance}=${payload.instanceId}`, signal);
  const outcome: CommandResult<"remove_instance">["volumes"] = [];
  for (const volume of volumes) {
    assertOwnedBy("volume", volume.Name, volume.Labels, payload.instanceId);
    if (payload.data === "destroy") {
      await docker.removeVolume(volume.Name, signal);
      outcome.push({ name: volume.Name, action: "destroyed" });
    } else {
      outcome.push({ name: volume.Name, action: "retained" });
    }
  }

  return { container: Boolean(container), network: Boolean(network), route, volumes: outcome };
}
