import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { studioDomains } from "@instatickit/db";
import type { AddDomainResponse, CreateHostResponse, CreateInvitationResponse, StudioAddressesResponse } from "@instatickit/shared";
import { DEFAULT_EDGE_SETTINGS, EdgeController, EdgeStateStore } from "../../agent/src/edge";
import { FakeDocker } from "../../agent/test/fake-docker";
import { ORIGIN, db, resetSchema, seedMember, truncateAll } from "./harness";
import { TEST_SERVER_IP, createSite, settle, stopStudios, studio, type Studio } from "./studio";

beforeAll(resetSchema);
beforeEach(truncateAll);
afterEach(stopStudios);

const DOMAIN = "studio.agency.example";
const DOMAIN_ORIGIN = `https://${DOMAIN}`;

/** InstaticKit's own server: its agent routes the install hostname (studio.test, from ORIGIN). */
async function studioServer() {
  const docker = new FakeDocker();
  const edge = new EdgeController(
    docker,
    EdgeStateStore.inMemory(),
    { ...DEFAULT_EDGE_SETTINGS, staticRoute: { hostname: "studio.test", upstream: "app:8080", network: "instatickit" } },
    { attempts: 3, delayMs: 10 },
  );
  // The agent brings up the edge proxy with Studio's route when it starts, before any command.
  await docker.createNetwork("instatickit", {});
  await edge.ensure({ mode: "internal" }, "linux/amd64");
  const ctx = await studio({ docker, agent: { edge } });
  ctx.dns.set("studio.test", [TEST_SERVER_IP]);
  return ctx;
}

const addresses = async (ctx: Studio) => (await (await ctx.owner.get("/api/v1/studio/addresses")).json()) as StudioAddressesResponse;
const studioHosts = (ctx: Studio) => ((ctx.docker.edgeConfigs.at(-1) as any).apps.http.servers.edge.routes as any[])[0].match[0].host as string[];

async function addDomain(ctx: Studio, hostname = DOMAIN) {
  const response = await ctx.owner.post("/api/v1/studio/domains", { hostname });
  expect(response.status).toBe(202);
  const added = (await response.json()) as AddDomainResponse;
  return { ...added, operation: await settle(ctx.owner, added.operationId) };
}

describe("InstaticKit's own address", () => {
  test("a domain pointing at the server is routed next to the install address and becomes main only from itself", async () => {
    const ctx = await studioServer();
    expect(await addresses(ctx)).toMatchObject({
      install: { hostname: "studio.test", origin: ORIGIN, isPrimary: true },
      primaryOrigin: ORIGIN,
      server: { hostId: ctx.hostId, online: true },
      targetAddresses: [TEST_SERVER_IP],
      items: [],
    });

    ctx.dns.set(DOMAIN, [TEST_SERVER_IP]);
    const added = await addDomain(ctx);
    expect(added.operation.status).toBe("succeeded");
    expect((await addresses(ctx)).items).toMatchObject([{ hostname: DOMAIN, status: "active", isPrimary: false, certificateState: "untrusted" }]);
    expect(studioHosts(ctx)).toEqual(["studio.test", DOMAIN]);

    // Requests from the new address are now InstaticKit's own; other origins still aren't.
    const fromDomain = (path: string, body: unknown) => ctx.owner.request("POST", path, body, { origin: DOMAIN_ORIGIN });
    expect((await ctx.owner.request("POST", "/api/v1/studio/primary-address", { domainId: added.domain.id }, { origin: "https://evil.example" })).status).toBe(403);

    // Making it the main address works only from that address, which proves it reaches Studio.
    const fromInstall = await ctx.owner.post("/api/v1/studio/primary-address", { domainId: added.domain.id });
    expect(fromInstall.status).toBe(409);
    expect(await fromInstall.text()).toContain(`Open InstaticKit at ${DOMAIN_ORIGIN}`);
    const made = await fromDomain("/api/v1/studio/primary-address", { domainId: added.domain.id });
    expect(made.status).toBe(200);
    expect(((await made.json()) as StudioAddressesResponse).primaryOrigin).toBe(DOMAIN_ORIGIN);

    // Server enrollment commands and invitation links now use the main address.
    const host = (await (await fromDomain("/api/v1/hosts", { name: "vps-2" })).json()) as CreateHostResponse;
    expect(host.enrollment.instaticKitUrl).toBe(DOMAIN_ORIGIN);
    const invitation = (await (await fromDomain("/api/v1/invitations", { email: "dev@example.com", role: "developer" })).json()) as CreateInvitationResponse;
    expect(invitation.url.startsWith(`${DOMAIN_ORIGIN}/invite?token=`)).toBe(true);

    // The install address keeps working, and can be made main again from itself.
    const back = await ctx.owner.post("/api/v1/studio/primary-address", { domainId: null });
    expect(back.status).toBe(200);
    expect(((await back.json()) as StudioAddressesResponse).install.isPrimary).toBe(true);
  }, 60_000);

  test("a domain whose DNS points elsewhere is refused before it is routed, and can be checked again", async () => {
    const ctx = await studioServer();
    ctx.dns.set(DOMAIN, ["198.51.100.7"]);
    const added = await addDomain(ctx);
    expect(added.operation).toMatchObject({ status: "failed", errorCode: "DNS_NOT_READY" });
    const [failed] = (await addresses(ctx)).items;
    expect(failed).toMatchObject({ status: "failed" });
    expect(failed?.errorMessage).toContain("198.51.100.7");
    expect(failed?.errorMessage).toContain(TEST_SERVER_IP);
    expect(studioHosts(ctx)).toEqual(["studio.test"]);
    // Not live, so not trusted as an origin.
    expect((await ctx.owner.request("POST", "/api/v1/studio/primary-address", { domainId: null }, { origin: DOMAIN_ORIGIN })).status).toBe(403);

    ctx.dns.set(DOMAIN, [TEST_SERVER_IP]);
    const { operationId } = (await (await ctx.owner.post(`/api/v1/studio/domains/${failed!.id}/check`)).json()) as { operationId: string };
    expect((await settle(ctx.owner, operationId)).status).toBe("succeeded");
    expect((await addresses(ctx)).items[0]?.status).toBe("active");
  }, 60_000);

  test("removing the main domain stops routing it and makes the install address main again", async () => {
    const ctx = await studioServer();
    ctx.dns.set(DOMAIN, [TEST_SERVER_IP]);
    const added = await addDomain(ctx);
    await ctx.owner.request("POST", "/api/v1/studio/primary-address", { domainId: added.domain.id }, { origin: DOMAIN_ORIGIN });

    const response = await ctx.owner.post(`/api/v1/studio/domains/${added.domain.id}/remove`);
    expect(response.status).toBe(202);
    expect((await settle(ctx.owner, ((await response.json()) as { operationId: string }).operationId)).status).toBe("succeeded");
    expect(await addresses(ctx)).toMatchObject({ install: { isPrimary: true }, primaryOrigin: ORIGIN, items: [] });
    expect(studioHosts(ctx)).toEqual(["studio.test"]);
    expect((await ctx.owner.request("POST", "/api/v1/studio/primary-address", { domainId: null }, { origin: DOMAIN_ORIGIN })).status).toBe(403);
  }, 60_000);

  test("sites and InstaticKit never share an address", async () => {
    const ctx = await studioServer();
    const site = await createSite(ctx, "Alpha");
    const instanceId = site.project.instance!.id;
    ctx.dns.set(DOMAIN, [TEST_SERVER_IP]);
    await addDomain(ctx);

    const siteDomain = await ctx.owner.post(`/api/v1/instances/${instanceId}/domains`, { hostname: DOMAIN });
    expect(siteDomain.status).toBe(400);
    expect(await siteDomain.text()).toContain("InstaticKit's own address");

    for (const hostname of ["alpha.sites.test", "studio.test", DOMAIN]) {
      expect((await ctx.owner.post("/api/v1/studio/domains", { hostname })).status).toBe(400);
    }
  }, 60_000);

  test("only the owner changes it, and only once the server running Studio is enrolled", async () => {
    // A server whose agent doesn't route InstaticKit.
    const plain = await studio();
    expect((await addresses(plain)).server).toBeNull();
    const refused = await plain.owner.post("/api/v1/studio/domains", { hostname: DOMAIN });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("The server InstaticKit runs on isn't connected yet");
    expect(await db.select().from(studioDomains)).toEqual([]);

    const me = (await (await plain.owner.get("/api/v1/me")).json()) as { workspace: { id: string } };
    await seedMember(me.workspace.id, "admin", "admin@example.com");
    const admin = plain.client();
    await admin.post("/api/v1/auth/login", { email: "admin@example.com", password: "another-long-password" });
    expect((await admin.get("/api/v1/studio/addresses")).status).toBe(200);
    expect((await admin.post("/api/v1/studio/domains", { hostname: DOMAIN })).status).toBe(403);
  }, 60_000);
});
