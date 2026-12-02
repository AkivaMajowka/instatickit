import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * InstaticKit's own version: the root package.json's, which the release workflow checks
 * against the tag. INSTATICKIT_COMMIT is set at image build time by the release workflow.
 */
export function instaticKitVersion(env: Record<string, string | undefined> = process.env): { version: string; commit: string | null } {
  const root = JSON.parse(readFileSync(join(import.meta.dir, "../../../package.json"), "utf8")) as { version?: string };
  const commit = env.INSTATICKIT_COMMIT?.trim();
  return { version: root.version ?? "0.0.0", commit: commit ? commit.slice(0, 12) : null };
}
