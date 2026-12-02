import { sql } from "drizzle-orm";
import postgres from "postgres";
import { createDb, runMigrations, type Db } from "./client";

/** Test-only helpers. They drop schemas, so they refuse any database not named *_test. */
export function testDatabaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL is not set. Start Postgres with `bun run dev:db`.");
  if (!new URL(url).pathname.endsWith("_test")) {
    throw new Error("Refusing to run: the test database name must end in _test");
  }
  return url;
}

export async function resetTestDatabase(): Promise<string> {
  const url = testDatabaseUrl();
  const client = postgres(url, { max: 1, onnotice: () => {} });
  await client.unsafe(
    "DROP SCHEMA IF EXISTS public CASCADE; DROP SCHEMA IF EXISTS drizzle CASCADE; CREATE SCHEMA public;",
  );
  await client.end();
  await runMigrations(url);
  return url;
}

let shared: Db | undefined;

/** One pool for the whole test process; test files share the module cache. */
export function testDb(): Db {
  shared ??= createDb(testDatabaseUrl()).db;
  return shared;
}

/** Empties every table, including ones added later, without firing row triggers. */
export async function truncateAllTables(db: Db): Promise<void> {
  const rows = await db.execute<{ tablename: string }>(
    sql`select tablename from pg_tables where schemaname = 'public'`,
  );
  if (rows.length === 0) return;
  await db.execute(sql.raw(`TRUNCATE ${rows.map((row) => `"${row.tablename}"`).join(", ")} CASCADE`));
}
