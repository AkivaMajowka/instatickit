import { MANAGED_LABELS } from "@instatickit/agent-protocol";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DockerApi } from "./docker";
import { PolicyViolation, assertManaged, instanceResourceNames } from "./policy";

/**
 * The edge proxy: one Caddy container per host that terminates TLS and routes
 * each site's hostname to its container over that site's private network.
 * Its image is fixed here, not chosen by InstaticKit. It keeps serving with its
 * last configuration when InstaticKit or the agent is down (`caddy run --resume`).
 */
export const EDGE_IMAGE = "caddy:2.10.2-alpine";
export const EDGE_CONTAINER = "instatickit-edge";
export const EDGE_NETWORK = "instatickit-edge";
const EDGE_VOLUMES = { data: "instatickit-edge-data", config: "instatickit-edge-config" } as const;
/** HTTP-only listener for health probes, published on the host's loopback only. */
const PROBE_PORT = 8099;

export const CLAIM_COOKIE = "__instatickit_claim";
const CONFIG_FILE = "instatickit-config.json";
export const CLAIM_PATH = "/__instatickit/claim";

export type TlsSettings = { mode: "acme"; email?: string } | { mode: "internal" };

/** `aliases` are the site's custom domains. Optional: route tables saved before custom domains have none. */
export type EdgeRoute = { hostname: string; aliases?: string[]; upstream: string; gateToken: string | null };

const routeHosts = (route: EdgeRoute) => [route.hostname, ...(route.aliases ?? [])];

/** `instaticKitAliases`: domains routed to InstaticKit besides its install hostname. Absent in older route tables. */
export type EdgeState = { tls: TlsSettings | null; routes: Record<string, EdgeRoute>; instaticKitAliases?: string[] };

/**
 * InstaticKit's own route on the host that runs it. Configured on the host (the
 * agent's environment), never by a command, and its hostname is reserved: no
 * site can be routed to it. InstaticKit can add domains next to it
 * (`set_instatickit_aliases`), but never remove or change this one: it stays the way back in.
 */
export type StaticRoute = {
  hostname: string;
  /** Where Caddy reaches InstaticKit, for example `app:8080`. */
  upstream: string;
  /** The Docker network InstaticKit is on; the edge proxy joins it. */
  network: string;
};

export type EdgeSettings = {
  httpPort: number;
  httpsPort: number;
  probeHostPort: number;
  /** Where the agent reaches the probe listener: the published loopback port, or `instatickit-edge:8099` from a container. */
  probeAddress: string;
  staticRoute?: StaticRoute;
  /** When the agent itself runs in a container: its name, so it can join the edge network to reach the probe listener. */
  selfContainer?: string;
  /** Where the agent reaches the HTTPS listener to check certificates. Derived from the probe address when unset. */
  tlsAddress?: string;
};

/**
 * The HTTPS listener as the agent sees it: the published port on loopback when
 * the agent runs on the host, or the proxy's own port 443 across the edge network.
 */
export function edgeTlsAddress(settings: EdgeSettings): string {
  if (settings.tlsAddress) return settings.tlsAddress;
  const host = settings.probeAddress.slice(0, settings.probeAddress.lastIndexOf(":"));
  return host === "127.0.0.1" || host === "localhost" ? `127.0.0.1:${settings.httpsPort}` : `${host}:443`;
}

export const DEFAULT_EDGE_SETTINGS: EdgeSettings = {
  httpPort: 80,
  httpsPort: 443,
  probeHostPort: PROBE_PORT,
  probeAddress: `127.0.0.1:${PROBE_PORT}`,
};

const edgeLabels = (role: string) => ({ [MANAGED_LABELS.managed]: "true", [MANAGED_LABELS.role]: role });

/**
 * Caddy answers requests that match no route with an empty 200. Without this,
 * a probe for a hostname that was never routed would look healthy.
 */
const NOT_FOUND_ROUTE = { handle: [{ handler: "static_response", status_code: 404 }] };

const GATED_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Being set up</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;color:#222}</style></head>
<body><h1>This site is being set up</h1><p>If you own it, open it from InstaticKit to finish setting it up.</p></body></html>`;

/** Persists the route table in the agent's state directory. */
export class EdgeStateStore {
  private constructor(
    private readonly path: string | null,
    private state: EdgeState,
  ) {}

  static inMemory(): EdgeStateStore {
    return new EdgeStateStore(null, { tls: null, routes: {} });
  }

  static async open(dir: string): Promise<EdgeStateStore> {
    const path = join(dir, "edge.json");
    try {
      const state = JSON.parse(await readFile(path, "utf8")) as EdgeState & { studioAliases?: string[] };
      // Route tables saved before the rename to InstaticKit call the aliases `studioAliases`.
      if (state.studioAliases && !state.instaticKitAliases) state.instaticKitAliases = state.studioAliases;
      delete state.studioAliases;
      return new EdgeStateStore(path, state);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return new EdgeStateStore(path, { tls: null, routes: {} });
    }
  }

  get(): EdgeState {
    return structuredClone(this.state);
  }

  async update(change: (state: EdgeState) => void): Promise<EdgeState> {
    const next = this.get();
    change(next);
    this.state = next;
    if (this.path) {
      await mkdir(join(this.path, ".."), { recursive: true, mode: 0o700 });
      const temp = `${this.path}.${process.pid}.tmp`;
      // Holds claim tokens, so it is as private as the agent key.
      await writeFile(temp, JSON.stringify(next, null, 2), { mode: 0o600 });
      await rename(temp, this.path);
    }
    return this.get();
  }
}

function gateRoutes(token: string) {
  return [
    {
      match: [{ path: [CLAIM_PATH], query: { token: [token] } }],
      handle: [
        {
          handler: "static_response",
          status_code: 302,
          headers: {
            Location: ["/admin"],
            "Set-Cookie": [`${CLAIM_COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=2592000`],
          },
        },
      ],
    },
    {
      match: [{ not: [{ header_regexp: { Cookie: { pattern: `(^|;\\s*)${CLAIM_COOKIE}=${token}(;|$)` } } }] }],
      handle: [
        {
          handler: "static_response",
          status_code: 403,
          headers: { "Content-Type": ["text/html; charset=utf-8"], "Cache-Control": ["no-store"] },
          body: GATED_PAGE,
        },
      ],
    },
  ];
}

/** The whole Caddy configuration, regenerated from the route table on every change. */
export function buildCaddyConfig(state: EdgeState, staticRoute?: StaticRoute) {
  const routes = Object.values(state.routes).sort((a, b) => a.hostname.localeCompare(b.hostname));
  const instaticKitRoutes = staticRoute
    ? [
        {
          match: [{ host: [staticRoute.hostname, ...(state.instaticKitAliases ?? []).filter((alias) => alias !== staticRoute.hostname)] }],
          terminal: true,
          handle: [{ handler: "reverse_proxy", upstreams: [{ dial: staticRoute.upstream }] }],
        },
      ]
    : [];
  const tls = state.tls ?? { mode: "acme" as const };

  for (const route of routes) {
    if (route.gateToken !== null && !/^[A-Za-z0-9_-]{16,128}$/.test(route.gateToken)) {
      throw new PolicyViolation("Claim tokens must be 16-128 URL-safe characters");
    }
  }

  return {
    // Bound to Caddy's own IPv4 loopback (busybox wget resolves "localhost" to ::1 first).
    // Other containers, including sites, cannot reach it.
    admin: { listen: "127.0.0.1:2019" },
    apps: {
      http: {
        servers: {
          edge: {
            listen: [":443"],
            routes: [
              ...instaticKitRoutes,
              ...routes.map((route) => ({
                match: [{ host: routeHosts(route) }],
                terminal: true,
                handle: [
                  {
                    handler: "subroute",
                    routes: [
                      ...(route.gateToken ? gateRoutes(route.gateToken) : []),
                      { handle: [{ handler: "reverse_proxy", upstreams: [{ dial: route.upstream }] }] },
                    ],
                  },
                ],
              })),
              NOT_FOUND_ROUTE,
            ],
          },
          probe: {
            listen: [`:${PROBE_PORT}`],
            automatic_https: { disable: true },
            routes: [
              ...routes.map((route) => ({
                match: [{ host: routeHosts(route), path: ["/health"] }],
                terminal: true,
                handle: [{ handler: "reverse_proxy", upstreams: [{ dial: route.upstream }] }],
              })),
              NOT_FOUND_ROUTE,
            ],
          },
        },
      },
      tls: {
        automation: {
          policies: [
            tls.mode === "internal"
              ? { issuers: [{ module: "internal" }] }
              : { issuers: [{ module: "acme", ...(tls.email ? { email: tls.email } : {}) }] },
          ],
        },
      },
    },
  };
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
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

export class EdgeController {
  constructor(
    private readonly docker: DockerApi,
    private readonly store: EdgeStateStore,
    readonly settings: EdgeSettings = DEFAULT_EDGE_SETTINGS,
    /** Caddy needs a moment after (re)start before its admin API answers. */
    private readonly retry: { attempts: number; delayMs: number } = { attempts: 20, delayMs: 500 },
  ) {}

  /** Creates or starts the edge proxy and loads the current routes. */
  async ensure(tls: TlsSettings, platform: string, signal?: AbortSignal): Promise<{ containerId: string; created: boolean }> {
    await this.store.update((state) => {
      state.tls = tls;
    });

    if (!(await this.docker.inspectImage(EDGE_IMAGE, signal))) await this.docker.pullImage(EDGE_IMAGE, platform, signal);

    const network = await this.docker.inspectNetwork(EDGE_NETWORK, signal);
    if (network) assertManaged("network", EDGE_NETWORK, network.Labels);
    else await this.docker.createNetwork(EDGE_NETWORK, edgeLabels("edge"), signal);
    // A containerized agent joins the edge network to reach the probe listener by name.
    if (this.settings.selfContainer) await this.attach(EDGE_NETWORK, this.settings.selfContainer, signal);

    for (const volume of Object.values(EDGE_VOLUMES)) {
      const existing = await this.docker.inspectVolume(volume, signal);
      if (existing) assertManaged("volume", volume, existing.Labels);
      else await this.docker.createVolume(volume, edgeLabels("edge"), signal);
    }

    let created = false;
    let container = await this.docker.inspectContainer(EDGE_CONTAINER, signal);
    if (container) {
      assertManaged("container", EDGE_CONTAINER, container.Config.Labels);
    } else {
      const { httpPort, httpsPort, probeHostPort } = this.settings;
      await this.docker.createContainer(
        EDGE_CONTAINER,
        {
          Image: EDGE_IMAGE,
          Cmd: ["caddy", "run", "--resume"],
          Labels: edgeLabels("edge"),
          ExposedPorts: { "80/tcp": {}, "443/tcp": {}, "443/udp": {}, [`${PROBE_PORT}/tcp`]: {} },
          HostConfig: {
            PortBindings: {
              "80/tcp": [{ HostPort: String(httpPort) }],
              "443/tcp": [{ HostPort: String(httpsPort) }],
              "443/udp": [{ HostPort: String(httpsPort) }],
              [`${PROBE_PORT}/tcp`]: [{ HostIp: "127.0.0.1", HostPort: String(probeHostPort) }],
            },
            Mounts: [
              { Type: "volume", Source: EDGE_VOLUMES.data, Target: "/data" },
              { Type: "volume", Source: EDGE_VOLUMES.config, Target: "/config" },
            ],
            RestartPolicy: { Name: "unless-stopped" },
            NetworkMode: EDGE_NETWORK,
            CapDrop: ["ALL"],
            CapAdd: ["NET_BIND_SERVICE"],
            SecurityOpt: ["no-new-privileges:true"],
            LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } },
          },
        },
        signal,
      );
      created = true;
      container = await this.docker.inspectContainer(EDGE_CONTAINER, signal);
    }
    if (!container?.State.Running) await this.docker.startContainer(EDGE_CONTAINER, signal);
    // On InstaticKit's own server, the proxy joins InstaticKit's network to reach it.
    if (this.settings.staticRoute) await this.attach(this.settings.staticRoute.network, EDGE_CONTAINER, signal);

    await this.apply(signal);
    return { containerId: container!.Id, created };
  }

  /** Connects a container to a network unless it is already a member. */
  private async attach(network: string, container: string, signal?: AbortSignal) {
    const details = await this.docker.inspectNetwork(network, signal);
    if (!details) throw new PolicyViolation(`Network ${network} does not exist`);
    const attached = Object.values(details.Containers ?? {}).some((member) => member.Name === container);
    if (!attached) await this.docker.connectNetwork(network, container, signal);
  }

  async setRoute(
    instanceId: string,
    route: { hostname: string; aliases?: string[]; port: number; gateToken: string | null },
    signal?: AbortSignal,
  ) {
    const names = instanceResourceNames(instanceId);
    const aliases = [...new Set(route.aliases ?? [])].filter((alias) => alias !== route.hostname);
    for (const hostname of [route.hostname, ...aliases]) {
      if (this.instaticKitHostnames().includes(hostname)) {
        throw new PolicyViolation(`${hostname} is InstaticKit's own hostname and cannot be routed to a site`);
      }
      const clash = Object.entries(this.store.get().routes).find(
        ([otherId, other]) => otherId !== instanceId && routeHosts(other).includes(hostname),
      );
      if (clash) throw new PolicyViolation(`${hostname} is already routed to another instance on this host`);
    }

    await this.connect(names.network, signal);
    await this.store.update((state) => {
      state.routes[instanceId] = {
        hostname: route.hostname,
        ...(aliases.length ? { aliases } : {}),
        upstream: `${names.container}:${route.port}`,
        gateToken: route.gateToken,
      };
    });
    await this.apply(signal);
  }

  /** InstaticKit's install hostname and the domains added next to it. Empty on servers that don't run it. */
  instaticKitHostnames(): string[] {
    const route = this.settings.staticRoute;
    return route ? [route.hostname, ...(this.store.get().instaticKitAliases ?? [])] : [];
  }

  /** Replaces the domains routed to InstaticKit besides its install hostname. */
  async setStudioAliases(aliases: string[], signal?: AbortSignal) {
    const route = this.settings.staticRoute;
    if (!route) throw new PolicyViolation("InstaticKit doesn't run on this server (INSTATICKIT_HOSTNAME isn't set), so it has no route here");
    const unique = [...new Set(aliases)].filter((alias) => alias !== route.hostname);
    for (const hostname of unique) {
      if (Object.values(this.store.get().routes).some((other) => routeHosts(other).includes(hostname))) {
        throw new PolicyViolation(`${hostname} is already routed to a site on this server`);
      }
    }
    await this.store.update((state) => {
      if (unique.length) state.instaticKitAliases = unique;
      else delete state.instaticKitAliases;
    });
    await this.apply(signal);
    return { hostname: route.hostname, aliases: unique };
  }

  /** Returns whether a route existed. */
  async removeRoute(instanceId: string, signal?: AbortSignal): Promise<boolean> {
    const existed = instanceId in this.store.get().routes;
    if (existed) {
      await this.store.update((state) => {
        delete state.routes[instanceId];
      });
      await this.apply(signal);
    }
    // Detach only if attached: a recreated edge proxy was never on older sites' networks,
    // and Docker reports "not connected" as a server error.
    const network = await this.docker.inspectNetwork(instanceResourceNames(instanceId).network, signal);
    if (network && Object.values(network.Containers ?? {}).some((container) => container.Name === EDGE_CONTAINER)) {
      await this.docker.disconnectNetwork(network.Name, EDGE_CONTAINER, signal);
    }
    return existed;
  }

  private async connect(network: string, signal?: AbortSignal) {
    const details = await this.docker.inspectNetwork(network, signal);
    if (!details) throw new PolicyViolation(`Network ${network} does not exist`);
    assertManaged("network", network, details.Labels);
    const attached = Object.values(details.Containers ?? {}).some((container) => container.Name === EDGE_CONTAINER);
    if (!attached) await this.docker.connectNetwork(network, EDGE_CONTAINER, signal);
  }

  /**
   * Loads the full configuration through Caddy's loopback-only admin API.
   * The configuration holds claim tokens, so it is copied into the container
   * as a private file and posted from there: process arguments are readable
   * by any user on the host, file contents in the container are not.
   */
  async apply(signal?: AbortSignal) {
    const config = JSON.stringify(buildCaddyConfig(this.store.get(), this.settings.staticRoute));
    await this.docker.putFile(EDGE_CONTAINER, "/tmp", CONFIG_FILE, config, signal);
    try {
      let last = "";
      for (let attempt = 0; attempt < this.retry.attempts; attempt++) {
        if (attempt > 0) await abortableSleep(this.retry.delayMs, signal);
        const result = await this.docker.exec(
          EDGE_CONTAINER,
          ["wget", "-q", "-O", "-", "--header", "Content-Type: application/json", "--post-file", `/tmp/${CONFIG_FILE}`, "http://127.0.0.1:2019/load"],
          signal,
        );
        if (result.exitCode === 0) return;
        last = result.output.trim();
      }
      throw new Error(`The edge proxy rejected its configuration: ${last || "no response from the admin API"}`);
    } finally {
      await this.docker.exec(EDGE_CONTAINER, ["rm", "-f", `/tmp/${CONFIG_FILE}`]).catch(() => {});
    }
  }
}
