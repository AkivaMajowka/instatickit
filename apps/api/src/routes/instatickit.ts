import { domains, hosts, instances, instaticKitDomains, workspaces } from "@instatickit/db";
import { enqueueOperation } from "@instatickit/operations";
import {
  AppError,
  addInstaticKitDomainRequestSchema,
  setInstaticKitPrimaryRequestSchema,
  type AcceptedOperationResponse,
  type AddDomainResponse,
  type DomainDto,
  type InstaticKitAddressesResponse,
} from "@instatickit/shared";
import { and, asc, eq, inArray, isNotNull, ne } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { recordActivity } from "../activity";
import { assertAllowed, parseBody } from "../http";
import type { InstaticKitAddresses } from "../instatickit-addresses";
import type { AppDeps, AppEnv } from "../types";
import { lookupWithDns, type LookupAddresses } from "./instances";

const MAX_INSTATICKIT_DOMAINS = 5;
/** A host not heard from in this long is shown as offline, as the worker treats it. */
const OFFLINE_AFTER_MS = 2 * 60 * 1000;
const uuid = z.uuid();

function toDto(row: typeof instaticKitDomains.$inferSelect): DomainDto {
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
    dnsRecords: [],
  };
}

const isUniqueViolation = (error: unknown) =>
  (error as { code?: string }).code === "23505" || (error as { cause?: { code?: string } }).cause?.code === "23505";

/**
 * InstaticKit's own address (Settings → InstaticKit's address). Domains are added next to the
 * install address, routed by the agent on InstaticKit's server; one becomes the main
 * address only when the owner confirms from that address, which proves it works.
 */
export function instaticKitRoutes({
  db,
  addresses,
  lookupAddresses = lookupWithDns,
}: AppDeps & { addresses: InstaticKitAddresses; lookupAddresses?: LookupAddresses }) {
  const routes = new Hono<AppEnv>();
  const ownerOnly = (c: Context<AppEnv>) =>
    assertAllowed(c.get("auth").role === "owner");

  /** The enrolled server whose agent routes InstaticKit: it reports the install hostname. */
  async function instaticKitServer(workspaceId: string) {
    const rows = await db
      .select()
      .from(hosts)
      .where(and(eq(hosts.workspaceId, workspaceId), ne(hosts.status, "revoked"), isNotNull(hosts.instaticKitHostname)))
      .orderBy(asc(hosts.createdAt));
    const host = rows.find((row) => row.instaticKitHostname === addresses.installHostname) ?? rows[0];
    if (!host) return null;
    const online = host.status === "online" && host.lastSeenAt !== null && Date.now() - host.lastSeenAt.getTime() < OFFLINE_AFTER_MS;
    return { host, online };
  }

  async function view(workspaceId: string): Promise<InstaticKitAddressesResponse> {
    const rows = await db.select().from(instaticKitDomains).where(ne(instaticKitDomains.status, "removed")).orderBy(asc(instaticKitDomains.createdAt));
    const server = await instaticKitServer(workspaceId);
    const primary = rows.find((row) => row.isPrimary && row.status === "active");
    return {
      install: { hostname: addresses.installHostname, origin: addresses.installOrigin, isPrimary: !primary },
      primaryOrigin: primary ? `https://${primary.hostname}` : addresses.installOrigin,
      server: server ? { hostId: server.host.id, name: server.host.name, online: server.online } : null,
      targetAddresses: await lookupAddresses(addresses.installHostname),
      items: rows.map(toDto),
    };
  }

  async function enqueue(c: Context<AppEnv>, operationType: string, hostId: string, domainId: string) {
    const { workspace, user } = c.get("auth");
    const { operation } = await enqueueOperation(db, {
      workspaceId: workspace.id,
      operationType,
      providerId: "docker",
      hostId,
      requestedBy: user.id,
      idempotencyKey: c.req.header("idempotency-key") ?? `instatickit-domain:${randomUUID()}`,
      input: { domainId },
    });
    return operation.id;
  }

  /** The server must be enrolled and connected; one address change runs at a time. */
  async function readyServer(workspaceId: string) {
    const server = await instaticKitServer(workspaceId);
    if (!server) {
      throw new AppError(
        "CONFLICT",
        409,
        "The server InstaticKit runs on isn't connected yet: its agent is what routes the new address. It connects by itself shortly after setup; if it doesn't, add it under Hosting.",
      );
    }
    if (!server.online) throw new AppError("CONFLICT", 409, `The agent on ${server.host.name} hasn't connected recently. Check that it's running.`);
    const [changing] = await db
      .select({ id: instaticKitDomains.id })
      .from(instaticKitDomains)
      .where(inArray(instaticKitDomains.status, ["activating", "removing"]));
    if (changing) throw new AppError("CONFLICT", 409, "Another address change is still running. Wait for it to finish.");
    return server.host;
  }

  async function loadDomain(c: Context<AppEnv>) {
    const id = uuid.safeParse(c.req.param("domainId"));
    const notFound = new AppError("NOT_FOUND", 404, "Domain not found.");
    if (!id.success) throw notFound;
    const [row] = await db.select().from(instaticKitDomains).where(and(eq(instaticKitDomains.id, id.data), ne(instaticKitDomains.status, "removed")));
    if (!row) throw notFound;
    return row;
  }

  routes.get("/instatickit/addresses", async (c) => c.json(await view(c.get("auth").workspace.id)));

  routes.post("/instatickit/domains", async (c) => {
    ownerOnly(c);
    const { workspace, user } = c.get("auth");
    const { hostname } = await parseBody(c, addInstaticKitDomainRequestSchema);
    const invalid = (message: string) => new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", { hostname: message });

    if (hostname === addresses.installHostname) throw invalid("That's already InstaticKit's install address.");
    const [settings] = await db.select({ baseDomain: workspaces.baseDomain }).from(workspaces).where(eq(workspaces.id, workspace.id));
    const base = settings?.baseDomain;
    if (base && (hostname === base || hostname.endsWith(`.${base}`))) {
      throw invalid(`Addresses under ${base} are the sites' default addresses. Use another one.`);
    }
    const [site] = await db.select({ id: instances.id }).from(instances).where(and(eq(instances.hostname, hostname), ne(instances.desiredState, "deleted")));
    const [siteDomain] = await db.select({ id: domains.id }).from(domains).where(and(eq(domains.hostname, hostname), ne(domains.status, "removed")));
    if (site || siteDomain) throw invalid("A site already uses that address.");
    const current = await db.select({ id: instaticKitDomains.id }).from(instaticKitDomains).where(ne(instaticKitDomains.status, "removed"));
    if (current.length >= MAX_INSTATICKIT_DOMAINS) throw invalid(`InstaticKit can have up to ${MAX_INSTATICKIT_DOMAINS} domains. Remove one first.`);

    const host = await readyServer(workspace.id);
    let row: typeof instaticKitDomains.$inferSelect;
    try {
      [row] = (await db.insert(instaticKitDomains).values({ hostname, status: "activating" }).returning()) as [typeof instaticKitDomains.$inferSelect];
    } catch (error) {
      if (isUniqueViolation(error)) throw invalid("InstaticKit already has that domain.");
      throw error;
    }
    const operationId = await enqueue(c, "instatickit.add_domain", host.id, row.id);
    await recordActivity(db, {
      workspaceId: workspace.id,
      actorUserId: user.id,
      eventType: "instatickit.domain_added",
      summary: `added ${hostname} as an address for InstaticKit`,
      metadata: { domainId: row.id, hostname },
    });
    return c.json({ operationId, domain: toDto(row) } satisfies AddDomainResponse, 202);
  });

  /** Tries a failed domain again, or re-reads a live domain's certificate. */
  routes.post("/instatickit/domains/:domainId/check", async (c) => {
    ownerOnly(c);
    const row = await loadDomain(c);
    if (row.status !== "failed" && row.status !== "active") throw new AppError("CONFLICT", 409, "That domain is being changed.");
    const host = await readyServer(c.get("auth").workspace.id);
    if (row.status === "failed") await db.update(instaticKitDomains).set({ status: "activating", errorMessage: null }).where(eq(instaticKitDomains.id, row.id));
    return c.json({ operationId: await enqueue(c, "instatickit.add_domain", host.id, row.id) } satisfies AcceptedOperationResponse, 202);
  });

  routes.post("/instatickit/domains/:domainId/remove", async (c) => {
    ownerOnly(c);
    const { workspace, user } = c.get("auth");
    const row = await loadDomain(c);
    if (row.status === "activating" || row.status === "removing") throw new AppError("CONFLICT", 409, "That domain is being changed.");
    if (row.status === "failed") {
      // Never routed: nothing to undo on the server.
      await db.update(instaticKitDomains).set({ status: "removed", isPrimary: false }).where(eq(instaticKitDomains.id, row.id));
      return c.body(null, 204);
    }
    const host = await readyServer(workspace.id);
    await db.update(instaticKitDomains).set({ status: "removing", isPrimary: false }).where(eq(instaticKitDomains.id, row.id));
    await addresses.refresh();
    const operationId = await enqueue(c, "instatickit.remove_domain", host.id, row.id);
    await recordActivity(db, {
      workspaceId: workspace.id,
      actorUserId: user.id,
      eventType: "instatickit.domain_removed",
      summary: `removed ${row.hostname} from InstaticKit's addresses`,
      metadata: { domainId: row.id, hostname: row.hostname },
    });
    return c.json({ operationId } satisfies AcceptedOperationResponse, 202);
  });

  /**
   * Makes a live domain (or, with null, the install address) the main address. Only from
   * that address itself: the browser getting here through it proves it works.
   */
  routes.post("/instatickit/primary-address", async (c) => {
    ownerOnly(c);
    const { workspace, user } = c.get("auth");
    const { domainId } = await parseBody(c, setInstaticKitPrimaryRequestSchema);
    const origin = c.req.header("origin");
    let hostname = addresses.installHostname;
    if (domainId) {
      const [row] = await db.select().from(instaticKitDomains).where(eq(instaticKitDomains.id, domainId));
      if (!row || row.status !== "active") throw new AppError("CONFLICT", 409, "Only a live domain can be the main address.");
      if (origin !== `https://${row.hostname}`) {
        throw new AppError("CONFLICT", 409, `Open InstaticKit at https://${row.hostname} and make it the main address from there.`);
      }
      hostname = row.hostname;
    } else if (origin !== addresses.installOrigin) {
      throw new AppError("CONFLICT", 409, `Open InstaticKit at ${addresses.installOrigin} and make it the main address from there.`);
    }
    await db.transaction(async (tx) => {
      await tx.update(instaticKitDomains).set({ isPrimary: false }).where(eq(instaticKitDomains.isPrimary, true));
      if (domainId) await tx.update(instaticKitDomains).set({ isPrimary: true }).where(eq(instaticKitDomains.id, domainId));
      await recordActivity(tx, {
        workspaceId: workspace.id,
        actorUserId: user.id,
        eventType: "instatickit.primary_address",
        summary: `made ${hostname} InstaticKit's main address`,
        metadata: { hostname },
      });
    });
    await addresses.refresh();
    return c.json(await view(workspace.id));
  });

  return routes;
}
