import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { activityEvents, instanceSecrets, providerConnections } from "@instatickit/db";
import { quietLogger } from "@instatickit/operations/testing";
import type { CreateProjectResponse, InstanceLogsResponse, ListResponse, MeResponse, OperationDto, ProjectDto, ProviderConnectionDto } from "@instatickit/shared";
import { eq } from "drizzle-orm";
import { FakeRailway } from "../../../packages/providers/test/fake-railway";
import { railwayHandlers } from "../../worker/src/handlers/railway";
import { createWorker } from "../../worker/src/worker";
import { OWNER, TEST_SECRET_BOX, db, makeApp, resetSchema, seedMember, truncateAll, type TestClient } from "./harness";
import { decryptedKey } from "./system";

beforeAll(resetSchema);
beforeEach(truncateAll);

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

async function railwaySystem(railway = new FakeRailway()) {
  const harness = makeApp({ railwayFetch: railway.fetch as typeof fetch });
  const owner = harness.client();
  await owner.post("/api/v1/setup", OWNER);
  const worker = createWorker({
    db,
    log: quietLogger(),
    workerId: "railway-worker",
    pollMs: 20,
    handlers: railwayHandlers({ db, secretBox: TEST_SECRET_BOX, railwayFetch: railway.fetch as typeof fetch, siteFetch: railway.siteFetch, pollMs: 5, rateLimitWaitMs: 50 }),
  });
  worker.start();
  stops.push(() => worker.stop(500));
  return { ...harness, owner, railway };
}

type Ctx = Awaited<ReturnType<typeof railwaySystem>>;

async function connect(ctx: Ctx) {
  const response = await ctx.owner.post("/api/v1/provider-connections/railway", { token: ctx.railway.token });
  expect(response.status).toBe(201);
  return (await response.json()) as ProviderConnectionDto;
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

async function createSite(ctx: Ctx, connectionId: string, name = "Alpha", version = "0.0.20") {
  const response = await ctx.owner.post("/api/v1/projects", { name, providerConnectionId: connectionId, instaticVersion: version });
  expect(response.status).toBe(202);
  const created = (await response.json()) as CreateProjectResponse;
  return { ...created, operation: await settle(ctx.owner, created.operationId) };
}

const project = async (owner: TestClient, id: string) => (await (await owner.get(`/api/v1/projects/${id}`)).json()) as ProjectDto;
const onlyService = (railway: FakeRailway) => [...railway.liveProjects()[0]!.services.values()][0]!;

describe("connecting a Railway account", () => {
  test("a workspace token is verified, stored encrypted, and never returned", async () => {
    const ctx = await railwaySystem();
    expect((await ctx.owner.post("/api/v1/provider-connections/railway", { token: "not-the-token" })).status).toBe(400);

    const connection = await connect(ctx);
    expect(connection).toMatchObject({ providerId: "railway", status: "valid", plan: "FREE", hasRoom: true, sitesSleepWhenIdle: true });
    expect(connection.limits).toMatchObject({ projects: 1, projectCount: 0, backups: false, customDomains: false });

    const [row] = await db.select().from(providerConnections);
    expect(row!.encryptedCredentials).not.toContain(ctx.railway.token);
    const listed = await (await ctx.owner.get("/api/v1/provider-connections")).text();
    expect(listed).not.toContain(ctx.railway.token);
    expect(ctx.logs.join("\n")).not.toContain(ctx.railway.token);
    expect(JSON.stringify(await db.select().from(activityEvents))).not.toContain(ctx.railway.token);

    // The same workspace can't be connected twice.
    expect((await ctx.owner.post("/api/v1/provider-connections/railway", { token: ctx.railway.token })).status).toBe(409);
  });

  test("a revoked token is detected, and replacing it needs a token for the same workspace", async () => {
    const ctx = await railwaySystem();
    const connection = await connect(ctx);
    ctx.railway.token = "rotated-token";
    const checked = (await (await ctx.owner.post(`/api/v1/provider-connections/${connection.id}/check`)).json()) as ProviderConnectionDto;
    expect(checked).toMatchObject({ status: "invalid", hasRoom: false });
    expect(checked.lastError).toContain("revoked");

    // A token for another workspace can't take over this connection.
    ctx.railway.workspace = { id: "ws_other", name: "Someone else" };
    const wrong = await ctx.owner.post(`/api/v1/provider-connections/${connection.id}/token`, { token: "rotated-token" });
    expect(wrong.status).toBe(400);
    expect(JSON.stringify(await wrong.json())).toContain("Someone else");

    ctx.railway.workspace = { id: "ws_test", name: "Test workspace" };
    const replaced = await ctx.owner.post(`/api/v1/provider-connections/${connection.id}/token`, { token: "rotated-token" });
    expect(replaced.status).toBe(200);
    expect(((await replaced.json()) as ProviderConnectionDto).status).toBe("valid");
  });

  test("only admins manage accounts, and an account with sites can't be disconnected", async () => {
    const ctx = await railwaySystem();
    const connection = await connect(ctx);
    const me = (await (await ctx.owner.get("/api/v1/me")).json()) as MeResponse;
    const { user, password } = await seedMember(me.workspace.id, "developer", "dev@example.com");
    const developer = ctx.client();
    await developer.post("/api/v1/auth/login", { email: user.email, password });
    expect((await developer.get("/api/v1/provider-connections")).status).toBe(200);
    expect((await developer.post("/api/v1/provider-connections/railway", { token: ctx.railway.token })).status).toBe(403);

    await createSite(ctx, connection.id);
    expect((await ctx.owner.post(`/api/v1/provider-connections/${connection.id}/disconnect`)).status).toBe(409);
  }, 60_000);
});

describe("a site on Railway", () => {
  test("is created with the official Instatic Railway profile and goes live", async () => {
    const ctx = await railwaySystem();
    const connection = await connect(ctx);
    const site = await createSite(ctx, connection.id);
    expect(site.operation.status).toBe("succeeded");

    const [railwayProject] = ctx.railway.liveProjects();
    expect(railwayProject!.name).toBe(`alpha-${site.project.instance!.id.slice(0, 8)}`);
    const service = onlyService(ctx.railway);
    const key = await decryptedKey(site.project.instance!.id);
    // The documented Railway setup: one service from the pinned image, a volume at /app/storage,
    // SQLite on it, the platform domain as PUBLIC_ORIGIN, root for the volume, a health check.
    expect(service).toMatchObject({ image: "ghcr.io/corebunch/instatic:0.0.20", volumeMountPath: "/app/storage", healthcheckPath: "/health", replicas: 1, sleep: true });
    expect(service.variables).toMatchObject({
      PORT: "8080",
      DATABASE_URL: "sqlite:/app/storage/data/cms.db",
      UPLOADS_DIR: "/app/storage/uploads",
      PUBLIC_ORIGIN: "https://${{RAILWAY_PUBLIC_DOMAIN}}",
      RAILWAY_RUN_UID: "0",
      INSTATIC_SECRET_KEY: key,
    });

    const live = (await project(ctx.owner, site.project.id)).instance!;
    expect(live).toMatchObject({ providerId: "railway", status: "awaiting_setup", health: "healthy", hostname: service.domain, publicUrl: `https://${service.domain}`, dataDeletionAllowed: true });
    // InstaticKit keeps Railway's resource IDs, never the token.
    const connectionRow = (await db.select().from(providerConnections))[0]!;
    expect(connectionRow.providerAccountRef).toBe("ws_test");
  }, 60_000);

  test("an update switches the image and keeps the variables, volume and site key", async () => {
    const ctx = await railwaySystem();
    const connection = await connect(ctx);
    const site = await createSite(ctx, connection.id);
    const id = site.project.instance!.id;
    const before = { ...onlyService(ctx.railway).variables };

    const { operationId } = (await (await ctx.owner.post(`/api/v1/instances/${id}/deploy`, { instaticVersion: "0.0.21" })).json()) as { operationId: string };
    expect((await settle(ctx.owner, operationId)).status).toBe("succeeded");
    const service = onlyService(ctx.railway);
    expect(service.image).toBe("ghcr.io/corebunch/instatic:0.0.21");
    expect(service.variables).toEqual(before);
    expect(service.sleep).toBe(true);
    expect(await decryptedKey(id)).toBe(before.INSTATIC_SECRET_KEY!);
    expect((await project(ctx.owner, site.project.id)).instance).toMatchObject({ instaticVersion: "0.0.21", status: "awaiting_setup" });
  }, 60_000);

  test("a deployment Railway replaces with a newer one is followed, not reported as failed", async () => {
    const ctx = await railwaySystem();
    const connection = await connect(ctx);
    ctx.railway.supersedeNextDeploy = true;
    const site = await createSite(ctx, connection.id);
    expect(site.operation.status).toBe("succeeded");
    expect((await project(ctx.owner, site.project.id)).instance).toMatchObject({ status: "awaiting_setup", health: "healthy" });
  }, 60_000);

  test("a deployment that crashes leaves the site failed with Railway's status", async () => {
    const ctx = await railwaySystem();
    const connection = await connect(ctx);
    ctx.railway.deployOutcome = ["INITIALIZING", "DEPLOYING", "CRASHED"];
    const site = await createSite(ctx, connection.id);
    expect(site.operation).toMatchObject({ status: "failed", errorCode: "RAILWAY_DEPLOY_FAILED" });
    expect(site.operation.errorMessage).toContain("CRASHED");
    expect((await project(ctx.owner, site.project.id)).instance?.status).toBe("failed");
  }, 60_000);

  test("a long name is shortened to fit Railway's 32-character project names", async () => {
    const ctx = await railwaySystem();
    const connection = await connect(ctx);
    const site = await createSite(ctx, connection.id, "Railway backup and domain test");
    expect(site.operation.status).toBe("succeeded");
    expect(site.operation.attempt).toBe(1);
    const name = ctx.railway.liveProjects()[0]!.name;
    expect(name).toBe(`railway-backup-and-doma-${site.project.instance!.id.slice(0, 8)}`);
    expect(name.length).toBeLessThanOrEqual(32);
  }, 60_000);

  test("a plan with no room left is refused before anything is created", async () => {
    const ctx = await railwaySystem();
    const connection = await connect(ctx);
    await createSite(ctx, connection.id);
    await ctx.owner.post(`/api/v1/provider-connections/${connection.id}/check`);
    const refused = await ctx.owner.post("/api/v1/projects", { name: "Beta", providerConnectionId: connection.id, instaticVersion: "0.0.21" });
    expect(refused.status).toBe(409);
    expect(JSON.stringify(await refused.json())).toContain("FREE plan allows 1 project");
    expect(ctx.railway.liveProjects()).toHaveLength(1);
  }, 60_000);

  test("Railway's project rate limit is waited out, and a retry never makes a second project", async () => {
    const railway = new FakeRailway();
    railway.projectLimit = 0;
    const ctx = await railwaySystem(railway);
    const connection = await connect(ctx);
    // Make the first creation look like an earlier attempt's: the rate limit then trips once.
    railway.projectRateLimitMs = 200;
    (railway as unknown as { lastProjectAt: number }).lastProjectAt = Date.now();
    const site = await createSite(ctx, connection.id);
    expect(site.operation.status).toBe("succeeded");
    expect(site.operation.attempt).toBeGreaterThan(1);
    expect(railway.liveProjects()).toHaveLength(1);
  }, 60_000);

  test("a token revoked mid-life fails the next action clearly and marks the account", async () => {
    const ctx = await railwaySystem();
    const connection = await connect(ctx);
    const site = await createSite(ctx, connection.id);
    ctx.railway.token = "revoked-elsewhere";
    const { operationId } = (await (await ctx.owner.post(`/api/v1/instances/${site.project.instance!.id}/restart`)).json()) as { operationId: string };
    expect(await settle(ctx.owner, operationId)).toMatchObject({ status: "failed", errorCode: "RAILWAY_AUTH_FAILED", attempt: 1 });
    const [listed] = ((await (await ctx.owner.get("/api/v1/provider-connections")).json()) as ListResponse<ProviderConnectionDto>).items;
    expect(listed?.status).toBe("invalid");
  }, 60_000);

  test("stop, start again, recent logs, and confirming setup", async () => {
    const ctx = await railwaySystem();
    const connection = await connect(ctx);
    const site = await createSite(ctx, connection.id);
    const id = site.project.instance!.id;
    const act = async (path: string) => settle(ctx.owner, ((await (await ctx.owner.post(path)).json()) as { operationId: string }).operationId);

    expect((await act(`/api/v1/instances/${id}/stop`)).status).toBe("succeeded");
    expect((await project(ctx.owner, site.project.id)).instance?.status).toBe("stopped");
    expect((await act(`/api/v1/instances/${id}/restart`)).status).toBe("succeeded");
    expect((await project(ctx.owner, site.project.id)).instance).toMatchObject({ status: "awaiting_setup", health: "healthy" });

    const logs = (await (await ctx.owner.get(`/api/v1/instances/${id}/logs`)).json()) as InstanceLogsResponse;
    expect(logs.lines[0]?.message).toContain("listening");
    // Railway has no setup gate: there is no claim link, and confirming only records it.
    expect((await ctx.owner.get(`/api/v1/instances/${id}/claim-link`)).status).toBe(409);
    expect((await act(`/api/v1/instances/${id}/setup-complete`)).status).toBe("succeeded");
    expect((await project(ctx.owner, site.project.id)).instance).toMatchObject({ setupState: "acknowledged", status: "running" });
  }, 60_000);

  test("deleting keeps the Railway project by default, or deletes it with the data", async () => {
    const ctx = await railwaySystem();
    ctx.railway.projectLimit = 0;
    const connection = await connect(ctx);
    const kept = await createSite(ctx, connection.id, "Kept");
    const removal = (await (await ctx.owner.post(`/api/v1/projects/${kept.project.id}/delete`, {})).json()) as { operationIds: string[] };
    expect((await settle(ctx.owner, removal.operationIds[0]!)).status).toBe("succeeded");
    expect(ctx.railway.liveProjects()).toHaveLength(1);
    expect((await ctx.owner.get(`/api/v1/projects/${kept.project.id}`)).status).toBe(404);

    const gone = await createSite(ctx, connection.id, "Gone");
    const destroy = (await (await ctx.owner.post(`/api/v1/projects/${gone.project.id}/delete`, { destroyData: true, confirmSlug: "gone" })).json()) as { operationIds: string[] };
    expect((await settle(ctx.owner, destroy.operationIds[0]!)).status).toBe("succeeded");
    expect(ctx.railway.liveProjects().map((p) => p.name)).toEqual([`kept-${kept.project.instance!.id.slice(0, 8)}`]);
    expect(await db.select().from(instanceSecrets).where(eq(instanceSecrets.instanceId, gone.project.instance!.id))).toHaveLength(0);
  }, 60_000);
});
