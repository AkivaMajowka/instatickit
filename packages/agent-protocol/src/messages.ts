import { z } from "zod";

/** Labels the agent puts on everything it creates. It touches nothing without them. */
export const MANAGED_LABELS = {
  managed: "instatickit.managed",
  instance: "instatickit.instance",
  role: "instatickit.role",
  configHash: "instatickit.config-hash",
} as const;

export const AGENT_PATHS = {
  enroll: "/agent/v1/enroll",
  /** The agent on InstaticKit's own server, proving it shares that server instead of showing a token. */
  localEnroll: "/agent/v1/local-enroll",
  heartbeat: "/agent/v1/heartbeat",
  claim: "/agent/v1/commands/claim",
  result: "/agent/v1/commands/result",
} as const;

/** Architectures in Go/OCI naming, as image manifests use. */
export const architectureSchema = z.string().regex(/^[a-z0-9_]+$/).max(32);

export const hostFactsSchema = z
  .object({
    agentVersion: z.string().max(64),
    dockerVersion: z.string().max(64),
    dockerApiVersion: z.string().max(16),
    os: z.string().max(128),
    architecture: architectureSchema,
    availableDiskBytes: z.number().int().nonnegative().nullable(),
    /** The host operator's ALLOW_DATA_DELETION setting. Optional: older agents don't report it. */
    allowDataDeletion: z.boolean().optional(),
    /** On the server that runs InstaticKit: its install hostname (INSTATICKIT_HOSTNAME). Absent elsewhere and on older agents. */
    instaticKitHostname: z.string().max(253).optional(),
  })
  .strict();
export type HostFacts = z.infer<typeof hostFactsSchema>;

export const enrollRequestSchema = z
  .object({
    token: z.string().min(1).max(200),
    facts: hostFactsSchema,
  })
  .strict();
export type EnrollRequest = z.infer<typeof enrollRequestSchema>;

/**
 * The agent on InstaticKit's own server connects without a token: it shows the secret it
 * wrote into a Docker volume that only it and the app mount, which proves it runs next to
 * the app. Signed like an enrollment, with the key it registers.
 */
export const localEnrollRequestSchema = z
  .object({
    localSecret: z.string().min(32).max(200),
    facts: hostFactsSchema,
  })
  .strict();
export type LocalEnrollRequest = z.infer<typeof localEnrollRequestSchema>;

export const enrollResponseSchema = z.object({ hostId: z.uuid(), hostName: z.string() }).strict();
export type EnrollResponse = z.infer<typeof enrollResponseSchema>;

export const managedResourceSchema = z
  .object({
    kind: z.enum(["container", "volume", "network"]),
    id: z.string().max(128),
    name: z.string().max(256),
    instanceId: z.string().max(64).nullable(),
    role: z.string().max(64).nullable(),
    state: z.string().max(64).nullable(),
  })
  .strict();
export type ManagedResource = z.infer<typeof managedResourceSchema>;

/**
 * Every heartbeat can carry the host's InstaticKit resources, so InstaticKit notices
 * containers, volumes or networks removed outside it without sending commands.
 * Optional: older agents don't send it.
 */
export const heartbeatRequestSchema = z.object({ facts: hostFactsSchema, inventory: z.array(managedResourceSchema).max(5000).optional() }).strict();

// ---- Shared value schemas -------------------------------------------------

const IMAGE_REPOSITORY = "ghcr\\.io\\/corebunch\\/instatic";
const DIGEST = "@sha256:[0-9a-f]{64}";

/** Pinned Instatic image reference: repository + semver tag or digest. Nothing else. */
export const instaticImageRefSchema = z
  .string()
  .regex(new RegExp(`^${IMAGE_REPOSITORY}(?::\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?|${DIGEST})$`), {
    message: "Only pinned ghcr.io/corebunch/instatic images are allowed",
  });

/** Containers are created from an exact digest, so a moved tag can never change what runs. */
export const instaticDigestRefSchema = z
  .string()
  .regex(new RegExp(`^${IMAGE_REPOSITORY}${DIGEST}$`), { message: "Containers must use a digest-pinned Instatic image" });

const instanceIdSchema = z.uuid().regex(/^[0-9a-f-]+$/, "Instance IDs must be lowercase");
/** Backup IDs name files on the host, so they are strictly lowercase UUIDs. */
export const backupIdSchema = z.uuid().regex(/^[0-9a-f-]+$/, "Backup IDs must be lowercase");
export const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, "Expected a SHA-256 hex digest");

export const hostnameSchema = z
  .string()
  .max(253)
  .regex(/^(?=.*[a-z])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/, "Invalid hostname");

export const STORAGE_MOUNT_PATHS = ["/app/data", "/app/uploads", "/app/storage"] as const;
/** `postgres`: a Postgres site's database volume, mounted only by its database container. */
export const storageRoleSchema = z.enum(["data", "uploads", "storage", "postgres"]);

/**
 * The only variables an InstaticKit-managed Instatic container may receive. An
 * allowlist rather than a denylist: nothing like LD_PRELOAD or NODE_OPTIONS
 * can be smuggled in through a compromised control plane.
 */
export const INSTANCE_ENV_KEYS = [
  "PORT",
  "DATABASE_URL",
  "UPLOADS_DIR",
  "STATIC_DIR",
  "INSTATIC_SECRET_KEY",
  "PUBLIC_ORIGIN",
  "TRUSTED_PROXY_CIDRS",
] as const;

/** Names of instance secrets an agent may receive at claim time. */
export const AGENT_SECRET_NAMES = ["INSTATIC_SECRET_KEY", "CLAIM_TOKEN", "POSTGRES_PASSWORD", "DATABASE_URL"] as const;
export const agentSecretNameSchema = z.enum(AGENT_SECRET_NAMES);
export type AgentSecretName = z.infer<typeof agentSecretNameSchema>;

/** A value delivered separately at claim time, never stored in the command. */
export const secretRefSchema = z.object({ secret: agentSecretNameSchema }).strict();
export type SecretRef = z.infer<typeof secretRefSchema>;

const envValueSchema = z.union([z.string().max(4096), secretRefSchema]);

// ---- Commands -------------------------------------------------------------

export const COMMAND_TYPES = [
  "preflight",
  "list_managed_resources",
  "ensure_edge_proxy",
  "pull_image",
  "ensure_instance_network",
  "ensure_instance_volumes",
  "ensure_instance_container",
  "set_instance_route",
  "probe_instance",
  "restart_instance",
  "stop_instance",
  "remove_instance",
  "backup_instance",
  "restore_instance",
  "remove_backup",
  "check_certificate",
  "resolve_hostnames",
  "set_instatickit_aliases",
  "ensure_instance_database",
] as const;
export type CommandType = (typeof COMMAND_TYPES)[number];

export const commandPayloadSchemas = {
  preflight: z.object({ imageRef: instaticImageRefSchema.optional() }).strict(),
  list_managed_resources: z.object({}).strict(),
  ensure_edge_proxy: z
    .object({
      tls: z.discriminatedUnion("mode", [
        z.object({ mode: z.literal("acme"), email: z.email().optional() }).strict(),
        /** Caddy's local CA. For tests and private networks only. */
        z.object({ mode: z.literal("internal") }).strict(),
      ]),
    })
    .strict(),
  pull_image: z.object({ imageRef: instaticImageRefSchema }).strict(),
  ensure_instance_network: z.object({ instanceId: instanceIdSchema }).strict(),
  ensure_instance_volumes: z
    .object({ instanceId: instanceIdSchema, roles: z.array(storageRoleSchema).min(1).max(3) })
    .strict(),
  ensure_instance_container: z
    .object({
      instanceId: instanceIdSchema,
      imageRef: instaticDigestRefSchema,
      port: z.number().int().min(1024).max(65535),
      mounts: z
        .array(z.object({ role: storageRoleSchema, path: z.enum(STORAGE_MOUNT_PATHS) }).strict())
        .min(1)
        .max(2),
      env: z.partialRecord(z.enum(INSTANCE_ENV_KEYS), envValueSchema),
      memoryLimitMb: z.number().int().min(256).max(16384).default(1024),
      /** CPU cores the site may use, so one client's site cannot starve the others. */
      cpuLimit: z.number().min(0.25).max(16).default(2),
    })
    .strict(),
  set_instance_route: z
    .object({
      instanceId: instanceIdSchema,
      hostname: hostnameSchema,
      /** The site's custom domains, routed like its hostname. Optional for older InstaticKits. */
      aliases: z.array(hostnameSchema).max(20).default([]),
      port: z.number().int().min(1024).max(65535),
      /** Present while the site is unclaimed: only browsers with the claim cookie get through. */
      gate: secretRefSchema.nullable(),
    })
    .strict(),
  probe_instance: z
    .object({
      instanceId: instanceIdSchema,
      hostname: hostnameSchema,
      /** Keep probing until healthy or this much time has passed. */
      waitUntilHealthyMs: z.number().int().min(0).max(600_000).default(0),
    })
    .strict(),
  restart_instance: z.object({ instanceId: instanceIdSchema }).strict(),
  stop_instance: z.object({ instanceId: instanceIdSchema }).strict(),
  remove_instance: z
    .object({
      instanceId: instanceIdSchema,
      /** Destroying volumes also requires ALLOW_DATA_DELETION on the agent. */
      data: z.enum(["retain", "destroy"]),
    })
    .strict(),
  /** Database snapshot, then uploads, into the site's backups volume. The site must be running. */
  backup_instance: z.object({ instanceId: instanceIdSchema, backupId: backupIdSchema }).strict(),
  /** Replaces the site's database and uploads with a backup, after checking its digest. */
  restore_instance: z.object({ instanceId: instanceIdSchema, backupId: backupIdSchema, sha256: sha256HexSchema }).strict(),
  remove_backup: z.object({ instanceId: instanceIdSchema, backupId: backupIdSchema }).strict(),
  /** Which certificate the edge proxy serves for a hostname, and whether a public CA trusts it. */
  check_certificate: z.object({ hostname: hostnameSchema }).strict(),
  /**
   * Public DNS lookups, done on the host: InstaticKit's worker deliberately has
   * no internet access, and the host is where the traffic has to arrive.
   */
  resolve_hostnames: z.object({ hostnames: z.array(hostnameSchema).min(1).max(5) }).strict(),
  /**
   * The domains routed to InstaticKit besides its install hostname, replacing the previous
   * list. Only the agent on InstaticKit's own server (INSTATICKIT_HOSTNAME set) accepts it.
   */
  set_instatickit_aliases: z.object({ aliases: z.array(hostnameSchema).max(10) }).strict(),
  /**
   * A Postgres site's database container, on the site's own network and volume. The agent
   * chooses the image and everything else; InstaticKit sends only the password reference.
   */
  ensure_instance_database: z
    .object({
      instanceId: instanceIdSchema,
      password: z.object({ secret: z.literal("POSTGRES_PASSWORD") }).strict(),
      memoryLimitMb: z.number().int().min(256).max(8192).default(512),
    })
    .strict(),
} satisfies Record<CommandType, z.ZodType>;

export type CommandPayload<T extends CommandType> = z.infer<(typeof commandPayloadSchemas)[T]>;

export const preflightCheckSchema = z
  .object({
    key: z.string().max(64),
    status: z.enum(["pass", "warn", "fail"]),
    message: z.string().max(1000),
  })
  .strict();
export type PreflightCheck = z.infer<typeof preflightCheckSchema>;



export const containerHealthSchema = z.enum(["healthy", "unhealthy", "starting", "none", "missing"]);

export const probeResultSchema = z
  .object({
    container: z
      .object({
        exists: z.boolean(),
        running: z.boolean(),
        health: containerHealthSchema,
        restartCount: z.number().int().nonnegative(),
        imageDigest: z.string().max(200).nullable(),
      })
      .strict(),
    routed: z
      .object({ ok: z.boolean(), status: z.number().int().nullable(), error: z.string().max(500).nullable() })
      .strict(),
    healthy: z.boolean(),
  })
  .strict();
export type ProbeResult = z.infer<typeof probeResultSchema>;

export const commandResultSchemas = {
  preflight: z
    .object({
      ok: z.boolean(),
      facts: hostFactsSchema,
      imagePlatforms: z.array(z.string().max(64)).nullable(),
      checks: z.array(preflightCheckSchema).max(50),
    })
    .strict(),
  list_managed_resources: z.object({ resources: z.array(managedResourceSchema).max(5000) }).strict(),
  ensure_edge_proxy: z.object({ containerId: z.string().max(128), created: z.boolean() }).strict(),
  pull_image: z.object({ imageRef: z.string().max(200), digestRef: instaticDigestRefSchema }).strict(),
  ensure_instance_network: z
    .object({ networkName: z.string().max(128), subnet: z.string().max(64), created: z.boolean() })
    .strict(),
  ensure_instance_volumes: z
    .object({ volumes: z.array(z.object({ role: storageRoleSchema, name: z.string().max(128), created: z.boolean() }).strict()) })
    .strict(),
  ensure_instance_container: z
    .object({
      containerName: z.string().max(128),
      containerId: z.string().max(128),
      action: z.enum(["created", "recreated", "started", "unchanged"]),
      configHash: z.string().max(128),
    })
    .strict(),
  set_instance_route: z.object({ hostname: hostnameSchema, aliases: z.array(hostnameSchema).default([]), gated: z.boolean() }).strict(),
  probe_instance: probeResultSchema,
  restart_instance: z.object({ running: z.boolean() }).strict(),
  stop_instance: z.object({ running: z.boolean() }).strict(),
  remove_instance: z
    .object({
      container: z.boolean(),
      network: z.boolean(),
      route: z.boolean(),
      volumes: z.array(z.object({ name: z.string().max(128), action: z.enum(["retained", "destroyed"]) }).strict()),
    })
    .strict(),
  backup_instance: z
    .object({ volume: z.string().max(128), file: z.string().max(128), sizeBytes: z.number().int().nonnegative(), sha256: sha256HexSchema })
    .strict(),
  restore_instance: z.object({ running: z.boolean() }).strict(),
  remove_backup: z.object({ removed: z.boolean() }).strict(),
  check_certificate: z
    .object({
      /** A TLS handshake with the edge proxy completed for this hostname. */
      served: z.boolean(),
      /** The certificate chains to a CA in the agent's trust store and covers the hostname. */
      trusted: z.boolean(),
      issuer: z.string().max(200).nullable(),
      notAfter: z.string().max(64).nullable(),
      error: z.string().max(500).nullable(),
    })
    .strict(),
  set_instatickit_aliases: z.object({ hostname: hostnameSchema, aliases: z.array(hostnameSchema).max(10) }).strict(),
  ensure_instance_database: z
    .object({
      containerName: z.string().max(128),
      action: z.enum(["created", "recreated", "started", "unchanged"]),
      image: z.string().max(200),
    })
    .strict(),
  resolve_hostnames: z
    .object({
      results: z.array(
        z
          .object({
            hostname: hostnameSchema,
            /** A and AAAA addresses; empty when the name has none. */
            addresses: z.array(z.string().max(64)).max(32),
            /** Set when the lookup itself failed (for example SERVFAIL), as opposed to finding no records. */
            error: z.string().max(300).nullable(),
          })
          .strict(),
      ),
    })
    .strict(),
} satisfies Record<CommandType, z.ZodType>;

export type CommandResult<T extends CommandType> = z.infer<(typeof commandResultSchemas)[T]>;

/** What the agent receives when it claims work. */
export const claimedCommandSchema = z
  .object({
    id: z.uuid(),
    attempt: z.number().int().positive(),
    type: z.string().max(64),
    payload: z.record(z.string(), z.unknown()),
    /** Execution budget; the agent abandons the command after this. */
    timeoutMs: z.number().int().positive(),
    /** Plaintext values for the payload's secret references. Never persisted by InstaticKit. */
    secrets: z.partialRecord(agentSecretNameSchema, z.string().max(4096)).default({}),
  })
  .strict();
export type ClaimedCommand = z.infer<typeof claimedCommandSchema>;

export const claimResponseSchema = z.object({ command: claimedCommandSchema.nullable() }).strict();

export const commandErrorSchema = z
  .object({
    code: z.string().max(64),
    message: z.string().max(2000),
    /** True when running the command again might succeed. */
    retryable: z.boolean(),
  })
  .strict();
export type CommandError = z.infer<typeof commandErrorSchema>;

export const commandResultRequestSchema = z.discriminatedUnion("status", [
  z.object({ commandId: z.uuid(), attempt: z.number().int().positive(), status: z.literal("succeeded"), result: z.unknown() }).strict(),
  z.object({ commandId: z.uuid(), attempt: z.number().int().positive(), status: z.literal("failed"), error: commandErrorSchema }).strict(),
]);
export type CommandResultRequest = z.infer<typeof commandResultRequestSchema>;

export function isCommandType(value: string): value is CommandType {
  return (COMMAND_TYPES as readonly string[]).includes(value);
}

/** Secret names a payload references, so InstaticKit knows what to attach at claim time. */
export function referencedSecrets(payload: unknown): AgentSecretName[] {
  const found = new Set<AgentSecretName>();
  const visit = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    const parsed = secretRefSchema.safeParse(value);
    if (parsed.success) {
      found.add(parsed.data.secret);
      return;
    }
    for (const child of Object.values(value)) visit(child);
  };
  visit(payload);
  return [...found];
}

/** Default execution budgets per command type. */
export const COMMAND_TIMEOUT_MS: Record<CommandType, number> = {
  preflight: 120_000,
  list_managed_resources: 60_000,
  ensure_edge_proxy: 300_000,
  pull_image: 900_000,
  ensure_instance_network: 60_000,
  ensure_instance_volumes: 60_000,
  ensure_instance_container: 180_000,
  set_instance_route: 60_000,
  probe_instance: 660_000,
  restart_instance: 120_000,
  stop_instance: 120_000,
  remove_instance: 180_000,
  // Archiving uploads scales with the site's media; allow for large sites on slow disks.
  backup_instance: 1_800_000,
  restore_instance: 1_800_000,
  remove_backup: 60_000,
  check_certificate: 30_000,
  resolve_hostnames: 30_000,
  set_instatickit_aliases: 60_000,
  // Pulling the image on first use, then waiting for Postgres to accept connections.
  ensure_instance_database: 420_000,
};
