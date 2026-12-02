import { expect, test } from "bun:test";
import { runMigrations } from "@instatickit/db";
import { sql } from "drizzle-orm";
import { db, resetSchema } from "./harness";


test("migrations build the full schema on an empty database and re-run safely", async () => {
  const url = await resetSchema();
  await runMigrations(url);

  const result = await db.execute<{ table_name: string }>(
    sql`select table_name from information_schema.tables where table_schema = 'public' order by 1`,
  );
  expect(result.map((row) => row.table_name)).toEqual([
    "activity_events",
    "agent_commands",
    "agent_request_nonces",
    "backups",
    "clients",
    "domains",
    "environments",
    "host_enrollment_tokens",
    "hosts",
    "instance_secrets",
    "instance_storage",
    "instances",
    "instatickit_domains",
    "invitations",
    "operation_logs",
    "operation_steps",
    "operations",
    "password_resets",
    "projects",
    "provider_connections",
    "sessions",
    "users",
    "workspace_members",
    "workspaces",
  ]);
});
