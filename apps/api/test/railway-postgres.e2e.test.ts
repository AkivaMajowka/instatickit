import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { hosts, instances, operationLogs } from "@instatickit/db";
import { quietLogger } from "@instatickit/operations/testing";
import type { CreateProjectResponse, DriftState, DriftProblem, ExistingSitesResponse, OperationDto, ProjectDto, ProviderConnectionDto, RailwayBackupsResponse } from "@instatickit/shared";
import { eq } from "drizzle-orm";
import { FakeRailway } from "../../../packages/providers/test/fake-railway";
import { railwayHandlers } from "../../worker/src/handlers/railway";
import { createWorker } from "../../worker/src/worker";
import { OWNER, TEST_SECRET_BOX, db, makeApp, resetSchema, truncateAll, type TestClient } from "./harness";

/** Instatic sites on Railway with Postgres, following Instatic's Railway Postgres template. */

beforeAll(resetSchema);
beforeEach(truncateAll);

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

const KEY = Buffer.alloc(32, 9).toString("base64");

async function studio() {
  const railway = new FakeRailway();
  railway.plan = "PRO";
  railway.projectLimit = 0;
  const harness = makeApp({ railwayFetch: railway.fetch as typeof fetch });
  const owner = harness.client();
  await owner.post("/api/v1/setup", OWNER);
  const worker = createWorker({
    db,
    log: quietLogger(),
    workerId: "railway-postgres-worker",
    pollMs: 20,
    handlers: railwayHandlers({ db, secretBox: TEST_SECRET_BOX, railwayFetch: railway.fetch as typeof fetch, siteFetch: railway.siteFetch, pollMs: 5, adoptCheckMs: 300 }),
  });
  worker.start();
  stops.push(() => worker.stop(500));
  const connection = (await (await owner.post("/api/v1/provider-connections/railway", { token: railway.token })).json()) as ProviderConnectionDto;
  return { ...harness, owner, railway, connection };
}
type Ctx = Awaited<ReturnType<typeof studio>>;

async function settle(owner: TestClient, operationId: string): Promise<OperationDto> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const operation = (await (await owner.get(`/api/v1/operations/${operationId}`)).json()) as OperationDto;
    if (["succeeded", "failed", "needs_attention", "cancelled"].includes(operation.status)) return operation;
    await Bun.sleep(30);
  }
  throw new Error(`operation ${operationId} did not finish`);
}

async function postgresSite(ctx: Ctx, name = "Alpha") {
  const response = await ctx.owner.post("/api/v1/projects", { name, providerConnectionId: ctx.connection.id, instaticVersion: "0.0.22", databaseType: "postgres" });
  expect(response.status).toBe(202);
  const created = (await response.json()) as CreateProjectResponse;
  const operation = await settle(ctx.owner, created.operationId);
  const [row] = await db.select().from(instances).where(eq(instances.id, created.project.instance!.id));
  return { created, operation, row: row!, ref: row!.providerResourceRef as Record<string, string> };
}

const project = async (owner: TestClient, id: string) => (await (await owner.get(`/api/v1/projects/${id}`)).json()) as ProjectDto;
const latestOf = (railway: FakeRailway, serviceId: string) => [...railway.deployments.values()].filter((deployment) => deployment.serviceId === serviceId).at(-1)!;

describe("a Postgres site on Railway", () => {
  test("gets a Postgres service from Railway's own template, started first, and reaches it by reference", async () => {
    const ctx = await studio();
    const { created, operation, ref } = await postgresSite(ctx);
    expect(operation.status).toBe("succeeded");
    expect((await project(ctx.owner, created.project.id)).instance).toMatchObject({ databaseType: "postgres", status: "awaiting_setup", health: "healthy" });

    const site = ctx.railway.service(ref.serviceId!);
    const database = ctx.railway.service(ref.databaseServiceId!);
    expect(database).toMatchObject({ name: "Postgres", image: "ghcr.io/railwayapp-templates/postgres-ssl:18", volumeMountPath: "/var/lib/postgresql/data" });
    expect(ref.databaseVolumeId).toBe(database.volumeId!);
    // Instatic's template: the site's DATABASE_URL is Railway's reference, and its volume holds uploads.
    expect(site.variables).toMatchObject({ DATABASE_URL: "${{Postgres.DATABASE_URL}}", UPLOADS_DIR: "/app/storage/uploads" });
    expect(site.volumeMountPath).toBe("/app/storage");
    const password = database.variables.POSTGRES_PASSWORD!;
    expect(password.length).toBeGreaterThanOrEqual(24);
    const resolved = (await ctx.railway.fetch("https://railway", {
      headers: { authorization: `Bearer ${ctx.railway.token}` },
      body: JSON.stringify({ query: "query RailwayServiceVariables { x }", variables: { serviceId: site.id } }),
    }).then((response) => response.json())) as { data: { variables: Record<string, string> } };
    expect(resolved.data.variables.DATABASE_URL).toBe(`postgresql://postgres:${password}@postgres.railway.internal:5432/railway`);

    // The database was deployed and running before the site's first deployment.
    const deployments = [...ctx.railway.deployments.values()];
    expect(deployments.findIndex((deployment) => deployment.serviceId === database.id)).toBeLessThan(deployments.findIndex((deployment) => deployment.serviceId === site.id));

    // The password stays in Railway: nowhere in InstaticKit's records or logs.
    const [row] = await db.select().from(instances).where(eq(instances.id, created.project.instance!.id));
    const logs = await db.select().from(operationLogs).where(eq(operationLogs.operationId, created.operationId));
    expect(JSON.stringify({ row, logs })).not.toContain(password);
  });

  test("stopping stops the database too, and starting starts it first", async () => {
    const ctx = await studio();
    const { created, ref } = await postgresSite(ctx);
    const instanceId = created.project.instance!.id;

    const stop = (await (await ctx.owner.post(`/api/v1/instances/${instanceId}/stop`)).json()) as { operationId: string };
    expect((await settle(ctx.owner, stop.operationId)).status).toBe("succeeded");
    expect(latestOf(ctx.railway, ref.serviceId!).stopped).toBe(true);
    expect(latestOf(ctx.railway, ref.databaseServiceId!).stopped).toBe(true);

    // The site only answers once its database runs again.
    const start = (await (await ctx.owner.post(`/api/v1/instances/${instanceId}/restart`)).json()) as { operationId: string };
    expect((await settle(ctx.owner, start.operationId)).status).toBe("succeeded");
    expect(latestOf(ctx.railway, ref.databaseServiceId!).stopped).toBe(false);
    expect((await project(ctx.owner, created.project.id)).instance).toMatchObject({ health: "healthy" });
  });

  test("InstaticKit's backups are refused with the reason, since the database is a separate service", async () => {
    const ctx = await studio();
    const { created } = await postgresSite(ctx);
    const instanceId = created.project.instance!.id;
    const listed = (await (await ctx.owner.get(`/api/v1/instances/${instanceId}/railway-backups`)).json()) as RailwayBackupsResponse;
    expect(listed).toMatchObject({ available: false });
    expect(listed.reason).toContain("separate Postgres service");
    expect((await ctx.owner.post(`/api/v1/instances/${instanceId}/railway-backups`, {})).status).toBe(409);
  });

  test("deleting keeps both services stopped by default, or deletes the project with the data", async () => {
    const ctx = await studio();
    const kept = await postgresSite(ctx, "Kept");
    const keep = (await (await ctx.owner.post(`/api/v1/projects/${kept.created.project.id}/delete`, { destroyData: false })).json()) as { operationIds: string[] };
    expect((await settle(ctx.owner, keep.operationIds[0]!)).status).toBe("succeeded");
    expect(latestOf(ctx.railway, kept.ref.databaseServiceId!).stopped).toBe(true);

    const gone = await postgresSite(ctx, "Gone");
    const destroy = (await (await ctx.owner.post(`/api/v1/projects/${gone.created.project.id}/delete`, { destroyData: true, confirmSlug: "gone" })).json()) as { operationIds: string[] };
    expect((await settle(ctx.owner, destroy.operationIds[0]!)).status).toBe("succeeded");
    expect(ctx.railway.projects.get(gone.ref.projectId!)!.deleted).toBe(true);
  });

  test("a database deleted or stopped in Railway is noticed", async () => {
    const ctx = await studio();
    const { created, ref } = await postgresSite(ctx);
    ctx.railway.stopOutside(ref.databaseServiceId!);
    type Drift = { state: DriftState; problems: DriftProblem[] };
    const check = async () => (await (await ctx.owner.post(`/api/v1/instances/${created.project.instance!.id}/check`)).json()) as Drift;
    expect((await check()).problems).toContainEqual(expect.objectContaining({ resource: "Railway Postgres deployment", problem: "stopped" }));

    ctx.railway.deleteServiceOutside(ref.databaseServiceId!);
    ctx.railway.deleteVolumeOutside(ref.databaseServiceId!);
    const drift = await check();
    expect(drift.state).toBe("drifted");
    expect(drift.problems).toContainEqual(expect.objectContaining({ resource: "Railway Postgres service", problem: "missing" }));
    expect(drift.problems).toContainEqual(expect.objectContaining({ resource: "Railway Postgres volume", dataLost: true }));
  });
});

describe("bringing in a Railway site on Postgres", () => {
  const vars = { DATABASE_URL: "${{Postgres.DATABASE_URL}}", UPLOADS_DIR: "/app/storage/uploads", INSTATIC_SECRET_KEY: KEY, PORT: "8080" };
  const existing = async (ctx: Ctx) => (await (await ctx.owner.get(`/api/v1/provider-connections/${ctx.connection.id}/existing-sites`)).json()) as ExistingSitesResponse;

  test("its Postgres service comes along; deleting it with its data deletes only the site and its database", async () => {
    const ctx = await studio();
    const outside = ctx.railway.createOutside({ name: "harbor", image: "ghcr.io/corebunch/instatic:0.0.22", variables: vars, database: {}, others: 1 });
    const [site] = (await existing(ctx)).items;
    expect(site).toMatchObject({ name: "harbor", databaseType: "postgres", blockers: [] });
    expect(site!.notes.join(" ")).toContain("Postgres service Postgres");
    expect(site!.notes.join(" ")).toContain("1 other service");

    const response = await ctx.owner.post("/api/v1/projects/adopt", { providerConnectionId: ctx.connection.id, ref: site!.ref, name: "Harbor", setupFinished: true });
    expect(response.status).toBe(202);
    const created = (await response.json()) as CreateProjectResponse;
    expect((await settle(ctx.owner, created.operationId)).status).toBe("succeeded");
    const [row] = await db.select().from(instances).where(eq(instances.id, created.project.instance!.id));
    expect(row).toMatchObject({ databaseType: "postgres" });
    expect(row!.providerResourceRef).toMatchObject({ databaseServiceId: outside.database!.id, databaseServiceName: "Postgres", databaseVolumeId: outside.database!.volumeId });

    const destroy = (await (await ctx.owner.post(`/api/v1/projects/${created.project.id}/delete`, { destroyData: true, confirmSlug: "harbor" })).json()) as { operationIds: string[] };
    expect((await settle(ctx.owner, destroy.operationIds[0]!)).status).toBe("succeeded");
    const left = [...outside.project.services.values()].map((service) => service.name);
    expect(left).toEqual(["postgres-0"]);
    expect(ctx.railway.deletedVolumes).toEqual(expect.arrayContaining([outside.service.volumeId, outside.database!.volumeId]));
  });

  test("a database it can't manage keeps it out, with the reason", async () => {
    const ctx = await studio();
    // Only its own database in the project: not shared.
    const own = ctx.railway.createOutside({ name: "alone", image: "ghcr.io/corebunch/instatic:0.0.22", variables: vars, database: {} });
    ctx.railway.createOutside({ name: "missing-ref", image: "ghcr.io/corebunch/instatic:0.0.22", variables: { ...vars, DATABASE_URL: "${{Database.DATABASE_URL}}" }, database: {} });
    ctx.railway.createOutside({ name: "external", image: "ghcr.io/corebunch/instatic:0.0.22", variables: { ...vars, DATABASE_URL: "postgres://user:pw@db.example.com/instatic" } });
    ctx.railway.createOutside({ name: "no-db-volume", image: "ghcr.io/corebunch/instatic:0.0.22", variables: vars, database: { volume: false } });
    // By the database service's private address instead of a reference: brought in too.
    ctx.railway.createOutside({ name: "by-address", image: "ghcr.io/corebunch/instatic:0.0.22", variables: { ...vars, DATABASE_URL: "postgresql://postgres:pw@postgres.railway.internal:5432/railway" }, database: {} });
    const items = (await existing(ctx)).items;
    const blockers = (name: string) => items.find((item) => item.name === name)!.blockers.join(" ");
    expect(blockers("missing-ref")).toContain("service named Database");
    expect(blockers("external")).toContain("outside its Railway project");
    expect(blockers("no-db-volume")).toContain("has no volume");
    expect(items.find((item) => item.name === "by-address")).toMatchObject({ databaseType: "postgres", blockers: [] });
    expect(items.find((item) => item.name === "alone")!.notes.join(" ")).not.toContain("other service");
    const adopted = await ctx.owner.post("/api/v1/projects/adopt", { providerConnectionId: ctx.connection.id, ref: items.find((item) => item.name === "alone")!.ref, name: "Alone", setupFinished: true });
    const created = (await adopted.json()) as CreateProjectResponse;
    await settle(ctx.owner, created.operationId);
    expect((await project(ctx.owner, created.project.id)).instance).toMatchObject({ sharedProviderProject: false });
    expect(own.database).not.toBeNull();
  });
});
