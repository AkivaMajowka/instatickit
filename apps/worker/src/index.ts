import { createDb } from "@instatickit/db";
import { startDriftChecks } from "@instatickit/drift";
import { createLogger, redact, secretBoxFromEnv } from "@instatickit/security";
import { hostname } from "node:os";
import { z } from "zod";
import { hostPreflightHandler } from "./handlers/host-preflight";
import { instaticKitDomainHandlers } from "./handlers/instatickit-domains";
import { instanceHandlers } from "./handlers/instances";
import { railwayHandlers } from "./handlers/railway";
import { renderHandlers } from "./handlers/render";
import { createWorker } from "./worker";

/**
 * The background process that runs operations. It never serves HTTP and does
 * not apply migrations: the API does that at boot, and the worker expects the
 * schema to be current. Operation handlers are registered here as they are built.
 */
const log = createLogger();

const envSchema = z.object({
  DATABASE_URL: z.string().min(1, "is required"),
  WORKER_ID: z.string().min(1).optional(),
  WORKER_SHUTDOWN_GRACE_MS: z.coerce.number().int().positive().default(30_000),
  /** Touched while the loop runs; the container health check reads it. */
  WORKER_HEARTBEAT_FILE: z.string().min(1).optional(),
  /** How edge proxies obtain certificates: Let's Encrypt (default) or Caddy's internal CA. */
  INSTATICKIT_EDGE_TLS: z.enum(["acme", "internal"]).default("acme"),
  INSTATICKIT_ACME_EMAIL: z.preprocess((value) => (value === "" ? undefined : value), z.email().optional()),
  /** How often sites are checked for resources changed or deleted outside InstaticKit. */
  WORKER_DRIFT_INTERVAL_MS: z.coerce.number().int().min(10_000).default(300_000),
});

try {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`);
    throw new Error(`Invalid configuration: ${problems.join("; ")}`);
  }
  const env = parsed.data;

  // Decrypts instance keys to validate deployment profiles; never sends them anywhere itself.
  const secretBox = secretBoxFromEnv(process.env);
  const { db, close } = createDb(env.DATABASE_URL);
  const edgeTls = env.INSTATICKIT_EDGE_TLS === "internal" ? ({ mode: "internal" } as const) : ({ mode: "acme", ...(env.INSTATICKIT_ACME_EMAIL ? { email: env.INSTATICKIT_ACME_EMAIL } : {}) } as const);
  const worker = createWorker({
    db,
    log,
    workerId: env.WORKER_ID ?? `${hostname()}:${process.pid}`,
    handlers: [hostPreflightHandler(db), ...instanceHandlers({ db, secretBox, edgeTls }), ...railwayHandlers({ db, secretBox }), ...renderHandlers({ db, secretBox }), ...instaticKitDomainHandlers({ db, edgeTls })],
    heartbeatFile: env.WORKER_HEARTBEAT_FILE,
  });

  const stopDriftChecks = startDriftChecks({ db, secretBox, intervalMs: env.WORKER_DRIFT_INTERVAL_MS, log });

  const shutdown = async (signal: string) => {
    log.info("shutting down", { signal });
    await stopDriftChecks();
    await worker.stop(env.WORKER_SHUTDOWN_GRACE_MS);
    await close();
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));

  await worker.start();
} catch (error) {
  log.error("worker startup failed", { error: redact.value(error) });
  process.exit(1);
}
