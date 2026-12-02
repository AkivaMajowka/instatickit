import { activityEvents, backups, domains, environments, hosts, instanceSecrets, instances, operations, projects, providerConnections, workspaces } from "@instatickit/db";
import { InstaticProfileError, generateInstaticSecretKey, instaticImageRef, instaticKeyFingerprint, normalizeInstaticVersion } from "@instatickit/instatic";
import { enqueueOperation } from "@instatickit/operations";
import { encryptionContext, type SecretBox } from "@instatickit/security";
import {
  AppError,
  can,
  createProjectRequestSchema,
  deleteProjectRequestSchema,
  isValidSlug,
  slugify,
  type CreateProjectResponse,
  type InstanceDto,
  type ListResponse,
  type ProjectDto,
} from "@instatickit/shared";
import { and, count, desc, eq, inArray, isNull, max, ne } from "drizzle-orm";
import { Hono } from "hono";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { assertAllowed, parseBody } from "../http";
import { toConnectionDto } from "./providers";
import type { AppEnv, RouteDeps } from "../types";

const uuid = z.uuid();
type ProjectRow = typeof projects.$inferSelect;
type InstanceRow = typeof instances.$inferSelect;

export function toInstanceDto(
  row: InstanceRow,
  activeOperationId: string | null,
  dataDeletionAllowed: boolean,
  extra: { lastBackupAt?: Date | null; domainsNeedingAttention?: number } = {},
): InstanceDto {
  return {
    id: row.id,
    providerId: row.providerId,
    hostId: row.hostId,
    hostname: row.hostname,
    publicUrl: row.publicUrl,
    adminUrl: row.adminUrl,
    instaticVersion: row.instaticVersion,
    imageDigest: row.imageDigest,
    databaseType: row.databaseType,
    status: row.status,
    health: row.health,
    setupState: row.setupState,
    lastHealthyAt: row.lastHealthyAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    activeOperationId,
    dataDeletionAllowed,
    lastBackupAt: extra.lastBackupAt?.toISOString() ?? null,
    domainsNeedingAttention: extra.domainsNeedingAttention ?? 0,
    adopted: (row.providerResourceRef as Record<string, string> | null)?.adopted === "true",
    sharedProviderProject: (row.providerResourceRef as Record<string, string> | null)?.sharedProject === "true",
    drift: {
      state: row.driftState,
      detail: row.driftDetail,
      problems: row.driftProblems,
      observedAt: row.observedAt?.toISOString() ?? null,
    },
  };
}

export function toProjectDto(row: ProjectRow, instance: InstanceDto | null): ProjectDto {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    tags: row.tagsJson,
    createdAt: row.createdAt.toISOString(),
    instance,
  };
}

/** True for Postgres unique-constraint violations, as wrapped by Drizzle. */
export function isUniqueViolation(error: unknown): boolean {
  const cause = (error as { cause?: { code?: string } })?.cause ?? (error as { code?: string });
  return cause?.code === "23505";
}

export function seal(box: SecretBox, instanceId: string, name: string, value: string) {
  const sealed = box.seal(value, encryptionContext.instanceSecret(instanceId, name));
  return { secretName: name, encryptedValue: sealed.value, keyVersion: sealed.keyVersion };
}

export function projectRoutes({ db, secretBox, addresses }: RouteDeps) {
  const routes = new Hono<AppEnv>();

  /** Live (not deleted) instances of the given projects, with any in-flight operation. */
  async function liveInstances(projectIds: string[]) {
    if (projectIds.length === 0) return new Map<string, InstanceDto>();
    const rows = await db
      .select()
      .from(instances)
      .where(and(inArray(instances.projectId, projectIds), ne(instances.desiredState, "deleted")));
    const active = rows.length
      ? await db
          .select({ id: operations.id, instanceId: operations.instanceId })
          .from(operations)
          .where(and(inArray(operations.instanceId, rows.map((row) => row.id)), inArray(operations.status, ["queued", "running"])))
      : [];
    const hostIds = [...new Set(rows.flatMap((row) => (row.hostId ? [row.hostId] : [])))];
    const deletable = new Set(
      hostIds.length
        ? (await db.select({ id: hosts.id }).from(hosts).where(and(inArray(hosts.id, hostIds), eq(hosts.allowDataDeletion, true)))).map(
            (host) => host.id,
          )
        : [],
    );
    const ids = rows.map((row) => row.id);
    const lastBackups = ids.length
      ? await db
          .select({ instanceId: backups.instanceId, at: max(backups.completedAt) })
          .from(backups)
          .where(and(inArray(backups.instanceId, ids), eq(backups.status, "available")))
          .groupBy(backups.instanceId)
      : [];
    const waitingDomains = ids.length
      ? await db
          .select({ instanceId: domains.instanceId, count: count() })
          .from(domains)
          .where(and(inArray(domains.instanceId, ids), inArray(domains.status, ["pending_dns", "failed"])))
          .groupBy(domains.instanceId)
      : [];
    return new Map(
      rows.map((row) => [
        row.projectId,
        toInstanceDto(
          row,
          active.find((operation) => operation.instanceId === row.id)?.id ?? null,
          // On Railway the account's owner decides; the host-level rule is Docker's.
          row.providerId !== "docker" || (row.hostId !== null && deletable.has(row.hostId)),
          {
            lastBackupAt: lastBackups.find((backup) => backup.instanceId === row.id)?.at ?? null,
            domainsNeedingAttention: waitingDomains.find((domain) => domain.instanceId === row.id)?.count ?? 0,
          },
        ),
      ]),
    );
  }

  routes.get("/projects", async (c) => {
    const { role, workspace } = c.get("auth");
    assertAllowed(can(role, "projects:read"));

    const rows = await db
      .select()
      .from(projects)
      .where(and(eq(projects.workspaceId, workspace.id), isNull(projects.deletedAt)))
      .orderBy(desc(projects.createdAt));
    const byProject = await liveInstances(rows.map((row) => row.id));

    const body: ListResponse<ProjectDto> = { items: rows.map((row) => toProjectDto(row, byProject.get(row.id) ?? null)) };
    return c.json(body);
  });

  routes.get("/projects/:projectId", async (c) => {
    const { role, workspace } = c.get("auth");
    assertAllowed(can(role, "projects:read"));

    const notFound = new AppError("NOT_FOUND", 404, "Project not found.");
    const projectId = uuid.safeParse(c.req.param("projectId"));
    if (!projectId.success) throw notFound;

    // Scoped by the session's workspace; the ID from the URL is never trusted alone.
    const [row] = await db
      .select()
      .from(projects)
      .where(and(eq(projects.id, projectId.data), eq(projects.workspaceId, workspace.id), isNull(projects.deletedAt)))
      .limit(1);
    if (!row) throw notFound;

    return c.json(toProjectDto(row, (await liveInstances([row.id])).get(row.id) ?? null));
  });

  /**
   * Creates a project with one production instance on a Docker host, then
   * provisions it asynchronously. The instance key is generated here, once,
   * and stored encrypted; it never changes for the life of the site.
   */
  routes.post("/projects", async (c) => {
    const { role, workspace: auth, user } = c.get("auth");
    assertAllowed(can(role, "projects:deploy"));
    const input = await parseBody(c, createProjectRequestSchema);

    const slug = input.slug ?? slugify(input.name);
    if (!isValidSlug(slug)) {
      throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", {
        slug: "Use lowercase letters, digits and single hyphens",
      });
    }
    let version: string;
    try {
      version = normalizeInstaticVersion(input.instaticVersion);
    } catch (error) {
      if (!(error instanceof InstaticProfileError)) throw error;
      throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", { instaticVersion: error.message });
    }

    if (Boolean(input.hostId) === Boolean(input.providerConnectionId)) {
      throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", { hostId: "Choose where the site runs" });
    }
    const [workspace] = await db.select().from(workspaces).where(eq(workspaces.id, auth.id));
    if (!workspace) throw new AppError("NOT_FOUND", 404, "Workspace not found.");

    // Where the site runs decides its profile, its address and how it is provisioned.
    let placement:
      | { kind: "docker"; host: typeof hosts.$inferSelect; hostname: string }
      | { kind: "railway" | "render"; connection: typeof providerConnections.$inferSelect };
    if (input.hostId) {
      if (!workspace.baseDomain) throw new AppError("CONFLICT", 409, "Set a base domain for sites in Settings before creating a project.");
      const [host] = await db.select().from(hosts).where(and(eq(hosts.id, input.hostId), eq(hosts.workspaceId, workspace.id)));
      if (!host) throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", { hostId: "Host not found" });
      if (host.status !== "online") {
        throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", { hostId: "This host is not enrolled" });
      }
      const hostname = `${slug}.${workspace.baseDomain}`;
      if (await addresses.isInstaticKitHostname(hostname)) {
        throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", {
          slug: `${hostname} is InstaticKit's own address; choose another slug`,
        });
      }
      placement = { kind: "docker", host, hostname };
    } else {
      const [connection] = await db
        .select()
        .from(providerConnections)
        .where(and(eq(providerConnections.id, input.providerConnectionId!), eq(providerConnections.workspaceId, workspace.id), ne(providerConnections.status, "disconnected")));
      if (!connection) throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", { hostId: "Hosting account not found" });
      if (connection.providerId !== "railway" && connection.providerId !== "render") {
        throw new AppError("CAPABILITY_NOT_SUPPORTED", 409, `${connection.displayName} can't host sites yet.`);
      }
      if (connection.status === "invalid") {
        throw new AppError("CONFLICT", 409, `The provider rejected the credential for ${connection.displayName}. Replace it in Hosting first.`);
      }
      const account = toConnectionDto(connection, 0);
      // Railway reports its plan limits; Render doesn't, so it has no up-front check.
      if (connection.providerId === "railway" && !account.hasRoom) {
        throw new AppError(
          "CONFLICT",
          409,
          `Railway's ${account.plan ?? "current"} plan allows ${account.limits?.projects} project${account.limits?.projects === 1 ? "" : "s"}, and ${connection.displayName} has no room left. Upgrade the plan in Railway or delete a project there, then check the account in Settings.`,
        );
      }
      placement = { kind: connection.providerId, connection };
    }
    if (input.databaseType === "postgres" && placement.kind === "render") {
      throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", {
        databaseType: "Postgres is available for sites on Railway and on your own servers for now. Choose SQLite here.",
      });
    }

    let created: { project: ProjectRow; instance: InstanceRow };
    try {
      created = await db.transaction(async (tx) => {
        const [project] = await tx
          .insert(projects)
          .values({ workspaceId: workspace.id, name: input.name, slug, description: input.description ?? null, createdBy: user.id })
          .returning();
        const [environment] = await tx
          .insert(environments)
          .values({ workspaceId: workspace.id, projectId: project!.id, name: "production", environmentType: "production", isDefault: true })
          .returning();
        const [instance] = await tx
          .insert(instances)
          .values({
            workspaceId: workspace.id,
            projectId: project!.id,
            environmentId: environment!.id,
            ...(placement.kind === "docker"
              ? { providerId: "docker" as const, hostId: placement.host.id, deploymentProfile: "docker-vps-v1" as const, hostname: placement.hostname }
              : // The address is the provider's own, known once the service is created.
                {
                  providerId: placement.kind,
                  providerConnectionId: placement.connection.id,
                  deploymentProfile: placement.kind === "railway" ? ("railway-v1" as const) : ("render-v1" as const),
                }),
            profileVersion: 1,
            instaticVersion: version,
            imageRef: instaticImageRef(version),
            databaseType: input.databaseType,
            status: "provisioning",
            // Not yet confirmed by the owner. On Docker the edge proxy also gates it; Railway can't.
            setupState: "gated",
          })
          .returning();

        const secretKey = generateInstaticSecretKey();
        await tx.insert(instanceSecrets).values({
          workspaceId: workspace.id,
          instanceId: instance!.id,
          ...seal(secretBox, instance!.id, "INSTATIC_SECRET_KEY", secretKey.reveal()),
          fingerprint: instaticKeyFingerprint(secretKey),
        });
        if (placement.kind === "docker") {
          const claimToken = randomBytes(24).toString("base64url");
          await tx.insert(instanceSecrets).values({
            workspaceId: workspace.id,
            instanceId: instance!.id,
            ...seal(secretBox, instance!.id, "CLAIM_TOKEN", claimToken),
            fingerprint: createHash("sha256").update(claimToken).digest("hex").slice(0, 16),
          });
        }
        const where = placement.kind === "docker" ? placement.host.name : placement.connection.displayName;
        await tx.insert(activityEvents).values({
          workspaceId: workspace.id,
          projectId: project!.id,
          actorUserId: user.id,
          eventType: "project.created",
          summary: `${user.name} created ${project!.name} on ${where}`,
          metadataJson: { projectId: project!.id, instanceId: instance!.id, hostname: instance!.hostname, instaticVersion: version, providerId: instance!.providerId },
        });
        return { project: project!, instance: instance! };
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", {
          slug: "A project with this slug or hostname already exists",
        });
      }
      throw error;
    }

    const { operation } = await enqueueOperation(db, {
      workspaceId: workspace.id,
      operationType: placement.kind === "docker" ? "instance.provision" : `${placement.kind}.provision`,
      providerId: created.instance.providerId,
      projectId: created.project.id,
      instanceId: created.instance.id,
      hostId: placement.kind === "docker" ? placement.host.id : null,
      requestedBy: user.id,
      idempotencyKey: `instance-provision:${created.instance.id}`,
    });

    const body: CreateProjectResponse = {
      project: toProjectDto(
        created.project,
        toInstanceDto(created.instance, operation.id, placement.kind === "docker" ? placement.host.allowDataDeletion === true : true),
      ),
      operationId: operation.id,
    };
    return c.json(body, 202);
  });

  /**
   * Spec §9 `POST /projects/:id/delete`. Removes the deployment; data and the
   * instance key are kept unless the user explicitly asks to destroy them and
   * types the project's slug to confirm.
   */
  routes.post("/projects/:projectId/delete", async (c) => {
    const { role, workspace, user } = c.get("auth");
    assertAllowed(can(role, "projects:delete"));
    const projectId = uuid.safeParse(c.req.param("projectId"));
    if (!projectId.success) throw new AppError("NOT_FOUND", 404, "Project not found.");
    const input = await parseBody(c, deleteProjectRequestSchema);

    const [project] = await db
      .select()
      .from(projects)
      .where(and(eq(projects.id, projectId.data), eq(projects.workspaceId, workspace.id), isNull(projects.deletedAt)));
    if (!project) throw new AppError("NOT_FOUND", 404, "Project not found.");
    if (input.destroyData && input.confirmSlug !== project.slug) {
      throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", {
        confirmSlug: `Type ${project.slug} to confirm deleting the site's data`,
      });
    }

    const live = await db
      .select()
      .from(instances)
      .where(and(eq(instances.projectId, project.id), ne(instances.desiredState, "deleted")));
    const busy = live.length
      ? await db
          .select({ id: operations.id })
          .from(operations)
          .where(and(inArray(operations.instanceId, live.map((row) => row.id)), inArray(operations.status, ["queued", "running"])))
      : [];
    if (busy.length) throw new AppError("CONFLICT", 409, "Another operation on this site is still in progress.");

    // The agent enforces this too; checking here means a refusal is immediate, not a failed operation.
    if (input.destroyData) {
      const hostIds = [...new Set(live.flatMap((row) => (row.hostId ? [row.hostId] : [])))];
      const removed = hostIds.length
        ? await db.select({ id: hosts.id }).from(hosts).where(and(inArray(hosts.id, hostIds), eq(hosts.status, "revoked")))
        : [];
      if (removed.length) {
        throw new AppError(
          "CONFLICT",
          409,
          "This site's server was removed from InstaticKit, so its data can't be deleted from here. Delete the site and keep its data: that removes it from InstaticKit only.",
        );
      }
      const allowing = hostIds.length
        ? await db.select({ id: hosts.id }).from(hosts).where(and(inArray(hosts.id, hostIds), eq(hosts.allowDataDeletion, true)))
        : [];
      if (allowing.length < hostIds.length) {
        throw new AppError(
          "CONFLICT",
          409,
          "This site's server doesn't allow deleting site data. Its operator can allow it by setting ALLOW_DATA_DELETION=true for the agent. You can still delete the site and keep its data.",
        );
      }
    }

    const operationIds: string[] = [];
    const requestKey = c.req.header("idempotency-key");
    for (const instance of live) {
      const { operation, created } = await enqueueOperation(db, {
        workspaceId: workspace.id,
        operationType: instance.providerId === "docker" ? "instance.delete" : `${instance.providerId}.delete`,
        providerId: instance.providerId,
        projectId: project.id,
        instanceId: instance.id,
        hostId: instance.hostId,
        requestedBy: user.id,
        // Unique per request: a delete that failed must not block the next attempt.
        // A client retrying the same request sends the same Idempotency-Key instead.
        idempotencyKey: `instance-delete:${instance.id}:${requestKey ?? randomUUID()}`,
        // previousStatus: a refused delete changes nothing, so the site goes back to it.
        input: {
          data: input.destroyData ? "destroy" : "retain",
          previousStatus: instance.status,
          // Brought-in sites: whether "keep data" also stops it, and how much "destroy" removes.
          ...((instance.providerResourceRef as Record<string, string>).adopted === "true" ? { stop: input.stopSite, scope: input.deleteScope } : {}),
        },
      });
      // Only a new operation changes the status; a replayed request leaves it alone.
      if (created) await db.update(instances).set({ status: "deleting" }).where(eq(instances.id, instance.id));
      operationIds.push(operation.id);
    }
    await db.insert(activityEvents).values({
      workspaceId: workspace.id,
      projectId: project.id,
      actorUserId: user.id,
      eventType: "project.delete_requested",
      summary: `${user.name} deleted ${project.name}${input.destroyData ? ", including its data" : ", keeping its data"}`,
      metadataJson: { destroyData: input.destroyData },
    });
    return c.json({ operationIds }, 202);
  });

  return routes;
}
