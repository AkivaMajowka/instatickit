import * as schema from "@instatickit/db";
import type { Db } from "@instatickit/db";
import { encryptionContext, type SecretBox } from "@instatickit/security";
import { getTableColumns, inArray, sql, type Table } from "drizzle-orm";

/**
 * What an InstaticKit export holds, and how it is applied (design: feasibility
 * doc §24). Every row keeps its ID; secrets are carried in plain form inside the
 * passphrase-encrypted file and sealed again under the target's master key.
 */

export const SNAPSHOT_FORMAT = "instatickit-snapshot";
/** Snapshots from before the rename to InstaticKit; the same shape. */
const LEGACY_SNAPSHOT_FORMAT = "studio-hq-snapshot";
/** Shared with first-run setup (routes/auth.ts). */
export const SETUP_LOCK_ID = 7_140_001;

/** In dependency order: a table only references tables before it. */
const TABLES = [
  ["workspaces", schema.workspaces],
  ["users", schema.users],
  ["workspaceMembers", schema.workspaceMembers],
  ["clients", schema.clients],
  ["projects", schema.projects],
  ["environments", schema.environments],
  ["providerConnections", schema.providerConnections],
  ["hosts", schema.hosts],
  ["instances", schema.instances],
  ["instanceStorage", schema.instanceStorage],
  ["instanceSecrets", schema.instanceSecrets],
  ["operations", schema.operations],
  ["operationSteps", schema.operationSteps],
  ["operationLogs", schema.operationLogs],
  ["backups", schema.backups],
  ["domains", schema.domains],
  ["activityEvents", schema.activityEvents],
] as const satisfies readonly (readonly [string, Table])[];

type TableName = (typeof TABLES)[number][0];
type Row = Record<string, unknown>;

export type Snapshot = {
  format: typeof SNAPSHOT_FORMAT;
  /** Migrations applied on the exporting install; an import needs at least as many. */
  schemaVersion: number;
  exportedAt: string;
  tables: Record<TableName, Row[]>;
};

export class SnapshotError extends Error {
  constructor(
    readonly code: "OPERATIONS_RUNNING" | "NOT_A_SNAPSHOT" | "NEWER_SCHEMA" | "NOT_EMPTY",
    message: string,
  ) {
    super(message);
    this.name = "SnapshotError";
  }
}

export async function schemaVersion(db: Db): Promise<number> {
  const [row] = await db.execute<{ count: number }>(sql`select count(*)::int as count from drizzle.__drizzle_migrations`);
  return row?.count ?? 0;
}

export async function buildSnapshot(db: Db, box: SecretBox): Promise<Snapshot> {
  const running = await db
    .select({ id: schema.operations.id })
    .from(schema.operations)
    .where(inArray(schema.operations.status, ["queued", "running"]))
    .limit(1);
  if (running.length) throw new SnapshotError("OPERATIONS_RUNNING", "An operation is still running. Export when it has finished, so nothing half-done is captured.");

  const tables = {} as Record<TableName, Row[]>;
  for (const [name, table] of TABLES) {
    const rows = (await db.select().from(table as Table)) as Row[];
    tables[name] = rows;
  }
  // Secrets leave encrypted under this install's key and travel in plain form inside the encrypted file.
  tables.instanceSecrets = tables.instanceSecrets.map(({ encryptedValue, keyVersion, ...row }) => ({
    ...row,
    value: box.open({ value: String(encryptedValue), keyVersion: Number(keyVersion) }, encryptionContext.instanceSecret(String(row.instanceId), String(row.secretName))),
  }));
  tables.providerConnections = tables.providerConnections.map(({ encryptedCredentials, credentialKeyVersion, ...row }) => ({
    ...row,
    credential:
      row.status === "disconnected" || !encryptedCredentials
        ? null
        : box.open({ value: String(encryptedCredentials), keyVersion: Number(credentialKeyVersion) }, encryptionContext.providerCredentials(String(row.id))),
  }));
  return { format: SNAPSHOT_FORMAT, schemaVersion: await schemaVersion(db), exportedAt: new Date().toISOString(), tables };
}

/** Timestamps travel as ISO strings and must be dates again for their columns. */
function revive(table: Table, row: Row): Row {
  const out: Row = { ...row };
  for (const [key, column] of Object.entries(getTableColumns(table))) {
    if (column.columnType === "PgTimestamp" && typeof out[key] === "string") out[key] = new Date(out[key] as string);
  }
  return out;
}

/** Whether the install is fresh: nothing a snapshot would collide with. */
export async function isEmptyInstall(db: Db): Promise<boolean> {
  const [workspace] = await db.select({ id: schema.workspaces.id }).from(schema.workspaces).limit(1);
  const [user] = await db.select({ id: schema.users.id }).from(schema.users).limit(1);
  return !workspace && !user;
}

/**
 * Applies a snapshot in one transaction: all of it, or nothing. On a fresh
 * install (first-run import), or with `replace`, after emptying every table of
 * this install (import from Settings, feasibility doc §27).
 */
export async function applySnapshot(db: Db, box: SecretBox, value: unknown, options: { replace?: boolean } = {}): Promise<{ users: number; sites: number }> {
  const snapshot = value as Snapshot;
  if (!snapshot || (snapshot.format !== SNAPSHOT_FORMAT && snapshot.format !== LEGACY_SNAPSHOT_FORMAT) || typeof snapshot.tables !== "object") {
    throw new SnapshotError("NOT_A_SNAPSHOT", "The file doesn't contain an InstaticKit snapshot.");
  }
  if (snapshot.schemaVersion > (await schemaVersion(db))) {
    throw new SnapshotError("NEWER_SCHEMA", "This export comes from a newer InstaticKit. Upgrade this install first, then import.");
  }
  await db.transaction(async (tx) => {
    // The same lock first-run setup takes, so a setup and an import can't both claim the install.
    await tx.execute(sql`select pg_advisory_xact_lock(${SETUP_LOCK_ID})`);
    if (options.replace) {
      const running = await tx
        .select({ id: schema.operations.id })
        .from(schema.operations)
        .where(inArray(schema.operations.status, ["queued", "running"]))
        .limit(1);
      if (running.length) throw new SnapshotError("OPERATIONS_RUNNING", "An operation is still running. Import when it has finished.");
      // Every table of this install, including those an export doesn't carry (sessions, agent commands, nonces).
      // Except InstaticKit's own domains: they belong to this install and its proxy, not to the data being replaced.
      const tables = await tx.execute<{ name: string }>(
        sql`select tablename as name from pg_tables where schemaname = 'public' and tablename <> 'instatickit_domains'`,
      );
      const names = [...tables].map((row) => `"public"."${row.name.replace(/"/g, '""')}"`);
      if (names.length) await tx.execute(sql.raw(`truncate table ${names.join(", ")} restart identity cascade`));
    } else if (!(await isEmptyInstall(tx as unknown as Db))) {
      throw new SnapshotError("NOT_EMPTY", "This InstaticKit already has a workspace. Import only works on a fresh install.");
    }
    for (const [name, table] of TABLES) {
      let rows = (snapshot.tables[name] ?? []) as Row[];
      if (name === "instanceSecrets") {
        rows = rows.map(({ value: plain, ...row }) => {
          const sealed = box.seal(String(plain), encryptionContext.instanceSecret(String(row.instanceId), String(row.secretName)));
          return { ...row, encryptedValue: sealed.value, keyVersion: sealed.keyVersion };
        });
      }
      if (name === "providerConnections") {
        rows = rows.map(({ credential, ...row }) => {
          if (credential === null || credential === undefined) return { ...row, encryptedCredentials: "", credentialKeyVersion: 1 };
          const sealed = box.seal(String(credential), encryptionContext.providerCredentials(String(row.id)));
          return { ...row, encryptedCredentials: sealed.value, credentialKeyVersion: sealed.keyVersion };
        });
      }
      if (name === "hosts") {
        // Exports from before the rename to InstaticKit call this field `studioHostname`.
        rows = rows.map(({ studioHostname, ...row }) => (studioHostname !== undefined && row.instaticKitHostname === undefined ? { ...row, instaticKitHostname: studioHostname } : row));
      }
      if (name === "operationLogs") {
        // `seq` is an identity Postgres assigns itself: insert in the original order and let it number them.
        rows = [...rows].sort((left, right) => Number(left.seq) - Number(right.seq)).map(({ seq: _seq, ...row }) => row);
      }
      // In chunks, so one statement stays within Postgres' parameter limit.
      for (let start = 0; start < rows.length; start += 500) {
        const chunk = rows.slice(start, start + 500).map((row) => revive(table as Table, row));
        if (chunk.length) await tx.insert(table as any).values(chunk as any);
      }
    }
  });
  return { users: snapshot.tables.users?.length ?? 0, sites: (snapshot.tables.instances ?? []).filter((row) => row.desiredState !== "deleted").length };
}
