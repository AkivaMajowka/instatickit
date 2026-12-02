import { hosts } from "@instatickit/db";
import { HostError, createHost, reissueEnrollmentToken, revokeHost } from "@instatickit/hosts";
import { InstaticProfileError, instaticImageRef } from "@instatickit/instatic";
import { enqueueOperation } from "@instatickit/operations";
import {
  AppError,
  can,
  createHostRequestSchema,
  testHostRequestSchema,
  type CreateHostResponse,
  type EnrollmentDto,
  type HostDto,
  type HostPreflightCheckDto,
  type ListResponse,
} from "@instatickit/shared";
import { and, asc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { assertAllowed, parseBody } from "../http";
import type { AppEnv, RouteDeps } from "../types";

const CONNECTED_WITHIN_MS = 90_000;
const uuid = z.uuid();

type HostRow = typeof hosts.$inferSelect;

function toHostDto(row: HostRow): HostDto {
  const preflight = row.lastPreflightJson as
    | { ok?: boolean; imagePlatforms?: string[] | null; checks?: HostPreflightCheckDto[] }
    | null;
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    connected:
      row.status === "online" && row.lastSeenAt !== null && Date.now() - row.lastSeenAt.getTime() < CONNECTED_WITHIN_MS,
    lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
    enrolledAt: row.enrolledAt?.toISOString() ?? null,
    agentVersion: row.agentVersion,
    dockerVersion: row.dockerVersion,
    os: row.os,
    architecture: row.architecture,
    availableDiskBytes: row.availableDiskBytes,
    allowDataDeletion: row.allowDataDeletion,
    lastPreflight:
      preflight && row.lastPreflightAt
        ? {
            at: row.lastPreflightAt.toISOString(),
            ok: preflight.ok === true,
            imagePlatforms: preflight.imagePlatforms ?? null,
            checks: preflight.checks ?? [],
          }
        : null,
    createdAt: row.createdAt.toISOString(),
  };
}

function toAppError(error: unknown): never {
  if (error instanceof HostError) {
    if (error.code === "HOST_NOT_FOUND") throw new AppError("NOT_FOUND", 404, error.message);
    throw new AppError("CONFLICT", 409, error.message);
  }
  throw error;
}

export function hostRoutes({ db, addresses }: RouteDeps) {
  const routes = new Hono<AppEnv>();
  const enrollmentDto = async (token: string, expiresAt: Date): Promise<EnrollmentDto> => ({
    token,
    expiresAt: expiresAt.toISOString(),
    instaticKitUrl: await addresses.primaryOrigin(),
  });

  function hostIdParam(raw: string | undefined): string {
    const parsed = uuid.safeParse(raw);
    if (!parsed.success) throw new AppError("NOT_FOUND", 404, "Host not found.");
    return parsed.data;
  }

  routes.get("/hosts", async (c) => {
    const { role, workspace } = c.get("auth");
    assertAllowed(can(role, "hosts:read"));
    const rows = await db.select().from(hosts).where(eq(hosts.workspaceId, workspace.id)).orderBy(asc(hosts.createdAt));
    const body: ListResponse<HostDto> = { items: rows.map(toHostDto) };
    return c.json(body);
  });

  routes.post("/hosts", async (c) => {
    const { role, workspace, user } = c.get("auth");
    assertAllowed(can(role, "hosts:manage"));
    const input = await parseBody(c, createHostRequestSchema);
    const { host, enrollment } = await createHost(db, { workspaceId: workspace.id, name: input.name, createdBy: user.id });
    const body: CreateHostResponse = { host: toHostDto(host), enrollment: await enrollmentDto(enrollment.token, enrollment.expiresAt) };
    return c.json(body, 201);
  });

  routes.post("/hosts/:hostId/enrollment-token", async (c) => {
    const { role, workspace, user } = c.get("auth");
    assertAllowed(can(role, "hosts:manage"));
    const hostId = hostIdParam(c.req.param("hostId"));
    try {
      const enrollment = await reissueEnrollmentToken(db, { workspaceId: workspace.id, hostId, createdBy: user.id });
      return c.json({ enrollment: await enrollmentDto(enrollment.token, enrollment.expiresAt) });
    } catch (error) {
      toAppError(error);
    }
  });

  routes.post("/hosts/:hostId/revoke", async (c) => {
    const { role, workspace, user } = c.get("auth");
    assertAllowed(can(role, "hosts:manage"));
    const hostId = hostIdParam(c.req.param("hostId"));
    try {
      return c.json(toHostDto(await revokeHost(db, { workspaceId: workspace.id, hostId, actorUserId: user.id })));
    } catch (error) {
      toAppError(error);
    }
  });

  /** Spec §9 `POST /hosts/:id/test`: runs the agent's preflight as an asynchronous operation. */
  routes.post("/hosts/:hostId/test", async (c) => {
    const { role, workspace, user } = c.get("auth");
    assertAllowed(can(role, "hosts:manage"));
    const hostId = hostIdParam(c.req.param("hostId"));
    const input = c.req.header("content-type")?.includes("application/json")
      ? await parseBody(c, testHostRequestSchema)
      : {};

    const [host] = await db.select().from(hosts).where(and(eq(hosts.id, hostId), eq(hosts.workspaceId, workspace.id)));
    if (!host) throw new AppError("NOT_FOUND", 404, "Host not found.");
    if (host.status !== "online") {
      throw new AppError("CONFLICT", 409, "Only an enrolled host can be checked.");
    }

    let imageRef: string | undefined;
    if (input.instaticVersion) {
      try {
        imageRef = instaticImageRef(input.instaticVersion);
      } catch (error) {
        if (error instanceof InstaticProfileError) {
          throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", { instaticVersion: error.message });
        }
        throw error;
      }
    }

    const { operation, created } = await enqueueOperation(db, {
      workspaceId: workspace.id,
      operationType: "host.preflight",
      providerId: "docker",
      hostId,
      requestedBy: user.id,
      idempotencyKey: c.req.header("idempotency-key") ?? `host-test:${randomUUID()}`,
      input: imageRef ? { imageRef } : {},
    });
    return c.json({ operationId: operation.id, created }, 202);
  });

  return routes;
}
