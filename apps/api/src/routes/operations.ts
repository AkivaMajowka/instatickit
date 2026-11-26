import { activityEvents, instances, operationLogs, operations, operationSteps, users } from "@instatickit/db";
import { requestCancel, retryOperation } from "@instatickit/operations";
import {
  AppError,
  can,
  retryOperationRequestSchema,
  type ActivityEventDto,
  type InstanceStatus,
  type ListResponse,
  type OperationDto,
  type OperationSummaryDto,
} from "@instatickit/shared";
import { and, asc, desc, eq, inArray, type SQL } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { assertAllowed, parseBody } from "../http";
import type { AppDeps, AppEnv } from "../types";

const uuid = z.uuid();
const MAX_LOG_LINES = 500;
const listQuery = z.object({
  projectId: z.uuid().optional(),
  instanceId: z.uuid().optional(),
  /** Only operations still queued or running. */
  active: z.enum(["true", "false"]).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

/** While an operation of this type runs again, the instance shows this status. */
const RUNNING_STATUS: Record<string, InstanceStatus> = {
  "instance.provision": "provisioning",
  "instance.redeploy": "updating",
  "instance.delete": "deleting",
};

type OperationRow = typeof operations.$inferSelect;

function toSummary(operation: OperationRow): OperationSummaryDto {
  return {
    id: operation.id,
    type: operation.operationType,
    status: operation.status,
    projectId: operation.projectId,
    instanceId: operation.instanceId,
    hostId: operation.hostId,
    attempt: operation.attempt,
    errorCode: operation.errorCode,
    errorMessage: operation.errorMessage,
    createdAt: operation.createdAt.toISOString(),
    startedAt: operation.startedAt?.toISOString() ?? null,
    finishedAt: operation.finishedAt?.toISOString() ?? null,
  };
}

/** Spec §9 operations endpoints: list, detail with timeline and logs, retry, cancel. */
export function operationRoutes({ db }: AppDeps) {
  const routes = new Hono<AppEnv>();

  async function load(c: Context<AppEnv>, permission: "operations:read" | "projects:deploy") {
    const { role, workspace } = c.get("auth");
    assertAllowed(can(role, permission));
    const id = uuid.safeParse(c.req.param("operationId"));
    const notFound = new AppError("NOT_FOUND", 404, "Operation not found.");
    if (!id.success) throw notFound;
    const [operation] = await db
      .select()
      .from(operations)
      .where(and(eq(operations.id, id.data), eq(operations.workspaceId, workspace.id)));
    if (!operation) throw notFound;
    return operation;
  }

  routes.get("/operations", async (c) => {
    const { role, workspace } = c.get("auth");
    assertAllowed(can(role, "operations:read"));
    const query = listQuery.safeParse(c.req.query());
    if (!query.success) throw new AppError("VALIDATION_FAILED", 400, "Invalid filters.");
    const filters: SQL[] = [eq(operations.workspaceId, workspace.id)];
    if (query.data.projectId) filters.push(eq(operations.projectId, query.data.projectId));
    if (query.data.instanceId) filters.push(eq(operations.instanceId, query.data.instanceId));
    if (query.data.active === "true") filters.push(inArray(operations.status, ["queued", "running"]));

    const rows = await db
      .select()
      .from(operations)
      .where(and(...filters))
      .orderBy(desc(operations.createdAt))
      .limit(query.data.limit);
    const body: ListResponse<OperationSummaryDto> = { items: rows.map(toSummary) };
    return c.json(body);
  });

  routes.get("/operations/:operationId", async (c) => {
    const operation = await load(c, "operations:read");
    const steps = await db
      .select()
      .from(operationSteps)
      .where(eq(operationSteps.operationId, operation.id))
      .orderBy(asc(operationSteps.position));
    const logs = (
      await db
        .select()
        .from(operationLogs)
        .where(eq(operationLogs.operationId, operation.id))
        .orderBy(desc(operationLogs.seq))
        .limit(MAX_LOG_LINES)
    ).reverse();

    const body: OperationDto = {
      ...toSummary(operation),
      steps: steps.map((step) => ({
        key: step.stepKey,
        label: step.label,
        status: step.status,
        attempt: step.attempt,
        errorCode: step.errorCode,
        errorMessage: step.errorMessage,
        startedAt: step.startedAt?.toISOString() ?? null,
        finishedAt: step.finishedAt?.toISOString() ?? null,
      })),
      logs: logs.map((log) => ({ seq: log.seq, stream: log.stream, line: log.line, createdAt: log.createdAt.toISOString() })),
    };
    return c.json(body);
  });

  /** Re-runs a failed or needs-attention operation from its first unfinished step. */
  routes.post("/operations/:operationId/retry", async (c) => {
    const operation = await load(c, "projects:deploy");
    const input = c.req.header("content-type")?.includes("application/json")
      ? await parseBody(c, retryOperationRequestSchema)
      : { confirmStepNotApplied: false };
    const { workspace, user } = c.get("auth");

    const result = await retryOperation(db, workspace.id, operation.id, { confirmStepNotApplied: input.confirmStepNotApplied });
    if (result === "not_retryable") {
      throw new AppError("CONFLICT", 409, "Only failed operations, or ones that need attention, can be retried.");
    }
    const status = RUNNING_STATUS[operation.operationType];
    if (status && operation.instanceId) {
      await db.update(instances).set({ status }).where(eq(instances.id, operation.instanceId));
    }
    await db.insert(activityEvents).values({
      workspaceId: workspace.id,
      projectId: operation.projectId,
      actorUserId: user.id,
      eventType: "operation.retried",
      summary: `${user.name} retried ${operation.operationType}${input.confirmStepNotApplied ? " after confirming the interrupted step had not run" : ""}`,
      metadataJson: { operationId: operation.id, confirmStepNotApplied: input.confirmStepNotApplied },
    });
    return c.json({ operationId: operation.id }, 202);
  });

  /** Cancels a queued operation, or asks a running one to stop at its next step. */
  routes.post("/operations/:operationId/cancel", async (c) => {
    const operation = await load(c, "projects:deploy");
    const result = await requestCancel(db, c.get("auth").workspace.id, operation.id);
    if (result === "finished") throw new AppError("CONFLICT", 409, "This operation has already finished.");
    return c.json({ result }, 202);
  });

  /** Workspace activity, newest first. */
  routes.get("/activity", async (c) => {
    const { role, workspace } = c.get("auth");
    assertAllowed(can(role, "operations:read"));
    const query = listQuery.safeParse(c.req.query());
    if (!query.success) throw new AppError("VALIDATION_FAILED", 400, "Invalid filters.");
    const filters: SQL[] = [eq(activityEvents.workspaceId, workspace.id)];
    if (query.data.projectId) filters.push(eq(activityEvents.projectId, query.data.projectId));

    const rows = await db
      .select({ event: activityEvents, actorName: users.name })
      .from(activityEvents)
      .leftJoin(users, eq(users.id, activityEvents.actorUserId))
      .where(and(...filters))
      .orderBy(desc(activityEvents.createdAt))
      .limit(query.data.limit);
    const body: ListResponse<ActivityEventDto> = {
      items: rows.map(({ event, actorName }) => ({
        id: event.id,
        eventType: event.eventType,
        summary: event.summary,
        projectId: event.projectId,
        actorName,
        createdAt: event.createdAt.toISOString(),
      })),
    };
    return c.json(body);
  });

  return routes;
}
