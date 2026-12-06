import { activityEvents, environments, hosts, instanceStorage, instances, operations, projects, providerConnections, type Db } from "@instatickit/db";
import { ProviderError, RailwayClient, RenderClient, railwayDeploymentStopped } from "@instatickit/providers";
import { encryptionContext, type Logger, type SecretBox } from "@instatickit/security";
import type { DriftProblem, DriftState, HostInventoryItem } from "@instatickit/shared";
import { and, eq, inArray, ne, notInArray, sql } from "drizzle-orm";

/**
 * Notices a site's resources changed or deleted outside InstaticKit: in Railway's
 * dashboard, or by hand on a Docker host. Docker hosts report their InstaticKit
 * resources with every agent heartbeat; Railway is asked directly. The result
 * is recorded on the site, and the dashboard shows it with what to do next.
 */

export type DriftDeps = {
  db: Db;
  secretBox: SecretBox;
  /** Railway's API; the network by default. */
  railwayFetch?: typeof fetch;
  /** Render's API; the network by default. */
  renderFetch?: typeof fetch;
  /** A host inventory older than this can't be trusted (the agent may be offline). */
  inventoryMaxAgeMs?: number;
  /** Requests to the sites themselves (their name); the network by default. */
  siteFetch?: (url: string) => Promise<Response>;
};

export type Observation = { state: DriftState; detail: string | null; problems: DriftProblem[] };

type InstanceRow = typeof instances.$inferSelect;

const DEFAULT_INVENTORY_MAX_AGE_MS = 3 * 60_000;

const unreachable = (detail: string): Observation => ({ state: "unreachable", detail, problems: [] });

function summarize(problems: DriftProblem[], where: string): Observation {
  if (problems.length === 0) return { state: "in_sync", detail: null, problems };
  const lost = problems.some((problem) => problem.dataLost);
  return {
    state: "drifted",
    detail: lost
      ? `Something was deleted ${where}, outside InstaticKit, and the site's data went with it.`
      : `The site was changed ${where}, outside InstaticKit.`,
    problems,
  };
}

async function observeDocker(deps: DriftDeps, instance: InstanceRow): Promise<Observation | null> {
  const [host] = instance.hostId ? await deps.db.select().from(hosts).where(eq(hosts.id, instance.hostId)) : [];
  if (!host || host.status === "revoked") return unreachable("The site's Docker host was removed from InstaticKit.");
  const maxAge = deps.inventoryMaxAgeMs ?? DEFAULT_INVENTORY_MAX_AGE_MS;
  if (!host.inventoryJson || !host.inventoryAt || Date.now() - host.inventoryAt.getTime() > maxAge) {
    return unreachable(`${host.name}'s agent hasn't reported recently, so the site can't be checked.`);
  }
  // An inventory taken before the site's last operation finished predates what that operation
  // created or changed; it would report a brand-new site as changed. Wait for the next heartbeat.
  const [last] = await deps.db
    .select({ finishedAt: sql<Date | null>`max(${operations.finishedAt})` })
    .from(operations)
    .where(eq(operations.instanceId, instance.id));
  const lastFinishedAt = last?.finishedAt ? new Date(last.finishedAt) : null;
  if (lastFinishedAt && host.inventoryAt.getTime() <= lastFinishedAt.getTime()) return null;

  const inventory = host.inventoryJson as HostInventoryItem[];
  const has = (kind: HostInventoryItem["kind"], name: string) => inventory.find((item) => item.kind === kind && item.name === name);
  const problems: DriftProblem[] = [];

  const containerName = `instatickit-${instance.id}-app`;
  const container = has("container", containerName);
  if (!container) {
    problems.push({ resource: containerName, problem: "missing", message: "The site's container was removed from the host." });
  } else if (instance.desiredState === "running" && container.state !== "running") {
    problems.push({ resource: containerName, problem: "stopped", message: `The site's container is ${container.state ?? "not running"}, though it should be running.` });
  }
  if (instance.databaseType === "postgres") {
    const databaseName = `instatickit-${instance.id}-db`;
    const database = has("container", databaseName);
    if (!database) {
      problems.push({ resource: databaseName, problem: "missing", message: "The site's database container was removed from the host. Its data is on its own volume." });
    } else if (instance.desiredState === "running" && database.state !== "running") {
      problems.push({ resource: databaseName, problem: "stopped", message: `The site's database container is ${database.state ?? "not running"}, though it should be running.` });
    }
  }
  const networkName = `instatickit-${instance.id}-net`;
  if (!has("network", networkName)) problems.push({ resource: networkName, problem: "missing", message: "The site's private network was removed from the host." });

  const storage = await deps.db
    .select()
    .from(instanceStorage)
    .where(and(eq(instanceStorage.instanceId, instance.id), eq(instanceStorage.state, "attached")));
  for (const volume of storage) {
    if (!has("volume", volume.providerRef)) {
      problems.push({
        resource: volume.providerRef,
        problem: "missing",
        message: `The site's ${volume.role} volume was deleted from the host, with what it held.`,
        dataLost: true,
      });
    }
  }
  return summarize(problems, `on ${host.name}`);
}

async function observeRailway(deps: DriftDeps, instance: InstanceRow): Promise<Observation> {
  const [connection] = instance.providerConnectionId
    ? await deps.db.select().from(providerConnections).where(eq(providerConnections.id, instance.providerConnectionId))
    : [];
  if (!connection || connection.status === "disconnected") return unreachable("The site's Railway account was disconnected.");
  if (connection.status === "invalid") return unreachable("Railway rejected the account's token, so the site can't be checked. Replace it in Hosting.");
  const ref = instance.providerResourceRef as {
    projectId?: string;
    environmentId?: string;
    serviceId?: string;
    volumeId?: string;
    databaseServiceId?: string;
    databaseVolumeId?: string;
  };
  if (!ref.projectId) return { state: "unchecked", detail: null, problems: [] };

  const client = new RailwayClient(
    deps.secretBox.open({ value: connection.encryptedCredentials, keyVersion: connection.credentialKeyVersion }, encryptionContext.providerCredentials(connection.id)),
    { fetch: deps.railwayFetch },
  );
  try {
    const project = await client.getProject(ref.projectId);
    if (!project) {
      return summarize([{ resource: "Railway project", problem: "missing", message: "The site's Railway project was deleted in Railway, with its volume and data.", dataLost: true }], "in Railway");
    }
    const problems: DriftProblem[] = [];
    if (ref.serviceId && !project.serviceIds.includes(ref.serviceId)) {
      problems.push({ resource: "Railway service", problem: "missing", message: "The site's service was deleted in Railway." });
    }
    const volume = ref.volumeId ? project.volumes.find((candidate) => candidate.id === ref.volumeId) : undefined;
    if (ref.volumeId && !volume) {
      problems.push({ resource: "Railway volume", problem: "missing", message: "The site's volume was deleted in Railway, with the database and uploads.", dataLost: true });
    } else if (volume?.pendingDeletion) {
      const when = volume.deletesAt ? ` on ${new Date(volume.deletesAt).toUTCString().replace(/:\d\d GMT$/, " UTC")}` : "";
      problems.push({
        resource: "Railway volume",
        problem: "missing",
        message: `The site's volume was deleted in Railway and will be gone${when}, with the database and uploads. Until then it may be restorable in Railway.`,
        dataLost: true,
      });
    } else if (volume && ref.serviceId && project.serviceIds.includes(ref.serviceId) && volume.serviceId !== ref.serviceId) {
      problems.push({ resource: "Railway volume", problem: "missing", message: "The site's volume is no longer attached to its service in Railway. The data is still in the volume." });
    }
    // Postgres sites: the database service and its volume hold the site's content.
    if (ref.databaseServiceId && !project.serviceIds.includes(ref.databaseServiceId)) {
      problems.push({ resource: "Railway Postgres service", problem: "missing", message: "The site's Postgres database service was deleted in Railway. Its volume, with the data, may still be in the project." });
    }
    const databaseVolume = ref.databaseVolumeId ? project.volumes.find((candidate) => candidate.id === ref.databaseVolumeId) : undefined;
    if (ref.databaseVolumeId && (!databaseVolume || databaseVolume.pendingDeletion)) {
      problems.push({
        resource: "Railway Postgres volume",
        problem: "missing",
        message: databaseVolume
          ? "The volume of the site's Postgres database was deleted in Railway, with the site's content. Until its deletion date it may be restorable in Railway."
          : "The volume of the site's Postgres database was deleted in Railway, with the site's content.",
        dataLost: true,
      });
    }
    if (ref.databaseServiceId && project.serviceIds.includes(ref.databaseServiceId) && instance.desiredState === "running") {
      const latest = await client.latestDeployment(ref.projectId, ref.environmentId!, ref.databaseServiceId);
      if (latest && (latest.status === "CRASHED" || latest.status === "FAILED")) {
        problems.push({ resource: "Railway Postgres deployment", problem: "failed", message: `Railway reports the site's Postgres database ${latest.status.toLowerCase()}.` });
      } else if (!latest || railwayDeploymentStopped(latest)) {
        problems.push({ resource: "Railway Postgres deployment", problem: "stopped", message: "The site's Postgres database isn't running in Railway, though the site should be." });
      }
    }
    if (ref.serviceId && project.serviceIds.includes(ref.serviceId) && instance.desiredState === "running") {
      const latest = await client.latestDeployment(ref.projectId, ref.environmentId!, ref.serviceId);
      if (latest && (latest.status === "CRASHED" || latest.status === "FAILED")) {
        problems.push({ resource: "Railway deployment", problem: "failed", message: `Railway reports the site's deployment ${latest.status.toLowerCase()}.` });
      } else if (!latest || railwayDeploymentStopped(latest)) {
        problems.push({ resource: "Railway deployment", problem: "stopped", message: "The site isn't deployed in Railway any more, though it should be running." });
      }
    }
    return summarize(problems, "in Railway");
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error;
    if (error.kind === "auth_failed") {
      await deps.db
        .update(providerConnections)
        .set({ status: "invalid", lastError: "Railway rejected the token. It may have been revoked; replace it." })
        .where(eq(providerConnections.id, connection.id));
      return unreachable("Railway rejected the account's token, so the site can't be checked. Replace it in Hosting.");
    }
    return unreachable(`Couldn't reach Railway to check the site: ${error.message}`);
  }
}

async function observeRender(deps: DriftDeps, instance: InstanceRow): Promise<Observation> {
  const [connection] = instance.providerConnectionId
    ? await deps.db.select().from(providerConnections).where(eq(providerConnections.id, instance.providerConnectionId))
    : [];
  if (!connection || connection.status === "disconnected") return unreachable("The site's Render account was disconnected.");
  if (connection.status === "invalid") return unreachable("Render rejected the account's API key, so the site can't be checked. Replace it in Hosting.");
  const ref = instance.providerResourceRef as { serviceId?: string; diskId?: string };
  if (!ref.serviceId) return { state: "unchecked", detail: null, problems: [] };

  const client = new RenderClient(
    deps.secretBox.open({ value: connection.encryptedCredentials, keyVersion: connection.credentialKeyVersion }, encryptionContext.providerCredentials(connection.id)),
    { fetch: deps.renderFetch },
  );
  try {
    const service = await client.getService(ref.serviceId);
    if (!service) {
      return summarize([{ resource: "Render service", problem: "missing", message: "The site's Render service was deleted in Render, with its disk and data.", dataLost: true }], "in Render");
    }
    const problems: DriftProblem[] = [];
    if (ref.diskId && service.diskId !== ref.diskId) {
      problems.push({ resource: "Render disk", problem: "missing", message: "The site's disk was deleted in Render, with the database and uploads.", dataLost: true });
    }
    if (instance.desiredState === "running") {
      if (service.suspended) {
        problems.push({ resource: "Render service", problem: "stopped", message: "The site's service is suspended in Render, though it should be running." });
      } else {
        const latest = await client.latestDeploy(ref.serviceId);
        if (latest && /failed|canceled|deactivated/.test(latest.status)) {
          problems.push({ resource: "Render deploy", problem: "failed", message: `Render reports the site's latest deploy ${latest.status.replace(/_/g, " ")}.` });
        }
      }
    }
    return summarize(problems, "in Render");
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error;
    if (error.kind === "auth_failed") {
      await deps.db
        .update(providerConnections)
        .set({ status: "invalid", lastError: "Render rejected the API key. It may have been revoked; replace it." })
        .where(eq(providerConnections.id, connection.id));
      return unreachable("Render rejected the account's API key, so the site can't be checked. Replace it in Hosting.");
    }
    return unreachable(`Couldn't reach Render to check the site: ${error.message}`);
  }
}

/**
 * Looks at the site's real resources now. Never changes them. Null when it is
 * too early to tell (the host hasn't reported since the site last changed).
 */
export async function observeInstance(deps: DriftDeps, instance: InstanceRow): Promise<Observation | null> {
  if (instance.providerId === "docker") return observeDocker(deps, instance);
  if (instance.providerId === "railway") return observeRailway(deps, instance);
  if (instance.providerId === "render") return observeRender(deps, instance);
  return { state: "unchecked", detail: null, problems: [] };
}

/** Records an observation; the first time a site drifts, it also goes in the activity log. */
export async function recordObservation(db: Db, instance: InstanceRow, observation: Observation): Promise<void> {
  await db
    .update(instances)
    .set({ driftState: observation.state, driftDetail: observation.detail, driftProblems: observation.problems, observedAt: new Date() })
    .where(eq(instances.id, instance.id));
  if (observation.state === "drifted" && instance.driftState !== "drifted") {
    await db.insert(activityEvents).values({
      workspaceId: instance.workspaceId,
      projectId: instance.projectId,
      eventType: "instance.drift_detected",
      summary: `${instance.hostname ?? "A site"}: ${observation.problems.map((problem) => problem.message).join(" ")}`,
      metadataJson: { instanceId: instance.id, problems: observation.problems },
    });
  }
}

/** Checks one site and records what it found; when it is too early to tell, returns what is already known. */
export async function checkInstance(deps: DriftDeps, instance: InstanceRow): Promise<Observation> {
  const observation = await observeInstance(deps, instance);
  if (!observation) return { state: instance.driftState, detail: instance.driftDetail, problems: instance.driftProblems };
  await recordObservation(deps.db, instance, observation);
  return observation;
}

/**
 * Checks every live site that isn't being changed right now (an operation in
 * flight changes resources on purpose). Returns how many were checked.
 */
export async function checkAll(deps: DriftDeps, log?: Logger): Promise<number> {
  const busy = deps.db
    .select({ id: operations.instanceId })
    .from(operations)
    .where(and(inArray(operations.status, ["queued", "running"]), sql`${operations.instanceId} is not null`));
  const rows = await deps.db
    .select()
    .from(instances)
    .where(and(ne(instances.desiredState, "deleted"), notInArray(instances.status, ["provisioning", "deleting", "draft"]), notInArray(instances.id, busy)));
  let checked = 0;
  for (const instance of rows) {
    try {
      await checkInstance(deps, instance);
      checked += 1;
    } catch (error) {
      log?.warn("could not check a site for outside changes", { instanceId: instance.id, error: error instanceof Error ? error.message : String(error) });
    }
    try {
      await syncProjectName(deps, instance);
    } catch (error) {
      log?.warn("could not read a site's name", { instanceId: instance.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return checked;
}

/** Where Instatic tells anyone its site's name: its login screen shows it, so no login is needed. */
export const INSTATIC_PUBLIC_SITE_PATH = "/admin/api/cms/public-site";

/** What Instatic's setup wizard suggests. A site still called that hasn't been named yet. */
const INSTATIC_PLACEHOLDER_NAME = "My Site";

/** The longest project name InstaticKit accepts. */
const MAX_PROJECT_NAME = 120;

/**
 * The site's name as Instatic shows it, or null when there's none to go by:
 * the site is still private (being set up), unreachable, not named yet, or
 * runs an Instatic without this endpoint.
 */
export async function readInstaticName(siteFetch: (url: string) => Promise<Response>, publicUrl: string): Promise<string | null> {
  const response = await siteFetch(new URL(INSTATIC_PUBLIC_SITE_PATH, publicUrl).toString()).catch(() => null);
  if (!response || response.status !== 200) return null;
  const body: unknown = await response.json().catch(() => null);
  const raw = body && typeof body === "object" && "name" in body ? body.name : null;
  if (typeof raw !== "string") return null;
  const name = raw.replace(/\s+/g, " ").trim().slice(0, MAX_PROJECT_NAME).trim();
  if (!name || name === INSTATIC_PLACEHOLDER_NAME) return null;
  return name;
}

const defaultSiteFetch = (url: string) => fetch(url, { signal: AbortSignal.timeout(10_000), redirect: "manual" });

/**
 * Instatic is where a site is named, so a project takes its name from its
 * site: the main environment's, once setup is finished and the site is open.
 * Only the name changes; the slug, and the addresses made from it, stay.
 * Returns the new name, or null when nothing changed.
 */
export async function syncProjectName(deps: DriftDeps, instance: InstanceRow): Promise<string | null> {
  if (!instance.publicUrl || instance.setupState === "gated" || instance.status !== "running") return null;
  const [row] = await deps.db
    .select({ name: projects.name, isDefault: environments.isDefault, deletedAt: projects.deletedAt })
    .from(projects)
    .innerJoin(environments, eq(environments.id, instance.environmentId))
    .where(eq(projects.id, instance.projectId));
  if (!row || !row.isDefault || row.deletedAt) return null;
  const name = await readInstaticName(deps.siteFetch ?? defaultSiteFetch, instance.publicUrl);
  if (!name || name === row.name) return null;
  const [renamed] = await deps.db
    .update(projects)
    .set({ name, updatedAt: new Date() })
    .where(and(eq(projects.id, instance.projectId), eq(projects.name, row.name)))
    .returning({ id: projects.id });
  if (!renamed) return null;
  await deps.db.insert(activityEvents).values({
    workspaceId: instance.workspaceId,
    projectId: instance.projectId,
    eventType: "project.renamed",
    summary: `${row.name} is now ${name}: the site was renamed in Instatic.`,
    metadataJson: { instanceId: instance.id, from: row.name, to: name },
  });
  return name;
}

/** Arbitrary but fixed: one InstaticKit worker at a time runs the periodic check. */
const DRIFT_LOCK = 0x5314_d21f;

/** Runs `checkAll` every `intervalMs` in one worker at a time. Returns a stop function. */
export function startDriftChecks(deps: DriftDeps & { intervalMs: number; log?: Logger }): () => Promise<void> {
  let stopped = false;
  let running: Promise<void> | null = null;
  // A transaction-scoped lock, held by one pooled connection for exactly as long as the check
  // runs: a session lock could be taken on one connection and "released" on another.
  const tick = () =>
    deps.db.transaction(async (tx) => {
      const [lock] = await tx.execute<{ locked: boolean }>(sql`select pg_try_advisory_xact_lock(${DRIFT_LOCK}) as locked`);
      if (lock?.locked) await checkAll(deps, deps.log);
    });
  const timer = setInterval(() => {
    if (stopped || running) return;
    running = tick()
      .catch((error: unknown) => deps.log?.warn("the periodic check for outside changes failed", { error: error instanceof Error ? error.message : String(error) }))
      .finally(() => {
        running = null;
      });
  }, deps.intervalMs);
  return async () => {
    stopped = true;
    clearInterval(timer);
    await running;
  };
}
