import { instaticImageRefSchema, type CommandResult } from "@instatickit/agent-protocol";
import { hosts, type Db } from "@instatickit/db";
import { defineOperation, type StepContext } from "@instatickit/operations";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { runAgentCommand, stepTimeout } from "./agent-command";

const inputSchema = z.object({ imageRef: instaticImageRefSchema.optional() }).strict();
type Input = z.infer<typeof inputSchema>;

/**
 * Asks a host's agent to inspect Docker and report whether it can run
 * Instatic. The operation succeeds when the check ran; whether the host passed
 * is recorded on the host, because a failing host is a result, not an error.
 */
export function hostPreflightHandler(db: Db) {
  return defineOperation<Input>({
    type: "host.preflight",
    label: "Check Docker host",
    cancellable: true,
    parseInput: (raw) => inputSchema.parse(raw ?? {}),
    steps: [
      {
        key: "run_preflight",
        label: "Run checks on the host",
        idempotent: true,
        timeoutMs: stepTimeout("preflight"),
        async run(ctx) {
          // Shared with site operations: checks the host is reachable, and keys this
          // observation per attempt so a retry inspects the host again.
          const report = await runAgentCommand(
            db,
            ctx as StepContext<unknown>,
            "run_preflight",
            "preflight",
            ctx.operation.input.imageRef ? { imageRef: ctx.operation.input.imageRef } : {},
          );
          return { preflight: report };
        },
      },
      {
        key: "record",
        label: "Record the results",
        idempotent: true,
        async run(ctx) {
          const report = ctx.state.preflight as CommandResult<"preflight">;
          await db
            .update(hosts)
            .set({
              agentVersion: report.facts.agentVersion,
              dockerVersion: report.facts.dockerVersion,
              os: report.facts.os,
              architecture: report.facts.architecture,
              availableDiskBytes: report.facts.availableDiskBytes,
              allowDataDeletion: report.facts.allowDataDeletion ?? null,
              lastPreflightJson: report,
              lastPreflightAt: sql`now()`,
            })
            .where(eq(hosts.id, ctx.operation.hostId!));

          for (const check of report.checks) {
            await ctx.log(`${check.status.toUpperCase()} ${check.key}: ${check.message}`);
          }
          await ctx.log(report.ok ? "The host passed all required checks." : "The host failed at least one required check.");
        },
      },
    ],
  });
}
