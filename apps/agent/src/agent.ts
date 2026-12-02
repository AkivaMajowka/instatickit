import type { Logger } from "@instatickit/security";
import { DockerApiError, DockerUnavailableError } from "./docker";
import { executeCommand, type ExecutorDeps } from "./executor";
import { InstaticKitError, type InstaticKitClient } from "./instatickit-client";
import { factsOptions } from "./executor";
import { collectFacts, listManagedResources } from "./inspect";

export type AgentLoopOptions = {
  client: InstaticKitClient;
  executor: ExecutorDeps;
  log: Logger;
  signal: AbortSignal;
  heartbeatMs?: number;
  longPollMs?: number;
  /** Upper bound for the delay after repeated errors. */
  maxBackoffMs?: number;
};

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

/**
 * The agent's main loop: heartbeat, long-poll for a command, run it, report.
 * Network and Docker failures back off and retry; nothing here exits the
 * process except the abort signal.
 */
export async function runAgentLoop(options: AgentLoopOptions): Promise<void> {
  const { client, executor, log, signal } = options;
  const heartbeatMs = options.heartbeatMs ?? 30_000;
  const longPollMs = options.longPollMs ?? 20_000;
  const maxBackoffMs = options.maxBackoffMs ?? 60_000;
  let lastHeartbeat = 0;
  let failures = 0;

  while (!signal.aborted) {
    try {
      if (Date.now() - lastHeartbeat >= heartbeatMs) {
        lastHeartbeat = Date.now();
        try {
          const facts = await collectFacts(executor.docker, factsOptions(executor), signal);
          // The inventory lets InstaticKit notice resources removed outside it; a failed listing just leaves it out.
          const inventory = await listManagedResources(executor.docker, signal).then(
            (result) => result.resources,
            () => undefined,
          );
          await client.heartbeat(facts, signal, inventory);
        } catch (error) {
          // A broken Docker must not stop the agent taking commands: InstaticKit
          // then gets an explicit DOCKER_UNAVAILABLE answer instead of silence.
          // Claiming still tells InstaticKit the agent itself is alive.
          if (!(error instanceof DockerUnavailableError || error instanceof DockerApiError)) throw error;
          log.warn("Docker is unreachable; skipping this heartbeat", { error: error.message });
        }
      }

      const command = await client.claim(longPollMs, signal);
      if (command) {
        log.info("running command", { commandId: command.id, type: command.type, attempt: command.attempt });
        const result = await executeCommand(command, executor);
        const accepted = await client.submitResult(result, signal);
        log.info("command finished", {
          commandId: command.id,
          status: result.status,
          ...(result.status === "failed" ? { errorCode: result.error.code } : {}),
          ...(accepted ? {} : { discarded: true }),
        });
      }
      failures = 0;
    } catch (error) {
      if (signal.aborted) break;
      failures++;
      const delay = Math.min(maxBackoffMs, 1000 * 2 ** Math.min(failures - 1, 6));
      if (error instanceof InstaticKitError && error.status === 401) {
        log.error("InstaticKit rejected this agent; it may have been revoked", { retryInMs: delay });
      } else {
        log.warn("agent loop error", { error, retryInMs: delay });
      }
      await sleep(delay, signal);
    }
  }
  log.info("agent stopped");
}
