import { SecretValue } from "@instatickit/security";
import type { DatabaseType, DeploymentProfileId, ProviderId, StorageRole } from "@instatickit/shared";
import { InstaticProfileError, instaticImageRef, normalizeInstaticVersion } from "./image";
import { assertValidInstaticSecretKey } from "./secret-key";

export const INSTATIC_HEALTH_PATH = "/health";
const STATIC_DIR = "/app/dist";

export type StorageMount = { role: StorageRole; path: string };

/**
 * How PUBLIC_ORIGIN gets its value:
 * - `explicit`: we know the hostname and set it.
 * - `railway-reference`: a Railway variable reference resolved by the platform.
 * - `render-auto`: Instatic reads RENDER_EXTERNAL_URL itself; set explicitly
 *   only once a custom domain exists.
 */
type OriginStrategy = "explicit" | "railway-reference" | "render-auto";

export type DeploymentProfile = {
  id: DeploymentProfileId;
  /** Stored on the instance; bump when this definition changes for new installs. */
  version: number;
  providerId: ProviderId;
  port: number;
  mounts: readonly StorageMount[];
  sqliteDatabaseUrl: string;
  uploadsDir: string;
  origin: OriginStrategy;
  /** Platform-specific variables the official templates require. */
  platformEnv: Readonly<Record<string, string>>;
  /** Only where we control the proxy network and know its exact CIDR. */
  allowsTrustedProxyCidrs: boolean;
  /** Instatic writes its runtime npm cache under the OS temp directory. */
  requiresWritableTmp: true;
  /**
   * Instatic keeps per-process state (collab relay, render cache, form
   * challenges) and local uploads, so even with Postgres it runs as one container.
   */
  maxInstances: 1;
};

/**
 * Mirrors Instatic's own deployment definitions (checked against v0.0.21):
 * docker-vps-v1 follows compose.prod.yml + compose.sqlite.yml, whose two
 * directories exist in the image owned by the non-root `bun` user, so fresh
 * Docker volumes inherit writable ownership. The single /app/storage mount
 * of the Railway and Render templates would be root-owned on plain Docker.
 */
export const DEPLOYMENT_PROFILES: Readonly<Record<DeploymentProfileId, DeploymentProfile>> = {
  "docker-vps-v1": {
    id: "docker-vps-v1",
    version: 1,
    providerId: "docker",
    port: 3001,
    mounts: [
      { role: "data", path: "/app/data" },
      { role: "uploads", path: "/app/uploads" },
    ],
    sqliteDatabaseUrl: "sqlite:/app/data/cms.db",
    uploadsDir: "/app/uploads",
    origin: "explicit",
    platformEnv: {},
    allowsTrustedProxyCidrs: true,
    requiresWritableTmp: true,
    maxInstances: 1,
  },
  "railway-v1": {
    id: "railway-v1",
    version: 1,
    providerId: "railway",
    port: 8080,
    mounts: [{ role: "storage", path: "/app/storage" }],
    sqliteDatabaseUrl: "sqlite:/app/storage/data/cms.db",
    uploadsDir: "/app/storage/uploads",
    origin: "railway-reference",
    // Railway mounts volumes as root; the image otherwise runs as uid 1000.
    platformEnv: { RAILWAY_RUN_UID: "0" },
    allowsTrustedProxyCidrs: false,
    requiresWritableTmp: true,
    maxInstances: 1,
  },
  "render-v1": {
    id: "render-v1",
    version: 1,
    providerId: "render",
    port: 10000,
    mounts: [{ role: "storage", path: "/app/storage" }],
    sqliteDatabaseUrl: "sqlite:/app/storage/data/cms.db",
    uploadsDir: "/app/storage/uploads",
    origin: "render-auto",
    platformEnv: {},
    allowsTrustedProxyCidrs: false,
    requiresWritableTmp: true,
    maxInstances: 1,
  },
};

const RAILWAY_PUBLIC_ORIGIN_REFERENCE = "https://${{RAILWAY_PUBLIC_DOMAIN}}";
/** `${{<service>.DATABASE_URL}}`: Railway's reference to another service's database URL. */
const RAILWAY_DATABASE_REFERENCE = /^\$\{\{[A-Za-z0-9 _-]{1,64}\.DATABASE_URL\}\}$/;

/** The reference Instatic's Railway Postgres template uses, for a database service of this name. */
export const railwayDatabaseReference = (serviceName: string) => `\${{${serviceName}.DATABASE_URL}}`;

export type InstaticRuntimeInput = {
  version: string;
  secretKey: SecretValue;
  /**
   * `reference`: on Railway, a variable reference to a Postgres service in the same project,
   * such as `${{Postgres.DATABASE_URL}}`. Railway fills in the URL, so the password never
   * passes through InstaticKit.
   */
  database: { type: "sqlite" } | { type: "postgres"; url: SecretValue } | { type: "postgres"; reference: string };
  /**
   * Docker: required, the instance's public origin(s).
   * Railway: extra custom-domain origins, appended to the platform domain.
   * Render: leave empty until a custom domain exists; then list the Render
   * URL and the custom origin together.
   */
  publicOrigins?: readonly string[];
  /** Client-IP attribution only. Never used for, or derived from, the public origin. */
  trustedProxyCidrs?: readonly string[];
};

/** Everything except secret values; safe to store in instances.runtime_config_json. */
export type InstaticRuntimeConfig = {
  profile: DeploymentProfileId;
  profileVersion: number;
  imageRef: string;
  port: number;
  mounts: StorageMount[];
  databaseType: DatabaseType;
  publicOrigins: string[];
  trustedProxyCidrs: string[];
  healthPath: typeof INSTATIC_HEALTH_PATH;
};

export type InstaticEnvironment = Readonly<Record<string, string | SecretValue>>;

export type InstaticDeployment = {
  config: InstaticRuntimeConfig;
  /** Secret values stay wrapped until an adapter calls revealEnvironment(). */
  env: InstaticEnvironment;
};

function normalizeOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new InstaticProfileError(`"${raw}" is not a valid public origin`);
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || !url.hostname) {
    throw new InstaticProfileError(`"${raw}" is not a valid public origin`);
  }
  return `${url.protocol}//${url.host}`.toLowerCase();
}

function validateTrustedProxyCidr(cidr: string): string {
  const value = cidr.trim();
  const match = /^([0-9a-fA-F:.]+)\/(\d{1,3})$/.exec(value);
  if (!match) throw new InstaticProfileError(`"${cidr}" is not a CIDR range`);
  if (Number(match[2]) === 0) {
    throw new InstaticProfileError(`Refusing to trust every address with "${cidr}"`);
  }
  return value;
}

/**
 * The site container's volumes. On Docker, a Postgres site has no SQLite data directory
 * (Instatic's compose.prod.yml without compose.sqlite.yml): only its uploads.
 */
export function deploymentMounts(profileId: DeploymentProfileId, databaseType: DatabaseType): StorageMount[] {
  const profile = DEPLOYMENT_PROFILES[profileId];
  return profile.mounts.filter((mount) => !(databaseType === "postgres" && mount.role === "data")).map((mount) => ({ ...mount }));
}

export function getDeploymentProfile(id: DeploymentProfileId): DeploymentProfile {
  return DEPLOYMENT_PROFILES[id];
}

export function buildInstaticDeployment(
  profileId: DeploymentProfileId,
  input: InstaticRuntimeInput,
): InstaticDeployment {
  const profile = DEPLOYMENT_PROFILES[profileId];
  const version = normalizeInstaticVersion(input.version);
  assertValidInstaticSecretKey(input.secretKey);

  const origins = [...new Set((input.publicOrigins ?? []).map(normalizeOrigin))];
  let publicOrigin: string | undefined;
  switch (profile.origin) {
    case "explicit":
      if (origins.length === 0) {
        throw new InstaticProfileError(`The ${profile.id} profile needs at least one public origin`);
      }
      publicOrigin = origins.join(",");
      break;
    case "railway-reference":
      publicOrigin = [RAILWAY_PUBLIC_ORIGIN_REFERENCE, ...origins].join(",");
      break;
    case "render-auto":
      publicOrigin = origins.length > 0 ? origins.join(",") : undefined;
      break;
  }

  const trustedProxyCidrs = (input.trustedProxyCidrs ?? []).map(validateTrustedProxyCidr);
  if (trustedProxyCidrs.length > 0 && !profile.allowsTrustedProxyCidrs) {
    throw new InstaticProfileError(
      `The ${profile.id} profile does not set TRUSTED_PROXY_CIDRS: the platform's proxy range is not known`,
    );
  }

  let databaseUrl: string | SecretValue = profile.sqliteDatabaseUrl;
  if (input.database.type === "postgres" && "reference" in input.database) {
    if (profile.origin !== "railway-reference") throw new InstaticProfileError(`The ${profile.id} profile can't use a Railway variable reference`);
    if (!RAILWAY_DATABASE_REFERENCE.test(input.database.reference)) {
      throw new InstaticProfileError("The database reference must look like ${{Postgres.DATABASE_URL}}");
    }
    databaseUrl = input.database.reference;
  } else if (input.database.type === "postgres") {
    if (!/^postgres(ql)?:\/\//.test(input.database.url.reveal())) {
      throw new InstaticProfileError("The Postgres database URL must start with postgres:// or postgresql://");
    }
    databaseUrl = input.database.url;
  }

  const env: Record<string, string | SecretValue> = {
    PORT: String(profile.port),
    DATABASE_URL: databaseUrl,
    UPLOADS_DIR: profile.uploadsDir,
    STATIC_DIR,
    INSTATIC_SECRET_KEY: input.secretKey,
    ...(publicOrigin ? { PUBLIC_ORIGIN: publicOrigin } : {}),
    ...(trustedProxyCidrs.length ? { TRUSTED_PROXY_CIDRS: trustedProxyCidrs.join(",") } : {}),
    ...profile.platformEnv,
  };

  return {
    env,
    config: {
      profile: profile.id,
      profileVersion: profile.version,
      imageRef: instaticImageRef(version),
      port: profile.port,
      mounts: deploymentMounts(profile.id, input.database.type),
      databaseType: input.database.type,
      publicOrigins: origins,
      trustedProxyCidrs,
      healthPath: INSTATIC_HEALTH_PATH,
    },
  };
}

/** The only way to plaintext variables; call at the provider boundary, nowhere else. */
export function revealEnvironment(env: InstaticEnvironment): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).map(([key, value]) => [key, value instanceof SecretValue ? value.reveal() : value]),
  );
}

export function instaticAdminUrl(publicOrigin: string): string {
  return `${normalizeOrigin(publicOrigin)}/admin`;
}
