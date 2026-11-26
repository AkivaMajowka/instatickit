import { domains, operations, type Db } from "@instatickit/db";
import { defineOperation, fatal, type FinishEvent, type StepContext, type StepDefinition } from "@instatickit/operations";
import { and, eq, ne } from "drizzle-orm";
import { z } from "zod";
import { runAgentCommand, stepTimeout } from "./agent-command";
import {
  containerStep,
  healthStep,
  loadInstance,
  markFailed,
  networkStep,
  routeRequest,
  setInstance,
  siteAddresses,
  siteUrls,
  type InstanceHandlerDeps,
  type InstanceRow,
} from "./instances";

/**
 * Custom domains for Docker sites (design: feasibility doc §19). The API
 * creates and transitions the `domains` rows; these operations do the work on
 * the server and record the outcome.
 */

const domainInput = z.object({ domainId: z.uuid() }).strict();
type DomainInput = z.infer<typeof domainInput>;

async function loadDomain(db: Db, ctx: StepContext<unknown>, domainId: string) {
  const [domain] = await db
    .select()
    .from(domains)
    .where(and(eq(domains.id, domainId), eq(domains.instanceId, ctx.operation.instanceId!)));
  if (!domain) throw fatal("DOMAIN_NOT_FOUND", "The domain no longer exists.");
  return domain;
}

/**
 * The domain must already point at this site's server: every address it
 * resolves to has to be one of the default hostname's. Catches DNS that is
 * missing, still propagating, or pointing elsewhere, before anything changes.
 *
 * The lookups run on the site's server, through its agent: the worker has no
 * internet access by design.
 */
async function checkDns(deps: InstanceHandlerDeps, ctx: StepContext<unknown>, instance: InstanceRow & { hostname: string }, hostname: string) {
  const { results } = await runAgentCommand(deps.db, ctx, "dns", "resolve_hostnames", { hostnames: [hostname, instance.hostname] });
  const [domain, own] = [results.find((result) => result.hostname === hostname), results.find((result) => result.hostname === instance.hostname)];
  for (const result of [domain, own]) {
    if (result?.error) throw fatal("DNS_LOOKUP_FAILED", `Couldn't look up ${result.hostname} from the site's server: ${result.error}. Check again in a minute.`);
  }
  const found = domain?.addresses ?? [];
  const expected = own?.addresses ?? [];
  if (expected.length === 0) {
    throw fatal("DNS_NOT_READY", `Could not resolve the site's own address ${instance.hostname}, so ${hostname} can't be compared with it.`);
  }
  const target = `an A record to ${expected.join(" or ")}, or a CNAME to ${instance.hostname}`;
  if (found.length === 0) throw fatal("DNS_NOT_READY", `${hostname} doesn't resolve yet. Create ${target}, then check again.`);
  const stray = found.filter((address) => !expected.includes(address));
  if (stray.length > 0) {
    throw fatal(
      "DNS_NOT_READY",
      `${hostname} points to ${stray.join(", ")}, not to this site's server. Change it to ${target}. If the domain is behind a proxy such as Cloudflare's orange cloud, switch it to DNS only.`,
    );
  }
  return found;
}

/** The current image and network, so the container step can recreate the container with new origins. */
function prepareStep<I>(deps: InstanceHandlerDeps): StepDefinition<I> {
  return {
    key: "prepare",
    label: "Read the site's current image",
    idempotent: true,
    async run(ctx) {
      const instance = await loadInstance(deps.db, ctx as StepContext<unknown>);
      if (!instance.imageDigest) throw fatal("NOT_DEPLOYED", "The site has not been deployed yet.");
      return { digestRef: instance.imageDigest };
    },
  };
}

function routeStep<I>(deps: InstanceHandlerDeps): StepDefinition<I> {
  return {
    key: "route",
    label: "Update the site's route",
    idempotent: true,
    timeoutMs: stepTimeout("set_instance_route"),
    async run(ctx) {
      const instance = await loadInstance(deps.db, ctx as StepContext<unknown>);
      const route = await routeRequest(deps.db, instance);
      await runAgentCommand(deps.db, ctx as StepContext<unknown>, "route", "set_instance_route", route);
      await ctx.log(`Routing ${[route.hostname, ...route.aliases].join(", ")} to the site.`);
    },
  };
}

function recordUrlsStep<I>(deps: InstanceHandlerDeps, finish: (ctx: StepContext<I>) => Promise<void>): StepDefinition<I> {
  return {
    key: "record",
    label: "Record the addresses",
    idempotent: true,
    async run(ctx) {
      await finish(ctx);
      const instance = await loadInstance(deps.db, ctx as StepContext<unknown>);
      await setInstance(deps.db, instance.id, siteUrls((await siteAddresses(deps.db, instance)).primary));
    },
  };
}

/**
 * Asks the agent which certificate the edge serves for the domain, waiting a
 * bounded time for Caddy to obtain a trusted one. Never fails the operation:
 * the domain works over HTTP-01 retries, and the state says what is going on.
 */
export async function certificateState(deps: Pick<InstanceHandlerDeps, "db" | "edgeTls">, ctx: StepContext<unknown>, hostname: string, waitMs: number) {
  const deadline = Date.now() + waitMs;
  for (let round = 1; ; round += 1) {
    // A distinct step key per round: each check is a fresh observation, not the first one replayed.
    const result = await runAgentCommand(deps.db, ctx, `certificate-${round}`, "check_certificate", { hostname });
    if (result.trusted) return { state: "trusted" as const, result };
    // Caddy's internal CA (tests, private networks) is never publicly trusted; don't wait for it.
    if (deps.edgeTls.mode === "internal" && result.served) return { state: "untrusted" as const, result };
    if (Date.now() >= deadline) return { state: result.served ? ("untrusted" as const) : ("pending" as const), result };
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
}

async function recordCertificate(db: Db, domainId: string, outcome: Awaited<ReturnType<typeof certificateState>>) {
  await db
    .update(domains)
    .set({
      certificateState: outcome.state,
      certificateIssuer: outcome.result.issuer,
      certificateNotAfter: outcome.result.notAfter ? new Date(outcome.result.notAfter) : null,
      lastCheckedAt: new Date(),
      errorMessage: outcome.state === "trusted" ? null : certificateAdvice(outcome),
    })
    .where(eq(domains.id, domainId));
}

export function certificateAdvice(outcome: Awaited<ReturnType<typeof certificateState>>): string {
  if (outcome.state === "pending") {
    return `No certificate yet (${outcome.result.error ?? "none served"}). Let's Encrypt must reach port 80 on this domain; check its DNS and the firewall, then check again.`;
  }
  return `The certificate isn't publicly trusted yet (${outcome.result.error ?? "untrusted"}${outcome.result.issuer ? `, issued by ${outcome.result.issuer}` : ""}).`;
}

function certificateStep(deps: InstanceHandlerDeps, waitMs: number): StepDefinition<DomainInput> {
  return {
    key: "certificate",
    label: "Check the certificate",
    idempotent: true,
    timeoutMs: waitMs + stepTimeout("check_certificate") * 2,
    async run(ctx) {
      const domain = await loadDomain(deps.db, ctx as StepContext<unknown>, ctx.operation.input.domainId);
      const outcome = await certificateState(deps, ctx as StepContext<unknown>, domain.hostname, waitMs);
      await recordCertificate(deps.db, domain.id, outcome);
      await ctx.log(
        outcome.state === "trusted"
          ? `Trusted certificate from ${outcome.result.issuer ?? "a public CA"}, valid until ${outcome.result.notAfter}.`
          : certificateAdvice(outcome),
        outcome.state === "trusted" ? "stdout" : "stderr",
      );
    },
  };
}

/**
 * A failed domain change: the domain records why. The site is in doubt only if
 * its container was replaced and the failure was about the site itself, not
 * about reaching it through the new domain.
 */
async function finishDomain(db: Db, event: FinishEvent, failedStatus: "failed" | "active") {
  if (event.status === "succeeded" || !event.instanceId) return;
  const [operation] = await db.select({ input: operations.inputJson }).from(operations).where(eq(operations.id, event.operationId));
  const domainId = (operation?.input as { domainId?: string } | undefined)?.domainId;
  if (domainId) {
    await db
      .update(domains)
      .set({ status: failedStatus, errorMessage: event.errorMessage ?? "The change did not complete." })
      .where(and(eq(domains.id, domainId), ne(domains.status, "removed")));
  }
  if (event.state.containerTouched === true && event.errorCode !== "DOMAIN_UNREACHABLE") await markFailed(db, event);
}

export function domainHandlers(deps: InstanceHandlerDeps) {
  const { db } = deps;
  const certificateWaitMs = deps.certificateWaitMs ?? 120_000;
  const currentVersion = (_input: unknown, instance: InstanceRow) => instance.instaticVersion;

  const add = defineOperation<DomainInput>({
    type: "instance.add_domain",
    label: "Add domain",
    cancellable: false,
    parseInput: (raw) => domainInput.parse(raw),
    onFinish: (event) => finishDomain(event.db, event, "failed"),
    steps: [
      {
        key: "dns",
        label: "Check the domain's DNS",
        idempotent: true,
        async run(ctx) {
          const instance = await loadInstance(db, ctx as StepContext<unknown>);
          const domain = await loadDomain(db, ctx as StepContext<unknown>, ctx.operation.input.domainId);
          const addresses = await checkDns(deps, ctx as StepContext<unknown>, instance, domain.hostname);
          await db.update(domains).set({ lastCheckedAt: new Date(), errorMessage: null }).where(eq(domains.id, domain.id));
          await ctx.log(`${domain.hostname} points to this site's server (${addresses.join(", ")}).`);
        },
      },
      prepareStep(deps),
      networkStep(deps),
      containerStep(deps, currentVersion),
      routeStep(deps),
      {
        key: "wait_healthy",
        label: "Check the site through the domain",
        idempotent: true,
        timeoutMs: (deps.healthWaitMs ?? 240_000) + 120_000,
        async run(ctx) {
          const instance = await loadInstance(db, ctx as StepContext<unknown>);
          const domain = await loadDomain(db, ctx as StepContext<unknown>, ctx.operation.input.domainId);
          const probe = await runAgentCommand(db, ctx as StepContext<unknown>, "wait_healthy", "probe_instance", {
            instanceId: instance.id,
            hostname: domain.hostname,
            waitUntilHealthyMs: deps.healthWaitMs ?? 240_000,
          });
          // Its own code: the site may be fine on its other addresses, only this domain doesn't reach it.
          if (!probe.healthy) throw fatal("DOMAIN_UNREACHABLE", `The site did not answer through ${domain.hostname}.`);
          await setInstance(db, instance.id, { health: "healthy", lastHealthyAt: new Date(), lastHealthCheckAt: new Date() });
          await ctx.log(`The site answers through ${domain.hostname}.`);
        },
      },
      recordUrlsStep(deps, async (ctx) => {
        await db
          .update(domains)
          .set({ status: "active", activatedAt: new Date(), errorMessage: null })
          .where(eq(domains.id, ctx.operation.input.domainId));
      }),
      certificateStep(deps, certificateWaitMs),
    ],
  });

  const remove = defineOperation<DomainInput>({
    type: "instance.remove_domain",
    label: "Remove domain",
    cancellable: false,
    parseInput: (raw) => domainInput.parse(raw),
    onFinish: (event) => finishDomain(event.db, event, "failed"),
    steps: [
      // The domain is already "removing", so it is left out of the route and the origins.
      routeStep(deps),
      prepareStep(deps),
      networkStep(deps),
      containerStep(deps, currentVersion),
      // The container was recreated: not done until the site answers again.
      healthStep(deps),
      recordUrlsStep(deps, async (ctx) => {
        await db.update(domains).set({ status: "removed", isPrimary: false }).where(eq(domains.id, ctx.operation.input.domainId));
        await ctx.log("The domain was removed from the site.");
      }),
    ],
  });

  /** After the API moves the primary flag: the origins' order and the site's links follow it. */
  const primary = defineOperation<Record<string, never>>({
    type: "instance.apply_primary_domain",
    label: "Change primary address",
    cancellable: false,
    parseInput: (raw) => z.object({}).strict().parse(raw ?? {}),
    onFinish: (event) => (event.state.containerTouched === true ? markFailed(event.db, event) : Promise.resolve()),
    steps: [prepareStep(deps), networkStep(deps), containerStep(deps, currentVersion), healthStep(deps), recordUrlsStep(deps, async () => {})],
  });

  const recheck = defineOperation<DomainInput>({
    type: "instance.check_certificate",
    label: "Check certificate",
    cancellable: true,
    parseInput: (raw) => domainInput.parse(raw),
    steps: [certificateStep(deps, 0)],
  });

  return [add, remove, primary, recheck];
}
