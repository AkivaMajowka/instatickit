import { users, workspaces } from "@instatickit/db";
import { AppError, can } from "@instatickit/shared";
import { eq } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { recordActivity } from "../activity";
import { requestClientAddress } from "../client-address";
import { assertAllowed, parseBody } from "../http";
import { clearSessionCookie, verifyPassword } from "../session";
import { BundleError, MIN_PASSPHRASE_LENGTH, openBundle, sealBundle } from "../transfer/bundle";
import { SnapshotError, applySnapshot, buildSnapshot } from "../transfer/snapshot";
import type { AppDeps, AppEnv } from "../types";

export const IMPORT_PATH = "/api/v1/setup/import";
/** Import from Settings: replaces everything in this install with the export. */
export const REPLACE_PATH = "/api/v1/import";
/** Typed by the owner to confirm replacing everything. */
export const REPLACE_CONFIRMATION = "replace";
/** An export can carry a long activity log and operation history. */
export const MAX_IMPORT_BYTES = 100 * 1024 * 1024;

const exportRequestSchema = z.object({
  password: z.string().min(1, "Enter your password"),
  passphrase: z.string().min(MIN_PASSPHRASE_LENGTH, `Use a passphrase of at least ${MIN_PASSPHRASE_LENGTH} characters`).max(500),
});

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * InstaticKit export and import (design: feasibility doc §24). Export is the
 * owner's, with their password; import replaces first-run setup on a fresh
 * install, so it needs the setup code.
 */
export function transferRoutes(deps: AppDeps) {
  const { db, secretBox, limiter, setupToken, trustedProxies, publicOrigin } = deps;
  const routes = new Hono<AppEnv>();

  routes.post("/export", async (c) => {
    const { role, user, workspace } = c.get("auth");
    assertAllowed(can(role, "workspace:update") && role === "owner");
    if (!limiter.consume(`export:${user.id}`, 10, 15 * 60_000)) throw new AppError("RATE_LIMITED", 429, "Too many attempts. Wait a few minutes and try again.");
    const input = await parseBody(c, exportRequestSchema);
    const [row] = await db.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.id, user.id));
    if (!row || !(await verifyPassword(input.password, row.passwordHash))) {
      throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", { password: "That isn't your password" });
    }
    let file: Buffer;
    try {
      file = await sealBundle(await buildSnapshot(db, secretBox), input.passphrase);
    } catch (error) {
      if (error instanceof SnapshotError) throw new AppError("CONFLICT", 409, error.message);
      throw error;
    }
    await recordActivity(db, { workspaceId: workspace.id, actorUserId: user.id, eventType: "workspace.exported", summary: `${user.name} exported InstaticKit` });
    c.header("Content-Type", "application/octet-stream");
    c.header("Content-Disposition", `attachment; filename="instatickit-${new Date().toISOString().slice(0, 10)}.instatickit"`);
    c.header("Cache-Control", "no-store");
    return c.body(new Uint8Array(file));
  });

  /**
   * Replaces everything in this install with an export from another one
   * (feasibility doc §27): owner only, with their password, the file's
   * passphrase and a typed confirmation. Everyone, the owner included, is
   * signed out; the imported accounts sign in afterwards. Sites keep running
   * where they are; Docker hosts enrolled here lose their connection unless
   * the export carries them.
   */
  routes.post("/import", async (c) => {
    const { role, user } = c.get("auth");
    assertAllowed(role === "owner");
    if (!limiter.consume(`import:${user.id}`, 10, 15 * 60_000)) throw new AppError("RATE_LIMITED", 429, "Too many attempts. Wait a few minutes and try again.");
    const form = await c.req.parseBody();
    const field = (name: string) => (typeof form[name] === "string" ? (form[name] as string) : "");
    const file = form.file;
    if (field("confirm").trim().toLowerCase() !== REPLACE_CONFIRMATION) {
      throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", { confirm: `Type ${REPLACE_CONFIRMATION} to confirm` });
    }
    const [row] = await db.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.id, user.id));
    if (!row || !(await verifyPassword(field("password"), row.passwordHash))) {
      throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", { password: "That isn't your password" });
    }
    if (!(file instanceof File)) throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", { file: "Choose an InstaticKit export file (.instatickit)" });

    let snapshot: unknown;
    try {
      snapshot = await openBundle(Buffer.from(await file.arrayBuffer()), field("passphrase"));
    } catch (error) {
      if (error instanceof BundleError) {
        throw new AppError("VALIDATION_FAILED", 400, error.message, error.code === "WRONG_PASSPHRASE_OR_DAMAGED" ? { passphrase: error.message } : { file: error.message });
      }
      throw error;
    }
    let result: { users: number; sites: number };
    try {
      result = await applySnapshot(db, secretBox, snapshot, { replace: true });
    } catch (error) {
      if (error instanceof SnapshotError) {
        throw new AppError(error.code === "OPERATIONS_RUNNING" ? "CONFLICT" : "VALIDATION_FAILED", error.code === "OPERATIONS_RUNNING" ? 409 : 400, error.message);
      }
      throw error;
    }
    const [workspace] = await db.select({ id: workspaces.id }).from(workspaces).limit(1);
    if (workspace) {
      await recordActivity(db, { workspaceId: workspace.id, actorUserId: null, eventType: "workspace.imported", summary: `This InstaticKit was replaced with an import (${result.sites} sites, ${result.users} accounts)` });
    }
    clearSessionCookie(c, publicOrigin);
    return c.json(result);
  });

  /** Restores an export into this fresh install, in place of first-run setup. */
  routes.post("/setup/import", async (c: Context<AppEnv>) => {
    if (!limiter.consume(`setup:${requestClientAddress(c, trustedProxies)}`, 20, 15 * 60_000)) {
      throw new AppError("RATE_LIMITED", 429, "Too many attempts. Wait a few minutes and try again.");
    }
    const form = await c.req.parseBody();
    const supplied = typeof form.setupToken === "string" ? form.setupToken : "";
    const passphrase = typeof form.passphrase === "string" ? form.passphrase : "";
    const file = form.file;
    const [existing] = await db.select({ id: users.id }).from(users).limit(1);
    if (existing) throw new AppError("SETUP_ALREADY_COMPLETE", 409, "This InstaticKit installation is already set up.");
    if (!timingSafeEqual(digest(supplied), digest(setupToken))) {
      throw new AppError("VALIDATION_FAILED", 400, "The setup code is not correct.", { setupToken: "Copy the setup code exactly as printed in the InstaticKit logs" });
    }
    if (!(file instanceof File)) throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", { file: "Choose an InstaticKit export file (.instatickit)" });

    let snapshot: unknown;
    try {
      snapshot = await openBundle(Buffer.from(await file.arrayBuffer()), passphrase);
    } catch (error) {
      if (error instanceof BundleError) {
        throw new AppError("VALIDATION_FAILED", 400, error.message, error.code === "WRONG_PASSPHRASE_OR_DAMAGED" ? { passphrase: error.message } : { file: error.message });
      }
      throw error;
    }
    try {
      const result = await applySnapshot(db, secretBox, snapshot);
      return c.json(result, 201);
    } catch (error) {
      if (error instanceof SnapshotError) {
        throw error.code === "NOT_EMPTY" ? new AppError("SETUP_ALREADY_COMPLETE", 409, error.message) : new AppError("VALIDATION_FAILED", 400, error.message);
      }
      throw error;
    }
  });

  return routes;
}
