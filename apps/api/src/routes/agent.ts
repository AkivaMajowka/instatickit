import {
  AGENT_HEADERS,
  AGENT_PATHS,
  claimResponseSchema,
  commandResultRequestSchema,
  enrollRequestSchema,
  heartbeatRequestSchema,
  localEnrollRequestSchema,
  verifyAgentSignature,
  type EnrollResponse,
} from "@instatickit/agent-protocol";
import {
  AgentAuthError,
  HostError,
  authenticateAgentRequest,
  claimAgentCommand,
  completeAgentCommand,
  enrollHost,
  enrollLocalHost,
  instanceSecretResolver,
  recordHeartbeat,
} from "@instatickit/hosts";
import { AppError } from "@instatickit/shared";
import { Hono, type Context } from "hono";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { requestClientAddress } from "../client-address";
import type { InstaticKitAddresses } from "../instatickit-addresses";
import type { AppDeps, AppEnv } from "../types";

const MAX_LONG_POLL_MS = 25_000;
const LONG_POLL_INTERVAL_MS = 500;
const claimRequestSchema = z.object({ waitMs: z.number().int().min(0).max(MAX_LONG_POLL_MS).default(0) }).strict();

/**
 * The path the agent signed, query string included, so that no part of the
 * request line can be altered without breaking the signature.
 */
function signedPath(c: Context): string {
  const url = new URL(c.req.url);
  return url.pathname + url.search;
}

/** Hosts with a long-poll in progress; a second concurrent claim does not wait. */
const activeClaims = new Map<string, number>();

const unauthorized = () => new AppError("UNAUTHENTICATED", 401, "Agent authentication failed.");
const invalidBody = () => new AppError("VALIDATION_FAILED", 400, "The request body does not match the agent protocol.");

function parseJson<S extends z.ZodType>(schema: S, body: string): z.output<S> {
  let raw: unknown;
  try {
    raw = JSON.parse(body || "{}");
  } catch {
    throw invalidBody();
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw invalidBody();
  return parsed.data;
}

/**
 * The channel host agents use. It never accepts session cookies: every request
 * is authenticated by the agent's signature, and the agent always initiates the
 * connection, so hosts need no inbound port.
 */
/** Equal-time comparison of two secrets of any length. */
function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}

export function agentRoutes(deps: AppDeps & { addresses: InstaticKitAddresses }) {
  const { db, limiter, trustedProxies, secretBox, localAgentSecretFile, addresses } = deps;
  const routes = new Hono<AppEnv>();
  const resolveSecrets = instanceSecretResolver(db, secretBox);

  async function authenticated(c: Context<AppEnv>) {
    const body = await c.req.text();
    try {
      const host = await authenticateAgentRequest(db, {
        headers: (name) => c.req.header(name),
        method: c.req.method,
        path: signedPath(c),
        body,
      });
      return { host, body };
    } catch (error) {
      if (error instanceof AgentAuthError) {
        // The reason is logged for operators but never told to the caller.
        c.get("log").warn("agent authentication failed", { reason: error.reason });
        throw unauthorized();
      }
      throw error;
    }
  }

  /** A request signed by the key it registers (proof of possession), rate-limited per address. */
  async function enrollment(c: Context<AppEnv>) {
    if (!limiter.consume(`enroll:${requestClientAddress(c, trustedProxies)}`, 20, 15 * 60 * 1000)) {
      throw new AppError("RATE_LIMITED", 429, "Too many enrollment attempts. Wait a few minutes and try again.");
    }
    const body = await c.req.text();
    const publicKey = c.req.header(AGENT_HEADERS.publicKey);
    if (!publicKey) throw unauthorized();
    const check = verifyAgentSignature({
      publicKey,
      headers: (name) => c.req.header(name),
      method: c.req.method,
      path: signedPath(c),
      body,
    });
    if (!check.ok) {
      c.get("log").warn("agent enrollment signature rejected", { reason: check.reason });
      throw unauthorized();
    }
    return { body, publicKey };
  }

  function enrollmentError(error: unknown): never {
    if (!(error instanceof HostError)) throw error;
    if (error.code === "AGENT_KEY_IN_USE") throw new AppError("CONFLICT", 409, error.message);
    if (error.code === "INVALID_AGENT_KEY") throw new AppError("VALIDATION_FAILED", 400, error.message);
    if (error.code === "SETUP_PENDING") throw new AppError("CONFLICT", 409, error.message);
    throw new AppError("UNAUTHENTICATED", 401, error.message);
  }

  routes.post(AGENT_PATHS.enroll, async (c) => {
    const { body, publicKey } = await enrollment(c);
    const input = parseJson(enrollRequestSchema, body);
    try {
      const host = await enrollHost(db, { token: input.token, publicKey, facts: input.facts });
      c.get("log").info("agent enrolled", { hostId: host.id });
      const response: EnrollResponse = { hostId: host.id, hostName: host.name };
      return c.json(response, 201);
    } catch (error) {
      enrollmentError(error);
    }
  });

  /**
   * The agent on InstaticKit's own server connects by itself. It proves it runs next to the
   * app with the secret it wrote into a volume only the two of them mount; anyone who can
   * read that volume already controls the server.
   */
  routes.post(AGENT_PATHS.localEnroll, async (c) => {
    const { body, publicKey } = await enrollment(c);
    const input = parseJson(localEnrollRequestSchema, body);
    let expected: string | null = null;
    if (localAgentSecretFile) expected = (await readFile(localAgentSecretFile, "utf8").catch(() => "")).trim() || null;
    if (!expected) throw new AppError("NOT_FOUND", 404, "This InstaticKit doesn't accept local connections.");
    if (!sameSecret(input.localSecret, expected)) {
      c.get("log").warn("local agent secret rejected");
      throw unauthorized();
    }
    try {
      const host = await enrollLocalHost(db, { publicKey, facts: input.facts, installHostname: addresses.installHostname });
      c.get("log").info("local agent connected", { hostId: host.id });
      const response: EnrollResponse = { hostId: host.id, hostName: host.name };
      return c.json(response, 201);
    } catch (error) {
      enrollmentError(error);
    }
  });

  routes.post(AGENT_PATHS.heartbeat, async (c) => {
    const { host, body } = await authenticated(c);
    const { facts, inventory } = parseJson(heartbeatRequestSchema, body);
    await recordHeartbeat(db, host.id, facts, inventory);
    return c.body(null, 204);
  });

  routes.post(AGENT_PATHS.claim, async (c) => {
    const { host, body } = await authenticated(c);
    const requested = parseJson(claimRequestSchema, body).waitMs;
    // One waiting claim per host bounds the database polling any one agent can cause.
    const waitMs = (activeClaims.get(host.id) ?? 0) > 0 ? 0 : requested;
    const deadline = Date.now() + waitMs;
    activeClaims.set(host.id, (activeClaims.get(host.id) ?? 0) + 1);
    try {
      for (;;) {
        const command = await claimAgentCommand(db, host.id, { resolveSecrets });
        if (command || Date.now() >= deadline || c.req.raw.signal.aborted) {
          return c.json(claimResponseSchema.parse({ command }));
        }
        await Bun.sleep(Math.min(LONG_POLL_INTERVAL_MS, Math.max(0, deadline - Date.now())));
      }
    } finally {
      const remaining = (activeClaims.get(host.id) ?? 1) - 1;
      if (remaining > 0) activeClaims.set(host.id, remaining);
      else activeClaims.delete(host.id);
    }
  });

  routes.post(AGENT_PATHS.result, async (c) => {
    const { host, body } = await authenticated(c);
    const result = parseJson(commandResultRequestSchema, body);
    const outcome = await completeAgentCommand(db, host.id, result);
    if (outcome === "stale") {
      throw new AppError("CONFLICT", 409, "This command was reassigned; the result was discarded.");
    }
    if (outcome === "invalid_result") {
      throw new AppError("VALIDATION_FAILED", 400, "The result does not match the command's protocol.");
    }
    return c.body(null, 204);
  });

  return routes;
}
