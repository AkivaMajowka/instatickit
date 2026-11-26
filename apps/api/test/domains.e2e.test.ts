import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { AddDomainResponse, DomainsResponse, MeResponse } from "@instatickit/shared";
import { ORIGIN, resetSchema, seedMember, truncateAll } from "./harness";
import { TEST_SERVER_IP, createSite, project, settle, stopStudios, studio, type Studio } from "./studio";

beforeAll(resetSchema);
beforeEach(truncateAll);
afterEach(stopStudios);

const DOMAIN = "www.alpha.example";

async function site(ctx: Studio) {
  const alpha = await createSite(ctx, "Alpha");
  return { projectId: alpha.project.id, instanceId: alpha.project.instance!.id, container: `instatickit-${alpha.project.instance!.id}-app` };
}

async function addDomain(ctx: Studio, instanceId: string, hostname = DOMAIN) {
  const response = await ctx.owner.post(`/api/v1/instances/${instanceId}/domains`, { hostname });
  expect(response.status).toBe(202);
  const added = (await response.json()) as AddDomainResponse;
  return { ...added, operation: await settle(ctx.owner, added.operationId) };
}

async function listDomains(ctx: Studio, instanceId: string) {
  return (await (await ctx.owner.get(`/api/v1/instances/${instanceId}/domains`)).json()) as DomainsResponse;
}

const origins = (ctx: Studio, container: string) => ctx.docker.envOf(container).PUBLIC_ORIGIN?.split(",");
const routedHosts = (ctx: Studio) =>
  ((ctx.docker.edgeConfigs.at(-1) as any).apps.http.servers.edge.routes as any[]).flatMap((route) => route.match?.[0]?.host ?? []);

describe("custom domains on a Docker site", () => {
  test("a domain pointing at the server goes live: route, origins, certificate", async () => {
    const ctx = await studio();
    const alpha = await site(ctx);
    ctx.dns.set(DOMAIN, [TEST_SERVER_IP]);
    const before = ctx.docker.containers.get(alpha.container)!.id;

    const added = await addDomain(ctx, alpha.instanceId);
    expect(added.domain).toMatchObject({ hostname: DOMAIN, status: "activating", isPrimary: false });
    expect(added.operation.status).toBe("succeeded");

    const [domain] = (await listDomains(ctx, alpha.instanceId)).items;
    expect(domain).toMatchObject({ status: "active", certificateState: "untrusted", certificateIssuer: "Caddy Local Authority" });
    // Instatic must accept logins from the new address, so it is in PUBLIC_ORIGIN, after the primary.
    expect(origins(ctx, alpha.container)).toEqual(["https://alpha.sites.test", `https://${DOMAIN}`]);
    expect(ctx.docker.containers.get(alpha.container)!.id).not.toBe(before);
    expect(routedHosts(ctx)).toContain(DOMAIN);
    // The default hostname stays the primary address until the user picks another.
    expect((await project(ctx.owner, alpha.projectId)).instance?.publicUrl).toBe("https://alpha.sites.test");
  }, 60_000);

  test("a domain whose DNS points elsewhere is refused before anything changes, and can be checked again", async () => {
    const ctx = await studio();
    const alpha = await site(ctx);
    ctx.dns.set(DOMAIN, ["198.51.100.7"]);
    const before = ctx.docker.containers.get(alpha.container)!.id;

    const added = await addDomain(ctx, alpha.instanceId);
    expect(added.operation).toMatchObject({ status: "failed", errorCode: "DNS_NOT_READY" });
    const [failed] = (await listDomains(ctx, alpha.instanceId)).items;
    expect(failed?.status).toBe("failed");
    expect(failed?.errorMessage).toContain("198.51.100.7");
    expect(failed?.errorMessage).toContain(TEST_SERVER_IP);
    expect(ctx.docker.containers.get(alpha.container)!.id).toBe(before);
    expect(routedHosts(ctx)).not.toContain(DOMAIN);
    expect((await project(ctx.owner, alpha.projectId)).instance?.status).toBe("awaiting_setup");

    // The user fixes DNS and checks again.
    ctx.dns.set(DOMAIN, [TEST_SERVER_IP]);
    const { operationId } = (await (await ctx.owner.post(`/api/v1/domains/${failed!.id}/check`)).json()) as { operationId: string };
    expect((await settle(ctx.owner, operationId)).status).toBe("succeeded");
    expect((await listDomains(ctx, alpha.instanceId)).items[0]?.status).toBe("active");
  }, 60_000);

  test("a DNS lookup that fails on the server is reported at once, not retried silently", async () => {
    const ctx = await studio();
    const alpha = await site(ctx);
    ctx.dns.set(DOMAIN, Object.assign(new Error("queryA ESERVFAIL www.alpha.example"), { code: "ESERVFAIL" }));
    const added = await addDomain(ctx, alpha.instanceId);
    expect(added.operation).toMatchObject({ status: "failed", errorCode: "DNS_LOOKUP_FAILED", attempt: 1 });
    const [failed] = (await listDomains(ctx, alpha.instanceId)).items;
    expect(failed?.errorMessage).toContain("Couldn't look up www.alpha.example from the site's server");
    expect(failed?.errorMessage).toContain("ESERVFAIL");
  }, 60_000);

  test("a domain that doesn't resolve yet says what record to create", async () => {
    const ctx = await studio();
    const alpha = await site(ctx);
    const added = await addDomain(ctx, alpha.instanceId);
    expect(added.operation).toMatchObject({ status: "failed", errorCode: "DNS_NOT_READY" });
    const listed = await listDomains(ctx, alpha.instanceId);
    expect(listed.items[0]?.errorMessage).toContain("doesn't resolve yet");
    expect(listed.items[0]?.errorMessage).toContain("CNAME to alpha.sites.test");
    expect(listed.target.hostname).toBe("alpha.sites.test");
  }, 60_000);

  test("making a domain primary moves it first in the origins and into the site's links, and back", async () => {
    const ctx = await studio();
    const alpha = await site(ctx);
    ctx.dns.set(DOMAIN, [TEST_SERVER_IP]);
    const { domain } = await addDomain(ctx, alpha.instanceId);
    const setPrimary = async (domainId: string | null) => {
      const response = await ctx.owner.post(`/api/v1/instances/${alpha.instanceId}/primary-address`, { domainId });
      expect(response.status).toBe(202);
      expect((await settle(ctx.owner, ((await response.json()) as { operationId: string }).operationId)).status).toBe("succeeded");
    };

    await setPrimary(domain.id);
    expect(origins(ctx, alpha.container)).toEqual([`https://${DOMAIN}`, "https://alpha.sites.test"]);
    expect((await project(ctx.owner, alpha.projectId)).instance).toMatchObject({ publicUrl: `https://${DOMAIN}`, adminUrl: `https://${DOMAIN}/admin` });
    expect((await listDomains(ctx, alpha.instanceId)).items[0]?.isPrimary).toBe(true);

    await setPrimary(null);
    expect(origins(ctx, alpha.container)).toEqual(["https://alpha.sites.test", `https://${DOMAIN}`]);
    expect((await project(ctx.owner, alpha.projectId)).instance?.publicUrl).toBe("https://alpha.sites.test");
  }, 60_000);

  test("removing a domain takes it out of the route and origins, and frees it for another site", async () => {
    const ctx = await studio();
    const alpha = await site(ctx);
    ctx.dns.set(DOMAIN, [TEST_SERVER_IP]);
    const { domain } = await addDomain(ctx, alpha.instanceId);
    await ctx.owner.post(`/api/v1/instances/${alpha.instanceId}/primary-address`, { domainId: domain.id }).then(async (r) => settle(ctx.owner, ((await r.json()) as { operationId: string }).operationId));

    const { operationId } = (await (await ctx.owner.post(`/api/v1/domains/${domain.id}/remove`)).json()) as { operationId: string };
    expect((await settle(ctx.owner, operationId)).status).toBe("succeeded");
    expect((await listDomains(ctx, alpha.instanceId)).items).toHaveLength(0);
    expect(origins(ctx, alpha.container)).toEqual(["https://alpha.sites.test"]);
    expect(routedHosts(ctx)).not.toContain(DOMAIN);
    // It was primary: the default hostname takes over the links.
    expect((await project(ctx.owner, alpha.projectId)).instance?.publicUrl).toBe("https://alpha.sites.test");

    const beta = await createSite(ctx, "Beta");
    expect((await addDomain(ctx, beta.project.instance!.id)).operation.status).toBe("succeeded");
  }, 60_000);

  test("removing a domain waits for the restarted site, and says so when it doesn't come back", async () => {
    const ctx = await studio();
    const alpha = await site(ctx);
    ctx.dns.set(DOMAIN, [TEST_SERVER_IP]);
    const { domain } = await addDomain(ctx, alpha.instanceId);

    // The recreated container never becomes healthy: the removal must not claim success.
    ctx.docker.startHealth = "unhealthy";
    const { operationId } = (await (await ctx.owner.post(`/api/v1/domains/${domain.id}/remove`)).json()) as { operationId: string };
    expect(await settle(ctx.owner, operationId)).toMatchObject({ status: "failed", errorCode: "INSTANCE_UNHEALTHY" });
    expect((await project(ctx.owner, alpha.projectId)).instance?.status).toBe("failed");
  }, 60_000);

  test("finishing setup keeps the domain routed", async () => {
    const ctx = await studio();
    const alpha = await site(ctx);
    ctx.dns.set(DOMAIN, [TEST_SERVER_IP]);
    await addDomain(ctx, alpha.instanceId);
    const { operationId } = (await (await ctx.owner.post(`/api/v1/instances/${alpha.instanceId}/setup-complete`)).json()) as { operationId: string };
    expect((await settle(ctx.owner, operationId)).status).toBe("succeeded");
    expect(routedHosts(ctx)).toContain(DOMAIN);
  }, 60_000);

  test("addresses that belong to someone else, or to InstaticKit, are refused", async () => {
    const ctx = await studio();
    const alpha = await site(ctx);
    const beta = { instanceId: (await createSite(ctx, "Beta")).project.instance!.id };
    const attempt = (instanceId: string, hostname: string) => ctx.owner.post(`/api/v1/instances/${instanceId}/domains`, { hostname });

    expect((await attempt(alpha.instanceId, "not a domain")).status).toBe(400);
    expect((await attempt(alpha.instanceId, new URL(ORIGIN).hostname)).status).toBe(400);
    // Under the base domain: those are the sites' default addresses.
    expect((await attempt(alpha.instanceId, "other.sites.test")).status).toBe(400);
    expect((await attempt(alpha.instanceId, "sites.test")).status).toBe(400);

    ctx.dns.set(DOMAIN, [TEST_SERVER_IP]);
    await addDomain(ctx, alpha.instanceId);
    const taken = await attempt(beta.instanceId, DOMAIN.toUpperCase());
    expect(taken.status).toBe(400);
    expect(JSON.stringify(await taken.json())).toContain("already attached");
  }, 60_000);

  test("deleting the site removes its domains and frees their names", async () => {
    const ctx = await studio();
    const alpha = await site(ctx);
    ctx.dns.set(DOMAIN, [TEST_SERVER_IP]);
    await addDomain(ctx, alpha.instanceId);
    const { operationIds } = (await (await ctx.owner.post(`/api/v1/projects/${alpha.projectId}/delete`, {})).json()) as { operationIds: string[] };
    expect((await settle(ctx.owner, operationIds[0]!)).status).toBe("succeeded");
    const beta = await createSite(ctx, "Beta");
    expect((await addDomain(ctx, beta.project.instance!.id)).operation.status).toBe("succeeded");
  }, 60_000);

  test("viewers can see domains but not change them", async () => {
    const ctx = await studio();
    const alpha = await site(ctx);
    const me = (await (await ctx.owner.get("/api/v1/me")).json()) as MeResponse;
    const { user, password } = await seedMember(me.workspace.id, "viewer", "viewer@example.com");
    const viewer = ctx.client();
    await viewer.post("/api/v1/auth/login", { email: user.email, password });
    expect((await viewer.get(`/api/v1/instances/${alpha.instanceId}/domains`)).status).toBe(200);
    expect((await viewer.post(`/api/v1/instances/${alpha.instanceId}/domains`, { hostname: DOMAIN })).status).toBe(403);
  }, 60_000);
});
