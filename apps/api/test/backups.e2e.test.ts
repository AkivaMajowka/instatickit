import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { backups, instanceSecrets } from "@instatickit/db";
import type { BackupDto, CreateBackupResponse, ListResponse, MeResponse } from "@instatickit/shared";
import { eq } from "drizzle-orm";
import { db, resetSchema, seedMember, seedWorkspace, truncateAll } from "./harness";
import { createSite, project, settle, stopSystems, system, type System } from "./system";

beforeAll(resetSchema);
beforeEach(truncateAll);
afterEach(stopSystems);

/** A running site with some content in its database and uploads. */
async function siteWithContent(ctx: System) {
  const alpha = await createSite(ctx, "Alpha");
  const instanceId = alpha.project.instance!.id;
  const files = (role: string) => ctx.docker.volumes.get(`instatickit-${instanceId}-${role}`)!.files;
  files("data").set("cms.db", "content-v1");
  files("uploads").set("media/photo.png", "photo-v1");
  return { projectId: alpha.project.id, instanceId, files };
}

async function backUp(ctx: System, instanceId: string) {
  const response = await ctx.owner.post(`/api/v1/instances/${instanceId}/backups`);
  expect(response.status).toBe(202);
  const created = (await response.json()) as CreateBackupResponse;
  expect((await settle(ctx.owner, created.operationId)).status).toBe("succeeded");
  return created.backup;
}

async function listBackups(ctx: System, instanceId: string) {
  return ((await (await ctx.owner.get(`/api/v1/instances/${instanceId}/backups`)).json()) as ListResponse<BackupDto>).items;
}

describe("backing up and restoring a Docker site", () => {
  test("a restore brings back the database and uploads, after backing up the current state", async () => {
    const ctx = await system();
    const site = await siteWithContent(ctx);
    const backup = await backUp(ctx, site.instanceId);

    const [listed] = await listBackups(ctx, site.instanceId);
    expect(listed).toMatchObject({ id: backup.id, status: "available", trigger: "manual", storage: "host_volume", instaticVersion: "0.0.21", restorable: true });
    expect(listed!.sizeBytes).toBeGreaterThan(0);

    // The site moves on, then the owner restores.
    site.files("data").set("cms.db", "content-v2");
    site.files("uploads").delete("media/photo.png");
    const response = await ctx.owner.post(`/api/v1/backups/${backup.id}/restore`, { confirmSlug: "alpha" });
    expect(response.status).toBe(202);
    expect((await project(ctx.owner, site.projectId)).instance?.status).toBe("restoring");
    const { operationId } = (await response.json()) as { operationId: string };
    expect((await settle(ctx.owner, operationId)).status).toBe("succeeded");

    expect(site.files("data").get("cms.db")).toBe("content-v1");
    expect(site.files("uploads").get("media/photo.png")).toBe("photo-v1");
    expect((await project(ctx.owner, site.projectId)).instance).toMatchObject({ status: "awaiting_setup", health: "healthy" });

    // The state just before the restore was kept, so the restore can be undone.
    const after = await listBackups(ctx, site.instanceId);
    const safety = after.find((item) => item.trigger === "pre_restore");
    expect(safety).toMatchObject({ status: "available", restorable: true });
    const undo = (await (await ctx.owner.post(`/api/v1/backups/${safety!.id}/restore`, { confirmSlug: "alpha" })).json()) as { operationId: string };
    expect((await settle(ctx.owner, undo.operationId)).status).toBe("succeeded");
    expect(site.files("data").get("cms.db")).toBe("content-v2");
  }, 60_000);

  test("restoring needs the slug typed out, and a backup taken with the site's current key", async () => {
    const ctx = await system();
    const site = await siteWithContent(ctx);
    const backup = await backUp(ctx, site.instanceId);
    const path = `/api/v1/backups/${backup.id}/restore`;
    expect((await ctx.owner.post(path, { confirmSlug: "wrong" })).status).toBe(400);

    // A backup whose key fingerprint differs could not decrypt the site's settings.
    await db.update(backups).set({ keyFingerprint: "different" }).where(eq(backups.id, backup.id));
    expect((await listBackups(ctx, site.instanceId))[0]?.restorable).toBe(false);
    const refused = await ctx.owner.post(path, { confirmSlug: "alpha" });
    expect(refused.status).toBe(409);
    expect(JSON.stringify(await refused.json())).toContain("different site key");
    expect(site.files("data").get("cms.db")).toBe("content-v1");
  }, 60_000);

  test("a damaged archive is refused and the site is left exactly as it was", async () => {
    const ctx = await system();
    const site = await siteWithContent(ctx);
    const backup = await backUp(ctx, site.instanceId);
    const archive = `${backup.id}.tar.gz`;
    site.files("backups").set(archive, `${site.files("backups").get(archive)} tampered`);
    site.files("data").set("cms.db", "content-v2");

    const { operationId } = (await (await ctx.owner.post(`/api/v1/backups/${backup.id}/restore`, { confirmSlug: "alpha" })).json()) as { operationId: string };
    expect(await settle(ctx.owner, operationId)).toMatchObject({ status: "failed", errorCode: "BACKUP_CORRUPT" });
    expect(site.files("data").get("cms.db")).toBe("content-v2");
    // Not "failed": nothing was replaced, and the site is serving.
    expect((await project(ctx.owner, site.projectId)).instance?.status).toBe("awaiting_setup");
    expect(ctx.docker.containers.get(`instatickit-${site.instanceId}-app`)?.running).toBe(true);
  }, 60_000);

  test("a stopped site can't be backed up; the backup is marked failed and the site is untouched", async () => {
    const ctx = await system();
    const site = await siteWithContent(ctx);
    const stop = (await (await ctx.owner.post(`/api/v1/instances/${site.instanceId}/stop`)).json()) as { operationId: string };
    expect((await settle(ctx.owner, stop.operationId)).status).toBe("succeeded");

    const created = (await (await ctx.owner.post(`/api/v1/instances/${site.instanceId}/backups`)).json()) as CreateBackupResponse;
    expect(await settle(ctx.owner, created.operationId)).toMatchObject({ status: "failed", errorCode: "BACKUP_SITE_STOPPED" });
    const [failed] = await listBackups(ctx, site.instanceId);
    expect(failed).toMatchObject({ status: "failed", restorable: false });
    expect(failed!.errorMessage).toContain("Start it");
    expect((await project(ctx.owner, site.projectId)).instance?.status).toBe("stopped");
  }, 60_000);

  test("a stopped site can still be restored; the safety backup is skipped, and the site runs again", async () => {
    const ctx = await system();
    const site = await siteWithContent(ctx);
    const backup = await backUp(ctx, site.instanceId);
    const stop = (await (await ctx.owner.post(`/api/v1/instances/${site.instanceId}/stop`)).json()) as { operationId: string };
    await settle(ctx.owner, stop.operationId);
    site.files("data").set("cms.db", "broken");

    const { operationId } = (await (await ctx.owner.post(`/api/v1/backups/${backup.id}/restore`, { confirmSlug: "alpha" })).json()) as { operationId: string };
    expect((await settle(ctx.owner, operationId)).status).toBe("succeeded");
    expect(site.files("data").get("cms.db")).toBe("content-v1");
    expect(ctx.docker.containers.get(`instatickit-${site.instanceId}-app`)?.running).toBe(true);
    expect((await listBackups(ctx, site.instanceId)).find((item) => item.trigger === "pre_restore")?.status).toBe("failed");
  }, 60_000);

  test("a backup can be deleted, and disappears from the list", async () => {
    const ctx = await system();
    const site = await siteWithContent(ctx);
    const backup = await backUp(ctx, site.instanceId);
    const { operationId } = (await (await ctx.owner.post(`/api/v1/backups/${backup.id}/delete`)).json()) as { operationId: string };
    expect((await settle(ctx.owner, operationId)).status).toBe("succeeded");
    expect(await listBackups(ctx, site.instanceId)).toHaveLength(0);
    expect(site.files("backups").size).toBe(0);
    expect((await ctx.owner.post(`/api/v1/backups/${backup.id}/restore`, { confirmSlug: "alpha" })).status).toBe(404);
  }, 60_000);

  test("developers can take backups; restoring and deleting them is for admins", async () => {
    const ctx = await system();
    const site = await siteWithContent(ctx);
    const backup = await backUp(ctx, site.instanceId);
    const me = (await (await ctx.owner.get("/api/v1/me")).json()) as MeResponse;
    const { user, password } = await seedMember(me.workspace.id, "developer", "dev@example.com");
    const developer = ctx.client();
    await developer.post("/api/v1/auth/login", { email: user.email, password });

    expect((await developer.get(`/api/v1/instances/${site.instanceId}/backups`)).status).toBe(200);
    const created = await developer.post(`/api/v1/instances/${site.instanceId}/backups`);
    expect(created.status).toBe(202);
    await settle(ctx.owner, ((await created.json()) as CreateBackupResponse).operationId);
    expect((await developer.post(`/api/v1/backups/${backup.id}/restore`, { confirmSlug: "alpha" })).status).toBe(403);
    expect((await developer.post(`/api/v1/backups/${backup.id}/delete`)).status).toBe(403);
  }, 60_000);

  test("backups stay hidden from other workspaces", async () => {
    const ctx = await system();
    const site = await siteWithContent(ctx);
    const backup = await backUp(ctx, site.instanceId);
    const other = await seedWorkspace("other-studio");
    const { user, password } = await seedMember(other.id, "owner", "outsider@example.com");
    const outsider = ctx.client();
    await outsider.post("/api/v1/auth/login", { email: user.email, password });
    expect((await outsider.get(`/api/v1/instances/${site.instanceId}/backups`)).status).toBe(404);
    expect((await outsider.post(`/api/v1/instances/${site.instanceId}/backups`)).status).toBe(404);
    expect((await outsider.post(`/api/v1/backups/${backup.id}/restore`, { confirmSlug: "alpha" })).status).toBe(404);
    expect((await outsider.post(`/api/v1/backups/${backup.id}/delete`)).status).toBe(404);
  }, 60_000);

  test("deleting the site with its data also deletes its backups", async () => {
    const ctx = await system({ agent: { allowDataDeletion: true } });
    const site = await siteWithContent(ctx);
    await backUp(ctx, site.instanceId);
    const { operationIds } = (await (await ctx.owner.post(`/api/v1/projects/${site.projectId}/delete`, { destroyData: true, confirmSlug: "alpha" })).json()) as {
      operationIds: string[];
    };
    expect((await settle(ctx.owner, operationIds[0]!)).status).toBe("succeeded");
    expect(ctx.docker.volumes.has(`instatickit-${site.instanceId}-backups`)).toBe(false);
    const rows = await db.select().from(backups).where(eq(backups.instanceId, site.instanceId));
    expect(rows.every((row) => row.status === "deleted")).toBe(true);
    expect(await db.select().from(instanceSecrets).where(eq(instanceSecrets.instanceId, site.instanceId))).toHaveLength(0);
  }, 60_000);
});
