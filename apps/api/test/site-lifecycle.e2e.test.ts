import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { agentCommands, hosts, instanceSecrets, instanceStorage, operationLogs, operations } from "@instatickit/db";
import type { CreateProjectResponse, ListResponse, ProjectDto } from "@instatickit/shared";
import { eq } from "drizzle-orm";
import { FakeDocker, INSTATIC_DIGEST, INSTATIC_NEXT_DIGEST } from "../../agent/test/fake-docker";
import { db, resetSchema, truncateAll } from "./harness";
import { createSite, decryptedKey, project, settle, stopSystems, system } from "./system";

beforeAll(resetSchema);
beforeEach(truncateAll);

afterEach(stopSystems);

describe("two isolated sites on one Docker host", () => {
  test("are created, routed, gated and healthy", async () => {
    const ctx = await system();
    const alpha = await createSite(ctx, "Alpha");
    const beta = await createSite(ctx, "Beta");
    expect(alpha.operation.status).toBe("succeeded");
    expect(beta.operation.status).toBe("succeeded");
    expect(alpha.operation.steps.map((step) => step.key)).toEqual([
      "preflight",
      "edge_proxy",
      "pull_image",
      "network",
      "volumes",
      "database",
      "container",
      "route",
      "wait_healthy",
      "record",
    ]);

    const a = (await project(ctx.owner, alpha.project.id)).instance!;
    expect(a).toMatchObject({
      status: "awaiting_setup",
      health: "healthy",
      setupState: "gated",
      hostname: "alpha.sites.test",
      publicUrl: "https://alpha.sites.test",
      adminUrl: "https://alpha.sites.test/admin",
      imageDigest: INSTATIC_DIGEST,
      activeOperationId: null,
    });

    // Separate container, network, volumes and key for each site.
    const ida = alpha.project.instance!.id;
    const idb = beta.project.instance!.id;
    const docker = ctx.docker;
    expect(docker.containers.has(`instatickit-${ida}-app`) && docker.containers.has(`instatickit-${idb}-app`)).toBe(true);
    expect([...docker.networks.get(`instatickit-${ida}-net`)!.containers].sort()).toEqual([`instatickit-${ida}-app`, "instatickit-edge"].sort());
    expect(docker.containers.get(`instatickit-${ida}-app`)!.mounts.map((mount) => mount.source)).toEqual([`instatickit-${ida}-data`, `instatickit-${ida}-uploads`]);

    const keyA = await decryptedKey(ida);
    const keyB = await decryptedKey(idb);
    expect(keyA).not.toBe(keyB);
    expect(docker.envOf(`instatickit-${ida}-app`).INSTATIC_SECRET_KEY).toBe(keyA);
    expect(docker.envOf(`instatickit-${ida}-app`).PUBLIC_ORIGIN).toBe("https://alpha.sites.test");
    expect(docker.envOf(`instatickit-${ida}-app`).TRUSTED_PROXY_CIDRS).toBe(docker.networks.get(`instatickit-${ida}-net`)!.subnet);
    expect(docker.envOf(`instatickit-${ida}-app`).DATABASE_URL).toBe("sqlite:/app/data/cms.db");

    const storage = await db.select().from(instanceStorage).where(eq(instanceStorage.instanceId, ida));
    expect(storage.map((row) => [row.role, row.providerRef, row.state]).sort()).toEqual([
      ["data", `instatickit-${ida}-data`, "attached"],
      ["uploads", `instatickit-${ida}-uploads`, "attached"],
    ]);

    // Keys reached the agent only at claim time: never in stored commands, logs or responses.
    const stored = JSON.stringify(await db.select().from(agentCommands));
    const logged = JSON.stringify(await db.select().from(operationLogs));
    for (const key of [keyA, keyB]) {
      expect(stored).not.toContain(key);
      expect(logged).not.toContain(key);
      expect(ctx.exchanges.map((exchange) => exchange.body).join("")).not.toContain(key);
      expect(ctx.logs.join("")).not.toContain(key);
    }
  }, 60_000);

  test("the claim link opens the gate for the owner, and finishing setup removes it", async () => {
    const ctx = await system();
    const alpha = await createSite(ctx, "Alpha");
    const id = alpha.project.instance!.id;

    const { url } = (await (await ctx.owner.get(`/api/v1/instances/${id}/claim-link`)).json()) as { url: string };
    const token = new URL(url).searchParams.get("token")!;
    expect(url).toStartWith("https://alpha.sites.test/__instatickit/claim?token=");
    expect(JSON.stringify(ctx.docker.edgeConfigs.at(-1))).toContain(token);

    const released = await settle(ctx.owner, ((await (await ctx.owner.post(`/api/v1/instances/${id}/setup-complete`)).json()) as { operationId: string }).operationId);
    expect(released.status).toBe("succeeded");
    expect((await project(ctx.owner, alpha.project.id)).instance).toMatchObject({ setupState: "acknowledged", status: "running" });
    expect(JSON.stringify(ctx.docker.edgeConfigs.at(-1))).not.toContain(token);
    expect((await ctx.owner.get(`/api/v1/instances/${id}/claim-link`)).status).toBe(409);
  }, 60_000);

  test("an update keeps the data and the encryption key", async () => {
    const ctx = await system();
    const alpha = await createSite(ctx, "Alpha");
    const id = alpha.project.instance!.id;
    const key = await decryptedKey(id);
    ctx.docker.writeFile(`instatickit-${id}-data`, "cms.db", "pages and settings");
    ctx.docker.writeFile(`instatickit-${id}-uploads`, "media/hero.jpg", "image bytes");

    const response = await ctx.owner.post(`/api/v1/instances/${id}/deploy`, { instaticVersion: "0.0.22" });
    expect(response.status).toBe(202);
    const operation = await settle(ctx.owner, ((await response.json()) as { operationId: string }).operationId);
    expect(operation.status).toBe("succeeded");

    const instance = (await project(ctx.owner, alpha.project.id)).instance!;
    expect(instance).toMatchObject({ instaticVersion: "0.0.22", imageDigest: INSTATIC_NEXT_DIGEST, status: "awaiting_setup" });
    expect(ctx.docker.containers.get(`instatickit-${id}-app`)!.image).toBe(INSTATIC_NEXT_DIGEST);
    expect(ctx.docker.readFile(`instatickit-${id}-data`, "cms.db")).toBe("pages and settings");
    expect(ctx.docker.readFile(`instatickit-${id}-uploads`, "media/hero.jpg")).toBe("image bytes");
    expect(ctx.docker.envOf(`instatickit-${id}-app`).INSTATIC_SECRET_KEY).toBe(key);
    expect(await decryptedKey(id)).toBe(key);
  }, 60_000);

  test("restart, stop, and one operation at a time", async () => {
    const ctx = await system();
    const alpha = await createSite(ctx, "Alpha");
    const id = alpha.project.instance!.id;

    const restart = (await (await ctx.owner.post(`/api/v1/instances/${id}/restart`)).json()) as { operationId: string };
    // While the restart is queued or running, nothing else may start.
    expect((await ctx.owner.post(`/api/v1/instances/${id}/stop`)).status).toBe(409);
    expect((await settle(ctx.owner, restart.operationId)).status).toBe("succeeded");

    const stop = (await (await ctx.owner.post(`/api/v1/instances/${id}/stop`)).json()) as { operationId: string };
    expect((await settle(ctx.owner, stop.operationId)).status).toBe("succeeded");
    expect((await project(ctx.owner, alpha.project.id)).instance).toMatchObject({ status: "stopped" });
    expect(ctx.docker.containers.get(`instatickit-${id}-app`)!.running).toBe(false);
  }, 60_000);
});

describe("deleting a site", () => {
  test("keeps its volumes and key by default", async () => {
    const ctx = await system();
    const alpha = await createSite(ctx, "Alpha");
    const id = alpha.project.instance!.id;
    ctx.docker.writeFile(`instatickit-${id}-data`, "cms.db", "keep me");

    const response = await ctx.owner.post(`/api/v1/projects/${alpha.project.id}/delete`, {});
    const { operationIds } = (await response.json()) as { operationIds: string[] };
    expect((await settle(ctx.owner, operationIds[0]!)).status).toBe("succeeded");

    expect((await ctx.owner.get(`/api/v1/projects/${alpha.project.id}`)).status).toBe(404);
    expect(ctx.docker.containers.has(`instatickit-${id}-app`)).toBe(false);
    expect(ctx.docker.readFile(`instatickit-${id}-data`, "cms.db")).toBe("keep me");
    const storage = await db.select().from(instanceStorage).where(eq(instanceStorage.instanceId, id));
    expect(storage.every((row) => row.state === "retained")).toBe(true);
    expect(await decryptedKey(id)).toBeString();
  }, 60_000);

  test("frees its name and hostname for a new site, which doesn't touch the kept data", async () => {
    const ctx = await system();
    const first = await createSite(ctx, "Alpha");
    const oldId = first.project.instance!.id;
    ctx.docker.writeFile(`instatickit-${oldId}-data`, "cms.db", "keep me");
    const { operationIds } = (await (await ctx.owner.post(`/api/v1/projects/${first.project.id}/delete`, {})).json()) as { operationIds: string[] };
    expect((await settle(ctx.owner, operationIds[0]!)).status).toBe("succeeded");

    const second = await createSite(ctx, "Alpha");
    expect(second.operation.status).toBe("succeeded");
    const newId = second.project.instance!.id;
    expect(newId).not.toBe(oldId);
    expect((await project(ctx.owner, second.project.id)).instance).toMatchObject({ hostname: "alpha.sites.test", health: "healthy" });
    expect(ctx.docker.containers.get(`instatickit-${newId}-app`)!.mounts.map((mount) => mount.source)).toEqual([`instatickit-${newId}-data`, `instatickit-${newId}-uploads`]);
    expect(ctx.docker.readFile(`instatickit-${oldId}-data`, "cms.db")).toBe("keep me");
    expect(await decryptedKey(newId)).not.toBe(await decryptedKey(oldId));

    // A live project still holds its slug.
    const taken = await ctx.owner.post("/api/v1/projects", { name: "Alpha", hostId: ctx.hostId, instaticVersion: "v0.0.21" });
    expect(taken.status).toBe(400);
  }, 60_000);

  test("destroying data needs the slug typed out, and the host operator's permission", async () => {
    const ctx = await system();
    const alpha = await createSite(ctx, "Alpha");
    const path = `/api/v1/projects/${alpha.project.id}/delete`;

    expect((await ctx.owner.post(path, { destroyData: true, confirmSlug: "wrong" })).status).toBe(400);

    // The agent reported that its operator did not allow data deletion: the dashboard knows,
    // and the request is refused at once instead of queuing an operation bound to fail.
    expect((await project(ctx.owner, alpha.project.id)).instance?.dataDeletionAllowed).toBe(false);
    const refused = await ctx.owner.post(path, { destroyData: true, confirmSlug: "alpha" });
    expect(refused.status).toBe(409);
    expect(JSON.stringify(await refused.json())).toContain("ALLOW_DATA_DELETION");
    expect(await db.select().from(operations).where(eq(operations.operationType, "instance.delete"))).toHaveLength(0);
    expect((await project(ctx.owner, alpha.project.id)).instance?.status).toBe("awaiting_setup");
    expect(ctx.docker.volumes.has(`instatickit-${alpha.project.instance!.id}-data`)).toBe(true);
  }, 60_000);

  test("a delete the agent refuses leaves the site as it was, not failed", async () => {
    // InstaticKit believes deletion is allowed (say the setting changed since the last
    // heartbeat), but the agent still enforces its own policy.
    const ctx = await system();
    const alpha = await createSite(ctx, "Alpha");
    // Paused so a heartbeat can't report the real setting before the request is accepted.
    await ctx.stopAgent();
    await db.update(hosts).set({ allowDataDeletion: true }).where(eq(hosts.id, ctx.hostId));
    const { operationIds } = (await (await ctx.owner.post(`/api/v1/projects/${alpha.project.id}/delete`, { destroyData: true, confirmSlug: "alpha" })).json()) as {
      operationIds: string[];
    };
    ctx.startAgent();
    expect(await settle(ctx.owner, operationIds[0]!)).toMatchObject({ status: "failed", errorCode: "POLICY_VIOLATION" });
    expect((await project(ctx.owner, alpha.project.id)).instance?.status).toBe("awaiting_setup");
    expect(ctx.docker.containers.get(`instatickit-${alpha.project.instance!.id}-app`)?.running).toBe(true);
  }, 60_000);

  test("a site whose server was removed from InstaticKit can still be deleted, keeping its data", async () => {
    const ctx = await system();
    const alpha = await createSite(ctx, "Alpha");
    const id = alpha.project.instance!.id;
    expect((await ctx.owner.post(`/api/v1/hosts/${ctx.hostId}/revoke`, {})).status).toBe(200);
    const path = `/api/v1/projects/${alpha.project.id}/delete`;

    // Its data can't be deleted from here any more...
    const refused = await ctx.owner.post(path, { destroyData: true, confirmSlug: "alpha" });
    expect(refused.status).toBe(409);
    expect(JSON.stringify(await refused.json())).toContain("removed from InstaticKit");

    // ...but the site can be removed from InstaticKit, touching nothing on the server.
    const { operationIds } = (await (await ctx.owner.post(path, {})).json()) as { operationIds: string[] };
    expect((await settle(ctx.owner, operationIds[0]!)).status).toBe("succeeded");
    expect((await ctx.owner.get(`/api/v1/projects/${alpha.project.id}`)).status).toBe(404);
    expect(ctx.docker.containers.has(`instatickit-${id}-app`)).toBe(true);
    const storage = await db.select().from(instanceStorage).where(eq(instanceStorage.instanceId, id));
    expect(storage.every((row) => row.state === "retained")).toBe(true);
  }, 60_000);

  test("a delete that failed can be tried again", async () => {
    const ctx = await system();
    const alpha = await createSite(ctx, "Alpha");
    const path = `/api/v1/projects/${alpha.project.id}/delete`;
    // First attempt: refused by the agent after InstaticKit accepted it.
    await ctx.stopAgent();
    await db.update(hosts).set({ allowDataDeletion: true }).where(eq(hosts.id, ctx.hostId));
    const first = (await (await ctx.owner.post(path, { destroyData: true, confirmSlug: "alpha" })).json()) as { operationIds: string[] };
    ctx.startAgent();
    expect((await settle(ctx.owner, first.operationIds[0]!)).status).toBe("failed");

    // Second attempt, keeping the data: a new operation, and it works.
    const second = (await (await ctx.owner.post(path, {})).json()) as { operationIds: string[] };
    expect(second.operationIds[0]).not.toBe(first.operationIds[0]);
    expect((await settle(ctx.owner, second.operationIds[0]!)).status).toBe("succeeded");
    expect((await ctx.owner.get(`/api/v1/projects/${alpha.project.id}`)).status).toBe(404);
  }, 60_000);

  test("with the host operator's permission, data and key are destroyed", async () => {
    const ctx = await system({ agent: { allowDataDeletion: true } });
    const alpha = await createSite(ctx, "Alpha");
    const id = alpha.project.instance!.id;
    expect((await project(ctx.owner, alpha.project.id)).instance?.dataDeletionAllowed).toBe(true);
    const { operationIds } = (await (await ctx.owner.post(`/api/v1/projects/${alpha.project.id}/delete`, { destroyData: true, confirmSlug: "alpha" })).json()) as {
      operationIds: string[];
    };
    expect((await settle(ctx.owner, operationIds[0]!)).status).toBe("succeeded");
    expect(ctx.docker.volumes.has(`instatickit-${id}-data`)).toBe(false);
    expect(await db.select().from(instanceSecrets).where(eq(instanceSecrets.instanceId, id))).toHaveLength(0);
  }, 60_000);
});

test("a host that cannot run the image fails creation with the reason", async () => {
  const docker = new FakeDocker();
  docker.arch = "arm64";
  const ctx = await system({ docker });
  const alpha = await createSite(ctx, "Alpha");
  expect(alpha.operation).toMatchObject({ status: "failed", errorCode: "PREFLIGHT_FAILED" });
  expect(alpha.operation.errorMessage).toContain("linux/arm64");
  expect((await project(ctx.owner, alpha.project.id)).instance).toMatchObject({ status: "failed" });
  expect(docker.containers.size).toBe(0);
}, 60_000);

test("creating a site requires a base domain and an enrolled host", async () => {
  const ctx = await system();
  await ctx.owner.patch("/api/v1/workspace", { baseDomain: null });
  expect((await ctx.owner.post("/api/v1/projects", { name: "Alpha", hostId: ctx.hostId, instaticVersion: "0.0.21" })).status).toBe(409);
  await ctx.owner.patch("/api/v1/workspace", { baseDomain: "sites.test" });
  expect((await ctx.owner.post("/api/v1/projects", { name: "Alpha", hostId: crypto.randomUUID(), instaticVersion: "0.0.21" })).status).toBe(400);
  expect((await ctx.owner.post("/api/v1/projects", { name: "Alpha", hostId: ctx.hostId, instaticVersion: "latest" })).status).toBe(400);
  const ok = await ctx.owner.post("/api/v1/projects", { name: "Alpha", hostId: ctx.hostId, instaticVersion: "0.0.21" });
  await settle(ctx.owner, ((await ok.json()) as CreateProjectResponse).operationId);
  expect((await ctx.owner.post("/api/v1/projects", { name: "Alpha", hostId: ctx.hostId, instaticVersion: "0.0.21" })).status).toBe(400);
}, 60_000);

test("operations are only visible within their workspace", async () => {
  const ctx = await system();
  const alpha = await createSite(ctx, "Alpha");
  const [operation] = await db.select().from(operations).where(eq(operations.id, alpha.operationId));
  expect(operation).toBeDefined();
  const stranger = ctx.client();
  expect((await stranger.get(`/api/v1/operations/${alpha.operationId}`)).status).toBe(401);
  expect((await ctx.owner.get(`/api/v1/operations/${crypto.randomUUID()}`)).status).toBe(404);
  const list = (await (await ctx.owner.get("/api/v1/projects")).json()) as ListResponse<ProjectDto>;
  expect(list.items[0]?.instance?.hostname).toBe("alpha.sites.test");
}, 60_000);
