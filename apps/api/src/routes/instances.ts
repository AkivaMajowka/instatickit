import { activityEvents, backups, domains, instanceSecrets, instances, operations, projects, providerConnections, workspaces } from "@instatickit/db";
import { checkInstance } from "@instatickit/drift";
import { ProviderError, RailwayClient, RenderClient } from "@instatickit/providers";
import { InstaticProfileError, normalizeInstaticVersion } from "@instatickit/instatic";
import { enqueueOperation } from "@instatickit/operations";
import { encryptionContext } from "@instatickit/security";
import {
  AppError,
  addDomainRequestSchema,
  can,
  deployInstanceRequestSchema,
  restoreBackupRequestSchema,
  restoreSnapshotRequestSchema,
  RAILWAY_BACKUP_SCHEDULES,
  railwayBackupRequestSchema,
  railwayBackupScheduleRequestSchema,
  restoreRailwayBackupRequestSchema,
  setPrimaryAddressRequestSchema,
  type AcceptedOperationResponse,
  type AddDomainResponse,
  type BackupDto,
  type CreateBackupResponse,
  type DomainDto,
  type DomainsResponse,
  type InstanceDto,
  type InstanceLogsResponse,
  type InstanceStatus,
  type ListResponse,
  type Permission,
  type ProviderSnapshotsResponse,
  type RailwayBackupsResponse,
  RAILWAY_POSTGRES_BACKUPS_MESSAGE,
} from "@instatickit/shared";
import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { assertAllowed, parseBody } from "../http";
import type { AppEnv, RouteDeps } from "../types";

const uuid = z.uuid();

/**
 * Lifecycle actions on one instance. Each one queues an operation and returns
 * 202; the worker and the host's agent do the work. Only one operation may be
 * in flight per instance.
 */
/** A and AAAA addresses, for showing users what their DNS should point at. Empty if unresolvable. */
export type LookupAddresses = (hostname: string) => Promise<string[]>;

export const lookupWithDns: LookupAddresses = async (hostname) => {
  const { Resolver } = await import("node:dns/promises");
  const resolver = new Resolver({ timeout: 3_000, tries: 1 });
  const [v4, v6] = await Promise.all([resolver.resolve4(hostname).catch(() => []), resolver.resolve6(hostname).catch(() => [])]);
  return [...v4, ...v6];
};

const MAX_DOMAINS_PER_SITE = 10;
/** Render's address for a root domain whose DNS host has no ALIAS/ANAME (render.com/docs/configure-other-dns). */
const RENDER_APEX_ADDRESS = "216.24.57.1";

/** Docker's lifecycle operations are `instance.*`; other providers' are `<provider>.*`. */
function operationFor(instance: { providerId: string }, action: "redeploy" | "restart" | "stop") {
  return instance.providerId === "docker" ? `instance.${action}` : `${instance.providerId}.${action}`;
}

export function instanceRoutes({ db, secretBox, addresses, railwayFetch, renderFetch, lookupAddresses = lookupWithDns }: RouteDeps) {
  const routes = new Hono<AppEnv>();

  async function loadInstance(c: Context<AppEnv>, permission: Permission = "projects:deploy", instanceId = c.req.param("instanceId")) {
    const { role, workspace } = c.get("auth");
    assertAllowed(can(role, permission));
    const id = uuid.safeParse(instanceId);
    const notFound = new AppError("NOT_FOUND", 404, "Site not found.");
    if (!id.success) throw notFound;
    const [instance] = await db
      .select()
      .from(instances)
      .where(and(eq(instances.id, id.data), eq(instances.workspaceId, workspace.id), ne(instances.desiredState, "deleted")));
    if (!instance) throw notFound;
    return instance;
  }

  async function assertIdle(instance: typeof instances.$inferSelect) {
    const [busy] = await db
      .select({ id: operations.id })
      .from(operations)
      .where(and(eq(operations.instanceId, instance.id), inArray(operations.status, ["queued", "running"])))
      .limit(1);
    if (busy) throw new AppError("CONFLICT", 409, "Another operation on this site is still in progress.");
  }

  async function queue(
    c: Context<AppEnv>,
    instance: typeof instances.$inferSelect,
    operationType: string,
    options: { input?: Record<string, unknown>; status?: InstanceStatus } = {},
  ) {
    await assertIdle(instance);
    const operationId = await enqueue(c, instance, operationType, options);
    const body: AcceptedOperationResponse = { operationId };
    return c.json(body, 202);
  }

  /** Queues an operation on an instance already checked to be idle. */
  async function enqueue(
    c: Context<AppEnv>,
    instance: typeof instances.$inferSelect,
    operationType: string,
    options: { input?: Record<string, unknown>; status?: InstanceStatus } = {},
  ) {
    const { workspace, user } = c.get("auth");
    if (options.status) await db.update(instances).set({ status: options.status }).where(eq(instances.id, instance.id));
    const { operation } = await enqueueOperation(db, {
      workspaceId: workspace.id,
      operationType,
      providerId: instance.providerId,
      projectId: instance.projectId,
      instanceId: instance.id,
      hostId: instance.hostId,
      requestedBy: user.id,
      idempotencyKey: c.req.header("idempotency-key") ?? `${operationType}:${instance.id}:${randomUUID()}`,
      input: options.input ?? {},
    });
    return operation.id;
  }

  /** Spec §9 `POST /instances/:id/deploy`: update to a pinned Instatic version, keeping data and key. */
  routes.post("/instances/:instanceId/deploy", async (c) => {
    const instance = await loadInstance(c);
    const input = await parseBody(c, deployInstanceRequestSchema);
    let version: string;
    try {
      version = normalizeInstaticVersion(input.instaticVersion);
    } catch (error) {
      if (!(error instanceof InstaticProfileError)) throw error;
      throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", { instaticVersion: error.message });
    }
    return queue(c, instance, operationFor(instance, "redeploy"), { input: { version, previousStatus: instance.status }, status: "updating" });
  });

  routes.post("/instances/:instanceId/restart", async (c) => {
    const instance = await loadInstance(c);
    return queue(c, instance, operationFor(instance, "restart"));
  });

  routes.post("/instances/:instanceId/stop", async (c) => {
    const instance = await loadInstance(c);
    return queue(c, instance, operationFor(instance, "stop"));
  });

  /** The owner confirms they finished Instatic's setup. On Docker the gate comes down; Railway has none. */
  routes.post("/instances/:instanceId/setup-complete", async (c) => {
    const instance = await loadInstance(c);
    if (instance.setupState !== "gated") throw new AppError("CONFLICT", 409, "This site's setup was already confirmed.");
    return queue(c, instance, instance.providerId === "docker" ? "instance.release_gate" : `${instance.providerId}.confirm_setup`);
  });

  /** Checks the site's real resources now, for changes made outside InstaticKit. Never changes them. */
  routes.post("/instances/:instanceId/check", async (c) => {
    const instance = await loadInstance(c);
    const observation = await checkInstance({ db, secretBox, railwayFetch, renderFetch }, instance);
    return c.json({ state: observation.state, detail: observation.detail, problems: observation.problems, observedAt: new Date().toISOString() } satisfies InstanceDto["drift"]);
  });

  async function renderClient(instance: typeof instances.$inferSelect) {
    const [connection] = await db.select().from(providerConnections).where(eq(providerConnections.id, instance.providerConnectionId!));
    if (!connection || connection.status !== "valid") throw new AppError("CONFLICT", 409, "Render rejected this account's API key. Replace it in Hosting.");
    const client = new RenderClient(
      secretBox.open({ value: connection.encryptedCredentials, keyVersion: connection.credentialKeyVersion }, encryptionContext.providerCredentials(connection.id)),
      { fetch: renderFetch },
    );
    return { connection, client };
  }

  async function renderLogs(instance: typeof instances.$inferSelect): Promise<InstanceLogsResponse> {
    const ref = instance.providerResourceRef as { serviceId?: string };
    if (!ref.serviceId) return { lines: [] };
    const { connection, client } = await renderClient(instance);
    try {
      const lines = await client.logs(connection.providerAccountRef!, ref.serviceId, 200);
      return { lines: lines.map((line) => ({ at: line.timestamp, message: line.message, severity: null })) };
    } catch (error) {
      if (error instanceof ProviderError) throw new AppError("PROVIDER_UNAVAILABLE", 502, `Couldn't read logs from Render: ${error.message}`);
      throw error;
    }
  }

  /** Recent logs from the provider, where it offers them. */
  routes.get("/instances/:instanceId/logs", async (c) => {
    const instance = await loadInstance(c, "projects:read");
    if (instance.providerId === "render" && instance.providerConnectionId) return c.json(await renderLogs(instance));
    if (instance.providerId !== "railway" || !instance.providerConnectionId) {
      throw new AppError("CAPABILITY_NOT_SUPPORTED", 409, "Logs from this site's host aren't available in InstaticKit yet.");
    }
    const ref = railwayRef(instance);
    if (!ref.serviceId) return c.json({ lines: [] } satisfies InstanceLogsResponse);
    const { client } = await railwayClient(instance);
    const lines = await fromRailway("read logs", async () => {
      const latest = await client.latestDeployment(ref.projectId!, ref.environmentId!, ref.serviceId!);
      return latest ? client.deploymentLogs(latest.id, 200) : [];
    });
    return c.json({ lines: lines.map((line) => ({ at: line.timestamp, message: line.message, severity: line.severity })) } satisfies InstanceLogsResponse);
  });

  type RailwayRef = { projectId?: string; environmentId?: string; serviceId?: string };
  const railwayRef = (instance: typeof instances.$inferSelect) => (instance.providerResourceRef ?? {}) as RailwayRef;

  async function railwayClient(instance: typeof instances.$inferSelect) {
    const [connection] = instance.providerConnectionId ? await db.select().from(providerConnections).where(eq(providerConnections.id, instance.providerConnectionId)) : [];
    if (!connection || connection.status !== "valid") throw new AppError("CONFLICT", 409, "Railway rejected this account's token. Replace it in Hosting.");
    const client = new RailwayClient(
      secretBox.open({ value: connection.encryptedCredentials, keyVersion: connection.credentialKeyVersion }, encryptionContext.providerCredentials(connection.id)),
      { fetch: railwayFetch },
    );
    const details = connection.detailsJson as { plan?: string; limits?: { maxBackups?: number; customDomains?: number } };
    return { connection, client, plan: details.plan ?? null, limits: details.limits ?? null };
  }

  /** Runs a Railway call for a request, reporting Railway's failures as a 502 the user can read. */
  async function fromRailway<T>(what: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof ProviderError) throw new AppError("PROVIDER_UNAVAILABLE", 502, `Couldn't ${what} on Railway: ${error.message}`);
      throw error;
    }
  }

  // ---- Railway volume backups (feasibility doc §28) ----

  async function railwayVolume(c: Context<AppEnv>, permission: Permission) {
    const instance = await loadInstance(c, permission);
    if (instance.providerId !== "railway") throw new AppError("CAPABILITY_NOT_SUPPORTED", 409, "Railway backups are for Railway sites.");
    const ref = railwayRef(instance);
    const railway = await railwayClient(instance);
    const noBackups = instance.databaseType === "postgres"
      ? RAILWAY_POSTGRES_BACKUPS_MESSAGE
      : railway.limits && (railway.limits.maxBackups ?? 0) <= 0
        ? `The Railway plan${railway.plan ? ` (${railway.plan})` : ""} doesn't include volume backups; Railway offers them only on Pro. Upgrade the Railway workspace to Pro, then choose Check on the account in Hosting.`
        : null;
    const volume = ref.projectId && ref.serviceId ? await fromRailway("find the site's volume", () => railway.client.volumeInstance(ref.projectId!, ref.serviceId!)) : null;
    return { instance, ...railway, volume, noBackups };
  }

  routes.get("/instances/:instanceId/railway-backups", async (c) => {
    const { client, limits, volume, noBackups } = await railwayVolume(c, "projects:read");
    const empty = { schedules: [], items: [], limit: limits?.maxBackups ?? 0 };
    if (noBackups) return c.json({ available: false, reason: noBackups, ...empty } satisfies RailwayBackupsResponse);
    if (!volume) return c.json({ available: false, reason: "Railway has no volume mounted on this site's service.", ...empty } satisfies RailwayBackupsResponse);
    const [items, schedules] = await fromRailway("read backups", () => Promise.all([client.listBackups(volume.volumeInstanceId), client.backupSchedules(volume.volumeInstanceId)]));
    return c.json({ available: true, reason: null, limit: limits?.maxBackups ?? 0, schedules, items } satisfies RailwayBackupsResponse);
  });

  routes.post("/instances/:instanceId/railway-backups", async (c) => {
    const { instance, noBackups, volume } = await railwayVolume(c, "projects:deploy");
    const input = await parseBody(c, railwayBackupRequestSchema);
    if (noBackups) throw new AppError("CAPABILITY_NOT_SUPPORTED", 409, noBackups);
    if (!volume) throw new AppError("CONFLICT", 409, "Railway has no volume mounted on this site's service.");
    await assertIdle(instance);
    const operationId = await enqueue(c, instance, "railway.backup", { input: input.name ? { name: input.name } : {} });
    await audit(c, instance, "backup.requested", `backed up ${instance.hostname} on Railway`, {});
    return c.json({ operationId } satisfies AcceptedOperationResponse, 202);
  });

  routes.post("/instances/:instanceId/railway-backups/schedules", async (c) => {
    const { instance, client, noBackups, volume } = await railwayVolume(c, "projects:deploy");
    const { schedules } = await parseBody(c, railwayBackupScheduleRequestSchema);
    if (noBackups) throw new AppError("CAPABILITY_NOT_SUPPORTED", 409, noBackups);
    if (!volume) throw new AppError("CONFLICT", 409, "Railway has no volume mounted on this site's service.");
    const kinds = RAILWAY_BACKUP_SCHEDULES.filter((kind) => schedules.includes(kind));
    await fromRailway("change backup schedules", () => client.setBackupSchedules(volume.volumeInstanceId, kinds));
    await audit(c, instance, "backup.schedule_changed", `set Railway backups of ${instance.hostname} to ${kinds.length ? kinds.join(", ").toLowerCase() : "manual only"}`, { schedules: kinds });
    return c.json({ schedules: kinds });
  });

  routes.post("/instances/:instanceId/railway-backups/restore", async (c) => {
    const { instance, client, noBackups, volume } = await railwayVolume(c, "projects:delete");
    const input = await parseBody(c, restoreRailwayBackupRequestSchema);
    const [project] = await db.select({ slug: projects.slug }).from(projects).where(eq(projects.id, instance.projectId));
    if (input.confirmSlug !== project?.slug) {
      throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", {
        confirmSlug: `Type ${project?.slug ?? "the project's slug"} to confirm replacing the live site's data`,
      });
    }
    if (noBackups) throw new AppError("CAPABILITY_NOT_SUPPORTED", 409, noBackups);
    if (!volume) throw new AppError("CONFLICT", 409, "Railway has no volume mounted on this site's service.");
    const backup = (await fromRailway("read backups", () => client.listBackups(volume.volumeInstanceId))).find((item) => item.id === input.backupId);
    if (!backup) throw new AppError("CONFLICT", 409, "Railway no longer has that backup.");
    await assertIdle(instance);
    const operationId = await enqueue(c, instance, "railway.restore_backup", { input: { backupId: backup.id, previousStatus: instance.status }, status: "restoring" });
    await audit(c, instance, "backup.restore_requested", `restored ${instance.hostname} from Railway's backup of ${backup.createdAt}`, { backupId: backup.id });
    return c.json({ operationId } satisfies AcceptedOperationResponse, 202);
  });

  routes.post("/instances/:instanceId/railway-backups/:backupId/delete", async (c) => {
    const { instance, client, volume } = await railwayVolume(c, "projects:deploy");
    if (!volume) throw new AppError("CONFLICT", 409, "Railway has no volume mounted on this site's service.");
    const backupId = c.req.param("backupId");
    const backup = (await fromRailway("read backups", () => client.listBackups(volume.volumeInstanceId))).find((item) => item.id === backupId);
    if (!backup) throw new AppError("NOT_FOUND", 404, "Railway no longer has that backup.");
    await fromRailway("delete the backup", () => client.deleteBackup(volume.volumeInstanceId, backup.id));
    await audit(c, instance, "backup.delete_requested", `deleted Railway's backup of ${instance.hostname} from ${backup.createdAt}`, { backupId: backup.id });
    return c.json({ ok: true });
  });

  /**
   * The one-time link that sets the claim cookie, so the owner (and only the
   * owner) can reach a gated site to complete Instatic's first-run setup.
   */
  routes.get("/instances/:instanceId/claim-link", async (c) => {
    const instance = await loadInstance(c);
    if (instance.providerId !== "docker") throw new AppError("CAPABILITY_NOT_SUPPORTED", 409, "This site has no setup gate; open it directly.");
    if (instance.setupState !== "gated" || !instance.hostname) {
      throw new AppError("CONFLICT", 409, "This site is not waiting for setup.");
    }
    const [secret] = await db
      .select()
      .from(instanceSecrets)
      .where(and(eq(instanceSecrets.instanceId, instance.id), eq(instanceSecrets.secretName, "CLAIM_TOKEN")));
    if (!secret) throw new AppError("NOT_FOUND", 404, "This site has no claim link.");
    const token = secretBox.open(
      { value: secret.encryptedValue, keyVersion: secret.keyVersion },
      encryptionContext.instanceSecret(instance.id, "CLAIM_TOKEN"),
    );

    const { user, workspace } = c.get("auth");
    await db.insert(activityEvents).values({
      workspaceId: workspace.id,
      projectId: instance.projectId,
      actorUserId: user.id,
      eventType: "instance.claim_link_opened",
      summary: `${user.name} opened the setup link for ${instance.hostname}`,
      metadataJson: { instanceId: instance.id },
    });
    c.header("Cache-Control", "no-store");
    return c.json({ url: `https://${instance.hostname}/__instatickit/claim?token=${token}` });
  });

  // ---- Backups (Docker sites, SQLite or Postgres; design in the feasibility doc §18) ----

  async function keyFingerprint(instanceId: string): Promise<string> {
    const [secret] = await db
      .select({ fingerprint: instanceSecrets.fingerprint })
      .from(instanceSecrets)
      .where(and(eq(instanceSecrets.instanceId, instanceId), eq(instanceSecrets.secretName, "INSTATIC_SECRET_KEY")));
    if (!secret) throw new AppError("CONFLICT", 409, "This site has no encryption key, so it cannot be backed up or restored.");
    return secret.fingerprint;
  }

  function assertBackupsSupported(instance: typeof instances.$inferSelect) {
    if (instance.providerId !== "docker") {
      throw new AppError("CONFLICT", 409, "Backups here are for sites on your own servers.");
    }
  }

  function toBackupDto(row: typeof backups.$inferSelect, currentFingerprint: string | null): BackupDto {
    return {
      id: row.id,
      instanceId: row.instanceId,
      trigger: row.trigger,
      status: row.status,
      storage: row.storage,
      sizeBytes: row.sizeBytes,
      instaticVersion: row.instaticVersion,
      errorMessage: row.errorMessage,
      createdAt: row.createdAt.toISOString(),
      completedAt: row.completedAt?.toISOString() ?? null,
      restorable: row.status === "available" && row.sha256 !== null && row.keyFingerprint === currentFingerprint,
    };
  }

  async function newBackupRow(c: Context<AppEnv>, instance: typeof instances.$inferSelect, trigger: "manual" | "pre_restore", fingerprint: string) {
    const { workspace, user } = c.get("auth");
    const [row] = await db
      .insert(backups)
      .values({
        workspaceId: workspace.id,
        instanceId: instance.id,
        hostId: instance.hostId,
        trigger,
        instaticVersion: instance.instaticVersion,
        imageDigest: instance.imageDigest,
        keyFingerprint: fingerprint,
        requestedBy: user.id,
      })
      .returning();
    return row!;
  }

  async function audit(c: Context<AppEnv>, instance: typeof instances.$inferSelect, eventType: string, summary: string, metadata: Record<string, unknown>) {
    const { user, workspace } = c.get("auth");
    await db.insert(activityEvents).values({
      workspaceId: workspace.id,
      projectId: instance.projectId,
      actorUserId: user.id,
      eventType,
      summary: `${user.name} ${summary}`,
      metadataJson: { instanceId: instance.id, ...metadata },
    });
  }

  routes.get("/instances/:instanceId/backups", async (c) => {
    const instance = await loadInstance(c, "projects:read");
    const [rows, fingerprint] = await Promise.all([
      db
        .select()
        .from(backups)
        .where(and(eq(backups.instanceId, instance.id), ne(backups.status, "deleted")))
        .orderBy(desc(backups.createdAt))
        .limit(100),
      keyFingerprint(instance.id).catch(() => null),
    ]);
    const body: ListResponse<BackupDto> = { items: rows.map((row) => toBackupDto(row, fingerprint)) };
    return c.json(body);
  });

  routes.post("/instances/:instanceId/backups", async (c) => {
    const instance = await loadInstance(c);
    assertBackupsSupported(instance);
    if (!instance.imageDigest) throw new AppError("CONFLICT", 409, "This site has not been deployed yet, so there is nothing to back up.");
    const fingerprint = await keyFingerprint(instance.id);
    await assertIdle(instance);
    const backup = await newBackupRow(c, instance, "manual", fingerprint);
    const operationId = await enqueue(c, instance, "instance.backup", { input: { backupId: backup.id } });
    await db.update(backups).set({ operationId }).where(eq(backups.id, backup.id));
    await audit(c, instance, "backup.requested", `backed up ${instance.hostname}`, { backupId: backup.id });
    const body: CreateBackupResponse = { operationId, backup: toBackupDto(backup, fingerprint) };
    return c.json(body, 202);
  });

  async function loadBackup(c: Context<AppEnv>, permission: Permission) {
    const { workspace } = c.get("auth");
    const id = uuid.safeParse(c.req.param("backupId"));
    const notFound = new AppError("NOT_FOUND", 404, "Backup not found.");
    if (!id.success) throw notFound;
    const [backup] = await db
      .select()
      .from(backups)
      .where(and(eq(backups.id, id.data), eq(backups.workspaceId, workspace.id), ne(backups.status, "deleted")));
    if (!backup) throw notFound;
    const instance = await loadInstance(c, permission, backup.instanceId);
    return { backup, instance };
  }

  /** Replaces the live site's database and uploads with a backup, after backing up the current state. */
  routes.post("/backups/:backupId/restore", async (c) => {
    const { backup, instance } = await loadBackup(c, "projects:delete");
    const input = await parseBody(c, restoreBackupRequestSchema);
    const [project] = await db.select({ slug: projects.slug }).from(projects).where(eq(projects.id, instance.projectId));
    if (input.confirmSlug !== project?.slug) {
      throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", {
        confirmSlug: `Type ${project?.slug ?? "the project's slug"} to confirm replacing the live site`,
      });
    }
    if (backup.status !== "available" || !backup.sha256) throw new AppError("CONFLICT", 409, "That backup is not available to restore.");
    const fingerprint = await keyFingerprint(instance.id);
    if (backup.keyFingerprint !== fingerprint) {
      throw new AppError("CONFLICT", 409, "That backup was taken with a different site key, so its encrypted settings could not be read.");
    }
    await assertIdle(instance);
    const safety = await newBackupRow(c, instance, "pre_restore", fingerprint);
    const operationId = await enqueue(c, instance, "instance.restore", {
      input: { backupId: backup.id, safetyBackupId: safety.id, previousStatus: instance.status },
      status: "restoring",
    });
    await db.update(backups).set({ operationId }).where(eq(backups.id, safety.id));
    await audit(c, instance, "backup.restore_requested", `restored ${instance.hostname} from the backup of ${backup.createdAt.toISOString()}`, {
      backupId: backup.id,
      safetyBackupId: safety.id,
    });
    const body: AcceptedOperationResponse = { operationId };
    return c.json(body, 202);
  });

  routes.post("/backups/:backupId/delete", async (c) => {
    const { backup, instance } = await loadBackup(c, "projects:delete");
    if (backup.status === "creating") throw new AppError("CONFLICT", 409, "That backup is still being taken.");
    await assertIdle(instance);
    const operationId = await enqueue(c, instance, "instance.delete_backup", { input: { backupId: backup.id } });
    await audit(c, instance, "backup.delete_requested", `deleted a backup of ${instance.hostname}`, { backupId: backup.id });
    const body: AcceptedOperationResponse = { operationId };
    return c.json(body, 202);
  });

  // ---- Render disk snapshots (feasibility doc §25) ----

  function renderDisk(instance: typeof instances.$inferSelect) {
    if (instance.providerId !== "render" || !instance.providerConnectionId) {
      throw new AppError("CAPABILITY_NOT_SUPPORTED", 409, "Disk snapshots are available for Render sites.");
    }
    return (instance.providerResourceRef as { diskId?: string } | null)?.diskId ?? null;
  }

  /** Render's own daily snapshots of the site's disk, newest first. InstaticKit can't take one on demand. */
  routes.get("/instances/:instanceId/snapshots", async (c) => {
    const instance = await loadInstance(c, "projects:read");
    const diskId = renderDisk(instance);
    if (!diskId) return c.json({ items: [], reason: "This site has no Render disk yet." } satisfies ProviderSnapshotsResponse);
    const { client } = await renderClient(instance);
    try {
      const items = await client.listSnapshots(diskId);
      return c.json({ items, reason: items.length ? null : "Render takes the first snapshot within a day of the disk being created." } satisfies ProviderSnapshotsResponse);
    } catch (error) {
      if (error instanceof ProviderError) throw new AppError("PROVIDER_UNAVAILABLE", 502, `Couldn't read snapshots from Render: ${error.message}`);
      throw error;
    }
  });

  /** Puts the site's disk back to one of Render's snapshots. No safety copy is possible: Render can't snapshot on demand. */
  routes.post("/instances/:instanceId/snapshots/restore", async (c) => {
    const instance = await loadInstance(c, "projects:delete");
    const diskId = renderDisk(instance);
    const input = await parseBody(c, restoreSnapshotRequestSchema);
    const [project] = await db.select({ slug: projects.slug }).from(projects).where(eq(projects.id, instance.projectId));
    if (input.confirmSlug !== project?.slug) {
      throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", {
        confirmSlug: `Type ${project?.slug ?? "the project's slug"} to confirm replacing the live site`,
      });
    }
    if (!diskId) throw new AppError("CONFLICT", 409, "This site has no Render disk to restore.");
    const { client } = await renderClient(instance);
    let snapshot: { key: string; createdAt: string } | undefined;
    try {
      const wanted = Date.parse(input.snapshotCreatedAt);
      snapshot = (await client.listSnapshots(diskId)).find((item) => Date.parse(item.createdAt) === wanted);
    } catch (error) {
      if (error instanceof ProviderError) throw new AppError("PROVIDER_UNAVAILABLE", 502, `Couldn't read snapshots from Render: ${error.message}`);
      throw error;
    }
    if (!snapshot) throw new AppError("CONFLICT", 409, "Render no longer has that snapshot. Snapshots are kept for 7 days.");
    await assertIdle(instance);
    const operationId = await enqueue(c, instance, "render.restore_snapshot", {
      input: { snapshotCreatedAt: snapshot.createdAt, previousStatus: instance.status },
      status: "restoring",
    });
    await audit(c, instance, "snapshot.restore_requested", `restored ${instance.hostname} from Render's snapshot of ${snapshot.createdAt}`, { snapshotCreatedAt: snapshot.createdAt });
    return c.json({ operationId } satisfies AcceptedOperationResponse, 202);
  });

  // ---- Custom domains (design in the feasibility doc §19, §25, §28) ----

  function toDomainDto(row: typeof domains.$inferSelect): DomainDto {
    return {
      id: row.id,
      hostname: row.hostname,
      status: row.status,
      isPrimary: row.isPrimary,
      certificateState: row.certificateState,
      certificateIssuer: row.certificateIssuer,
      certificateNotAfter: row.certificateNotAfter?.toISOString() ?? null,
      errorMessage: row.errorMessage,
      lastCheckedAt: row.lastCheckedAt?.toISOString() ?? null,
      activatedAt: row.activatedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      dnsRecords: row.dnsRecordsJson,
    };
  }

  function assertDomainsSupported(instance: typeof instances.$inferSelect) {
    if (instance.providerId !== "docker" && instance.providerId !== "render" && instance.providerId !== "railway") {
      throw new AppError("CONFLICT", 409, "Custom domains aren't available for this site's host.");
    }
    const created = instance.providerId === "docker" ? instance.imageDigest : (instance.providerResourceRef as { serviceId?: string } | null)?.serviceId;
    if (!created) throw new AppError("CONFLICT", 409, "Create the site before adding domains to it.");
  }

  /** Docker's domain operations are `instance.*`; Render's and Railway's are `<provider>.*`. */
  const domainOperation = (instance: { providerId: string }, action: "add_domain" | "remove_domain" | "apply_primary_domain") =>
    instance.providerId === "docker" ? `instance.${action}` : `${instance.providerId}.${action}`;

  /** Why the site can't take another domain on its Railway plan, from the limits saved at the last account check. */
  async function domainBlock(instance: typeof instances.$inferSelect, used: number): Promise<string | null> {
    if (used >= MAX_DOMAINS_PER_SITE) return `A site can have up to ${MAX_DOMAINS_PER_SITE} domains.`;
    if (instance.providerId !== "railway" || !instance.providerConnectionId) return null;
    const [connection] = await db.select({ details: providerConnections.detailsJson }).from(providerConnections).where(eq(providerConnections.id, instance.providerConnectionId));
    const details = (connection?.details ?? {}) as { plan?: string; limits?: { customDomains?: number } };
    const limit = details.limits?.customDomains;
    if (limit === undefined) return null;
    const plan = details.plan ? ` (${details.plan})` : "";
    if (limit <= 0) return `The Railway plan${plan} doesn't include custom domains. Upgrade the Railway workspace to Hobby or Pro, then choose Check on the account in Hosting.`;
    if (used >= limit) return `The Railway plan${plan} allows ${limit} custom domain${limit === 1 ? "" : "s"} per site. Remove one, or upgrade the Railway workspace.`;
    return null;
  }

  /** What a domain's DNS must point at, in the provider's terms. */
  async function domainTarget(instance: typeof instances.$inferSelect): Promise<DomainsResponse["target"]> {
    const hostname = instance.hostname ?? "";
    if (instance.providerId === "render") {
      return {
        hostname,
        addresses: [],
        kind: "render",
        apexAddress: RENDER_APEX_ADDRESS,
        notes: [
          "Remove any AAAA records for the domain: Render serves IPv4 only.",
          "With Cloudflare, use a CNAME record with the proxy off (DNS only).",
          "Adding a root domain also adds its www address as a redirect, and the other way round.",
        ],
      };
    }
    if (instance.providerId === "railway") {
      return {
        hostname,
        addresses: [],
        kind: "railway",
        apexAddress: null,
        notes: [
          "Railway gives each domain its own CNAME and TXT records; both are needed.",
          "For a root domain, your DNS host needs CNAME flattening or an ALIAS record (Cloudflare has it).",
          "With Cloudflare's proxy on, set SSL/TLS to Full; otherwise use DNS only.",
        ],
      };
    }
    return { hostname, addresses: hostname ? await lookupAddresses(hostname) : [], kind: "edge", apexAddress: null, notes: [] };
  }

  routes.get("/instances/:instanceId/domains", async (c) => {
    const instance = await loadInstance(c, "projects:read");
    const rows = await db
      .select()
      .from(domains)
      .where(and(eq(domains.instanceId, instance.id), ne(domains.status, "removed")))
      .orderBy(domains.createdAt);
    const body: DomainsResponse = { items: rows.map(toDomainDto), target: await domainTarget(instance), blocked: await domainBlock(instance, rows.length) };
    return c.json(body);
  });

  routes.post("/instances/:instanceId/domains", async (c) => {
    const instance = await loadInstance(c);
    assertDomainsSupported(instance);
    const { hostname } = await parseBody(c, addDomainRequestSchema);
    const invalid = (message: string) => new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", { hostname: message });

    const { workspace } = c.get("auth");
    const [settings] = await db.select({ baseDomain: workspaces.baseDomain }).from(workspaces).where(eq(workspaces.id, workspace.id));
    if (await addresses.isInstaticKitHostname(hostname)) throw invalid("That is InstaticKit's own address.");
    if (instance.providerId === "render" && (hostname === "onrender.com" || hostname.endsWith(".onrender.com"))) {
      throw invalid("Addresses under onrender.com are Render's own. Add a domain of your own.");
    }
    if (instance.providerId === "railway" && (hostname === "railway.app" || hostname.endsWith(".railway.app"))) {
      throw invalid("Addresses under railway.app are Railway's own. Add a domain of your own.");
    }
    const base = settings?.baseDomain;
    if (base && (hostname === base || hostname.endsWith(`.${base}`))) {
      throw invalid(`Addresses under ${base} are the sites' default addresses. Add a domain of your own.`);
    }
    const [site] = await db.select({ id: instances.id }).from(instances).where(and(eq(instances.hostname, hostname), ne(instances.desiredState, "deleted")));
    if (site) throw invalid("Another site already uses that address.");
    const existing = await db.select({ id: domains.id, hostname: domains.hostname }).from(domains).where(and(eq(domains.instanceId, instance.id), ne(domains.status, "removed")));
    const blocked = await domainBlock(instance, existing.length);
    if (blocked) throw invalid(blocked);

    await assertIdle(instance);
    let row: typeof domains.$inferSelect;
    try {
      [row] = (await db
        .insert(domains)
        .values({ workspaceId: workspace.id, instanceId: instance.id, hostname, status: "activating", createdBy: c.get("auth").user.id })
        .returning()) as [typeof domains.$inferSelect];
    } catch (error) {
      // domains_hostname_in_use_key: the edge proxy routes by hostname, so it can serve only one site.
      if ((error as { code?: string }).code === "23505" || String((error as { cause?: { code?: string } }).cause?.code) === "23505") {
        throw invalid("That domain is already attached to a site.");
      }
      throw error;
    }
    const operationId = await enqueue(c, instance, domainOperation(instance, "add_domain"), { input: { domainId: row.id } });
    await audit(c, instance, "domain.added", `added ${hostname} to ${instance.hostname}`, { domainId: row.id, hostname });
    const body: AddDomainResponse = { operationId, domain: toDomainDto(row) };
    return c.json(body, 202);
  });

  async function loadDomain(c: Context<AppEnv>) {
    const { workspace } = c.get("auth");
    const id = uuid.safeParse(c.req.param("domainId"));
    const notFound = new AppError("NOT_FOUND", 404, "Domain not found.");
    if (!id.success) throw notFound;
    const [domain] = await db
      .select()
      .from(domains)
      .where(and(eq(domains.id, id.data), eq(domains.workspaceId, workspace.id), ne(domains.status, "removed")));
    if (!domain) throw notFound;
    return { domain, instance: await loadInstance(c, "projects:deploy", domain.instanceId) };
  }

  /** Checks a domain again: retries adding it if that failed, or re-reads its certificate once live. */
  routes.post("/domains/:domainId/check", async (c) => {
    const { domain, instance } = await loadDomain(c);
    await assertIdle(instance);
    if (domain.status === "active" && instance.providerId !== "docker") {
      // Render and Railway issue the certificate themselves: checking again asks them and tries HTTPS, without a redeploy.
      return c.json({ operationId: await enqueue(c, instance, domainOperation(instance, "add_domain"), { input: { domainId: domain.id } }) } satisfies AcceptedOperationResponse, 202);
    }
    if (domain.status === "active") {
      return c.json({ operationId: await enqueue(c, instance, "instance.check_certificate", { input: { domainId: domain.id } }) } satisfies AcceptedOperationResponse, 202);
    }
    if (domain.status !== "failed" && domain.status !== "pending_dns") throw new AppError("CONFLICT", 409, "That domain is being changed.");
    await db.update(domains).set({ status: "activating", errorMessage: null }).where(eq(domains.id, domain.id));
    return c.json({ operationId: await enqueue(c, instance, domainOperation(instance, "add_domain"), { input: { domainId: domain.id } }) } satisfies AcceptedOperationResponse, 202);
  });

  routes.post("/domains/:domainId/remove", async (c) => {
    const { domain, instance } = await loadDomain(c);
    if (domain.status === "removing" || domain.status === "activating") throw new AppError("CONFLICT", 409, "That domain is being changed.");
    await assertIdle(instance);
    await db.update(domains).set({ status: "removing", isPrimary: false }).where(eq(domains.id, domain.id));
    const operationId = await enqueue(c, instance, domainOperation(instance, "remove_domain"), { input: { domainId: domain.id } });
    await audit(c, instance, "domain.removed", `removed ${domain.hostname} from ${instance.hostname}`, { domainId: domain.id, hostname: domain.hostname });
    return c.json({ operationId } satisfies AcceptedOperationResponse, 202);
  });

  /** Which address is the site's primary: a live custom domain, or (null) its default hostname. */
  routes.post("/instances/:instanceId/primary-address", async (c) => {
    const instance = await loadInstance(c);
    assertDomainsSupported(instance);
    const { domainId } = await parseBody(c, setPrimaryAddressRequestSchema);
    if (domainId) {
      const [domain] = await db.select().from(domains).where(and(eq(domains.id, domainId), eq(domains.instanceId, instance.id)));
      if (!domain || domain.status !== "active") throw new AppError("CONFLICT", 409, "Only a live domain can be the primary address.");
    }
    await assertIdle(instance);
    await db.transaction(async (tx) => {
      await tx.update(domains).set({ isPrimary: false }).where(and(eq(domains.instanceId, instance.id), eq(domains.isPrimary, true)));
      if (domainId) await tx.update(domains).set({ isPrimary: true }).where(eq(domains.id, domainId));
    });
    const operationId = await enqueue(c, instance, domainOperation(instance, "apply_primary_domain"));
    return c.json({ operationId } satisfies AcceptedOperationResponse, 202);
  });

  return routes;
}
