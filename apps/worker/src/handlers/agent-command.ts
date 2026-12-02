import {
  COMMAND_TIMEOUT_MS,
  commandResultSchemas,
  type CommandResult,
  type CommandType,
} from "@instatickit/agent-protocol";
import { hosts, type Db } from "@instatickit/db";
import { dispatchAgentCommand, waitForAgentCommand } from "@instatickit/hosts";
import { fatal, retryable, type StepContext } from "@instatickit/operations";
import { eq } from "drizzle-orm";

/** A host not heard from in this long is treated as offline rather than waited on. */
const OFFLINE_AFTER_MS = 2 * 60 * 1000;

/**
 * Commands that only look at the host. Their answer goes stale, so each
 * attempt asks again instead of reusing an earlier result.
 */
const OBSERVATIONS: ReadonlySet<CommandType> = new Set(["preflight", "probe_instance", "list_managed_resources", "check_certificate", "resolve_hostnames"]);

/** Step budget for a command: the agent's own budget plus room for delivery. */
export const stepTimeout = (type: CommandType) => COMMAND_TIMEOUT_MS[type] + 60_000;

/**
 * Sends one command to the operation's host and waits for the answer.
 * Commands that change the host are keyed by step, so a retried step attaches
 * to the same command and it takes effect once. Observations are keyed by
 * attempt as well, so a retry looks again rather than replaying an old answer.
 */
export async function runAgentCommand<T extends CommandType>(
  db: Db,
  ctx: StepContext<unknown>,
  stepKey: string,
  type: T,
  payload: unknown,
): Promise<CommandResult<T>> {
  const hostId = ctx.operation.hostId;
  if (!hostId) throw fatal("NO_HOST", "This operation is not attached to a host.");

  const [host] = await db.select().from(hosts).where(eq(hosts.id, hostId));
  if (!host || host.status === "revoked") throw fatal("HOST_REVOKED", "The host was removed or revoked.");
  if (!host.lastSeenAt || Date.now() - host.lastSeenAt.getTime() > OFFLINE_AFTER_MS) {
    throw retryable(
      "HOST_OFFLINE",
      `The agent on ${host.name} has not connected recently. If that server is gone for good, remove it under Hosting; its sites can then be deleted here.`,
      30_000,
    );
  }

  const command = await dispatchAgentCommand(db, {
    workspaceId: ctx.operation.workspaceId,
    hostId,
    operationId: ctx.operation.id,
    stepKey: OBSERVATIONS.has(type) ? `${stepKey}@${ctx.operation.attempt}` : stepKey,
    type,
    payload,
  });
  const outcome = await waitForAgentCommand(db, command.id, { signal: ctx.signal });
  if (outcome.status === "expired") {
    throw retryable("HOST_UNREACHABLE", `The agent on ${host.name} did not pick up "${type}" in time.`);
  }
  if (outcome.status === "failed") {
    const { code, message, retryable: canRetry } = outcome.error;
    throw canRetry ? retryable(code, message) : fatal(code, message);
  }
  return commandResultSchemas[type].parse(outcome.result) as CommandResult<T>;
}
