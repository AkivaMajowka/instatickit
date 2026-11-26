import { can, type InstaticReleasesResponse } from "@instatickit/shared";
import { Hono } from "hono";
import { assertAllowed } from "../http";
import type { AppDeps, AppEnv } from "../types";

const RELEASES_API = "https://api.github.com/repos/CoreBunch/Instatic/releases?per_page=30";
const FRESH_MS = 60 * 60_000;
const RETRY_MS = 5 * 60_000;

type Cache = { body: InstaticReleasesResponse; until: number };

/** "0.0.21" < "0.0.22"; compares numerically, part by part. */
export function compareVersions(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

/**
 * Instatic's published releases, so the dashboard can say which sites are
 * behind and offer the newest version (feasibility doc §26). Read from GitHub's
 * public API (no credentials, nothing about the workspace is sent) and cached
 * for an hour; when GitHub can't be reached the list is empty and the UI falls
 * back to typing a version.
 */
export function releaseRoutes({ releasesFetch, log }: AppDeps) {
  const routes = new Hono<AppEnv>();
  let cache: Cache | null = null;
  let pending: Promise<InstaticReleasesResponse> | null = null;

  async function load(): Promise<InstaticReleasesResponse> {
    const checkedAt = new Date().toISOString();
    try {
      const response = await (releasesFetch ?? fetch)(RELEASES_API, {
        headers: { accept: "application/vnd.github+json", "user-agent": "instatickit" },
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
      const rows = (await response.json()) as { tag_name: string; published_at: string; html_url: string; draft: boolean; prerelease: boolean }[];
      const items = rows
        .filter((row) => !row.draft && !row.prerelease && /^v?\d+\.\d+\.\d+$/.test(row.tag_name))
        .map((row) => ({ version: row.tag_name.replace(/^v/, ""), publishedAt: row.published_at, url: row.html_url }))
        .sort((left, right) => compareVersions(right.version, left.version));
      const body = { items, latest: items[0]?.version ?? null, checkedAt, error: null };
      cache = { body, until: Date.now() + FRESH_MS };
      return body;
    } catch (error) {
      log.warn("instatic releases unavailable", { error: error instanceof Error ? error.message : String(error) });
      // Keep the last good list if there is one; try again in a few minutes either way.
      const body = cache?.body ?? { items: [], latest: null, checkedAt, error: "Couldn't reach GitHub to check for Instatic releases." };
      cache = { body, until: Date.now() + RETRY_MS };
      return body;
    }
  }

  routes.get("/instatic/releases", async (c) => {
    const { role } = c.get("auth");
    assertAllowed(can(role, "projects:read"));
    if (cache && cache.until > Date.now()) return c.json(cache.body);
    pending ??= load().finally(() => {
      pending = null;
    });
    return c.json(await pending);
  });

  return routes;
}
