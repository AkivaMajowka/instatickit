import { afterAll, describe, expect, test } from "bun:test";
import { instances } from "@instatickit/db";
import { quietLogger } from "@instatickit/operations/testing";
import { RenderClient } from "@instatickit/providers";
import type { CreateProjectResponse, InstanceDto, OperationDto, ProjectDto, ProviderConnectionDto } from "@instatickit/shared";
import { renderHandlers } from "../../worker/src/handlers/render";
import { createWorker } from "../../worker/src/worker";
import { OWNER, TEST_SECRET_BOX, db, makeApp, resetSchema, type TestClient } from "./harness";

/**
 * Step 10 acceptance against a real Render account, through InstaticKit's own
 * API, worker and Render code. Never runs in CI: it needs an API key, and it
 * runs a billed Starter service with a disk for about fifteen minutes (always
 * deleted, by ID).
 *
 *   RENDER_LIVE_KEY_FILE=<file holding the key> bun test --env-file=.env.test --timeout 3600000 apps/api/test/render.live.e2e.test.ts
 */
const keyFile = process.env.RENDER_LIVE_KEY_FILE;

describe.skipIf(!keyFile)("Render, live (RENDER_LIVE_KEY_FILE)", () => {
  let worker: ReturnType<typeof createWorker> | undefined;
  let key = "";

  afterAll(async () => {
    await worker?.stop(1000);
    // Whatever happened, leave no service behind: only the ones this test created.
    for (const { ref } of await db.select({ ref: instances.providerResourceRef }).from(instances)) {
      const serviceId = (ref as { serviceId?: string }).serviceId;
      if (serviceId) await new RenderClient(key).deleteService(serviceId).catch(() => {});
    }
  });

  async function settle(owner: TestClient, operationId: string): Promise<OperationDto> {
    const deadline = Date.now() + 25 * 60_000;
    while (Date.now() < deadline) {
      const operation = (await (await owner.get(`/api/v1/operations/${operationId}`)).json()) as OperationDto;
      if (["succeeded", "failed", "needs_attention", "cancelled"].includes(operation.status)) {
        if (operation.status !== "succeeded") console.log(JSON.stringify(operation, null, 2));
        return operation;
      }
      await Bun.sleep(3000);
    }
    throw new Error(`operation ${operationId} did not finish`);
  }

  test("connect, create, set up, update with data kept, notice a suspension, and delete", async () => {
    key = (await Bun.file(keyFile!).text()).trim();
    await resetSchema();
    const harness = makeApp();
    const owner = harness.client();
    await owner.post("/api/v1/setup", OWNER);
    worker = createWorker({ db, log: quietLogger(), workerId: "render-live", handlers: renderHandlers({ db, secretBox: TEST_SECRET_BOX }) });
    worker.start();

    const connected = await owner.post("/api/v1/provider-connections/render", { token: key });
    expect(connected.status).toBe(201);
    const connection = (await connected.json()) as ProviderConnectionDto;
    console.log(`  connected: ${connection.displayName}; ${connection.warnings.length} warning(s)`);

    const created = (await (await owner.post("/api/v1/projects", { name: "Live check", providerConnectionId: connection.id, instaticVersion: "0.0.20" })).json()) as CreateProjectResponse;
    expect((await settle(owner, created.operationId)).status).toBe("succeeded");
    const site = ((await (await owner.get(`/api/v1/projects/${created.project.id}`)).json()) as ProjectDto).instance!;
    console.log(`  live at ${site.publicUrl}`);

    // Instatic's own setup through Render's address: the address is picked up, the disk is writable.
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
    console.log(`  ${logs.lines.length} log lines from Render`);

    // Changed in Render, outside InstaticKit: suspend the service directly, and InstaticKit notices.
    const serviceId = ((await db.select({ ref: instances.providerResourceRef }).from(instances))[0]!.ref as { serviceId: string }).serviceId;
    await new RenderClient(key).suspend(serviceId);
    const drift = (await (await owner.post(`/api/v1/instances/${site.id}/check`)).json()) as InstanceDto["drift"];
    console.log(`  after suspending in Render: ${drift.state} (${drift.problems.map((problem) => problem.message).join(" ")})`);
    expect(drift.problems).toContainEqual(expect.objectContaining({ problem: "stopped" }));

    const removal = (await (await owner.post(`/api/v1/projects/${created.project.id}/delete`, { destroyData: true, confirmSlug: "live-check" })).json()) as {
      operationIds: string[];
    };
    expect((await settle(owner, removal.operationIds[0]!)).status).toBe("succeeded");
    expect(await new RenderClient(key).getService(serviceId)).toBeNull();
  }, 60 * 60_000);
});
