import type { CommandResult } from "@instatickit/agent-protocol";
import { Resolver } from "node:dns/promises";

/** A and AAAA lookups for one name. Replaced in tests. */
export type ResolveHost = (hostname: string) => Promise<string[]>;

/** No records is an answer, not an error: the caller explains what record to create. */
const NO_RECORDS = new Set(["ENODATA", "ENOTFOUND"]);

export const resolveWithSystemDns: ResolveHost = async (hostname) => {
  const resolver = new Resolver({ timeout: 5_000, tries: 2 });
  const lookup = async (family: 4 | 6) => {
    try {
      return family === 4 ? await resolver.resolve4(hostname) : await resolver.resolve6(hostname);
    } catch (error) {
      if (NO_RECORDS.has((error as NodeJS.ErrnoException).code ?? "")) return [];
      throw error;
    }
  };
  return [...(await lookup(4)), ...(await lookup(6))];
};

export async function resolveHostnames(hostnames: string[], resolve: ResolveHost = resolveWithSystemDns): Promise<CommandResult<"resolve_hostnames">> {
  const results = await Promise.all(
    hostnames.map(async (hostname) => {
      try {
        return { hostname, addresses: [...new Set(await resolve(hostname))].slice(0, 32), error: null };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return { hostname, addresses: [], error: `DNS lookup failed${code ? ` (${code})` : ""}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300) };
      }
    }),
  );
  return { results };
}
