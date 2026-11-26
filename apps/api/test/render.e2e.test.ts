import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { domains, instanceSecrets, instances, providerConnections } from "@instatickit/db";
import { quietLogger } from "@instatickit/operations/testing";
import type { AddDomainResponse, CreateProjectResponse, DomainsResponse, InstanceDto, InstanceLogsResponse, ListResponse, OperationDto, ProjectDto, ProviderConnectionDto, ProviderSnapshotsResponse, RenderWorkspaceDto } from "@instatickit/shared";
import { eq } from "drizzle-orm";
import { FakeRender } from "../../../packages/providers/test/fake-render";
import { renderHandlers } from "../../worker/src/handlers/render";
import { createWorker } from "../../worker/src/worker";
import { OWNER, TEST_SECRET_BOX, db, makeApp, resetSchema, truncateAll, type TestClient } from "./harness";
import { decryptedKey } from "./studio";

beforeAll(resetSchema);
beforeEach(truncateAll);

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

async function renderStudio(render = new FakeRender()) {
  const harness = makeApp({ renderFetch: render.fetch as typeof fetch });
  const owner = harness.client();
  await owner.post("/api/v1/setup", OWNER);
  const worker = createWorker({
    db,
    log: quietLogger(),
    workerId: "render-worker",
    pollMs: 20,
    handlers: renderHandlers({ db, secretBox: TEST_SECRET_BOX, renderFetch: render.fetch as typeof fetch, siteFetch: render.siteFetch, pollMs: 5 }),
  });
  worker.start();
  stops.push(() => worker.stop(500));
  return { ...harness, owner, render };
}
type Ctx = Awaited<ReturnType<typeof renderStudio>>;

async function settle(owner: TestClient, operationId: string): Promise<OperationDto> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const operation = (await (await owner.get(`/api/v1/operations/${operationId}`)).json()) as OperationDto;
    if (["succeeded", "failed", "needs_attention", "cancelled"].includes(operation.status)) return operation;
    await Bun.sleep(30);
  }
  throw new Error(`operation ${operationId} did not finish`);
}

async function connect(ctx: Ctx) {
  const response = await ctx.owner.post("/api/v1/provider-connections/render", { token: ctx.render.apiKey });
  expect(response.status).toBe(201);
  return (await response.json()) as ProviderConnectionDto;
}

async function createSite(ctx: Ctx, connectionId: string, name = "Alpha", version = "0.0.20") {
  const response = await ctx.owner.post("/api/v1/projects", { name, providerConnectionId: connectionId, instaticVersion: version });
  expect(response.status).toBe(202);
  const created = (await response.json()) as CreateProjectResponse;
  return { ...created, operation: await settle(ctx.owner, created.operationId) };
}

const project = async (owner: TestClient, id: string) => (await (await owner.get(`/api/v1/projects/${id}`)).json()) as ProjectDto;
const act = async (owner: TestClient, path: string, body?: unknown) => settle(owner, ((await (await owner.post(path, body)).json()) as { operationId: string }).operationId);

describe("connecting a Render account", () => {
  test("a key is verified, bound to one workspace, stored encrypted, and never returned", async () => {
    const ctx = await renderStudio();
    expect((await ctx.owner.post("/api/v1/provider-connections/render", { token: "rnd_wrong_key" })).status).toBe(400);
    const connection = await connect(ctx);
    expect(connection).toMatchObject({ providerId: "render", status: "valid", hasRoom: true, displayName: "Render · Test team" });
    expect(connection.warnings.join(" ")).toContain("paid instance type");
    const [row] = await db.select().from(providerConnections);
    expect(row).toMatchObject({ providerAccountRef: "tea_test" });
    expect(row!.encryptedCredentials).not.toContain(ctx.render.apiKey);
    expect(await (await ctx.owner.get("/api/v1/provider-connections")).text()).not.toContain(ctx.render.apiKey);
    expect(ctx.logs.join("\n")).not.toContain(ctx.render.apiKey);
  });

  test("a key reaching several workspaces needs one chosen, and is warned about", async () => {
    const render = new FakeRender();
    render.owners.push({ id: "tea_other", name: "Other team", type: "team" });
    const ctx = await renderStudio(render);
    const listed = (await (await ctx.owner.post("/api/v1/provider-connections/render/workspaces", { token: render.apiKey })).json()) as ListResponse<RenderWorkspaceDto>;
    expect(listed.items.map((workspace) => workspace.name)).toEqual(["Test team", "Other team"]);

    const unchosen = await ctx.owner.post("/api/v1/provider-connections/render", { token: render.apiKey });
    expect(unchosen.status).toBe(400);
    expect(JSON.stringify(await unchosen.json())).toContain("reaches 2 Render workspaces");
    const chosen = (await (await ctx.owner.post("/api/v1/provider-connections/render", { token: render.apiKey, ownerId: "tea_other" })).json()) as ProviderConnectionDto;
    expect(chosen.displayName).toBe("Render · Other team");
    expect(chosen.warnings.join(" ")).toContain("reaches 2 Render workspaces");
  });
});

describe("a site on Render", () => {
  test("is created with the Render profile, on a paid instance with a disk, and goes live", async () => {
    const ctx = await renderStudio();
    const connection = await connect(ctx);
    const site = await createSite(ctx, connection.id);
    expect(site.operation.status).toBe("succeeded");

    const [service] = ctx.render.liveServices();
    const id = site.project.instance!.id;
    // The address can't be guessed from the slug: part of the random instance ID is in it.
    expect(service!.name).toBe(`alpha-${id.slice(0, 8)}`);
    expect(service).toMatchObject({ ownerId: "tea_test", plan: "starter", imagePath: "ghcr.io/corebunch/instatic:0.0.20", healthCheckPath: "/health" });
    expect(service!.disk).toMatchObject({ mountPath: "/app/storage", sizeGB: 1 });
    expect(service!.env).toMatchObject({
      PORT: "10000",
      DATABASE_URL: "sqlite:/app/storage/data/cms.db",
      UPLOADS_DIR: "/app/storage/uploads",
      INSTATIC_SECRET_KEY: await decryptedKey(id),
    });
    // Render provides the address itself; InstaticKit doesn't pin PUBLIC_ORIGIN.
    expect(service!.env.PUBLIC_ORIGIN).toBeUndefined();
    expect((await project(ctx.owner, site.project.id)).instance).toMatchObject({
      providerId: "render",
      status: "awaiting_setup",
      health: "healthy",
      publicUrl: `https://${service!.name}.onrender.com`,
    });
  }, 60_000);

  test("Render's brief 502 right after going live is waited out", async () => {
    const render = new FakeRender();
    render.early502 = true;
    const ctx = await renderStudio(render);
    const site = await createSite(ctx, (await connect(ctx)).id);
    expect(site.operation.status).toBe("succeeded");
  }, 60_000);

  test("an update switches the image, keeps variables, disk and key; a failed deploy marks the site failed", async () => {
    const ctx = await renderStudio();
    const site = await createSite(ctx, (await connect(ctx)).id);
    const id = site.project.instance!.id;
    const [service] = ctx.render.liveServices();
    const before = { env: { ...service!.env }, disk: service!.disk };

    expect((await act(ctx.owner, `/api/v1/instances/${id}/deploy`, { instaticVersion: "0.0.21" })).status).toBe("succeeded");
    expect(service).toMatchObject({ imagePath: "ghcr.io/corebunch/instatic:0.0.21", env: before.env, disk: before.disk });
    expect((await project(ctx.owner, site.project.id)).instance?.instaticVersion).toBe("0.0.21");

    ctx.render.deployOutcome = ["created", "update_in_progress", "update_failed"];
    const failed = await act(ctx.owner, `/api/v1/instances/${id}/deploy`, { instaticVersion: "0.0.22" });
    expect(failed).toMatchObject({ status: "failed", errorCode: "RENDER_DEPLOY_FAILED" });
    expect((await project(ctx.owner, site.project.id)).instance?.status).toBe("failed");
  }, 60_000);

  test("stop suspends, restart resumes; logs come from Render", async () => {
    const ctx = await renderStudio();
    const site = await createSite(ctx, (await connect(ctx)).id);
    const id = site.project.instance!.id;
    expect((await act(ctx.owner, `/api/v1/instances/${id}/stop`)).status).toBe("succeeded");
    expect(ctx.render.liveServices()[0]!.suspended).toBe(true);
    expect((await project(ctx.owner, site.project.id)).instance?.status).toBe("stopped");
    expect((await act(ctx.owner, `/api/v1/instances/${id}/restart`)).status).toBe("succeeded");
    expect(ctx.render.liveServices()[0]!.suspended).toBe(false);
    expect((await project(ctx.owner, site.project.id)).instance).toMatchObject({ status: "awaiting_setup", health: "healthy" });
    const logs = (await (await ctx.owner.get(`/api/v1/instances/${id}/logs`)).json()) as InstanceLogsResponse;
    expect(logs.lines[0]?.message).toContain("Listening");
  }, 60_000);

  test("deleting keeps the service suspended by default, or deletes it and its disk", async () => {
    const ctx = await renderStudio();
    const connection = await connect(ctx);
    const kept = await createSite(ctx, connection.id, "Kept");
    const removal = (await (await ctx.owner.post(`/api/v1/projects/${kept.project.id}/delete`, {})).json()) as { operationIds: string[] };
    expect((await settle(ctx.owner, removal.operationIds[0]!)).status).toBe("succeeded");
    expect(ctx.render.liveServices()).toEqual([expect.objectContaining({ suspended: true })]);

    const gone = await createSite(ctx, connection.id, "Gone");
    const destroy = (await (await ctx.owner.post(`/api/v1/projects/${gone.project.id}/delete`, { destroyData: true, confirmSlug: "gone" })).json()) as { operationIds: string[] };
    expect((await settle(ctx.owner, destroy.operationIds[0]!)).status).toBe("succeeded");
    expect(ctx.render.liveServices().map((service) => service.name)).toEqual([`kept-${kept.project.instance!.id.slice(0, 8)}`]);
    expect(await db.select().from(instanceSecrets).where(eq(instanceSecrets.instanceId, gone.project.instance!.id))).toHaveLength(0);
  }, 60_000);

  test("a revoked key fails the next action clearly and marks the account", async () => {
    const ctx = await renderStudio();
    const site = await createSite(ctx, (await connect(ctx)).id);
    ctx.render.apiKey = "rnd_rotated";
    expect(await act(ctx.owner, `/api/v1/instances/${site.project.instance!.id}/restart`)).toMatchObject({ status: "failed", errorCode: "RENDER_AUTH_FAILED", attempt: 1 });
    const [listed] = ((await (await ctx.owner.get("/api/v1/provider-connections")).json()) as ListResponse<ProviderConnectionDto>).items;
    expect(listed?.status).toBe("invalid");
  }, 60_000);
});

describe("a Render site changed in Render's dashboard", () => {
  async function liveSite() {
    const ctx = await renderStudio();
    const site = await createSite(ctx, (await connect(ctx)).id);
    const id = site.project.instance!.id;
    const [row] = await db.select().from(instances).where(eq(instances.id, id));
    const serviceId = (row!.providerResourceRef as { serviceId: string }).serviceId;
    const check = async () => (await (await ctx.owner.post(`/api/v1/instances/${id}/check`)).json()) as InstanceDto["drift"];
    expect(await check()).toMatchObject({ state: "in_sync" });
    return { ctx, id, serviceId, check, projectId: site.project.id };
  }

  test("a deleted service is lost data, and the site can still be deleted from InstaticKit", async () => {
    const site = await liveSite();
    site.ctx.render.deleteServiceOutside(site.serviceId);
    expect((await site.check()).problems).toEqual([expect.objectContaining({ resource: "Render service", dataLost: true })]);
    const destroy = (await (await site.ctx.owner.post(`/api/v1/projects/${site.projectId}/delete`, { destroyData: true, confirmSlug: "alpha" })).json()) as { operationIds: string[] };
    expect((await settle(site.ctx.owner, destroy.operationIds[0]!)).status).toBe("succeeded");
  }, 60_000);

  test("a deleted disk is lost data", async () => {
    const disk = await liveSite();
    disk.ctx.render.deleteDiskOutside(disk.serviceId);
    expect((await disk.check()).problems).toContainEqual(expect.objectContaining({ resource: "Render disk", dataLost: true }));
  }, 60_000);

  test("a service suspended in Render is noticed, and a restart resumes it", async () => {
    const suspended = await liveSite();
    suspended.ctx.render.suspendOutside(suspended.serviceId);
    expect((await suspended.check()).problems).toEqual([expect.objectContaining({ problem: "stopped" })]);
    expect((await act(suspended.ctx.owner, `/api/v1/instances/${suspended.id}/restart`)).status).toBe("succeeded");
    expect(await suspended.check()).toMatchObject({ state: "in_sync" });
  }, 60_000);

  test("a failed deploy is reported as failed, not missing", async () => {
    const failed = await liveSite();
    failed.ctx.render.failLatestDeploy(failed.serviceId);
    expect((await failed.check()).problems).toEqual([expect.objectContaining({ problem: "failed" })]);
  }, 60_000);
});

describe("Render disk snapshots", () => {
  test("Render's daily snapshots are listed newest first, and one restores the disk after typing the slug", async () => {
    const ctx = await renderStudio();
    const site = await createSite(ctx, (await connect(ctx)).id);
    const id = site.project.instance!.id;
    const [service] = ctx.render.liveServices();
    const diskId = service!.disk!.id;
    const list = async () => (await (await ctx.owner.get(`/api/v1/instances/${id}/snapshots`)).json()) as ProviderSnapshotsResponse;

    expect(await list()).toMatchObject({ items: [], reason: expect.stringContaining("within a day") });
    ctx.render.diskContent.set(diskId, "monday");
    const monday = ctx.render.takeSnapshot(service!.id, "2026-11-09T03:00:00.000Z");
    ctx.render.diskContent.set(diskId, "tuesday");
    ctx.render.takeSnapshot(service!.id, "2026-11-10T03:00:00.000Z");
    ctx.render.diskContent.set(diskId, "broken");
    expect((await list()).items).toEqual([
      { key: expect.any(String), createdAt: "2026-11-10T03:00:00.000Z" },
      { key: expect.any(String), createdAt: "2026-11-09T03:00:00.000Z" },
    ]);
    // Like Render's, keys change on every listing: snapshots are named by when they were taken.
    expect((await list()).items[1]!.key).not.toBe((await list()).items[1]!.key);

    const path = `/api/v1/instances/${id}/snapshots/restore`;
    expect((await ctx.owner.post(path, { snapshotCreatedAt: monday.createdAt, confirmSlug: "wrong" })).status).toBe(400);
    expect((await ctx.owner.post(path, { snapshotCreatedAt: "2026-10-01T03:00:00.000Z", confirmSlug: "alpha" })).status).toBe(409);
    const restored = await act(ctx.owner, path, { snapshotCreatedAt: monday.createdAt, confirmSlug: "alpha" });
    expect(restored.status).toBe("succeeded");
    // It waited for Render to restart the site before checking it, not just for the event.
    expect(restored.logs.map((log) => log.line)).toContain("Render restored the disk and is restarting the site.");
    expect(ctx.render.diskContent.get(diskId)).toBe("monday");
    expect((await project(ctx.owner, site.project.id)).instance).toMatchObject({ status: "awaiting_setup", health: "healthy" });
  }, 60_000);

  test("a restore Render refuses leaves the site as it was", async () => {
    const ctx = await renderStudio();
    const site = await createSite(ctx, (await connect(ctx)).id);
    const id = site.project.instance!.id;
    const [service] = ctx.render.liveServices();
    const snapshot = ctx.render.takeSnapshot(service!.id);
    ctx.render.refuseRestore = true;
    const accepted = (await (await ctx.owner.post(`/api/v1/instances/${id}/snapshots/restore`, { snapshotCreatedAt: snapshot.createdAt, confirmSlug: "alpha" })).json()) as { operationId: string };
    const failed = await settle(ctx.owner, accepted.operationId);
    expect(failed.status).toBe("failed");
    expect((await project(ctx.owner, site.project.id)).instance?.status).toBe("awaiting_setup");
  }, 60_000);
});

describe("custom domains on a Render site", () => {
  test("a domain waits for DNS, goes live once Render verifies it, can be primary, and is removed cleanly", async () => {
    const ctx = await renderStudio();
    const site = await createSite(ctx, (await connect(ctx)).id);
    const id = site.project.instance!.id;
    const [service] = ctx.render.liveServices();
    const onrender = `${service!.name}.onrender.com`;
    const deploys = () => ctx.render.calls.filter((call) => call === `POST /services/${service!.id}/deploys`).length;
    const domainsOf = async () => (await (await ctx.owner.get(`/api/v1/instances/${id}/domains`)).json()) as DomainsResponse;

    const listed = await domainsOf();
    expect(listed.target).toMatchObject({ kind: "render", hostname: onrender, apexAddress: "216.24.57.1" });
    expect((await ctx.owner.post(`/api/v1/instances/${id}/domains`, { hostname: "other.onrender.com" })).status).toBe(400);

    // DNS isn't pointed yet: the domain waits, and nothing is redeployed.
    const before = deploys();
    const added = (await (await ctx.owner.post(`/api/v1/instances/${id}/domains`, { hostname: "shop.example.org" })).json()) as AddDomainResponse;
    expect((await settle(ctx.owner, added.operationId)).status).toBe("succeeded");
    expect((await domainsOf()).items[0]).toMatchObject({ hostname: "shop.example.org", status: "pending_dns", errorMessage: expect.stringContaining("CNAME") });
    expect(ctx.render.domains.get("shop.example.org")).toMatchObject({ serviceId: service!.id, verified: false });
    expect(deploys()).toBe(before);
    expect(service!.env.PUBLIC_ORIGIN).toBeUndefined();

    // Once DNS points at Render, checking again verifies it and lets Instatic accept the address.
    ctx.render.dnsReady.add("shop.example.org");
    expect((await act(ctx.owner, `/api/v1/domains/${added.domain.id}/check`)).status).toBe("succeeded");
    expect((await domainsOf()).items[0]).toMatchObject({ status: "active", certificateState: "trusted", certificateIssuer: "Render" });
    expect(service!.env.PUBLIC_ORIGIN).toBe(`https://${onrender},https://shop.example.org`);
    expect(deploys()).toBe(before + 1);

    // Checking a live domain again doesn't redeploy.
    expect((await act(ctx.owner, `/api/v1/domains/${added.domain.id}/check`)).status).toBe("succeeded");
    expect(deploys()).toBe(before + 1);

    // As the primary address, it comes first, and the site's URLs use it.
    expect((await act(ctx.owner, `/api/v1/instances/${id}/primary-address`, { domainId: added.domain.id })).status).toBe("succeeded");
    expect(service!.env.PUBLIC_ORIGIN).toBe(`https://shop.example.org,https://${onrender}`);
    expect((await project(ctx.owner, site.project.id)).instance).toMatchObject({ publicUrl: "https://shop.example.org", adminUrl: "https://shop.example.org/admin" });

    // Removed: gone from Render, and the site falls back to Render's own address.
    expect((await act(ctx.owner, `/api/v1/domains/${added.domain.id}/remove`)).status).toBe("succeeded");
    expect(ctx.render.domains.has("shop.example.org")).toBe(false);
    expect(service!.env.PUBLIC_ORIGIN).toBeUndefined();
    expect((await domainsOf()).items).toEqual([]);
    expect((await project(ctx.owner, site.project.id)).instance?.publicUrl).toBe(`https://${onrender}`);
  }, 60_000);

  test("deleting the site releases its domain, so another site can use it", async () => {
    const ctx = await renderStudio();
    const connection = await connect(ctx);
    const site = await createSite(ctx, connection.id);
    const id = site.project.instance!.id;
    const added = (await (await ctx.owner.post(`/api/v1/instances/${id}/domains`, { hostname: "shop.example.org" })).json()) as AddDomainResponse;
    expect((await settle(ctx.owner, added.operationId)).status).toBe("succeeded");
    ctx.render.dnsReady.add("shop.example.org");
    expect((await act(ctx.owner, `/api/v1/domains/${added.domain.id}/check`)).status).toBe("succeeded");

    const deleted = (await (await ctx.owner.post(`/api/v1/projects/${site.project.id}/delete`, {})).json()) as { operationIds: string[] };
    expect((await settle(ctx.owner, deleted.operationIds[0]!)).status).toBe("succeeded");
    const [row] = await db.select().from(domains).where(eq(domains.id, added.domain.id));
    expect(row).toMatchObject({ status: "removed", isPrimary: false });
  }, 60_000);

  test("removing a domain that never went live doesn't redeploy", async () => {
    const ctx = await renderStudio();
    const site = await createSite(ctx, (await connect(ctx)).id);
    const id = site.project.instance!.id;
    const [service] = ctx.render.liveServices();
    const added = (await (await ctx.owner.post(`/api/v1/instances/${id}/domains`, { hostname: "example.org" })).json()) as AddDomainResponse;
    await settle(ctx.owner, added.operationId);
    // A root domain brings its www redirect along at Render.
    expect([...ctx.render.domains.keys()].sort()).toEqual(["example.org", "www.example.org"]);
    const deploys = ctx.render.calls.length;
    expect((await act(ctx.owner, `/api/v1/domains/${added.domain.id}/remove`)).status).toBe("succeeded");
    expect(ctx.render.domains.size).toBe(0);
    expect(ctx.render.calls.slice(deploys).some((call) => call.endsWith("/deploys") && call.startsWith("POST"))).toBe(false);
    expect(service!.env.PUBLIC_ORIGIN).toBeUndefined();
  }, 60_000);
});
