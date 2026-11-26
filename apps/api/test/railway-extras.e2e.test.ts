import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { quietLogger } from "@instatickit/operations/testing";
import type { CreateProjectResponse, DomainsResponse, InstanceDto, OperationDto, ProjectDto, ProviderConnectionDto, RailwayBackupsResponse } from "@instatickit/shared";
import { FakeRailway } from "../../../packages/providers/test/fake-railway";
import { railwayHandlers } from "../../worker/src/handlers/railway";
import { createWorker } from "../../worker/src/worker";
import { domains } from "@instatickit/db";
import { eq } from "drizzle-orm";
import { OWNER, TEST_SECRET_BOX, db, makeApp, resetSchema, truncateAll, type TestClient } from "./harness";

/** Railway's volume backups and custom domains, which depend on the plan (feasibility doc §28). */

beforeAll(resetSchema);
beforeEach(truncateAll);

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

async function railwayStudio(plan: FakeRailway["plan"] = "HOBBY") {
  const railway = new FakeRailway();
  railway.plan = plan;
  railway.projectLimit = 0;
  const harness = makeApp({ railwayFetch: railway.fetch as typeof fetch });
  const owner = harness.client();
  await owner.post("/api/v1/setup", OWNER);
  const worker = createWorker({
    db,
    log: quietLogger(),
    workerId: "railway-extras-worker",
    pollMs: 20,
    handlers: railwayHandlers({ db, secretBox: TEST_SECRET_BOX, railwayFetch: railway.fetch as typeof fetch, siteFetch: railway.siteFetch, pollMs: 5, rateLimitWaitMs: 50 }),
  });
  worker.start();
  stops.push(() => worker.stop(500));
  const connection = (await (await owner.post("/api/v1/provider-connections/railway", { token: railway.token })).json()) as ProviderConnectionDto;
  const created = (await (await owner.post("/api/v1/projects", { name: "Alpha", providerConnectionId: connection.id, instaticVersion: "0.0.20" })).json()) as CreateProjectResponse;
  expect((await settle(owner, created.operationId)).status).toBe("succeeded");
  const service = [...railway.liveProjects()[0]!.services.values()][0]!;
  return { owner, railway, connection, project: created.project, id: created.project.instance!.id, service };
}

async function settle(owner: TestClient, operationId: string, timeoutMs = 30_000): Promise<OperationDto> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const operation = (await (await owner.get(`/api/v1/operations/${operationId}`)).json()) as OperationDto;
    if (["succeeded", "failed", "needs_attention", "cancelled"].includes(operation.status)) return operation;
    await Bun.sleep(30);
  }
  throw new Error(`operation ${operationId} did not finish`);
}

async function run(owner: TestClient, path: string, body?: unknown) {
  const response = await owner.post(path, body);
  expect(response.status).toBe(202);
  return settle(owner, ((await response.json()) as { operationId: string }).operationId);
}

const instance = async (owner: TestClient, projectId: string) => ((await (await owner.get(`/api/v1/projects/${projectId}`)).json()) as ProjectDto).instance as InstanceDto;
const backups = async (owner: TestClient, id: string) => (await (await owner.get(`/api/v1/instances/${id}/railway-backups`)).json()) as RailwayBackupsResponse;
const domainList = async (owner: TestClient, id: string) => (await (await owner.get(`/api/v1/instances/${id}/domains`)).json()) as DomainsResponse;

describe("Railway plans without backups or domains", () => {
  test("FREE says so plainly and refuses both before calling Railway", async () => {
    const ctx = await railwayStudio("FREE");
    const list = await backups(ctx.owner, ctx.id);
    expect(list).toMatchObject({ available: false, items: [], schedules: [] });
    expect(list.reason).toContain("(FREE) doesn't include volume backups");
    const refused = await ctx.owner.post(`/api/v1/instances/${ctx.id}/railway-backups`, {});
    expect(refused.status).toBe(409);
    expect(ctx.railway.calls).not.toContain("RailwayBackupCreate");

    const domains = await domainList(ctx.owner, ctx.id);
    expect(domains.target.kind).toBe("railway");
    expect(domains.blocked).toContain("(FREE) doesn't include custom domains");
    expect((await ctx.owner.post(`/api/v1/instances/${ctx.id}/domains`, { hostname: "www.example.com" })).status).toBe(400);
    expect(ctx.railway.calls).not.toContain("RailwayCustomDomainCreate");
  }, 60_000);
});

describe("Railway volume backups", () => {
  test("back up now, schedules, restore into a new volume, and delete", async () => {
    const ctx = await railwayStudio();
    expect(await backups(ctx.owner, ctx.id)).toMatchObject({ available: true, limit: 10, items: [], schedules: [] });

    expect((await run(ctx.owner, `/api/v1/instances/${ctx.id}/railway-backups`, {})).status).toBe("succeeded");
    const [taken] = (await backups(ctx.owner, ctx.id)).items;
    expect(taken).toMatchObject({ scheduled: false, usedMB: 12 });

    const scheduled = await ctx.owner.post(`/api/v1/instances/${ctx.id}/railway-backups/schedules`, { schedules: ["WEEKLY", "DAILY"] });
    expect(await scheduled.json()).toEqual({ schedules: ["DAILY", "WEEKLY"] });
    expect((await backups(ctx.owner, ctx.id)).schedules).toEqual(["DAILY", "WEEKLY"]);

    // The site changes after the backup; restoring brings back the backed-up data.
    ctx.service.volumeData = "changed after the backup";
    const oldVolume = ctx.service.volumeId;
    const wrongSlug = await ctx.owner.post(`/api/v1/instances/${ctx.id}/railway-backups/restore`, { backupId: taken!.id, confirmSlug: "nope" });
    expect(wrongSlug.status).toBe(400);
    const restored = await run(ctx.owner, `/api/v1/instances/${ctx.id}/railway-backups/restore`, { backupId: taken!.id, confirmSlug: "alpha" });
    expect(restored.status).toBe("succeeded");
    expect(ctx.service.volumeData).toBe("fresh");
    expect(ctx.service.volumeId).not.toBe(oldVolume);
    // Nothing is lost: the replaced volume stays in the project, unmounted, with the newer data.
    expect(ctx.railway.retiredVolumes).toEqual([{ projectId: ctx.railway.liveProjects()[0]!.id, volumeId: oldVolume!, data: "changed after the backup" }]);
    expect(ctx.railway.staged.size).toBe(0);
    expect((await instance(ctx.owner, ctx.project.id)).status).toBe("awaiting_setup");
    // InstaticKit follows the new volume, so drift detection still sees the site as it should be.
    const drift = (await (await ctx.owner.post(`/api/v1/instances/${ctx.id}/check`)).json()) as InstanceDto["drift"];
    expect(drift.state).toBe("in_sync");

    // The restored volume carries the backups up to the restored one.
    const after = (await backups(ctx.owner, ctx.id)).items;
    expect(after.map((item) => item.id)).toEqual([taken!.id]);
    const removed = await ctx.owner.post(`/api/v1/instances/${ctx.id}/railway-backups/${taken!.id}/delete`);
    expect(removed.status).toBe(200);
    expect((await backups(ctx.owner, ctx.id)).items).toEqual([]);
  }, 60_000);

  test("a restore is refused, untouched, while other changes are staged in Railway", async () => {
    const ctx = await railwayStudio();
    await run(ctx.owner, `/api/v1/instances/${ctx.id}/railway-backups`, {});
    const [taken] = (await backups(ctx.owner, ctx.id)).items;
    const environmentId = ctx.railway.liveProjects()[0]!.environmentId;
    ctx.railway.stageOutside(environmentId);
    const volume = ctx.service.volumeId;

    const refused = await run(ctx.owner, `/api/v1/instances/${ctx.id}/railway-backups/restore`, { backupId: taken!.id, confirmSlug: "alpha" });
    expect(refused).toMatchObject({ status: "failed", errorCode: "RAILWAY_STAGED_CHANGES" });
    expect(ctx.service.volumeId).toBe(volume);
    expect(ctx.railway.calls).not.toContain("RailwayBackupRestore");
    // The site never stopped serving, so it goes back to how it was.
    expect((await instance(ctx.owner, ctx.project.id)).status).toBe("awaiting_setup");
  }, 60_000);

  test("a backup Railway fails is reported with Railway's reason", async () => {
    const ctx = await railwayStudio();
    ctx.railway.failNextWorkflow = "volume is busy";
    const failed = await run(ctx.owner, `/api/v1/instances/${ctx.id}/railway-backups`, {});
    expect(failed).toMatchObject({ status: "failed", errorCode: "RAILWAY_WORKFLOW_FAILED" });
    expect(failed.errorMessage).toContain("volume is busy");
    expect((await instance(ctx.owner, ctx.project.id)).status).toBe("awaiting_setup");
  }, 60_000);
});

describe("Railway custom domains", () => {
  test("deleting the site releases its domain, so another site can use it", async () => {
    const ctx = await railwayStudio();
    const added = (await (await ctx.owner.post(`/api/v1/instances/${ctx.id}/domains`, { hostname: "www.example.com" })).json()) as { operationId: string; domain: { id: string } };
    expect((await settle(ctx.owner, added.operationId)).status).toBe("succeeded");
    ctx.railway.dnsOutside("www.example.com");
    expect((await run(ctx.owner, `/api/v1/domains/${added.domain.id}/check`)).status).toBe("succeeded");
    expect((await run(ctx.owner, `/api/v1/instances/${ctx.id}/primary-address`, { domainId: added.domain.id })).status).toBe("succeeded");

    const deleted = (await (await ctx.owner.post(`/api/v1/projects/${ctx.project.id}/delete`, { destroyData: true, confirmSlug: "alpha" })).json()) as { operationIds: string[] };
    expect((await settle(ctx.owner, deleted.operationIds[0]!)).status).toBe("succeeded");
    const [row] = await db.select().from(domains).where(eq(domains.id, added.domain.id));
    expect(row).toMatchObject({ status: "removed", isPrimary: false });

    const beta = (await (await ctx.owner.post("/api/v1/projects", { name: "Beta", providerConnectionId: ctx.connection.id, instaticVersion: "0.0.20" })).json()) as CreateProjectResponse;
    expect((await settle(ctx.owner, beta.operationId)).status).toBe("succeeded");
    expect((await ctx.owner.post(`/api/v1/instances/${beta.project.instance!.id}/domains`, { hostname: "www.example.com" })).status).toBe(202);
  }, 60_000);

  test("waits for DNS, goes live with PUBLIC_ORIGIN, becomes primary, and is removed", async () => {
    const ctx = await railwayStudio();
    const railwayHost = ctx.service.domain!;
    const added = await ctx.owner.post(`/api/v1/instances/${ctx.id}/domains`, { hostname: "www.example.com" });
    expect(added.status).toBe(202);
    const { operationId, domain } = (await added.json()) as { operationId: string; domain: { id: string } };
    expect((await settle(ctx.owner, operationId)).status).toBe("succeeded");

    // Railway's own records for this domain are shown, and nothing was deployed yet.
    let [listed] = (await domainList(ctx.owner, ctx.id)).items;
    expect(listed).toMatchObject({ status: "pending_dns" });
    expect(listed!.dnsRecords.map((record) => [record.type, record.host, record.ok])).toEqual([
      ["CNAME", "www.example.com", false],
      ["TXT", "_railway-verify.www.example.com", false],
    ]);
    expect(ctx.railway.customDomains[0]).toMatchObject({ domain: "www.example.com", targetPort: 8080 });
    expect(ctx.service.variables.PUBLIC_ORIGIN).toBe("https://${{RAILWAY_PUBLIC_DOMAIN}}");

    ctx.railway.dnsOutside("www.example.com");
    expect((await run(ctx.owner, `/api/v1/domains/${domain.id}/check`)).status).toBe("succeeded");
    [listed] = (await domainList(ctx.owner, ctx.id)).items;
    expect(listed).toMatchObject({ status: "active", certificateState: "trusted" });
    expect(ctx.service.variables.PUBLIC_ORIGIN).toBe(`https://${railwayHost},https://www.example.com`);

    expect((await run(ctx.owner, `/api/v1/instances/${ctx.id}/primary-address`, { domainId: domain.id })).status).toBe("succeeded");
    expect(ctx.service.variables.PUBLIC_ORIGIN).toBe(`https://www.example.com,https://${railwayHost}`);
    expect((await instance(ctx.owner, ctx.project.id)).publicUrl).toBe("https://www.example.com");

    expect((await run(ctx.owner, `/api/v1/domains/${domain.id}/remove`)).status).toBe("succeeded");
    expect(ctx.railway.customDomains).toEqual([]);
    expect(ctx.service.variables.PUBLIC_ORIGIN).toBe("https://${{RAILWAY_PUBLIC_DOMAIN}}");
    expect((await instance(ctx.owner, ctx.project.id)).publicUrl).toBe(`https://${railwayHost}`);
  }, 60_000);

  test("the plan's per-site allowance is enforced, and Railway's own addresses are refused", async () => {
    const ctx = await railwayStudio();
    ctx.railway.customDomainLimit = 1;
    await ctx.owner.post(`/api/v1/provider-connections/${ctx.connection.id}/check`);
    expect((await ctx.owner.post(`/api/v1/instances/${ctx.id}/domains`, { hostname: "something.up.railway.app" })).status).toBe(400);

    const first = (await (await ctx.owner.post(`/api/v1/instances/${ctx.id}/domains`, { hostname: "example.com" })).json()) as { operationId: string };
    await settle(ctx.owner, first.operationId);
    const blocked = await domainList(ctx.owner, ctx.id);
    expect(blocked.blocked).toContain("allows 1 custom domain per site");
    const refused = await ctx.owner.post(`/api/v1/instances/${ctx.id}/domains`, { hostname: "www.example.com" });
    expect(refused.status).toBe(400);
  }, 60_000);
});
