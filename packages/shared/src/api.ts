import { z } from "zod";
import { INVITABLE_ROLES, type InvitableRole } from "./domain";
import type {
  BackupStatus,
  BackupStorage,
  BackupTrigger,
  CertificateState,
  ConnectionStatus,
  DomainStatus,
  DriftProblem,
  DriftState,
  DatabaseType,
  HostStatus,
  InstanceHealth,
  InstanceStatus,
  OperationStatus,
  ProviderId,
  Role,
  SetupState,
} from "./domain";

export const MIN_PASSWORD_LENGTH = 12;

const hostname = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(
    /^(?=.*[a-z])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/,
    "Enter a domain such as sites.example.com",
  );

const email = z.string().trim().toLowerCase().pipe(z.email("Enter a valid email address"));

export const setupRequestSchema = z.object({
  /** Printed in the InstaticKit logs on first boot, or set with INSTATICKIT_SETUP_TOKEN. */
  setupToken: z.string().trim().min(1, "Enter the setup code from the InstaticKit logs").max(200),
  name: z.string().trim().min(1, "Enter your name").max(120),
  email,
  // bcrypt-style truncation does not apply to argon2id; the cap only bounds hashing cost.
  password: z
    .string()
    .min(MIN_PASSWORD_LENGTH, `Use at least ${MIN_PASSWORD_LENGTH} characters`)
    .max(512),
  workspaceName: z.string().trim().min(1, "Enter a workspace name").max(120),
  baseDomain: hostname.nullable().optional(),
});
export type SetupRequest = z.infer<typeof setupRequestSchema>;

export const loginRequestSchema = z.object({
  email,
  password: z.string().min(1, "Enter your password").max(512),
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;

const newPassword = z.string().min(MIN_PASSWORD_LENGTH, `Use at least ${MIN_PASSWORD_LENGTH} characters`).max(512);

export const changePasswordRequestSchema = z.object({
  currentPassword: z.string().min(1, "Enter your current password").max(512),
  newPassword,
});
/** Sets a new password with a one-time link made on the server or by an owner or admin. */
export const resetPasswordRequestSchema = z.object({
  token: z.string().trim().min(20, "This reset link is incomplete").max(200),
  password: newPassword,
});
export type PasswordResetLinkResponse = { url: string; expiresAt: string };

/** Invitations: a one-time link for one email and role, shown once to whoever made it (no email is sent). */
export const createInvitationRequestSchema = z.object({ email, role: z.enum(INVITABLE_ROLES, "Choose a role") });
export type InvitationDto = { id: string; email: string; role: InvitableRole; expiresAt: string; createdAt: string; invitedBy: string | null };
export type CreateInvitationResponse = { invitation: InvitationDto; url: string };
const invitationToken = z.string().trim().min(20, "This invitation link is incomplete").max(200);
export const invitationPreviewRequestSchema = z.object({ token: invitationToken });
export type InvitationPreviewResponse = { workspaceName: string; email: string; role: InvitableRole; invitedBy: string | null; expiresAt: string };
export const acceptInvitationRequestSchema = z.object({
  token: invitationToken,
  name: z.string().trim().min(1, "Enter your name").max(120),
  password: newPassword,
});
export const changeMemberRoleRequestSchema = z.object({ role: z.enum(INVITABLE_ROLES, "Choose a role") });

export const updateWorkspaceRequestSchema = z
  .object({
    name: z.string().trim().min(1, "Enter a workspace name").max(120).optional(),
    baseDomain: hostname.nullable().optional(),
  })
  .refine((body) => body.name !== undefined || body.baseDomain !== undefined, {
    message: "Provide at least one field to update",
  });
export type UpdateWorkspaceRequest = z.infer<typeof updateWorkspaceRequestSchema>;

export type SetupStatusResponse = { needsSetup: boolean };

export type WorkspaceDto = {
  id: string;
  name: string;
  slug: string;
  baseDomain: string | null;
};

export type MeResponse = {
  user: { id: string; email: string; name: string };
  role: Role;
  workspace: WorkspaceDto;
};

/** InstaticKit's own version, for signed-in users (not public, to avoid fingerprinting). */
export type AboutResponse = { version: string; commit: string | null };

export type MemberDto = {
  id: string;
  userId: string;
  name: string;
  email: string;
  role: Role;
};

export type InstanceDto = {
  id: string;
  providerId: ProviderId;
  hostId: string | null;
  hostname: string | null;
  publicUrl: string | null;
  adminUrl: string | null;
  instaticVersion: string;
  imageDigest: string | null;
  databaseType: DatabaseType;
  status: InstanceStatus;
  health: InstanceHealth;
  setupState: SetupState;
  lastHealthyAt: string | null;
  createdAt: string;
  /** The queued or running operation on this instance, if any. */
  activeOperationId: string | null;
  /** Whether this instance's host lets InstaticKit destroy site data (the agent's ALLOW_DATA_DELETION). */
  dataDeletionAllowed: boolean;
  /** When InstaticKit last completed a backup of this site (Docker sites); null if never. */
  lastBackupAt: string | null;
  /** Custom domains waiting for DNS or failed, which need the user. */
  domainsNeedingAttention: number;
  /** Brought in from an existing Railway or Render service rather than created by InstaticKit. */
  adopted: boolean;
  /** A brought-in Railway site whose project also holds other services. */
  sharedProviderProject: boolean;
  /** What the last check of the site's real resources found: changes made outside InstaticKit. */
  drift: {
    state: DriftState;
    detail: string | null;
    problems: DriftProblem[];
    observedAt: string | null;
  };
};

export type ProjectDto = {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  tags: string[];
  createdAt: string;
  /** The production instance; null once deleted. */
  instance: InstanceDto | null;
};

export type ListResponse<T> = { items: T[] };

export const createHostRequestSchema = z.object({
  name: z.string().trim().min(1, "Enter a name for this host").max(80),
});
export type CreateHostRequest = z.infer<typeof createHostRequestSchema>;

export const testHostRequestSchema = z
  .object({
    /** When given, the check also verifies this Instatic release supports the host's architecture. */
    instaticVersion: z.string().trim().max(40).optional(),
  })
  .strict();

export type HostPreflightCheckDto = { key: string; status: "pass" | "warn" | "fail"; message: string };

export type HostDto = {
  id: string;
  name: string;
  status: HostStatus;
  /** Enrolled and heard from within the last 90 seconds. */
  connected: boolean;
  lastSeenAt: string | null;
  enrolledAt: string | null;
  agentVersion: string | null;
  dockerVersion: string | null;
  os: string | null;
  architecture: string | null;
  availableDiskBytes: number | null;
  /** The agent's ALLOW_DATA_DELETION setting; null if the agent doesn't report it. */
  allowDataDeletion: boolean | null;
  lastPreflight: {
    at: string;
    ok: boolean;
    imagePlatforms: string[] | null;
    checks: HostPreflightCheckDto[];
  } | null;
  createdAt: string;
};

/** The token is shown once, here, and never stored in readable form. */
export type EnrollmentDto = { token: string; expiresAt: string; instaticKitUrl: string };

export type CreateHostResponse = { host: HostDto; enrollment: EnrollmentDto };

export const createProjectRequestSchema = z.object({
  name: z.string().trim().min(1, "Enter a project name").max(120),
  /** Defaults to a slug of the name; becomes the subdomain under the workspace base domain. */
  slug: z.string().trim().toLowerCase().max(48).optional(),
  description: z.string().trim().max(500).optional(),
  /** Where the site runs: a Docker host, or a hosting provider account. Exactly one. */
  hostId: z.uuid("Choose where the site runs").optional(),
  providerConnectionId: z.uuid("Choose where the site runs").optional(),
  instaticVersion: z.string().trim().min(1, "Choose an Instatic version").max(40),
  /** SQLite on the site's storage (default), or a Postgres database next to it (Docker and Railway; not Render yet). */
  databaseType: z.enum(["sqlite", "postgres"]).default("sqlite"),
});
export type CreateProjectRequest = z.infer<typeof createProjectRequestSchema>;

/** An Instatic site already running in a connected Railway or Render account (feasibility doc §30). */
export type ExistingSiteDto = {
  ref: string;
  name: string;
  location: string;
  hostname: string | null;
  image: string;
  version: string | null;
  storagePath: string | null;
  databaseType: DatabaseType;
  customDomains: string[];
  /** InstaticKit could read and would keep its INSTATIC_SECRET_KEY. */
  holdsKey: boolean;
  /** Why it can't be brought in (already managed, no volume, external database…); empty when it can. */
  blockers: string[];
  notes: string[];
};
export type ExistingSitesResponse = { items: ExistingSiteDto[] };
export const adoptSiteRequestSchema = z.object({
  providerConnectionId: z.uuid("Choose an account"),
  ref: z.string().trim().min(1, "Choose a site").max(300),
  name: z.string().trim().min(1, "Enter a project name").max(120),
  slug: z.string().trim().toLowerCase().max(48).optional(),
  /** The owner says Instatic's first-run setup is done on this site. */
  setupFinished: z.boolean(),
});

export const deployInstanceRequestSchema = z.object({
  instaticVersion: z.string().trim().min(1, "Choose an Instatic version").max(40),
});

export const deleteProjectRequestSchema = z.object({
  /** Also delete the site's volumes and encryption key. Off by default. */
  destroyData: z.boolean().default(false),
  /** Required when destroying data: the project's slug, typed by the user. */
  confirmSlug: z.string().optional(),
  /** Brought-in sites only: when keeping data, also stop the site (by default it keeps running, unmanaged). */
  stopSite: z.boolean().default(false),
  /** Brought-in Railway sites only, when destroying data: just its own service and volume, or its whole Railway project. */
  deleteScope: z.enum(["service", "project"]).default("service"),
});

export type AcceptedOperationResponse = { operationId: string };

export type BackupDto = {
  id: string;
  instanceId: string;
  trigger: BackupTrigger;
  status: BackupStatus;
  /** Where the archive is kept. `host_volume`: on the site's own server. */
  storage: BackupStorage;
  sizeBytes: number | null;
  instaticVersion: string;
  errorMessage: string | null;
  createdAt: string;
  completedAt: string | null;
  /** Whether it can be restored into the site now: available, and taken with the site's current key. */
  restorable: boolean;
};
export type CreateBackupResponse = { operationId: string; backup: BackupDto };

export type DomainDto = {
  id: string;
  hostname: string;
  status: DomainStatus;
  isPrimary: boolean;
  certificateState: CertificateState;
  certificateIssuer: string | null;
  certificateNotAfter: string | null;
  /** Why the last DNS check, change or certificate check didn't succeed. */
  errorMessage: string | null;
  lastCheckedAt: string | null;
  activatedAt: string | null;
  createdAt: string;
  /** DNS records the provider asked for at the last check; Railway gives each domain its own. Empty elsewhere. */
  dnsRecords: { type: string; host: string; value: string; ok: boolean }[];
};
export type DomainsResponse = {
  items: DomainDto[];
  /**
   * What a custom domain's DNS must point at. `edge`: InstaticKit's edge proxy, at the site's default
   * hostname and its current addresses. `render`: Render, by CNAME to the site's onrender.com address,
   * or for a root domain ALIAS/ANAME to it or an A record to `apexAddress`. `railway`: records Railway gives
   * each domain (a CNAME and a TXT), shown on the domain once added.
   */
  target: { hostname: string; addresses: string[]; kind: "edge" | "render" | "railway"; apexAddress: string | null; notes: string[] };
  /** Why no domain can be added now (for example, the Railway plan has none left), or null. */
  blocked: string | null;
};
export type AddDomainResponse = { operationId: string; domain: DomainDto };

export const addDomainRequestSchema = z.object({ hostname });
/** `domainId: null` makes the site's default hostname its primary address again. */
export const setPrimaryAddressRequestSchema = z.object({ domainId: z.uuid().nullable() });

/**
 * InstaticKit's own addresses. The install address (INSTATICKIT_HOSTNAME in deploy/.env) always
 * keeps working, as the way back in; domains added here are routed alongside it by the
 * agent on InstaticKit's server.
 */
export type InstaticKitAddressesResponse = {
  install: { hostname: string; origin: string; isPrimary: boolean };
  /** The origin reset links and server enrollment commands use. */
  primaryOrigin: string;
  /** The enrolled server that runs InstaticKit, whose agent routes its domains. Null: not enrolled. */
  server: { hostId: string; name: string; online: boolean } | null;
  /** Where a domain's DNS must point: the install address's current IP addresses. */
  targetAddresses: string[];
  items: DomainDto[];
};

export const addInstaticKitDomainRequestSchema = z.object({ hostname });
/** `domainId: null` makes the install address the main one again. */
export const setInstaticKitPrimaryRequestSchema = z.object({ domainId: z.uuid().nullable() });

/** A hosting provider account InstaticKit can create sites in. Never carries the credential. */
export type ProviderConnectionDto = {
  id: string;
  providerId: ProviderId;
  displayName: string;
  status: ConnectionStatus;
  /** The provider's plan, for example Railway's FREE, HOBBY or PRO. */
  plan: string | null;
  limits: {
    projects: number;
    projectCount: number;
    volumeMaxSizeMB: number;
    backups: boolean;
    customDomains: boolean;
    memoryBytes: number;
  } | null;
  /** Whether the plan has room for another site. */
  hasRoom: boolean;
  /** FREE-plan Railway services sleep when idle and cold-start on the next visit. */
  sitesSleepWhenIdle: boolean;
  lastVerifiedAt: string | null;
  lastError: string | null;
  /** Live sites using this connection. */
  sites: number;
  /** Things the user should know about this account, for example a key that reaches several workspaces. */
  warnings: string[];
  createdAt: string;
};

export type RenderWorkspaceDto = { id: string; name: string; type: string };

export const connectRenderRequestSchema = z.object({
  token: z.string().trim().min(10, "Paste the Render API key").max(500),
  /** Which workspace sites go in. Required when the key reaches more than one. */
  ownerId: z.string().trim().max(100).optional(),
});

export type InstanceLogsResponse = { lines: { at: string; message: string; severity: string | null }[] };

export const connectRailwayRequestSchema = z.object({
  token: z.string().trim().min(10, "Paste the Railway workspace token").max(500),
});

export const restoreBackupRequestSchema = z.object({
  /** The project's slug, typed by the user: a restore replaces the live site. */
  confirmSlug: z.string().trim().max(80),
});
/** Instatic's published releases, newest first. Empty with `error` when GitHub couldn't be reached. */
export type InstaticReleaseDto = { version: string; publishedAt: string; url: string };
export type InstaticReleasesResponse = { items: InstaticReleaseDto[]; latest: string | null; checkedAt: string; error: string | null };

/** Whether a newer InstaticKit is out. `latest` is null when it's unknown (GitHub couldn't be reached). */
export type InstaticKitUpdateResponse = { current: string; latest: InstaticReleaseDto | null; available: boolean; error: string | null };

/** A disk snapshot the provider took itself (Render: daily, kept 7 days). */
export type ProviderSnapshotDto = { key: string; createdAt: string };
export type ProviderSnapshotsResponse = { items: ProviderSnapshotDto[]; reason: string | null };
export const restoreSnapshotRequestSchema = z.object({
  /**
   * Which snapshot, by when Render took it. Not by key: Render's keys are encrypted tokens
   * that come out different on every listing, so a key from the dashboard never matches.
   */
  snapshotCreatedAt: z.string().trim().min(1).max(64),
  /** The project's slug, typed by the user: a restore replaces the live site. */
  confirmSlug: z.string().trim().max(80),
});

/** Railway's own backups of a site's volume (feasibility doc §28). */
export const RAILWAY_BACKUP_SCHEDULES = ["DAILY", "WEEKLY", "MONTHLY"] as const;
export type RailwayBackupScheduleKind = (typeof RAILWAY_BACKUP_SCHEDULES)[number];
export type RailwayBackupDto = { id: string; name: string | null; createdAt: string; expiresAt: string | null; usedMB: number | null; scheduled: boolean };
export type RailwayBackupsResponse = {
  /** False when the Railway plan has no backups; `reason` says why. */
  available: boolean;
  reason: string | null;
  /** The plan's cap on backups per volume; 0 when unknown. */
  limit: number;
  schedules: RailwayBackupScheduleKind[];
  items: RailwayBackupDto[];
};
export const railwayBackupScheduleRequestSchema = z.object({ schedules: z.array(z.enum(RAILWAY_BACKUP_SCHEDULES)).max(3) });
export const railwayBackupRequestSchema = z.object({ name: z.string().trim().max(60).optional() });
export const restoreRailwayBackupRequestSchema = z.object({
  backupId: z.string().trim().min(1).max(200),
  /** The project's slug, typed by the user: a restore replaces the live site's data. */
  confirmSlug: z.string().trim().max(80),
});
export type CreateProjectResponse = { project: ProjectDto; operationId: string };

export type OperationStepDto = {
  key: string;
  label: string;
  status: OperationStatus;
  attempt: number;
  errorCode: string | null;
  errorMessage: string | null;
  startedAt: string | null;
  finishedAt: string | null;
};

export type OperationDto = {
  id: string;
  type: string;
  status: OperationStatus;
  projectId: string | null;
  instanceId: string | null;
  hostId: string | null;
  attempt: number;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  steps: OperationStepDto[];
  logs: { seq: number; stream: string; line: string; createdAt: string }[];
};

export type OperationSummaryDto = Omit<OperationDto, "steps" | "logs">;

export const retryOperationRequestSchema = z
  .object({
    /**
     * For a step whose outcome could not be determined: the operator has
     * checked the host and confirms the step did not take effect.
     */
    confirmStepNotApplied: z.boolean().default(false),
  })
  .strict();

export type ActivityEventDto = {
  id: string;
  eventType: string;
  summary: string;
  projectId: string | null;
  actorName: string | null;
  createdAt: string;
};
