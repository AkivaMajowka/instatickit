import type { CommandPayload, CommandResult, ProbeResult } from "@instatickit/agent-protocol";
import { backups, domains, hosts, instanceSecrets, instanceStorage, instances, operations, projects, type Db } from "@instatickit/db";
import { buildInstaticDeployment, deploymentMounts, instaticImageRef, normalizeInstaticVersion, type StorageMount } from "@instatickit/instatic";
import { defineOperation, fatal, type FinishEvent, type StepContext, type StepDefinition } from "@instatickit/operations";
import { SecretValue, encryptionContext, type SecretBox } from "@instatickit/security";
import { INSTANCE_STATUSES, type InstanceStatus } from "@instatickit/shared";
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { runAgentCommand, stepTimeout } from "./agent-command";
import { backupHandlers } from "./backups";
import { domainHandlers } from "./domains";

export type TlsSettings = CommandPayload<"ensure_edge_proxy">["tls"];

export type InstanceHandlerDeps = {
  db: Db;
  secretBox: SecretBox;
  /** How the edge proxy obtains certificates. `internal` is for tests and private networks. */
  edgeTls: TlsSettings;
  /** How long to wait for a new container to become healthy. */
  healthWaitMs?: number;
  /** How long adding a domain waits for a trusted certificate. */
  certificateWaitMs?: number;
};

/**
 * Every address a site answers on, primary first. Custom domains count while
 * being added and once live; one being removed no longer does.
 */
export async function siteAddresses(db: Db, instance: InstanceRow & { hostname: string }) {
  const rows = await db
    .select({ hostname: domains.hostname, isPrimary: domains.isPrimary })
    .from(domains)
    .where(and(eq(domains.instanceId, instance.id), inArray(domains.status, ["activating", "active"])));
  const aliases = rows.map((row) => row.hostname).sort();
  const primary = rows.find((row) => row.isPrimary)?.hostname ?? instance.hostname;
  const all = [primary, ...[instance.hostname, ...aliases].filter((hostname) => hostname !== primary)];
  return { primary, aliases, origins: all.map((hostname) => `https://${hostname}`) };
}

export const siteUrls = (primary: string) => ({ publicUrl: `https://${primary}`, adminUrl: `https://${primary}/admin` });

/** The edge route for a site: its hostname, its custom domains, and the gate while unclaimed. */
export async function routeRequest(db: Db, instance: InstanceRow & { hostname: string }): Promise<CommandPayload<"set_instance_route">> {
  const { aliases } = await siteAddresses(db, instance);
  return {
    instanceId: instance.id,
    hostname: instance.hostname,
    aliases,
    port: 3001,
    gate: instance.setupState === "gated" ? { secret: "CLAIM_TOKEN" } : null,
  };
}

export type InstanceRow = typeof instances.$inferSelect;

export async function loadInstance(db: Db, ctx: StepContext<unknown>): Promise<InstanceRow & { hostname: string }> {
  const instanceId = ctx.operation.instanceId;
  if (!instanceId) throw fatal("NO_INSTANCE", "This operation is not attached to an instance.");
  const [instance] = await db.select().from(instances).where(eq(instances.id, instanceId));
  if (!instance) throw fatal("INSTANCE_NOT_FOUND", "The instance no longer exists.");
  if (!instance.hostname) throw fatal("NO_HOSTNAME", "The instance has no hostname.");
  if (instance.providerId !== "docker" || instance.deploymentProfile !== "docker-vps-v1") {
    throw fatal("WRONG_PROVIDER", "This operation only handles Docker-hosted instances.");
  }
  return instance as InstanceRow & { hostname: string };
}

async function loadSecret(db: Db, box: SecretBox, instanceId: string, name: string): Promise<SecretValue> {
  const [row] = await db
    .select()
    .from(instanceSecrets)
    .where(and(eq(instanceSecrets.instanceId, instanceId), eq(instanceSecrets.secretName, name)));
  if (!row) throw fatal("SECRET_MISSING", `The instance has no ${name}.`);
  return new SecretValue(box.open({ value: row.encryptedValue, keyVersion: row.keyVersion }, encryptionContext.instanceSecret(instanceId, name)));
}

/**
 * A Postgres site's database: the agent runs it as `instatickit-<id>-db` on the site's own network,
 * with the user and database name fixed on the agent's side. The password is generated
 * here once, encrypted like the site's other secrets, and delivered to the agent at claim
 * time; the site gets the matching DATABASE_URL the same way.
 */
const POSTGRES_ROLE = "postgres" as const;
const POSTGRES_MOUNT_PATH = "/var/lib/postgresql/data";

async function ensureDatabaseSecrets(db: Db, box: SecretBox, instance: InstanceRow) {
  const [existing] = await db
    .select({ id: instanceSecrets.id })
    .from(instanceSecrets)
    .where(and(eq(instanceSecrets.instanceId, instance.id), eq(instanceSecrets.secretName, "POSTGRES_PASSWORD")));
  if (existing) return;
  // Hex, so it needs no escaping in the URL.
  const password = randomBytes(24).toString("hex");
  const url = `postgres://instatic:${password}@instatickit-${instance.id}-db:5432/instatic`;
  const row = (name: string, value: string) => {
    const sealed = box.seal(value, encryptionContext.instanceSecret(instance.id, name));
    return {
      workspaceId: instance.workspaceId,
      instanceId: instance.id,
      secretName: name,
      encryptedValue: sealed.value,
      keyVersion: sealed.keyVersion,
      fingerprint: createHash("sha256").update(value).digest("hex").slice(0, 16),
    };
  };
  await db.transaction(async (tx) => {
    await tx
      .insert(instanceSecrets)
      .values([row("POSTGRES_PASSWORD", password), row("DATABASE_URL", url)])
      .onConflictDoNothing({ target: [instanceSecrets.instanceId, instanceSecrets.secretName] });
  });
}

/** The site's storage roles: the profile's volumes, plus the database's own for Postgres sites. */
function storageRoles(instance: InstanceRow, mounts: readonly StorageMount[]): StorageMount[] {
  return instance.databaseType === "postgres" ? [...mounts, { role: POSTGRES_ROLE, path: POSTGRES_MOUNT_PATH }] : [...mounts];
}

export async function setInstance(db: Db, instanceId: string, values: Partial<typeof instances.$inferInsert>) {
  await db.update(instances).set(values).where(eq(instances.id, instanceId));
}

/**
 * The container request for an instance, from the Docker deployment profile.
 * The encryption key travels as a reference that only the claiming agent can
 * resolve; it is never part of the stored command.
 */
async function containerRequest(
  deps: InstanceHandlerDeps,
  instance: InstanceRow & { hostname: string },
  version: string,
  digestRef: string,
  subnet: string,
) {
  const secretKey = await loadSecret(deps.db, deps.secretBox, instance.id, "INSTATIC_SECRET_KEY");
  const deployment = buildInstaticDeployment("docker-vps-v1", {
    version,
    secretKey,
    database:
      instance.databaseType === "postgres"
        ? { type: "postgres", url: await loadSecret(deps.db, deps.secretBox, instance.id, "DATABASE_URL") }
        : { type: "sqlite" },
    // Instatic rejects logins and edits from origins it doesn't know, so every address is listed, primary first.
    publicOrigins: (await siteAddresses(deps.db, instance)).origins,
    // The instance's own network: the edge proxy is the only other member.
    trustedProxyCidrs: [subnet],
  });

  const env: Record<string, string | { secret: "INSTATIC_SECRET_KEY" | "DATABASE_URL" }> = {};
  for (const [key, value] of Object.entries(deployment.env)) {
    if (key === "INSTATIC_SECRET_KEY") env[key] = { secret: "INSTATIC_SECRET_KEY" };
    // A Postgres URL carries the password, so it travels as a reference too.
    else if (key === "DATABASE_URL" && instance.databaseType === "postgres") env[key] = { secret: "DATABASE_URL" };
    // The only other wrapped value is the SQLite path, which is not secret.
    else env[key] = value instanceof SecretValue ? value.reveal() : value;
  }

  const payload: CommandPayload<"ensure_instance_container"> = {
    instanceId: instance.id,
    imageRef: digestRef,
    port: deployment.config.port,
    mounts: deployment.config.mounts.map((mount) => ({
      role: mount.role,
      path: mount.path as CommandPayload<"ensure_instance_container">["mounts"][number]["path"],
    })),
    env,
    memoryLimitMb: 1024,
    cpuLimit: 2,
  };
  return { payload, config: deployment.config };
}

function describeProbe(probe: ProbeResult): string {
  const container = probe.container.exists
    ? `container ${probe.container.running ? "running" : "not running"}, health ${probe.container.health}, ${probe.container.restartCount} restarts`
    : "container missing";
  const routed = probe.routed.ok ? "reachable through the edge proxy" : `edge proxy check failed (${probe.routed.status ?? probe.routed.error})`;
  return `${container}; ${routed}`;
}

/** Status after a healthy deployment: unclaimed sites wait for their owner. */
export function liveStatus(instance: InstanceRow): InstanceStatus {
  return instance.setupState === "gated" ? "awaiting_setup" : "running";
}

const noInput = (raw: unknown) => z.object({}).strict().parse(raw ?? {});

// ---- Reusable steps -------------------------------------------------------

function preflightStep<I>(deps: InstanceHandlerDeps, version: (input: I, instance: InstanceRow) => string): StepDefinition<I> {
  return {
    key: "preflight",
    label: "Check the host",
    idempotent: true,
    timeoutMs: stepTimeout("preflight"),
    async run(ctx) {
      const instance = await loadInstance(deps.db, ctx as StepContext<unknown>);
      const imageRef = instaticImageRef(version(ctx.operation.input, instance));
      const report = await runAgentCommand(deps.db, ctx as StepContext<unknown>, "preflight", "preflight", { imageRef });
      await deps.db
        .update(hosts)
        .set({ lastPreflightJson: report, lastPreflightAt: sql`now()`, architecture: report.facts.architecture })
        .where(eq(hosts.id, ctx.operation.hostId!));
      if (!report.ok) {
        const failures = report.checks.filter((check) => check.status === "fail").map((check) => check.message);
        throw fatal("PREFLIGHT_FAILED", failures.join(" "));
      }
    },
  };
}

function pullStep<I>(deps: InstanceHandlerDeps, version: (input: I, instance: InstanceRow) => string): StepDefinition<I> {
  return {
    key: "pull_image",
    label: "Pull the Instatic image",
    idempotent: true,
    timeoutMs: stepTimeout("pull_image"),
    async run(ctx) {
      const instance = await loadInstance(deps.db, ctx as StepContext<unknown>);
      const imageRef = instaticImageRef(version(ctx.operation.input, instance));
      const pulled = await runAgentCommand(deps.db, ctx as StepContext<unknown>, "pull_image", "pull_image", { imageRef });
      await ctx.log(`Pulled ${imageRef} as ${pulled.digestRef}`);
      return { imageRef, digestRef: pulled.digestRef };
    },
  };
}

export function networkStep<I>(deps: InstanceHandlerDeps): StepDefinition<I> {
  return {
    key: "network",
    label: "Create the private network",
    idempotent: true,
    timeoutMs: stepTimeout("ensure_instance_network"),
    async run(ctx) {
      const instanceId = ctx.operation.instanceId!;
      const network = await runAgentCommand(deps.db, ctx as StepContext<unknown>, "network", "ensure_instance_network", { instanceId });
      return { subnet: network.subnet };
    },
  };
}

/** Postgres sites: creates or starts the database container and waits until it accepts connections. */
export function databaseStep<I>(deps: InstanceHandlerDeps): StepDefinition<I> {
  return {
    key: "database",
    label: "Start the database",
    idempotent: true,
    timeoutMs: stepTimeout("ensure_instance_database"),
    async run(ctx) {
      const instance = await loadInstance(deps.db, ctx as StepContext<unknown>);
      if (instance.databaseType !== "postgres") {
        await ctx.log("SQLite: the database lives on the site's data volume.");
        return;
      }
      await ensureDatabaseSecrets(deps.db, deps.secretBox, instance);
      const result = await runAgentCommand(deps.db, ctx as StepContext<unknown>, "database", "ensure_instance_database", {
        instanceId: instance.id,
        password: { secret: "POSTGRES_PASSWORD" },
      });
      await ctx.log(`Database ${result.containerName} (${result.image}): ${result.action}, accepting connections.`);
    },
  };
}

export function containerStep<I>(deps: InstanceHandlerDeps, version: (input: I, instance: InstanceRow) => string): StepDefinition<I> {
  return {
    key: "container",
    label: "Start the Instatic container",
    idempotent: true,
    timeoutMs: stepTimeout("ensure_instance_container"),
    async run(ctx) {
      const instance = await loadInstance(deps.db, ctx as StepContext<unknown>);
      // Recorded before anything changes: from here on the running container may be replaced.
      await ctx.checkpoint({ containerTouched: true });
      const { payload, config } = await containerRequest(
        deps,
        instance,
        version(ctx.operation.input, instance),
        String(ctx.state.digestRef),
        String(ctx.state.subnet),
      );
      const result = await runAgentCommand(deps.db, ctx as StepContext<unknown>, "container", "ensure_instance_container", payload);
      await setInstance(deps.db, instance.id, { runtimeConfigJson: config });
      await ctx.log(`Container ${result.containerName}: ${result.action}`);
      return { containerAction: result.action };
    },
  };
}

export function healthStep<I>(deps: InstanceHandlerDeps): StepDefinition<I> {
  const waitMs = deps.healthWaitMs ?? 240_000;
  return {
    key: "wait_healthy",
    label: "Wait until the site is healthy",
    idempotent: true,
    timeoutMs: waitMs + 120_000,
    async run(ctx) {
      const instance = await loadInstance(deps.db, ctx as StepContext<unknown>);
      const probe = await runAgentCommand(deps.db, ctx as StepContext<unknown>, "wait_healthy", "probe_instance", {
        instanceId: instance.id,
        hostname: instance.hostname,
        waitUntilHealthyMs: waitMs,
      });
      await setInstance(deps.db, instance.id, {
        lastHealthCheckAt: new Date(),
        health: probe.healthy ? "healthy" : "unhealthy",
      });
      if (!probe.healthy) throw fatal("INSTANCE_UNHEALTHY", `The site did not become healthy: ${describeProbe(probe)}.`);
      await ctx.log(`Healthy: ${describeProbe(probe)}`);
    },
  };
}

export async function markFailed(db: Db, event: FinishEvent) {
  if (event.status === "succeeded" || !event.instanceId) return;
  await db.update(instances).set({ status: "failed", health: "unknown" }).where(eq(instances.id, event.instanceId));
}

/**
 * An update that failed before reaching the container (preflight, pull) left
 * the old container serving, so the site is not failed: it goes back to the
 * status it had. Past that point the container may have been replaced, so a
 * failure means the site really is in doubt.
 */
async function finishRedeploy(db: Db, event: FinishEvent) {
  if (event.status === "succeeded" || !event.instanceId) return;
  if (event.state.containerTouched === true) return markFailed(db, event);
  const [operation] = await db.select({ input: operations.inputJson }).from(operations).where(eq(operations.id, event.operationId));
  const previous = INSTANCE_STATUSES.find((status) => status === operation?.input.previousStatus);
  const [instance] = await db.select().from(instances).where(eq(instances.id, event.instanceId));
  if (instance) await setInstance(db, instance.id, { status: previous && previous !== "updating" ? previous : liveStatus(instance) });
}

/**
 * The agent checks its policy before touching anything, so a delete it refused
 * changed nothing: the site goes back to the status it had. Any other failure
 * may have removed part of the site, so it really is in doubt.
 */
async function finishDelete(db: Db, event: FinishEvent) {
  if (event.status === "succeeded" || !event.instanceId) return;
  if (event.errorCode !== "POLICY_VIOLATION") return markFailed(db, event);
  const [operation] = await db.select({ input: operations.inputJson }).from(operations).where(eq(operations.id, event.operationId));
  const previous = INSTANCE_STATUSES.find((status) => status === operation?.input.previousStatus);
  const [instance] = await db.select().from(instances).where(eq(instances.id, event.instanceId));
  if (instance) await setInstance(db, instance.id, { status: previous && previous !== "deleting" ? previous : liveStatus(instance) });
}

// ---- Operations -----------------------------------------------------------

export function instanceHandlers(deps: InstanceHandlerDeps) {
  const { db } = deps;
  const currentVersion = (_input: unknown, instance: InstanceRow) => instance.instaticVersion;

  const provision = defineOperation<Record<string, never>>({
    type: "instance.provision",
    label: "Create site",
    // Stopping half-way would leave resources behind; let it finish or fail.
    cancellable: false,
    parseInput: noInput,
    onFinish: (event) => markFailed(event.db, event),
    steps: [
      preflightStep(deps, currentVersion),
      {
        key: "edge_proxy",
        label: "Prepare the edge proxy",
        idempotent: true,
        timeoutMs: stepTimeout("ensure_edge_proxy"),
        async run(ctx) {
          await runAgentCommand(db, ctx as StepContext<unknown>, "edge_proxy", "ensure_edge_proxy", { tls: deps.edgeTls });
          await db.update(hosts).set({ edgeProxyState: "running" }).where(eq(hosts.id, ctx.operation.hostId!));
        },
      },
      pullStep(deps, currentVersion),
      networkStep(deps),
      {
        key: "volumes",
        label: "Create persistent storage",
        idempotent: true,
        timeoutMs: stepTimeout("ensure_instance_volumes"),
        async run(ctx) {
          const instance = await loadInstance(db, ctx as StepContext<unknown>);
          const mounts = storageRoles(instance, deploymentMounts("docker-vps-v1", instance.databaseType));
          const result: CommandResult<"ensure_instance_volumes"> = await runAgentCommand(db, ctx as StepContext<unknown>, "volumes", "ensure_instance_volumes", {
            instanceId: instance.id,
            roles: mounts.map((mount) => mount.role),
          });
          for (const volume of result.volumes) {
            const mountPath = mounts.find((mount) => mount.role === volume.role)!.path;
            await db
              .insert(instanceStorage)
              .values({ workspaceId: instance.workspaceId, instanceId: instance.id, role: volume.role, providerRef: volume.name, mountPath })
              .onConflictDoNothing({ target: [instanceStorage.instanceId, instanceStorage.role] });
          }
        },
      },
      databaseStep(deps),
      containerStep(deps, currentVersion),
      {
        key: "route",
        label: "Route the hostname",
        idempotent: true,
        timeoutMs: stepTimeout("set_instance_route"),
        async run(ctx) {
          const instance = await loadInstance(db, ctx as StepContext<unknown>);
          await runAgentCommand(db, ctx as StepContext<unknown>, "route", "set_instance_route", await routeRequest(db, instance));
          if (instance.setupState === "gated") await ctx.log("The site is gated until its owner finishes Instatic's setup.");
        },
      },
      healthStep(deps),
      {
        key: "record",
        label: "Record the deployment",
        idempotent: true,
        async run(ctx) {
          const instance = await loadInstance(db, ctx as StepContext<unknown>);
          await setInstance(db, instance.id, {
            status: liveStatus(instance),
            health: "healthy",
            imageDigest: String(ctx.state.digestRef),
            ...siteUrls((await siteAddresses(db, instance)).primary),
            lastHealthyAt: new Date(),
          });
        },
      },
    ],
  });

  const redeploySchema = z
    .object({
      version: z.string().min(1).max(40),
      /** Status before the update, restored if it fails without touching the container. */
      previousStatus: z.enum(INSTANCE_STATUSES).optional(),
    })
    .strict();
  const targetVersion = (input: { version: string }) => normalizeInstaticVersion(input.version);
  const redeploy = defineOperation<{ version: string }>({
    type: "instance.redeploy",
    label: "Update site",
    cancellable: true,
    parseInput: (raw) => redeploySchema.parse(raw),
    onFinish: (event) => finishRedeploy(event.db, event),
    steps: [
      preflightStep(deps, targetVersion),
      pullStep(deps, targetVersion),
      networkStep(deps),
      databaseStep(deps),
      containerStep(deps, targetVersion),
      healthStep(deps),
      {
        key: "record",
        label: "Record the new version",
        idempotent: true,
        async run(ctx) {
          const instance = await loadInstance(db, ctx as StepContext<unknown>);
          const version = targetVersion(ctx.operation.input);
          await setInstance(db, instance.id, {
            status: liveStatus(instance),
            health: "healthy",
            instaticVersion: version,
            imageRef: instaticImageRef(version),
            previousImageDigest: instance.imageDigest === String(ctx.state.digestRef) ? instance.previousImageDigest : instance.imageDigest,
            imageDigest: String(ctx.state.digestRef),
            lastHealthyAt: new Date(),
          });
          await ctx.log(`Now running Instatic ${version}. Data and the instance key were kept.`);
        },
      },
    ],
  });

  const restart = defineOperation<Record<string, never>>({
    type: "instance.restart",
    label: "Restart site",
    cancellable: true,
    parseInput: noInput,
    onFinish: (event) => markFailed(event.db, event),
    steps: [
      {
        key: "restart",
        label: "Restart the container",
        idempotent: true,
        timeoutMs: stepTimeout("restart_instance"),
        async run(ctx) {
          await runAgentCommand(db, ctx as StepContext<unknown>, "restart", "restart_instance", { instanceId: ctx.operation.instanceId! });
        },
      },
      healthStep(deps),
      {
        key: "record",
        label: "Record the status",
        idempotent: true,
        async run(ctx) {
          const instance = await loadInstance(db, ctx as StepContext<unknown>);
          await setInstance(db, instance.id, {
            status: liveStatus(instance),
            desiredState: "running",
            health: "healthy",
            lastHealthyAt: new Date(),
          });
        },
      },
    ],
  });

  const stop = defineOperation<Record<string, never>>({
    type: "instance.stop",
    label: "Stop site",
    cancellable: false,
    parseInput: noInput,
    onFinish: (event) => markFailed(event.db, event),
    steps: [
      {
        key: "stop",
        label: "Stop the container",
        idempotent: true,
        timeoutMs: stepTimeout("stop_instance"),
        async run(ctx) {
          await runAgentCommand(db, ctx as StepContext<unknown>, "stop", "stop_instance", { instanceId: ctx.operation.instanceId! });
          await setInstance(db, ctx.operation.instanceId!, { status: "stopped", desiredState: "stopped", health: "unknown" });
        },
      },
    ],
  });

  const releaseGate = defineOperation<Record<string, never>>({
    type: "instance.release_gate",
    label: "Open site to visitors",
    cancellable: false,
    parseInput: noInput,
    steps: [
      {
        key: "route",
        label: "Remove the setup gate",
        idempotent: true,
        timeoutMs: stepTimeout("set_instance_route"),
        async run(ctx) {
          const instance = await loadInstance(db, ctx as StepContext<unknown>);
          await runAgentCommand(db, ctx as StepContext<unknown>, "route", "set_instance_route", {
            ...(await routeRequest(db, instance)),
            gate: null,
          });
          await setInstance(db, instance.id, {
            setupState: "acknowledged",
            ...(instance.status === "awaiting_setup" ? { status: "running" as const } : {}),
          });
          await ctx.log("The site is now open to visitors.");
        },
      },
    ],
  });

  const deleteSchema = z.object({ data: z.enum(["retain", "destroy"]), previousStatus: z.string().optional() }).strict();
  const remove = defineOperation<z.infer<typeof deleteSchema>>({
    type: "instance.delete",
    label: "Delete site",
    cancellable: false,
    parseInput: (raw) => deleteSchema.parse(raw),
    onFinish: (event) => finishDelete(event.db, event),
    steps: [
      {
        key: "remove",
        label: "Remove the deployment",
        idempotent: true,
        timeoutMs: stepTimeout("remove_instance"),
        async run(ctx) {
          const instanceId = ctx.operation.instanceId!;
          // A server removed from InstaticKit can't be reached any more: the site is only
          // forgotten here, and whatever is left on that server stays there.
          const [host] = ctx.operation.hostId ? await db.select().from(hosts).where(eq(hosts.id, ctx.operation.hostId)) : [];
          if (!host || host.status === "revoked") {
            if (ctx.operation.input.data === "destroy") {
              throw fatal("HOST_REVOKED", "The site's server was removed from InstaticKit, so its data can't be deleted from here. Delete the site and keep its data instead.");
            }
            await db.update(instanceStorage).set({ state: "retained", retainedAt: new Date() }).where(eq(instanceStorage.instanceId, instanceId));
            await ctx.log(`${host?.name ?? "The site's server"} was removed from InstaticKit, so nothing was changed on it. Anything of the site's still there stays until removed on the server.`);
            return { destroyed: false };
          }
          const result = await runAgentCommand(db, ctx as StepContext<unknown>, "remove", "remove_instance", {
            instanceId,
            data: ctx.operation.input.data,
          });
          for (const volume of result.volumes) {
            await db
              .update(instanceStorage)
              .set(
                volume.action === "destroyed"
                  ? { state: "deleted" as const }
                  : { state: "retained" as const, retainedAt: new Date() },
              )
              .where(and(eq(instanceStorage.instanceId, instanceId), eq(instanceStorage.providerRef, volume.name)));
            await ctx.log(`Volume ${volume.name}: ${volume.action}`);
          }
          return { destroyed: result.volumes.some((volume) => volume.action === "destroyed") };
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
            // Its domains go with it, freeing the hostnames.
            await tx.update(domains).set({ status: "removed", isPrimary: false }).where(and(eq(domains.instanceId, instanceId), ne(domains.status, "removed")));
            if (ctx.state.destroyed === true) {
              // The backups volume went with the data.
              await tx.update(backups).set({ status: "deleted" }).where(and(eq(backups.instanceId, instanceId), ne(backups.status, "deleted")));
              // With the data gone the key protects nothing; the write-once guard is lifted for this transaction only.
              await tx.execute(sql`select set_config('instatickit.allow_instance_key_change', 'on', true)`);
              await tx.delete(instanceSecrets).where(eq(instanceSecrets.instanceId, instanceId));
            }
            const [remaining] = await tx
              .select({ id: instances.id })
              .from(instances)
              .where(and(eq(instances.projectId, instance!.projectId), ne(instances.desiredState, "deleted")))
              .limit(1);
            if (!remaining) {
              await tx
                .update(projects)
                .set({ deletedAt: new Date() })
                .where(and(eq(projects.id, instance!.projectId), isNull(projects.deletedAt)));
            }
          });
          await ctx.log(
            ctx.state.destroyed === true
              ? "The site and its data were deleted."
              : "The site was removed. Its volumes and encryption key were kept so it can be restored.",
          );
        },
      },
    ],
  });

  return [provision, redeploy, restart, stop, releaseGate, remove, ...backupHandlers(deps), ...domainHandlers(deps)];
}
