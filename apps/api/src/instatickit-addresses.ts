import { instaticKitDomains, type Db } from "@instatickit/db";
import { and, eq, ne } from "drizzle-orm";

/**
 * InstaticKit's own addresses: the install origin (INSTATICKIT_PUBLIC_ORIGIN) plus the domains
 * added in Settings. The install origin is always accepted, so a domain that stops
 * working never locks anyone out.
 *
 * Domains go live in the worker, so a request from an origin that isn't cached looks
 * that one hostname up. Removals start in the API, which reads the list again.
 */
export class InstaticKitAddresses {
  readonly installHostname: string;
  private live = new Set<string>();
  private primary: string | null = null;
  private loading: Promise<void> | null = null;

  constructor(
    private readonly db: Db,
    readonly installOrigin: string,
  ) {
    this.installHostname = new URL(installOrigin).hostname;
  }

  /** Reads the live domains again. Call after changing them. */
  async refresh(): Promise<void> {
    this.loading ??= (async () => {
      try {
        const rows = await this.db
          .select({ hostname: instaticKitDomains.hostname, isPrimary: instaticKitDomains.isPrimary })
          .from(instaticKitDomains)
          .where(eq(instaticKitDomains.status, "active"));
        this.live = new Set(rows.map((row) => `https://${row.hostname}`));
        const primary = rows.find((row) => row.isPrimary);
        this.primary = primary ? `https://${primary.hostname}` : null;
      } finally {
        this.loading = null;
      }
    })();
    await this.loading;
  }

  /** Whether a browser request from this origin is InstaticKit's own (the CSRF check). */
  async allows(origin: string | undefined): Promise<boolean> {
    if (!origin) return false;
    if (origin === this.installOrigin || this.live.has(origin)) return true;
    if (!origin.startsWith("https://")) return false;
    const [row] = await this.db
      .select({ id: instaticKitDomains.id })
      .from(instaticKitDomains)
      .where(and(eq(instaticKitDomains.hostname, origin.slice("https://".length)), eq(instaticKitDomains.status, "active")));
    if (row) this.live.add(origin);
    return Boolean(row);
  }

  /** The main address: what reset links and server enrollment commands point at. */
  async primaryOrigin(): Promise<string> {
    await this.refresh();
    return this.primary ?? this.installOrigin;
  }

  /** Hostnames sites can't use: the install hostname and every InstaticKit domain not removed. */
  async isInstaticKitHostname(hostname: string): Promise<boolean> {
    if (hostname === this.installHostname) return true;
    const [row] = await this.db
      .select({ id: instaticKitDomains.id })
      .from(instaticKitDomains)
      .where(and(eq(instaticKitDomains.hostname, hostname), ne(instaticKitDomains.status, "removed")));
    return Boolean(row);
  }
}
