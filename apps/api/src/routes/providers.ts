import { activityEvents, instances, providerConnections } from "@instatickit/db";
import { ProviderError, RailwayClient, RenderClient, railwayHasRoom, type RailwayWorkspace, type RenderOwner } from "@instatickit/providers";
import { encryptionContext } from "@instatickit/security";
import {
  AppError,
  can,
  connectRailwayRequestSchema,
  connectRenderRequestSchema,
  type ListResponse,
  type ProviderConnectionDto,
  type RenderWorkspaceDto,
} from "@instatickit/shared";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { assertAllowed, parseBody } from "../http";
import type { AppDeps, AppEnv } from "../types";

const uuid = z.uuid();
type ConnectionRow = typeof providerConnections.$inferSelect;

/** What InstaticKit keeps from Railway's answer: the plan and limits, never the token. */
export function railwayDetails(workspace: RailwayWorkspace) {
  return { accountName: workspace.name, plan: workspace.plan, projectCount: workspace.projectCount, limits: workspace.limits };
}

/** What InstaticKit keeps about a Render workspace. A key reaching several is worth a warning. */
export function renderDetails(owner: RenderOwner, reachable: number) {
  return { accountName: owner.name, ownerType: owner.type, workspacesReachable: reachable };
}

export function toConnectionDto(row: ConnectionRow, sites: number): ProviderConnectionDto {
  const details = row.detailsJson as Partial<ReturnType<typeof railwayDetails>> & Partial<ReturnType<typeof renderDetails>>;
  const warnings: string[] = [];
  if (row.providerId === "render") {
    if ((details.workspacesReachable ?? 1) > 1) {
      warnings.push(
        `This API key reaches ${details.workspacesReachable} Render workspaces. InstaticKit only uses "${details.accountName}" and only touches services it created, but the key itself could change any of them; a key from an account in just this workspace is safer.`,
      );
    }
    warnings.push("Render sites need a paid instance type for their disk, so each one is billed by Render.");
  }
  const limits = details.limits;
  const projectCount = details.projectCount ?? 0;
  return {
    id: row.id,
    providerId: row.providerId,
    displayName: row.displayName,
    status: row.status,
    plan: details.plan ?? null,
    limits: limits
      ? {
          projects: limits.projects,
          projectCount,
          volumeMaxSizeMB: limits.volumeMaxSizeMB,
          backups: limits.maxBackups > 0,
          customDomains: limits.customDomains > 0,
          memoryBytes: limits.memoryBytes,
        }
      : null,
    hasRoom: row.status === "valid" && (limits ? railwayHasRoom({ projectCount, limits }) : true),
    sitesSleepWhenIdle: details.plan === "FREE",
    lastVerifiedAt: row.lastVerifiedAt?.toISOString() ?? null,
    lastError: row.lastError,
    sites,
    warnings,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Hosting provider accounts (design: feasibility doc §21). Railway takes a
 * workspace token, verified before it is stored encrypted under the master key.
 * The token is never returned.
 */
export function providerRoutes({ db, secretBox, railwayFetch, renderFetch }: AppDeps) {
  const routes = new Hono<AppEnv>();
  const railway = (token: string) => new RailwayClient(token, { fetch: railwayFetch });
  const render = (key: string) => new RenderClient(key, { fetch: renderFetch });

  async function renderOwners(key: string): Promise<RenderOwner[]> {
    try {
      return await render(key).owners();
    } catch (error) {
      if (error instanceof ProviderError && error.kind === "auth_failed") {
        throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", { token: "Render rejected this API key. Create one under Account settings → API keys." });
      }
      if (error instanceof ProviderError) throw new AppError("PROVIDER_UNAVAILABLE", 502, `Couldn't reach Render to check the key: ${error.message}`);
      throw error;
    }
  }

  async function verify(token: string): Promise<RailwayWorkspace> {
    try {
      return await railway(token).workspace();
    } catch (error) {
      if (error instanceof ProviderError && error.kind === "auth_failed") {
        throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", {
          token: "Railway rejected this token. Create a workspace token under Workspace settings → Tokens.",
        });
      }
      if (error instanceof ProviderError) throw new AppError("PROVIDER_UNAVAILABLE", 502, `Couldn't reach Railway to check the token: ${error.message}`);
      throw error;
    }
  }

  function seal(connectionId: string, token: string) {
    const sealed = secretBox.seal(token, encryptionContext.providerCredentials(connectionId));
    return { encryptedCredentials: sealed.value, credentialKeyVersion: sealed.keyVersion };
  }

  async function sitesUsing(connectionIds: string[]) {
    if (connectionIds.length === 0) return new Map<string, number>();
    const rows = await db
      .select({ connectionId: instances.providerConnectionId, count: sql<number>`count(*)::int` })
      .from(instances)
      .where(and(inArray(instances.providerConnectionId, connectionIds), ne(instances.desiredState, "deleted")))
      .groupBy(instances.providerConnectionId);
    return new Map(rows.map((row) => [row.connectionId!, row.count]));
  }

  async function loadConnection(c: Context<AppEnv>) {
    const { role, workspace } = c.get("auth");
    assertAllowed(can(role, "hosts:manage"));
    const id = uuid.safeParse(c.req.param("connectionId"));
    const notFound = new AppError("NOT_FOUND", 404, "Connection not found.");
    if (!id.success) throw notFound;
    const [row] = await db
      .select()
      .from(providerConnections)
      .where(and(eq(providerConnections.id, id.data), eq(providerConnections.workspaceId, workspace.id), ne(providerConnections.status, "disconnected")));
    if (!row) throw notFound;
    return row;
  }

  async function audit(c: Context<AppEnv>, eventType: string, summary: string, metadata: Record<string, unknown>) {
    const { user, workspace } = c.get("auth");
    await db.insert(activityEvents).values({ workspaceId: workspace.id, actorUserId: user.id, eventType, summary: `${user.name} ${summary}`, metadataJson: metadata });
  }

  routes.get("/provider-connections", async (c) => {
    const { role, workspace } = c.get("auth");
    assertAllowed(can(role, "hosts:read"));
    const rows = await db
      .select()
      .from(providerConnections)
      .where(and(eq(providerConnections.workspaceId, workspace.id), ne(providerConnections.status, "disconnected")))
      .orderBy(providerConnections.createdAt);
    const counts = await sitesUsing(rows.map((row) => row.id));
    const body: ListResponse<ProviderConnectionDto> = { items: rows.map((row) => toConnectionDto(row, counts.get(row.id) ?? 0)) };
    return c.json(body);
  });

  routes.post("/provider-connections/railway", async (c) => {
    const { role, workspace } = c.get("auth");
    assertAllowed(can(role, "hosts:manage"));
    const { token } = await parseBody(c, connectRailwayRequestSchema);
    const account = await verify(token);
    const [existing] = await db
      .select({ id: providerConnections.id, status: providerConnections.status })
      .from(providerConnections)
      .where(and(eq(providerConnections.workspaceId, workspace.id), eq(providerConnections.providerId, "railway"), eq(providerConnections.providerAccountRef, account.id)));
    if (existing && existing.status !== "disconnected") {
      throw new AppError("CONFLICT", 409, `The Railway workspace "${account.name}" is already connected. Replace its token instead.`);
    }

    const id = existing?.id ?? randomUUID();
    const values = {
      displayName: `Railway · ${account.name}`,
      authType: "workspace_token",
      ...seal(id, token),
      status: "valid" as const,
      detailsJson: railwayDetails(account),
      lastError: null,
      lastVerifiedAt: new Date(),
    };
    // A workspace connected before keeps its row, so deleted sites still point at it.
    const [row] = existing
      ? await db.update(providerConnections).set(values).where(eq(providerConnections.id, id)).returning()
      : await db.insert(providerConnections).values({ id, workspaceId: workspace.id, providerId: "railway", providerAccountRef: account.id, ...values }).returning();
    await audit(c, "provider.connected", `connected the Railway workspace "${account.name}"`, { connectionId: id, plan: account.plan });
    return c.json(toConnectionDto(row!, 0), 201);
  });

  /** The workspaces a Render key reaches, so the user can choose one. Nothing is stored. */
  routes.post("/provider-connections/render/workspaces", async (c) => {
    const { role } = c.get("auth");
    assertAllowed(can(role, "hosts:manage"));
    const { token } = await parseBody(c, connectRenderRequestSchema);
    const body: ListResponse<RenderWorkspaceDto> = { items: await renderOwners(token) };
    return c.json(body);
  });

  routes.post("/provider-connections/render", async (c) => {
    const { role, workspace } = c.get("auth");
    assertAllowed(can(role, "hosts:manage"));
    const { token, ownerId } = await parseBody(c, connectRenderRequestSchema);
    const owners = await renderOwners(token);
    const owner = ownerId ? owners.find((candidate) => candidate.id === ownerId) : owners.length === 1 ? owners[0] : undefined;
    if (!owner) {
      throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", {
        ownerId: ownerId ? "This key doesn't reach that Render workspace." : `This key reaches ${owners.length} Render workspaces. Choose the one for InstaticKit's sites.`,
      });
    }
    const [existing] = await db
      .select({ id: providerConnections.id, status: providerConnections.status })
      .from(providerConnections)
      .where(and(eq(providerConnections.workspaceId, workspace.id), eq(providerConnections.providerId, "render"), eq(providerConnections.providerAccountRef, owner.id)));
    if (existing && existing.status !== "disconnected") {
      throw new AppError("CONFLICT", 409, `The Render workspace "${owner.name}" is already connected. Replace its key instead.`);
    }
    const id = existing?.id ?? randomUUID();
    const values = {
      displayName: `Render · ${owner.name}`,
      authType: "api_key",
      ...seal(id, token),
      status: "valid" as const,
      detailsJson: renderDetails(owner, owners.length),
      lastError: null,
      lastVerifiedAt: new Date(),
    };
    const [row] = existing
      ? await db.update(providerConnections).set(values).where(eq(providerConnections.id, id)).returning()
      : await db.insert(providerConnections).values({ id, workspaceId: workspace.id, providerId: "render", providerAccountRef: owner.id, ...values }).returning();
    await audit(c, "provider.connected", `connected the Render workspace "${owner.name}"`, { connectionId: id, workspacesReachable: owners.length });
    return c.json(toConnectionDto(row!, 0), 201);
  });

  /** Re-verifies the stored credential and refreshes what the provider reports. */
  routes.post("/provider-connections/:connectionId/check", async (c) => {
    const row = await loadConnection(c);
    const token = secretBox.open({ value: row.encryptedCredentials, keyVersion: row.credentialKeyVersion }, encryptionContext.providerCredentials(row.id));
    const name = row.providerId === "render" ? "Render" : "Railway";
    let update: Partial<typeof providerConnections.$inferInsert>;
    try {
      if (row.providerId === "render") {
        const owners = await render(token).owners();
        const owner = owners.find((candidate) => candidate.id === row.providerAccountRef);
        update = owner
          ? { status: "valid", detailsJson: renderDetails(owner, owners.length), lastError: null, lastVerifiedAt: new Date() }
          : { status: "invalid", lastError: "The key no longer reaches this Render workspace; replace it." };
      } else {
        const account = await railway(token).workspace();
        update = { status: "valid", detailsJson: railwayDetails(account), lastError: null, lastVerifiedAt: new Date() };
      }
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      update = error.kind === "auth_failed" ? { status: "invalid", lastError: `${name} rejected the credential. It may have been revoked; replace it.` } : { lastError: error.message };
    }
    const [updated] = await db.update(providerConnections).set(update).where(eq(providerConnections.id, row.id)).returning();
    return c.json(toConnectionDto(updated!, (await sitesUsing([row.id])).get(row.id) ?? 0));
  });

  /** Replaces the credential, for example after it was revoked. It must reach the same workspace. */
  routes.post("/provider-connections/:connectionId/token", async (c) => {
    const row = await loadConnection(c);
    const { token } = await parseBody(c, connectRailwayRequestSchema);
    let detailsJson: Record<string, unknown>;
    if (row.providerId === "render") {
      const owners = await renderOwners(token);
      const owner = owners.find((candidate) => candidate.id === row.providerAccountRef);
      if (!owner) throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", { token: "This key doesn't reach the Render workspace this connection uses." });
      detailsJson = renderDetails(owner, owners.length);
    } else {
      const account = await verify(token);
      if (account.id !== row.providerAccountRef) {
        throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", {
          token: `This token belongs to the workspace "${account.name}", not the one this connection uses.`,
        });
      }
      detailsJson = railwayDetails(account);
    }
    const [updated] = await db
      .update(providerConnections)
      .set({ ...seal(row.id, token), status: "valid", detailsJson, lastError: null, lastVerifiedAt: new Date() })
      .where(eq(providerConnections.id, row.id))
      .returning();
    await audit(c, "provider.token_replaced", `replaced the token for ${row.displayName}`, { connectionId: row.id });
    return c.json(toConnectionDto(updated!, (await sitesUsing([row.id])).get(row.id) ?? 0));
  });

  /** Forgets the token. Refused while sites use the connection. */
  routes.post("/provider-connections/:connectionId/disconnect", async (c) => {
    const row = await loadConnection(c);
    const sites = (await sitesUsing([row.id])).get(row.id) ?? 0;
    if (sites > 0) throw new AppError("CONFLICT", 409, `${sites} site${sites === 1 ? "" : "s"} still run on this account. Delete them first.`);
    await db
      .update(providerConnections)
      .set({ status: "disconnected", encryptedCredentials: "", lastError: null })
      .where(eq(providerConnections.id, row.id));
    await audit(c, "provider.disconnected", `disconnected ${row.displayName}`, { connectionId: row.id });
    return c.json({ ok: true });
  });

  return routes;
}
