import {
  COMMAND_TIMEOUT_MS,
  commandPayloadSchemas,
  commandResultSchemas,
  isCommandType,
  referencedSecrets,
  type AgentSecretName,
  type ClaimedCommand,
  type CommandError,
  type CommandResultRequest,
  type CommandType,
} from "@instatickit/agent-protocol";
import { agentCommands, type Db } from "@instatickit/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { HostError } from "./errors";

export type AgentCommandRow = typeof agentCommands.$inferSelect;

/** How long a command stays deliverable when the host is not polling. */
export const DEFAULT_COMMAND_TTL_MS = 10 * 60 * 1000;

/**
 * Queues a command for an agent, keyed by (operation, step). Calling it again
 * for the same step attaches to the existing command, so a retried step never
 * creates a second one. A command that failed or expired is re-queued in place.
 */
export async function dispatchAgentCommand<T extends CommandType>(
  db: Db,
  input: {
    workspaceId: string;
    hostId: string;
    operationId: string;
    stepKey: string;
    type: T;
    payload: unknown;
    ttlMs?: number;
  },
): Promise<AgentCommandRow> {
  const payload = commandPayloadSchemas[input.type].safeParse(input.payload);
  if (!payload.success) throw new HostError("INVALID_COMMAND", `Invalid ${input.type} payload`);
  const timeoutMs = COMMAND_TIMEOUT_MS[input.type];
  const notAfter = sql`now() + make_interval(secs => ${(input.ttlMs ?? DEFAULT_COMMAND_TTL_MS) / 1000}::double precision)`;

  await db
    .insert(agentCommands)
    .values({
      workspaceId: input.workspaceId,
      hostId: input.hostId,
      operationId: input.operationId,
      stepKey: input.stepKey,
      commandType: input.type,
      payloadJson: payload.data as Record<string, unknown>,
      secretRefs: referencedSecrets(payload.data),
      timeoutMs,
      notAfter,
    })
    .onConflictDoUpdate({
      target: [agentCommands.operationId, agentCommands.stepKey],
      set: {
        status: "queued",
        payloadJson: payload.data as Record<string, unknown>,
        secretRefs: referencedSecrets(payload.data),
        timeoutMs,
        notAfter,
        leaseExpiresAt: null,
        claimedAt: null,
        finishedAt: null,
        resultJson: null,
        errorCode: null,
        errorMessage: null,
        errorRetryable: null,
      },
      setWhere: inArray(agentCommands.status, ["failed", "cancelled"]),
    });

  const [row] = await db
    .select()
    .from(agentCommands)
    .where(and(eq(agentCommands.operationId, input.operationId), eq(agentCommands.stepKey, input.stepKey)));
  if (!row) throw new Error("Command missing after dispatch");
  if (row.hostId !== input.hostId || row.commandType !== input.type) {
    throw new HostError("COMMAND_CONFLICT", `Step ${input.stepKey} already dispatched a different command`);
  }
  return row;
}

/**
 * Hands the oldest deliverable command to the agent: queued, or claimed by an
 * earlier attempt whose lease ran out. Never after its `not_after` deadline.
 */
export type SecretResolver = (input: {
  hostId: string;
  workspaceId: string;
  payload: Record<string, unknown>;
  names: AgentSecretName[];
}) => Promise<Partial<Record<AgentSecretName, string>>>;

export async function claimAgentCommand(
  db: Db,
  hostId: string,
  options: { resolveSecrets?: SecretResolver } = {},
): Promise<ClaimedCommand | null> {
  const rows = await db.execute<{
    id: string;
    workspace_id: string;
    attempt: number;
    command_type: string;
    payload_json: Record<string, unknown>;
    secret_refs: AgentSecretName[];
    timeout_ms: number;
  }>(sql`
    update agent_commands
    set status = 'claimed',
        attempt = attempt + 1,
        claimed_at = now(),
        lease_expires_at = now() + make_interval(secs => timeout_ms / 1000.0)
    where id = (
      select id from agent_commands
      where host_id = ${hostId}
        and not_after > now()
        and (status = 'queued' or (status = 'claimed' and lease_expires_at < now()))
      order by created_at
      for update skip locked
      limit 1
    )
    returning id, workspace_id, attempt, command_type, payload_json, secret_refs, timeout_ms`);
  const row = rows[0];
  if (!row) return null;

  let secrets: Partial<Record<AgentSecretName, string>> = {};
  if (row.secret_refs.length > 0) {
    try {
      if (!options.resolveSecrets) throw new Error("No secret resolver configured");
      secrets = await options.resolveSecrets({
        hostId,
        workspaceId: row.workspace_id,
        payload: row.payload_json,
        names: row.secret_refs,
      });
    } catch (error) {
      // Never hand out a command whose secrets cannot be provided; fail it instead.
      await db
        .update(agentCommands)
        .set({
          status: "failed",
          finishedAt: sql`now()`,
          leaseExpiresAt: null,
          errorCode: "SECRET_UNAVAILABLE",
          errorMessage: error instanceof HostError ? error.message : "The command's secrets could not be provided.",
          errorRetryable: false,
        })
        .where(eq(agentCommands.id, row.id));
      return claimAgentCommand(db, hostId, options);
    }
  }

  return {
    id: row.id,
    attempt: row.attempt,
    type: row.command_type,
    payload: row.payload_json,
    timeoutMs: row.timeout_ms,
    secrets,
  };
}

export type CompleteResult = "accepted" | "stale" | "invalid_result";

/**
 * Records an agent's answer. Only the attempt that currently holds the claim
 * may answer; a late reply from an earlier delivery is discarded. Results are
 * validated here as well, because the agent's output crosses a trust boundary.
 */
export async function completeAgentCommand(db: Db, hostId: string, request: CommandResultRequest): Promise<CompleteResult> {
  const current = and(
    eq(agentCommands.id, request.commandId),
    eq(agentCommands.hostId, hostId),
    eq(agentCommands.status, "claimed"),
    eq(agentCommands.attempt, request.attempt),
  );
  const [row] = await db.select().from(agentCommands).where(current);
  if (!row) return "stale";

  if (request.status === "succeeded") {
    const schema = isCommandType(row.commandType) ? commandResultSchemas[row.commandType] : null;
    const parsed = schema?.safeParse(request.result);
    if (!parsed?.success) {
      await db
        .update(agentCommands)
        .set({
          status: "failed",
          finishedAt: sql`now()`,
          leaseExpiresAt: null,
          errorCode: "INVALID_RESULT",
          errorMessage: "The agent returned a result that does not match the protocol.",
          errorRetryable: false,
        })
        .where(current);
      return "invalid_result";
    }
    const updated = await db
      .update(agentCommands)
      .set({ status: "succeeded", finishedAt: sql`now()`, leaseExpiresAt: null, resultJson: parsed.data as Record<string, unknown> })
      .where(current)
      .returning({ id: agentCommands.id });
    return updated.length ? "accepted" : "stale";
  }

  const updated = await db
    .update(agentCommands)
    .set({
      status: "failed",
      finishedAt: sql`now()`,
      leaseExpiresAt: null,
      errorCode: request.error.code,
      errorMessage: request.error.message,
      errorRetryable: request.error.retryable,
    })
    .where(current)
    .returning({ id: agentCommands.id });
  return updated.length ? "accepted" : "stale";
}

export type CommandOutcome =
  | { status: "succeeded"; result: Record<string, unknown> }
  | { status: "failed"; error: CommandError }
  /** Nobody picked it up before its deadline; it will never run. */
  | { status: "expired" };

function abortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

/** Polls until the agent answers or the command can no longer be delivered. */
export async function waitForAgentCommand(
  db: Db,
  commandId: string,
  options: { signal?: AbortSignal; pollMs?: number } = {},
): Promise<CommandOutcome> {
  for (;;) {
    const [row] = await db.select().from(agentCommands).where(eq(agentCommands.id, commandId));
    if (!row) throw new HostError("INVALID_COMMAND", "Command not found");
    if (row.status === "succeeded") return { status: "succeeded", result: row.resultJson ?? {} };
    if (row.status === "failed" || row.status === "cancelled") {
      return {
        status: "failed",
        error: {
          code: row.errorCode ?? "COMMAND_CANCELLED",
          message: row.errorMessage ?? "The command was cancelled.",
          retryable: row.errorRetryable ?? false,
        },
      };
    }

    const expired = await db
      .update(agentCommands)
      .set({ status: "cancelled", finishedAt: sql`now()`, errorCode: "COMMAND_EXPIRED", errorMessage: "No agent ran the command before its deadline." })
      .where(
        and(
          eq(agentCommands.id, commandId),
          sql`${agentCommands.notAfter} <= now()`,
          sql`(${agentCommands.status} = 'queued' or (${agentCommands.status} = 'claimed' and ${agentCommands.leaseExpiresAt} < now()))`,
        ),
      )
      .returning({ id: agentCommands.id });
    if (expired.length) return { status: "expired" };

    await abortable(options.pollMs ?? 500, options.signal);
  }
}
