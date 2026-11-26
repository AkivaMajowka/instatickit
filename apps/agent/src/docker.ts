import { z } from "zod";

/**
 * The slice of the Docker Engine API the agent uses, behind an interface so
 * tests can substitute a fake. The agent is the only InstaticKit component that
 * talks to Docker; nothing here accepts raw Docker options from InstaticKit.
 */
export interface DockerApi {
  version(signal?: AbortSignal): Promise<DockerVersion>;
  info(signal?: AbortSignal): Promise<DockerInfo>;
  /** Platforms the registry publishes for an image, as "os/arch[/variant]". */
  imagePlatforms(imageRef: string, signal?: AbortSignal): Promise<string[]>;
  pullImage(imageRef: string, platform: string, signal?: AbortSignal): Promise<void>;
  inspectImage(imageRef: string, signal?: AbortSignal): Promise<DockerImage | null>;

  listContainers(options: { all: boolean; label?: string }, signal?: AbortSignal): Promise<DockerContainer[]>;
  inspectContainer(name: string, signal?: AbortSignal): Promise<DockerContainerDetails | null>;
  createContainer(name: string, spec: Record<string, unknown>, signal?: AbortSignal): Promise<string>;
  startContainer(name: string, signal?: AbortSignal): Promise<void>;
  stopContainer(name: string, signal?: AbortSignal): Promise<void>;
  restartContainer(name: string, signal?: AbortSignal): Promise<void>;
  removeContainer(name: string, signal?: AbortSignal): Promise<void>;
  /** Runs a fixed command in a container and returns its exit code and output. */
  exec(name: string, cmd: string[], signal?: AbortSignal): Promise<{ exitCode: number; output: string }>;
  /**
   * Runs a short-lived container to completion: replaces any leftover of the
   * same name, waits for it to exit, collects its output, and removes it.
   */
  runToCompletion(name: string, spec: Record<string, unknown>, signal?: AbortSignal): Promise<{ exitCode: number; output: string }>;
  /** Writes one file into a container (mode 0600), without it ever appearing in a command line. */
  putFile(name: string, directory: string, fileName: string, contents: string, signal?: AbortSignal): Promise<void>;

  listVolumes(label: string, signal?: AbortSignal): Promise<DockerVolume[]>;
  inspectVolume(name: string, signal?: AbortSignal): Promise<DockerVolume | null>;
  createVolume(name: string, labels: Record<string, string>, signal?: AbortSignal): Promise<void>;
  removeVolume(name: string, signal?: AbortSignal): Promise<void>;

  listNetworks(label: string, signal?: AbortSignal): Promise<DockerNetwork[]>;
  inspectNetwork(name: string, signal?: AbortSignal): Promise<DockerNetworkDetails | null>;
  createNetwork(name: string, labels: Record<string, string>, signal?: AbortSignal): Promise<void>;
  removeNetwork(name: string, signal?: AbortSignal): Promise<void>;
  connectNetwork(network: string, container: string, signal?: AbortSignal): Promise<void>;
  disconnectNetwork(network: string, container: string, signal?: AbortSignal): Promise<void>;
}

const labelsSchema = z.record(z.string(), z.string()).nullable().default({}).transform((labels) => labels ?? {});

const versionSchema = z.object({ Version: z.string(), ApiVersion: z.string(), Os: z.string(), Arch: z.string() });
const infoSchema = z.object({
  DockerRootDir: z.string(),
  OperatingSystem: z.string(),
  Architecture: z.string(),
  NCPU: z.number().int().positive().optional(),
});
const imageSchema = z.object({
  Id: z.string(),
  RepoDigests: z.array(z.string()).nullable().default([]).transform((digests) => digests ?? []),
  Architecture: z.string(),
  Os: z.string(),
});
const containerSchema = z.object({
  Id: z.string(),
  Names: z.array(z.string()).default([]),
  State: z.string().default(""),
  Labels: labelsSchema,
  Ports: z.array(z.object({ PublicPort: z.number().optional(), Type: z.string().optional() })).default([]),
});
const containerDetailsSchema = z.object({
  Id: z.string(),
  Name: z.string(),
  RestartCount: z.number().default(0),
  State: z.object({
    Running: z.boolean(),
    Status: z.string(),
    Health: z.object({ Status: z.string() }).optional(),
  }),
  Config: z.object({ Image: z.string(), Labels: labelsSchema, Env: z.array(z.string()).nullable().optional() }),
});
const volumeSchema = z.object({ Name: z.string(), Labels: labelsSchema });
const networkSchema = z.object({ Id: z.string(), Name: z.string(), Labels: labelsSchema });
const networkDetailsSchema = networkSchema.extend({
  IPAM: z.object({ Config: z.array(z.object({ Subnet: z.string().optional() })).nullable().default([]) }),
  Containers: z.record(z.string(), z.object({ Name: z.string() })).nullable().default({}),
});
const distributionSchema = z.object({
  Platforms: z.array(z.object({ architecture: z.string(), os: z.string(), variant: z.string().optional() })).default([]),
});

export type DockerVersion = z.infer<typeof versionSchema>;
export type DockerInfo = z.infer<typeof infoSchema>;
export type DockerImage = z.infer<typeof imageSchema>;
export type DockerContainer = z.infer<typeof containerSchema>;
export type DockerContainerDetails = z.infer<typeof containerDetailsSchema>;
export type DockerVolume = z.infer<typeof volumeSchema>;
export type DockerNetwork = z.infer<typeof networkSchema>;
export type DockerNetworkDetails = z.infer<typeof networkDetailsSchema>;

export class DockerUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DockerUnavailableError";
  }
}

export class DockerApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "DockerApiError";
  }
}

/** Docker and image manifests use Go names; `uname` reports kernel names. Normalize to Go/OCI. */
export function normalizeArchitecture(arch: string): string {
  const value = arch.toLowerCase();
  if (value === "x86_64" || value === "x86-64") return "amd64";
  if (value === "aarch64" || value === "arm64v8") return "arm64";
  if (value.startsWith("armv7") || value === "armhf") return "arm";
  return value;
}

/** Splits `repo:tag` or `repo@sha256:...` into the image-create query parameters. */
export function splitImageRef(imageRef: string): { fromImage: string; tag?: string } {
  if (imageRef.includes("@")) return { fromImage: imageRef };
  const colon = imageRef.lastIndexOf(":");
  if (colon > imageRef.lastIndexOf("/")) return { fromImage: imageRef.slice(0, colon), tag: imageRef.slice(colon + 1) };
  return { fromImage: imageRef };
}

/** A one-file POSIX ustar archive, the format Docker's archive endpoint accepts. */
export function singleFileTar(fileName: string, contents: string, mode = 0o600): Uint8Array {
  if (!/^[A-Za-z0-9._-]{1,99}$/.test(fileName)) throw new Error("Invalid archive file name");
  const data = new TextEncoder().encode(contents);
  const header = new Uint8Array(512);
  const put = (offset: number, value: string) => header.set(new TextEncoder().encode(value), offset);
  const octal = (value: number, width: number) => value.toString(8).padStart(width - 1, "0") + "\0";
  put(0, fileName);
  put(100, octal(mode, 8));
  put(108, octal(0, 8));
  put(116, octal(0, 8));
  put(124, octal(data.length, 12));
  put(136, octal(Math.floor(Date.now() / 1000), 12));
  put(148, "        ");
  put(156, "0");
  put(257, "ustar\0");
  put(263, "00");
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  put(148, `${checksum.toString(8).padStart(6, "0")}\0 `);

  const padded = Math.ceil(data.length / 512) * 512;
  const archive = new Uint8Array(512 + padded + 1024);
  archive.set(header, 0);
  archive.set(data, 512);
  return archive;
}

/** Decodes Docker's multiplexed stdout/stderr stream (8-byte frame headers). */
export function demuxDockerStream(bytes: Uint8Array): string {
  const decoder = new TextDecoder();
  let output = "";
  let offset = 0;
  while (offset + 8 <= bytes.length) {
    const size = new DataView(bytes.buffer, bytes.byteOffset + offset + 4, 4).getUint32(0);
    output += decoder.decode(bytes.subarray(offset + 8, offset + 8 + size));
    offset += 8 + size;
  }
  // Not multiplexed (TTY mode or an empty stream): treat as plain text.
  return offset === 0 && bytes.length > 0 ? decoder.decode(bytes) : output;
}

export function createDockerClient(socketPath: string): DockerApi {
  async function request(method: string, path: string, options: { body?: unknown; signal?: AbortSignal } = {}) {
    try {
      // Bun-specific: route the request over the Docker Unix socket.
      return await fetch(`http://docker${path}`, {
        method,
        unix: socketPath,
        signal: options.signal,
        headers: options.body === undefined ? undefined : { "content-type": "application/json" },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      } as RequestInit);
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason;
      throw new DockerUnavailableError(
        `Cannot reach Docker at ${socketPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async function fail(response: Response): Promise<never> {
    const body = (await response.json().catch(() => null)) as { message?: string } | null;
    throw new DockerApiError(response.status, body?.message ?? response.statusText);
  }

  async function json<S extends z.ZodType>(method: string, path: string, schema: S, options: { body?: unknown; signal?: AbortSignal } = {}) {
    const response = await request(method, path, options);
    if (!response.ok) await fail(response);
    return schema.parse(await response.json()) as z.output<S>;
  }

  async function maybe<S extends z.ZodType>(path: string, schema: S, signal?: AbortSignal): Promise<z.output<S> | null> {
    const response = await request("GET", path, { signal });
    if (response.status === 404) return null;
    if (!response.ok) await fail(response);
    return schema.parse(await response.json()) as z.output<S>;
  }

  /** For calls whose success is 2xx or 304 (already in the requested state) with no useful body. */
  async function act(method: string, path: string, options: { body?: unknown; signal?: AbortSignal; ok?: number[] } = {}) {
    const response = await request(method, path, options);
    if (response.ok || response.status === 304 || options.ok?.includes(response.status)) {
      await response.arrayBuffer();
      return;
    }
    await fail(response);
  }

  const labelFilter = (label: string) => encodeURIComponent(JSON.stringify({ label: [label] }));
  const name = (value: string) => encodeURIComponent(value);

  return {
    version: (signal) => json("GET", "/version", versionSchema, { signal }),
    info: (signal) => json("GET", "/info", infoSchema, { signal }),

    async imagePlatforms(imageRef, signal) {
      const result = await json("GET", `/distribution/${name(imageRef)}/json`, distributionSchema, { signal });
      return result.Platforms
        // Attestation manifests are listed as unknown/unknown.
        .filter((platform) => platform.os !== "unknown" && platform.architecture !== "unknown")
        .map((platform) =>
          [platform.os, normalizeArchitecture(platform.architecture), platform.variant].filter(Boolean).join("/"),
        );
    },

    async pullImage(imageRef, platform, signal) {
      const { fromImage, tag } = splitImageRef(imageRef);
      const query = new URLSearchParams({ fromImage, platform, ...(tag ? { tag } : {}) });
      const response = await request("POST", `/images/create?${query}`, { signal });
      if (!response.ok) await fail(response);
      // Pull progress streams as JSON lines; a failure can arrive mid-stream with HTTP 200.
      for (const line of (await response.text()).split("\n")) {
        if (!line.trim()) continue;
        const event = JSON.parse(line) as { error?: string };
        if (event.error) throw new DockerApiError(500, event.error);
      }
    },

    inspectImage: (imageRef, signal) => maybe(`/images/${name(imageRef)}/json`, imageSchema, signal),

    listContainers: ({ all, label }, signal) =>
      json(
        "GET",
        `/containers/json?all=${all ? "true" : "false"}${label ? `&filters=${labelFilter(label)}` : ""}`,
        z.array(containerSchema),
        { signal },
      ),
    inspectContainer: (container, signal) => maybe(`/containers/${name(container)}/json`, containerDetailsSchema, signal),
    async createContainer(container, spec, signal) {
      const created = await json("POST", `/containers/create?name=${name(container)}`, z.object({ Id: z.string() }), { body: spec, signal });
      return created.Id;
    },
    startContainer: (container, signal) => act("POST", `/containers/${name(container)}/start`, { signal }),
    stopContainer: (container, signal) => act("POST", `/containers/${name(container)}/stop?t=30`, { signal }),
    restartContainer: (container, signal) => act("POST", `/containers/${name(container)}/restart?t=30`, { signal }),
    removeContainer: (container, signal) => act("DELETE", `/containers/${name(container)}?force=true`, { signal, ok: [404] }),

    async exec(container, cmd, signal) {
      const created = await json("POST", `/containers/${name(container)}/exec`, z.object({ Id: z.string() }), {
        body: { Cmd: cmd, AttachStdout: true, AttachStderr: true },
        signal,
      });
      const started = await request("POST", `/exec/${created.Id}/start`, { body: { Detach: false, Tty: false }, signal });
      if (!started.ok) await fail(started);
      const output = demuxDockerStream(new Uint8Array(await started.arrayBuffer()));
      const inspected = await json("GET", `/exec/${created.Id}/json`, z.object({ ExitCode: z.number().nullable() }), { signal });
      return { exitCode: inspected.ExitCode ?? -1, output };
    },

    async runToCompletion(container, spec, signal) {
      await act("DELETE", `/containers/${name(container)}?force=true`, { signal, ok: [404] });
      await json("POST", `/containers/create?name=${name(container)}`, z.object({ Id: z.string() }), { body: spec, signal });
      try {
        await act("POST", `/containers/${name(container)}/start`, { signal });
        const waited = await json("POST", `/containers/${name(container)}/wait`, z.object({ StatusCode: z.number() }), { signal });
        const logs = await request("GET", `/containers/${name(container)}/logs?stdout=1&stderr=1`, { signal });
        if (!logs.ok) await fail(logs);
        return { exitCode: waited.StatusCode, output: demuxDockerStream(new Uint8Array(await logs.arrayBuffer())) };
      } finally {
        await act("DELETE", `/containers/${name(container)}?force=true`, { ok: [404] }).catch(() => {});
      }
    },

    async putFile(container, directory, fileName, contents, signal) {
      let response: Response;
      try {
        response = await fetch(`http://docker/containers/${name(container)}/archive?path=${encodeURIComponent(directory)}`, {
          method: "PUT",
          unix: socketPath,
          signal,
          headers: { "content-type": "application/x-tar" },
          body: singleFileTar(fileName, contents),
        } as RequestInit);
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        throw new DockerUnavailableError(`Cannot reach Docker at ${socketPath}: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!response.ok) await fail(response);
      await response.arrayBuffer();
    },

    async listVolumes(label, signal) {
      const result = await json("GET", `/volumes?filters=${labelFilter(label)}`, z.object({ Volumes: z.array(volumeSchema).nullable() }), { signal });
      return result.Volumes ?? [];
    },
    inspectVolume: (volume, signal) => maybe(`/volumes/${name(volume)}`, volumeSchema, signal),
    createVolume: (volume, labels, signal) => act("POST", "/volumes/create", { body: { Name: volume, Labels: labels }, signal }),
    removeVolume: (volume, signal) => act("DELETE", `/volumes/${name(volume)}`, { signal, ok: [404] }),

    listNetworks: (label, signal) => json("GET", `/networks?filters=${labelFilter(label)}`, z.array(networkSchema), { signal }),
    inspectNetwork: (network, signal) => maybe(`/networks/${name(network)}`, networkDetailsSchema, signal),
    createNetwork: (network, labels, signal) =>
      act("POST", "/networks/create", { body: { Name: network, Driver: "bridge", Labels: labels, CheckDuplicate: true }, signal }),
    removeNetwork: (network, signal) => act("DELETE", `/networks/${name(network)}`, { signal, ok: [404] }),
    connectNetwork: (network, container, signal) =>
      act("POST", `/networks/${name(network)}/connect`, { body: { Container: container }, signal }),
    disconnectNetwork: (network, container, signal) =>
      act("POST", `/networks/${name(network)}/disconnect`, { body: { Container: container, Force: true }, signal, ok: [404] }),
  };
}
