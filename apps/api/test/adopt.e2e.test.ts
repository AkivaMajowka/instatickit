import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { domains } from "@instatickit/db";
import { quietLogger } from "@instatickit/operations/testing";
import type { CreateProjectResponse, DomainsResponse, ExistingSitesResponse, InstanceDto, OperationDto, ProjectDto, ProviderConnectionDto } from "@instatickit/shared";
import { FakeRailway } from "../../../packages/providers/test/fake-railway";
import { FakeRender } from "../../../packages/providers/test/fake-render";
import { railwayHandlers } from "../../worker/src/handlers/railway";
import { renderHandlers } from "../../worker/src/handlers/render";
import { createWorker } from "../../worker/src/worker";
import { OWNER, TEST_SECRET_BOX, db, makeApp, resetSchema, truncateAll, type TestClient } from "./harness";
import { decryptedKey } from "./system";

/** Bringing in Instatic sites that already run on Railway or Render (feasibility doc §30). */

beforeAll(resetSchema);
beforeEach(truncateAll);

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

// Shaped like the keys Railway's Instatic template generates: the last character has non-zero
// padding bits (canonical would end "Bwc="). Instatic accepts it, so InstaticKit must too.
const KEY = `${Buffer.alloc(32, 7).toString("base64").slice(0, -2)}f=`;
const GOOD_VARS = { DATABASE_URL: "sqlite:/app/storage/data/cms.db", UPLOADS_DIR: "/app/storage/uploads", INSTATIC_SECRET_KEY: KEY, PORT: "8080" };

async function system() {
  const railway = new FakeRailway();
  railway.plan = "HOBBY";
  railway.projectLimit = 0;
  const render = new FakeRender();
  const harness = makeApp({ railwayFetch: railway.fetch as typeof fetch, renderFetch: render.fetch as typeof fetch });
  const owner = harness.client();
  await owner.post("/api/v1/setup", OWNER);
  const siteFetch = async (url: string) => (url.includes("onrender.com") ? render.siteFetch(url) : railway.siteFetch(url));
  const worker = createWorker({
    db,
    log: quietLogger(),
    workerId: "adopt-worker",
    pollMs: 20,
    handlers: [
      ...railwayHandlers({ db, secretBox: TEST_SECRET_BOX, railwayFetch: railway.fetch as typeof fetch, siteFetch, pollMs: 5, adoptCheckMs: 300 }),
      ...renderHandlers({ db, secretBox: TEST_SECRET_BOX, renderFetch: render.fetch as typeof fetch, siteFetch, pollMs: 5, adoptCheckMs: 300 }),
    ],
  });
  worker.start();
  stops.push(() => worker.stop(500));
  return { ...harness, owner, railway, render };
}

async function settle(owner: TestClient, operationId: string): Promise<OperationDto> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const operation = (await (await owner.get(`/api/v1/operations/${operationId}`)).json()) as OperationDto;
    if (["succeeded", "failed", "needs_attention", "cancelled"].includes(operation.status)) return operation;
    await Bun.sleep(30);
  }
  throw new Error(`operation ${operationId} did not finish`);
}

const connect = async (owner: TestClient, provider: "railway" | "render", token: string, extra: Record<string, unknown> = {}) =>
  (await (await owner.post(`/api/v1/provider-connections/${provider}`, { token, ...extra })).json()) as ProviderConnectionDto;
const existing = async (owner: TestClient, connectionId: string) => (await (await owner.get(`/api/v1/provider-connections/${connectionId}/existing-sites`)).json()) as ExistingSitesResponse;
const project = async (owner: TestClient, id: string) => (await (await owner.get(`/api/v1/projects/${id}`)).json()) as ProjectDto;

async function adopt(owner: TestClient, body: Record<string, unknown>) {
  const response = await owner.post("/api/v1/projects/adopt", body);
  if (response.status !== 202) return { status: response.status, error: JSON.stringify(await response.json()) };
  const created = (await response.json()) as CreateProjectResponse;
  return { status: 202, created, operation: await settle(owner, created.operationId) };
}

describe("bringing in a Railway site", () => {
  test("lists Instatic services, judged; bringing one in records it and changes nothing in Railway", async () => {
    const ctx = await system();
    const good = ctx.railway.createOutside({ name: "harbor", image: "ghcr.io/corebunch/instatic:0.0.21", variables: GOOD_VARS });
    ctx.railway.addDomainOutside(good.service.id, "harborcoffee.com");
    ctx.railway.createOutside({ name: "no-volume", image: "ghcr.io/corebunch/instatic:0.0.21", variables: GOOD_VARS, mountPath: null });
    ctx.railway.createOutside({ name: "pg", image: "ghcr.io/corebunch/instatic:latest", variables: { DATABASE_URL: "postgres://db/instatic" } });
    ctx.railway.createOutside({ name: "other-app", image: "nginx:1.27" });
    const connection = await connect(ctx.owner, "railway", ctx.railway.token);

    const { items } = await existing(ctx.owner, connection.id);
    expect(items.map((item) => item.name).sort()).toEqual(["harbor", "no-volume", "pg"]);
    const harbor = items.find((item) => item.name === "harbor")!;
    expect(harbor).toMatchObject({ blockers: [], holdsKey: true, version: "0.0.21", storagePath: "/app/storage", customDomains: ["harborcoffee.com"] });
    expect(JSON.stringify(items)).not.toContain(KEY);
    expect(items.find((item) => item.name === "no-volume")!.blockers[0]).toContain("no volume");
    expect(items.find((item) => item.name === "pg")!.blockers[0]).toContain("Postgres database outside its Railway project");

    // A blocked site is refused even if asked for directly.
    const blocked = items.find((item) => item.name === "pg")!;
    expect((await adopt(ctx.owner, { providerConnectionId: connection.id, ref: blocked.ref, name: "PG", setupFinished: true })).status).toBe(409);

    const before = ctx.railway.mutations().length;
    const result = await adopt(ctx.owner, { providerConnectionId: connection.id, ref: harbor.ref, name: "Harbor Coffee", setupFinished: true });
    expect(result.status).toBe(202);
    expect(result.operation!.status).toBe("succeeded");
    expect(ctx.railway.mutations().length).toBe(before);

    const instance = (await project(ctx.owner, result.created!.project.id)).instance!;
    expect(instance).toMatchObject({ providerId: "railway", adopted: true, status: "running", health: "healthy", setupState: "acknowledged", instaticVersion: "0.0.21", hostname: "harbor-production.up.railway.app" });
    expect(await decryptedKey(instance.id)).toBe(KEY);
    const listed = (await (await ctx.owner.get(`/api/v1/instances/${instance.id}/domains`)).json()) as DomainsResponse;
    expect(listed.items).toMatchObject([{ hostname: "harborcoffee.com", status: "active" }]);

    // It can't be brought in twice.
    expect((await existing(ctx.owner, connection.id)).items.find((item) => item.name === "harbor")!.blockers[0]).toContain("already in InstaticKit as Harbor Coffee");
    expect((await adopt(ctx.owner, { providerConnectionId: connection.id, ref: harbor.ref, name: "Again", setupFinished: true })).status).toBe(409);

    // Updating works on it, keeping its own variables and sleep setting.
    const update = await ctx.owner.post(`/api/v1/instances/${instance.id}/deploy`, { instaticVersion: "0.0.22" });
    expect((await settle(ctx.owner, ((await update.json()) as { operationId: string }).operationId)).status).toBe("succeeded");
    expect(good.service).toMatchObject({ image: "ghcr.io/corebunch/instatic:0.0.22", sleep: false });
    expect(good.service.variables).toEqual(GOOD_VARS);
  }, 60_000);

  test("a site in a shared project: removing leaves it running; deleting data touches only its own service and volume", async () => {
    const ctx = await system();
    const kept = ctx.railway.createOutside({ name: "kept", image: "ghcr.io/corebunch/instatic:0.0.21", variables: GOOD_VARS, others: 1 });
    const gone = ctx.railway.createOutside({ name: "gone", image: "ghcr.io/corebunch/instatic:0.0.21", variables: GOOD_VARS, others: 1 });
    const connection = await connect(ctx.owner, "railway", ctx.railway.token);
    const items = (await existing(ctx.owner, connection.id)).items;
    expect(items.find((item) => item.name === "kept")!.notes.join(" ")).toContain("1 other service");

    const first = await adopt(ctx.owner, { providerConnectionId: connection.id, ref: items.find((item) => item.name === "kept")!.ref, name: "Kept", setupFinished: true });
    const before = ctx.railway.mutations().length;
    const removal = (await (await ctx.owner.post(`/api/v1/projects/${first.created!.project.id}/delete`, {})).json()) as { operationIds: string[] };
    expect((await settle(ctx.owner, removal.operationIds[0]!)).status).toBe("succeeded");
    expect(ctx.railway.mutations().length).toBe(before);
    expect(kept.project.services.has(kept.service.id)).toBe(true);

    const second = await adopt(ctx.owner, { providerConnectionId: connection.id, ref: items.find((item) => item.name === "gone")!.ref, name: "Gone", setupFinished: false });
    expect((await project(ctx.owner, second.created!.project.id)).instance).toMatchObject({ status: "awaiting_setup", setupState: "gated" });
    const volumeId = gone.service.volumeId!;
    const destroy = (await (await ctx.owner.post(`/api/v1/projects/${second.created!.project.id}/delete`, { destroyData: true, confirmSlug: "gone" })).json()) as { operationIds: string[] };
    expect((await settle(ctx.owner, destroy.operationIds[0]!)).status).toBe("succeeded");
    expect(gone.project.services.has(gone.service.id)).toBe(false);
    expect(ctx.railway.deletedVolumes).toEqual([volumeId]);
    expect(gone.project.services.size).toBe(1);
    expect(gone.project.deleted).toBe(false);
    expect(ctx.railway.calls).not.toContain("RailwayProjectDelete");
  }, 60_000);
});

describe("a site that is stopped at the provider", () => {
  test("a stopped Railway site comes in as stopped, without waiting for it to answer, and Restart starts it", async () => {
    const ctx = await system();
    const outside = ctx.railway.createOutside({ name: "dormant", image: "ghcr.io/corebunch/instatic:0.0.21", variables: GOOD_VARS });
    ctx.railway.stopOutside(outside.service.id);
    const connection = await connect(ctx.owner, "railway", ctx.railway.token);
    const item = (await existing(ctx.owner, connection.id)).items.find((candidate) => candidate.name === "dormant")!;
    const before = ctx.railway.mutations().length;
    const result = await adopt(ctx.owner, { providerConnectionId: connection.id, ref: item.ref, name: "Dormant", setupFinished: true });
    expect(result.operation!.status).toBe("succeeded");
    expect(ctx.railway.mutations().length).toBe(before);
    expect(JSON.stringify(result.operation!.logs)).toContain("stopped in Railway");
    const instance = (await project(ctx.owner, result.created!.project.id)).instance as InstanceDto;
    expect(instance).toMatchObject({ status: "stopped", health: "unknown" });

    const restart = (await (await ctx.owner.post(`/api/v1/instances/${instance.id}/restart`, {})).json()) as { operationId: string };
    expect((await settle(ctx.owner, restart.operationId)).status).toBe("succeeded");
    expect((await project(ctx.owner, result.created!.project.id)).instance).toMatchObject({ status: "running", health: "healthy" });
  }, 60_000);

  test("a suspended Render site has to be resumed in Render first", async () => {
    const ctx = await system();
    const suspended = ctx.render.createOutside({ name: "napping", imagePath: "ghcr.io/corebunch/instatic:0.0.21", env: { ...GOOD_VARS, PORT: "10000" } });
    ctx.render.suspendOutside(suspended.id);
    const connection = await connect(ctx.owner, "render", ctx.render.apiKey, { ownerId: "tea_test" });
    const item = (await existing(ctx.owner, connection.id)).items.find((candidate) => candidate.name === "napping")!;
    expect(item.blockers.join(" ")).toContain("suspended in Render");
    expect((await adopt(ctx.owner, { providerConnectionId: connection.id, ref: item.ref, name: "Napping", setupFinished: true })).status).toBe(409);
  }, 60_000);
});

describe("removing a brought-in site, by choice", () => {
  test("stop and keep data on Railway and Render; or delete the whole shared Railway project", async () => {
    const ctx = await system();
    const stopped = ctx.railway.createOutside({ name: "stopped", image: "ghcr.io/corebunch/instatic:0.0.21", variables: GOOD_VARS });
    const everything = ctx.railway.createOutside({ name: "everything", image: "ghcr.io/corebunch/instatic:0.0.21", variables: GOOD_VARS, others: 2 });
    const suspended = ctx.render.createOutside({ name: "suspended", imagePath: "ghcr.io/corebunch/instatic:0.0.21", env: GOOD_VARS });
    const railway = await connect(ctx.owner, "railway", ctx.railway.token);
    const render = await connect(ctx.owner, "render", ctx.render.apiKey, { ownerId: "tea_test" });
    const bring = async (connectionId: string, name: string) => {
      const ref = (await existing(ctx.owner, connectionId)).items.find((item) => item.name === name)!.ref;
      return (await adopt(ctx.owner, { providerConnectionId: connectionId, ref, name, setupFinished: true })).created!;
    };
    const remove = async (projectId: string, body: Record<string, unknown>) =>
      settle(ctx.owner, ((await (await ctx.owner.post(`/api/v1/projects/${projectId}/delete`, body)).json()) as { operationIds: string[] }).operationIds[0]!);

    const first = await bring(railway.id, "stopped");
    expect((await project(ctx.owner, first.project.id)).instance).toMatchObject({ sharedProviderProject: false });
    expect((await remove(first.project.id, { stopSite: true })).status).toBe("succeeded");
    const latest = [...ctx.railway.deployments.values()].filter((deployment) => deployment.serviceId === stopped.service.id).at(-1)!;
    expect(latest.stopped).toBe(true);
    expect(stopped.project.services.has(stopped.service.id)).toBe(true);

    const second = await bring(railway.id, "everything");
    expect((await project(ctx.owner, second.project.id)).instance).toMatchObject({ sharedProviderProject: true });
    expect((await remove(second.project.id, { destroyData: true, confirmSlug: "everything", deleteScope: "project" })).status).toBe("succeeded");
    expect(everything.project.deleted).toBe(true);

    const third = await bring(render.id, "suspended");
    expect((await remove(third.project.id, { stopSite: true })).status).toBe("succeeded");
    expect(suspended).toMatchObject({ suspended: true, deleted: false });
  }, 60_000);
});

describe("bringing in a Render site", () => {
  test("its disk, key and domains come along (not Render's www redirect); removing leaves it running", async () => {
    const ctx = await system();
    const service = ctx.render.createOutside({ name: "aurora", imagePath: "ghcr.io/corebunch/instatic:0.0.21", env: { ...GOOD_VARS, PORT: "10000" } });
    ctx.render.addDomainOutside(service.id, "aurorabakery.com");
    ctx.render.createOutside({ name: "elsewhere", imagePath: "ghcr.io/corebunch/instatic:0.0.21", ownerId: "tea_other" });
    const connection = await connect(ctx.owner, "render", ctx.render.apiKey, { ownerId: "tea_test" });
    expect(connection.status).toBe("valid");

    const { items } = await existing(ctx.owner, connection.id);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ name: "aurora", blockers: [], holdsKey: true, storagePath: "/app/storage", customDomains: ["aurorabakery.com"] });

    const before = ctx.render.mutations().length;
    const result = await adopt(ctx.owner, { providerConnectionId: connection.id, ref: items[0]!.ref, name: "Aurora Bakery", setupFinished: true });
    expect(result.operation!.status).toBe("succeeded");
    expect(ctx.render.mutations().length).toBe(before);
    const instance = (await project(ctx.owner, result.created!.project.id)).instance as InstanceDto;
    expect(instance).toMatchObject({ providerId: "render", adopted: true, status: "running", health: "healthy", hostname: "aurora.onrender.com" });
    expect((await db.select({ hostname: domains.hostname }).from(domains)).map((row) => row.hostname)).toEqual(["aurorabakery.com"]);

    const removal = (await (await ctx.owner.post(`/api/v1/projects/${result.created!.project.id}/delete`, {})).json()) as { operationIds: string[] };
    expect((await settle(ctx.owner, removal.operationIds[0]!)).status).toBe("succeeded");
    expect(service).toMatchObject({ suspended: false, deleted: false });
  }, 60_000);
});
