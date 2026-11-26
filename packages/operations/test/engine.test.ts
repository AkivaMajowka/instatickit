import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { activityEvents, operationLogs, operations, operationSteps } from "@instatickit/db";
import { resetTestDatabase, testDb, truncateAllTables } from "@instatickit/db/testing";
import { asc, eq, sql } from "drizzle-orm";
import {
  IdempotencyConflictError,
  claimNextOperation,
  defineOperation,
  enqueueOperation,
  requestCancel,
  retryOperation,
  type FinishEvent,
  type OperationHandler,
} from "../src";
import {
  FakeProvider,
  drain,
  fakeProvisionHandler,
  runNext,
  seedTestWorkspace,
  type FakeInput,
} from "../src/testing";

const db = testDb();
let workspaceId: string;
let provider: FakeProvider;

beforeAll(resetTestDatabase);
beforeEach(async () => {
  await truncateAllTables(db);
  workspaceId = (await seedTestWorkspace(db)).id;
  provider = new FakeProvider();
});

async function enqueue(key = "op-1", input: Record<string, unknown> = { name: "northstar" }, attemptLimit?: number) {
  const { operation } = await enqueueOperation(db, {
    workspaceId,
    operationType: "fake.provision",
    providerId: "docker",
    idempotencyKey: key,
    input,
    attemptLimit,
  });
  return operation;
}

async function load(id: string) {
  const [operation] = await db.select().from(operations).where(eq(operations.id, id));
  const steps = await db
    .select()
    .from(operationSteps)
    .where(eq(operationSteps.operationId, id))
    .orderBy(asc(operationSteps.createdAt), asc(operationSteps.stepKey));
  const stepStatus = Object.fromEntries(steps.map((step) => [step.stepKey, step.status]));
  return { operation: operation!, steps, stepStatus };
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(20);
  }
  throw new Error("condition not met in time");
}

describe("happy path", () => {
  test("runs steps in order, carries state, logs, and records activity", async () => {
    const op = await enqueue();
    expect(await drain(db, fakeProvisionHandler(provider))).toEqual(["succeeded"]);

    const { operation, stepStatus } = await load(op.id);
    expect(operation.status).toBe("succeeded");
    expect(operation.resultJson).toEqual({ volumeId: "vol-1", verified: true });
    expect(operation.leaseOwner).toBeNull();
    expect(stepStatus).toEqual({ create_volume: "succeeded", start: "succeeded", verify: "succeeded" });
    expect(provider.createCalls).toBe(1);

    const logs = await db.select().from(operationLogs).where(eq(operationLogs.operationId, op.id));
    expect(logs.map((log) => log.line)).toContain("volume vol-1 is running");
    const [event] = await db.select().from(activityEvents);
    expect(event?.eventType).toBe("operation.succeeded");
  });

  test("invalid stored input fails the operation without running steps", async () => {
    const op = await enqueue("bad", { name: 42 });
    expect(await drain(db, fakeProvisionHandler(provider))).toEqual(["failed"]);
    expect((await load(op.id)).operation.errorCode).toBe("INVALID_INPUT");
    expect(provider.createCalls).toBe(0);
  });
});

describe("enqueueing", () => {
  test("repeating a request with the same key returns the same operation", async () => {
    const first = await enqueueOperation(db, { workspaceId, operationType: "fake.provision", providerId: "docker", idempotencyKey: "k" });
    const again = await enqueueOperation(db, { workspaceId, operationType: "fake.provision", providerId: "docker", idempotencyKey: "k" });
    expect(first.created).toBe(true);
    expect(again.created).toBe(false);
    expect(again.operation.id).toBe(first.operation.id);
  });

  test("reusing a key for a different request is rejected", async () => {
    await enqueueOperation(db, { workspaceId, operationType: "fake.provision", providerId: "docker", idempotencyKey: "k" });
    await expect(
      enqueueOperation(db, { workspaceId, operationType: "fake.delete", providerId: "docker", idempotencyKey: "k" }),
    ).rejects.toThrow(IdempotencyConflictError);
  });

  test("stored input is redacted", async () => {
    const op = await enqueue("k", { name: "northstar", apiToken: "tok_123", note: "DATABASE_URL=postgres://u:pw@h/db" });
    expect(JSON.stringify(op.inputJson)).not.toContain("tok_123");
    expect(JSON.stringify(op.inputJson)).not.toContain("pw@");
  });
});

describe("claiming", () => {
  test("concurrent workers never claim the same operation", async () => {
    for (let index = 0; index < 5; index++) await enqueue(`op-${index}`);
    const claims = await Promise.all(
      Array.from({ length: 6 }, (_, index) => claimNextOperation(db, `worker-${index}`, 5000)),
    );
    const ids = claims.filter(Boolean).map((claim) => claim!.id);
    expect(ids).toHaveLength(5);
    expect(new Set(ids).size).toBe(5);
  });

  test("a queued retry is not claimed before its backoff elapses", async () => {
    const op = await enqueue();
    await db.update(operations).set({ runAfter: sql`now() + interval '1 hour'` }).where(eq(operations.id, op.id));
    expect(await claimNextOperation(db, "w", 5000)).toBeNull();
  });
});

/** Puts the database in the state a worker leaves behind when it dies mid-step. */
async function simulateCrashDuringCreate(opId: string) {
  const claimed = await claimNextOperation(db, "worker-that-dies", 5000);
  expect(claimed?.id).toBe(opId);
  await db.insert(operationSteps).values([
    { operationId: opId, stepKey: "create_volume", label: "Create volume", status: "running", attempt: 1 },
    { operationId: opId, stepKey: "start", label: "Start", status: "queued" },
    { operationId: opId, stepKey: "verify", label: "Verify", status: "queued" },
  ]);
  await db.update(operations).set({ leaseExpiresAt: sql`now() - interval '1 second'` }).where(eq(operations.id, opId));
}

describe("crash recovery", () => {
  test("a crash after the provider created the volume resumes without a duplicate", async () => {
    const op = await enqueue();
    await simulateCrashDuringCreate(op.id);
    await provider.createVolume("northstar", new AbortController().signal); // what the dead worker did

    expect(await drain(db, fakeProvisionHandler(provider), { workerId: "replacement" })).toEqual(["succeeded"]);
    expect(provider.volumes).toHaveLength(1);
    expect(provider.createCalls).toBe(1);
    const { operation } = await load(op.id);
    expect(operation.resultJson).toMatchObject({ volumeId: "vol-1" });
    expect(operation.attempt).toBe(2);
  });

  test("a crash before the provider acted re-runs the step once", async () => {
    const op = await enqueue();
    await simulateCrashDuringCreate(op.id);

    expect(await drain(db, fakeProvisionHandler(provider))).toEqual(["succeeded"]);
    expect(provider.volumes).toHaveLength(1);
  });

  test("an interrupted step that cannot be checked stops for a human instead of repeating", async () => {
    const op = await enqueue();
    await simulateCrashDuringCreate(op.id);

    expect(await drain(db, fakeProvisionHandler(provider, { reconcile: false }))).toEqual(["needs_attention"]);
    const { operation, stepStatus } = await load(op.id);
    expect(operation.errorCode).toBe("STEP_OUTCOME_UNKNOWN");
    expect(stepStatus.create_volume).toBe("needs_attention");
    expect(provider.createCalls).toBe(0);
  });

  test("an operation whose worker keeps dying ends as needs_attention", async () => {
    const op = await enqueue("k", { name: "northstar" }, 3);
    await db
      .update(operations)
      .set({ status: "running", attempt: 3, leaseOwner: "dead", leaseExpiresAt: sql`now() - interval '1 second'` })
      .where(eq(operations.id, op.id));

    expect(await drain(db, fakeProvisionHandler(provider))).toEqual(["needs_attention"]);
    expect((await load(op.id)).operation.errorCode).toBe("ATTEMPTS_EXHAUSTED");
  });
});

describe("retries", () => {
  test("transient failures retry with backoff and completed steps are not repeated", async () => {
    const op = await enqueue();
    provider.plan.start = ["transient", "transient"];

    expect(await drain(db, fakeProvisionHandler(provider))).toEqual(["requeued", "requeued", "succeeded"]);
    expect(provider.createCalls).toBe(1);
    expect(provider.startCalls).toBe(3);
    const { steps } = await load(op.id);
    expect(steps.find((step) => step.stepKey === "start")?.attempt).toBe(3);
  });

  test("retries stop at the attempt limit", async () => {
    const op = await enqueue("k", { name: "northstar" }, 2);
    provider.plan.start = ["transient", "transient", "transient"];

    expect(await drain(db, fakeProvisionHandler(provider))).toEqual(["requeued", "failed"]);
    expect((await load(op.id)).operation.errorCode).toBe("RETRIES_EXHAUSTED");
  });

  test("a fatal failure stops immediately", async () => {
    const op = await enqueue();
    provider.plan.create = ["fatal"];

    expect(await drain(db, fakeProvisionHandler(provider))).toEqual(["failed"]);
    const { operation, stepStatus } = await load(op.id);
    expect(operation.errorCode).toBe("QUOTA_EXCEEDED");
    expect(stepStatus).toEqual({ create_volume: "failed", start: "queued", verify: "queued" });
    expect(provider.startCalls).toBe(0);
  });

  test("retrying a failed operation resumes from the failed step", async () => {
    const op = await enqueue();
    provider.plan.start = ["fatal"];
    expect(await drain(db, fakeProvisionHandler(provider))).toEqual(["failed"]);

    expect(await retryOperation(db, workspaceId, op.id)).toBe("queued");
    expect(await drain(db, fakeProvisionHandler(provider))).toEqual(["succeeded"]);
    expect(provider.createCalls).toBe(1);
  });

  test("only failed or needs_attention operations can be retried", async () => {
    const op = await enqueue();
    expect(await retryOperation(db, workspaceId, op.id)).toBe("not_retryable");
    expect(await retryOperation(db, workspaceId, crypto.randomUUID())).toBe("not_found");
  });
});

describe("timeouts are unknown outcomes", () => {
  test("a timed-out call that actually succeeded is reconciled, not repeated", async () => {
    const op = await enqueue();
    provider.plan.create = ["applied-then-hang"];

    expect(await drain(db, fakeProvisionHandler(provider))).toEqual(["requeued", "succeeded"]);
    expect(provider.volumes).toHaveLength(1);
    expect(provider.createCalls).toBe(1);
    expect((await load(op.id)).operation.resultJson).toMatchObject({ volumeId: "vol-1" });
  });

  test("a timed-out call that did nothing is re-run after checking", async () => {
    await enqueue();
    provider.plan.create = ["hang"];

    expect(await drain(db, fakeProvisionHandler(provider))).toEqual(["requeued", "succeeded"]);
    expect(provider.createCalls).toBe(2);
    expect(provider.volumes).toHaveLength(1);
  });

  test("without a way to check, a timeout needs a human, who can confirm and retry", async () => {
    const op = await enqueue();
    provider.plan.create = ["hang"];
    const handler = fakeProvisionHandler(provider, { reconcile: false });

    expect(await drain(db, handler)).toEqual(["needs_attention"]);

    // Retrying without confirmation cannot make the outcome known.
    await retryOperation(db, workspaceId, op.id);
    expect(await drain(db, handler)).toEqual(["needs_attention"]);
    expect(provider.createCalls).toBe(1);

    await retryOperation(db, workspaceId, op.id, { confirmStepNotApplied: true });
    expect(await drain(db, handler)).toEqual(["succeeded"]);
    expect(provider.volumes).toHaveLength(1);
  });

  test("an inconclusive check stops for a human", async () => {
    const op = await enqueue();
    provider.plan.create = ["hang"];
    expect(await runNext(db, fakeProvisionHandler(provider))).toBe("requeued");
    // Someone created two matching volumes in the meantime; the step cannot tell which is ours.
    provider.volumes.push({ id: "vol-a", name: "northstar" }, { id: "vol-b", name: "northstar" });

    expect(await drain(db, fakeProvisionHandler(provider))).toEqual(["needs_attention"]);
    expect((await load(op.id)).stepStatus.create_volume).toBe("needs_attention");
  });
});

describe("cancellation", () => {
  test("an operation that has not started is cancelled outright", async () => {
    const op = await enqueue();
    expect(await requestCancel(db, workspaceId, op.id)).toBe("cancelled");
    expect(await drain(db, fakeProvisionHandler(provider))).toEqual([]);
    expect((await load(op.id)).operation.status).toBe("cancelled");
  });

  test("a running operation stops at the next step boundary", async () => {
    const op = await enqueue();
    const cancelDuringStart = {
      key: "pause",
      label: "Pause",
      idempotent: true,
      run: async () => {
        expect(await requestCancel(db, workspaceId, op.id)).toBe("requested");
      },
    };
    const handler = fakeProvisionHandler(provider, { extraSteps: [cancelDuringStart] });

    expect(await drain(db, handler)).toEqual(["cancelled"]);
    const { stepStatus } = await load(op.id);
    expect(stepStatus).toEqual({ create_volume: "succeeded", start: "succeeded", pause: "succeeded", verify: "cancelled" });
  });

  test("an operation that cannot be cancelled safely runs to completion", async () => {
    const op = await enqueue();
    const cancelMidway = {
      key: "pause",
      label: "Pause",
      idempotent: true,
      run: async () => void (await requestCancel(db, workspaceId, op.id)),
    };
    const handler = fakeProvisionHandler(provider, { cancellable: false, extraSteps: [cancelMidway] });

    expect(await drain(db, handler)).toEqual(["succeeded"]);
    const logs = await db.select().from(operationLogs).where(eq(operationLogs.operationId, op.id));
    expect(logs.some((log) => log.line.includes("cannot be cancelled safely"))).toBe(true);
  });

  test("finished operations report as finished", async () => {
    const op = await enqueue();
    await drain(db, fakeProvisionHandler(provider));
    expect(await requestCancel(db, workspaceId, op.id)).toBe("finished");
  });
});

describe("lease fencing", () => {
  test("a worker that lost its lease cannot write any further", async () => {
    const op = await enqueue();
    provider.plan.create = ["hang"];
    const handler = fakeProvisionHandler(provider, { createTimeoutMs: 10_000 });

    const outcome = runNext(db, handler, { leaseMs: 300 });
    await provider.hanging.promise;
    await db.update(operations).set({ leaseOwner: "another-worker" }).where(eq(operations.id, op.id));

    expect(await outcome).toBe("lease_lost");
    const { operation, stepStatus } = await load(op.id);
    expect(operation.status).toBe("running");
    expect(operation.leaseOwner).toBe("another-worker");
    expect(stepStatus.create_volume).toBe("running");
  });

  test("a step that ignores its abort signal does not keep a runner after lease loss", async () => {
    const op = await enqueue();
    const stepStarted = Promise.withResolvers<void>();
    const stubborn = {
      key: "stubborn",
      label: "Stubborn",
      idempotent: true,
      timeoutMs: 60_000,
      run: async () => {
        stepStarted.resolve();
        await new Promise(() => {});
      },
    };
    const outcome = runNext(db, fakeProvisionHandler(provider, { extraSteps: [stubborn] }), { leaseMs: 300 });
    await stepStarted.promise;
    await db.update(operations).set({ leaseOwner: "another-worker" }).where(eq(operations.id, op.id));

    const startedAt = Date.now();
    expect(await outcome).toBe("lease_lost");
    expect(Date.now() - startedAt).toBeLessThan(2000);
  });

  test("a long step keeps its lease alive through heartbeats", async () => {
    const op = await enqueue();
    const slow = {
      key: "slow",
      label: "Slow",
      idempotent: true,
      // Outlasts the lease two and a half times over.
      run: async () => void (await Bun.sleep(2500)),
    };
    const outcome = runNext(db, fakeProvisionHandler(provider, { extraSteps: [slow] }), { leaseMs: 1000 });

    await waitFor(async () => (await load(op.id)).operation.leaseOwner === "test-worker");

    // From then on, a second worker polling throughout must never be able to steal it.
    let stolen = false;
    await waitFor(async () => {
      if (await claimNextOperation(db, "thief", 1000)) stolen = true;
      return (await load(op.id)).operation.status !== "running";
    }, 6000);
    expect(stolen).toBe(false);
    expect(await outcome).toBe("succeeded");
  });
});

describe("logs", () => {
  test("registered secrets and secret-looking values are redacted", async () => {
    const op = await enqueue();
    const leaky = {
      key: "leaky",
      label: "Leaky",
      idempotent: true,
      run: async (ctx: Parameters<OperationHandler<FakeInput>["steps"][number]["run"]>[0]) => {
        ctx.registerSecret("generated-key-abc123");
        await ctx.log("provider echoed generated-key-abc123 back");
        await ctx.log("DATABASE_URL=postgres://u:hunter2@db/app");
      },
    };
    await drain(db, fakeProvisionHandler(provider, { extraSteps: [leaky] }));

    const lines = (await db.select().from(operationLogs).where(eq(operationLogs.operationId, op.id)))
      .map((log) => log.line)
      .join("\n");
    expect(lines).not.toContain("generated-key-abc123");
    expect(lines).not.toContain("hunter2");
  });
});

test("onFinish sees the final status and state, and its errors do not change the outcome", async () => {
  const events: unknown[] = [];
  const op = await enqueue();
  provider.plan.start = ["fatal"];
  const handler = {
    ...fakeProvisionHandler(provider),
    onFinish: async (event: unknown) => {
      events.push(event);
      throw new Error("hook bug");
    },
  };
  expect(await drain(db, handler)).toEqual(["failed"]);
  expect(events).toEqual([
    expect.objectContaining({ operationId: op.id, status: "failed", errorCode: "START_REFUSED", state: { volumeId: "vol-1" } }),
  ]);
});

test("onFinish writes in the transaction that records the final status", async () => {
  await enqueue();
  provider.plan.start = ["fatal"];
  const kept = {
    ...fakeProvisionHandler(provider),
    onFinish: async (event: FinishEvent) => {
      await event.db.insert(activityEvents).values({ workspaceId: event.workspaceId, eventType: "test.hook_kept", summary: "kept" });
    },
  };
  expect(await drain(db, kept)).toEqual(["failed"]);
  expect(await db.select().from(activityEvents).where(eq(activityEvents.eventType, "test.hook_kept"))).toHaveLength(1);
});

test("a hook that fails after writing has its writes undone, and the final status stands", async () => {
  const second = await enqueue();
  provider.plan.start = ["fatal"];
  const broken = {
    ...fakeProvisionHandler(provider),
    onFinish: async (event: FinishEvent) => {
      await event.db.insert(activityEvents).values({ workspaceId: event.workspaceId, eventType: "test.hook_rolled_back", summary: "rolled back" });
      throw new Error("hook bug after a write");
    },
  };
  expect(await drain(db, broken)).toEqual(["failed"]);
  // The hook's own write is undone with it; the operation's final status stands.
  expect(await db.select().from(activityEvents).where(eq(activityEvents.eventType, "test.hook_rolled_back"))).toHaveLength(0);
  const [row] = await db.select().from(operations).where(eq(operations.id, second.id));
  expect(row?.status).toBe("failed");

});

test("handlers with duplicate step keys are rejected at definition time", () => {
  const step = { key: "a", label: "A", run: async () => {} };
  expect(() => defineOperation({ type: "x", label: "X", cancellable: true, parseInput: () => ({}), steps: [step, step] })).toThrow(
    'defines step "a" twice',
  );
});
