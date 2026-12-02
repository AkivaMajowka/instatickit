import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { agentCommands, instanceSecrets, instanceStorage } from "@instatickit/db";
import { encryptionContext } from "@instatickit/security";
import type { BackupDto, CreateBackupResponse, CreateProjectResponse, InstanceDto, ListResponse } from "@instatickit/shared";
import { and, eq } from "drizzle-orm";
import { FAKE_DATABASE_FILE, POSTGRES_TAG } from "../../agent/test/fake-docker";
import { TEST_SECRET_BOX, db, resetSchema, truncateAll } from "./harness";
import { project, settle, stopSystems, system, type System } from "./system";

beforeAll(resetSchema);
beforeEach(truncateAll);
afterEach(stopSystems);

async function postgresSite(ctx: System, name = "Alpha") {
  const response = await ctx.owner.post("/api/v1/projects", { name, hostId: ctx.hostId, instaticVersion: "v0.0.21", databaseType: "postgres" });
  expect(response.status).toBe(202);
  const created = (await response.json()) as CreateProjectResponse;
  const operation = await settle(ctx.owner, created.operationId);
  const id = created.project.instance!.id;
  const files = (role: string) => ctx.docker.volumes.get(`instatickit-${id}-${role}`)!.files;
  return { id, projectId: created.project.id, operation, files };
}

async function secret(instanceId: string, name: string) {
  const [row] = await db
    .select()
    .from(instanceSecrets)
    .where(and(eq(instanceSecrets.instanceId, instanceId), eq(instanceSecrets.secretName, name)));
  return TEST_SECRET_BOX.open({ value: row!.encryptedValue, keyVersion: row!.keyVersion }, encryptionContext.instanceSecret(instanceId, name));
}

async function run(ctx: System, path: string, body?: unknown) {
  const response = await ctx.owner.post(path, body);
  expect(response.status).toBe(202);
  const json = (await response.json()) as { operationId?: string; operationIds?: string[] };
  const operation = await settle(ctx.owner, json.operationId ?? json.operationIds![0]!);
  expect(operation.status).toBe("succeeded");
  return json;
}

describe("a Postgres site on a Docker host", () => {
  test("gets its own database container, reachable only on the site's network, with a password that never leaves the secrets", async () => {
    const ctx = await system();
    const site = await postgresSite(ctx);
    expect(site.operation.status).toBe("succeeded");
    expect(site.operation.steps.map((step) => step.key)).toContain("database");
    expect((await project(ctx.owner, site.projectId)).instance).toMatchObject({ databaseType: "postgres", status: "awaiting_setup", health: "healthy" });

    const docker = ctx.docker;
    const database = docker.containers.get(`instatickit-${site.id}-db`)!;
    expect(database).toMatchObject({ image: POSTGRES_TAG, running: true, health: "healthy" });
    expect(database.mounts).toEqual([{ source: `instatickit-${site.id}-postgres`, target: "/var/lib/postgresql/data" }]);
    expect([...docker.networks.get(`instatickit-${site.id}-net`)!.containers].sort()).toEqual([`instatickit-${site.id}-app`, `instatickit-${site.id}-db`, "instatickit-edge"].sort());
    expect((database.spec.HostConfig as { PortBindings?: unknown }).PortBindings).toBeUndefined();

    // The site has no SQLite data volume: uploads only, and DATABASE_URL points at its database.
    expect(docker.containers.get(`instatickit-${site.id}-app`)!.mounts.map((mount) => mount.source)).toEqual([`instatickit-${site.id}-uploads`]);
    expect(docker.volumes.has(`instatickit-${site.id}-data`)).toBe(false);
    const password = await secret(site.id, "POSTGRES_PASSWORD");
    expect(password).toMatch(/^[0-9a-f]{48}$/);
    expect(docker.envOf(`instatickit-${site.id}-app`).DATABASE_URL).toBe(`postgres://instatic:${password}@instatickit-${site.id}-db:5432/instatic`);
    expect(docker.envOf(`instatickit-${site.id}-db`)).toMatchObject({ POSTGRES_PASSWORD: password, POSTGRES_USER: "instatic", POSTGRES_DB: "instatic" });
    expect(await secret(site.id, "DATABASE_URL")).toBe(docker.envOf(`instatickit-${site.id}-app`).DATABASE_URL!);

    const roles = (await db.select().from(instanceStorage).where(eq(instanceStorage.instanceId, site.id))).map((row) => [row.role, row.mountPath]);
    expect(roles.sort()).toEqual([
      ["postgres", "/var/lib/postgresql/data"],
      ["uploads", "/app/uploads"],
    ]);
    // Commands carry references; the password only travels as a claim-time secret.
    const payloads = JSON.stringify((await db.select().from(agentCommands)).map((command) => command.payloadJson));
    expect(payloads).not.toContain(password);
  }, 60_000);

  test("stops and starts with its database, and an update keeps the data", async () => {
    const ctx = await system();
    const site = await postgresSite(ctx);
    site.files("postgres").set(FAKE_DATABASE_FILE, "content-v1");

    await run(ctx, `/api/v1/instances/${site.id}/stop`);
    expect(ctx.docker.containers.get(`instatickit-${site.id}-app`)!.running).toBe(false);
    expect(ctx.docker.containers.get(`instatickit-${site.id}-db`)!.running).toBe(false);

    await run(ctx, `/api/v1/instances/${site.id}/restart`);
    expect(ctx.docker.containers.get(`instatickit-${site.id}-db`)!.running).toBe(true);
    expect(ctx.docker.containers.get(`instatickit-${site.id}-app`)!.running).toBe(true);

    await run(ctx, `/api/v1/instances/${site.id}/deploy`, { instaticVersion: "0.0.22" });
    expect((await project(ctx.owner, site.projectId)).instance).toMatchObject({ instaticVersion: "0.0.22", health: "healthy" });
    expect(site.files("postgres").get(FAKE_DATABASE_FILE)).toBe("content-v1");
  }, 60_000);

  test("is backed up with pg_dump and restored into a fresh copy, uploads included", async () => {
    const ctx = await system();
    const site = await postgresSite(ctx);
    site.files("postgres").set(FAKE_DATABASE_FILE, "content-v1");
    site.files("uploads").set("media/photo.png", "photo-v1");

    const created = (await (await ctx.owner.post(`/api/v1/instances/${site.id}/backups`)).json()) as CreateBackupResponse;
    expect((await settle(ctx.owner, created.operationId)).status).toBe("succeeded");
    const listed = ((await (await ctx.owner.get(`/api/v1/instances/${site.id}/backups`)).json()) as ListResponse<BackupDto>).items;
    expect(listed[0]).toMatchObject({ status: "available", restorable: true });

    // Postgres helpers run the agent's own Postgres image on the site's network; nothing else gets a network.
    const helpers = ctx.docker.helperRuns.map((run) => ({ image: run.spec.Image, network: run.spec.HostConfig.NetworkMode }));
    expect(helpers).toContainEqual({ image: POSTGRES_TAG, network: `instatickit-${site.id}-net` });
    expect(helpers.filter((helper) => helper.image !== POSTGRES_TAG).every((helper) => helper.network === "none")).toBe(true);
    // The staged dump is gone once archived.
    expect([...site.files("backups").keys()].filter((key) => key.startsWith(".instatickit-stage-"))).toEqual([]);

    site.files("postgres").set(FAKE_DATABASE_FILE, "content-v2");
    site.files("uploads").delete("media/photo.png");
    await run(ctx, `/api/v1/backups/${created.backup.id}/restore`, { confirmSlug: "alpha" });
    expect(site.files("postgres").get(FAKE_DATABASE_FILE)).toBe("content-v1");
    expect(site.files("uploads").get("media/photo.png")).toBe("photo-v1");
    expect((await project(ctx.owner, site.projectId)).instance).toMatchObject({ health: "healthy" });
    expect(ctx.docker.containers.get(`instatickit-${site.id}-app`)!.running).toBe(true);
  }, 60_000);

  test("a database container removed by hand is noticed", async () => {
    const ctx = await system();
    const site = await postgresSite(ctx);
    const check = async () => (await (await ctx.owner.post(`/api/v1/instances/${site.id}/check`)).json()) as InstanceDto["drift"];
    const until = async (state: string) => {
      const deadline = Date.now() + 10_000;
      for (let last = await check(); ; last = await check()) {
        if (last.state === state) return last;
        if (Date.now() > deadline) throw new Error(`drift never became ${state}: ${JSON.stringify(last)}`);
        await Bun.sleep(250);
      }
    };
    await until("in_sync");
    ctx.docker.containers.delete(`instatickit-${site.id}-db`);
    const drift = await until("drifted");
    expect(drift.problems).toEqual([expect.objectContaining({ resource: `instatickit-${site.id}-db`, problem: "missing" })]);
  }, 60_000);

  test("deleting it with its data removes the database container and volume", async () => {
    const ctx = await system({ agent: { allowDataDeletion: true } });
    const site = await postgresSite(ctx);
    await run(ctx, `/api/v1/projects/${site.projectId}/delete`, { destroyData: true, confirmSlug: "alpha" });
    expect(ctx.docker.containers.has(`instatickit-${site.id}-db`)).toBe(false);
    expect(ctx.docker.volumes.has(`instatickit-${site.id}-postgres`)).toBe(false);
    expect(ctx.docker.volumes.has(`instatickit-${site.id}-uploads`)).toBe(false);
  }, 60_000);
});
