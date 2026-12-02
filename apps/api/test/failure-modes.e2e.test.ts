import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { agentCommands, hosts, operationSteps, operations } from "@instatickit/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { FakeDocker, INSTATIC_DIGEST } from "../../agent/test/fake-docker";
import { db, resetSchema, seedMember, truncateAll } from "./harness";
import { createSite, decryptedKey, project, settle, stopSystems, system } from "./system";

beforeAll(resetSchema);
beforeEach(truncateAll);
afterEach(stopSystems);

const calls = (docker: FakeDocker, prefix: string) => docker.calls.filter((call) => call.startsWith(prefix)).length;

async function waitFor<T>(read: () => Promise<T | undefined | null | false>, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await Bun.sleep(30);
  }
  throw new Error("condition not met in time");
}

/** Makes a requeued operation runnable now instead of after its backoff. */
async function skipBackoff(operationId: string) {
  await db.update(operations).set({ runAfter: sql`now()` }).where(eq(operations.id, operationId));
}

describe("failed deployments", () => {
  test("a site that never becomes healthy fails visibly, and a retry finishes it without duplicates", async () => {
    const docker = new FakeDocker();
    docker.startHealth = "unhealthy";
    const ctx = await system({ docker });

    const alpha = await createSite(ctx, "Alpha");
    expect(alpha.operation).toMatchObject({ status: "failed", errorCode: "INSTANCE_UNHEALTHY" });
    expect(alpha.operation.errorMessage).toContain("health unhealthy");
    const steps = Object.fromEntries(alpha.operation.steps.map((step) => [step.key, step.status]));
    expect(steps).toMatchObject({ container: "succeeded", route: "succeeded", wait_healthy: "failed", record: "queued" });
    expect((await project(ctx.owner, alpha.project.id)).instance).toMatchObject({ status: "failed", health: "unknown" });

    // The operator fixes the cause (here: the container recovers) and retries the operation.
    const id = alpha.project.instance!.id;
    docker.containers.get(`instatickit-${id}-app`)!.health = "healthy";
    expect((await ctx.owner.post(`/api/v1/operations/${alpha.operationId}/retry`)).status).toBe(202);
    expect((await project(ctx.owner, alpha.project.id)).instance?.status).toBe("provisioning");
    const retried = await settle(ctx.owner, alpha.operationId);
    expect(retried.status).toBe("succeeded");
    expect((await project(ctx.owner, alpha.project.id)).instance).toMatchObject({ status: "awaiting_setup", health: "healthy" });

    // Completed steps were not repeated: one network, one set of volumes, one container.
    expect(calls(docker, `createNetwork:instatickit-${id}`)).toBe(1);
    expect(calls(docker, `createVolume:instatickit-${id}`)).toBe(2);
    expect(calls(docker, `createContainer:instatickit-${id}`)).toBe(1);
  }, 60_000);

  test("an update whose image cannot be pulled leaves the site exactly as it was", async () => {
    const docker = new FakeDocker();
    // Published for amd64, so preflight passes, but the pull itself fails.
    docker.platforms["ghcr.io/corebunch/instatic:0.0.23"] = ["linux/amd64"];
    const ctx = await system({ docker });
    const alpha = await createSite(ctx, "Alpha");
    const id = alpha.project.instance!.id;
    const before = docker.containers.get(`instatickit-${id}-app`)!.id;

    const { operationId } = (await (await ctx.owner.post(`/api/v1/instances/${id}/deploy`, { instaticVersion: "0.0.23" })).json()) as {
      operationId: string;
    };
    expect((await project(ctx.owner, alpha.project.id)).instance?.status).toBe("updating");
    const failed = await settle(ctx.owner, operationId);
    expect(failed).toMatchObject({ status: "failed", errorCode: "DOCKER_API_ERROR" });

    // Not "failed": the old container never stopped serving.
    expect((await project(ctx.owner, alpha.project.id)).instance).toMatchObject({
      status: "awaiting_setup",
      instaticVersion: "0.0.21",
      imageDigest: INSTATIC_DIGEST,
    });
    const container = docker.containers.get(`instatickit-${id}-app`)!;
    expect(container.id).toBe(before);
    expect(container.running).toBe(true);
  }, 60_000);

  test("an update whose new container is unhealthy marks the site failed and keeps data and key", async () => {
    const docker = new FakeDocker();
    const ctx = await system({ docker });
    const alpha = await createSite(ctx, "Alpha");
    const id = alpha.project.instance!.id;
    const key = await decryptedKey(id);
    docker.writeFile(`instatickit-${id}-data`, "cms.db", "site content");

    docker.startHealth = "unhealthy";
    const { operationId } = (await (await ctx.owner.post(`/api/v1/instances/${id}/deploy`, { instaticVersion: "0.0.22" })).json()) as {
      operationId: string;
    };
    expect(await settle(ctx.owner, operationId)).toMatchObject({ status: "failed", errorCode: "INSTANCE_UNHEALTHY" });

    expect((await project(ctx.owner, alpha.project.id)).instance).toMatchObject({ status: "failed", instaticVersion: "0.0.21" });
    expect(docker.readFile(`instatickit-${id}-data`, "cms.db")).toBe("site content");
    expect(docker.envOf(`instatickit-${id}-app`).INSTATIC_SECRET_KEY).toBe(key);
    expect(await decryptedKey(id)).toBe(key);
  }, 60_000);
});

describe("hosts that go offline", () => {
  test("work queued for an offline host waits and resumes instead of failing", async () => {
    const ctx = await system();
    await ctx.stopAgent();
    await db.update(hosts).set({ lastSeenAt: sql`now() - interval '10 minutes'` });

    const response = await ctx.owner.post("/api/v1/projects", { name: "Alpha", hostId: ctx.hostId, instaticVersion: "0.0.21" });
    const { operationId, project: created } = (await response.json()) as { operationId: string; project: { id: string } };

    // Re-queued with the reason, not failed.
    const waiting = await waitFor(async () => {
      const [row] = await db.select().from(operations).where(eq(operations.id, operationId));
      return row?.status === "queued" && row.attempt === 1 ? row : undefined;
    });
    expect(waiting.errorCode).toBeNull();
    const [preflight] = await db
      .select()
      .from(operationSteps)
      .where(and(eq(operationSteps.operationId, operationId), eq(operationSteps.stepKey, "preflight")));
    expect(preflight).toMatchObject({ status: "failed", errorCode: "HOST_OFFLINE" });
    expect((await project(ctx.owner, created.id)).instance?.status).toBe("provisioning");

    ctx.startAgent();
    await waitFor(async () => {
      const [host] = await db.select().from(hosts);
      return host?.lastSeenAt && Date.now() - host.lastSeenAt.getTime() < 10_000;
    });
    await skipBackoff(operationId);
    expect((await settle(ctx.owner, operationId)).status).toBe("succeeded");
    expect((await project(ctx.owner, created.id)).instance).toMatchObject({ status: "awaiting_setup", health: "healthy" });
  }, 60_000);

  test("a host that drops mid-operation resumes where it stopped, without duplicates", async () => {
    const docker = new FakeDocker();
    const ctx = await system({ docker });
    const response = await ctx.owner.post("/api/v1/projects", { name: "Alpha", hostId: ctx.hostId, instaticVersion: "0.0.21" });
    const { operationId, project: created } = (await response.json()) as { operationId: string; project: { id: string } };
    const stepStatus = async (key: string) => {
      const [step] = await db
        .select()
        .from(operationSteps)
        .where(and(eq(operationSteps.operationId, operationId), eq(operationSteps.stepKey, key)));
      return step;
    };

    // Let it get partway, then take the host away.
    await waitFor(async () => (await stepStatus("network"))?.status === "succeeded");
    await ctx.stopAgent();

    // The next command sits undelivered until its deadline passes; simulate the deadline.
    await waitFor(async () => {
      const pending = await db
        .select()
        .from(agentCommands)
        .where(and(eq(agentCommands.operationId, operationId), inArray(agentCommands.status, ["queued", "claimed"])));
      return pending.length > 0;
    });
    await db
      .update(agentCommands)
      .set({ notAfter: sql`now() - interval '1 second'`, leaseExpiresAt: sql`now() - interval '1 second'` })
      .where(and(eq(agentCommands.operationId, operationId), inArray(agentCommands.status, ["queued", "claimed"])));

    const requeued = await waitFor(async () => {
      const [row] = await db.select().from(operations).where(eq(operations.id, operationId));
      return row?.status === "queued" && row.attempt === 1 ? row : undefined;
    });
    expect(requeued.status).toBe("queued");

    // The host comes back.
    ctx.startAgent();
    await skipBackoff(operationId);
    expect((await settle(ctx.owner, operationId)).status).toBe("succeeded");

    const id = (await project(ctx.owner, created.id)).instance!.id;
    expect(calls(docker, `createNetwork:instatickit-${id}`)).toBe(1);
    expect(calls(docker, `createContainer:instatickit-${id}`)).toBe(1);
    expect((await stepStatus("network"))?.attempt).toBe(1);
    expect((await stepStatus("preflight"))?.attempt).toBe(1);
    expect(docker.containers.get(`instatickit-${id}-app`)?.running).toBe(true);
  }, 60_000);
});

describe("operations and activity API", () => {
  test("lists operations per project, shows activity, and guards retry and cancel", async () => {
    const ctx = await system();
    const alpha = await createSite(ctx, "Alpha");
    const beta = await createSite(ctx, "Beta");

    const forAlpha = (await (await ctx.owner.get(`/api/v1/operations?projectId=${alpha.project.id}`)).json()) as { items: { id: string; type: string }[] };
    expect(forAlpha.items.map((item) => item.id)).toEqual([alpha.operationId]);
    const all = (await (await ctx.owner.get("/api/v1/operations")).json()) as { items: { id: string }[] };
    expect(all.items.map((item) => item.id)).toEqual([beta.operationId, alpha.operationId]);

    const activity = (await (await ctx.owner.get(`/api/v1/activity?projectId=${alpha.project.id}`)).json()) as {
      items: { eventType: string; actorName: string | null }[];
    };
    expect(activity.items.map((item) => item.eventType)).toContain("project.created");
    expect(activity.items.find((item) => item.eventType === "project.created")?.actorName).toBe("Ada Owner");

    // A finished, successful operation can be neither retried nor cancelled.
    expect((await ctx.owner.post(`/api/v1/operations/${alpha.operationId}/retry`)).status).toBe(409);
    expect((await ctx.owner.post(`/api/v1/operations/${alpha.operationId}/cancel`)).status).toBe(409);
    expect((await ctx.owner.get("/api/v1/operations?projectId=not-a-uuid")).status).toBe(400);
  }, 60_000);

  test("a viewer can read operations but not retry or cancel them", async () => {
    const ctx = await system();
    const docker = ctx.docker;
    docker.startHealth = "unhealthy";
    const alpha = await createSite(ctx, "Alpha");
    const me = (await (await ctx.owner.get("/api/v1/me")).json()) as { workspace: { id: string } };
    const { user, password } = await seedMember(me.workspace.id, "viewer", "viewer@example.com");
    const viewer = ctx.client();
    await viewer.post("/api/v1/auth/login", { email: user.email, password });

    expect((await viewer.get(`/api/v1/operations/${alpha.operationId}`)).status).toBe(200);
    expect((await viewer.post(`/api/v1/operations/${alpha.operationId}/retry`)).status).toBe(403);
    expect((await viewer.post(`/api/v1/operations/${alpha.operationId}/cancel`)).status).toBe(403);
  }, 60_000);
});

describe("host checks", () => {
  test("a check that fails because Docker is down is retried and inspects the host again", async () => {
    const ctx = await system();
    ctx.docker.available = false;
    const { operationId } = (await (await ctx.owner.post(`/api/v1/hosts/${ctx.hostId}/test`, { instaticVersion: "0.0.21" })).json()) as {
      operationId: string;
    };

    // The agent answers DOCKER_UNAVAILABLE, which is worth retrying: re-queued, not failed.
    await waitFor(async () => {
      const [row] = await db.select().from(operations).where(eq(operations.id, operationId));
      return row?.status === "queued" && row.attempt === 1;
    });

    ctx.docker.available = true;
    await skipBackoff(operationId);
    expect((await settle(ctx.owner, operationId)).status).toBe("succeeded");

    const preflights = await db
      .select()
      .from(agentCommands)
      .where(and(eq(agentCommands.operationId, operationId), eq(agentCommands.commandType, "preflight")));
    // One command per attempt: the retry asked the host again instead of replaying the failure.
    expect(preflights.map((command) => [command.stepKey, command.status]).sort()).toEqual([
      ["run_preflight@1", "failed"],
      ["run_preflight@2", "succeeded"],
    ]);
    const hostsList = (await (await ctx.owner.get("/api/v1/hosts")).json()) as { items: { lastPreflight: { ok: boolean } | null }[] };
    expect(hostsList.items[0]?.lastPreflight?.ok).toBe(true);
  }, 60_000);
});
