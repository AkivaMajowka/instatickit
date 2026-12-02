import {
  AGENT_COMMAND_STATUSES,
  BACKUP_STATUSES,
  BACKUP_STORAGE,
  BACKUP_TRIGGERS,
  CERTIFICATE_STATES,
  CONNECTION_STATUSES,
  DATABASE_TYPES,
  DEPLOYMENT_PROFILE_IDS,
  DESIRED_STATES,
  DOMAIN_STATUSES,
  DRIFT_STATES,
  HOST_STATUSES,
  INSTANCE_HEALTH,
  INSTANCE_STATUSES,
  LOG_STREAMS,
  OPERATION_STATUSES,
  PROVIDER_IDS,
  INVITABLE_ROLES,
  ROLES,
  SETUP_STATES,
  STORAGE_ROLES,
  STORAGE_STATES,
  type AgentCommandStatus,
  type BackupStatus,
  type BackupStorage,
  type BackupTrigger,
  type CertificateState,
  type ConnectionStatus,
  type DatabaseType,
  type DeploymentProfileId,
  type DesiredState,
  type DomainStatus,
  type DriftProblem,
  type DriftState,
  type HostInventoryItem,
  type HostStatus,
  type InstanceHealth,
  type InstanceStatus,
  type LogStream,
  type OperationStatus,
  type ProviderId,
  type Role,
  type SetupState,
  type StorageRole,
  type StorageState,
} from "@instatickit/shared";
import { sql, type SQL } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

const id = () => uuid("id").primaryKey().defaultRandom();
const ts = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = () => ts("created_at").notNull().defaultNow();
const updatedAt = () =>
  ts("updated_at")
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());
const workspaceId = () =>
  uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id);

/** CHECK constraint from one of the shared constant lists, so the two cannot drift. */
function oneOf(column: AnyPgColumn, values: readonly string[]): SQL {
  const literals = values.map((value) => {
    if (!/^[a-z0-9_-]+$/.test(value)) throw new Error(`Unsafe enum literal: ${value}`);
    return `'${value}'`;
  });
  return sql`${column} in (${sql.raw(literals.join(", "))})`;
}

export const workspaces = pgTable("workspaces", {
  id: id(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  baseDomain: text("base_domain"),
  settingsJson: jsonb("settings_json").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const users = pgTable("users", {
  id: id(),
  email: text("email").notNull().unique(),
  name: text("name").notNull(),
  passwordHash: text("password_hash").notNull(),
  isActive: boolean("is_active").notNull().default(true),
  lastLoginAt: ts("last_login_at"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** Not in the spec's table list; needed for the HTTP-only cookie sessions it requires. */
export const sessions = pgTable(
  "sessions",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** SHA-256 of the cookie value, so a database read does not yield live sessions. */
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
  },
  (table) => [index("sessions_user_id_idx").on(table.userId)],
);

/**
 * One-time links to set a new password (feasibility doc §27). There is no
 * email: a link is made on the server (`reset-password` command) or by an
 * owner or admin for a member, shown once, and stored only as a hash.
 */
export const passwordResets = pgTable(
  "password_resets",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at"),
    /** Who made the link; null when made on the server. */
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (table) => [index("password_resets_user_id_idx").on(table.userId)],
);

/**
 * One-time links that let someone join the workspace with a set email and role
 * (feasibility doc §29). Like password resets: only the hash is stored, the link
 * is shown once to whoever made it, and no email is sent.
 */
export const invitations = pgTable(
  "invitations",
  {
    id: id(),
    workspaceId: workspaceId(),
    email: text("email").notNull(),
    role: text("role").$type<(typeof INVITABLE_ROLES)[number]>().notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: ts("expires_at").notNull(),
    acceptedAt: ts("accepted_at"),
    revokedAt: ts("revoked_at"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (table) => [index("invitations_workspace_idx").on(table.workspaceId), check("invitations_role_check", oneOf(table.role, INVITABLE_ROLES))],
);

export const workspaceMembers = pgTable(
  "workspace_members",
  {
    id: id(),
    workspaceId: workspaceId(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    role: text("role").$type<Role>().notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("workspace_members_workspace_user_key").on(table.workspaceId, table.userId),
    check("workspace_members_role_check", oneOf(table.role, ROLES)),
  ],
);

export const clients = pgTable("clients", {
  id: id(),
  workspaceId: workspaceId(),
  name: text("name").notNull(),
  notes: text("notes"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** Agency-level record. Runtime status lives on instances, the single source of truth. */
export const projects = pgTable(
  "projects",
  {
    id: id(),
    workspaceId: workspaceId(),
    clientId: uuid("client_id").references(() => clients.id),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    description: text("description"),
    tagsJson: jsonb("tags_json").$type<string[]>().notNull().default([]),
    createdBy: uuid("created_by").references(() => users.id),
    archivedAt: ts("archived_at"),
    deletedAt: ts("deleted_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  // A deleted project frees its slug for a new one.
  (table) => [uniqueIndex("projects_workspace_slug_key").on(table.workspaceId, table.slug).where(sql`${table.deletedAt} is null`)],
);

export const environments = pgTable(
  "environments",
  {
    id: id(),
    workspaceId: workspaceId(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    name: text("name").notNull(),
    environmentType: text("environment_type").notNull(),
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("environments_project_name_key").on(table.projectId, table.name),
    uniqueIndex("environments_one_default_key").on(table.projectId).where(sql`${table.isDefault}`),
  ],
);

export const providerConnections = pgTable(
  "provider_connections",
  {
    id: id(),
    workspaceId: workspaceId(),
    providerId: text("provider_id").$type<ProviderId>().notNull(),
    displayName: text("display_name").notNull(),
    authType: text("auth_type").notNull(),
    encryptedCredentials: text("encrypted_credentials").notNull(),
    credentialKeyVersion: integer("credential_key_version").notNull(),
    providerAccountRef: text("provider_account_ref"),
    status: text("status").$type<ConnectionStatus>().notNull(),
    /** What the provider reported at the last check: plan, limits, account name. Never credentials. */
    detailsJson: jsonb("details_json").$type<Record<string, unknown>>().notNull().default({}),
    /** Why the last check failed. */
    lastError: text("last_error"),
    lastVerifiedAt: ts("last_verified_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check("provider_connections_provider_check", oneOf(table.providerId, PROVIDER_IDS)),
    check("provider_connections_status_check", oneOf(table.status, CONNECTION_STATUSES)),
    // One connection per provider account in a workspace.
    uniqueIndex("provider_connections_account_key").on(table.workspaceId, table.providerId, table.providerAccountRef),
  ],
);

/**
 * A Docker host is reached only through the agent running on it. InstaticKit
 * stores the agent's public key and holds no credentials for the Docker engine.
 */
export const hosts = pgTable(
  "hosts",
  {
    id: id(),
    workspaceId: workspaceId(),
    name: text("name").notNull(),
    status: text("status").$type<HostStatus>().notNull().default("pending_enrollment"),
    agentPublicKey: text("agent_public_key"),
    agentKeyFingerprint: text("agent_key_fingerprint").unique(),
    agentVersion: text("agent_version"),
    dockerVersion: text("docker_version"),
    os: text("os"),
    architecture: text("architecture"),
    availableDiskBytes: bigint("available_disk_bytes", { mode: "number" }),
    /** The agent's ALLOW_DATA_DELETION setting, as last reported. Null: not reported (older agent). */
    allowDataDeletion: boolean("allow_data_deletion"),
    edgeProxyState: text("edge_proxy_state"),
    /** Set when this host runs InstaticKit itself: the agent's INSTATICKIT_HOSTNAME, as last reported. */
    instaticKitHostname: text("instatickit_hostname"),
    /** Latest preflight report from the agent: checks, image platforms, facts. */
    lastPreflightJson: jsonb("last_preflight_json").$type<Record<string, unknown>>(),
    lastPreflightAt: ts("last_preflight_at"),
    /** The InstaticKit resources the agent last reported (containers, volumes, networks). */
    inventoryJson: jsonb("inventory_json").$type<HostInventoryItem[]>(),
    inventoryAt: ts("inventory_at"),
    lastSeenAt: ts("last_seen_at"),
    enrolledAt: ts("enrolled_at"),
    revokedAt: ts("revoked_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [check("hosts_status_check", oneOf(table.status, HOST_STATUSES))],
);

/** One-time tokens an operator pastes into `instatickit-agent enroll`. Only hashes are kept. */
export const hostEnrollmentTokens = pgTable(
  "host_enrollment_tokens",
  {
    id: id(),
    workspaceId: workspaceId(),
    hostId: uuid("host_id")
      .notNull()
      .references(() => hosts.id),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at"),
    createdBy: uuid("created_by").references(() => users.id),
    createdAt: createdAt(),
  },
  (table) => [index("host_enrollment_tokens_host_idx").on(table.hostId)],
);

export const instances = pgTable(
  "instances",
  {
    id: id(),
    workspaceId: workspaceId(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    environmentId: uuid("environment_id")
      .notNull()
      .references(() => environments.id),
    providerId: text("provider_id").$type<ProviderId>().notNull(),
    providerConnectionId: uuid("provider_connection_id").references(() => providerConnections.id),
    hostId: uuid("host_id").references(() => hosts.id),
    deploymentProfile: text("deployment_profile").$type<DeploymentProfileId>().notNull(),
    profileVersion: integer("profile_version").notNull(),
    /** Non-secret runtime settings (port, mounts, origins, proxy CIDRs) for reproducible redeploys. */
    runtimeConfigJson: jsonb("runtime_config_json").$type<Record<string, unknown>>().notNull().default({}),
    /** Resource IDs only; never credentials. */
    providerResourceRef: jsonb("provider_resource_ref").$type<Record<string, string>>().notNull().default({}),
    instaticVersion: text("instatic_version").notNull(),
    imageRef: text("image_ref").notNull(),
    imageDigest: text("image_digest"),
    previousImageDigest: text("previous_image_digest"),
    hostname: text("hostname"),
    publicUrl: text("public_url"),
    adminUrl: text("admin_url"),
    customDomain: text("custom_domain"),
    databaseType: text("database_type").$type<DatabaseType>().notNull(),
    status: text("status").$type<InstanceStatus>().notNull().default("draft"),
    health: text("health").$type<InstanceHealth>().notNull().default("unknown"),
    setupState: text("setup_state").$type<SetupState>().notNull(),
    desiredState: text("desired_state").$type<DesiredState>().notNull().default("running"),
    lastHealthCheckAt: ts("last_health_check_at"),
    lastHealthyAt: ts("last_healthy_at"),
    /** What the last check of the site's real resources found (resources changed outside InstaticKit). */
    driftState: text("drift_state").$type<DriftState>().notNull().default("unchecked"),
    driftDetail: text("drift_detail"),
    driftProblems: jsonb("drift_problems").$type<DriftProblem[]>().notNull().default([]),
    observedAt: ts("observed_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("instances_project_id_idx").on(table.projectId),
    check("instances_drift_state_check", oneOf(table.driftState, DRIFT_STATES)),
    // A deleted site frees its hostname (its resources are named by instance ID, not hostname).
    uniqueIndex("instances_workspace_hostname_key").on(table.workspaceId, table.hostname).where(sql`${table.desiredState} <> 'deleted'`),
    check("instances_provider_check", oneOf(table.providerId, PROVIDER_IDS)),
    check("instances_profile_check", oneOf(table.deploymentProfile, DEPLOYMENT_PROFILE_IDS)),
    check("instances_database_check", oneOf(table.databaseType, DATABASE_TYPES)),
    check("instances_status_check", oneOf(table.status, INSTANCE_STATUSES)),
    check("instances_health_check", oneOf(table.health, INSTANCE_HEALTH)),
    check("instances_setup_state_check", oneOf(table.setupState, SETUP_STATES)),
    check("instances_desired_state_check", oneOf(table.desiredState, DESIRED_STATES)),
    check("instances_hostname_lowercase_check", sql`${table.hostname} = lower(${table.hostname})`),
    check(
      "instances_docker_placement_check",
      sql`(${table.providerId} = 'docker') = (${table.hostId} is not null)`,
    ),
    // Every other provider runs sites in an account InstaticKit reaches through a connection.
    check(
      "instances_connection_placement_check",
      sql`(${table.providerId} <> 'docker') = (${table.providerConnectionId} is not null)`,
    ),
  ],
);

/**
 * Persistent storage behind an instance. Rows outlive the deployment so that
 * "remove the site, keep its data" is explicit and retained data is listable.
 */
export const instanceStorage = pgTable(
  "instance_storage",
  {
    id: id(),
    workspaceId: workspaceId(),
    instanceId: uuid("instance_id")
      .notNull()
      .references(() => instances.id),
    role: text("role").$type<StorageRole>().notNull(),
    providerRef: text("provider_ref").notNull(),
    mountPath: text("mount_path").notNull(),
    state: text("state").$type<StorageState>().notNull().default("attached"),
    retainedAt: ts("retained_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("instance_storage_instance_role_key").on(table.instanceId, table.role),
    check("instance_storage_role_check", oneOf(table.role, STORAGE_ROLES)),
    check("instance_storage_state_check", oneOf(table.state, STORAGE_STATES)),
  ],
);

/**
 * INSTATIC_SECRET_KEY rows are write-once: a migration trigger rejects UPDATE
 * and DELETE unless the transaction opts in through the audited restore path.
 */
export const instanceSecrets = pgTable(
  "instance_secrets",
  {
    id: id(),
    workspaceId: workspaceId(),
    instanceId: uuid("instance_id")
      .notNull()
      .references(() => instances.id),
    secretName: text("secret_name").notNull(),
    encryptedValue: text("encrypted_value").notNull(),
    keyVersion: integer("key_version").notNull(),
    /** Same derivation Instatic stores on its encrypted rows, so restores can be verified. */
    fingerprint: text("fingerprint").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [uniqueIndex("instance_secrets_instance_name_key").on(table.instanceId, table.secretName)],
);

/**
 * One archive of a site's database and uploads. The site key is never in the
 * archive; each backup records the key's fingerprint so a restore can check it.
 */
export const backups = pgTable(
  "backups",
  {
    id: id(),
    workspaceId: workspaceId(),
    instanceId: uuid("instance_id")
      .notNull()
      .references(() => instances.id),
    hostId: uuid("host_id").references(() => hosts.id),
    trigger: text("trigger").$type<BackupTrigger>().notNull().default("manual"),
    status: text("status").$type<BackupStatus>().notNull().default("creating"),
    storage: text("storage").$type<BackupStorage>().notNull().default("host_volume"),
    /** Where the archive is, for example `instatickit-<id>-backups/<backup id>.tar.gz`. Set when it exists. */
    location: text("location"),
    sizeBytes: bigint("size_bytes", { mode: "number" }),
    sha256: text("sha256"),
    instaticVersion: text("instatic_version").notNull(),
    imageDigest: text("image_digest"),
    keyFingerprint: text("key_fingerprint").notNull(),
    operationId: uuid("operation_id").references(() => operations.id),
    requestedBy: uuid("requested_by").references(() => users.id),
    errorMessage: text("error_message"),
    completedAt: ts("completed_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("backups_instance_created_idx").on(table.instanceId, table.createdAt),
    check("backups_status_check", oneOf(table.status, BACKUP_STATUSES)),
    check("backups_trigger_check", oneOf(table.trigger, BACKUP_TRIGGERS)),
    check("backups_storage_check", oneOf(table.storage, BACKUP_STORAGE)),
    check("backups_sha256_check", sql`${table.sha256} is null or ${table.sha256} ~ '^[0-9a-f]{64}$'`),
  ],
);

/**
 * A custom domain attached to a site, in addition to its default hostname.
 * Hostnames are unique across the installation while in use, because the edge
 * proxy routes by hostname.
 */
export const domains = pgTable(
  "domains",
  {
    id: id(),
    workspaceId: workspaceId(),
    instanceId: uuid("instance_id")
      .notNull()
      .references(() => instances.id),
    hostname: text("hostname").notNull(),
    status: text("status").$type<DomainStatus>().notNull().default("pending_dns"),
    /** The site's primary address: first in PUBLIC_ORIGIN, and what Open site uses. */
    isPrimary: boolean("is_primary").notNull().default(false),
    certificateState: text("certificate_state").$type<CertificateState>().notNull().default("unknown"),
    certificateIssuer: text("certificate_issuer"),
    certificateNotAfter: ts("certificate_not_after"),
    /** Why the last DNS check, activation or certificate check failed. */
    errorMessage: text("error_message"),
    lastCheckedAt: ts("last_checked_at"),
    activatedAt: ts("activated_at"),
    /** Records the provider asked for at the last check (Railway gives each domain its own CNAME and TXT values). */
    dnsRecordsJson: jsonb("dns_records_json").$type<{ type: string; host: string; value: string; ok: boolean }[]>().notNull().default([]),
    createdBy: uuid("created_by").references(() => users.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("domains_hostname_in_use_key").on(table.hostname).where(sql`${table.status} <> 'removed'`),
    uniqueIndex("domains_one_primary_key").on(table.instanceId).where(sql`${table.isPrimary} and ${table.status} <> 'removed'`),
    index("domains_instance_idx").on(table.instanceId),
    check("domains_status_check", oneOf(table.status, DOMAIN_STATUSES)),
    check("domains_certificate_state_check", oneOf(table.certificateState, CERTIFICATE_STATES)),
    check("domains_hostname_lowercase_check", sql`${table.hostname} = lower(${table.hostname})`),
  ],
);

/**
 * Domains for InstaticKit itself, in addition to its install address (INSTATICKIT_HOSTNAME).
 * They belong to the install, not to the workspace's data: no foreign keys, not part of
 * an export, and kept when an import replaces everything else.
 */
export const instaticKitDomains = pgTable(
  "instatickit_domains",
  {
    id: id(),
    hostname: text("hostname").notNull(),
    status: text("status").$type<DomainStatus>().notNull().default("activating"),
    /** The main address: reset links and server enrollment commands use it. */
    isPrimary: boolean("is_primary").notNull().default(false),
    certificateState: text("certificate_state").$type<CertificateState>().notNull().default("unknown"),
    certificateIssuer: text("certificate_issuer"),
    certificateNotAfter: ts("certificate_not_after"),
    errorMessage: text("error_message"),
    lastCheckedAt: ts("last_checked_at"),
    activatedAt: ts("activated_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("instatickit_domains_hostname_in_use_key").on(table.hostname).where(sql`${table.status} <> 'removed'`),
    uniqueIndex("instatickit_domains_one_primary_key").on(table.isPrimary).where(sql`${table.isPrimary} and ${table.status} <> 'removed'`),
    check("instatickit_domains_status_check", oneOf(table.status, DOMAIN_STATUSES)),
    check("instatickit_domains_certificate_state_check", oneOf(table.certificateState, CERTIFICATE_STATES)),
    check("instatickit_domains_hostname_lowercase_check", sql`${table.hostname} = lower(${table.hostname})`),
  ],
);

export const operations = pgTable(
  "operations",
  {
    id: id(),
    workspaceId: workspaceId(),
    projectId: uuid("project_id").references(() => projects.id),
    instanceId: uuid("instance_id").references(() => instances.id),
    hostId: uuid("host_id").references(() => hosts.id),
    providerId: text("provider_id").$type<ProviderId>().notNull(),
    operationType: text("operation_type").notNull(),
    status: text("status").$type<OperationStatus>().notNull().default("queued"),
    idempotencyKey: text("idempotency_key").notNull(),
    requestedBy: uuid("requested_by").references(() => users.id),
    inputJson: jsonb("input_json").$type<Record<string, unknown>>().notNull().default({}),
    resultJson: jsonb("result_json").$type<Record<string, unknown>>(),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    /** Increments on every claim and never resets, so it doubles as the lease fencing token. */
    attempt: integer("attempt").notNull().default(0),
    /** Claims beyond this attempt end the operation as needs_attention. Retrying raises it. */
    attemptLimit: integer("attempt_limit").notNull().default(5),
    /** Earliest time a queued operation may be claimed; implements retry backoff. */
    runAfter: ts("run_after").notNull().defaultNow(),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: ts("lease_expires_at"),
    cancelRequestedAt: ts("cancel_requested_at"),
    startedAt: ts("started_at"),
    finishedAt: ts("finished_at"),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("operations_workspace_idempotency_key").on(table.workspaceId, table.idempotencyKey),
    index("operations_claim_idx").on(table.status, table.runAfter),
    index("operations_lease_idx").on(table.status, table.leaseExpiresAt),
    index("operations_workspace_created_idx").on(table.workspaceId, table.createdAt),
    check("operations_status_check", oneOf(table.status, OPERATION_STATUSES)),
  ],
);

export const operationSteps = pgTable(
  "operation_steps",
  {
    id: id(),
    operationId: uuid("operation_id")
      .notNull()
      .references(() => operations.id),
    stepKey: text("step_key").notNull(),
    label: text("label").notNull(),
    /** Order within the operation's definition, for displaying the timeline. */
    position: integer("position").notNull().default(0),
    status: text("status").$type<OperationStatus>().notNull(),
    progressPercent: integer("progress_percent"),
    attempt: integer("attempt").notNull().default(0),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    startedAt: ts("started_at"),
    finishedAt: ts("finished_at"),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("operation_steps_operation_key_key").on(table.operationId, table.stepKey),
    check("operation_steps_status_check", oneOf(table.status, OPERATION_STATUSES)),
  ],
);

/** Append-only, sanitized output. `seq` is the pagination cursor. */
export const operationLogs = pgTable(
  "operation_logs",
  {
    id: id(),
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity().notNull().unique(),
    operationId: uuid("operation_id")
      .notNull()
      .references(() => operations.id),
    stepId: uuid("step_id").references(() => operationSteps.id),
    stream: text("stream").$type<LogStream>().notNull(),
    line: text("line").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    index("operation_logs_operation_seq_idx").on(table.operationId, table.seq),
    check("operation_logs_stream_check", oneOf(table.stream, LOG_STREAMS)),
  ],
);

/**
 * Work for a host agent. Payloads never contain secret values; `secretRefs`
 * names secrets that are decrypted and attached only in the claim response.
 */
export const agentCommands = pgTable(
  "agent_commands",
  {
    id: id(),
    workspaceId: workspaceId(),
    hostId: uuid("host_id")
      .notNull()
      .references(() => hosts.id),
    operationId: uuid("operation_id")
      .notNull()
      .references(() => operations.id),
    stepKey: text("step_key").notNull(),
    commandType: text("command_type").notNull(),
    payloadJson: jsonb("payload_json").$type<Record<string, unknown>>().notNull().default({}),
    secretRefs: jsonb("secret_refs").$type<string[]>().notNull().default([]),
    status: text("status").$type<AgentCommandStatus>().notNull().default("queued"),
    /** Increments on every claim; results must echo it, so late answers are discarded. */
    attempt: integer("attempt").notNull().default(0),
    /** Execution budget handed to the agent; also the claim lease length. */
    timeoutMs: integer("timeout_ms").notNull(),
    /** Never delivered after this, so a host that comes back online cannot act on stale work. */
    notAfter: ts("not_after").notNull(),
    leaseExpiresAt: ts("lease_expires_at"),
    claimedAt: ts("claimed_at"),
    finishedAt: ts("finished_at"),
    resultJson: jsonb("result_json").$type<Record<string, unknown>>(),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    errorRetryable: boolean("error_retryable"),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("agent_commands_operation_step_key").on(table.operationId, table.stepKey),
    index("agent_commands_host_claim_idx").on(table.hostId, table.status, table.createdAt),
    check("agent_commands_status_check", oneOf(table.status, AGENT_COMMAND_STATUSES)),
  ],
);

/**
 * Nonces of recently accepted agent requests. A signed request is only valid
 * within the clock-skew window, and only once within it.
 */
export const agentRequestNonces = pgTable(
  "agent_request_nonces",
  {
    hostId: uuid("host_id")
      .notNull()
      .references(() => hosts.id, { onDelete: "cascade" }),
    nonce: text("nonce").notNull(),
    expiresAt: ts("expires_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.hostId, table.nonce] }),
    index("agent_request_nonces_expires_idx").on(table.expiresAt),
  ],
);

/** Append-only: a trigger in migrations rejects UPDATE and DELETE. */
export const activityEvents = pgTable(
  "activity_events",
  {
    id: id(),
    workspaceId: workspaceId(),
    projectId: uuid("project_id").references(() => projects.id),
    actorUserId: uuid("actor_user_id").references(() => users.id),
    eventType: text("event_type").notNull(),
    summary: text("summary").notNull(),
    metadataJson: jsonb("metadata_json").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
  },
  (table) => [index("activity_events_workspace_created_idx").on(table.workspaceId, table.createdAt)],
);
