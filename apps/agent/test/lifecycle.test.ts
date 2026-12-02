import { describe, expect, test } from "bun:test";
import type { ClaimedCommand, CommandResultRequest } from "@instatickit/agent-protocol";
import { singleFileTar } from "../src/docker";
import { CLAIM_COOKIE, DEFAULT_EDGE_SETTINGS, EdgeController, EdgeStateStore, buildCaddyConfig, edgeTlsAddress } from "../src/edge";
import { executeCommand, factsOptions, type ExecutorDeps } from "../src/executor";
import { collectFacts } from "../src/inspect";
import { managedLabels } from "../src/policy";
import { FakeDocker, INSTATIC_DIGEST, INSTATIC_NEXT_DIGEST, INSTATIC_TAG, POSTGRES_TAG } from "./fake-docker";
import { deps } from "./helpers";

const A = "0b6f8f9e-3c1a-4d2b-9e8f-7a6b5c4d3e2f";
const B = "1c7a9a0f-4d2b-4e3c-8f90-8b7c6d5e4f30";
const KEY_A = "a2V5LWZvci1pbnN0YW5jZS1hLXRoaXJ0eS10d28tYnl0ZXM=";
const KEY_B = "a2V5LWZvci1pbnN0YW5jZS1iLXRoaXJ0eS10d28tYnl0ZXM=";
const CLAIM_A = "claim-token-for-instance-a-0123456789";

let seq = 0;
async function run(
  d: ExecutorDeps,
  type: string,
  payload: Record<string, unknown>,
  secrets: ClaimedCommand["secrets"] = {},
): Promise<CommandResultRequest> {
  return executeCommand({ id: crypto.randomUUID(), attempt: 1, type, payload, timeoutMs: 10_000, secrets: { ...secrets }, ...{ seq: seq++ } } as ClaimedCommand, d);
}

async function ok(d: ExecutorDeps, type: string, payload: Record<string, unknown>, secrets: ClaimedCommand["secrets"] = {}) {
  const result = await run(d, type, payload, secrets);
  if (result.status !== "succeeded") throw new Error(`${type} failed: ${JSON.stringify(result.error)}`);
  return result.result as Record<string, any>;
}

function containerPayload(instanceId: string, imageRef = INSTATIC_DIGEST) {
  return {
    instanceId,
    imageRef,
    port: 3001,
    mounts: [
      { role: "data", path: "/app/data" },
      { role: "uploads", path: "/app/uploads" },
    ],
    env: {
      PORT: "3001",
      DATABASE_URL: "sqlite:/app/data/cms.db",
      UPLOADS_DIR: "/app/uploads",
      STATIC_DIR: "/app/dist",
      INSTATIC_SECRET_KEY: { secret: "INSTATIC_SECRET_KEY" },
      PUBLIC_ORIGIN: `https://${instanceId.slice(0, 8)}.sites.test`,
    },
  };
}

/** The sequence the worker's provisioning operation sends. */
async function provision(d: ExecutorDeps, instanceId: string, key: string, gate: string | null) {
  await ok(d, "ensure_edge_proxy", { tls: { mode: "internal" } });
  const pulled = await ok(d, "pull_image", { imageRef: INSTATIC_TAG });
  const network = await ok(d, "ensure_instance_network", { instanceId });
  await ok(d, "ensure_instance_volumes", { instanceId, roles: ["data", "uploads"] });
  const container = await ok(d, "ensure_instance_container", containerPayload(instanceId, pulled.digestRef), { INSTATIC_SECRET_KEY: key });
  const hostname = `${instanceId.slice(0, 8)}.sites.test`;
  await ok(
    d,
    "set_instance_route",
    { instanceId, hostname, port: 3001, gate: gate ? { secret: "CLAIM_TOKEN" } : null },
    gate ? { CLAIM_TOKEN: gate } : {},
  );
  const probe = await ok(d, "probe_instance", { instanceId, hostname, waitUntilHealthyMs: 1000 });
  return { pulled, network, container, probe, hostname };
}

const edgeServer = (docker: FakeDocker) => (docker.edgeConfigs.at(-1) as any).apps.http.servers.edge;

describe("provisioning", () => {
  test("builds a healthy, routed, gated instance", async () => {
    const docker = new FakeDocker();
    const d = deps(docker);
    const { pulled, network, container, probe } = await provision(d, A, KEY_A, CLAIM_A);

    expect(pulled.digestRef).toBe(INSTATIC_DIGEST);
    expect(network.subnet).toMatch(/^172\.\d+\.0\.0\/16$/);
    expect(container.action).toBe("created");
    expect(probe).toMatchObject({ healthy: true, container: { running: true, health: "healthy" }, routed: { ok: true } });
    expect(docker.containers.get("instatickit-edge")?.running).toBe(true);
    expect(docker.networks.get(`instatickit-${A}-net`)?.containers.has("instatickit-edge")).toBe(true);
  });

  test("the container is locked down by the agent, whatever InstaticKit sends", async () => {
    const docker = new FakeDocker();
    await provision(deps(docker), A, KEY_A, null);
    const { spec } = docker.containers.get(`instatickit-${A}-app`)!;
    const host = spec.HostConfig as Record<string, any>;

    expect(spec.Image).toBe(INSTATIC_DIGEST);
    expect(host.Binds).toBeUndefined();
    expect(host.PortBindings).toBeUndefined();
    expect(host.Privileged).toBeUndefined();
    expect(host.CapDrop).toEqual(["ALL"]);
    expect(host.SecurityOpt).toEqual(["no-new-privileges:true"]);
    expect(host.NanoCpus).toBe(2_000_000_000);
    expect(host.Memory).toBe(1024 * 1024 * 1024);
    expect(host.NetworkMode).toBe(`instatickit-${A}-net`);
    expect(host.Mounts.map((mount: any) => [mount.Type, mount.Source, mount.Target])).toEqual([
      ["volume", `instatickit-${A}-data`, "/app/data"],
      ["volume", `instatickit-${A}-uploads`, "/app/uploads"],
    ]);
    expect(docker.envOf(`instatickit-${A}-app`).INSTATIC_SECRET_KEY).toBe(KEY_A);
  });

  test("the CPU limit is capped at the host's core count", async () => {
    const docker = new FakeDocker();
    docker.cpus = 1;
    await provision(deps(docker), A, KEY_A, null);
    const host = docker.containers.get(`instatickit-${A}-app`)!.spec.HostConfig as Record<string, any>;
    expect(host.NanoCpus).toBe(1_000_000_000);
  });

  test("two instances are isolated from each other", async () => {
    const docker = new FakeDocker();
    const d = deps(docker);
    await provision(d, A, KEY_A, null);
    await provision(d, B, KEY_B, null);

    const netA = docker.networks.get(`instatickit-${A}-net`)!;
    const netB = docker.networks.get(`instatickit-${B}-net`)!;
    expect([...netA.containers].sort()).toEqual([`instatickit-${A}-app`, "instatickit-edge"].sort());
    expect([...netB.containers].sort()).toEqual([`instatickit-${B}-app`, "instatickit-edge"].sort());
    expect(netA.subnet).not.toBe(netB.subnet);
    expect(docker.envOf(`instatickit-${A}-app`).INSTATIC_SECRET_KEY).not.toBe(docker.envOf(`instatickit-${B}-app`).INSTATIC_SECRET_KEY);
    const mountsA = docker.containers.get(`instatickit-${A}-app`)!.mounts.map((mount) => mount.source);
    expect(mountsA.every((source) => source.includes(A))).toBe(true);
    expect(edgeServer(docker).routes).toHaveLength(3); // two sites and the 404 catch-all
  });

  test("an image built for another architecture is refused", async () => {
    const docker = new FakeDocker();
    docker.registry[INSTATIC_TAG] = { digest: INSTATIC_DIGEST, architecture: "arm64" };
    const result = await run(deps(docker), "pull_image", { imageRef: INSTATIC_TAG });
    expect(result).toMatchObject({ status: "failed", error: { code: "POLICY_VIOLATION" } });
  });

  test("a container cannot use a volume that belongs to another instance", async () => {
    const docker = new FakeDocker();
    const d = deps(docker);
    await ok(d, "pull_image", { imageRef: INSTATIC_TAG });
    await ok(d, "ensure_instance_network", { instanceId: A });
    docker.addExternalVolume(`instatickit-${A}-data`, managedLabels(B, "data"));
    docker.addExternalVolume(`instatickit-${A}-uploads`, managedLabels(A, "uploads"));

    const result = await run(d, "ensure_instance_container", containerPayload(A), { INSTATIC_SECRET_KEY: KEY_A });
    expect(result).toMatchObject({ status: "failed", error: { code: "POLICY_VIOLATION" } });
    expect(docker.containers.has(`instatickit-${A}-app`)).toBe(false);
  });

  test("a container is not started without its secret, and errors never echo secrets", async () => {
    const docker = new FakeDocker();
    const d = deps(docker);
    await ok(d, "pull_image", { imageRef: INSTATIC_TAG });
    await ok(d, "ensure_instance_network", { instanceId: A });
    await ok(d, "ensure_instance_volumes", { instanceId: A, roles: ["data", "uploads"] });

    const missing = await run(d, "ensure_instance_container", containerPayload(A));
    expect(missing).toMatchObject({ status: "failed", error: { code: "SECRET_MISSING", retryable: false } });

    docker.available = false;
    const failure = await run(d, "ensure_instance_container", containerPayload(A), { INSTATIC_SECRET_KEY: KEY_A });
    expect(JSON.stringify(failure)).not.toContain(KEY_A);
  });
});

describe("updates", () => {
  test("a new image recreates the container on the same volumes with the same key", async () => {
    const docker = new FakeDocker();
    const d = deps(docker);
    await provision(d, A, KEY_A, null);
    docker.writeFile(`instatickit-${A}-data`, "cms.db", "site content");
    docker.writeFile(`instatickit-${A}-uploads`, "media/logo.png", "png bytes");
    const before = docker.containers.get(`instatickit-${A}-app`)!.id;

    await ok(d, "pull_image", { imageRef: "ghcr.io/corebunch/instatic:0.0.22" });
    const updated = await ok(d, "ensure_instance_container", containerPayload(A, INSTATIC_NEXT_DIGEST), { INSTATIC_SECRET_KEY: KEY_A });

    expect(updated.action).toBe("recreated");
    const after = docker.containers.get(`instatickit-${A}-app`)!;
    expect(after.id).not.toBe(before);
    expect(after.image).toBe(INSTATIC_NEXT_DIGEST);
    expect(docker.readFile(`instatickit-${A}-data`, "cms.db")).toBe("site content");
    expect(docker.readFile(`instatickit-${A}-uploads`, "media/logo.png")).toBe("png bytes");
    expect(docker.envOf(`instatickit-${A}-app`).INSTATIC_SECRET_KEY).toBe(KEY_A);
  });

  test("an unchanged configuration leaves the container alone, and starts it if stopped", async () => {
    const docker = new FakeDocker();
    const d = deps(docker);
    await provision(d, A, KEY_A, null);
    const payload = containerPayload(A);

    expect((await ok(d, "ensure_instance_container", payload, { INSTATIC_SECRET_KEY: KEY_A })).action).toBe("unchanged");
    await ok(d, "stop_instance", { instanceId: A });
    expect((await ok(d, "ensure_instance_container", payload, { INSTATIC_SECRET_KEY: KEY_A })).action).toBe("started");
  });

  test("restart and stop act only on the instance's own container", async () => {
    const docker = new FakeDocker();
    const d = deps(docker);
    await provision(d, A, KEY_A, null);
    expect(await ok(d, "stop_instance", { instanceId: A })).toEqual({ running: false });
    expect(docker.containers.get(`instatickit-${A}-app`)?.running).toBe(false);
    expect(await ok(d, "restart_instance", { instanceId: A })).toEqual({ running: true });
    expect((await run(d, "restart_instance", { instanceId: B })).status).toBe("failed");
  });
});

describe("routing and the setup gate", () => {
  test("a gated route only admits the claim cookie, set by the claim link", async () => {
    const docker = new FakeDocker();
    const { hostname } = await provision(deps(docker), A, KEY_A, CLAIM_A);
    const route = edgeServer(docker).routes.find((candidate: any) => candidate.match?.[0]?.host?.includes(hostname));
    const [claim, gate, proxy] = route.handle[0].routes;

    expect(claim.match[0]).toEqual({ path: ["/__instatickit/claim"], query: { token: [CLAIM_A] } });
    expect(claim.handle[0].headers["Set-Cookie"][0]).toStartWith(`${CLAIM_COOKIE}=${CLAIM_A}; Path=/; Secure; HttpOnly`);
    expect(gate.handle[0].status_code).toBe(403);
    expect(gate.match[0].not[0].header_regexp.Cookie.pattern).toContain(`${CLAIM_COOKIE}=${CLAIM_A}`);
    expect(proxy.handle[0]).toEqual({ handler: "reverse_proxy", upstreams: [{ dial: `instatickit-${A}-app:3001` }] });
  });

  test("claim tokens never appear in a process's command line, and the config file is removed", async () => {
    const docker = new FakeDocker();
    await provision(deps(docker), A, KEY_A, CLAIM_A);
    expect(JSON.stringify(docker.edgeConfigs.at(-1))).toContain(CLAIM_A);
    for (const command of docker.execCommands) expect(command.join(" ")).not.toContain(CLAIM_A);
    expect([...(docker.containerFiles.get("instatickit-edge")?.keys() ?? [])]).toEqual([]);
  });

  test("releasing the gate routes straight to the site", async () => {
    const docker = new FakeDocker();
    const d = deps(docker);
    const { hostname } = await provision(d, A, KEY_A, CLAIM_A);
    await ok(d, "set_instance_route", { instanceId: A, hostname, port: 3001, gate: null });
    const route = edgeServer(docker).routes.find((candidate: any) => candidate.match?.[0]?.host?.includes(hostname));
    expect(route.handle[0].routes).toHaveLength(1);
    expect(JSON.stringify(docker.edgeConfigs.at(-1))).not.toContain(CLAIM_A);
  });

  test("one hostname cannot be routed to two instances", async () => {
    const docker = new FakeDocker();
    const d = deps(docker);
    const { hostname } = await provision(d, A, KEY_A, null);
    await ok(d, "ensure_instance_network", { instanceId: B });
    const result = await run(d, "set_instance_route", { instanceId: B, hostname, port: 3001, gate: null });
    expect(result).toMatchObject({ status: "failed", error: { code: "POLICY_VIOLATION" } });
  });

  test("routes survive an agent restart because they are persisted", async () => {
    const docker = new FakeDocker();
    const dir = `${require("node:os").tmpdir()}/instatickit-edge-${crypto.randomUUID()}`;
    const first = deps(docker, { edge: new EdgeController(docker, await EdgeStateStore.open(dir)) });
    await provision(first, A, KEY_A, CLAIM_A);

    const restarted = new EdgeController(docker, await EdgeStateStore.open(dir));
    await restarted.apply();
    expect(JSON.stringify(docker.edgeConfigs.at(-1))).toContain(`instatickit-${A}-app:3001`);
  });

  test("a route table saved before the rename to InstaticKit keeps its aliases", async () => {
    const dir = `${require("node:os").tmpdir()}/instatickit-edge-legacy-${crypto.randomUUID()}`;
    require("node:fs").mkdirSync(dir, { recursive: true });
    require("node:fs").writeFileSync(`${dir}/edge.json`, JSON.stringify({ tls: null, routes: {}, studioAliases: ["studio.agency.example"] }));
    const state = (await EdgeStateStore.open(dir)).get();
    expect(state.instaticKitAliases).toEqual(["studio.agency.example"]);
    expect("studioAliases" in state).toBe(false);
  });

  test("a rejected Caddy configuration is reported as a retryable failure", async () => {
    const docker = new FakeDocker();
    const d = deps(docker);
    await provision(d, A, KEY_A, null);
    docker.execExitCode = 1;
    const result = await run(d, "set_instance_route", { instanceId: A, hostname: "x.sites.test", port: 3001, gate: null });
    expect(result).toMatchObject({ status: "failed", error: { code: "AGENT_ERROR", retryable: true } });
    expect((result as { error: { message: string } }).error.message).toContain("400 Bad Request");
  });

  test("the edge proxy refuses to adopt a container it did not create", async () => {
    const docker = new FakeDocker();
    docker.addExternalContainer("instatickit-edge");
    docker.networks.set("instatickit-edge", { id: "n", labels: { "instatickit.managed": "true" }, subnet: "172.30.0.0/16", containers: new Set() });
    const result = await run(deps(docker), "ensure_edge_proxy", { tls: { mode: "internal" } });
    expect(result).toMatchObject({ status: "failed", error: { code: "POLICY_VIOLATION" } });
  });
});

describe("custom domains", () => {
  const routePayload = (instanceId: string, aliases?: string[]) => ({
    instanceId,
    hostname: `${instanceId.slice(0, 8)}.sites.test`,
    ...(aliases ? { aliases } : {}),
    port: 3001,
    gate: null,
  });

  test("a site's custom domains are routed and probed like its hostname", async () => {
    const docker = new FakeDocker();
    const d = deps(docker);
    await provision(d, A, KEY_A, null);
    const routed = await ok(d, "set_instance_route", routePayload(A, ["www.alpha.example", "alpha.example"]));
    expect(routed).toEqual({ hostname: `${A.slice(0, 8)}.sites.test`, aliases: ["www.alpha.example", "alpha.example"], gated: false });
    const site = edgeServer(docker).routes.find((route: any) => route.match?.[0]?.host?.includes("www.alpha.example"));
    expect(site.match[0].host).toEqual([`${A.slice(0, 8)}.sites.test`, "www.alpha.example", "alpha.example"]);
    const probe = await ok(d, "probe_instance", { instanceId: A, hostname: "alpha.example", waitUntilHealthyMs: 1000 });
    expect(probe.healthy).toBe(true);
  });

  test("a route without aliases is still accepted, as an older InstaticKit sends it", async () => {
    const docker = new FakeDocker();
    const d = deps(docker);
    await provision(d, A, KEY_A, null);
    expect(await ok(d, "set_instance_route", routePayload(A))).toMatchObject({ aliases: [] });
  });

  test("a domain routed to one site cannot be routed to another, nor be InstaticKit's own", async () => {
    const docker = new FakeDocker();
    const d = deps(docker);
    await provision(d, A, KEY_A, null);
    await provision(d, B, KEY_B, null);
    await ok(d, "set_instance_route", routePayload(A, ["shared.example"]));
    expect(await run(d, "set_instance_route", routePayload(B, ["shared.example"]))).toMatchObject({ status: "failed", error: { code: "POLICY_VIOLATION" } });

    const withInstaticKit = deps(docker, {
      edge: new EdgeController(docker, EdgeStateStore.inMemory(), { ...DEFAULT_EDGE_SETTINGS, staticRoute: { hostname: "studio.example", upstream: "app:8080", network: "instatickit" } }),
    });
    expect(await run(withInstaticKit, "set_instance_route", routePayload(B, ["studio.example"]))).toMatchObject({ status: "failed", error: { code: "POLICY_VIOLATION" } });
  });

  test("InstaticKit's own domains are routed next to its install hostname, and never to a site", async () => {
    const docker = new FakeDocker();
    const store = EdgeStateStore.inMemory();
    const d = deps(docker, { edge: new EdgeController(docker, store, undefined, { attempts: 3, delayMs: 10 }) });
    const kit = deps(docker, {
      edge: new EdgeController(docker, store, { ...DEFAULT_EDGE_SETTINGS, staticRoute: { hostname: "studio.example", upstream: "app:8080", network: "instatickit" } }, { attempts: 3, delayMs: 10 }),
    });
    await provision(d, A, KEY_A, null);
    await provision(d, B, KEY_B, null);

    expect(await ok(kit, "set_instatickit_aliases", { aliases: ["studio.agency.example", "studio.example"] })).toEqual({ hostname: "studio.example", aliases: ["studio.agency.example"] });
    expect(edgeServer(docker).routes[0].match[0].host).toEqual(["studio.example", "studio.agency.example"]);
    // A site can't take an InstaticKit domain, and InstaticKit can't take a site's address.
    expect(await run(kit, "set_instance_route", routePayload(B, ["studio.agency.example"]))).toMatchObject({ status: "failed", error: { code: "POLICY_VIOLATION" } });
    expect(await run(kit, "set_instatickit_aliases", { aliases: [`${A.slice(0, 8)}.sites.test`] })).toMatchObject({ status: "failed", error: { code: "POLICY_VIOLATION" } });

    // An empty list leaves only the install hostname, which no command can remove.
    expect(await ok(kit, "set_instatickit_aliases", { aliases: [] })).toEqual({ hostname: "studio.example", aliases: [] });
    expect(edgeServer(docker).routes[0].match[0].host).toEqual(["studio.example"]);
  });

  test("a server that doesn't run InstaticKit refuses InstaticKit domains, and only that server reports its hostname", async () => {
    const docker = new FakeDocker();
    const d = deps(docker);
    await provision(d, A, KEY_A, null);
    expect(await run(d, "set_instatickit_aliases", { aliases: ["studio.agency.example"] })).toMatchObject({ status: "failed", error: { code: "POLICY_VIOLATION" } });
    expect((await collectFacts(docker, factsOptions(d))).instaticKitHostname).toBeUndefined();

    const kit = deps(docker, { edge: new EdgeController(docker, EdgeStateStore.inMemory(), { ...DEFAULT_EDGE_SETTINGS, staticRoute: { hostname: "studio.example", upstream: "app:8080", network: "instatickit" } }) });
    expect((await collectFacts(docker, factsOptions(kit))).instaticKitHostname).toBe("studio.example");
  });

  test("the certificate check reports what the edge serves for a domain", async () => {
    const docker = new FakeDocker();
    const d = deps(docker);
    await provision(d, A, KEY_A, null);
    expect(await ok(d, "check_certificate", { hostname: "alpha.example" })).toMatchObject({ served: false, trusted: false });
    await ok(d, "set_instance_route", routePayload(A, ["alpha.example"]));
    expect(await ok(d, "check_certificate", { hostname: "alpha.example" })).toMatchObject({ served: true, trusted: false, issuer: "Caddy Local Authority" });
  });

  test("DNS lookups run on the host and tell no records apart from a failed lookup", async () => {
    const answers: Record<string, string[] | Error> = {
      "alpha.example": ["203.0.113.10", "203.0.113.10"],
      "empty.example": [],
      "broken.example": Object.assign(new Error("queryA ESERVFAIL broken.example"), { code: "ESERVFAIL" }),
    };
    const d = deps(new FakeDocker(), {
      resolveHost: async (hostname) => {
        const answer = answers[hostname]!;
        if (answer instanceof Error) throw answer;
        return answer;
      },
    });
    const { results } = await ok(d, "resolve_hostnames", { hostnames: ["alpha.example", "empty.example", "broken.example"] });
    expect(results[0]).toEqual({ hostname: "alpha.example", addresses: ["203.0.113.10"], error: null });
    expect(results[1]).toEqual({ hostname: "empty.example", addresses: [], error: null });
    expect(results[2].addresses).toEqual([]);
    expect(results[2].error).toContain("ESERVFAIL");
    expect(await run(d, "resolve_hostnames", { hostnames: ["not a hostname"] })).toMatchObject({ status: "failed", error: { code: "INVALID_PAYLOAD" } });
  });

  test("certificates are checked at the edge's HTTPS listener as the agent sees it", () => {
    expect(edgeTlsAddress({ ...DEFAULT_EDGE_SETTINGS, httpsPort: 18443, probeAddress: "127.0.0.1:18099" })).toBe("127.0.0.1:18443");
    // A containerized agent reaches the proxy across the edge network, on its own port.
    expect(edgeTlsAddress({ ...DEFAULT_EDGE_SETTINGS, httpsPort: 18443, probeAddress: "instatickit-edge:8099" })).toBe("instatickit-edge:443");
    expect(edgeTlsAddress({ ...DEFAULT_EDGE_SETTINGS, tlsAddress: "10.0.0.5:443" })).toBe("10.0.0.5:443");
  });
});

describe("health probes", () => {
  test("a stopped container is unhealthy", async () => {
    const docker = new FakeDocker();
    const d = deps(docker);
    const { hostname } = await provision(d, A, KEY_A, null);
    await ok(d, "stop_instance", { instanceId: A });
    const probe = await ok(d, "probe_instance", { instanceId: A, hostname, waitUntilHealthyMs: 0 });
    expect(probe).toMatchObject({ healthy: false, container: { running: false }, routed: { ok: false, status: 502 } });
  });

  test("a container still starting is waited on until the deadline", async () => {
    const docker = new FakeDocker();
    docker.startHealth = "starting";
    const d = deps(docker);
    const { probe } = await provision(d, A, KEY_A, null);
    expect(probe).toMatchObject({ healthy: false, container: { health: "starting" } });
  });

  test("a hostname with no route is not mistaken for healthy", async () => {
    const docker = new FakeDocker();
    const d = deps(docker);
    await provision(d, A, KEY_A, null);
    const probe = await ok(d, "probe_instance", { instanceId: A, hostname: "unrouted.sites.test", waitUntilHealthyMs: 0 });
    expect(probe).toMatchObject({ healthy: false, routed: { status: 404 } });
  });
});

describe("removal", () => {
  test("keeps the volumes by default and removes everything else", async () => {
    const docker = new FakeDocker();
    const d = deps(docker);
    await provision(d, A, KEY_A, null);
    docker.writeFile(`instatickit-${A}-data`, "cms.db", "site content");

    const removed = await ok(d, "remove_instance", { instanceId: A, data: "retain" });
    expect(removed).toMatchObject({ container: true, network: true, route: true });
    expect(removed.volumes.map((volume: any) => volume.action)).toEqual(["retained", "retained"]);
    expect(docker.containers.has(`instatickit-${A}-app`)).toBe(false);
    expect(docker.networks.has(`instatickit-${A}-net`)).toBe(false);
    expect(docker.readFile(`instatickit-${A}-data`, "cms.db")).toBe("site content");
    expect(JSON.stringify(docker.edgeConfigs.at(-1))).not.toContain(A);
  });

  test("destroying data needs the host operator's permission, not just InstaticKit's request", async () => {
    const docker = new FakeDocker();
    await provision(deps(docker), A, KEY_A, null);

    const refused = await run(deps(docker), "remove_instance", { instanceId: A, data: "destroy" });
    expect(refused).toMatchObject({ status: "failed", error: { code: "POLICY_VIOLATION" } });
    expect(docker.containers.has(`instatickit-${A}-app`)).toBe(true);

    const allowed = await ok(deps(docker, { allowDataDeletion: true }), "remove_instance", { instanceId: A, data: "destroy" });
    expect(allowed.volumes.map((volume: any) => volume.action)).toEqual(["destroyed", "destroyed"]);
    expect(docker.volumes.has(`instatickit-${A}-data`)).toBe(false);
  });

  test("removal never touches unlabelled volumes", async () => {
    const docker = new FakeDocker();
    docker.addExternalVolume("postgres_data");
    await provision(deps(docker), A, KEY_A, null);
    await ok(deps(docker, { allowDataDeletion: true }), "remove_instance", { instanceId: A, data: "destroy" });
    expect(docker.volumes.has("postgres_data")).toBe(true);
  });

  test("a site can be removed after the edge proxy was recreated and never joined its network", async () => {
    const docker = new FakeDocker();
    const d = deps(docker);
    await provision(d, A, KEY_A, null);
    // As after an upgrade or the documented recovery: a fresh proxy, not on the site's network.
    docker.networks.get(`instatickit-${A}-net`)!.containers.delete("instatickit-edge");
    const removed = await ok(d, "remove_instance", { instanceId: A, data: "retain" });
    expect(removed).toMatchObject({ container: true, network: true });
    expect(docker.networks.has(`instatickit-${A}-net`)).toBe(false);
  });

  test("removing an instance that is already gone succeeds", async () => {
    const removed = await ok(deps(new FakeDocker()), "remove_instance", { instanceId: A, data: "retain" });
    expect(removed).toEqual({ container: false, network: false, route: false, volumes: [] });
  });
});

describe("backups", () => {
  const BACKUP = "5e0c2a1b-7d3f-4a6e-9b8c-1d2e3f4a5b6c";
  const files = (docker: FakeDocker, instanceId: string, role: string) => docker.volumes.get(`instatickit-${instanceId}-${role}`)!.files;

  async function siteWithContent() {
    const docker = new FakeDocker();
    const d = deps(docker);
    await provision(d, A, KEY_A, null);
    files(docker, A, "data").set("cms.db", "content-v1");
    files(docker, A, "uploads").set("media/photo.png", "photo-v1");
    return { docker, d };
  }

  test("a backup restores the database and uploads exactly, and the site runs again", async () => {
    const { docker, d } = await siteWithContent();
    const backup = await ok(d, "backup_instance", { instanceId: A, backupId: BACKUP });
    expect(backup).toMatchObject({ volume: `instatickit-${A}-backups`, file: `${BACKUP}.tar.gz` });
    expect(backup.sha256).toMatch(/^[0-9a-f]{64}$/);
    // The snapshot is taken in the data volume and cleaned up afterwards.
    expect([...files(docker, A, "data").keys()]).toEqual(["cms.db"]);

    // Later the site changes: new content, a deleted photo, a stray upload.
    files(docker, A, "data").set("cms.db", "content-v2");
    files(docker, A, "data").set("cms.db-wal", "pending-writes");
    files(docker, A, "uploads").delete("media/photo.png");
    files(docker, A, "uploads").set("media/new.png", "new");

    expect(await ok(d, "restore_instance", { instanceId: A, backupId: BACKUP, sha256: backup.sha256 })).toEqual({ running: true });
    expect(Object.fromEntries(files(docker, A, "data"))).toEqual({ "cms.db": "content-v1" });
    expect(Object.fromEntries(files(docker, A, "uploads"))).toEqual({ "media/photo.png": "photo-v1" });
    // Stopped while its database was replaced, then started again.
    const order = docker.calls.filter((call) => /^(stopContainer|runToCompletion|startContainer):instatickit-/.test(call)).slice(-3);
    expect(order).toEqual([`stopContainer:instatickit-${A}-app`, `runToCompletion:instatickit-${A}-helper`, `startContainer:instatickit-${A}-app`]);
  });

  test("helper containers are locked down and take parameters only from the environment", async () => {
    const { docker, d } = await siteWithContent();
    const backup = await ok(d, "backup_instance", { instanceId: A, backupId: BACKUP });
    await ok(d, "restore_instance", { instanceId: A, backupId: BACKUP, sha256: backup.sha256 });
    const [archive, restore] = docker.helperRuns.map((run) => run.spec);
    for (const spec of [archive!, restore!]) {
      expect(spec.Image).toBe(INSTATIC_DIGEST);
      expect(spec.HostConfig.NetworkMode).toBe("none");
      expect(spec.HostConfig.CapDrop).toEqual(["ALL"]);
      expect(spec.HostConfig.ReadonlyRootfs).toBe(true);
      expect(spec.HostConfig.Binds).toBeUndefined();
      expect(spec.HostConfig.Privileged).toBeUndefined();
      expect(spec.HostConfig.Mounts.every((mount: any) => mount.Type === "volume" && mount.Source.startsWith(`instatickit-${A}-`))).toBe(true);
      expect(JSON.stringify(spec.Cmd)).not.toContain(BACKUP);
      expect(spec.Env).toContain(`BACKUP_ID=${BACKUP}`);
    }
    // Archiving may read any file but changes nothing it reads; restoring runs as the site's user.
    expect(archive!.HostConfig.CapAdd).toEqual(["DAC_READ_SEARCH"]);
    expect(archive!.HostConfig.Mounts.find((mount: any) => mount.Target === "/src/data").ReadOnly).toBe(true);
    expect(archive!.User).toBe("0:0");
    expect(restore!.HostConfig.CapAdd).toBeUndefined();
    expect(restore!.User).toBeUndefined();
    expect(restore!.HostConfig.Mounts.find((mount: any) => mount.Target === "/backups").ReadOnly).toBe(true);
  });

  test("a stopped site is not backed up, and says how to fix it", async () => {
    const { docker, d } = await siteWithContent();
    await docker.stopContainer(`instatickit-${A}-app`);
    const result = await run(d, "backup_instance", { instanceId: A, backupId: BACKUP });
    expect(result).toMatchObject({ status: "failed", error: { code: "BACKUP_SITE_STOPPED", retryable: false } });
  });

  test("an archive that fails its checksum is refused before the live data is touched", async () => {
    const { docker, d } = await siteWithContent();
    await ok(d, "backup_instance", { instanceId: A, backupId: BACKUP });
    files(docker, A, "data").set("cms.db", "content-v2");
    const result = await run(d, "restore_instance", { instanceId: A, backupId: BACKUP, sha256: "0".repeat(64) });
    expect(result).toMatchObject({ status: "failed", error: { code: "BACKUP_CORRUPT", retryable: false } });
    expect(files(docker, A, "data").get("cms.db")).toBe("content-v2");
    expect(docker.containers.get(`instatickit-${A}-app`)?.running).toBe(true);
  });

  test("restoring a backup that is not on the server fails clearly", async () => {
    const { d } = await siteWithContent();
    await ok(d, "backup_instance", { instanceId: A, backupId: BACKUP });
    const missing = await run(d, "restore_instance", { instanceId: A, backupId: "6f1d3b2c-8e4a-4b7f-8c9d-2e3f4a5b6c7d", sha256: "a".repeat(64) });
    expect(missing).toMatchObject({ status: "failed", error: { code: "BACKUP_MISSING", retryable: false } });
  });

  test("a failed snapshot is retryable and leaves nothing behind", async () => {
    const { docker, d } = await siteWithContent();
    docker.execExitCode = 1;
    const result = await run(d, "backup_instance", { instanceId: A, backupId: BACKUP });
    expect(result).toMatchObject({ status: "failed", error: { code: "BACKUP_FAILED", retryable: true } });
    docker.execExitCode = 0;
    await ok(d, "backup_instance", { instanceId: A, backupId: BACKUP });
  });

  test("backup IDs that are not lowercase UUIDs never reach a command", async () => {
    const { docker, d } = await siteWithContent();
    for (const backupId of ["../../etc", BACKUP.toUpperCase(), `${BACKUP}; rm -rf /`]) {
      expect(await run(d, "backup_instance", { instanceId: A, backupId })).toMatchObject({ status: "failed", error: { code: "INVALID_PAYLOAD" } });
    }
    expect(docker.helperRuns).toHaveLength(0);
  });

  test("a backup can be removed, and removing it again is harmless", async () => {
    const { docker, d } = await siteWithContent();
    await ok(d, "backup_instance", { instanceId: A, backupId: BACKUP });
    expect(await ok(d, "remove_backup", { instanceId: A, backupId: BACKUP })).toEqual({ removed: true });
    expect(files(docker, A, "backups").size).toBe(0);
    expect(await ok(d, "remove_backup", { instanceId: A, backupId: BACKUP })).toEqual({ removed: false });
  });

  test("deleting the site keeps its backups by default, like its data", async () => {
    const { docker, d } = await siteWithContent();
    await ok(d, "backup_instance", { instanceId: A, backupId: BACKUP });
    const removed = await ok(d, "remove_instance", { instanceId: A, data: "retain" });
    expect(removed.volumes).toContainEqual({ name: `instatickit-${A}-backups`, action: "retained" });
    expect(docker.volumes.has(`instatickit-${A}-backups`)).toBe(true);
  });
});

describe("tar archive for file uploads", () => {
  test("is a valid one-file ustar archive", () => {
    const archive = singleFileTar("config.json", '{"a":1}');
    expect(archive.length % 512).toBe(0);
    const text = new TextDecoder().decode(archive.subarray(0, 512));
    expect(text.startsWith("config.json")).toBe(true);
    expect(text.slice(257, 262)).toBe("ustar");
    expect(new TextDecoder().decode(archive.subarray(512, 519))).toBe('{"a":1}');
    // The checksum is the byte sum of the header with the checksum field read as spaces.
    const header = archive.slice(0, 512);
    const stored = Number.parseInt(new TextDecoder().decode(header.subarray(148, 154)), 8);
    header.fill(32, 148, 156);
    expect(header.reduce((sum, byte) => sum + byte, 0)).toBe(stored);
  });

  test("refuses path-like file names", () => {
    expect(() => singleFileTar("../etc/passwd", "x")).toThrow("Invalid archive file name");
  });
});

describe("Caddy configuration", () => {
  test("unknown hosts and paths get a 404 instead of Caddy's empty 200", () => {
    const config = buildCaddyConfig({ tls: { mode: "internal" }, routes: {} }) as any;
    expect(config.apps.http.servers.edge.routes.at(-1).handle[0]).toEqual({ handler: "static_response", status_code: 404 });
    expect(config.apps.http.servers.probe.routes.at(-1).handle[0]).toEqual({ handler: "static_response", status_code: 404 });
  });

  test("the admin API listens on Caddy's loopback only", () => {
    expect((buildCaddyConfig({ tls: null, routes: {} }) as any).admin).toEqual({ listen: "127.0.0.1:2019" });
  });

  test.each([
    [{ mode: "internal" as const }, { module: "internal" }],
    [{ mode: "acme" as const, email: "ops@example.com" }, { module: "acme", email: "ops@example.com" }],
  ])("TLS issuer for %j", (tls, issuer) => {
    expect((buildCaddyConfig({ tls, routes: {} }) as any).apps.tls.automation.policies[0].issuers).toEqual([issuer]);
  });

  test("a malformed claim token is refused rather than written into a regex", () => {
    expect(() =>
      buildCaddyConfig({ tls: null, routes: { [A]: { hostname: "a.sites.test", upstream: "x:3001", gateToken: "a(b" } } }),
    ).toThrow("Claim tokens");
  });
});

describe("InstaticKit's own route", () => {
  const staticRoute = { hostname: "instatickit.example.com", upstream: "app:8080", network: "instatickit" };

  function instaticKitDeps(docker: FakeDocker, selfContainer?: string) {
    docker.networks.set("instatickit", { id: "net-kit", labels: {}, subnet: "172.31.250.0/24", containers: new Set(["app"]) });
    if (selfContainer) docker.addExternalContainer(selfContainer);
    return deps(docker, {
      edge: new EdgeController(
        docker,
        EdgeStateStore.inMemory(),
        { httpPort: 80, httpsPort: 443, probeHostPort: 8099, probeAddress: "instatickit-edge:8099", staticRoute, ...(selfContainer ? { selfContainer } : {}) },
        { attempts: 3, delayMs: 10 },
      ),
    });
  }

  test("is served first, ungated, and the proxy joins InstaticKit's network", async () => {
    const docker = new FakeDocker();
    await ok(instaticKitDeps(docker), "ensure_edge_proxy", { tls: { mode: "acme" } });
    const route = edgeServer(docker).routes[0];
    expect(route).toEqual({
      match: [{ host: ["instatickit.example.com"] }],
      terminal: true,
      handle: [{ handler: "reverse_proxy", upstreams: [{ dial: "app:8080" }] }],
    });
    expect(docker.networks.get("instatickit")?.containers.has("instatickit-edge")).toBe(true);
  });

  test("its hostname is reserved: no site can be routed to it", async () => {
    const docker = new FakeDocker();
    const d = instaticKitDeps(docker);
    await ok(d, "ensure_edge_proxy", { tls: { mode: "acme" } });
    await ok(d, "ensure_instance_network", { instanceId: A });
    const result = await run(d, "set_instance_route", { instanceId: A, hostname: "instatickit.example.com", port: 3001, gate: null });
    expect(result).toMatchObject({ status: "failed", error: { code: "POLICY_VIOLATION" } });
    expect((result as { error: { message: string } }).error.message).toContain("InstaticKit's own hostname");
  });

  test("a containerized agent joins the edge network to reach the probe listener", async () => {
    const docker = new FakeDocker();
    await ok(instaticKitDeps(docker, "instatickit-agent"), "ensure_edge_proxy", { tls: { mode: "acme" } });
    expect(docker.networks.get("instatickit-edge")?.containers.has("instatickit-agent")).toBe(true);
  });

  test("survives route changes for sites", async () => {
    const docker = new FakeDocker();
    const d = instaticKitDeps(docker);
    await provision(d, A, KEY_A, null);
    await ok(d, "remove_instance", { instanceId: A, data: "retain" });
    expect(edgeServer(docker).routes[0].match[0].host).toEqual(["instatickit.example.com"]);
  });
});

describe("Postgres sites", () => {
  const PASSWORD = "f".repeat(48);
  async function withDatabase(docker: FakeDocker) {
    const d = deps(docker);
    await ok(d, "ensure_instance_network", { instanceId: A });
    await ok(d, "ensure_instance_volumes", { instanceId: A, roles: ["uploads", "postgres"] });
    const database = await ok(d, "ensure_instance_database", { instanceId: A, password: { secret: "POSTGRES_PASSWORD" } }, { POSTGRES_PASSWORD: PASSWORD });
    return { d, database };
  }

  test("the database container is fixed by the agent: its image, no published ports, no host mounts, few capabilities", async () => {
    const docker = new FakeDocker();
    const { d, database } = await withDatabase(docker);
    expect(database).toEqual({ containerName: `instatickit-${A}-db`, action: "created", image: POSTGRES_TAG });
    const spec = docker.containers.get(`instatickit-${A}-db`)!.spec as any;
    expect(spec.HostConfig.NetworkMode).toBe(`instatickit-${A}-net`);
    expect(spec.HostConfig.PortBindings).toBeUndefined();
    expect(spec.HostConfig.Mounts).toEqual([{ Type: "volume", Source: `instatickit-${A}-postgres`, Target: "/var/lib/postgresql/data", ReadOnly: false }]);
    expect(spec.HostConfig.CapDrop).toEqual(["ALL"]);
    expect(spec.HostConfig.Privileged).toBeUndefined();

    // Same password: left alone. A new password: a new container on the same volume.
    expect((await ok(d, "ensure_instance_database", { instanceId: A, password: { secret: "POSTGRES_PASSWORD" } }, { POSTGRES_PASSWORD: PASSWORD })).action).toBe("unchanged");
    expect((await ok(d, "ensure_instance_database", { instanceId: A, password: { secret: "POSTGRES_PASSWORD" } }, { POSTGRES_PASSWORD: "e".repeat(48) })).action).toBe("recreated");
  });

  test("refuses without its password, or a database that never becomes ready", async () => {
    const docker = new FakeDocker();
    const d = deps(docker);
    await ok(d, "ensure_instance_network", { instanceId: A });
    await ok(d, "ensure_instance_volumes", { instanceId: A, roles: ["uploads", "postgres"] });
    const missing = await run(d, "ensure_instance_database", { instanceId: A, password: { secret: "POSTGRES_PASSWORD" } });
    expect(missing.status).toBe("failed");
    expect(JSON.stringify(missing)).toContain("POSTGRES_PASSWORD");
    docker.databaseHealth = "unhealthy";
    const unready = await run(d, "ensure_instance_database", { instanceId: A, password: { secret: "POSTGRES_PASSWORD" } }, { POSTGRES_PASSWORD: PASSWORD });
    expect(unready.status).toBe("failed");
  });

  test("a secret goes only into the variable of the same name, and the site never mounts the database volume", async () => {
    const docker = new FakeDocker();
    const { d } = await withDatabase(docker);
    await ok(d, "pull_image", { imageRef: INSTATIC_TAG });
    const base = { ...containerPayload(A), mounts: [{ role: "uploads", path: "/app/uploads" }] };
    const leaked = await run(d, "ensure_instance_container", { ...base, env: { ...base.env, PUBLIC_ORIGIN: { secret: "POSTGRES_PASSWORD" } } }, { INSTATIC_SECRET_KEY: KEY_A, POSTGRES_PASSWORD: PASSWORD });
    expect(leaked.status).toBe("failed");
    expect(JSON.stringify(leaked)).toContain("PUBLIC_ORIGIN can't be set from POSTGRES_PASSWORD");
    const mounted = await run(d, "ensure_instance_container", { ...base, mounts: [{ role: "postgres", path: "/app/data" }] }, { INSTATIC_SECRET_KEY: KEY_A });
    expect(mounted.status).toBe("failed");

    const url = `postgres://instatic:${PASSWORD}@instatickit-${A}-db:5432/instatic`;
    await ok(d, "ensure_instance_container", { ...base, env: { ...base.env, DATABASE_URL: { secret: "DATABASE_URL" } } }, { INSTATIC_SECRET_KEY: KEY_A, DATABASE_URL: url });
    expect(docker.envOf(`instatickit-${A}-app`).DATABASE_URL).toBe(url);
  });

  test("stop takes the database down after the site; restart brings it up first", async () => {
    const docker = new FakeDocker();
    const { d } = await withDatabase(docker);
    await ok(d, "pull_image", { imageRef: INSTATIC_TAG });
    await ok(d, "ensure_instance_container", { ...containerPayload(A), mounts: [{ role: "uploads", path: "/app/uploads" }] }, { INSTATIC_SECRET_KEY: KEY_A });
    await ok(d, "stop_instance", { instanceId: A });
    expect(docker.containers.get(`instatickit-${A}-db`)!.running).toBe(false);
    const calls = docker.calls.length;
    await ok(d, "restart_instance", { instanceId: A });
    const order = docker.calls.slice(calls).filter((call) => call.startsWith("startContainer") || call.startsWith("restartContainer"));
    expect(order).toEqual([`startContainer:instatickit-${A}-db`, `restartContainer:instatickit-${A}-app`]);
  });
});
