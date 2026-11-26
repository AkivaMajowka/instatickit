import type { Db } from "@instatickit/db";
import {
  claimNextOperation,
  failClaimedOperation,
  runOperation,
  type AnyOperationHandler,
  type RunnerOptions,
} from "@instatickit/operations";
import type { Logger } from "@instatickit/security";

export type WorkerOptions = {
  db: Db;
  log: Logger;
  workerId: string;
  handlers: readonly AnyOperationHandler[];
  leaseMs?: number;
  pollMs?: number;
  /**
   * Touched as the loop runs, for container health checks: a stale file means
   * the loop is stuck or dead. Written at most every 10 seconds.
   */
  heartbeatFile?: string;
  defaultStepTimeoutMs?: number;
  backoffMs?: RunnerOptions["backoffMs"];
};

export type Worker = {
  /** Resolves when the loop exits after stop(). */
  start(): Promise<void>;
  /**
   * Stops claiming new work. The step in progress is allowed to finish, then
   * its operation is handed back to the queue. After `graceMs` the worker
   * gives up waiting; the lease then expires and another worker reconciles.
   */
  stop(graceMs?: number): Promise<void>;
};

export function createWorker(options: WorkerOptions): Worker {
  const { db, log, workerId } = options;
  const leaseMs = options.leaseMs ?? 30_000;
  const pollMs = options.pollMs ?? 1_000;

  const handlers = new Map<string, AnyOperationHandler>();
  for (const handler of options.handlers) {
    if (handlers.has(handler.type)) throw new Error(`Two handlers registered for ${handler.type}`);
    handlers.set(handler.type, handler);
  }

  let stopping = false;
  let wake: (() => void) | undefined;
  let loop: Promise<void> | undefined;

  const idle = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms * (0.75 + Math.random() * 0.5));
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  /** Runs at most one operation. Returns whether there was work. */
  async function tick(): Promise<boolean> {
    const operation = await claimNextOperation(db, workerId, leaseMs);
    if (!operation) return false;

    const handler = handlers.get(operation.operationType);
    if (!handler) {
      await failClaimedOperation(
        db,
        operation,
        "UNKNOWN_OPERATION_TYPE",
        `This worker has no handler for "${operation.operationType}".`,
      );
      return true;
    }

    await runOperation(db, operation, handler, {
      workerId,
      leaseMs,
      log,
      defaultStepTimeoutMs: options.defaultStepTimeoutMs,
      backoffMs: options.backoffMs,
      shouldStop: () => stopping,
    });
    return true;
  }

  return {
    start() {
      loop ??= (async () => {
        log.info("worker started", { workerId, handlers: [...handlers.keys()] });
        let lastBeat = 0;
        while (!stopping) {
          if (options.heartbeatFile && Date.now() - lastBeat >= 10_000) {
            lastBeat = Date.now();
            await Bun.write(options.heartbeatFile, new Date().toISOString()).catch((error: unknown) =>
              log.warn("could not write the heartbeat file", { error }),
            );
          }
          try {
            if (!(await tick())) await idle(pollMs);
          } catch (error) {
            log.error("worker tick failed", { error });
            await idle(pollMs);
          }
        }
        log.info("worker stopped", { workerId });
      })();
      return loop;
    },

    async stop(graceMs = 30_000) {
      stopping = true;
      wake?.();
      if (!loop) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const gaveUp = await Promise.race([
        loop.then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), graceMs);
        }),
      ]);
      clearTimeout(timer);
      if (gaveUp) log.warn("worker stopped before its current step finished", { graceMs });
    },
  };
}
