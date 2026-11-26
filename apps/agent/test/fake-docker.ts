import { MANAGED_LABELS } from "@instatickit/agent-protocol";
import { createHash } from "node:crypto";
import {
  DockerApiError,
  DockerUnavailableError,
  type DockerApi,
  type DockerContainer,
  type DockerContainerDetails,
  type DockerImage,
  type DockerNetworkDetails,
  type DockerVolume,
} from "../src/docker";

type FakeContainer = {
  id: string;
  name: string;
  image: string;
  labels: Record<string, string>;
  env: string[];
  spec: Record<string, unknown>;
  running: boolean;
  health?: string;
  restartCount: number;
  publicPorts: number[];
  mounts: { source: string; target: string }[];
};

type FakeNetwork = { id: string; labels: Record<string, string>; subnet: string; containers: Set<string> };

export const INSTATIC_TAG = "ghcr.io/corebunch/instatic:0.0.21";
export const INSTATIC_DIGEST = `ghcr.io/corebunch/instatic@sha256:${"a".repeat(64)}`;
export const INSTATIC_NEXT_TAG = "ghcr.io/corebunch/instatic:0.0.22";
export const INSTATIC_NEXT_DIGEST = `ghcr.io/corebunch/instatic@sha256:${"c".repeat(64)}`;
export const POSTGRES_TAG = "postgres:16.15-alpine";
/** In a Postgres site's database volume, the file that stands for the database's contents. */
export const FAKE_DATABASE_FILE = "pgdata";

/**
 * An in-memory Docker Engine: images, containers, volumes and networks with
 * the behaviours the agent relies on (409 on duplicate names, volumes seeded
 * once, labels, network attachment). Records every call.
 */
export class FakeDocker implements DockerApi {
  calls: string[] = [];
  arch = "amd64";
  os = "linux";
  apiVersion = "1.54";
  cpus = 4;
  available = true;
  /** Delay every call, to exercise timeouts. */
  delayMs = 0;
  /** Health Docker reports for Instatic containers once started. */
  startHealth: "healthy" | "starting" | "unhealthy" = "healthy";
  /** Health Docker reports for Postgres containers once started (pg_isready). */
  databaseHealth: "healthy" | "starting" | "unhealthy" = "healthy";
  execExitCode = 0;

  /** What the registry publishes, for manifest checks. */
  platforms: Record<string, string[] | Error> = {
    [INSTATIC_TAG]: ["linux/amd64"],
    [INSTATIC_NEXT_TAG]: ["linux/amd64"],
  };
  /** What a pull yields: the digest and the architecture of the pulled image. */
  registry: Record<string, { digest: string; architecture?: string }> = {
    [INSTATIC_TAG]: { digest: INSTATIC_DIGEST },
    [INSTATIC_NEXT_TAG]: { digest: INSTATIC_NEXT_DIGEST },
    "caddy:2.10.2-alpine": { digest: `caddy@sha256:${"e".repeat(64)}` },
    [POSTGRES_TAG]: { digest: `postgres@sha256:${"d".repeat(64)}` },
  };

  readonly images = new Map<string, DockerImage>();
  readonly containers = new Map<string, FakeContainer>();
  readonly volumes = new Map<string, { labels: Record<string, string>; files: Map<string, string> }>();
  readonly networks = new Map<string, FakeNetwork>();
  readonly edgeConfigs: unknown[] = [];
  private nextId = 1;

  private async enter(name: string, signal?: AbortSignal) {
    this.calls.push(name);
    if (this.delayMs) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, this.delayMs);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(signal.reason);
          },
          { once: true },
        );
      });
    }
    if (!this.available) throw new DockerUnavailableError("Cannot reach Docker at /var/run/docker.sock: ENOENT");
  }

  private id(prefix: string) {
    return `${prefix}${String(this.nextId++).padStart(12, "0")}`;
  }

  /** A container InstaticKit did not create, for example another proxy on port 443. */
  addExternalContainer(name: string, options: { labels?: Record<string, string>; publicPorts?: number[] } = {}) {
    this.containers.set(name, {
      id: this.id("ext"),
      name,
      image: "nginx:latest",
      labels: options.labels ?? {},
      env: [],
      spec: {},
      running: true,
      restartCount: 0,
      publicPorts: options.publicPorts ?? [],
      mounts: [],
    });
  }

  addExternalVolume(name: string, labels: Record<string, string> = {}) {
    this.volumes.set(name, { labels, files: new Map() });
  }

  async version(signal?: AbortSignal) {
    await this.enter("version", signal);
    return { Version: "29.5.2", ApiVersion: this.apiVersion, Os: this.os, Arch: this.arch };
  }

  async info(signal?: AbortSignal) {
    await this.enter("info", signal);
    return {
      DockerRootDir: "/definitely/not/mounted",
      OperatingSystem: "Ubuntu 24.04",
      Architecture: this.arch === "amd64" ? "x86_64" : "aarch64",
      NCPU: this.cpus,
    };
  }

  async imagePlatforms(imageRef: string, signal?: AbortSignal) {
    await this.enter(`imagePlatforms:${imageRef}`, signal);
    const platforms = this.platforms[imageRef];
    if (platforms instanceof Error) throw platforms;
    if (!platforms) throw new DockerApiError(404, "manifest unknown");
    return platforms;
  }

  async pullImage(imageRef: string, platform: string, signal?: AbortSignal) {
    await this.enter(`pullImage:${imageRef}:${platform}`, signal);
    const published = this.registry[imageRef];
    if (!published) throw new DockerApiError(404, `manifest for ${imageRef} not found`);
    const image: DockerImage = {
      Id: `sha256:${imageRef.length.toString(16).padStart(64, "0")}`,
      RepoDigests: [published.digest],
      Architecture: published.architecture ?? platform.split("/")[1]!,
      Os: "linux",
    };
    this.images.set(imageRef, image);
    this.images.set(published.digest, image);
  }

  async inspectImage(imageRef: string, signal?: AbortSignal) {
    await this.enter(`inspectImage:${imageRef}`, signal);
    return this.images.get(imageRef) ?? null;
  }

  async listContainers(options: { all: boolean; label?: string }, signal?: AbortSignal): Promise<DockerContainer[]> {
    await this.enter(`listContainers:${options.label ?? "*"}`, signal);
    return [...this.containers.values()]
      .filter((container) => (options.all || container.running) && (!options.label || matches(container.labels, options.label)))
      .map((container) => ({
        Id: container.id,
        Names: [`/${container.name}`],
        State: container.running ? "running" : "exited",
        Labels: container.labels,
        Ports: container.publicPorts.map((port) => ({ PublicPort: port, Type: "tcp" })),
      }));
  }

  async inspectContainer(name: string, signal?: AbortSignal): Promise<DockerContainerDetails | null> {
    await this.enter(`inspectContainer:${name}`, signal);
    const container = this.containers.get(name);
    if (!container) return null;
    return {
      Id: container.id,
      Name: `/${name}`,
      RestartCount: container.restartCount,
      State: {
        Running: container.running,
        Status: container.running ? "running" : "exited",
        ...(container.health ? { Health: { Status: container.health } } : {}),
      },
      Config: { Image: container.image, Labels: container.labels, Env: container.env },
    };
  }

  async createContainer(name: string, spec: Record<string, unknown>, signal?: AbortSignal) {
    await this.enter(`createContainer:${name}`, signal);
    if (this.containers.has(name)) throw new DockerApiError(409, `Conflict. The container name "/${name}" is already in use`);
    const image = String(spec.Image);
    if (!this.images.has(image)) throw new DockerApiError(404, `No such image: ${image}`);
    const host = (spec.HostConfig ?? {}) as {
      NetworkMode?: string;
      Mounts?: { Source: string; Target: string }[];
      PortBindings?: Record<string, { HostPort: string }[]>;
    };
    if (host.NetworkMode && !this.networks.has(host.NetworkMode)) throw new DockerApiError(404, `network ${host.NetworkMode} not found`);
    for (const mount of host.Mounts ?? []) {
      // Like Docker, create a missing named volume on first use.
      if (!this.volumes.has(mount.Source)) this.volumes.set(mount.Source, { labels: {}, files: new Map() });
    }
    const id = this.id("ctr");
    this.containers.set(name, {
      id,
      name,
      image,
      labels: { ...((spec.Labels as Record<string, string>) ?? {}) },
      env: [...((spec.Env as string[]) ?? [])],
      spec,
      running: false,
      restartCount: 0,
      publicPorts: Object.values(host.PortBindings ?? {}).flatMap((bindings) => bindings.map((binding) => Number(binding.HostPort))),
      mounts: (host.Mounts ?? []).map((mount) => ({ source: mount.Source, target: mount.Target })),
    });
    if (host.NetworkMode) this.networks.get(host.NetworkMode)!.containers.add(name);
    return id;
  }

  private mustGet(name: string) {
    const container = this.containers.get(name);
    if (!container) throw new DockerApiError(404, `No such container: ${name}`);
    return container;
  }

  async startContainer(name: string, signal?: AbortSignal) {
    await this.enter(`startContainer:${name}`, signal);
    const container = this.mustGet(name);
    container.running = true;
    this.setStartHealth(container);
  }

  private setStartHealth(container: FakeContainer) {
    if (container.image.includes("instatic")) container.health = this.startHealth;
    if (container.image === POSTGRES_TAG) container.health = this.databaseHealth;
  }

  async stopContainer(name: string, signal?: AbortSignal) {
    await this.enter(`stopContainer:${name}`, signal);
    const container = this.mustGet(name);
    container.running = false;
    container.health = undefined;
  }

  async restartContainer(name: string, signal?: AbortSignal) {
    await this.enter(`restartContainer:${name}`, signal);
    const container = this.mustGet(name);
    container.running = true;
    this.setStartHealth(container);
  }

  async removeContainer(name: string, signal?: AbortSignal) {
    await this.enter(`removeContainer:${name}`, signal);
    this.containers.delete(name);
    for (const network of this.networks.values()) network.containers.delete(name);
  }

  /** Files written into containers, by container then path. */
  readonly containerFiles = new Map<string, Map<string, string>>();
  /** Every exec command line, to check nothing secret is ever passed as an argument. */
  readonly execCommands: string[][] = [];

  async putFile(name: string, directory: string, fileName: string, contents: string, signal?: AbortSignal) {
    await this.enter(`putFile:${name}:${directory}/${fileName}`, signal);
    this.mustGet(name);
    const files = this.containerFiles.get(name) ?? new Map<string, string>();
    files.set(`${directory}/${fileName}`, contents);
    this.containerFiles.set(name, files);
  }

  async exec(name: string, cmd: string[], signal?: AbortSignal) {
    await this.enter(`exec:${name}:${cmd[0]}`, signal);
    this.mustGet(name);
    this.execCommands.push([...cmd]);
    const files = this.containerFiles.get(name);
    if (cmd[0] === "rm") {
      for (const path of cmd.slice(2)) {
        files?.delete(path);
        const inVolume = this.volumePath(name, path);
        inVolume?.files.delete(inVolume.path);
      }
      return { exitCode: 0, output: "" };
    }
    // Instatic's documented snapshot: `bun -e ... VACUUM INTO '<path>'`. Copies cms.db.
    const vacuum = cmd[0] === "bun" ? /VACUUM INTO '([^']+)'/.exec(cmd[2] ?? "") : null;
    if (vacuum) {
      if (this.execExitCode !== 0) return { exitCode: this.execExitCode, output: "SQLiteError: database is locked" };
      const source = this.volumePath(name, "/app/data/cms.db");
      const target = this.volumePath(name, vacuum[1]!);
      if (!source || !target) return { exitCode: 1, output: "no data volume" };
      if (target.files.has(target.path)) return { exitCode: 1, output: "SQLiteError: output file already exists" };
      target.files.set(target.path, source.files.get(source.path) ?? "");
      return { exitCode: 0, output: "" };
    }
    const fileIndex = cmd.indexOf("--post-file");
    if (this.execExitCode === 0 && fileIndex >= 0) {
      const contents = files?.get(cmd[fileIndex + 1]!);
      if (contents === undefined) return { exitCode: 1, output: "wget: can't open file" };
      this.edgeConfigs.push(JSON.parse(contents));
    }
    return { exitCode: this.execExitCode, output: this.execExitCode === 0 ? "" : "wget: server returned error: HTTP/1.1 400 Bad Request" };
  }

  /** The volume a container path lives in, and the path within it. */
  private volumePath(container: string, path: string) {
    const mount = this.containers.get(container)?.mounts.find((candidate) => path.startsWith(`${candidate.target}/`));
    const volume = mount ? this.volumes.get(mount.source) : undefined;
    return mount && volume ? { files: volume.files, path: path.slice(mount.target.length + 1) } : null;
  }

  /** Every helper container run, for policy checks. */
  readonly helperRuns: { name: string; spec: Record<string, any> }[] = [];
  /** Forces the next helper runs' outcome, to simulate failures. */
  helperOutcome: { exitCode: number; output: string } | null = null;

  /**
   * Models the agent's three fixed helper scripts on volume file maps: archive
   * (snapshot + uploads into backups), restore (digest check, then replace), and
   * remove. Archives are JSON standing in for tar.gz files.
   */
  async runToCompletion(name: string, spec: Record<string, any>, signal?: AbortSignal) {
    await this.enter(`runToCompletion:${name}`, signal);
    if (!this.images.has(String(spec.Image))) throw new DockerApiError(404, `No such image: ${spec.Image}`);
    this.helperRuns.push({ name, spec });
    if (this.helperOutcome) return this.helperOutcome;
    const env = Object.fromEntries((spec.Env as string[]).map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)]));
    const at = (target: string) => {
      const mount = (spec.HostConfig.Mounts as { Source: string; Target: string }[]).find((candidate) => candidate.Target === target);
      const volume = mount ? this.volumes.get(mount.Source) : undefined;
      if (mount && !volume) throw new DockerApiError(404, `No such volume: ${mount.Source}`);
      return volume?.files;
    };
    const script = String(spec.Cmd[0]);
    const file = `${env.BACKUP_ID}.tar.gz`;
    const stage = `.instatickit-stage-${env.BACKUP_ID}/database.sql`;
    // Postgres helpers reach the database over the site's network, with its password.
    const database = () => {
      const container = this.containers.get(env.PGHOST ?? "");
      if (!container?.running || !this.networks.get(spec.HostConfig.NetworkMode)?.containers.has(container.name)) return null;
      if (!container.env.includes(`POSTGRES_PASSWORD=${env.PGPASSWORD}`)) return null;
      const mount = container.mounts.find((candidate) => candidate.target === "/var/lib/postgresql/data");
      return mount ? this.volumes.get(mount.source)!.files : null;
    };
    if (script.includes("pg_dump")) {
      const files = database();
      if (!files) return { exitCode: 5, output: "pg_dump: error: connection to server failed\npg_dump failed." };
      at("/backups")!.set(stage, files.get(FAKE_DATABASE_FILE) ?? "");
      return { exitCode: 0, output: "dumped\n" };
    }
    if (script.includes("database.sql -C /src uploads")) {
      const backups = at("/backups")!;
      const dump = backups.get(stage);
      backups.delete(stage);
      if (dump === undefined) return { exitCode: 5, output: "The database dump is missing." };
      const archive = JSON.stringify({ sql: dump, uploads: [...at("/src/uploads")!.entries()] });
      backups.set(file, archive);
      return { exitCode: 0, output: `size=${archive.length}\nsha256=${createHash("sha256").update(archive).digest("hex")}\n` };
    }
    const readArchive = () => {
      const archive = at("/backups")!.get(file);
      if (archive === undefined) return { error: { exitCode: 3, output: "The backup archive is missing from this server." } };
      if (createHash("sha256").update(archive).digest("hex") !== env.BACKUP_SHA256) {
        return { error: { exitCode: 4, output: "The backup archive does not match its recorded checksum." } };
      }
      return { parsed: JSON.parse(archive) as { sql?: string; db?: string; uploads: [string, string][] } };
    };
    if (script.includes("instatickit_restore")) {
      const read = readArchive();
      if (read.error) return read.error;
      if (read.parsed!.sql === undefined) return { exitCode: 4, output: "The backup archive has no Postgres database." };
      const files = database();
      if (!files) return { exitCode: 2, output: "psql: error: connection to server failed" };
      files.set(FAKE_DATABASE_FILE, read.parsed!.sql);
      return { exitCode: 0, output: "restored\n" };
    }
    if (script.includes("--no-overwrite-dir")) {
      const read = readArchive();
      if (read.error) return read.error;
      const uploads = at("/dst/uploads")!;
      uploads.clear();
      for (const [path, contents] of read.parsed!.uploads) uploads.set(path, contents);
      return { exitCode: 0, output: "restored\n" };
    }
    if (script.includes("tar -czf")) {
      const data = at("/src/data")!;
      const uploads = at("/src/uploads")!;
      const snapshot = data.get(`.instatickit-snapshot-${env.BACKUP_ID}.db`);
      if (snapshot === undefined) return { exitCode: 2, output: "tar: .instatickit-snapshot: Cannot stat: No such file or directory" };
      const archive = JSON.stringify({ db: snapshot, uploads: [...uploads.entries()] });
      at("/backups")!.set(file, archive);
      return { exitCode: 0, output: `size=${archive.length}\nsha256=${createHash("sha256").update(archive).digest("hex")}\n` };
    }
    if (script.includes("tar -xzf")) {
      const archive = at("/backups")!.get(file);
      if (archive === undefined) return { exitCode: 3, output: "The backup archive is missing from this server." };
      if (createHash("sha256").update(archive).digest("hex") !== env.BACKUP_SHA256) {
        return { exitCode: 4, output: "The backup archive does not match its recorded checksum." };
      }
      const parsed = JSON.parse(archive) as { db: string; uploads: [string, string][] };
      const data = at("/dst/data")!;
      for (const sidecar of ["cms.db-wal", "cms.db-shm"]) data.delete(sidecar);
      data.set("cms.db", parsed.db);
      const uploads = at("/dst/uploads")!;
      uploads.clear();
      for (const [path, contents] of parsed.uploads) uploads.set(path, contents);
      return { exitCode: 0, output: "restored\n" };
    }
    if (script.includes("removed=yes")) {
      return { exitCode: 0, output: at("/backups")!.delete(file) ? "removed=yes\n" : "removed=no\n" };
    }
    return { exitCode: 127, output: "unknown helper script" };
  }

  async listVolumes(label: string, signal?: AbortSignal): Promise<DockerVolume[]> {
    await this.enter(`listVolumes:${label}`, signal);
    return [...this.volumes.entries()]
      .filter(([, volume]) => matches(volume.labels, label))
      .map(([name, volume]) => ({ Name: name, Labels: volume.labels }));
  }

  async inspectVolume(name: string, signal?: AbortSignal) {
    await this.enter(`inspectVolume:${name}`, signal);
    const volume = this.volumes.get(name);
    return volume ? { Name: name, Labels: volume.labels } : null;
  }

  async createVolume(name: string, labels: Record<string, string>, signal?: AbortSignal) {
    await this.enter(`createVolume:${name}`, signal);
    if (!this.volumes.has(name)) this.volumes.set(name, { labels: { ...labels }, files: new Map() });
  }

  async removeVolume(name: string, signal?: AbortSignal) {
    await this.enter(`removeVolume:${name}`, signal);
    const inUse = [...this.containers.values()].some((container) => container.mounts.some((mount) => mount.source === name));
    if (inUse) throw new DockerApiError(409, `remove ${name}: volume is in use`);
    this.volumes.delete(name);
  }

  async listNetworks(label: string, signal?: AbortSignal) {
    await this.enter(`listNetworks:${label}`, signal);
    return [...this.networks.entries()]
      .filter(([, network]) => matches(network.labels, label))
      .map(([name, network]) => ({ Id: network.id, Name: name, Labels: network.labels }));
  }

  async inspectNetwork(name: string, signal?: AbortSignal): Promise<DockerNetworkDetails | null> {
    await this.enter(`inspectNetwork:${name}`, signal);
    const network = this.networks.get(name);
    if (!network) return null;
    return {
      Id: network.id,
      Name: name,
      Labels: network.labels,
      IPAM: { Config: [{ Subnet: network.subnet }] },
      Containers: Object.fromEntries([...network.containers].map((container) => [this.containers.get(container)?.id ?? container, { Name: container }])),
    };
  }

  async createNetwork(name: string, labels: Record<string, string>, signal?: AbortSignal) {
    await this.enter(`createNetwork:${name}`, signal);
    if (this.networks.has(name)) throw new DockerApiError(409, `network with name ${name} already exists`);
    this.networks.set(name, { id: this.id("net"), labels: { ...labels }, subnet: `172.${20 + this.networks.size}.0.0/16`, containers: new Set() });
  }

  async removeNetwork(name: string, signal?: AbortSignal) {
    await this.enter(`removeNetwork:${name}`, signal);
    const network = this.networks.get(name);
    if (network && network.containers.size > 0) throw new DockerApiError(403, `network ${name} has active endpoints`);
    this.networks.delete(name);
  }

  async connectNetwork(network: string, container: string, signal?: AbortSignal) {
    await this.enter(`connectNetwork:${network}:${container}`, signal);
    const target = this.networks.get(network);
    if (!target) throw new DockerApiError(404, `network ${network} not found`);
    this.mustGet(container);
    target.containers.add(container);
  }

  async disconnectNetwork(network: string, container: string, signal?: AbortSignal) {
    await this.enter(`disconnectNetwork:${network}:${container}`, signal);
    const found = this.networks.get(network);
    if (!found) throw new DockerApiError(404, `network ${network} not found`);
    // Docker 29 answers 500, not 404, for a container that is not on the network.
    if (!found.containers.has(container)) throw new DockerApiError(500, `container ${container} is not connected to the network ${network}`);
    found.containers.delete(container);
  }

  /**
   * Stands in for an HTTP request to the edge proxy's probe listener: follows
   * the most recently loaded Caddy configuration to the upstream container.
   */
  /**
   * Stands in for a TLS handshake with the edge: a hostname the latest Caddy
   * configuration routes gets a certificate from the configured issuer.
   */
  certificateCheck = async (_address: string, hostname: string) => {
    const config = this.edgeConfigs.at(-1) as any;
    const hosts = ((config?.apps.http.servers.edge.routes ?? []) as any[]).flatMap((route) => route.match?.[0]?.host ?? []);
    if (!hosts.includes(hostname)) {
      return { served: false, trusted: false, issuer: null, notAfter: null, error: "No certificate served yet: tlsv1 alert internal error" };
    }
    const internal = config.apps.tls.automation.policies[0].issuers[0].module === "internal";
    return {
      served: true,
      trusted: !internal,
      issuer: internal ? "Caddy Local Authority" : "Let's Encrypt",
      notAfter: new Date(Date.now() + 90 * 86_400_000).toISOString(),
      error: internal ? "unable to verify the first certificate" : null,
    };
  };

  probeFetch = async (_url: string, init: RequestInit): Promise<Response> => {
    const host = new Headers(init.headers).get("host");
    const config = this.edgeConfigs.at(-1) as
      | { apps: { http: { servers: { probe: { routes: { match?: { host: string[] }[]; handle: { upstreams?: { dial: string }[] }[] }[] } } } } }
      | undefined;
    const route = config?.apps.http.servers.probe.routes.find((candidate) => candidate.match?.[0]?.host.includes(host ?? ""));
    const dial = route?.handle[0]?.upstreams?.[0]?.dial;
    if (!dial) return new Response(null, { status: 404 });
    const container = this.containers.get(dial.split(":")[0]!);
    const edge = this.containers.get("instatickit-edge");
    const reachable = container && edge && [...this.networks.values()].some((network) => network.containers.has(container.name) && network.containers.has("instatickit-edge"));
    if (!edge?.running || !reachable || !container.running) return new Response("bad gateway", { status: 502 });
    return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
  };

  /** A file in a volume, as a test fixture for persistence. */
  writeFile(volume: string, path: string, contents: string) {
    this.volumes.get(volume)!.files.set(path, contents);
  }

  readFile(volume: string, path: string) {
    return this.volumes.get(volume)?.files.get(path);
  }

  envOf(container: string): Record<string, string> {
    return Object.fromEntries(
      (this.containers.get(container)?.env ?? []).map((entry) => {
        const index = entry.indexOf("=");
        return [entry.slice(0, index), entry.slice(index + 1)];
      }),
    );
  }
}

function matches(labels: Record<string, string>, filter: string) {
  const [key, value] = filter.split("=");
  return labels[key!] === value;
}

export const managed = MANAGED_LABELS;
