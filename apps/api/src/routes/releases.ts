import { can, type InstaticKitUpdateResponse, type InstaticReleasesResponse } from "@instatickit/shared";
import { Hono } from "hono";
import { assertAllowed } from "../http";
import type { AppDeps, AppEnv } from "../types";
import { instaticKitVersion } from "../version";

const releasesApi = (repo: string) => `https://api.github.com/repos/${repo}/releases?per_page=30`;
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

/** Is `latest` newer than `current`? A pre-release is older than the release it leads to. */
export function isNewer(latest: string, current: string): boolean {
  const [core = current, pre] = current.split("-", 2);
  const difference = compareVersions(latest, core);
  return difference > 0 || (difference === 0 && pre !== undefined);
}

/**
 * A repository's published releases, read from GitHub's public API (no
 * credentials, nothing about the workspace is sent) and cached for an hour.
 * When GitHub can't be reached the list is empty, or the last good one.
 */
function releaseList({ releasesFetch, log }: AppDeps, product: string, repo: string) {
  let cache: Cache | null = null;
  let pending: Promise<InstaticReleasesResponse> | null = null;

  async function load(): Promise<InstaticReleasesResponse> {
    const checkedAt = new Date().toISOString();
    try {
      const response = await (releasesFetch ?? fetch)(releasesApi(repo), {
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
      log.warn(`${product} releases unavailable`, { error: error instanceof Error ? error.message : String(error) });
      // Keep the last good list if there is one; try again in a few minutes either way.
      const body = cache?.body ?? { items: [], latest: null, checkedAt, error: `Couldn't reach GitHub to check for ${product} releases.` };
      cache = { body, until: Date.now() + RETRY_MS };
      return body;
    }
  }

  return async (): Promise<InstaticReleasesResponse> => {
    if (cache && cache.until > Date.now()) return cache.body;
    pending ??= load().finally(() => {
      pending = null;
    });
    return pending;
  };
}

/**
 * Instatic's releases, so the dashboard can say which sites are behind and offer
 * the newest version (feasibility doc §26), and whether InstaticKit itself is
 * behind. Both only inform: nothing here installs anything.
 */
export function releaseRoutes(deps: AppDeps) {
  const routes = new Hono<AppEnv>();
  const instatic = releaseList(deps, "Instatic", "CoreBunch/Instatic");
  const instaticKit = releaseList(deps, "InstaticKit", "AkivaMajowka/instatickit");

  routes.get("/instatic/releases", async (c) => {
    assertAllowed(can(c.get("auth").role, "projects:read"));
    return c.json(await instatic());
  });

  routes.get("/instatickit/update", async (c) => {
    assertAllowed(can(c.get("auth").role, "workspace:read"));
    const { items, error } = await instaticKit();
    const { version: current } = instaticKitVersion();
    const latest = items[0] ?? null;
    const body: InstaticKitUpdateResponse = { current, latest, available: latest !== null && isNewer(latest.version, current), error };
    return c.json(body);
  });

  return routes;
}
