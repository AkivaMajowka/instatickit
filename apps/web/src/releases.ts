import type { InstaticReleasesResponse } from "@instatickit/shared";
import { useEffect, useState } from "react";
import { api } from "./api";

let cached: Promise<InstaticReleasesResponse> | null = null;

/** Instatic's published releases, fetched once per page load (the server caches GitHub for an hour). */
export function useReleases(): InstaticReleasesResponse | null {
  const [releases, setReleases] = useState<InstaticReleasesResponse | null>(null);
  useEffect(() => {
    let live = true;
    cached ??= api.get<InstaticReleasesResponse>("/instatic/releases").catch(() => {
      cached = null;
      return { items: [], latest: null, checkedAt: new Date().toISOString(), error: "Couldn't check for Instatic releases." };
    });
    void cached.then((value) => live && setReleases(value));
    return () => {
      live = false;
    };
  }, []);
  return releases;
}

/** "0.0.21" < "0.0.22", part by part. */
export function compareVersions(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  // An unpinned tag ("latest") counts as older than any release, so updating pins one.
  if (a.some(Number.isNaN)) return b.some(Number.isNaN) ? 0 : -1;
  if (b.some(Number.isNaN)) return 1;
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

export const isBehind = (version: string, latest: string | null | undefined) => Boolean(latest && compareVersions(version, latest) < 0);
