export const ROLES = ["owner", "admin", "developer", "viewer"] as const;
export type Role = (typeof ROLES)[number];

/** Roles a person can be invited with or moved to. There is one owner: the person who set up the install. */
export const INVITABLE_ROLES = ["admin", "developer", "viewer"] as const;
export type InvitableRole = (typeof INVITABLE_ROLES)[number];

/** Roles `actor` may hand out: owners any but owner, admins only roles below their own. */
export function assignableRoles(actor: Role): readonly InvitableRole[] {
  if (actor === "owner") return INVITABLE_ROLES;
  if (actor === "admin") return ["developer", "viewer"];
  return [];
}

/** Whether `actor` may change the role of, or remove, a member who has `target`. Never the owner. */
export function canManageMember(actor: Role, target: Role): boolean {
  return target !== "owner" && (assignableRoles(actor) as readonly Role[]).includes(target);
}

/** Lifecycle of an instance, driven by operations. Health is tracked separately. */
export const INSTANCE_STATUSES = [
  "draft",
  "provisioning",
  "awaiting_setup",
  "running",
  "degraded",
  "stopped",
  "updating",
  "restoring",
  "deleting",
  "failed",
  "unknown",
] as const;
export type InstanceStatus = (typeof INSTANCE_STATUSES)[number];

/** Result of the latest probes. `unknown` means we could not verify, not that it failed. */
export const INSTANCE_HEALTH = ["healthy", "unhealthy", "unknown"] as const;
export type InstanceHealth = (typeof INSTANCE_HEALTH)[number];

/**
 * `gated`: the edge proxy only admits browsers holding the claim cookie, because
 * anyone reaching a fresh Instatic install first can claim its owner account.
 * `acknowledged`: the user confirmed they finished Instatic's own setup.
 * `not_gatable`: the platform gives us no proxy to gate with (Railway, Render).
 */
export const SETUP_STATES = ["gated", "acknowledged", "not_gatable"] as const;
export type SetupState = (typeof SETUP_STATES)[number];

export const DESIRED_STATES = ["running", "stopped", "deleted"] as const;
export type DesiredState = (typeof DESIRED_STATES)[number];

export const OPERATION_STATUSES = [
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "needs_attention",
] as const;
export type OperationStatus = (typeof OPERATION_STATUSES)[number];

export const PROVIDER_IDS = ["docker", "railway", "render"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

/** Each provider has its own filesystem layout; see packages/instatic. */
export const DEPLOYMENT_PROFILE_IDS = ["docker-vps-v1", "railway-v1", "render-v1"] as const;
export type DeploymentProfileId = (typeof DEPLOYMENT_PROFILE_IDS)[number];

export const DATABASE_TYPES = ["sqlite", "postgres"] as const;
/** Volume backups of a Railway site's own service would miss its Postgres database, which is a separate service. */
export const RAILWAY_POSTGRES_BACKUPS_MESSAGE =
  "This site keeps its database in a separate Postgres service, so a backup of the site's volume alone would miss it. Back up both services in Railway for now.";
export type DatabaseType = (typeof DATABASE_TYPES)[number];

export const STORAGE_ROLES = ["data", "uploads", "storage", "postgres"] as const;
export type StorageRole = (typeof STORAGE_ROLES)[number];

/** `retained`: the deployment is gone but the data was deliberately kept. */
export const STORAGE_STATES = ["attached", "retained", "deleted"] as const;
export type StorageState = (typeof STORAGE_STATES)[number];

/** creating → available, or failed. available → deleted once its archive is removed. */
export const BACKUP_STATUSES = ["creating", "available", "failed", "deleted"] as const;
export type BackupStatus = (typeof BACKUP_STATUSES)[number];

/** Why a backup was taken: on request, or automatically before a restore so it can be undone. */
export const BACKUP_TRIGGERS = ["manual", "pre_restore"] as const;
export type BackupTrigger = (typeof BACKUP_TRIGGERS)[number];

/**
 * A custom domain: waiting for DNS, being added to the site, live, failed (with
 * the reason), being removed, or removed.
 */
export const DOMAIN_STATUSES = ["pending_dns", "activating", "active", "failed", "removing", "removed"] as const;
export type DomainStatus = (typeof DOMAIN_STATUSES)[number];

/** What a browser would make of the certificate served for a domain. */
export const CERTIFICATE_STATES = ["unknown", "pending", "trusted", "untrusted"] as const;
export type CertificateState = (typeof CERTIFICATE_STATES)[number];

/**
 * What the last check of a site's real resources found: not checked yet; matching
 * what InstaticKit expects; changed or deleted outside InstaticKit; or not checkable
 * right now (host offline, provider unreachable, token rejected).
 */
export const DRIFT_STATES = ["unchecked", "in_sync", "drifted", "unreachable"] as const;
export type DriftState = (typeof DRIFT_STATES)[number];

/** One InstaticKit resource on a Docker host, as its agent reports it. */
export type HostInventoryItem = {
  kind: "container" | "volume" | "network";
  id: string;
  name: string;
  instanceId: string | null;
  role: string | null;
  state: string | null;
};

/** One thing found different from what InstaticKit expects, in plain words. */
export type DriftProblem = {
  resource: string;
  problem: "missing" | "stopped" | "failed";
  message: string;
  /** The site's data went with it (a volume or the whole provider project). */
  dataLost?: boolean;
};

/** A provider connection works, its credential was rejected and must be replaced, or it was disconnected (credential wiped). */
export const CONNECTION_STATUSES = ["valid", "invalid", "disconnected"] as const;
export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number];

/** Where an archive lives. Only the site's own server for now; offsite storage comes later. */
export const BACKUP_STORAGE = ["host_volume"] as const;
export type BackupStorage = (typeof BACKUP_STORAGE)[number];

export const HOST_STATUSES = ["pending_enrollment", "online", "offline", "revoked"] as const;
export type HostStatus = (typeof HOST_STATUSES)[number];

export const AGENT_COMMAND_STATUSES = ["queued", "claimed", "succeeded", "failed", "cancelled"] as const;
export type AgentCommandStatus = (typeof AGENT_COMMAND_STATUSES)[number];

export const LOG_STREAMS = ["stdout", "stderr", "system"] as const;
export type LogStream = (typeof LOG_STREAMS)[number];

export type Permission =
  | "workspace:read"
  | "workspace:update"
  | "members:read"
  | "projects:read"
  | "hosts:read"
  /** Adding, enrolling, revoking and checking hosts: this is host administration. */
  | "hosts:manage"
  | "operations:read"
  /** Creating sites, deploying, restarting, stopping, finishing setup. */
  | "projects:deploy"
  /** Deleting sites, and destroying their data. */
  | "projects:delete";

const VIEWER: readonly Permission[] = ["workspace:read", "members:read", "projects:read", "hosts:read", "operations:read"];

const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  owner: [...VIEWER, "workspace:update", "hosts:manage", "projects:deploy", "projects:delete"],
  admin: [...VIEWER, "workspace:update", "hosts:manage", "projects:deploy", "projects:delete"],
  developer: [...VIEWER, "projects:deploy"],
  viewer: VIEWER,
};

export function can(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}
