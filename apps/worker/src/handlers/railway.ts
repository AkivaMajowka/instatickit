import { activityEvents, domains, instanceSecrets, instances, operations, projects, providerConnections, type Db } from "@instatickit/db";
import { buildInstaticDeployment, instaticImageRef, normalizeInstaticVersion, railwayDatabaseReference, revealEnvironment, type InstaticRuntimeInput } from "@instatickit/instatic";
import { StepFailure, defineOperation, fatal, retryable, type FinishEvent, type StepContext, type StepDefinition } from "@instatickit/operations";
import { ProviderError, RAILWAY_POSTGRES, RAILWAY_SETTLED, RailwayClient, railwayDeploymentStopped, railwayDomainReady, type RailwayDeploymentStatus } from "@instatickit/providers";
import { SecretValue, encryptionContext, type SecretBox } from "@instatickit/security";
import { INSTANCE_STATUSES, RAILWAY_POSTGRES_BACKUPS_MESSAGE } from "@instatickit/shared";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { adoptCheckStep } from "./adopt";
import { siteAddresses, siteUrls } from "./instances";

/**
 * Railway sites (design: feasibility doc §21). One Railway project per site,
 * with one service from the pinned Instatic image, one volume and a Railway
 * domain. Each step records what it created before the next, so a retry
 * resumes instead of creating a second project.
 */

export type RailwayHandlerDeps = {
  db: Db;
  secretBox: SecretBox;
  /** Railway's API; the network by default. */
  railwayFetch?: typeof fetch;
  /** Requests to the site's public URL; the network by default. */
  siteFetch?: (url: string) => Promise<Response>;
  /** Between deployment status checks. */
  pollMs?: number;
  /** How long a deploy may take before it counts as failed. */
  deployTimeoutMs?: number;
  /** How long to wait before retrying after Railway's project rate limit. */
  rateLimitWaitMs?: number;
  /** How long a backup or restore workflow may take. */
  workflowTimeoutMs?: number;
  /** How long a brought-in site may take to answer. */
  adoptCheckMs?: number;
};

type InstanceRow = typeof instances.$inferSelect;
type Ref = {
  projectId?: string;
  environmentId?: string;
  serviceId?: string;
  volumeId?: string;
  domain?: string;
  deploymentId?: string;
  /** Brought in from an existing service (feasibility doc §30): its project may hold other services. */
  adopted?: string;
  /** The service's own sleep setting when it was brought in. */
  sleep?: string;
  /** Postgres sites: the database service in the same project, its volume, and its name (which the site's DATABASE_URL references). */
  databaseServiceId?: string;
  databaseVolumeId?: string;
  databaseServiceName?: string;
};

const PROFILE = "railway-v1" as const;
const SERVICE_NAME = "instatic";
/** What provisioning sets PUBLIC_ORIGIN to: Railway fills in the service's own domain. */
const RAILWAY_ORIGIN_REFERENCE = "https://${{RAILWAY_PUBLIC_DOMAIN}}";

/** A name unique to this site, so a retried creation can find the project an earlier attempt made. */
/**
 * The Railway project's name: the slug, shortened if needed, and part of the instance ID.
 * Railway allows at most 32 characters; names that already fit are unchanged, so a retried
 * creation still finds the project an earlier attempt made.
 */
export const RAILWAY_PROJECT_NAME_MAX = 32;
export const projectName = (slug: string, instanceId: string) => {
  const suffix = `-${instanceId.slice(0, 8)}`;
  return `${slug.slice(0, RAILWAY_PROJECT_NAME_MAX - suffix.length).replace(/-+$/, "")}${suffix}`;
};

export function railwayHandlers(deps: RailwayHandlerDeps) {
  const { db } = deps;
  const pollMs = deps.pollMs ?? 5_000;
  const deployTimeoutMs = deps.deployTimeoutMs ?? 15 * 60_000;
  const siteFetch = deps.siteFetch ?? ((url: string) => fetch(url, { signal: AbortSignal.timeout(15_000) }));
  const workflowTimeoutMs = deps.workflowTimeoutMs ?? 30 * 60_000;

  async function context(ctx: StepContext<unknown>) {
    const instanceId = ctx.operation.instanceId;
    if (!instanceId) throw fatal("NO_INSTANCE", "This operation is not attached to a site.");
    const [instance] = await db.select().from(instances).where(eq(instances.id, instanceId));
    if (!instance) throw fatal("INSTANCE_NOT_FOUND", "The site no longer exists.");
    if (instance.providerId !== "railway" || !instance.providerConnectionId) throw fatal("WRONG_PROVIDER", "This operation only handles Railway sites.");
    const [connection] = await db.select().from(providerConnections).where(eq(providerConnections.id, instance.providerConnectionId));
    if (!connection || connection.status === "disconnected") throw fatal("RAILWAY_DISCONNECTED", "The Railway account was disconnected.");
    if (connection.status === "invalid") {
      throw fatal("RAILWAY_AUTH_FAILED", "Railway rejected this account's token. Replace it in Hosting, then retry.");
    }
    const token = deps.secretBox.open(
      { value: connection.encryptedCredentials, keyVersion: connection.credentialKeyVersion },
      encryptionContext.providerCredentials(connection.id),
    );
    const client = new RailwayClient(token, { fetch: deps.railwayFetch });
    const details = connection.detailsJson as { plan?: string };
    const ref = instance.providerResourceRef as Ref;
    // FREE requires sleeping; otherwise keep what a brought-in service had.
    return { instance, connection, client, ref, sleep: details.plan === "FREE" || ref.sleep === "true" };
  }

  /** Runs a Railway call, turning its errors into what the engine should do next. */
  async function call<T>(connectionId: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      switch (error.kind) {
        case "auth_failed":
          // Every site on this account needs the token replaced; say so once, on the connection.
          await db
            .update(providerConnections)
            .set({ status: "invalid", lastError: "Railway rejected the token. It may have been revoked; replace it." })
            .where(eq(providerConnections.id, connectionId));
          throw fatal("RAILWAY_AUTH_FAILED", "Railway rejected this account's token. Replace it in Hosting, then retry.");
        case "rate_limited":
          throw retryable("RAILWAY_RATE_LIMITED", `Railway is rate limiting: ${error.message}`, deps.rateLimitWaitMs ?? 35_000);
        case "conflict":
          throw fatal("RAILWAY_PLAN_LIMIT", `Railway refused: ${error.message} The Railway plan has no room for this; upgrade it or free a project.`);
        case "invalid_request":
          throw fatal("RAILWAY_REJECTED", `Railway refused the request: ${error.message}`);
        case "not_found":
          throw fatal("RAILWAY_NOT_FOUND", `Railway doesn't have this resource any more: ${error.message}`);
        default:
          throw retryable("RAILWAY_UNAVAILABLE", `Couldn't reach Railway: ${error.message}`);
      }
    }
  }

  /** What the site's DATABASE_URL is: SQLite on its volume, or a reference to its Postgres service. */
  function database(instance: InstanceRow, ref: Ref): InstaticRuntimeInput["database"] {
    if (instance.databaseType !== "postgres") return { type: "sqlite" };
    return { type: "postgres", reference: railwayDatabaseReference(ref.databaseServiceName ?? RAILWAY_POSTGRES.serviceName) };
  }

  /** Postgres sites: deploys the database again if it's stopped, and waits for it, so Instatic finds it on boot. */
  async function ensureDatabaseRunning(client: RailwayClient, connectionId: string, ref: Ref, log: (line: string) => Promise<void>) {
    if (!ref.databaseServiceId) return;
    const latest = await call(connectionId, () => client.latestDeployment(ref.projectId!, ref.environmentId!, ref.databaseServiceId!));
    if (latest && !railwayDeploymentStopped(latest) && latest.status === "SUCCESS") return;
    await log("Starting the site's Postgres database first.");
    const deploymentId = await call(connectionId, () => client.deploy(ref.databaseServiceId!, ref.environmentId!));
    const status = await waitForDeployment(client, connectionId, ref, deploymentId, log, ref.databaseServiceId);
    if (status !== "SUCCESS" && status !== "SLEEPING") throw fatal("RAILWAY_DATABASE_FAILED", `The site's Postgres database didn't start on Railway (${status}).`);
  }

  /** Postgres sites: stops the database too, so a stopped site doesn't keep it running (and billed). */
  async function stopDatabase(client: RailwayClient, connectionId: string, ref: Ref) {
    if (!ref.databaseServiceId) return false;
    const latest = await call(connectionId, () => client.latestDeployment(ref.projectId!, ref.environmentId!, ref.databaseServiceId!));
    if (latest && !railwayDeploymentStopped(latest)) await call(connectionId, () => client.stopDeployment(latest.id));
    return true;
  }

  async function saveRef(instanceId: string, current: Ref, patch: Ref) {
    const next = { ...current, ...patch } as Record<string, string>;
    await db.update(instances).set({ providerResourceRef: next }).where(eq(instances.id, instanceId));
    return next as Ref;
  }

  /**
   * Waits for a deployment to settle. Railway can supersede a deployment with a
   * newer one (changing a service's image starts one of its own), which marks
   * the first REMOVED: then the newer deployment is the one that counts.
   */
  async function waitForDeployment(client: RailwayClient, connectionId: string, ref: Ref, deploymentId: string, log: (line: string) => Promise<void>, serviceId = ref.serviceId) {
    const deadline = Date.now() + deployTimeoutMs;
    let watching = deploymentId;
    let last: RailwayDeploymentStatus | null = null;
    let followed = 0;
    while (Date.now() < deadline) {
      const status = await call(connectionId, () => client.deploymentStatus(watching));
      if (status !== last) await log(`Railway deployment: ${status}`);
      last = status;
      if (status === "REMOVED" && followed < 5) {
        const latest = await call(connectionId, () => client.latestDeployment(ref.projectId!, ref.environmentId!, serviceId!));
        if (latest && latest.id !== watching) {
          await log("Railway replaced it with a newer deployment; following that one.");
          watching = latest.id;
          last = null;
          followed += 1;
          continue;
        }
      }
      if (RAILWAY_SETTLED.has(status)) return status;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    throw fatal("RAILWAY_DEPLOY_TIMEOUT", `Railway's deployment did not finish in ${Math.round(deployTimeoutMs / 60_000)} minutes (last: ${last}).`);
  }

  /** Deploys the service's current settings and waits for Railway's own health check to pass. */
  function deployStep<I>(key = "deploy"): StepDefinition<I> {
    return {
      key,
      label: "Deploy on Railway",
      idempotent: true,
      timeoutMs: deployTimeoutMs + 120_000,
      async run(ctx) {
        const { instance, connection, client, ref } = await context(ctx as StepContext<unknown>);
        const deploymentId = await call(connection.id, () => client.deploy(ref.serviceId!, ref.environmentId!));
        await saveRef(instance.id, ref, { deploymentId });
        const status = await waitForDeployment(client, connection.id, ref, deploymentId, (line) => ctx.log(line));
        // Sleeping is a FREE service idling after a successful start, not a failure.
        if (status !== "SUCCESS" && status !== "SLEEPING") {
          throw fatal("RAILWAY_DEPLOY_FAILED", `Railway's deployment ended ${status}. Its logs are on the site page.`);
        }
      },
    };
  }

  /** The public URL answers too, so DNS and TLS for the Railway domain are working. */
  function healthStep<I>(): StepDefinition<I> {
    return {
      key: "health",
      label: "Check the site's public address",
      idempotent: true,
      timeoutMs: 300_000,
      async run(ctx) {
        const { instance, ref } = await context(ctx as StepContext<unknown>);
        const url = `https://${ref.domain}/health`;
        const deadline = Date.now() + 180_000;
        let last = "no answer";
        while (Date.now() < deadline) {
          const response = await siteFetch(url).catch((error: unknown) => ({ status: 0, statusText: String(error) }) as Response);
          if (response.status === 200) {
            await db.update(instances).set({ health: "healthy", lastHealthyAt: new Date(), lastHealthCheckAt: new Date() }).where(eq(instances.id, instance.id));
            await ctx.log(`${url} answers.`);
            return;
          }
          last = `${response.status} ${response.statusText ?? ""}`.trim();
          await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, 5_000)));
        }
        await db.update(instances).set({ health: "unhealthy", lastHealthCheckAt: new Date() }).where(eq(instances.id, instance.id));
        throw fatal("INSTANCE_UNHEALTHY", `${url} did not answer (${last}).`);
      },
    };
  }

  async function secretKey(instanceId: string): Promise<SecretValue> {
    const [row] = await db
      .select()
      .from(instanceSecrets)
      .where(and(eq(instanceSecrets.instanceId, instanceId), eq(instanceSecrets.secretName, "INSTATIC_SECRET_KEY")));
    if (!row) throw fatal("SECRET_MISSING", "The site has no INSTATIC_SECRET_KEY.");
    return new SecretValue(deps.secretBox.open({ value: row.encryptedValue, keyVersion: row.keyVersion }, encryptionContext.instanceSecret(instanceId, "INSTATIC_SECRET_KEY")));
  }

  async function markFailed(event: FinishEvent) {
    if (event.status === "succeeded" || !event.instanceId) return;
    await event.db.update(instances).set({ status: "failed", health: "unknown" }).where(eq(instances.id, event.instanceId));
  }

  const provision = defineOperation<Record<string, never>>({
    type: "railway.provision",
    label: "Create site on Railway",
    cancellable: false,
    parseInput: (raw) => z.object({}).strict().parse(raw ?? {}),
    onFinish: (event) => markFailed(event),
    steps: [
      {
        key: "project",
        label: "Create the Railway project",
        idempotent: true,
        async run(ctx) {
          const { instance, connection, client, ref } = await context(ctx as StepContext<unknown>);
          if (ref.projectId) return;
          const [project] = await db.select({ slug: projects.slug }).from(projects).where(eq(projects.id, instance.projectId));
          const name = projectName(project!.slug, instance.id);
          const existing = await call(connection.id, () => client.findProject(name));
          const created = existing ?? (await call(connection.id, () => client.createProject(name, connection.providerAccountRef!)));
          await saveRef(instance.id, ref, created);
          await ctx.log(`${existing ? "Found" : "Created"} the Railway project ${name}.`);
        },
      },
      {
        key: "service",
        label: "Create the service, its volume and its domain",
        idempotent: true,
        async run(ctx) {
          const { instance, connection, client } = await context(ctx as StepContext<unknown>);
          let { ref } = await context(ctx as StepContext<unknown>);
          const mount = buildInstaticDeployment(PROFILE, { version: instance.instaticVersion, secretKey: await secretKey(instance.id), database: database(instance, ref) }).config;
          if (!ref.serviceId) ref = await saveRef(instance.id, ref, { serviceId: await call(connection.id, () => client.createService(ref.projectId!, ref.environmentId!, SERVICE_NAME)) });
          if (!ref.volumeId) {
            ref = await saveRef(instance.id, ref, {
              volumeId: await call(connection.id, () => client.createVolume(ref.projectId!, ref.environmentId!, ref.serviceId!, mount.mounts[0]!.path)),
            });
          }
          if (!ref.domain) {
            const domain = await call(connection.id, () => client.createServiceDomain(ref.environmentId!, ref.serviceId!, mount.port));
            ref = await saveRef(instance.id, ref, { domain });
            await db
              .update(instances)
              .set({ hostname: domain, publicUrl: `https://${domain}`, adminUrl: `https://${domain}/admin` })
              .where(eq(instances.id, instance.id));
          }
          await ctx.log(`Service ${SERVICE_NAME} with a volume at ${mount.mounts[0]!.path}, reachable at https://${ref.domain}.`);
          if (instance.databaseType === "postgres") {
            if (!ref.databaseServiceId) {
              ref = await saveRef(instance.id, ref, {
                databaseServiceId: await call(connection.id, () => client.createService(ref.projectId!, ref.environmentId!, RAILWAY_POSTGRES.serviceName)),
                databaseServiceName: RAILWAY_POSTGRES.serviceName,
              });
            }
            if (!ref.databaseVolumeId) {
              ref = await saveRef(instance.id, ref, {
                databaseVolumeId: await call(connection.id, () => client.createVolume(ref.projectId!, ref.environmentId!, ref.databaseServiceId!, RAILWAY_POSTGRES.mountPath)),
              });
            }
            await ctx.log(`Service ${RAILWAY_POSTGRES.serviceName} for the database, with a volume at ${RAILWAY_POSTGRES.mountPath}.`);
          }
        },
      },
      {
        key: "database",
        label: "Start the database",
        idempotent: true,
        timeoutMs: deployTimeoutMs + 120_000,
        async run(ctx) {
          const { instance, connection, client, ref, sleep } = await context(ctx as StepContext<unknown>);
          if (instance.databaseType !== "postgres") {
            await ctx.log("SQLite: the database lives on the site's volume.");
            return;
          }
          // The password is generated once and kept only in Railway; the site reaches it through the reference.
          const current = await call(connection.id, () => client.rawServiceVariables(ref.projectId!, ref.environmentId!, ref.databaseServiceId!));
          if (!current.POSTGRES_PASSWORD) {
            await call(connection.id, () =>
              client.upsertVariables(ref.projectId!, ref.environmentId!, ref.databaseServiceId!, RAILWAY_POSTGRES.variables(randomBytes(24).toString("base64url"))),
            );
          }
          await call(connection.id, () => client.updateService(ref.databaseServiceId!, ref.environmentId!, { image: RAILWAY_POSTGRES.image, sleep }));
          await ensureDatabaseRunning(client, connection.id, ref, (line) => ctx.log(line));
          await ctx.log(`Postgres (${RAILWAY_POSTGRES.image.split("/").at(-1)}) is running. Its password stays in Railway.`);
        },
      },
      {
        key: "configure",
        label: "Set the site's variables and image",
        idempotent: true,
        async run(ctx) {
          const { instance, connection, client, ref, sleep } = await context(ctx as StepContext<unknown>);
          const deployment = buildInstaticDeployment(PROFILE, { version: instance.instaticVersion, secretKey: await secretKey(instance.id), database: database(instance, ref) });
          await call(connection.id, () => client.upsertVariables(ref.projectId!, ref.environmentId!, ref.serviceId!, revealEnvironment(deployment.env)));
          await call(connection.id, () =>
            client.updateService(ref.serviceId!, ref.environmentId!, { image: deployment.config.imageRef, healthcheckPath: deployment.config.healthPath, replicas: 1, sleep }),
          );
          await db.update(instances).set({ runtimeConfigJson: deployment.config }).where(eq(instances.id, instance.id));
          await ctx.log(`Instatic ${instance.instaticVersion}, one replica, health check ${deployment.config.healthPath}${sleep ? "; sleeps when idle (Railway FREE plan)" : ""}.`);
        },
      },
      deployStep(),
      healthStep(),
      {
        key: "record",
        label: "Record the deployment",
        idempotent: true,
        async run(ctx) {
          const { instance } = await context(ctx as StepContext<unknown>);
          await db
            .update(instances)
            .set({ status: instance.setupState === "gated" ? "awaiting_setup" : "running", desiredState: "running" })
            .where(eq(instances.id, instance.id));
          await ctx.log("Railway can't keep a new site private: finish Instatic's setup now.");
        },
      },
    ],
  });

  const redeploySchema = z.object({ version: z.string(), previousStatus: z.string().optional() }).strict();
  const redeploy = defineOperation<z.infer<typeof redeploySchema>>({
    type: "railway.redeploy",
    label: "Update",
    cancellable: false,
    parseInput: (raw) => redeploySchema.parse(raw),
    // Before the image changed, the old deployment still serves: the site goes back to its status.
    onFinish: async (event) => {
      if (event.status === "succeeded" || !event.instanceId) return;
      if (event.state.serviceTouched === true) return markFailed(event);
      const [operation] = await event.db.select({ input: operations.inputJson }).from(operations).where(eq(operations.id, event.operationId));
      const previous = INSTANCE_STATUSES.find((status) => status === operation?.input.previousStatus);
      await event.db.update(instances).set({ status: previous && previous !== "updating" ? previous : "running" }).where(eq(instances.id, event.instanceId));
    },
    steps: [
      {
        key: "configure",
        label: "Switch to the new version",
        idempotent: true,
        async run(ctx) {
          const { connection, client, ref, sleep } = await context(ctx as StepContext<unknown>);
          const version = normalizeInstaticVersion(ctx.operation.input.version);
          await ctx.checkpoint({ serviceTouched: true });
          await call(connection.id, () => client.updateService(ref.serviceId!, ref.environmentId!, { image: instaticImageRef(version), sleep }));
          await ctx.log(`Railway will run Instatic ${version}. Variables, volume and the site key are unchanged.`);
        },
      },
      deployStep(),
      healthStep(),
      {
        key: "record",
        label: "Record the new version",
        idempotent: true,
        async run(ctx) {
          const { instance } = await context(ctx as StepContext<unknown>);
          const version = normalizeInstaticVersion(ctx.operation.input.version);
          await db
            .update(instances)
            .set({ instaticVersion: version, imageRef: instaticImageRef(version), status: instance.setupState === "gated" ? "awaiting_setup" : "running" })
            .where(eq(instances.id, instance.id));
          await ctx.log(`Now running Instatic ${version}.`);
        },
      },
    ],
  });

  const restart = defineOperation<Record<string, never>>({
    type: "railway.restart",
    label: "Restart site",
    cancellable: false,
    parseInput: (raw) => z.object({}).strict().parse(raw ?? {}),
    onFinish: (event) => markFailed(event),
    steps: [
      {
        key: "restart",
        label: "Restart on Railway",
        idempotent: true,
        timeoutMs: deployTimeoutMs + 120_000,
        async run(ctx) {
          const { instance, connection, client, ref } = await context(ctx as StepContext<unknown>);
          await ensureDatabaseRunning(client, connection.id, ref, (line) => ctx.log(line));
          const latest = await call(connection.id, () => client.latestDeployment(ref.projectId!, ref.environmentId!, ref.serviceId!));
          if (latest && !railwayDeploymentStopped(latest)) {
            await call(connection.id, () => client.restartDeployment(latest.id));
            await ctx.log("Restarted the current deployment.");
            return;
          }
          // Stopped: there is nothing to restart, so deploy the current settings again.
          const deploymentId = await call(connection.id, () => client.deploy(ref.serviceId!, ref.environmentId!));
          await saveRef(instance.id, ref, { deploymentId });
          const status = await waitForDeployment(client, connection.id, ref, deploymentId, (line) => ctx.log(line));
          if (status !== "SUCCESS" && status !== "SLEEPING") throw fatal("RAILWAY_DEPLOY_FAILED", `Railway's deployment ended ${status}.`);
        },
      },
      healthStep(),
      {
        key: "record",
        label: "Record the status",
        idempotent: true,
        async run(ctx) {
          const { instance } = await context(ctx as StepContext<unknown>);
          await db
            .update(instances)
            .set({ status: instance.setupState === "gated" ? "awaiting_setup" : "running", desiredState: "running" })
            .where(eq(instances.id, instance.id));
        },
      },
    ],
  });

  const stop = defineOperation<Record<string, never>>({
    type: "railway.stop",
    label: "Stop site",
    cancellable: false,
    parseInput: (raw) => z.object({}).strict().parse(raw ?? {}),
    onFinish: (event) => markFailed(event),
    steps: [
      {
        key: "stop",
        label: "Stop on Railway",
        idempotent: true,
        async run(ctx) {
          const { instance, connection, client, ref } = await context(ctx as StepContext<unknown>);
          const latest = await call(connection.id, () => client.latestDeployment(ref.projectId!, ref.environmentId!, ref.serviceId!));
          if (latest && !railwayDeploymentStopped(latest)) await call(connection.id, () => client.stopDeployment(latest.id));
          const databaseStopped = await stopDatabase(client, connection.id, ref);
          await db.update(instances).set({ status: "stopped", desiredState: "stopped", health: "unknown" }).where(eq(instances.id, instance.id));
          await ctx.log(`The site is stopped${databaseStopped ? ", and its Postgres database too" : ""}. Its Railway project, volumes and data are kept.`);
        },
      },
    ],
  });

  const confirmSetup = defineOperation<Record<string, never>>({
    type: "railway.confirm_setup",
    label: "Confirm setup",
    cancellable: false,
    parseInput: (raw) => z.object({}).strict().parse(raw ?? {}),
    steps: [
      {
        key: "record",
        label: "Record that setup is done",
        idempotent: true,
        async run(ctx) {
          const { instance } = await context(ctx as StepContext<unknown>);
          await db
            .update(instances)
            .set({ setupState: "acknowledged", ...(instance.status === "awaiting_setup" ? { status: "running" as const } : {}) })
            .where(eq(instances.id, instance.id));
          await ctx.log("Recorded: Instatic's setup is done.");
        },
      },
    ],
  });

  const deleteSchema = z
    .object({ data: z.enum(["retain", "destroy"]), previousStatus: z.string().optional(), stop: z.boolean().optional(), scope: z.enum(["service", "project"]).optional() })
    .strict();
  const remove = defineOperation<z.infer<typeof deleteSchema>>({
    type: "railway.delete",
    label: "Delete site",
    cancellable: false,
    parseInput: (raw) => deleteSchema.parse(raw),
    onFinish: (event) => markFailed(event),
    steps: [
      {
        key: "remove",
        label: "Remove it from Railway",
        idempotent: true,
        async run(ctx) {
          const { connection, client, ref } = await context(ctx as StepContext<unknown>);
          if (!ref.projectId) return;
          const gone = (error: unknown) => {
            // Already gone in Railway: that is the goal.
            if (error instanceof StepFailure && error.code === "RAILWAY_NOT_FOUND") return;
            throw error;
          };
          const { stop, scope } = ctx.operation.input;
          if (ref.adopted === "true") {
            // A brought-in site's project may hold other services: unless asked for the whole project, only touch this one.
            if (ctx.operation.input.data === "destroy" && scope !== "project") {
              await call(connection.id, () => client.deleteService(ref.serviceId!, ref.environmentId!)).catch(gone);
              if (ref.volumeId) await call(connection.id, () => client.deleteVolume(ref.volumeId!)).catch(gone);
              if (ref.databaseServiceId) {
                await call(connection.id, () => client.deleteService(ref.databaseServiceId!, ref.environmentId!)).catch(gone);
                if (ref.databaseVolumeId) await call(connection.id, () => client.deleteVolume(ref.databaseVolumeId!)).catch(gone);
              }
              await ctx.log(
                `Deleted the site's Railway service${ref.databaseServiceId ? ", its Postgres database" : ""} and ${ref.databaseServiceId ? "their volumes" : "its volume"} with the data. The rest of the Railway project is untouched.`,
              );
              return;
            }
            if (ctx.operation.input.data === "retain" && !stop) {
              await ctx.log("Nothing changed in Railway: the site keeps running there, and InstaticKit no longer manages it.");
              return;
            }
          }
          if (ctx.operation.input.data === "destroy") {
            await call(connection.id, () => client.deleteProject(ref.projectId!)).catch((error: unknown) => {
              // Already gone in Railway: that is the goal.
              if (error instanceof StepFailure && error.code === "RAILWAY_NOT_FOUND") return;
              throw error;
            });
            const what = ref.databaseServiceId ? "the site, its Postgres database, their volumes and data" : "the site, its volume and data";
            await ctx.log(ref.adopted === "true" ? `Deleted the whole Railway project: ${what}, and every other service in it.` : `Deleted the Railway project: ${what}.`);
            return;
          }
          const latest = ref.serviceId ? await call(connection.id, () => client.latestDeployment(ref.projectId!, ref.environmentId!, ref.serviceId!)) : null;
          if (latest && !railwayDeploymentStopped(latest)) await call(connection.id, () => client.stopDeployment(latest.id));
          const databaseStopped = await stopDatabase(client, connection.id, ref);
          await ctx.log(
            `Stopped the site${databaseStopped ? " and its Postgres database" : ""}. Its Railway project and ${databaseStopped ? "volumes are" : "volume is"} kept in your Railway account (Railway still bills for ${databaseStopped ? "them" : "the volume"}).`,
          );
        },
      },
      {
        key: "record",
        label: "Record the deletion",
        idempotent: true,
        async run(ctx) {
          const instanceId = ctx.operation.instanceId!;
          await db.transaction(async (tx) => {
            const [instance] = await tx
              .update(instances)
              .set({ status: "stopped", desiredState: "deleted", health: "unknown", publicUrl: null, adminUrl: null })
              .where(eq(instances.id, instanceId))
              .returning();
            // Its domains go with it, freeing the hostnames for another site.
            await tx.update(domains).set({ status: "removed", isPrimary: false }).where(and(eq(domains.instanceId, instanceId), ne(domains.status, "removed")));
            if (ctx.operation.input.data === "destroy") {
              await tx.execute(sql`select set_config('instatickit.allow_instance_key_change', 'on', true)`);
              await tx.delete(instanceSecrets).where(eq(instanceSecrets.instanceId, instanceId));
            }
            const [remaining] = await tx
              .select({ id: instances.id })
              .from(instances)
              .where(and(eq(instances.projectId, instance!.projectId), ne(instances.desiredState, "deleted")))
              .limit(1);
            if (!remaining) await tx.update(projects).set({ deletedAt: new Date() }).where(and(eq(projects.id, instance!.projectId), isNull(projects.deletedAt)));
            await tx.insert(activityEvents).values({
              workspaceId: instance!.workspaceId,
              projectId: instance!.projectId,
              eventType: "instance.deleted",
              summary:
                ctx.operation.input.data === "destroy"
                  ? "The site and its Railway data were deleted."
                  : (instance!.providerResourceRef as Ref).adopted === "true" && !ctx.operation.input.stop
                    ? "The site was removed from InstaticKit; it keeps running in Railway."
                    : "The site was removed; its Railway project was kept.",
              metadataJson: { instanceId },
            });
          });
        },
      },
    ],
  });

  const liveStatus = (instance: InstanceRow) => (instance.setupState === "gated" ? ("awaiting_setup" as const) : ("running" as const));
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  /** Puts the site back to the status it had before an operation that didn't touch the service. */
  async function restorePreviousStatus(event: FinishEvent) {
    if (!event.instanceId) return;
    const [operation] = await event.db.select({ input: operations.inputJson }).from(operations).where(eq(operations.id, event.operationId));
    const previous = INSTANCE_STATUSES.find((status) => status === (operation?.input as { previousStatus?: string } | undefined)?.previousStatus);
    await event.db.update(instances).set({ status: previous && previous !== "restoring" ? previous : "running" }).where(eq(instances.id, event.instanceId));
  }

  // ---- Volume backups (feasibility doc §28) ----

  async function withVolume(ctx: StepContext<unknown>) {
    const found = await context(ctx);
    if (found.instance.databaseType === "postgres") throw fatal("RAILWAY_POSTGRES_BACKUPS", RAILWAY_POSTGRES_BACKUPS_MESSAGE);
    if (!found.ref.projectId || !found.ref.serviceId) throw fatal("RAILWAY_NOT_CREATED", "The site has no Railway service yet.");
    const volume = await call(found.connection.id, () => found.client.volumeInstance(found.ref.projectId!, found.ref.serviceId!));
    if (!volume) throw fatal("RAILWAY_NO_VOLUME", "Railway has no volume mounted on the site's service.");
    return { ...found, volume };
  }

  /** Follows one of Railway's backup workflows to the end. */
  async function waitForWorkflow(client: RailwayClient, connectionId: string, workflowId: string | null, what: string) {
    if (!workflowId) return;
    const deadline = Date.now() + workflowTimeoutMs;
    while (Date.now() < deadline) {
      const { status, error } = await call(connectionId, () => client.workflowStatus(workflowId));
      if (status === "Complete") return;
      if (status === "Error") throw fatal("RAILWAY_WORKFLOW_FAILED", `Railway couldn't ${what}: ${error ?? "it gave no reason"}.`);
      if (status === "NotFound") throw fatal("RAILWAY_WORKFLOW_LOST", `Railway lost track of the request to ${what}. Check the site's backups in Railway.`);
      await wait(pollMs);
    }
    throw fatal("RAILWAY_WORKFLOW_TIMEOUT", `Railway didn't ${what} within ${Math.round(workflowTimeoutMs / 60_000)} minutes.`);
  }

  const backupSchema = z.object({ name: z.string().max(60).optional() }).strict();
  const backup = defineOperation<z.infer<typeof backupSchema>>({
    type: "railway.backup",
    label: "Back up",
    cancellable: false,
    parseInput: (raw) => backupSchema.parse(raw ?? {}),
    steps: [
      {
        key: "backup",
        label: "Back up the volume on Railway",
        // Two backups from a retry are harmless, but each counts against the plan's limit: don't retry blindly.
        idempotent: false,
        timeoutMs: workflowTimeoutMs + 60_000,
        async run(ctx) {
          const { connection, client, volume } = await withVolume(ctx as StepContext<unknown>);
          const workflowId = await call(connection.id, () => client.createBackup(volume.volumeInstanceId, ctx.operation.input.name || undefined));
          await ctx.log("Railway is backing up the volume (the database and uploads). The site keeps running.");
          await waitForWorkflow(client, connection.id, workflowId, "back up the volume");
          await ctx.log("Railway finished the backup. It is kept in your Railway project.");
        },
      },
    ],
  });

  const restoreSchema = z.object({ backupId: z.string().min(1).max(200), previousStatus: z.string().optional() }).strict();
  const restoreBackup = defineOperation<z.infer<typeof restoreSchema>>({
    type: "railway.restore_backup",
    label: "Restore backup",
    cancellable: false,
    parseInput: (raw) => restoreSchema.parse(raw),
    // Until the deploy starts the site still runs on its old volume.
    onFinish: async (event) => {
      if (event.status === "succeeded" || !event.instanceId) return;
      if (event.state.serviceTouched === true) return markFailed(event);
      await restorePreviousStatus(event);
    },
    steps: [
      {
        key: "check",
        label: "Check the backup and the environment",
        idempotent: true,
        async run(ctx) {
          const { connection, client, ref, volume } = await withVolume(ctx as StepContext<unknown>);
          const backups = await call(connection.id, () => client.listBackups(volume.volumeInstanceId));
          if (!backups.some((item) => item.id === ctx.operation.input.backupId)) throw fatal("RAILWAY_BACKUP_GONE", "Railway no longer has that backup.");
          // Committing the restore deploys everything staged; don't ship someone's unrelated half-done change with it.
          if (await call(connection.id, () => client.hasStagedChanges(ref.environmentId!))) {
            throw fatal("RAILWAY_STAGED_CHANGES", "The site's Railway environment has other changes staged. Deploy or discard them in Railway, then restore again.");
          }
        },
      },
      {
        key: "restore",
        label: "Restore the backup into a new volume",
        idempotent: false,
        timeoutMs: workflowTimeoutMs + 60_000,
        async run(ctx) {
          const { connection, client, ref, volume } = await withVolume(ctx as StepContext<unknown>);
          const before = await call(connection.id, () => client.latestDeployment(ref.projectId!, ref.environmentId!, ref.serviceId!));
          const workflowId = await call(connection.id, () => client.restoreBackup(volume.volumeInstanceId, ctx.operation.input.backupId));
          await ctx.log("Railway is restoring the backup into a new volume. The site keeps running on the current one until the deploy.");
          await waitForWorkflow(client, connection.id, workflowId, "restore the backup");
          return { beforeDeploymentId: before?.id ?? null, oldVolumeId: volume.volumeId };
        },
      },
      {
        key: "deploy",
        label: "Deploy on the restored volume",
        idempotent: true,
        timeoutMs: deployTimeoutMs + 240_000,
        async run(ctx) {
          const { instance, connection, client, ref } = await context(ctx as StepContext<unknown>);
          await ctx.checkpoint({ serviceTouched: true });
          if (await call(connection.id, () => client.hasStagedChanges(ref.environmentId!))) {
            await call(connection.id, () => client.commitStagedChanges(ref.environmentId!, "Restore a volume backup (InstaticKit)"));
            await ctx.log("Applied Railway's staged restore.");
          }
          // Applying the change deploys by itself; if no new deployment shows up, deploy explicitly.
          const previous = ctx.state.beforeDeploymentId as string | null;
          let deploymentId: string | null = null;
          for (let tries = 0; tries < 12 && !deploymentId; tries += 1) {
            const latest = await call(connection.id, () => client.latestDeployment(ref.projectId!, ref.environmentId!, ref.serviceId!));
            if (latest && latest.id !== previous) deploymentId = latest.id;
            else await wait(Math.min(pollMs, 10_000));
          }
          deploymentId ??= await call(connection.id, () => client.deploy(ref.serviceId!, ref.environmentId!));
          await saveRef(instance.id, ref, { deploymentId });
          const status = await waitForDeployment(client, connection.id, ref, deploymentId, (line) => ctx.log(line));
          if (status !== "SUCCESS" && status !== "SLEEPING") throw fatal("RAILWAY_DEPLOY_FAILED", `Railway's deployment ended ${status}. Its logs are on the site page.`);
        },
      },
      {
        key: "volume",
        label: "Record the new volume",
        idempotent: true,
        async run(ctx) {
          const { instance, ref, volume } = await withVolume(ctx as StepContext<unknown>);
          await saveRef(instance.id, ref, { volumeId: volume.volumeId });
          if (volume.volumeId !== ctx.state.oldVolumeId) {
            await ctx.log("The previous volume stays in the Railway project, unmounted, with the data from before the restore. Railway bills for it until you delete it there.");
          }
        },
      },
      healthStep(),
      {
        key: "record",
        label: "Record the status",
        idempotent: true,
        async run(ctx) {
          const { instance } = await context(ctx as StepContext<unknown>);
          await db.update(instances).set({ status: liveStatus(instance), desiredState: "running" }).where(eq(instances.id, instance.id));
          await ctx.log("The site runs on the restored data.");
        },
      },
    ],
  });

  // ---- Custom domains (feasibility doc §28) ----

  /** Every address the site answers on goes in PUBLIC_ORIGIN; with none of its own, Railway's reference is used again. */
  async function applyOrigins(ctx: StepContext<unknown>) {
    const { instance, connection, client, ref } = await context(ctx);
    const addresses = await siteAddresses(db, instance as InstanceRow & { hostname: string });
    const value = addresses.aliases.length === 0 ? RAILWAY_ORIGIN_REFERENCE : addresses.origins.join(",");
    await call(connection.id, () => client.upsertVariables(ref.projectId!, ref.environmentId!, ref.serviceId!, { PUBLIC_ORIGIN: value }));
    await ctx.log(addresses.aliases.length === 0 ? "No custom domains: Instatic uses Railway's own address." : `Instatic accepts ${addresses.origins.join(", ")}.`);
  }

  function originsAndDeploySteps<I>(skipUnless?: (state: Record<string, unknown>) => boolean): StepDefinition<I>[] {
    const deploy = deployStep<I>();
    return [
      {
        key: "origins",
        label: "Update the site's allowed addresses",
        idempotent: true,
        async run(ctx) {
          if (skipUnless && !skipUnless(ctx.state)) return;
          await applyOrigins(ctx as StepContext<unknown>);
        },
      },
      {
        ...deploy,
        async run(ctx) {
          if (skipUnless && !skipUnless(ctx.state)) return;
          await ctx.checkpoint({ serviceTouched: true });
          return deploy.run(ctx);
        },
      },
    ];
  }

  async function domainOf(ctx: StepContext<unknown>, domainId: string) {
    const [domain] = await db.select().from(domains).where(eq(domains.id, domainId));
    if (!domain || domain.instanceId !== ctx.operation.instanceId) throw fatal("DOMAIN_NOT_FOUND", "The domain no longer exists.");
    return domain;
  }

  async function finishDomain(event: FinishEvent) {
    if (event.status === "succeeded") return;
    const [operation] = await event.db.select({ input: operations.inputJson }).from(operations).where(eq(operations.id, event.operationId));
    const domainId = (operation?.input as { domainId?: string } | undefined)?.domainId;
    if (domainId) {
      await event.db
        .update(domains)
        .set({ status: "failed", errorMessage: event.errorMessage ?? "The change did not complete." })
        .where(and(eq(domains.id, domainId), ne(domains.status, "removed")));
    }
    if (event.state.serviceTouched === true) await markFailed(event);
  }

  const RAILWAY_DNS = "Add the DNS records shown for it, then check again. With Cloudflare, use DNS only, or set SSL/TLS to Full if you keep the proxy on.";

  const domainInput = z.object({ domainId: z.uuid() }).strict();
  const addDomain = defineOperation<z.infer<typeof domainInput>>({
    type: "railway.add_domain",
    label: "Add domain",
    cancellable: false,
    parseInput: (raw) => domainInput.parse(raw),
    onFinish: (event) => finishDomain(event),
    steps: [
      {
        key: "verify",
        label: "Add the domain at Railway and check its DNS",
        idempotent: true,
        async run(ctx) {
          const step = ctx as StepContext<unknown>;
          const { instance, connection, client, ref } = await context(step);
          const domain = await domainOf(step, ctx.operation.input.domainId);
          const existing = (await call(connection.id, () => client.customDomains(ref.projectId!, ref.environmentId!, ref.serviceId!))).find((item) => item.domain === domain.hostname);
          let railwayDomain = existing;
          if (!railwayDomain) {
            const port = (instance.runtimeConfigJson as { port?: number } | null)?.port ?? 8080;
            railwayDomain = await call(connection.id, () =>
              client.createCustomDomain({ projectId: ref.projectId!, environmentId: ref.environmentId!, serviceId: ref.serviceId!, domain: domain.hostname, targetPort: port }),
            ).catch((error: unknown) => {
              if (error instanceof StepFailure && error.code === "RAILWAY_PLAN_LIMIT") {
                throw fatal("RAILWAY_DOMAIN_LIMIT", `Railway refused ${domain.hostname}: the plan has no custom domains left for this site. Upgrade the Railway workspace or remove a domain.`);
              }
              throw error;
            });
          }
          const records = railwayDomain.records.map(({ type, host, value, ok }) => ({ type, host, value, ok }));
          const ready = railwayDomainReady(railwayDomain);
          const alreadyLive = domain.status === "active";
          await db
            .update(domains)
            .set({ lastCheckedAt: new Date(), dnsRecordsJson: records, errorMessage: ready ? null : `Railway can't route ${domain.hostname} yet. ${RAILWAY_DNS}` })
            .where(eq(domains.id, domain.id));
          if (!ready && alreadyLive) {
            await ctx.log(`Railway can no longer route ${domain.hostname}. ${RAILWAY_DNS}`, "stderr");
            return { verified: false, alreadyLive };
          }
          if (!ready) {
            // Not an error: the domain waits for DNS, and "Check again" asks Railway again. Nothing is deployed.
            await db.update(domains).set({ status: "pending_dns" }).where(eq(domains.id, domain.id));
            for (const record of records) await ctx.log(`${record.ok ? "✓" : "✗"} ${record.type} ${record.host} → ${record.value}`, record.ok ? "stdout" : "stderr");
            await ctx.log(`Railway can't route ${domain.hostname} yet. ${RAILWAY_DNS}`, "stderr");
            return { verified: false };
          }
          await ctx.log(`Railway routes ${domain.hostname}.`);
          return { verified: true, alreadyLive };
        },
      },
      ...originsAndDeploySteps<z.infer<typeof domainInput>>((state) => state.verified === true && state.alreadyLive !== true),
      {
        key: "record",
        label: "Record the addresses",
        idempotent: true,
        timeoutMs: 360_000,
        async run(ctx) {
          if (ctx.state.verified !== true) return;
          const step = ctx as StepContext<unknown>;
          const { instance } = await context(step);
          const domain = await domainOf(step, ctx.operation.input.domainId);
          // Railway issues the certificate itself (Let's Encrypt), usually within the hour of DNS being right.
          const trusted = await httpsAnswers(domain.hostname, 300_000);
          await db
            .update(domains)
            .set({
              status: "active",
              activatedAt: domain.activatedAt ?? new Date(),
              certificateState: trusted ? "trusted" : "pending",
              certificateIssuer: trusted ? "Let's Encrypt (Railway)" : null,
              errorMessage: trusted ? null : "Railway hasn't finished issuing the HTTPS certificate yet; it can take up to an hour. Check again later.",
            })
            .where(eq(domains.id, domain.id));
          const addresses = await siteAddresses(db, instance as InstanceRow & { hostname: string });
          await db.update(instances).set(siteUrls(addresses.primary)).where(eq(instances.id, instance.id));
          await ctx.log(trusted ? `${domain.hostname} answers over HTTPS.` : `${domain.hostname} is routed; its certificate is still being issued.`);
        },
      },
    ],
  });

  async function httpsAnswers(hostname: string, withinMs: number) {
    const deadline = Date.now() + withinMs;
    while (Date.now() < deadline) {
      const response = await siteFetch(`https://${hostname}/health`).catch(() => null);
      if (response?.status === 200) return true;
      await wait(Math.min(pollMs, 5_000));
    }
    return false;
  }

  const removeDomain = defineOperation<z.infer<typeof domainInput>>({
    type: "railway.remove_domain",
    label: "Remove domain",
    cancellable: false,
    parseInput: (raw) => domainInput.parse(raw),
    onFinish: (event) => finishDomain(event),
    steps: [
      {
        key: "remove",
        label: "Remove the domain at Railway",
        idempotent: true,
        async run(ctx) {
          const step = ctx as StepContext<unknown>;
          const { connection, client, ref } = await context(step);
          const domain = await domainOf(step, ctx.operation.input.domainId);
          const found = (await call(connection.id, () => client.customDomains(ref.projectId!, ref.environmentId!, ref.serviceId!))).find((item) => item.domain === domain.hostname);
          if (found) await call(connection.id, () => client.deleteCustomDomain(found.id));
          return { wasLive: domain.activatedAt !== null };
        },
      },
      // A domain that never went live never changed PUBLIC_ORIGIN: nothing to redeploy.
      ...originsAndDeploySteps<z.infer<typeof domainInput>>((state) => state.wasLive === true),
      {
        key: "record",
        label: "Record the removal",
        idempotent: true,
        async run(ctx) {
          const { instance } = await context(ctx as StepContext<unknown>);
          await db.update(domains).set({ status: "removed", isPrimary: false }).where(eq(domains.id, ctx.operation.input.domainId));
          const addresses = await siteAddresses(db, instance as InstanceRow & { hostname: string });
          await db.update(instances).set(siteUrls(addresses.primary)).where(eq(instances.id, instance.id));
          await ctx.log("The domain was removed from the site.");
        },
      },
    ],
  });

  const applyPrimary = defineOperation<Record<string, never>>({
    type: "railway.apply_primary_domain",
    label: "Change primary address",
    cancellable: false,
    parseInput: (raw) => z.object({}).strict().parse(raw ?? {}),
    onFinish: (event) => (event.state.serviceTouched === true ? markFailed(event) : Promise.resolve()),
    steps: [
      ...originsAndDeploySteps<Record<string, never>>(),
      healthStep(),
      {
        key: "record",
        label: "Record the addresses",
        idempotent: true,
        async run(ctx) {
          const { instance } = await context(ctx as StepContext<unknown>);
          const addresses = await siteAddresses(db, instance as InstanceRow & { hostname: string });
          await db.update(instances).set(siteUrls(addresses.primary)).where(eq(instances.id, instance.id));
        },
      },
    ],
  });

  // ---- Bringing in an existing site (feasibility doc §30) ----

  // The API judged and recorded the site without changing anything in Railway; this only looks at it.
  const adopt = defineOperation<Record<string, never>>({
    type: "railway.adopt",
    label: "Bring in site",
    cancellable: false,
    parseInput: (raw) => z.object({}).strict().parse(raw ?? {}),
    onFinish: async (event) => {
      if (event.status === "succeeded" || !event.instanceId) return;
      await event.db.update(instances).set({ status: "running" }).where(eq(instances.id, event.instanceId));
    },
    steps: [
      adoptCheckStep({
        db,
        siteFetch,
        pause: () => wait(Math.min(pollMs, 5_000)),
        instanceOf: async (ctx) => (await context(ctx)).instance,
        stoppedAtProvider: async (ctx) => {
          const { connection, client, ref } = await context(ctx);
          const latest = await call(connection.id, () => client.latestDeployment(ref.projectId!, ref.environmentId!, ref.serviceId!));
          return !latest || railwayDeploymentStopped(latest);
        },
        provider: "Railway",
        withinMs: deps.adoptCheckMs,
      }),
    ],
  });

  return [provision, redeploy, restart, stop, confirmSetup, remove, backup, restoreBackup, addDomain, removeDomain, applyPrimary, adopt];
}
