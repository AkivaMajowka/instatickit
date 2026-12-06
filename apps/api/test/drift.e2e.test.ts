import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { activityEvents, environments, hosts, instances, projects } from "@instatickit/db";
import { checkAll, readInstaticName, startDriftChecks, syncProjectName } from "@instatickit/drift";
import { quietLogger } from "@instatickit/operations/testing";
import type { CreateProjectResponse, InstanceDto, OperationDto, ProjectDto, ProviderConnectionDto } from "@instatickit/shared";
import { eq, sql } from "drizzle-orm";
import { FakeRailway } from "../../../packages/providers/test/fake-railway";
import { railwayHandlers } from "../../worker/src/handlers/railway";
import { createWorker } from "../../worker/src/worker";
import { OWNER, TEST_SECRET_BOX, db, makeApp, resetSchema, truncateAll, type TestClient } from "./harness";
import { createSite, project, settle, stopSystems, system, type System } from "./system";

beforeAll(resetSchema);
beforeEach(truncateAll);
afterEach(stopSystems);

type Drift = InstanceDto["drift"];

const notFound = async () => new Response(null, { status: 404 });

/** Checks until the result satisfies `done` (a heartbeat carries the host's latest inventory every 2 s in tests). */
async function checkUntil(owner: TestClient, instanceId: string, done: (drift: Drift) => boolean, timeoutMs = 10_000): Promise<Drift> {
  const deadline = Date.now() + timeoutMs;
  let last: Drift | undefined;
  while (Date.now() < deadline) {
    last = (await (await owner.post(`/api/v1/instances/${instanceId}/check`)).json()) as Drift;
    if (done(last)) return last;
    await Bun.sleep(250);
  }
  throw new Error(`drift check never matched; last: ${JSON.stringify(last)}`);
}

async function dockerSite(ctx: System) {
  const alpha = await createSite(ctx, "Alpha");
  const id = alpha.project.instance!.id;
  await checkUntil(ctx.owner, id, (drift) => drift.state === "in_sync");
  return { id, projectId: alpha.project.id };
}

describe("a Docker site changed by hand on its server", () => {
  test("a removed container is noticed, and recreating it brings the site back in sync", async () => {
    const ctx = await system();
    const site = await dockerSite(ctx);
    ctx.docker.containers.delete(`instatickit-${site.id}-app`);

    const drift = await checkUntil(ctx.owner, site.id, (result) => result.state === "drifted");
    expect(drift.problems).toEqual([expect.objectContaining({ resource: `instatickit-${site.id}-app`, problem: "missing" })]);
    expect(drift.problems[0]!.dataLost).toBeUndefined();
    const shown = (await project(ctx.owner, site.projectId)).instance!.drift;
    expect(shown).toMatchObject({ state: "drifted" });
    expect(shown.detail).toContain("outside InstaticKit");

    const { operationId } = (await (await ctx.owner.post(`/api/v1/instances/${site.id}/deploy`, { instaticVersion: "0.0.21" })).json()) as { operationId: string };
    expect((await settle(ctx.owner, operationId)).status).toBe("succeeded");
    await checkUntil(ctx.owner, site.id, (result) => result.state === "in_sync");
  }, 60_000);

  test("an inventory older than the site's last operation is not trusted, so a new site never looks changed", async () => {
    const ctx = await system();
    const alpha = await createSite(ctx, "Alpha");
    const id = alpha.project.instance!.id;
    await ctx.stopAgent();
    // The host's last report came before provisioning finished: it shows none of the site's resources.
    const finishedAt = new Date(alpha.operation.finishedAt!);
    await db.update(hosts).set({ inventoryJson: [], inventoryAt: new Date(finishedAt.getTime() - 1_000) }).where(eq(hosts.id, ctx.hostId));
    expect(((await (await ctx.owner.post(`/api/v1/instances/${id}/check`)).json()) as Drift).state).toBe("unchecked");
    expect(await db.select().from(activityEvents).where(eq(activityEvents.eventType, "instance.drift_detected"))).toHaveLength(0);

    // A report from after the operation is believed.
    await db.update(hosts).set({ inventoryAt: new Date() }).where(eq(hosts.id, ctx.hostId));
    expect(((await (await ctx.owner.post(`/api/v1/instances/${id}/check`)).json()) as Drift).state).toBe("drifted");
  }, 60_000);

  test("a deleted volume is reported as lost data, once in the activity log", async () => {
    const ctx = await system();
    const site = await dockerSite(ctx);
    ctx.docker.volumes.delete(`instatickit-${site.id}-data`);

    const drift = await checkUntil(ctx.owner, site.id, (result) => result.state === "drifted");
    expect(drift.problems).toContainEqual(expect.objectContaining({ resource: `instatickit-${site.id}-data`, problem: "missing", dataLost: true }));
    expect(drift.detail).toContain("data went with it");
    await ctx.owner.post(`/api/v1/instances/${site.id}/check`);
    const events = await db.select().from(activityEvents).where(eq(activityEvents.eventType, "instance.drift_detected"));
    expect(events).toHaveLength(1);
  }, 60_000);

  test("a container stopped by hand is noticed, and a restart fixes it", async () => {
    const ctx = await system();
    const site = await dockerSite(ctx);
    await ctx.docker.stopContainer(`instatickit-${site.id}-app`);

    const drift = await checkUntil(ctx.owner, site.id, (result) => result.state === "drifted");
    expect(drift.problems).toEqual([expect.objectContaining({ problem: "stopped" })]);
    const { operationId } = (await (await ctx.owner.post(`/api/v1/instances/${site.id}/restart`)).json()) as { operationId: string };
    expect((await settle(ctx.owner, operationId)).status).toBe("succeeded");
    await checkUntil(ctx.owner, site.id, (result) => result.state === "in_sync");
  }, 60_000);

  test("a host whose agent hasn't reported recently is unreachable, not drifted", async () => {
    const ctx = await system();
    const site = await dockerSite(ctx);
    await ctx.stopAgent();
    await db.update(hosts).set({ inventoryAt: sql`now() - interval '10 minutes'` }).where(eq(hosts.id, ctx.hostId));
    const drift = await checkUntil(ctx.owner, site.id, (result) => result.state !== "in_sync");
    expect(drift.state).toBe("unreachable");
    expect(drift.detail).toContain("hasn't reported recently");
  }, 60_000);

  test("the periodic check covers every site, but skips one that an operation is changing", async () => {
    const ctx = await system();
    const site = await dockerSite(ctx);
    ctx.docker.containers.delete(`instatickit-${site.id}-app`);
    await Bun.sleep(2_500); // the next heartbeat reports the removal

    // While an operation is in flight its changes are intentional: no drift recorded.
    await db.update(instances).set({ driftState: "unchecked" }).where(eq(instances.id, site.id));
    const { operationId } = (await (await ctx.owner.post(`/api/v1/instances/${site.id}/stop`)).json()) as { operationId: string };
    await checkAll({ db, secretBox: TEST_SECRET_BOX, siteFetch: notFound });
    const [during] = await db.select({ driftState: instances.driftState }).from(instances).where(eq(instances.id, site.id));
    expect(during?.driftState).toBe("unchecked");
    await settle(ctx.owner, operationId);

    const stop = startDriftChecks({ db, secretBox: TEST_SECRET_BOX, intervalMs: 50, siteFetch: notFound });
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && (await project(ctx.owner, site.projectId)).instance!.drift.state === "unchecked") await Bun.sleep(50);
    await stop();
    expect((await project(ctx.owner, site.projectId)).instance!.drift.state).toBe("drifted");
  }, 60_000);
});

describe("a project takes its name from its Instatic site", () => {
  /** A site whose Instatic setup is finished and that is open to visitors. */
  async function openSite(ctx: System) {
    const site = await dockerSite(ctx);
    await db.update(instances).set({ setupState: "acknowledged", status: "running" }).where(eq(instances.id, site.id));
    const [row] = await db.select().from(instances).where(eq(instances.id, site.id));
    return { ...site, instance: row! };
  }
  const named = (name: unknown) => {
    const asked: string[] = [];
    const siteFetch = async (url: string) => {
      asked.push(url);
      return Response.json({ name, faviconUrl: null });
    };
    return { asked, siteFetch };
  };
  const renames = async (projectId: string) =>
    (await db.select().from(activityEvents).where(eq(activityEvents.projectId, projectId))).filter((event) => event.eventType === "project.renamed");

  test("renaming the site in Instatic renames the project, once, and keeps its address", async () => {
    const ctx = await system();
    const site = await openSite(ctx);
    const before = await project(ctx.owner, site.projectId);
    const instatic = named("Alpha Hair Studio");

    expect(await syncProjectName({ db, secretBox: TEST_SECRET_BOX, siteFetch: instatic.siteFetch }, site.instance)).toBe("Alpha Hair Studio");
    expect(instatic.asked).toEqual([`${site.instance.publicUrl}/admin/api/cms/public-site`]);
    const after = await project(ctx.owner, site.projectId);
    expect(after.name).toBe("Alpha Hair Studio");
    expect(after.slug).toBe(before.slug);
    expect(after.instance!.hostname).toBe(before.instance!.hostname);
    expect((await renames(site.projectId)).map((event) => event.summary)).toEqual(["Alpha is now Alpha Hair Studio: the site was renamed in Instatic."]);

    // Nothing changed since: no second rename, no second entry in the activity log.
    await checkAll({ db, secretBox: TEST_SECRET_BOX, siteFetch: instatic.siteFetch });
    expect(await renames(site.projectId)).toHaveLength(1);
  }, 60_000);

  test("the periodic check picks up the new name", async () => {
    const ctx = await system();
    const site = await openSite(ctx);
    await checkAll({ db, secretBox: TEST_SECRET_BOX, siteFetch: named("Beta").siteFetch });
    expect((await project(ctx.owner, site.projectId)).name).toBe("Beta");
  }, 60_000);

  test("with no name to go by, the project keeps its own", async () => {
    const ctx = await system();
    const site = await openSite(ctx);
    const deps = (siteFetch: (url: string) => Promise<Response>) => ({ db, secretBox: TEST_SECRET_BOX, siteFetch });
    const answers: [string, (url: string) => Promise<Response>][] = [
      ["not named yet", named("My Site").siteFetch],
      ["fresh install, no site yet", named(null).siteFetch],
      ["blank", named("   ").siteFetch],
      ["older Instatic", notFound],
      ["the holding page", async () => new Response("<!doctype html>", { status: 403, headers: { "Content-Type": "text/html" } })],
      ["not JSON", async () => new Response("<!doctype html>", { status: 200 })],
      ["a redirect", async () => new Response(null, { status: 302, headers: { Location: "https://elsewhere.example" } })],
      ["unreachable", async () => Promise.reject(new TypeError("fetch failed"))],
    ];
    for (const [why, siteFetch] of answers) {
      expect([why, await syncProjectName(deps(siteFetch), site.instance)]).toEqual([why, null]);
    }
    expect((await project(ctx.owner, site.projectId)).name).toBe("Alpha");
    expect(await renames(site.projectId)).toHaveLength(0);
  }, 60_000);

  test("a site still being set up, or stopped, isn't asked", async () => {
    const ctx = await system();
    const site = await openSite(ctx);
    const instatic = named("Gamma");
    const deps = { db, secretBox: TEST_SECRET_BOX, siteFetch: instatic.siteFetch };
    expect(await syncProjectName(deps, { ...site.instance, setupState: "gated" })).toBeNull();
    expect(await syncProjectName(deps, { ...site.instance, status: "stopped" })).toBeNull();
    expect(await syncProjectName(deps, { ...site.instance, publicUrl: null })).toBeNull();
    expect(instatic.asked).toEqual([]);
  }, 60_000);

  test("only the main environment's site names the project", async () => {
    const ctx = await system();
    const site = await openSite(ctx);
    const [staging] = await db
      .insert(environments)
      .values({ workspaceId: site.instance.workspaceId, projectId: site.projectId, name: "staging", environmentType: "staging", isDefault: false })
      .returning();
    const instatic = named("Alpha (staging copy)");
    expect(await syncProjectName({ db, secretBox: TEST_SECRET_BOX, siteFetch: instatic.siteFetch }, { ...site.instance, environmentId: staging!.id })).toBeNull();
    expect(instatic.asked).toEqual([]);
    const [row] = await db.select({ name: projects.name }).from(projects).where(eq(projects.id, site.projectId));
    expect(row?.name).toBe("Alpha");
  }, 60_000);

  test("the name is tidied: spaces collapsed, and cut to the longest name a project can have", async () => {
    const fetchName = (name: string) => async () => Response.json({ name });
    expect(await readInstaticName(fetchName("  Tom \n Hairs  "), "https://tom.example")).toBe("Tom Hairs");
    expect(await readInstaticName(fetchName("x".repeat(300)), "https://tom.example")).toHaveLength(120);
  });
});

describe("a Railway site changed in Railway's dashboard", () => {
  const stops: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const stop of stops.splice(0)) await stop();
  });

  async function railwaySite() {
    const railway = new FakeRailway();
    railway.projectLimit = 0;
    const harness = makeApp({ railwayFetch: railway.fetch as typeof fetch });
    const owner = harness.client();
    await owner.post("/api/v1/setup", OWNER);
    const worker = createWorker({
      db,
      log: quietLogger(),
      workerId: "drift-railway",
      pollMs: 20,
      handlers: railwayHandlers({ db, secretBox: TEST_SECRET_BOX, railwayFetch: railway.fetch as typeof fetch, siteFetch: railway.siteFetch, pollMs: 5 }),
    });
    worker.start();
    stops.push(() => worker.stop(500));
    const connection = (await (await owner.post("/api/v1/provider-connections/railway", { token: railway.token })).json()) as ProviderConnectionDto;
    const created = (await (await owner.post("/api/v1/projects", { name: "Alpha", providerConnectionId: connection.id, instaticVersion: "0.0.21" })).json()) as CreateProjectResponse;
    const operation = (await settleRailway(owner, created.operationId)) as OperationDto;
    expect(operation.status).toBe("succeeded");
    const id = created.project.instance!.id;
    const [row] = await db.select().from(instances).where(eq(instances.id, id));
    const ref = row!.providerResourceRef as { projectId: string; serviceId: string };
    expect(await check(owner, id)).toMatchObject({ state: "in_sync" });
    return { railway, owner, id, projectId: created.project.id, ref };
  }

  const settleRailway = (owner: TestClient, operationId: string) => settle(owner, operationId);
  const check = async (owner: TestClient, id: string) => (await (await owner.post(`/api/v1/instances/${id}/check`)).json()) as Drift;

  test("a deleted volume is lost data; deleting the site with its data removes what's left", async () => {
    const site = await railwaySite();
    site.railway.deleteVolumeOutside(site.ref.serviceId);
    const drift = await check(site.owner, site.id);
    expect(drift).toMatchObject({ state: "drifted" });
    expect(drift.problems).toContainEqual(expect.objectContaining({ resource: "Railway volume", dataLost: true }));

    const { operationIds } = (await (await site.owner.post(`/api/v1/projects/${site.projectId}/delete`, { destroyData: true, confirmSlug: "alpha" })).json()) as { operationIds: string[] };
    expect((await settle(site.owner, operationIds[0]!)).status).toBe("succeeded");
    expect(site.railway.liveProjects()).toHaveLength(0);
  }, 60_000);

  test("as seen live: service deleted, volume detached and scheduled for deletion", async () => {
    const site = await railwaySite();
    site.railway.deleteServiceOutside(site.ref.serviceId);
    site.railway.deleteVolumeOutside(site.ref.serviceId, "2026-11-16T23:31:09.542Z");
    const drift = await check(site.owner, site.id);
    expect(drift.problems).toContainEqual(expect.objectContaining({ resource: "Railway service", problem: "missing" }));
    const volume = drift.problems.find((problem) => problem.resource === "Railway volume");
    expect(volume).toMatchObject({ dataLost: true });
    expect(volume!.message).toContain("Mon, 16 Nov 2026 23:31 UTC");
    expect(volume!.message).toContain("restorable");
  }, 60_000);

  test("a service deleted on its own leaves the data intact; once purged the volume is gone", async () => {
    const site = await railwaySite();
    site.railway.deleteServiceOutside(site.ref.serviceId);
    const detached = await check(site.owner, site.id);
    expect(detached.problems).toEqual([expect.objectContaining({ resource: "Railway service", problem: "missing" })]);
    expect(detached.problems.some((problem) => problem.dataLost)).toBe(false);

    site.railway.purgeVolumeOutside(site.ref.serviceId);
    const purged = await check(site.owner, site.id);
    expect(purged.problems).toContainEqual(expect.objectContaining({ resource: "Railway volume", dataLost: true }));
    expect(purged.problems.find((problem) => problem.resource === "Railway volume")!.message).toContain("was deleted");
  }, 60_000);

  test("a deleted project is noticed, and the site can still be deleted from InstaticKit", async () => {
    const site = await railwaySite();
    site.railway.deleteProjectOutside(site.ref.projectId);
    const drift = await check(site.owner, site.id);
    expect(drift.problems).toEqual([expect.objectContaining({ resource: "Railway project", dataLost: true })]);

    const { operationIds } = (await (await site.owner.post(`/api/v1/projects/${site.projectId}/delete`, { destroyData: true, confirmSlug: "alpha" })).json()) as { operationIds: string[] };
    expect((await settle(site.owner, operationIds[0]!)).status).toBe("succeeded");
    expect((await site.owner.get(`/api/v1/projects/${site.projectId}`)).status).toBe(404);
  }, 60_000);

  test("a deployment stopped in Railway's dashboard is noticed, though its status still says SUCCESS", async () => {
    const site = await railwaySite();
    site.railway.stopOutside(site.ref.serviceId);
    expect((await check(site.owner, site.id)).problems).toEqual([expect.objectContaining({ resource: "Railway deployment", problem: "stopped" })]);
  }, 60_000);

  test("a deleted service and a crashed deployment are told apart", async () => {
    const crashed = await railwaySite();
    crashed.railway.crashLatestDeployment(crashed.ref.serviceId);
    expect((await check(crashed.owner, crashed.id)).problems).toEqual([expect.objectContaining({ problem: "failed" })]);

    crashed.railway.deleteServiceOutside(crashed.ref.serviceId);
    const drift = await check(crashed.owner, crashed.id);
    expect(drift.problems).toContainEqual(expect.objectContaining({ resource: "Railway service", problem: "missing" }));
    expect(drift.problems.some((problem) => problem.problem === "failed")).toBe(false);
  }, 60_000);

  test("a revoked token makes the site unreachable, not drifted, and marks the account", async () => {
    const site = await railwaySite();
    site.railway.token = "revoked";
    expect(await check(site.owner, site.id)).toMatchObject({ state: "unreachable" });
    const [connection] = ((await (await site.owner.get("/api/v1/provider-connections")).json()) as { items: ProviderConnectionDto[] }).items;
    expect(connection?.status).toBe("invalid");
    expect(((await project(site.owner, site.projectId)) as ProjectDto).instance?.drift.state).toBe("unreachable");
  }, 60_000);
});
