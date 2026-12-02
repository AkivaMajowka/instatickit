import { AppError } from "@instatickit/shared";
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { serveStatic } from "hono/bun";
import { secureHeaders } from "hono/secure-headers";
import { authenticate, authRoutes } from "./routes/auth";
import { agentRoutes } from "./routes/agent";
import { hostRoutes } from "./routes/hosts";
import { instanceRoutes } from "./routes/instances";
import { providerRoutes } from "./routes/providers";
import { IMPORT_PATH, MAX_IMPORT_BYTES, REPLACE_PATH, transferRoutes } from "./routes/transfer";
import { operationRoutes } from "./routes/operations";
import { projectRoutes } from "./routes/projects";
import { adoptRoutes } from "./routes/adopt";
import { workspaceRoutes } from "./routes/workspace";
import { releaseRoutes } from "./routes/releases";
import { instaticKitRoutes } from "./routes/instatickit";
import { InstaticKitAddresses } from "./instatickit-addresses";
import type { AppDeps, AppEnv } from "./types";

/**
 * The only API routes reachable without a session. Everything else under
 * /api/v1 requires authentication, including routes added later.
 */
export const PUBLIC_API_ROUTES: ReadonlySet<string> = new Set([
  "GET /api/v1/setup/status",
  "POST /api/v1/setup",
  "POST /api/v1/auth/login",
  "POST /api/v1/setup/import",
  "POST /api/v1/auth/reset-password",
  "POST /api/v1/auth/invitation",
  "POST /api/v1/auth/accept-invitation",
]);

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const MAX_BODY_BYTES = 64 * 1024;
/** Inventory results can list thousands of resources. */
const MAX_AGENT_BODY_BYTES = 1024 * 1024;

export function createApp(appDeps: AppDeps) {
  const { db, log, publicOrigin, webDistDir } = appDeps;
  const deps = { ...appDeps, addresses: new InstaticKitAddresses(db, publicOrigin) };
  const app = new Hono<AppEnv>();

  app.use("*", async (c, next) => {
    const requestId = crypto.randomUUID();
    const requestLog = log.child({ requestId });
    c.set("log", requestLog);
    const startedAt = performance.now();
    await next();
    c.header("X-Request-Id", requestId);
    // c.req.path excludes the query string, which is where tokens tend to end up.
    requestLog.info("request", {
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      durationMs: Math.round(performance.now() - startedAt),
    });
  });

  app.use(
    "*",
    secureHeaders({
      // TLS is terminated by the reverse proxy, which owns HSTS policy.
      strictTransportSecurity: false,
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", "data:"],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    }),
  );

  app.get("/healthz", async (c) => {
    try {
      await db.execute(sql`select 1`);
      return c.json({ status: "ok" });
    } catch (error) {
      c.get("log").error("health check failed", { error });
      return c.json({ status: "unavailable" }, 503);
    }
  });

  app.use("/api/*", async (c, next) => {
    // InstaticKit's install origin, or one of the domains added in Settings.
    if (MUTATING_METHODS.has(c.req.method) && !(await deps.addresses.allows(c.req.header("origin")))) {
      throw new AppError("CSRF_REJECTED", 403, "This request came from an untrusted origin.");
    }
    await next();
  });

  const limitBody = (maxSize: number) =>
    bodyLimit({
      maxSize,
      onError: () => {
        throw new AppError("VALIDATION_FAILED", 400, "The request body is too large.");
      },
    });
  const apiBodyLimit = limitBody(MAX_BODY_BYTES);
  const importBodyLimit = limitBody(MAX_IMPORT_BYTES);
  // Every API body is small, except an uploaded InstaticKit export.
  app.use("/api/*", (c, next) => (c.req.path === IMPORT_PATH || c.req.path === REPLACE_PATH ? importBodyLimit(c, next) : apiBodyLimit(c, next)));

  app.use("/api/v1/*", async (c, next) => {
    if (!PUBLIC_API_ROUTES.has(`${c.req.method} ${c.req.path}`)) {
      c.set("auth", await authenticate(c, db));
    }
    await next();
  });

  app.route("/api/v1", authRoutes(deps));
  app.route("/api/v1", workspaceRoutes(deps));
  app.route("/api/v1", adoptRoutes(deps));
  app.route("/api/v1", projectRoutes(deps));
  app.route("/api/v1", hostRoutes(deps));
  app.route("/api/v1", instanceRoutes(deps));
  app.route("/api/v1", providerRoutes(deps));
  app.route("/api/v1", operationRoutes(deps));
  app.route("/api/v1", transferRoutes(deps));
  app.route("/api/v1", releaseRoutes(deps));
  app.route("/api/v1", instaticKitRoutes(deps));

  // Signed agent channel: no cookies, so no CSRF check and no session.
  app.use(
    "/agent/*",
    bodyLimit({
      maxSize: MAX_AGENT_BODY_BYTES,
      onError: () => {
        throw new AppError("VALIDATION_FAILED", 400, "The request body is too large.");
      },
    }),
  );
  app.route("/", agentRoutes(deps));
  app.all("/agent/*", () => {
    throw new AppError("NOT_FOUND", 404, "Not found.");
  });

  app.all("/api/*", () => {
    throw new AppError("NOT_FOUND", 404, "Not found.");
  });

  if (webDistDir) {
    app.use("*", serveStatic({ root: webDistDir }));
    // Client-side routes all resolve to the SPA entry point.
    app.get("*", serveStatic({ path: `${webDistDir}/index.html` }));
  }

  app.notFound((c) => c.json(new AppError("NOT_FOUND", 404, "Not found.").toEnvelope(), 404));

  app.onError((error, c) => {
    if (error instanceof AppError) {
      return c.json(error.toEnvelope(), error.status);
    }
    c.get("log").error("unhandled error", { error });
    return c.json(
      new AppError("INTERNAL_ERROR", 500, "Something went wrong. Try again.").toEnvelope(),
      500,
    );
  });

  return app;
}
