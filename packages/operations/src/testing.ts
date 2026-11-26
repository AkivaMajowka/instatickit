import { workspaces, type Db } from "@instatickit/db";
import { createLogger } from "@instatickit/security";
import { claimNextOperation } from "./queue";
import { runOperation, type RunnerOptions } from "./runner";
import { defineOperation, fatal, retryable, type OperationHandler, type RunOutcome, type StepDefinition } from "./types";

/**
 * Test doubles for the operations engine. `createVolume` is deliberately NOT
 * idempotent, like many real provider APIs: calling it twice makes two
 * volumes. Any engine bug that re-runs a step blindly shows up as a duplicate.
 */
export type FakeBehaviour =
  | "ok"
  | "transient"
  | "fatal"
  /** Never returns; rejects when the step's signal aborts. */
  | "hang"
  /** Takes effect, then never returns: the provider did it but we never heard back. */
  | "applied-then-hang";

export class FakeProvider {
  readonly volumes: { id: string; name: string }[] = [];
  readonly started: string[] = [];
  createCalls = 0;
  startCalls = 0;
  readonly plan: { create: FakeBehaviour[]; start: FakeBehaviour[] } = { create: [], start: [] };
  /** Resolves when a call starts hanging, so tests can act mid-step. */
  hanging = Promise.withResolvers<void>();

  private hang(signal: AbortSignal): Promise<never> {
    this.hanging.resolve();
    return new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }

  private next(queue: FakeBehaviour[]): FakeBehaviour {
    return queue.shift() ?? "ok";
  }

  async createVolume(name: string, signal: AbortSignal): Promise<string> {
    this.createCalls++;
    const behaviour = this.next(this.plan.create);
    if (behaviour === "transient") throw retryable("PROVIDER_UNAVAILABLE", "Provider returned 503");
    if (behaviour === "fatal") throw fatal("QUOTA_EXCEEDED", "Volume quota exceeded");
    if (behaviour === "hang") return this.hang(signal);
    const id = `vol-${this.volumes.length + 1}`;
    this.volumes.push({ id, name });
    if (behaviour === "applied-then-hang") return this.hang(signal);
    return id;
  }

  findVolumes(name: string): string[] {
    return this.volumes.filter((volume) => volume.name === name).map((volume) => volume.id);
  }

  /** Idempotent: starting a started volume is a no-op. */
  async start(volumeId: string, signal: AbortSignal): Promise<void> {
    this.startCalls++;
    const behaviour = this.next(this.plan.start);
    if (behaviour === "transient") throw retryable("PROVIDER_UNAVAILABLE", "Provider returned 503");
    if (behaviour === "fatal") throw fatal("START_REFUSED", "Provider refused to start the volume");
    if (behaviour === "hang" || behaviour === "applied-then-hang") return this.hang(signal);
    if (!this.started.includes(volumeId)) this.started.push(volumeId);
  }
}

export type FakeInput = { name: string };

function parseFakeInput(raw: unknown): FakeInput {
  const name = (raw as { name?: unknown } | null)?.name;
  if (typeof name !== "string" || !name) throw new Error("input.name must be a non-empty string");
  return { name };
}

export function fakeProvisionHandler(
  provider: FakeProvider,
  options: { reconcile?: boolean; cancellable?: boolean; createTimeoutMs?: number; extraSteps?: StepDefinition<FakeInput>[] } = {},
): OperationHandler<FakeInput> {
  const createVolume: StepDefinition<FakeInput> = {
    key: "create_volume",
    label: "Create volume",
    timeoutMs: options.createTimeoutMs ?? 200,
    async run(ctx) {
      const volumeId = await provider.createVolume(ctx.operation.input.name, ctx.signal);
      return { volumeId };
    },
    ...(options.reconcile === false
      ? {}
      : {
          async reconcile(ctx) {
            const found = provider.findVolumes(ctx.operation.input.name);
            if (found.length === 0) return { status: "not_done" as const };
            if (found.length === 1) return { status: "done" as const, state: { volumeId: found[0] } };
            return { status: "unknown" as const };
          },
        }),
  };

  return defineOperation<FakeInput>({
    type: "fake.provision",
    label: "Provision fake site",
    cancellable: options.cancellable ?? true,
    parseInput: parseFakeInput,
    steps: [
      createVolume,
      {
        key: "start",
        label: "Start",
        idempotent: true,
        async run(ctx) {
          await provider.start(String(ctx.state.volumeId), ctx.signal);
        },
      },
      ...(options.extraSteps ?? []),
      {
        key: "verify",
        label: "Verify",
        async run(ctx) {
          await ctx.log(`volume ${String(ctx.state.volumeId)} is running`);
          return { verified: true };
        },
      },
    ],
  });
}

export async function seedTestWorkspace(db: Db, slug = "studio") {
  const [workspace] = await db.insert(workspaces).values({ name: slug, slug }).returning();
  return workspace!;
}

export const quietLogger = () => createLogger(() => {});

/** Claims and runs one operation, like a single worker tick. */
export async function runNext<I>(
  db: Db,
  handler: OperationHandler<I>,
  options: Partial<RunnerOptions> = {},
): Promise<RunOutcome | null> {
  const workerId = options.workerId ?? "test-worker";
  const leaseMs = options.leaseMs ?? 5_000;
  const operation = await claimNextOperation(db, workerId, leaseMs);
  if (!operation) return null;
  return runOperation(db, operation, handler, { log: quietLogger(), backoffMs: () => 0, ...options, workerId, leaseMs });
}

/** Runs ticks until the queue is empty, returning each outcome. */
export async function drain<I>(db: Db, handler: OperationHandler<I>, options: Partial<RunnerOptions> = {}) {
  const outcomes: RunOutcome[] = [];
  for (let tick = 0; tick < 20; tick++) {
    const outcome = await runNext(db, handler, options);
    if (outcome === null) return outcomes;
    outcomes.push(outcome);
  }
  throw new Error(`Queue did not drain: ${outcomes.join(", ")}`);
}
