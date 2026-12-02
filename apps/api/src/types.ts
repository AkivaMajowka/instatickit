import type { Db } from "@instatickit/db";
import type { Logger, SecretBox } from "@instatickit/security";
import type { Role, WorkspaceDto } from "@instatickit/shared";
import type { BlockList } from "node:net";
import type { RateLimiter } from "./rate-limit";
import type { InstaticKitAddresses } from "./instatickit-addresses";

export type AuthContext = {
  sessionId: string;
  user: { id: string; email: string; name: string };
  role: Role;
  workspace: WorkspaceDto;
};

export type AppDeps = {
  db: Db;
  log: Logger;
  publicOrigin: string;
  webDistDir?: string;
  limiter: RateLimiter;
  /** Seals instance secrets at creation and opens them for the claiming agent only. */
  secretBox: SecretBox;
  /**
   * Required to complete first-run setup, so that whoever reaches a fresh
   * public install first cannot claim it.
   */
  setupToken: string;
  /** Proxies whose X-Forwarded-For is believed when attributing client addresses. */
  trustedProxies: BlockList | null;
  /**
   * Where the agent on InstaticKit's own server keeps its local secret (a volume the app mounts
   * read-only). Unset: that agent can't connect by itself, only with an enrollment token.
   */
  localAgentSecretFile?: string;
  /** Replaces the network for Railway's API, in tests. */
  railwayFetch?: typeof fetch;
  /** Replaces the network for Render's API, in tests. */
  renderFetch?: typeof fetch;
  /** Replaces the network for GitHub's list of Instatic releases, in tests. */
  releasesFetch?: typeof fetch;
  /** Replaces public DNS lookups, in tests. */
  lookupAddresses?: (hostname: string) => Promise<string[]>;
};

/** What route factories receive: the app's dependencies plus InstaticKit's addresses. */
export type RouteDeps = AppDeps & { addresses: InstaticKitAddresses };

export type AppEnv = {
  Variables: {
    auth: AuthContext;
    log: Logger;
  };
};
