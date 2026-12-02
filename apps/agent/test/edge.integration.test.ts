import { afterAll, describe, expect, test } from "bun:test";
import { MANAGED_LABELS } from "@instatickit/agent-protocol";
import { tmpdir } from "node:os";
import { createDockerClient } from "../src/docker";
import { EDGE_CONTAINER, EDGE_IMAGE, EDGE_NETWORK, EdgeController, EdgeStateStore } from "../src/edge";
import { executeCommand, type ExecutorDeps } from "../src/executor";
import { hostPlatform } from "../src/instance";
import { CommandJournal } from "../src/journal";

/**
 * Real Docker, real Caddy. Instatic itself is replaced by a tiny stand-in
 * container (Caddy's `respond` command), so this runs on any architecture and
 * proves the edge proxy's configuration, gate and probe path against the real
 * proxy. Run with `bun run test:docker`. Uses high ports to avoid 80/443.
 */
const socket = process.env.TEST_DOCKER_SOCKET;
const INSTANCE = "5e1d2c3b-4a59-4687-8796-a5b4c3d2e1f0";
const HOST = "stand-in.sites.test";
const TOKEN = "integration-claim-token-0123456789";
const PORTS = { httpPort: 18080, httpsPort: 18443, probeHostPort: 18099, probeAddress: "127.0.0.1:18099" };

describe.skipIf(!socket)("edge proxy against real Docker (set TEST_DOCKER_SOCKET to run)", () => {
  const docker = createDockerClient(socket ?? "");
  const deps: ExecutorDeps = {
    docker,
    journal: CommandJournal.inMemory(),
    edge: new EdgeController(docker, EdgeStateStore.inMemory(), PORTS),
    probeIntervalMs: 500,
  };
  const run = (type: string, payload: Record<string, unknown>, secrets = {}) =>
    executeCommand({ id: crypto.randomUUID(), attempt: 1, type, payload, timeoutMs: 120_000, secrets }, deps);

  afterAll(async () => {
    for (const container of [`instatickit-${INSTANCE}-app`, EDGE_CONTAINER]) await docker.removeContainer(container).catch(() => {});
    for (const network of [`instatickit-${INSTANCE}-net`, EDGE_NETWORK]) await docker.removeNetwork(network).catch(() => {});
    for (const volume of ["instatickit-edge-data", "instatickit-edge-config"]) await docker.removeVolume(volume).catch(() => {});
  });

  async function curl(path: string, headers: string[] = []) {
    const args = ["curl", "-sk", "-o", "/dev/null", "-w", "%{http_code} %{redirect_url}", "-D", "-", "--resolve", `${HOST}:${PORTS.httpsPort}:127.0.0.1`];
    for (const header of headers) args.push("-H", header);
    args.push(`https://${HOST}:${PORTS.httpsPort}${path}`);
    const output = await new Response(Bun.spawn(args, { stdout: "pipe" }).stdout).text();
    const status = Number(output.trim().split("\n").at(-1)!.split(" ")[0]);
    return { status, output };
  }

  test("routes, gates and probes a site through the real proxy", async () => {
    expect(await run("ensure_edge_proxy", { tls: { mode: "internal" } })).toMatchObject({ status: "succeeded" });
    expect(await run("ensure_instance_network", { instanceId: INSTANCE })).toMatchObject({ status: "succeeded" });

    // The stand-in for Instatic, created directly: the agent itself only runs Instatic images.
    if (!(await docker.inspectImage(EDGE_IMAGE))) await docker.pullImage(EDGE_IMAGE, (await hostPlatform(docker)).platform);
    await docker.createContainer(`instatickit-${INSTANCE}-app`, {
      Image: EDGE_IMAGE,
      Cmd: ["caddy", "respond", "--listen", ":3001", "--body", '{"status":"ok"}'],
      Labels: { [MANAGED_LABELS.managed]: "true", [MANAGED_LABELS.instance]: INSTANCE, [MANAGED_LABELS.role]: "app" },
      HostConfig: { NetworkMode: `instatickit-${INSTANCE}-net` },
    });
    await docker.startContainer(`instatickit-${INSTANCE}-app`);

    const routed = await run("set_instance_route", { instanceId: INSTANCE, hostname: HOST, port: 3001, gate: { secret: "CLAIM_TOKEN" } }, { CLAIM_TOKEN: TOKEN });
    expect(routed).toMatchObject({ status: "succeeded", result: { gated: true } });

    // The probe listener bypasses the gate for /health only.
    const probe = await run("probe_instance", { instanceId: INSTANCE, hostname: HOST, waitUntilHealthyMs: 30_000 });
    expect(probe).toMatchObject({ status: "succeeded", result: { healthy: true, routed: { ok: true, status: 200 } } });

    // The public listener: no cookie, no site.
    expect((await curl("/")).status).toBe(403);
    expect((await curl(`/__instatickit/claim?token=wrong-token-0000000000`)).status).toBe(403);

    const claim = await curl(`/__instatickit/claim?token=${TOKEN}`);
    expect(claim.status).toBe(302);
    expect(claim.output).toMatch(/set-cookie: __instatickit_claim=integration-claim-token-0123456789; Path=\/; Secure; HttpOnly/i);
    expect(claim.output).toMatch(/location: \/admin/i);

    expect((await curl("/", [`Cookie: other=1; __instatickit_claim=${TOKEN}`])).status).toBe(200);

    // Releasing the gate opens the site to everyone.
    await run("set_instance_route", { instanceId: INSTANCE, hostname: HOST, port: 3001, gate: null });
    expect((await curl("/")).status).toBe(200);

    // An unrouted hostname is a 404, not Caddy's empty 200.
    const unrouted = await run("probe_instance", { instanceId: INSTANCE, hostname: "nobody.sites.test", waitUntilHealthyMs: 0 });
    expect(unrouted).toMatchObject({ result: { routed: { status: 404 } } });

    // Removing the instance removes its route; the volume-less stand-in has nothing retained.
    await docker.removeContainer(`instatickit-${INSTANCE}-app`);
    const removed = await run("remove_instance", { instanceId: INSTANCE, data: "retain" });
    expect(removed).toMatchObject({ status: "succeeded", result: { route: true, network: true } });
    expect((await run("probe_instance", { instanceId: INSTANCE, hostname: HOST, waitUntilHealthyMs: 0 }))).toMatchObject({
      result: { routed: { status: 404 } },
    });
  }, 180_000);

  test("the edge proxy keeps its routes across a restart", async () => {
    const state = await EdgeStateStore.open(`${tmpdir()}/instatickit-edge-restart-${crypto.randomUUID()}`);
    const edge = new EdgeController(docker, state, PORTS);
    await edge.ensure({ mode: "internal" }, (await hostPlatform(docker)).platform);
    await docker.restartContainer(EDGE_CONTAINER);
    // `caddy run --resume` reloads the last configuration by itself, with no agent involved.
    let reachable = false;
    for (let attempt = 0; attempt < 20 && !reachable; attempt++) {
      const response = await fetch(`http://${PORTS.probeAddress}/health`, { headers: { Host: "nobody.sites.test" } }).catch(() => null);
      reachable = response?.status === 404;
      if (!reachable) await Bun.sleep(500);
    }
    expect(reachable).toBe(true);
  }, 120_000);
});
