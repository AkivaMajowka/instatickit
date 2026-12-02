import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { operations, operationSteps } from "@instatickit/db";
import { resetTestDatabase, testDb, truncateAllTables } from "@instatickit/db/testing";
import { enqueueOperation, type OperationHandler } from "@instatickit/operations";
import {
  FakeProvider,
  fakeProvisionHandler,
  quietLogger,
  seedTestWorkspace,
  type FakeInput,
} from "@instatickit/operations/testing";
import { eq } from "drizzle-orm";
import { createWorker } from "../src/worker";

const db = testDb();
let workspaceId: string;

beforeAll(resetTestDatabase);
beforeEach(async () => {
  await truncateAllTables(db);
  workspaceId = (await seedTestWorkspace(db)).id;
});

async function enqueue(key: string, operationType = "fake.provision") {
  const { operation } = await enqueueOperation(db, {
    workspaceId,
    operationType,
    providerId: "docker",
    idempotencyKey: key,
    input: { name: key },
  });
  return operation;
}

async function status(id: string) {
  const [row] = await db.select().from(operations).where(eq(operations.id, id));
  return row!;
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(20);
  }
  throw new Error("condition not met in time");
}

function worker(handlers: OperationHandler<FakeInput>[], workerId = "worker-a") {
  return createWorker({
    db,
    log: quietLogger(),
    workerId,
    handlers,
    pollMs: 20,
    backoffMs: () => 0,
  });
}

describe("worker loop", () => {
  test("picks up queued operations and runs them to completion", async () => {
    const provider = new FakeProvider();
    const a = await enqueue("site-a");
    const b = await enqueue("site-b");
    const running = worker([fakeProvisionHandler(provider)]);
    const loop = running.start();

    await waitFor(async () => (await status(a.id)).status === "succeeded" && (await status(b.id)).status === "succeeded");
    await running.stop();
    await loop;
    expect(provider.volumes.map((volume) => volume.name).sort()).toEqual(["site-a", "site-b"]);
  });

  test("fails operations it has no handler for, instead of leaving them queued", async () => {
    const op = await enqueue("x", "fake.unknown");
    const running = worker([fakeProvisionHandler(new FakeProvider())]);
    running.start();

    await waitFor(async () => (await status(op.id)).status === "failed");
    await running.stop();
    expect((await status(op.id)).errorCode).toBe("UNKNOWN_OPERATION_TYPE");
  });

  test("two workers share the queue without running anything twice", async () => {
    const provider = new FakeProvider();
    const ids = await Promise.all(Array.from({ length: 6 }, (_, index) => enqueue(`site-${index}`)));
    const handler = fakeProvisionHandler(provider);
    const workers = [worker([handler], "worker-a"), worker([handler], "worker-b")];
    workers.forEach((w) => w.start());

    await waitFor(async () => {
      const rows = await Promise.all(ids.map((op) => status(op.id)));
      return rows.every((row) => row.status === "succeeded");
    });
    await Promise.all(workers.map((w) => w.stop()));
    expect(provider.createCalls).toBe(6);
    expect(provider.volumes).toHaveLength(6);
  });

  test("touches its heartbeat file while the loop runs", async () => {
    const file = `${require("node:os").tmpdir()}/instatickit-heartbeat-${crypto.randomUUID()}`;
    const running = createWorker({ db, log: quietLogger(), workerId: "hb", handlers: [], pollMs: 20, heartbeatFile: file });
    running.start();
    await waitFor(async () => Bun.file(file).exists());
    await running.stop();
    expect(Date.now() - Bun.file(file).lastModified).toBeLessThan(5000);
  });

  test("rejects two handlers for the same operation type", () => {
    const handler = fakeProvisionHandler(new FakeProvider());
    expect(() => worker([handler, handler])).toThrow("Two handlers registered");
  });
});

describe("graceful shutdown", () => {
  test("finishes the current step, then hands the operation back for another worker", async () => {
    const provider = new FakeProvider();
    const gate = Promise.withResolvers<void>();
    const stepStarted = Promise.withResolvers<void>();
    const blocking = {
      key: "blocking",
      label: "Blocking",
      idempotent: true,
      run: async () => {
        stepStarted.resolve();
        await gate.promise;
      },
    };
    const handler = fakeProvisionHandler(provider, { extraSteps: [blocking] });
    const op = await enqueue("site-a");

    const first = worker([handler], "worker-a");
    first.start();
    await stepStarted.promise;
    const stopping = first.stop(5000);
    gate.resolve();
    await stopping;

    const released = await status(op.id);
    expect(released.status).toBe("queued");
    expect(released.leaseOwner).toBeNull();
    const steps = await db.select().from(operationSteps).where(eq(operationSteps.operationId, op.id));
    expect(Object.fromEntries(steps.map((step) => [step.stepKey, step.status]))).toEqual({
      create_volume: "succeeded",
      start: "succeeded",
      blocking: "succeeded",
      verify: "queued",
    });

    const second = worker([handler], "worker-b");
    second.start();
    await waitFor(async () => (await status(op.id)).status === "succeeded");
    await second.stop();
    expect(provider.createCalls).toBe(1);
  });

  test("gives up waiting after the grace period; the lease lets another worker take over", async () => {
    const provider = new FakeProvider();
    const stepStarted = Promise.withResolvers<void>();
    const stuck = {
      key: "stuck",
      label: "Stuck",
      idempotent: true,
      timeoutMs: 60_000,
      run: async () => {
        stepStarted.resolve();
        await new Promise(() => {});
      },
    };
    const op = await enqueue("site-a");
    const first = worker([fakeProvisionHandler(provider, { extraSteps: [stuck] })], "worker-a");
    first.start();
    await stepStarted.promise;

    const startedAt = Date.now();
    await first.stop(200);
    expect(Date.now() - startedAt).toBeLessThan(1000);
    // Still leased by the stopped worker; it will be reclaimed once the lease expires.
    expect((await status(op.id)).status).toBe("running");
  });
});
