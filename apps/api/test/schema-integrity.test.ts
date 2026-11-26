import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  hosts,
  instanceSecrets,
  instances,
  operationLogs,
  operations,
  projects,
} from "@instatickit/db";
import type { MeResponse } from "@instatickit/shared";
import { eq, sql } from "drizzle-orm";
import { OWNER, db, makeApp, resetSchema, seedInstance, seedProject, seedWorkspace, truncateAll } from "./harness";

beforeAll(resetSchema);
beforeEach(truncateAll);

/** Drizzle wraps driver errors; the database's own message is on `cause`. */
async function rejection(query: PromiseLike<unknown>): Promise<string> {
  try {
    await query;
  } catch (error) {
    return String((error as { cause?: unknown }).cause ?? error);
  }
  throw new Error("expected the statement to be rejected");
}

async function workspaceWithProject() {
  const workspace = await seedWorkspace("studio");
  const project = await seedProject(workspace.id, "northstar");
  return { workspace, project };
}

describe("INSTATIC_SECRET_KEY is write-once", () => {
  test("rejects UPDATE and DELETE", async () => {
    const { workspace, project } = await workspaceWithProject();
    const { instance } = await seedInstance(workspace.id, project.id);
    const row = eq(instanceSecrets.instanceId, instance.id);

    expect(await rejection(db.update(instanceSecrets).set({ encryptedValue: "replaced" }).where(row))).toContain(
      "write-once",
    );
    expect(await rejection(db.delete(instanceSecrets).where(row))).toContain("write-once");
  });

  test("allows a change only inside a transaction that opts in", async () => {
    const { workspace, project } = await workspaceWithProject();
    const { instance } = await seedInstance(workspace.id, project.id);
    const row = eq(instanceSecrets.instanceId, instance.id);

    await db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('instatickit.allow_instance_key_change', 'on', true)`);
      await tx.update(instanceSecrets).set({ encryptedValue: "restored" }).where(row);
    });
    const [secret] = await db.select().from(instanceSecrets).where(row);
    expect(secret?.encryptedValue).toBe("restored");

    // The opt-in is scoped to that transaction.
    expect(await rejection(db.update(instanceSecrets).set({ encryptedValue: "again" }).where(row))).toContain(
      "write-once",
    );
  });

  test("stores Instatic's fingerprint for restore verification", async () => {
    const { workspace, project } = await workspaceWithProject();
    const { instance } = await seedInstance(workspace.id, project.id);
    const [secret] = await db.select().from(instanceSecrets).where(eq(instanceSecrets.instanceId, instance.id));
    expect(secret?.fingerprint).toMatch(/^[0-9a-f]{16}$/);
  });
});

test("operation logs are append-only", async () => {
  const { workspace } = await workspaceWithProject();
  const [operation] = await db
    .insert(operations)
    .values({ workspaceId: workspace.id, providerId: "docker", operationType: "create", idempotencyKey: "k" })
    .returning();
  await db.insert(operationLogs).values({ operationId: operation!.id, stream: "system", line: "pulled image" });

  expect(await rejection(db.update(operationLogs).set({ line: "edited" }))).toContain("append-only");
  expect(await rejection(db.delete(operationLogs))).toContain("append-only");
});

describe("constraints", () => {
  test("idempotency keys are unique per workspace, not globally", async () => {
    const a = await seedWorkspace("a");
    const b = await seedWorkspace("b");
    const values = { providerId: "docker" as const, operationType: "create", idempotencyKey: "same-key" };

    await db.insert(operations).values({ ...values, workspaceId: a.id });
    await db.insert(operations).values({ ...values, workspaceId: b.id });
    expect(await rejection(db.insert(operations).values({ ...values, workspaceId: a.id }))).toContain(
      "operations_workspace_idempotency_key",
    );
  });

  test("a Docker instance must be placed on a host", async () => {
    const { workspace, project } = await workspaceWithProject();
    const { instance, environment } = await seedInstance(workspace.id, project.id);
    const docker = {
      ...instance,
      id: undefined,
      environmentId: environment.id,
      providerId: "docker" as const,
      providerConnectionId: null,
      deploymentProfile: "docker-vps-v1" as const,
      hostname: "other.sites.example.com",
    };

    expect(await rejection(db.insert(instances).values(docker))).toContain("instances_docker_placement_check");

    const [host] = await db.insert(hosts).values({ workspaceId: workspace.id, name: "vps-1" }).returning();
    await db.insert(instances).values({ ...docker, hostId: host!.id });
  });

  test("a site on a hosting provider must belong to a connected account", async () => {
    const { workspace, project } = await workspaceWithProject();
    const { instance, environment } = await seedInstance(workspace.id, project.id);
    const orphan = { ...instance, id: undefined, environmentId: environment.id, providerConnectionId: null, hostname: "orphan.up.railway.app" };
    expect(await rejection(db.insert(instances).values(orphan))).toContain("instances_connection_placement_check");
  });

  test("hostnames are stored lowercase and unique per workspace", async () => {
    const { workspace, project } = await workspaceWithProject();
    expect(
      await rejection(seedInstance(workspace.id, project.id, { hostname: "Mixed.Example.com" })),
    ).toContain("instances_hostname_lowercase_check");

    // Each fixture creates a production environment, so every seed gets its own project.
    const first = await seedProject(workspace.id, "first");
    const second = await seedProject(workspace.id, "second");
    await seedInstance(workspace.id, first.id, { hostname: "a.example.com" });
    expect(await rejection(seedInstance(workspace.id, second.id, { hostname: "a.example.com" }))).toContain(
      "instances_workspace_hostname_key",
    );
    // A deleted site's hostname can be used again.
    const third = await seedProject(workspace.id, "third");
    await db.update(instances).set({ desiredState: "deleted" }).where(eq(instances.hostname, "a.example.com"));
    await seedInstance(workspace.id, third.id, { hostname: "a.example.com" });
  });

  test("slugs are unique per workspace among projects that aren't deleted", async () => {
    const workspace = await seedWorkspace("studio");
    const first = await seedProject(workspace.id, "alpha");
    expect(await rejection(seedProject(workspace.id, "alpha"))).toContain("projects_workspace_slug_key");
    await db.update(projects).set({ deletedAt: new Date() }).where(eq(projects.id, first.id));
    await seedProject(workspace.id, "alpha");
  });

  test("enum columns reject unknown values", async () => {
    const workspace = await seedWorkspace("studio");
    expect(
      await rejection(db.insert(hosts).values({ workspaceId: workspace.id, name: "x", status: "bogus" as never })),
    ).toContain("hosts_status_check");
  });
});

test("soft-deleted projects disappear from the API", async () => {
  const { client } = makeApp();
  const owner = client();
  const me = (await (await owner.post("/api/v1/setup", OWNER)).json()) as MeResponse;
  const project = await seedProject(me.workspace.id, "gone");
  await db.update(projects).set({ deletedAt: new Date() }).where(eq(projects.id, project.id));

  expect(await (await owner.get("/api/v1/projects")).json()).toEqual({ items: [] });
  expect((await owner.get(`/api/v1/projects/${project.id}`)).status).toBe(404);
});
