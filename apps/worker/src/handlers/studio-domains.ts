import type { TlsSettings } from "./instances";
import { hosts, operations, studioDomains, type Db } from "@instatickit/db";
import { defineOperation, fatal, type FinishEvent, type StepContext } from "@instatickit/operations";
import { and, eq, ne } from "drizzle-orm";
import { z } from "zod";
import { runAgentCommand, stepTimeout } from "./agent-command";
import { certificateAdvice, certificateState } from "./domains";

/**
 * Domains for InstaticKit itself (Settings → Studio address). The agent on InstaticKit's
 * server routes them next to its install hostname, which never changes here.
 */

const input = z.object({ domainId: z.uuid() }).strict();
type Input = z.infer<typeof input>;

export type StudioDomainHandlerDeps = { db: Db; edgeTls: TlsSettings; certificateWaitMs?: number };

async function loadDomain(db: Db, domainId: string) {
  const [domain] = await db.select().from(studioDomains).where(and(eq(studioDomains.id, domainId), ne(studioDomains.status, "removed")));
  if (!domain) throw fatal("DOMAIN_NOT_FOUND", "The domain no longer exists.");
  return domain;
}

/** The install hostname, as the agent reported it: the reference the new domain's DNS is compared with. */
async function installHostname(db: Db, ctx: StepContext<unknown>) {
  const [host] = await db.select({ studioHostname: hosts.studioHostname }).from(hosts).where(eq(hosts.id, ctx.operation.hostId!));
  if (!host?.studioHostname) throw fatal("NOT_STUDIO_SERVER", "This server doesn't run InstaticKit (its agent has no INSTATICKIT_HOSTNAME).");
  return host.studioHostname;
}

/** Every Studio domain that should be routed: live ones, plus (when adding) the one being added. */
async function aliases(db: Db, change: { add?: string; remove?: string }) {
  const live = await db.select({ hostname: studioDomains.hostname }).from(studioDomains).where(eq(studioDomains.status, "active"));
  const names = new Set(live.map((row) => row.hostname));
  if (change.add) names.add(change.add);
  if (change.remove) names.delete(change.remove);
  return [...names].sort();
}

/** A failed change: an added domain records why; a removal that failed leaves the domain live. */
async function finish(db: Db, event: FinishEvent, failedStatus: "failed" | "active") {
  if (event.status === "succeeded") return;
  const [operation] = await db.select({ input: operations.inputJson }).from(operations).where(eq(operations.id, event.operationId));
  const domainId = (operation?.input as { domainId?: string } | undefined)?.domainId;
  if (!domainId) return;
  await db
    .update(studioDomains)
    .set({ status: failedStatus, errorMessage: event.errorMessage ?? "The change did not complete." })
    .where(and(eq(studioDomains.id, domainId), ne(studioDomains.status, "removed")));
}

export function studioDomainHandlers(deps: StudioDomainHandlerDeps) {
  const { db } = deps;
  const certificateWaitMs = deps.certificateWaitMs ?? 120_000;

  const add = defineOperation<Input>({
    type: "studio.add_domain",
    label: "Add InstaticKit domain",
    cancellable: false,
    parseInput: (raw) => input.parse(raw),
    onFinish: (event) => finish(event.db, event, "failed"),
    steps: [
      {
        key: "dns",
        label: "Check the domain's DNS",
        idempotent: true,
        timeoutMs: stepTimeout("resolve_hostnames"),
        async run(ctx) {
          const domain = await loadDomain(db, ctx.operation.input.domainId);
          const own = await installHostname(db, ctx as StepContext<unknown>);
          const { results } = await runAgentCommand(db, ctx as StepContext<unknown>, "dns", "resolve_hostnames", { hostnames: [domain.hostname, own] });
          const found = results.find((result) => result.hostname === domain.hostname);
          const expected = results.find((result) => result.hostname === own);
          for (const result of [found, expected]) {
            if (result?.error) throw fatal("DNS_LOOKUP_FAILED", `Couldn't look up ${result.hostname} from the server: ${result.error}. Check again in a minute.`);
          }
          const target = expected?.addresses ?? [];
          if (target.length === 0) throw fatal("DNS_NOT_READY", `Could not resolve the install address ${own}, so ${domain.hostname} can't be compared with it.`);
          const how = `an A record to ${target.join(" or ")}, or a CNAME to ${own}`;
          const addresses = found?.addresses ?? [];
          if (addresses.length === 0) throw fatal("DNS_NOT_READY", `${domain.hostname} doesn't resolve yet. Create ${how}, then check again.`);
          const stray = addresses.filter((address) => !target.includes(address));
          if (stray.length > 0) {
            throw fatal(
              "DNS_NOT_READY",
              `${domain.hostname} points to ${stray.join(", ")}, not to InstaticKit's server. Change it to ${how}. If it's behind a proxy such as Cloudflare's orange cloud, switch it to DNS only.`,
            );
          }
          await db.update(studioDomains).set({ lastCheckedAt: new Date(), errorMessage: null }).where(eq(studioDomains.id, domain.id));
          await ctx.log(`${domain.hostname} points to InstaticKit's server (${addresses.join(", ")}).`);
        },
      },
      {
        key: "route",
        label: "Route the domain to InstaticKit",
        idempotent: true,
        timeoutMs: stepTimeout("set_studio_aliases"),
        async run(ctx) {
          const domain = await loadDomain(db, ctx.operation.input.domainId);
          const result = await runAgentCommand(db, ctx as StepContext<unknown>, "route", "set_studio_aliases", { aliases: await aliases(db, { add: domain.hostname }) });
          await db
            .update(studioDomains)
            .set({ status: "active", activatedAt: domain.activatedAt ?? new Date(), errorMessage: null })
            .where(eq(studioDomains.id, domain.id));
          await ctx.log(`InstaticKit answers on ${[result.hostname, ...result.aliases].join(", ")}.`);
        },
      },
      {
        key: "certificate",
        label: "Check the certificate",
        idempotent: true,
        timeoutMs: certificateWaitMs + stepTimeout("check_certificate") * 2,
        async run(ctx) {
          const domain = await loadDomain(db, ctx.operation.input.domainId);
          const outcome = await certificateState(deps, ctx as StepContext<unknown>, domain.hostname, certificateWaitMs);
          await db
            .update(studioDomains)
            .set({
              certificateState: outcome.state,
              certificateIssuer: outcome.result.issuer,
              certificateNotAfter: outcome.result.notAfter ? new Date(outcome.result.notAfter) : null,
              lastCheckedAt: new Date(),
              errorMessage: outcome.state === "trusted" ? null : certificateAdvice(outcome),
            })
            .where(eq(studioDomains.id, domain.id));
          await ctx.log(
            outcome.state === "trusted"
              ? `Trusted certificate from ${outcome.result.issuer ?? "a public CA"}, valid until ${outcome.result.notAfter}.`
              : certificateAdvice(outcome),
            outcome.state === "trusted" ? "stdout" : "stderr",
          );
        },
      },
    ],
  });

  const remove = defineOperation<Input>({
    type: "studio.remove_domain",
    label: "Remove InstaticKit domain",
    cancellable: false,
    parseInput: (raw) => input.parse(raw),
    onFinish: (event) => finish(event.db, event, "active"),
    steps: [
      {
        key: "route",
        label: "Stop routing the domain",
        idempotent: true,
        timeoutMs: stepTimeout("set_studio_aliases"),
        async run(ctx) {
          const domain = await loadDomain(db, ctx.operation.input.domainId);
          await runAgentCommand(db, ctx as StepContext<unknown>, "route", "set_studio_aliases", { aliases: await aliases(db, { remove: domain.hostname }) });
          await db.update(studioDomains).set({ status: "removed", isPrimary: false }).where(eq(studioDomains.id, domain.id));
          await ctx.log(`InstaticKit no longer answers on ${domain.hostname}.`);
        },
      },
    ],
  });

  return [add, remove];
}
