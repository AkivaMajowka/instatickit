import { instances, type Db } from "@instatickit/db";
import type { StepContext, StepDefinition } from "@instatickit/operations";
import { eq } from "drizzle-orm";

/**
 * The one step of bringing in an existing Railway or Render site (feasibility
 * doc §30). The API already judged and recorded it without changing anything at
 * the provider; this checks the site answers and records its status. A site the
 * provider reports stopped is recorded as stopped (Restart starts it); one that
 * should run but doesn't answer is still brought in, marked unhealthy, since it
 * is the user's live site either way.
 */
export function adoptCheckStep(deps: {
  db: Db;
  siteFetch: (url: string) => Promise<Response>;
  pause: () => Promise<unknown>;
  instanceOf: (ctx: StepContext<unknown>) => Promise<typeof instances.$inferSelect>;
  /** Whether the provider reports the site stopped (a stopped Railway deployment, a suspended Render service). */
  stoppedAtProvider: (ctx: StepContext<unknown>) => Promise<boolean>;
  provider: "Railway" | "Render";
  withinMs?: number;
}): StepDefinition<Record<string, never>> {
  return {
    key: "check",
    label: "Check that the site answers",
    idempotent: true,
    timeoutMs: (deps.withinMs ?? 120_000) + 60_000,
    async run(ctx) {
      const instance = await deps.instanceOf(ctx as StepContext<unknown>);
      if (await deps.stoppedAtProvider(ctx as StepContext<unknown>)) {
        await deps.db
          .update(instances)
          .set({ status: "stopped", desiredState: "stopped", health: "unknown", lastHealthCheckAt: new Date() })
          .where(eq(instances.id, instance.id));
        await ctx.log(`The site is stopped in ${deps.provider}. It's in InstaticKit as stopped; Restart starts it. Nothing was changed at the provider.`);
        return;
      }
      const url = `https://${instance.hostname}/health`;
      const deadline = Date.now() + (deps.withinMs ?? 120_000);
      let healthy = false;
      let last = "no answer";
      while (!healthy && Date.now() < deadline) {
        const response = await deps.siteFetch(url).catch(() => null);
        healthy = response?.status === 200;
        if (!healthy) {
          last = response ? `${response.status}` : "no answer";
          await deps.pause();
        }
      }
      const now = new Date();
      await deps.db
        .update(instances)
        .set({
          status: instance.setupState === "gated" ? "awaiting_setup" : "running",
          desiredState: "running",
          health: healthy ? "healthy" : "unhealthy",
          lastHealthCheckAt: now,
          ...(healthy ? { lastHealthyAt: now } : {}),
        })
        .where(eq(instances.id, instance.id));
      await ctx.log(healthy ? `${url} answers. The site is in InstaticKit; nothing was changed at the provider.` : `${url} didn't answer (${last}). The site is in InstaticKit anyway, marked unhealthy.`, healthy ? "stdout" : "stderr");
    },
  };
}
