import { backups, instanceSecrets, operations, type Db } from "@instatickit/db";
import { StepFailure, defineOperation, fatal, type FinishEvent, type StepContext } from "@instatickit/operations";
import { INSTANCE_STATUSES } from "@instatickit/shared";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { runAgentCommand, stepTimeout } from "./agent-command";
import { healthStep, liveStatus, loadInstance, markFailed, setInstance, type InstanceHandlerDeps } from "./instances";

/**
 * Backup and restore for Docker SQLite sites (design: feasibility doc §18).
 * The API creates each `backups` row (status `creating`) with the site's
 * version, image and key fingerprint before queuing the operation; these
 * operations fill in where the archive is and whether it worked.
 */

async function loadBackup(db: Db, ctx: StepContext<unknown>, backupId: string) {
  const [backup] = await db
    .select()
    .from(backups)
    .where(and(eq(backups.id, backupId), eq(backups.instanceId, ctx.operation.instanceId!)));
  if (!backup) throw fatal("BACKUP_NOT_FOUND", "The backup no longer exists.");
  return backup;
}

/** Runs `backup_instance` and records the archive on the backup's row. */
async function takeBackup(db: Db, ctx: StepContext<unknown>, stepKey: string, backupId: string) {
  const result = await runAgentCommand(db, ctx, stepKey, "backup_instance", { instanceId: ctx.operation.instanceId!, backupId });
  await db
    .update(backups)
    .set({
      status: "available",
      location: `${result.volume}/${result.file}`,
      sizeBytes: result.sizeBytes,
      sha256: result.sha256,
      completedAt: new Date(),
      errorMessage: null,
    })
    .where(eq(backups.id, backupId));
  return result;
}

async function failBackup(db: Db, backupId: string, message: string | null) {
  await db
    .update(backups)
    .set({ status: "failed", errorMessage: message ?? "The backup did not complete." })
    .where(and(eq(backups.id, backupId), eq(backups.status, "creating")));
}

const backupSchema = z.object({ backupId: z.uuid() }).strict();
const restoreSchema = z
  .object({ backupId: z.uuid(), safetyBackupId: z.uuid(), previousStatus: z.string().optional() })
  .strict();
const removeSchema = z.object({ backupId: z.uuid() }).strict();

/** Codes from a restore that stopped before the live data was touched. */
const UNTOUCHED = new Set(["BACKUP_MISSING", "BACKUP_CORRUPT", "BACKUP_NOT_FOUND", "KEY_MISMATCH"]);

async function inputOf(db: Db, operationId: string) {
  const [operation] = await db.select({ input: operations.inputJson }).from(operations).where(eq(operations.id, operationId));
  return operation?.input ?? {};
}

export function backupHandlers(deps: InstanceHandlerDeps) {
  const { db } = deps;

  const backup = defineOperation<z.infer<typeof backupSchema>>({
    type: "instance.backup",
    label: "Back up site",
    cancellable: false,
    parseInput: (raw) => backupSchema.parse(raw),
    // A failed backup changes nothing about the site; only the backup is marked.
    onFinish: async (event) => {
      if (event.status === "succeeded") return;
      const input = await inputOf(event.db, event.operationId);
      if (typeof input.backupId === "string") await failBackup(event.db, input.backupId, event.errorMessage);
    },
    steps: [
      {
        key: "backup",
        label: "Snapshot the database and archive uploads",
        idempotent: true,
        timeoutMs: stepTimeout("backup_instance"),
        async run(ctx) {
          await loadInstance(db, ctx as StepContext<unknown>);
          const result = await takeBackup(db, ctx as StepContext<unknown>, "backup", ctx.operation.input.backupId);
          await ctx.log(`Backed up ${formatBytes(result.sizeBytes)} to ${result.volume} on the site's server.`);
        },
      },
    ],
  });

  const restore = defineOperation<z.infer<typeof restoreSchema>>({
    type: "instance.restore",
    label: "Restore site",
    cancellable: false,
    parseInput: (raw) => restoreSchema.parse(raw),
    onFinish: (event) => finishRestore(event.db, event),
    steps: [
      {
        key: "safety_backup",
        label: "Back up the current state first",
        idempotent: true,
        timeoutMs: stepTimeout("backup_instance"),
        async run(ctx) {
          const step = ctx as StepContext<unknown>;
          const { safetyBackupId, backupId } = ctx.operation.input;
          const instance = await loadInstance(db, step);
          // Checked again here, in case the key changed after the request was accepted.
          const target = await loadBackup(db, step, backupId);
          if (target.status !== "available" || !target.sha256) throw fatal("BACKUP_NOT_FOUND", "That backup is not available.");
          if (target.keyFingerprint !== (await currentKeyFingerprint(db, instance.id))) {
            throw fatal("KEY_MISMATCH", "That backup was taken with a different site key, so its encrypted settings could not be read.");
          }
          try {
            await takeBackup(db, step, "safety_backup", safetyBackupId);
            await ctx.log("Took a backup of the current state, so this restore can be undone.");
          } catch (error) {
            // A broken site may not be able to snapshot itself; it still needs restoring.
            if (!(error instanceof StepFailure) || !["BACKUP_SITE_STOPPED", "BACKUP_FAILED"].includes(error.code)) throw error;
            await failBackup(db, safetyBackupId, error.message);
            await ctx.log(`Could not back up the current state first (${error.message}). Restoring anyway.`, "stderr");
          }
        },
      },
      {
        key: "restore",
        label: "Replace the database and uploads",
        idempotent: true,
        timeoutMs: stepTimeout("restore_instance"),
        async run(ctx) {
          const step = ctx as StepContext<unknown>;
          const target = await loadBackup(db, step, ctx.operation.input.backupId);
          await runAgentCommand(db, step, "restore", "restore_instance", {
            instanceId: ctx.operation.instanceId!,
            backupId: target.id,
            sha256: target.sha256!,
          });
          await ctx.log(`Restored the backup from ${target.createdAt.toISOString()} (Instatic ${target.instaticVersion}).`);
        },
      },
      healthStep(deps),
      {
        key: "record",
        label: "Record the status",
        idempotent: true,
        async run(ctx) {
          const instance = await loadInstance(db, ctx as StepContext<unknown>);
          await setInstance(db, instance.id, { status: liveStatus(instance), desiredState: "running", health: "healthy", lastHealthyAt: new Date() });
        },
      },
    ],
  });

  const remove = defineOperation<z.infer<typeof removeSchema>>({
    type: "instance.delete_backup",
    label: "Delete backup",
    cancellable: false,
    parseInput: (raw) => removeSchema.parse(raw),
    steps: [
      {
        key: "remove",
        label: "Delete the archive",
        idempotent: true,
        timeoutMs: stepTimeout("remove_backup"),
        async run(ctx) {
          const step = ctx as StepContext<unknown>;
          const target = await loadBackup(db, step, ctx.operation.input.backupId);
          if (target.status !== "failed") {
            await runAgentCommand(db, step, "remove", "remove_backup", { instanceId: ctx.operation.instanceId!, backupId: target.id });
          }
          await db.update(backups).set({ status: "deleted" }).where(eq(backups.id, target.id));
          await ctx.log("The backup was deleted.");
        },
      },
    ],
  });

  return [backup, restore, remove];
}

/**
 * A restore that stopped before replacing anything (missing or damaged archive,
 * key mismatch) left the site as it was. Past that point the site is in doubt.
 */
async function finishRestore(db: Db, event: FinishEvent) {
  if (event.status === "succeeded" || !event.instanceId) return;
  const input = await inputOf(db, event.operationId);
  if (typeof input.safetyBackupId === "string") await failBackup(db, input.safetyBackupId, event.errorMessage);
  if (!event.errorCode || !UNTOUCHED.has(event.errorCode)) return markFailed(db, event);
  const previous = INSTANCE_STATUSES.find((status) => status === input.previousStatus);
  await setInstance(db, event.instanceId, { status: previous && previous !== "restoring" ? previous : "running" });
}

async function currentKeyFingerprint(db: Db, instanceId: string): Promise<string | null> {
  const [row] = await db
    .select({ fingerprint: instanceSecrets.fingerprint })
    .from(instanceSecrets)
    .where(and(eq(instanceSecrets.instanceId, instanceId), eq(instanceSecrets.secretName, "INSTATIC_SECRET_KEY")));
  return row?.fingerprint ?? null;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}
