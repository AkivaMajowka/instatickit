import { createDb, runMigrations, users } from "@instatickit/db";
import { createLogger, redact, secretBoxFromEnv } from "@instatickit/security";
import { randomBytes } from "node:crypto";
import { createApp } from "./app";
import { parseTrustedProxies } from "./client-address";
import { loadConfig } from "./config";
import { createRateLimiter } from "./rate-limit";

const log = createLogger();

/**
 * Prints the one-time setup code. This deliberately bypasses the redacting
 * logger: reading container logs already requires access to the host, and the
 * code stops working once the owner account exists.
 */
function printSetupCode(code: string) {
  console.log(
    [
      "",
      "  InstaticKit is not set up yet.",
      `  Setup code: ${code}`,
      "  Enter it on the setup page to create the owner account.",
      "  A new code is printed on every restart until setup is complete.",
      "",
    ].join("\n"),
  );
}

try {
  const config = loadConfig(process.env);
  // Fail at boot on a missing or malformed master key, not at first use.
  const secretBox = secretBoxFromEnv(process.env);
  const trustedProxies = parseTrustedProxies(config.trustedProxyCidrs);

  await runMigrations(config.databaseUrl);
  const { db, close } = createDb(config.databaseUrl);

  const [existingUser] = await db.select({ id: users.id }).from(users).limit(1);
  const setupToken = config.setupToken ?? randomBytes(18).toString("base64url");
  if (!existingUser && !config.setupToken) printSetupCode(setupToken);

  const server = Bun.serve({
    port: config.port,
    fetch: createApp({
      db,
      log,
      publicOrigin: config.publicOrigin,
      webDistDir: config.webDistDir,
      limiter: createRateLimiter(),
      setupToken,
      trustedProxies,
      secretBox,
      localAgentSecretFile: config.localAgentSecretFile,
    }).fetch,
  });
  log.info("listening", { port: server.port, publicOrigin: config.publicOrigin });

  const shutdown = async (signal: string) => {
    log.info("shutting down", { signal });
    await server.stop();
    await close();
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
} catch (error) {
  log.error("startup failed", { error: redact.value(error) });
  process.exit(1);
}
