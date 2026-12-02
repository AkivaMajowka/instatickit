import { activityEvents, domains, instanceSecrets, instances, operations, projects, providerConnections, type Db } from "@instatickit/db";
import { buildInstaticDeployment, instaticImageRef, normalizeInstaticVersion, revealEnvironment } from "@instatickit/instatic";
import { StepFailure, defineOperation, fatal, retryable, type FinishEvent, type StepContext, type StepDefinition } from "@instatickit/operations";
import { ProviderError, RENDER_SETTLED, RenderClient } from "@instatickit/providers";
import { SecretValue, encryptionContext, type SecretBox } from "@instatickit/security";
import { INSTANCE_STATUSES } from "@instatickit/shared";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { adoptCheckStep } from "./adopt";
import { siteAddresses, siteUrls } from "./instances";

/**
 * Render sites (design: feasibility doc §23). One image-backed web service per
 * site on a paid instance type, with a disk for Instatic's storage. Each step
 * records what it created before the next, so a retry resumes; a service is
 * found again by its unique name.
 */

export type RenderHandlerDeps = {
  db: Db;
  secretBox: SecretBox;
  /** Render's API; the network by default. */
  renderFetch?: typeof fetch;
  /** Requests to the site's public URL; the network by default. */
  siteFetch?: (url: string) => Promise<Response>;
  /** Between deploy status checks. */
  pollMs?: number;
  restartGraceMs?: number;
  /** How long a deploy may take before it counts as failed. */
  deployTimeoutMs?: number;
  /** Render's instance type for new sites. Disks need a paid one. */
  plan?: string;
  region?: string;
  /** How long a brought-in site may take to answer. */
  adoptCheckMs?: number;
};

/** `adopted`: brought in from an existing service (feasibility doc §30). */
type Ref = { serviceId?: string; ownerId?: string; url?: string; diskId?: string; deployId?: string; adopted?: string };

const PROFILE = "render-v1" as const;

/** Part of the random instance ID, so the onrender.com address can't be guessed from the slug. */
const serviceName = (slug: string, instanceId: string) => `${slug}-${instanceId.slice(0, 8)}`;

export function renderHandlers(deps: RenderHandlerDeps) {
  const { db } = deps;
  const pollMs = deps.pollMs ?? 10_000;
  /** How long a snapshot restore waits to see Render restart the site. */
  const restartGraceMs = deps.restartGraceMs ?? pollMs * 9;
  const deployTimeoutMs = deps.deployTimeoutMs ?? 20 * 60_000;
  const plan = deps.plan ?? "starter";
  const region = deps.region ?? "oregon";
  const siteFetch = deps.siteFetch ?? ((url: string) => fetch(url, { signal: AbortSignal.timeout(20_000) }));

  async function context(ctx: StepContext<unknown>) {
    const instanceId = ctx.operation.instanceId;
    if (!instanceId) throw fatal("NO_INSTANCE", "This operation is not attached to a site.");
    const [instance] = await db.select().from(instances).where(eq(instances.id, instanceId));
    if (!instance) throw fatal("INSTANCE_NOT_FOUND", "The site no longer exists.");
    if (instance.providerId !== "render" || !instance.providerConnectionId) throw fatal("WRONG_PROVIDER", "This operation only handles Render sites.");
    const [connection] = await db.select().from(providerConnections).where(eq(providerConnections.id, instance.providerConnectionId));
    if (!connection || connection.status === "disconnected") throw fatal("RENDER_DISCONNECTED", "The Render account was disconnected.");
    if (connection.status === "invalid") throw fatal("RENDER_AUTH_FAILED", "Render rejected this account's API key. Replace it in Hosting, then retry.");
    const key = deps.secretBox.open({ value: connection.encryptedCredentials, keyVersion: connection.credentialKeyVersion }, encryptionContext.providerCredentials(connection.id));
    return { instance, connection, client: new RenderClient(key, { fetch: deps.renderFetch }), ref: instance.providerResourceRef as Ref, ownerId: connection.providerAccountRef! };
  }

  /** Runs a Render call, turning its errors into what the engine should do next. */
  async function call<T>(connectionId: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      switch (error.kind) {
        case "auth_failed":
          await db
            .update(providerConnections)
            .set({ status: "invalid", lastError: "Render rejected the API key. It may have been revoked; replace it." })
            .where(eq(providerConnections.id, connectionId));
          throw fatal("RENDER_AUTH_FAILED", "Render rejected this account's API key. Replace it in Hosting, then retry.");
        case "rate_limited":
          throw retryable("RENDER_RATE_LIMITED", `Render is rate limiting: ${error.message}`, 30_000);
        case "conflict":
          throw fatal("RENDER_REFUSED", `Render refused: ${error.message}`);
        case "invalid_request":
          throw fatal("RENDER_REJECTED", `Render refused the request: ${error.message}`);
        case "not_found":
          throw fatal("RENDER_NOT_FOUND", `Render doesn't have this service any more: ${error.message}`);
        default:
          throw retryable("RENDER_UNAVAILABLE", `Couldn't reach Render: ${error.message}`);
      }
    }
  }

  async function saveRef(instanceId: string, current: Ref, patch: Ref) {
    const next = { ...current, ...patch } as Record<string, string>;
    await db.update(instances).set({ providerResourceRef: next }).where(eq(instances.id, instanceId));
    return next as Ref;
  }

  /** Waits for the service's newest deploy (other than `previousId`) to settle. */
  async function waitForDeploy(client: RenderClient, connectionId: string, serviceId: string, previousId: string | undefined, log: (line: string) => Promise<void>) {
    const deadline = Date.now() + deployTimeoutMs;
    let last = "";
    while (Date.now() < deadline) {
      const deploy = await call(connectionId, () => client.latestDeploy(serviceId));
      if (deploy && deploy.id !== previousId) {
        if (deploy.status !== last) await log(`Render deploy: ${deploy.status}`);
        last = deploy.status;
        if (RENDER_SETTLED.has(deploy.status)) return deploy;
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    throw fatal("RENDER_DEPLOY_TIMEOUT", `Render's deploy did not finish in ${Math.round(deployTimeoutMs / 60_000)} minutes (last: ${last || "not started"}).`);
  }

  function requireLive(status: string) {
    if (status !== "live") throw fatal("RENDER_DEPLOY_FAILED", `Render's deploy ended ${status}. Its logs are on the site page.`);
  }

  /** The public address answers. Render can briefly return 502 right after a deploy goes live. */
  function healthStep<I>(): StepDefinition<I> {
    return {
      key: "health",
      label: "Check the site's public address",
      idempotent: true,
      timeoutMs: 300_000,
      async run(ctx) {
        const { instance, ref } = await context(ctx as StepContext<unknown>);
        const url = `${ref.url}/health`;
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

  const liveStatus = (setupState: string) => (setupState === "gated" ? ("awaiting_setup" as const) : ("running" as const));
  const noInput = (raw: unknown) => z.object({}).strict().parse(raw ?? {});

  const provision = defineOperation<Record<string, never>>({
    type: "render.provision",
    label: "Create site on Render",
    cancellable: false,
    parseInput: noInput,
    onFinish: (event) => markFailed(event),
    steps: [
      {
        key: "service",
        label: "Create the Render service and its disk",
        idempotent: true,
        async run(ctx) {
          const { instance, connection, client, ref, ownerId } = await context(ctx as StepContext<unknown>);
          if (ref.serviceId) return;
          const [project] = await db.select({ slug: projects.slug }).from(projects).where(eq(projects.id, instance.projectId));
          const name = serviceName(project!.slug, instance.id);
          const deployment = buildInstaticDeployment(PROFILE, { version: instance.instaticVersion, secretKey: await secretKey(instance.id), database: { type: "sqlite" } });
          const existing = await call(connection.id, () => client.findService(ownerId, name));
          const service =
            existing ??
            (await call(connection.id, () =>
              client.createService({
                ownerId,
                name,
                imagePath: deployment.config.imageRef,
                env: revealEnvironment(deployment.env),
                plan,
                region,
                healthCheckPath: deployment.config.healthPath,
                disk: { name: "storage", mountPath: deployment.config.mounts[0]!.path, sizeGB: 1 },
              }),
            ));
          await saveRef(instance.id, ref, { serviceId: service.id, ownerId, url: service.url, ...(service.diskId ? { diskId: service.diskId } : {}) });
          const host = new URL(service.url).hostname;
          await db
            .update(instances)
            .set({ hostname: host, publicUrl: service.url, adminUrl: `${service.url}/admin`, runtimeConfigJson: deployment.config })
            .where(eq(instances.id, instance.id));
          await ctx.log(
            `${existing ? "Found" : "Created"} the Render service ${name} (${plan}, ${region}) with a 1 GB disk at ${deployment.config.mounts[0]!.path}, at ${service.url}.`,
          );
        },
      },
      {
        key: "deploy",
        label: "Deploy on Render",
        idempotent: true,
        timeoutMs: deployTimeoutMs + 120_000,
        async run(ctx) {
          const { connection, client, ref } = await context(ctx as StepContext<unknown>);
          // Creating the service started its first deploy.
          const deploy = await waitForDeploy(client, connection.id, ref.serviceId!, undefined, (line) => ctx.log(line));
          requireLive(deploy.status);
        },
      },
      healthStep(),
      {
        key: "record",
        label: "Record the deployment",
        idempotent: true,
        async run(ctx) {
          const { instance } = await context(ctx as StepContext<unknown>);
          await db.update(instances).set({ status: liveStatus(instance.setupState), desiredState: "running" }).where(eq(instances.id, instance.id));
          await ctx.log("Render can't keep a new site private: finish Instatic's setup now.");
        },
      },
    ],
  });

  const redeploySchema = z.object({ version: z.string(), previousStatus: z.string().optional() }).strict();
  const redeploy = defineOperation<z.infer<typeof redeploySchema>>({
    type: "render.redeploy",
    label: "Update",
    cancellable: false,
    parseInput: (raw) => redeploySchema.parse(raw),
    onFinish: async (event) => {
      if (event.status === "succeeded" || !event.instanceId) return;
      if (event.state.serviceTouched === true) return markFailed(event);
      const [operation] = await event.db.select({ input: operations.inputJson }).from(operations).where(eq(operations.id, event.operationId));
      const previous = INSTANCE_STATUSES.find((status) => status === operation?.input.previousStatus);
      await event.db.update(instances).set({ status: previous && previous !== "updating" ? previous : "running" }).where(eq(instances.id, event.instanceId));
    },
    steps: [
      {
        key: "deploy",
        label: "Switch to the new version and deploy",
        idempotent: true,
        timeoutMs: deployTimeoutMs + 120_000,
        async run(ctx) {
          const { instance, connection, client, ref, ownerId } = await context(ctx as StepContext<unknown>);
          const version = normalizeInstaticVersion(ctx.operation.input.version);
          const before = await call(connection.id, () => client.latestDeploy(ref.serviceId!));
          await ctx.checkpoint({ serviceTouched: true });
          await call(connection.id, () => client.setImage(ref.serviceId!, ownerId, instaticImageRef(version)));
          const deployId = await call(connection.id, () => client.deploy(ref.serviceId!));
          await saveRef(instance.id, ref, { deployId });
          await ctx.log(`Render will run Instatic ${version}. Variables, disk and the site key are unchanged.`);
          const deploy = await waitForDeploy(client, connection.id, ref.serviceId!, before?.id, (line) => ctx.log(line));
          requireLive(deploy.status);
        },
      },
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
            .set({ instaticVersion: version, imageRef: instaticImageRef(version), status: liveStatus(instance.setupState) })
            .where(eq(instances.id, instance.id));
          await ctx.log(`Now running Instatic ${version}.`);
        },
      },
    ],
  });

  const restart = defineOperation<Record<string, never>>({
    type: "render.restart",
    label: "Restart site",
    cancellable: false,
    parseInput: noInput,
    onFinish: (event) => markFailed(event),
    steps: [
      {
        key: "restart",
        label: "Restart on Render",
        idempotent: true,
        timeoutMs: deployTimeoutMs + 120_000,
        async run(ctx) {
          const { connection, client, ref } = await context(ctx as StepContext<unknown>);
          const service = await call(connection.id, () => client.getService(ref.serviceId!));
          if (!service) throw fatal("RENDER_NOT_FOUND", "The site's Render service was deleted in Render.");
          if (service.suspended) {
            // Suspended: resuming deploys it again.
            const before = await call(connection.id, () => client.latestDeploy(ref.serviceId!));
            await call(connection.id, () => client.resume(ref.serviceId!));
            await ctx.log("Resumed the suspended service.");
            const deploy = await waitForDeploy(client, connection.id, ref.serviceId!, before?.id, (line) => ctx.log(line));
            requireLive(deploy.status);
            return;
          }
          await call(connection.id, () => client.restart(ref.serviceId!));
          await ctx.log("Restarted the service.");
        },
      },
      healthStep(),
      {
        key: "record",
        label: "Record the status",
        idempotent: true,
        async run(ctx) {
          const { instance } = await context(ctx as StepContext<unknown>);
          await db.update(instances).set({ status: liveStatus(instance.setupState), desiredState: "running" }).where(eq(instances.id, instance.id));
        },
      },
    ],
  });

  const stop = defineOperation<Record<string, never>>({
    type: "render.stop",
    label: "Stop site",
    cancellable: false,
    parseInput: noInput,
    onFinish: (event) => markFailed(event),
    steps: [
      {
        key: "stop",
        label: "Suspend on Render",
        idempotent: true,
        async run(ctx) {
          const { instance, connection, client, ref } = await context(ctx as StepContext<unknown>);
          await call(connection.id, () => client.suspend(ref.serviceId!));
          await db.update(instances).set({ status: "stopped", desiredState: "stopped", health: "unknown" }).where(eq(instances.id, instance.id));
          await ctx.log("The service is suspended. Its disk and data are kept (Render still bills for the disk).");
        },
      },
    ],
  });

  const confirmSetup = defineOperation<Record<string, never>>({
    type: "render.confirm_setup",
    label: "Confirm setup",
    cancellable: false,
    parseInput: noInput,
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
    type: "render.delete",
    label: "Delete site",
    cancellable: false,
    parseInput: (raw) => deleteSchema.parse(raw),
    onFinish: (event) => markFailed(event),
    steps: [
      {
        key: "remove",
        label: "Remove it from Render",
        idempotent: true,
        async run(ctx) {
          const { connection, client, ref } = await context(ctx as StepContext<unknown>);
          if (!ref.serviceId) return;
          const gone = (error: unknown) => {
            // Already gone in Render: that is the goal.
            if (error instanceof StepFailure && error.code === "RENDER_NOT_FOUND") return;
            throw error;
          };
          if (ctx.operation.input.data === "destroy") {
            await call(connection.id, () => client.deleteService(ref.serviceId!)).catch(gone);
            await ctx.log("Deleted the Render service, its disk and its data.");
            return;
          }
          if (ref.adopted === "true" && !ctx.operation.input.stop) {
            await ctx.log("Nothing changed in Render: the site keeps running there, and InstaticKit no longer manages it.");
            return;
          }
          await call(connection.id, () => client.suspend(ref.serviceId!)).catch(gone);
          await ctx.log("Suspended the service. It and its disk stay in your Render account (Render still bills for the disk).");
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
                  ? "The site and its Render service were deleted."
                  : (instance!.providerResourceRef as Ref).adopted === "true" && !ctx.operation.input.stop
                    ? "The site was removed from InstaticKit; it keeps running in Render."
                    : "The site was removed; its Render service was suspended and kept.",
              metadataJson: { instanceId },
            });
          });
        },
      },
    ],
  });

  // ---- Disk snapshots (feasibility doc §25) ----

  // The snapshot is named by when Render took it: its key changes on every listing, so the
  // step looks up a fresh one right before restoring (also on a retry).
  const restoreSchema = z.object({ snapshotCreatedAt: z.string().min(1).max(64), previousStatus: z.string().optional() }).strict();
  const restoreSnapshot = defineOperation<z.infer<typeof restoreSchema>>({
    type: "render.restore_snapshot",
    label: "Restore snapshot",
    cancellable: false,
    parseInput: (raw) => restoreSchema.parse(raw),
    async onFinish(event) {
      if (event.status === "succeeded" || !event.instanceId) return;
      if (event.state.restoreStarted === true) return markFailed(event);
      // Render never started the restore: the site is as it was.
      const [operation] = await event.db.select({ input: operations.inputJson }).from(operations).where(eq(operations.id, event.operationId));
      const previous = (operation?.input as { previousStatus?: string } | undefined)?.previousStatus;
      const status = (INSTANCE_STATUSES as readonly string[]).includes(previous ?? "") ? (previous as (typeof INSTANCE_STATUSES)[number]) : "running";
      await event.db.update(instances).set({ status }).where(eq(instances.id, event.instanceId));
    },
    steps: [
      {
        key: "restore",
        label: "Restore Render's disk snapshot",
        idempotent: false,
        timeoutMs: deployTimeoutMs + 120_000,
        async run(ctx) {
          const { connection, client, ref } = await context(ctx as StepContext<unknown>);
          if (!ref.diskId) throw fatal("RENDER_NO_DISK", "This site has no Render disk recorded.");
          const wanted = Date.parse(ctx.operation.input.snapshotCreatedAt);
          const snapshot = (await call(connection.id, () => client.listSnapshots(ref.diskId!))).find((item) => Date.parse(item.createdAt) === wanted);
          if (!snapshot) throw fatal("RENDER_NOT_FOUND", "Render no longer has that snapshot. Snapshots are kept for 7 days.");
          const startedAt = new Date();
          try {
            await call(connection.id, () => client.restoreSnapshot(ref.diskId!, snapshot.key));
          } catch (error) {
            // A clear refusal means the disk wasn't touched; anything else (a timeout) may have started the restore.
            const refused = error instanceof StepFailure && ["RENDER_NOT_FOUND", "RENDER_REJECTED", "RENDER_REFUSED", "RENDER_AUTH_FAILED"].includes(error.code);
            if (!refused) await ctx.checkpoint({ restoreStarted: true });
            throw error;
          }
          await ctx.checkpoint({ restoreStarted: true });
          await ctx.log("Render is restoring the snapshot and restarting the site on it.");
          // A restore makes no deploy; Render records an event when the disk is restored.
          const deadline = Date.now() + deployTimeoutMs;
          while (!(await call(connection.id, () => client.snapshotRestoredAt(ref.serviceId!, snapshot.createdAt, startedAt)))) {
            if (Date.now() > deadline) throw fatal("RENDER_RESTORE_TIMEOUT", `Render didn't report the restore within ${Math.round(deployTimeoutMs / 60_000)} minutes.`);
            await new Promise((resolve) => setTimeout(resolve, pollMs));
          }
          // Render restarts the site a few seconds after that event, and records nothing when it
          // does. Wait to see the old instance go away (or a grace period), so the health check
          // that follows reaches the restarted site, not the one still serving the old disk.
          const url = `${ref.url}/health`;
          const graceUntil = Date.now() + restartGraceMs;
          let restarted = false;
          while (Date.now() < graceUntil) {
            const response = await siteFetch(url).catch(() => null);
            if (!response || response.status !== 200) {
              restarted = true;
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, 2_000)));
          }
          await ctx.log(restarted ? "Render restored the disk and is restarting the site." : "Render restored the disk; checking the site comes back.");
        },
      },
      healthStep(),
      {
        key: "record",
        label: "Record the status",
        idempotent: true,
        async run(ctx) {
          const { instance } = await context(ctx as StepContext<unknown>);
          await db.update(instances).set({ status: liveStatus(instance.setupState), desiredState: "running" }).where(eq(instances.id, instance.id));
          await ctx.log("The site runs on the restored disk.");
        },
      },
    ],
  });

  // ---- Custom domains (feasibility doc §25) ----

  /** Every address the site answers on goes in PUBLIC_ORIGIN; with none of its own, Render's address is used. */
  async function applyOrigins(ctx: StepContext<unknown>) {
    const { instance, connection, client, ref } = await context(ctx);
    const addresses = await siteAddresses(db, instance as typeof instance & { hostname: string });
    if (addresses.aliases.length === 0) {
      await call(connection.id, () => client.deleteEnvVar(ref.serviceId!, "PUBLIC_ORIGIN"));
      await ctx.log("No custom domains: Instatic uses Render's own address.");
    } else {
      await call(connection.id, () => client.setEnvVar(ref.serviceId!, "PUBLIC_ORIGIN", addresses.origins.join(",")));
      await ctx.log(`Instatic accepts ${addresses.origins.join(", ")}.`);
    }
  }

  function originsAndDeploySteps<I>(skipUnless?: (state: Record<string, unknown>) => boolean): StepDefinition<I>[] {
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
        key: "deploy",
        label: "Deploy on Render",
        idempotent: true,
        timeoutMs: deployTimeoutMs + 120_000,
        async run(ctx) {
          if (skipUnless && !skipUnless(ctx.state)) return;
          const { instance, connection, client, ref } = await context(ctx as StepContext<unknown>);
          const before = await call(connection.id, () => client.latestDeploy(ref.serviceId!));
          await ctx.checkpoint({ serviceTouched: true });
          const deployId = await call(connection.id, () => client.deploy(ref.serviceId!));
          await saveRef(instance.id, ref, { deployId });
          const deploy = await waitForDeploy(client, connection.id, ref.serviceId!, before?.id, (line) => ctx.log(line));
          requireLive(deploy.status);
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

  const RENDER_DNS =
    "Point it at the site: a CNAME to its onrender.com address; for a root domain, an ALIAS/ANAME to that address, or else an A record to 216.24.57.1. Remove any AAAA records. With Cloudflare, use a CNAME (DNS only).";

  const domainInput = z.object({ domainId: z.uuid() }).strict();
  const addDomain = defineOperation<z.infer<typeof domainInput>>({
    type: "render.add_domain",
    label: "Add domain",
    cancellable: false,
    parseInput: (raw) => domainInput.parse(raw),
    onFinish: (event) => finishDomain(event),
    steps: [
      {
        key: "verify",
        label: "Add the domain at Render and check its DNS",
        idempotent: true,
        async run(ctx) {
          const step = ctx as StepContext<unknown>;
          const { connection, client, ref } = await context(step);
          const domain = await domainOf(step, ctx.operation.input.domainId);
          const existing = await call(connection.id, () => client.getCustomDomain(ref.serviceId!, domain.hostname));
          if (!existing) await call(connection.id, () => client.addCustomDomain(ref.serviceId!, domain.hostname));
          const verified = await call(connection.id, () => client.verifyCustomDomain(ref.serviceId!, domain.hostname));
          // "Check again" on a live domain only re-checks it: its address is in PUBLIC_ORIGIN already.
          const alreadyLive = domain.status === "active";
          await db.update(domains).set({ lastCheckedAt: new Date(), errorMessage: verified ? null : `Render can't verify ${domain.hostname} yet. ${RENDER_DNS}` }).where(eq(domains.id, domain.id));
          if (!verified && alreadyLive) {
            await ctx.log(`Render can no longer verify ${domain.hostname}. ${RENDER_DNS}`, "stderr");
            return { verified: false, alreadyLive };
          }
          if (!verified) {
            // Not an error: the domain waits for DNS, and "Check again" asks Render again. Nothing is deployed.
            await db.update(domains).set({ status: "pending_dns" }).where(eq(domains.id, domain.id));
            await ctx.log(`Render can't verify ${domain.hostname} yet. ${RENDER_DNS}`, "stderr");
            return { verified: false };
          }
          await ctx.log(`Render verified ${domain.hostname}.`);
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
          // Render issues the certificate itself after verifying; wait a bounded time for HTTPS to work.
          let trusted = false;
          const deadline = Date.now() + 300_000;
          while (Date.now() < deadline && !trusted) {
            const response = await siteFetch(`https://${domain.hostname}/health`).catch(() => null);
            trusted = response?.status === 200;
            if (!trusted) await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, 5_000)));
          }
          await db
            .update(domains)
            .set({
              status: "active",
              activatedAt: new Date(),
              certificateState: trusted ? "trusted" : "pending",
              certificateIssuer: trusted ? "Render" : null,
              errorMessage: trusted ? null : "Render hasn't finished issuing the HTTPS certificate yet. Check again in a few minutes.",
            })
            .where(eq(domains.id, domain.id));
          const addresses = await siteAddresses(db, instance as typeof instance & { hostname: string });
          await db.update(instances).set(siteUrls(addresses.primary)).where(eq(instances.id, instance.id));
          await ctx.log(trusted ? `${domain.hostname} answers over HTTPS.` : `${domain.hostname} is routed; its certificate is still being issued.`);
        },
      },
    ],
  });

  const removeDomain = defineOperation<z.infer<typeof domainInput>>({
    type: "render.remove_domain",
    label: "Remove domain",
    cancellable: false,
    parseInput: (raw) => domainInput.parse(raw),
    onFinish: (event) => finishDomain(event),
    steps: [
      {
        key: "remove",
        label: "Remove the domain at Render",
        idempotent: true,
        async run(ctx) {
          const step = ctx as StepContext<unknown>;
          const { connection, client, ref } = await context(step);
          const domain = await domainOf(step, ctx.operation.input.domainId);
          await call(connection.id, () => client.deleteCustomDomain(ref.serviceId!, domain.hostname));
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
          const step = ctx as StepContext<unknown>;
          const { instance } = await context(step);
          await db.update(domains).set({ status: "removed", isPrimary: false }).where(eq(domains.id, ctx.operation.input.domainId));
          const addresses = await siteAddresses(db, instance as typeof instance & { hostname: string });
          await db.update(instances).set(siteUrls(addresses.primary)).where(eq(instances.id, instance.id));
          await ctx.log("The domain was removed from the site.");
        },
      },
    ],
  });

  const applyPrimary = defineOperation<Record<string, never>>({
    type: "render.apply_primary_domain",
    label: "Change primary address",
    cancellable: false,
    parseInput: noInput,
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
          const addresses = await siteAddresses(db, instance as typeof instance & { hostname: string });
          await db.update(instances).set(siteUrls(addresses.primary)).where(eq(instances.id, instance.id));
        },
      },
    ],
  });

  // ---- Bringing in an existing site (feasibility doc §30) ----

  const adopt = defineOperation<Record<string, never>>({
    type: "render.adopt",
    label: "Bring in site",
    cancellable: false,
    parseInput: noInput,
    onFinish: async (event) => {
      if (event.status === "succeeded" || !event.instanceId) return;
      await event.db.update(instances).set({ status: "running" }).where(eq(instances.id, event.instanceId));
    },
    steps: [
      adoptCheckStep({
        db,
        siteFetch,
        pause: () => new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, 5_000))),
        instanceOf: async (ctx) => (await context(ctx)).instance,
        stoppedAtProvider: async (ctx) => {
          const { connection, client, ref } = await context(ctx);
          const service = await call(connection.id, () => client.getService(ref.serviceId!));
          return service?.suspended === true;
        },
        provider: "Render",
        withinMs: deps.adoptCheckMs,
      }),
    ],
  });

  return [provision, redeploy, restart, stop, confirmSetup, remove, restoreSnapshot, addDomain, removeDomain, applyPrimary, adopt];
}
