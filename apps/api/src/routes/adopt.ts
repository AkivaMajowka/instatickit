import { activityEvents, domains, environments, instanceSecrets, instances, projects, providerConnections } from "@instatickit/db";
import { instaticImageRef, instaticKeyFingerprint } from "@instatickit/instatic";
import { enqueueOperation } from "@instatickit/operations";
import { ProviderError, RailwayClient, RenderClient, railwayCandidates, renderCandidates, type AdoptionCandidate } from "@instatickit/providers";
import { SecretValue, encryptionContext } from "@instatickit/security";
import { AppError, adoptSiteRequestSchema, can, isValidSlug, slugify, type CreateProjectResponse, type ExistingSiteDto, type ExistingSitesResponse } from "@instatickit/shared";
import { and, eq, inArray, ne } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { assertAllowed, parseBody } from "../http";
import type { AppDeps, AppEnv } from "../types";
import { isUniqueViolation, seal, toInstanceDto, toProjectDto } from "./projects";

/**
 * Bringing Instatic sites that already run in a connected Railway or Render
 * account into InstaticKit (feasibility doc §30). Finding and recording a
 * site only reads from the provider; nothing there changes until the user
 * runs an action on the site.
 */
export function adoptRoutes({ db, secretBox, railwayFetch, renderFetch }: AppDeps) {
  const routes = new Hono<AppEnv>();

  async function account(c: Context<AppEnv>, connectionId: string) {
    const { workspace } = c.get("auth");
    const id = z.uuid().safeParse(connectionId);
    const notFound = new AppError("NOT_FOUND", 404, "Hosting account not found.");
    if (!id.success) throw notFound;
    const [connection] = await db
      .select()
      .from(providerConnections)
      .where(and(eq(providerConnections.id, id.data), eq(providerConnections.workspaceId, workspace.id), ne(providerConnections.status, "disconnected")));
    if (!connection) throw notFound;
    if (connection.providerId !== "railway" && connection.providerId !== "render") {
      throw new AppError("CAPABILITY_NOT_SUPPORTED", 409, "Existing sites can be brought in from Railway and Render accounts.");
    }
    if (connection.status === "invalid") throw new AppError("CONFLICT", 409, `The provider rejected the credential for ${connection.displayName}. Replace it in Hosting first.`);
    return connection;
  }

  /** Every Instatic service in the account, judged, with the ones already in this workspace marked. */
  async function candidates(c: Context<AppEnv>, connection: typeof providerConnections.$inferSelect): Promise<AdoptionCandidate[]> {
    const credential = secretBox.open({ value: connection.encryptedCredentials, keyVersion: connection.credentialKeyVersion }, encryptionContext.providerCredentials(connection.id));
    let found: AdoptionCandidate[];
    try {
      found =
        connection.providerId === "railway"
          ? await railwayCandidates(new RailwayClient(credential, { fetch: railwayFetch }))
          : await renderCandidates(new RenderClient(credential, { fetch: renderFetch }), connection.providerAccountRef!);
    } catch (error) {
      if (error instanceof ProviderError) throw new AppError("PROVIDER_UNAVAILABLE", 502, `Couldn't list the sites in ${connection.displayName}: ${error.message}`);
      throw error;
    }
    const managed = await db
      .select({ ref: instances.providerResourceRef, name: projects.name })
      .from(instances)
      .innerJoin(projects, eq(projects.id, instances.projectId))
      .where(and(eq(instances.workspaceId, c.get("auth").workspace.id), eq(instances.providerId, connection.providerId), ne(instances.desiredState, "deleted")));
    for (const candidate of found) {
      const already = managed.find((row) => (row.ref as Record<string, string>).serviceId === candidate.providerRef.serviceId);
      if (already) candidate.blockers.unshift(`It's already in InstaticKit as ${already.name}.`);
    }
    return found;
  }

  const toDto = (candidate: AdoptionCandidate): ExistingSiteDto => ({
    ref: candidate.ref,
    name: candidate.name,
    location: candidate.location,
    hostname: candidate.hostname,
    image: candidate.image,
    version: candidate.version,
    storagePath: candidate.storagePath,
    databaseType: candidate.databaseType,
    customDomains: candidate.customDomains.map((domain) => domain.hostname),
    holdsKey: candidate.secretKey !== null,
    blockers: candidate.blockers,
    notes: candidate.notes,
  });

  routes.get("/provider-connections/:connectionId/existing-sites", async (c) => {
    assertAllowed(can(c.get("auth").role, "projects:deploy"));
    const connection = await account(c, c.req.param("connectionId"));
    return c.json({ items: (await candidates(c, connection)).map(toDto) } satisfies ExistingSitesResponse);
  });

  routes.post("/projects/adopt", async (c) => {
    const { role, workspace, user } = c.get("auth");
    assertAllowed(can(role, "projects:deploy"));
    const input = await parseBody(c, adoptSiteRequestSchema);
    const slug = input.slug ?? slugify(input.name);
    if (!isValidSlug(slug)) throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", { slug: "Use lowercase letters, digits and single hyphens" });
    const connection = await account(c, input.providerConnectionId);
    // Judged again now, not trusted from the list the browser saw.
    const candidate = (await candidates(c, connection)).find((item) => item.ref === input.ref);
    if (!candidate) throw new AppError("CONFLICT", 409, "That site isn't in the account any more. Refresh the list.");
    if (candidate.blockers.length) throw new AppError("CONFLICT", 409, candidate.blockers[0]!);

    // A domain another site already uses stays with that site.
    const taken = candidate.customDomains.length
      ? await db.select({ hostname: domains.hostname }).from(domains).where(and(inArray(domains.hostname, candidate.customDomains.map((domain) => domain.hostname)), ne(domains.status, "removed")))
      : [];
    const bringDomains = candidate.customDomains.filter((domain) => !taken.some((row) => row.hostname === domain.hostname));
    const provider = connection.providerId as "railway" | "render";

    let created: { project: typeof projects.$inferSelect; instance: typeof instances.$inferSelect };
    try {
      created = await db.transaction(async (tx) => {
        const [project] = await tx.insert(projects).values({ workspaceId: workspace.id, name: input.name, slug, createdBy: user.id }).returning();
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
            providerId: provider,
            providerConnectionId: connection.id,
            deploymentProfile: provider === "railway" ? "railway-v1" : "render-v1",
            profileVersion: 1,
            runtimeConfigJson: { port: candidate.port, imageRef: candidate.image, adopted: true, storagePath: candidate.storagePath },
            providerResourceRef: candidate.providerRef,
            // An unpinned image keeps its tag until the next update pins a release.
            instaticVersion: candidate.version ?? (candidate.image.split(":").at(-1) || "latest"),
            imageRef: candidate.version ? instaticImageRef(candidate.version) : candidate.image,
            hostname: candidate.hostname,
            publicUrl: `https://${candidate.hostname}`,
            adminUrl: `https://${candidate.hostname}/admin`,
            databaseType: candidate.databaseType,
            status: "provisioning",
            setupState: input.setupFinished ? "acknowledged" : "gated",
          })
          .returning();
        if (candidate.secretKey) {
          await tx.insert(instanceSecrets).values({
            workspaceId: workspace.id,
            instanceId: instance!.id,
            ...seal(secretBox, instance!.id, "INSTATIC_SECRET_KEY", candidate.secretKey),
            fingerprint: instaticKeyFingerprint(new SecretValue(candidate.secretKey)),
          });
        }
        for (const domain of bringDomains) {
          await tx.insert(domains).values({
            workspaceId: workspace.id,
            instanceId: instance!.id,
            hostname: domain.hostname,
            status: domain.verified ? "active" : "pending_dns",
            activatedAt: domain.verified ? new Date() : null,
            createdBy: user.id,
          });
        }
        await tx.insert(activityEvents).values({
          workspaceId: workspace.id,
          projectId: project!.id,
          actorUserId: user.id,
          eventType: "project.adopted",
          summary: `${user.name} brought ${candidate.name} in from ${connection.displayName}`,
          metadataJson: { projectId: project!.id, instanceId: instance!.id, hostname: candidate.hostname, providerId: provider, skippedDomains: taken.map((row) => row.hostname) },
        });
        return { project: project!, instance: instance! };
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", { slug: "A project with this slug or address already exists" });
      }
      throw error;
    }

    const { operation } = await enqueueOperation(db, {
      workspaceId: workspace.id,
      operationType: `${provider}.adopt`,
      providerId: provider,
      projectId: created.project.id,
      instanceId: created.instance.id,
      hostId: null,
      requestedBy: user.id,
      idempotencyKey: `instance-adopt:${created.instance.id}`,
    });
    const body: CreateProjectResponse = { project: toProjectDto(created.project, toInstanceDto(created.instance, operation.id, true)), operationId: operation.id };
    return c.json(body, 202);
  });

  return routes;
}
