import { afterAll, describe, expect, test } from "bun:test";
import { MANAGED_LABELS, generateAgentKeyPair } from "@instatickit/agent-protocol";
import { quietLogger } from "@instatickit/operations/testing";
import type { AddDomainResponse, CreateHostResponse, CreateProjectResponse, DomainsResponse, OperationDto, ProjectDto } from "@instatickit/shared";
import { tmpdir } from "node:os";
import { runAgentLoop } from "../../agent/src/agent";
import { createDockerClient } from "../../agent/src/docker";
import { EdgeController, EdgeStateStore } from "../../agent/src/edge";
import { InstaticKitClient, enrollAgent } from "../../agent/src/instatickit-client";
import { collectFacts } from "../../agent/src/inspect";
import { CommandJournal } from "../../agent/src/journal";
import { hostPreflightHandler } from "../../worker/src/handlers/host-preflight";
import { instanceHandlers } from "../../worker/src/handlers/instances";
import { createWorker } from "../../worker/src/worker";
import { ORIGIN, OWNER, TEST_SECRET_BOX, db, makeApp, resetSchema, type TestClient } from "./harness";

/**
 * Roadmap step 8, on real Docker and the real published Instatic image (amd64
 * only, so this runs in CI):
 *
 *   E2E_REAL_INSTATIC=1 TEST_DOCKER_SOCKET=/var/run/docker.sock bun test apps/api/test/real-instatic.domains.e2e.test.ts
 *
 * A custom domain is added to a site. Instatic's own setup then runs through
 * that domain, which Instatic only accepts if the domain is in PUBLIC_ORIGIN.
 * DNS is simulated (the test has no public names); routing, the container
 * change and the certificate check are real.
 */
const socket = process.env.TEST_DOCKER_SOCKET;
const enabled = process.env.E2E_REAL_INSTATIC === "1" && Boolean(socket);
const PORTS = { httpPort: 18080, httpsPort: 18443, probeHostPort: 18099, probeAddress: "127.0.0.1:18099" };

describe.skipIf(!enabled)("real custom domains (E2E_REAL_INSTATIC=1)", () => {
  const docker = createDockerClient(socket ?? "");
  const agentAbort = new AbortController();
  let agentLoop: Promise<void> | undefined;
  let worker: ReturnType<typeof createWorker> | undefined;
  let owner: TestClient;

  afterAll(async () => {
    await worker?.stop(1000);
    agentAbort.abort();
    await agentLoop;
    const label = `${MANAGED_LABELS.managed}=true`;
    for (const container of await docker.listContainers({ all: true, label })) await docker.removeContainer(container.Id);
    for (const network of await docker.listNetworks(label)) await docker.removeNetwork(network.Name).catch(() => {});
    for (const volume of await docker.listVolumes(label)) await docker.removeVolume(volume.Name).catch(() => {});
  });

  async function settle(operationId: string, timeoutMs = 600_000): Promise<OperationDto> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const operation = (await (await owner.get(`/api/v1/operations/${operationId}`)).json()) as OperationDto;
      if (["succeeded", "failed", "needs_attention", "cancelled"].includes(operation.status)) return operation;
      await Bun.sleep(1000);
    }
    throw new Error(`operation ${operationId} did not finish`);
  }

  async function site(hostname: string, path: string, options: { cookie?: string; method?: string; json?: unknown } = {}) {
    const args = ["curl", "-sk", "-D", "-", "--resolve", `${hostname}:${PORTS.httpsPort}:127.0.0.1`, "-X", options.method ?? "GET"];
    if (options.cookie) args.push("-H", `Cookie: ${options.cookie}`);
    if (options.json !== undefined) {
      args.push("-H", "Content-Type: application/json", "-H", `Origin: https://${hostname}`, "--data", JSON.stringify(options.json));
    }
    args.push(`https://${hostname}:${PORTS.httpsPort}${path}`);
    const output = await new Response(Bun.spawn(args, { stdout: "pipe" }).stdout).text();
    const [head = "", ...rest] = output.split("\r\n\r\n");
    return { status: Number(head.split(" ")[1]), headers: head, body: rest.join("\r\n\r\n") };
  }

  async function project(id: string) {
    return (await (await owner.get(`/api/v1/projects/${id}`)).json()) as ProjectDto;
  }

  test("a custom domain is routed, accepted by Instatic as an origin, and removed", async () => {
    await resetSchema();
    const harness = makeApp();
    const fetchViaApp = (url: string, init: RequestInit) => Promise.resolve(harness.app.request(url, init));
    owner = harness.client();
    await owner.post("/api/v1/setup", OWNER);
    await owner.patch("/api/v1/workspace", { baseDomain: "sites.test" });
    const DOMAIN = "www.alpha-site.test";
    // Simulated DNS: the default hostname and the custom domain point at the same server.
    const resolveHost = async (hostname: string) => (hostname === DOMAIN || hostname.endsWith(".sites.test") ? ["192.0.2.10"] : []);

    const { host, enrollment } = (await (await owner.post("/api/v1/hosts", { name: "ci-runner" })).json()) as CreateHostResponse;
    const keys = generateAgentKeyPair();
    await enrollAgent({ fetch: fetchViaApp, baseUrl: ORIGIN, token: enrollment.token, keys, facts: await collectFacts(docker) });
    agentLoop = runAgentLoop({
      client: new InstaticKitClient({ baseUrl: ORIGIN, hostId: host.id, privateKeyPem: keys.privateKeyPem, fetch: fetchViaApp }),
      executor: {
        docker,
        journal: CommandJournal.inMemory(),
        edge: new EdgeController(docker, await EdgeStateStore.open(`${tmpdir()}/instatickit-domains-${crypto.randomUUID()}`), PORTS),
        // The agent does the DNS lookups, as in production.
        resolveHost,
      },
      log: quietLogger(),
      signal: agentAbort.signal,
      longPollMs: 1000,
    });
    worker = createWorker({
      db,
      log: quietLogger(),
      workerId: "ci-worker-domains",
      handlers: [
        hostPreflightHandler(db),
        ...instanceHandlers({ db, secretBox: TEST_SECRET_BOX, edgeTls: { mode: "internal" } }),
      ],
    });
    worker.start();

    const created = (await (await owner.post("/api/v1/projects", { name: "Alpha", hostId: host.id, instaticVersion: "0.0.21" })).json()) as CreateProjectResponse;
    expect((await settle(created.operationId)).status).toBe("succeeded");
    const alpha = await project(created.project.id);
    const id = alpha.instance!.id;

    // Add the domain.
    const added = (await (await owner.post(`/api/v1/instances/${id}/domains`, { hostname: DOMAIN })).json()) as AddDomainResponse;
    const activated = await settle(added.operationId);
    if (activated.status !== "succeeded") console.log(JSON.stringify(activated, null, 2));
    expect(activated.status).toBe("succeeded");
    const [domain] = ((await (await owner.get(`/api/v1/instances/${id}/domains`)).json()) as DomainsResponse).items;
    // The real certificate check, against the real edge: Caddy's internal CA, so served but not publicly trusted.
    expect(domain).toMatchObject({ status: "active", certificateState: "untrusted" });
    expect(domain!.certificateIssuer).toContain("Caddy");
    const env = (await docker.exec(`instatickit-${id}-app`, ["sh", "-c", "printenv PUBLIC_ORIGIN"])).output.trim();
    expect(env).toBe(`https://alpha.sites.test,https://${DOMAIN}`);

    // The gate covers the domain too; the claim link works on it.
    expect((await site(DOMAIN, "/admin")).status).toBe(403);
    const { url } = (await (await owner.get(`/api/v1/instances/${id}/claim-link`)).json()) as { url: string };
    const claimed = await site(DOMAIN, new URL(url).pathname + new URL(url).search);
    expect(claimed.status).toBe(302);
    const cookie = /set-cookie: (__instatickit_claim=[^;]+)/i.exec(claimed.headers)![1]!;

    // Instatic's own setup, with the custom domain as the Origin: accepted only because it is in PUBLIC_ORIGIN.
    const setup = await site(DOMAIN, "/admin/api/cms/setup", {
      cookie,
      method: "POST",
      json: { siteName: "Alpha", email: "owner@alpha.test", password: "a-long-test-password-123" },
    });
    expect([200, 201]).toContain(setup.status);
    expect(JSON.parse((await site(DOMAIN, "/admin/api/cms/setup/status", { cookie })).body)).toMatchObject({ needsSetup: false });

    // Primary address: first in PUBLIC_ORIGIN and in the site's links.
    const primary = (await (await owner.post(`/api/v1/instances/${id}/primary-address`, { domainId: domain!.id })).json()) as { operationId: string };
    expect((await settle(primary.operationId)).status).toBe("succeeded");
    expect((await docker.exec(`instatickit-${id}-app`, ["sh", "-c", "printenv PUBLIC_ORIGIN"])).output.trim()).toBe(`https://${DOMAIN},https://alpha.sites.test`);
    expect((await project(alpha.id)).instance?.publicUrl).toBe(`https://${DOMAIN}`);

    // Remove it: the edge stops routing it, and the site keeps its default address.
    const removal = (await (await owner.post(`/api/v1/domains/${domain!.id}/remove`)).json()) as { operationId: string };
    expect((await settle(removal.operationId)).status).toBe("succeeded");
    const probe = await fetch(`http://${PORTS.probeAddress}/health`, { headers: { Host: DOMAIN } });
    expect(probe.status).toBe(404);
    const stillServing = await fetch(`http://${PORTS.probeAddress}/health`, { headers: { Host: "alpha.sites.test" } });
    expect(stillServing.status).toBe(200);
    expect((await docker.exec(`instatickit-${id}-app`, ["sh", "-c", "printenv PUBLIC_ORIGIN"])).output.trim()).toBe("https://alpha.sites.test");
  }, 1_500_000);
});
