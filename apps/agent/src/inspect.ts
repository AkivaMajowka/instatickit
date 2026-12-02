import {
  MANAGED_LABELS,
  type CommandResult,
  type HostFacts,
  type ManagedResource,
  type PreflightCheck,
} from "@instatickit/agent-protocol";
import { statfs } from "node:fs/promises";
import { DockerApiError, normalizeArchitecture, type DockerApi } from "./docker";
import { MANAGED_FILTER, isManaged } from "./policy";

export const AGENT_VERSION = "0.1.0";

/** Docker Engine 20.10 (API 1.41) is the oldest the agent supports. */
const MIN_API_VERSION = [1, 41] as const;
const LOW_DISK_BYTES = 5 * 1024 ** 3;

export type InspectOptions = {
  /**
   * Path whose filesystem holds Docker's data. Defaults to Docker's root dir,
   * which is only readable when the agent runs on the host or has it mounted.
   */
  diskPath?: string;
  /** Reported to InstaticKit so it can tell users up front; enforcement stays in the executor. */
  allowDataDeletion?: boolean;
  /** On InstaticKit's own server: its install hostname, so InstaticKit can tell which host routes it. */
  instaticKitHostname?: string;
};

async function freeBytes(path: string): Promise<number | null> {
  try {
    const stats = await statfs(path);
    return stats.bavail * stats.bsize;
  } catch {
    return null;
  }
}

export async function collectFacts(docker: DockerApi, options: InspectOptions = {}, signal?: AbortSignal): Promise<HostFacts> {
  const [version, info] = await Promise.all([docker.version(signal), docker.info(signal)]);
  return {
    agentVersion: AGENT_VERSION,
    dockerVersion: version.Version,
    dockerApiVersion: version.ApiVersion,
    os: info.OperatingSystem,
    architecture: normalizeArchitecture(version.Arch),
    availableDiskBytes: await freeBytes(options.diskPath ?? info.DockerRootDir),
    allowDataDeletion: options.allowDataDeletion ?? false,
    ...(options.instaticKitHostname ? { instaticKitHostname: options.instaticKitHostname } : {}),
  };
}

function apiVersionAtLeast(version: string, [major, minor]: readonly [number, number]): boolean {
  const [vMajor = 0, vMinor = 0] = version.split(".").map(Number);
  return vMajor > major || (vMajor === major && vMinor >= minor);
}

const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;

/**
 * Reports whether this host can run Instatic. An image whose manifest lacks
 * the host's architecture is a hard failure: under emulation Instatic's Bun
 * runtime crashes at startup, so "slow but working" is not an outcome.
 */
export async function runPreflight(
  docker: DockerApi,
  payload: { imageRef?: string },
  options: InspectOptions = {},
  signal?: AbortSignal,
): Promise<CommandResult<"preflight">> {
  const [facts, version] = await Promise.all([collectFacts(docker, options, signal), docker.version(signal)]);
  const checks: PreflightCheck[] = [];

  checks.push(
    apiVersionAtLeast(facts.dockerApiVersion, MIN_API_VERSION)
      ? { key: "docker_api", status: "pass", message: `Docker ${facts.dockerVersion} (API ${facts.dockerApiVersion})` }
      : {
          key: "docker_api",
          status: "fail",
          message: `Docker API ${facts.dockerApiVersion} is too old; Docker Engine 20.10 (API ${MIN_API_VERSION.join(".")}) or newer is required`,
        },
  );

  checks.push(
    version.Os === "linux"
      ? { key: "container_os", status: "pass", message: `Linux containers on ${facts.os}` }
      : { key: "container_os", status: "fail", message: `Docker runs ${version.Os} containers; Instatic needs Linux containers` },
  );

  let imagePlatforms: string[] | null = null;
  if (payload.imageRef) {
    const wanted = `linux/${facts.architecture}`;
    try {
      imagePlatforms = await docker.imagePlatforms(payload.imageRef, signal);
      const supported = imagePlatforms.some((platform) => platform === wanted || platform.startsWith(`${wanted}/`));
      checks.push(
        supported
          ? { key: "image_platform", status: "pass", message: `${payload.imageRef} is published for ${wanted}` }
          : {
              key: "image_platform",
              status: "fail",
              message: `${payload.imageRef} is published for ${imagePlatforms.join(", ") || "no platforms"}, but this host is ${wanted}. Running it under emulation crashes Instatic, so this host cannot run this version.`,
            },
      );
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      const reason = error instanceof DockerApiError ? error.message : String(error);
      checks.push({
        key: "image_platform",
        status: "fail",
        message: `Could not read the manifest of ${payload.imageRef} (${reason}). The host must be able to pull from ghcr.io.`,
      });
    }
  }

  if (facts.availableDiskBytes === null) {
    checks.push({
      key: "disk_space",
      status: "warn",
      message: "Could not measure free space for Docker's data. Mount it into the agent or set AGENT_DISK_PATH.",
    });
  } else {
    checks.push(
      facts.availableDiskBytes < LOW_DISK_BYTES
        ? { key: "disk_space", status: "warn", message: `Only ${gib(facts.availableDiskBytes)} free for Docker's data` }
        : { key: "disk_space", status: "pass", message: `${gib(facts.availableDiskBytes)} free for Docker's data` },
    );
  }

  const running = await docker.listContainers({ all: false }, signal);
  const blockers = running.filter(
    (container) =>
      !isManaged(container.Labels) &&
      container.Ports.some((port) => port.PublicPort === 80 || port.PublicPort === 443),
  );
  checks.push(
    blockers.length === 0
      ? {
          key: "edge_ports",
          status: "pass",
          message: "No other container publishes ports 80 or 443. Programs outside Docker cannot be detected from here.",
        }
      : {
          key: "edge_ports",
          status: "warn",
          message: `Ports 80/443 are published by ${blockers
            .map((container) => container.Names[0]?.replace(/^\//, "") ?? container.Id.slice(0, 12))
            .join(", ")}. InstaticKit's edge proxy will need them to route sites.`,
        },
  );

  return { ok: checks.every((check) => check.status !== "fail"), facts, imagePlatforms, checks };
}

/** Everything carrying InstaticKit's management label, and nothing else. */
export async function listManagedResources(docker: DockerApi, signal?: AbortSignal): Promise<CommandResult<"list_managed_resources">> {
  const [containers, volumes, networks] = await Promise.all([
    docker.listContainers({ all: true, label: MANAGED_FILTER }, signal),
    docker.listVolumes(MANAGED_FILTER, signal),
    docker.listNetworks(MANAGED_FILTER, signal),
  ]);
  const describe = (labels: Record<string, string> | null) => ({
    instanceId: labels?.[MANAGED_LABELS.instance] ?? null,
    role: labels?.[MANAGED_LABELS.role] ?? null,
  });

  // The daemon already filtered by label; checking again costs nothing and guards against a filter bug.
  const resources: ManagedResource[] = [
    ...containers
      .filter((container) => isManaged(container.Labels))
      .map((container) => ({
        kind: "container" as const,
        id: container.Id,
        name: container.Names[0]?.replace(/^\//, "") ?? container.Id,
        state: container.State || null,
        ...describe(container.Labels),
      })),
    ...volumes
      .filter((volume) => isManaged(volume.Labels))
      .map((volume) => ({ kind: "volume" as const, id: volume.Name, name: volume.Name, state: null, ...describe(volume.Labels) })),
    ...networks
      .filter((network) => isManaged(network.Labels))
      .map((network) => ({ kind: "network" as const, id: network.Id, name: network.Name, state: null, ...describe(network.Labels) })),
  ];
  return { resources };
}
