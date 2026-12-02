import { afterAll, describe, expect, test } from "bun:test";
import { instances } from "@instatickit/db";
import { quietLogger } from "@instatickit/operations/testing";
import { RailwayClient } from "@instatickit/providers";
import type { CreateProjectResponse, OperationDto, ProjectDto, ProviderConnectionDto } from "@instatickit/shared";
import { railwayHandlers } from "../../worker/src/handlers/railway";
import { createWorker } from "../../worker/src/worker";
import { OWNER, TEST_SECRET_BOX, db, makeApp, resetSchema, type TestClient } from "./harness";

/**
 * Milestone 2 acceptance against a real Railway account, through InstaticKit's
 * own API, worker and Railway code. Never runs in CI: it needs a workspace
 * token, and it creates a billable project for a few minutes (always deleted).
 *
 *   RAILWAY_LIVE_TOKEN_FILE=<file holding the token> bun test --env-file=.env.test apps/api/test/railway.live.e2e.test.ts
 *
 * On the FREE plan the workspace must have no other project.
 */
const tokenFile = process.env.RAILWAY_LIVE_TOKEN_FILE;

describe.skipIf(!tokenFile)("Railway, live (RAILWAY_LIVE_TOKEN_FILE)", () => {
  let worker: ReturnType<typeof createWorker> | undefined;
  let token = "";

  afterAll(async () => {
    await worker?.stop(1000);
    // Whatever happened, leave no project behind in the account.
    const rows = await db.select({ ref: instances.providerResourceRef }).from(instances);
    for (const { ref } of rows) {
      const projectId = (ref as { projectId?: string }).projectId;
      if (projectId) await new RailwayClient(token).deleteProject(projectId).catch(() => {});
    }
  });

  async function settle(owner: TestClient, operationId: string): Promise<OperationDto> {
    const deadline = Date.now() + 20 * 60_000;
    while (Date.now() < deadline) {
      const operation = (await (await owner.get(`/api/v1/operations/${operationId}`)).json()) as OperationDto;
      if (["succeeded", "failed", "needs_attention", "cancelled"].includes(operation.status)) {
        if (operation.status !== "succeeded") console.log(JSON.stringify(operation, null, 2));
        return operation;
      }
      await Bun.sleep(2000);
    }
    throw new Error(`operation ${operationId} did not finish`);
  }

  test("connect, create, set up, update with data kept, and delete", async () => {
    token = (await Bun.file(tokenFile!).text()).trim();
    await resetSchema();
    const harness = makeApp();
    const owner = harness.client();
    await owner.post("/api/v1/setup", OWNER);
    worker = createWorker({ db, log: quietLogger(), workerId: "railway-live", handlers: railwayHandlers({ db, secretBox: TEST_SECRET_BOX }) });
    worker.start();

    const connected = await owner.post("/api/v1/provider-connections/railway", { token });
    expect(connected.status).toBe(201);
    const connection = (await connected.json()) as ProviderConnectionDto;
    console.log(`  connected: plan ${connection.plan}, ${connection.limits?.projectCount}/${connection.limits?.projects} projects`);

    const created = (await (await owner.post("/api/v1/projects", { name: "Live check", providerConnectionId: connection.id, instaticVersion: "0.0.20" })).json()) as CreateProjectResponse;
    expect((await settle(owner, created.operationId)).status).toBe("succeeded");
    const site = ((await (await owner.get(`/api/v1/projects/${created.project.id}`)).json()) as ProjectDto).instance!;
    console.log(`  live at ${site.publicUrl}`);
    expect(site).toMatchObject({ status: "awaiting_setup", health: "healthy" });

    // Instatic's own setup through the Railway address: PUBLIC_ORIGIN resolved, volume writable.
    const setup = await fetch(`${site.publicUrl}/admin/api/cms/setup`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: site.publicUrl! },
      body: JSON.stringify({ siteName: "Live check", email: "live@example.com", password: "a-long-live-check-password" }),
    });
    expect(setup.status).toBe(201);

    const update = (await (await owner.post(`/api/v1/instances/${site.id}/deploy`, { instaticVersion: "0.0.21" })).json()) as { operationId: string };
    expect((await settle(owner, update.operationId)).status).toBe("succeeded");
    const status = (await (await fetch(`${site.publicUrl}/admin/api/cms/setup/status`)).json()) as { needsSetup: boolean };
    expect(status.needsSetup).toBe(false);

    const logs = (await (await owner.get(`/api/v1/instances/${site.id}/logs`)).json()) as { lines: unknown[] };
    console.log(`  ${logs.lines.length} log lines from Railway`);

    const removal = (await (await owner.post(`/api/v1/projects/${created.project.id}/delete`, { destroyData: true, confirmSlug: "live-check" })).json()) as { operationIds: string[] };
    expect((await settle(owner, removal.operationIds[0]!)).status).toBe("succeeded");
    expect(await new RailwayClient(token).findProject(`live-check-${site.id.slice(0, 8)}`)).toBeNull();
  }, 45 * 60_000);
});
