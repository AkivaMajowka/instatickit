import { ProviderError } from "./types";

/**
 * Railway's public GraphQL API, with a workspace token (design: feasibility doc
 * §20-21). Every operation is named, so a fake API can recognise it in tests.
 * Errors become ProviderErrors whose kind says whether retrying can help.
 */

export const RAILWAY_ENDPOINT = "https://backboard.railway.com/graphql/v2";

export type RailwayPlan = "FREE" | "HOBBY" | "PRO";

/** The parts of Railway's `subscriptionPlanLimit` that InstaticKit acts on. */
export type RailwayLimits = {
  projects: number;
  volumeMaxSizeMB: number;
  maxBackups: number;
  customDomains: number;
  memoryBytes: number;
};

export type RailwayWorkspace = {
  id: string;
  name: string;
  plan: RailwayPlan;
  projectCount: number;
  limits: RailwayLimits;
};

export type RailwayDeploymentStatus =
  | "BUILDING"
  | "CRASHED"
  | "DEPLOYING"
  | "FAILED"
  | "INITIALIZING"
  | "NEEDS_APPROVAL"
  | "QUEUED"
  | "REMOVED"
  | "REMOVING"
  | "SKIPPED"
  | "SLEEPING"
  | "SUCCESS"
  | "WAITING";

/** Settled states: a deploy is over when it reaches one of these. */
export type RailwayLatestDeployment = { id: string; status: RailwayDeploymentStatus; stopped: boolean };

/** Whether the site isn't running on Railway: its deployment was stopped, or removed. */
export function railwayDeploymentStopped(deployment: Pick<RailwayLatestDeployment, "status" | "stopped">): boolean {
  return deployment.stopped || deployment.status === "REMOVED";
}

export const RAILWAY_SETTLED: ReadonlySet<RailwayDeploymentStatus> = new Set(["SUCCESS", "FAILED", "CRASHED", "REMOVED", "SKIPPED", "SLEEPING"]);

export type RailwayLogLine = { timestamp: string; message: string; severity: string | null };

/** A volume as the project lists it: attached to a service or not, and whether Railway will delete it. */
export type RailwayVolumeState = { id: string; serviceId: string | null; pendingDeletion: boolean; deletesAt: string | null };

/**
 * A site's Postgres service, as Railway's own PostgreSQL template defines it (read from
 * Railway's API, template "postgres"): the image, the volume, and variables that build
 * DATABASE_URL from the service's own values. The template generates the password with
 * `secret()`, which only works in templates, so the caller supplies one.
 */
export const RAILWAY_POSTGRES = {
  serviceName: "Postgres",
  image: "ghcr.io/railwayapp-templates/postgres-ssl:18",
  mountPath: "/var/lib/postgresql/data",
  variables: (password: string): Record<string, string> => ({
    PGDATA: "/var/lib/postgresql/data/pgdata",
    PGHOST: "${{RAILWAY_PRIVATE_DOMAIN}}",
    PGPORT: "5432",
    PGUSER: "${{ POSTGRES_USER }}",
    PGDATABASE: "${{POSTGRES_DB}}",
    PGPASSWORD: "${{POSTGRES_PASSWORD}}",
    POSTGRES_DB: "railway",
    POSTGRES_USER: "postgres",
    POSTGRES_PASSWORD: password,
    DATABASE_URL: "postgresql://${{PGUSER}}:${{POSTGRES_PASSWORD}}@${{RAILWAY_PRIVATE_DOMAIN}}:5432/${{PGDATABASE}}",
    SSL_CERT_DAYS: "820",
    RAILWAY_DEPLOYMENT_DRAINING_SECONDS: "60",
  }),
} as const;

export type ServiceSettings = {
  image?: string;
  healthcheckPath?: string;
  replicas?: number;
  /** Required on FREE: services sleep when idle. Railway wants it on every update. */
  sleep: boolean;
};

/** One of Railway's backups of a volume; `scheduled` when a backup schedule took it rather than a person. */
export type RailwayBackup = { id: string; name: string | null; createdAt: string; expiresAt: string | null; usedMB: number | null; scheduled: boolean };

export type RailwayBackupScheduleKind = "DAILY" | "WEEKLY" | "MONTHLY";
export const RAILWAY_BACKUP_SCHEDULES: readonly RailwayBackupScheduleKind[] = ["DAILY", "WEEKLY", "MONTHLY"];

/** Railway runs backups, restores and backup deletions as workflows. */
export type RailwayWorkflowStatus = "Complete" | "Error" | "NotFound" | "Running";

/** A DNS record Railway needs for a custom domain, and whether it sees it yet. */
export type RailwayDnsRecord = { type: string; host: string; value: string; ok: boolean; purpose: "route" | "verify" | "certificate" };

export type RailwayCustomDomain = {
  id: string;
  domain: string;
  /** Railway saw the TXT ownership record. */
  verified: boolean;
  records: RailwayDnsRecord[];
  certificate: "valid" | "issuing" | "failed" | "unknown";
};

type RawCustomDomain = {
  id: string;
  domain: string;
  status: {
    verified: boolean;
    verificationDnsHost: string | null;
    verificationToken: string | null;
    certificateStatus: string;
    dnsRecords: { recordType: string; fqdn: string; hostlabel: string; requiredValue: string; status: string; purpose: string }[];
  };
};

const CUSTOM_DOMAIN_FIELDS = `id domain status { verified verificationDnsHost verificationToken certificateStatus dnsRecords { recordType fqdn hostlabel requiredValue status purpose } }`;

function toCustomDomain(raw: RawCustomDomain): RailwayCustomDomain {
  const records: RailwayDnsRecord[] = raw.status.dnsRecords.map((record) => ({
    type: record.recordType.replace(/^DNS_RECORD_TYPE_/, ""),
    host: record.fqdn || record.hostlabel,
    value: record.requiredValue,
    ok: record.status === "DNS_RECORD_STATUS_PROPAGATED",
    purpose: record.purpose === "DNS_RECORD_PURPOSE_ACME_DNS01_CHALLENGE" ? "certificate" : "route",
  }));
  if (raw.status.verificationDnsHost && raw.status.verificationToken) {
    records.push({ type: "TXT", host: raw.status.verificationDnsHost, value: raw.status.verificationToken, ok: raw.status.verified, purpose: "verify" });
  }
  const certificate = raw.status.certificateStatus;
  return {
    id: raw.id,
    domain: raw.domain,
    verified: raw.status.verified,
    records,
    certificate:
      certificate === "CERTIFICATE_STATUS_TYPE_VALID"
        ? "valid"
        : certificate === "CERTIFICATE_STATUS_TYPE_ISSUE_FAILED"
          ? "failed"
          : certificate === "CERTIFICATE_STATUS_TYPE_ISSUING" || certificate === "CERTIFICATE_STATUS_TYPE_VALIDATING_OWNERSHIP"
            ? "issuing"
            : "unknown",
  };
}

/** Railway routes the domain once it owns it (TXT) and the routing records resolve, or its certificate is already valid. */
export function railwayDomainReady(domain: RailwayCustomDomain): boolean {
  if (!domain.verified) return false;
  return domain.certificate === "valid" || domain.records.filter((record) => record.purpose === "route").every((record) => record.ok);
}

/** True when a staged patch changes nothing. */
function emptyPatch(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (Array.isArray(value)) return value.every(emptyPatch);
  if (typeof value === "object") return Object.values(value as Record<string, unknown>).every(emptyPatch);
  return false;
}

/** A service found in the workspace, as InstaticKit might bring it in (feasibility doc §30). */
export type RailwayExistingService = {
  projectId: string;
  projectName: string;
  environmentId: string;
  environmentName: string;
  serviceId: string;
  serviceName: string;
  image: string | null;
  sleep: boolean;
  serviceDomain: string | null;
  customDomains: { hostname: string; verified: boolean }[];
  volume: { volumeId: string; volumeInstanceId: string; mountPath: string } | null;
  /** Other services in the same Railway project, which InstaticKit must never touch. */
  otherServices: number;
};

type RawExistingProject = {
  id: string;
  name: string;
  services: { edges: { node: { id: string } }[] };
  volumes: { edges: { node: { id: string; volumeInstances: { edges: { node: { id: string; serviceId: string | null; environmentId: string; mountPath: string; isPendingDeletion: boolean | null } }[] } } }[] };
  environments: {
    edges: {
      node: {
        id: string;
        name: string;
        serviceInstances: {
          edges: {
            node: {
              serviceId: string;
              serviceName: string;
              sleepApplication: boolean | null;
              source: { image: string | null } | null;
              domains: { serviceDomains: { domain: string }[]; customDomains: { domain: string; status: { verified: boolean } }[] };
            };
          }[];
        };
      };
    }[];
  };
};

type GraphQlResponse<T> = { data?: T; errors?: { message: string; extensions?: { code?: string } }[] };

export class RailwayClient {
  private readonly fetch: typeof fetch;
  private readonly endpoint: string;

  constructor(
    private readonly token: string,
    options: { fetch?: typeof fetch; endpoint?: string } = {},
  ) {
    this.fetch = options.fetch ?? fetch;
    this.endpoint = options.endpoint ?? RAILWAY_ENDPOINT;
  }

  private async request<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    let response: Response;
    try {
      response = await this.fetch(this.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.token}` },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new ProviderError("railway", "transient", `Could not reach Railway: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (response.status === 401 || response.status === 403) throw new ProviderError("railway", "auth_failed", "Railway rejected the token.");
    if (response.status === 429) throw new ProviderError("railway", "rate_limited", "Railway is rate limiting requests.");
    if (response.status >= 500) throw new ProviderError("railway", "transient", `Railway returned ${response.status}.`);
    const body = (await response.json().catch(() => ({}))) as GraphQlResponse<T>;
    if (body.errors?.length) throw classify(body.errors.map((error) => error.message).join("; "));
    if (!body.data) throw new ProviderError("railway", "transient", "Railway returned no data.");
    return body.data;
  }

  /** The token's workspace, its plan and limits. Also the check that the token works. */
  async workspace(): Promise<RailwayWorkspace> {
    const { apiToken } = await this.request<{ apiToken: { workspaces: { id: string; name: string }[] } | null }>(
      `query RailwayTokenWorkspaces { apiToken { workspaces { id name } } }`,
    );
    const first = apiToken?.workspaces?.[0];
    if (!first) throw new ProviderError("railway", "auth_failed", "This isn't a Railway workspace token. Create one under Workspace settings → Tokens.");
    const { workspace } = await this.request<{
      workspace: { plan: RailwayPlan; projectCount: number; subscriptionPlanLimit: any };
    }>(`query RailwayWorkspace($id: String!) { workspace(workspaceId: $id) { plan projectCount subscriptionPlanLimit } }`, { id: first.id });
    const limit = workspace.subscriptionPlanLimit ?? {};
    return {
      id: first.id,
      name: first.name,
      plan: workspace.plan,
      projectCount: workspace.projectCount,
      limits: {
        projects: Number(limit.projects ?? 0),
        volumeMaxSizeMB: Number(limit.volumes?.maxSizeMB ?? 0),
        maxBackups: Number(limit.volumes?.maxBackupsCount ?? 0),
        customDomains: Number(limit.networking?.customDomains ?? 0),
        memoryBytes: Number(limit.containers?.memoryBytes ?? 0),
      },
    };
  }

  /** A project by its exact name, so a retried creation finds what an earlier attempt made. */
  async findProject(name: string): Promise<{ projectId: string; environmentId: string } | null> {
    const { projects } = await this.request<{ projects: { edges: { node: { id: string; name: string; environments: { edges: { node: { id: string } }[] } } }[] } }>(
      `query RailwayProjects { projects { edges { node { id name environments { edges { node { id } } } } } } }`,
    );
    const found = projects.edges.map((edge) => edge.node).find((project) => project.name === name);
    const environmentId = found?.environments.edges[0]?.node.id;
    return found && environmentId ? { projectId: found.id, environmentId } : null;
  }

  /**
   * What a project still holds, for noticing resources deleted in Railway's
   * dashboard. Null if the project is gone. A deleted volume stays listed until
   * Railway's deletion date (seen live: about two days), marked pending.
   */
  async getProject(projectId: string): Promise<{ serviceIds: string[]; volumes: RailwayVolumeState[] } | null> {
    try {
      const { project } = await this.request<{
        project: {
          services: { edges: { node: { id: string } }[] };
          volumes: { edges: { node: { id: string; volumeInstances: { edges: { node: { serviceId: string | null; isPendingDeletion: boolean | null; deletedAt: string | null } }[] } } }[] };
        } | null;
      }>(
        `query RailwayProject($id: String!) { project(id: $id) { services { edges { node { id } } } volumes { edges { node { id volumeInstances { edges { node { serviceId isPendingDeletion deletedAt } } } } } } } }`,
        { id: projectId },
      );
      if (!project) return null;
      return {
        serviceIds: project.services.edges.map((edge) => edge.node.id),
        volumes: project.volumes.edges.map(({ node }) => {
          const instance = node.volumeInstances.edges[0]?.node;
          return { id: node.id, serviceId: instance?.serviceId ?? null, pendingDeletion: instance?.isPendingDeletion === true, deletesAt: instance?.deletedAt ?? null };
        }),
      };
    } catch (error) {
      if (error instanceof ProviderError && error.kind === "not_found") return null;
      throw error;
    }
  }

  async createProject(name: string, workspaceId: string): Promise<{ projectId: string; environmentId: string }> {
    const { projectCreate } = await this.request<{ projectCreate: { id: string; environments: { edges: { node: { id: string; name: string } }[] } } }>(
      `mutation RailwayProjectCreate($input: ProjectCreateInput!) { projectCreate(input: $input) { id environments { edges { node { id name } } } } }`,
      { input: { name, workspaceId, defaultEnvironmentName: "production" } },
    );
    const environment = projectCreate.environments.edges[0]?.node;
    if (!environment) throw new ProviderError("railway", "transient", "Railway created the project without an environment.");
    return { projectId: projectCreate.id, environmentId: environment.id };
  }

  /** An empty service: nothing deploys until the image is set and a deploy is requested. */
  async createService(projectId: string, environmentId: string, name: string): Promise<string> {
    const { serviceCreate } = await this.request<{ serviceCreate: { id: string } }>(
      `mutation RailwayServiceCreate($input: ServiceCreateInput!) { serviceCreate(input: $input) { id } }`,
      { input: { projectId, environmentId, name } },
    );
    return serviceCreate.id;
  }

  async createVolume(projectId: string, environmentId: string, serviceId: string, mountPath: string): Promise<string> {
    const { volumeCreate } = await this.request<{ volumeCreate: { id: string } }>(
      `mutation RailwayVolumeCreate($input: VolumeCreateInput!) { volumeCreate(input: $input) { id } }`,
      { input: { projectId, environmentId, serviceId, mountPath } },
    );
    return volumeCreate.id;
  }

  async createServiceDomain(environmentId: string, serviceId: string, targetPort: number): Promise<string> {
    const { serviceDomainCreate } = await this.request<{ serviceDomainCreate: { domain: string } }>(
      `mutation RailwayServiceDomainCreate($input: ServiceDomainCreateInput!) { serviceDomainCreate(input: $input) { domain } }`,
      { input: { environmentId, serviceId, targetPort } },
    );
    return serviceDomainCreate.domain;
  }

  /** Sets variables without triggering a deploy. */
  async upsertVariables(projectId: string, environmentId: string, serviceId: string, variables: Record<string, string>): Promise<void> {
    await this.request(
      `mutation RailwayVariablesUpsert($input: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $input) }`,
      { input: { projectId, environmentId, serviceId, variables, skipDeploys: true } },
    );
  }

  async updateService(serviceId: string, environmentId: string, settings: ServiceSettings): Promise<void> {
    await this.request(
      `mutation RailwayServiceUpdate($serviceId: String!, $environmentId: String!, $input: ServiceInstanceUpdateInput!) { serviceInstanceUpdate(serviceId: $serviceId, environmentId: $environmentId, input: $input) }`,
      {
        serviceId,
        environmentId,
        input: {
          ...(settings.image ? { source: { image: settings.image } } : {}),
          ...(settings.healthcheckPath ? { healthcheckPath: settings.healthcheckPath } : {}),
          ...(settings.replicas !== undefined ? { numReplicas: settings.replicas } : {}),
          sleepApplication: settings.sleep,
        },
      },
    );
  }

  /** Deploys the service's current settings; returns the new deployment's ID. */
  async deploy(serviceId: string, environmentId: string): Promise<string> {
    const { serviceInstanceDeployV2 } = await this.request<{ serviceInstanceDeployV2: string }>(
      `mutation RailwayDeploy($serviceId: String!, $environmentId: String!) { serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId) }`,
      { serviceId, environmentId },
    );
    return serviceInstanceDeployV2;
  }

  async deploymentStatus(deploymentId: string): Promise<RailwayDeploymentStatus> {
    const { deployment } = await this.request<{ deployment: { status: RailwayDeploymentStatus } }>(
      `query RailwayDeployment($id: String!) { deployment(id: $id) { status } }`,
      { id: deploymentId },
    );
    return deployment.status;
  }

  /** The service's most recent deployment, if any. */
  /**
   * The service's newest deployment. `stopped` is Railway's `deploymentStopped`: a stopped
   * deployment keeps its last status (usually SUCCESS), so the status alone doesn't say it.
   */
  async latestDeployment(projectId: string, environmentId: string, serviceId: string): Promise<RailwayLatestDeployment | null> {
    const { deployments } = await this.request<{ deployments: { edges: { node: { id: string; status: RailwayDeploymentStatus; deploymentStopped: boolean | null } }[] } }>(
      `query RailwayLatestDeployment($input: DeploymentListInput!) { deployments(input: $input, first: 1) { edges { node { id status deploymentStopped } } } }`,
      { input: { projectId, environmentId, serviceId } },
    );
    const node = deployments.edges[0]?.node;
    return node ? { id: node.id, status: node.status, stopped: node.deploymentStopped === true } : null;
  }

  async restartDeployment(deploymentId: string): Promise<void> {
    await this.request(`mutation RailwayDeploymentRestart($id: String!) { deploymentRestart(id: $id) }`, { id: deploymentId });
  }

  async stopDeployment(deploymentId: string): Promise<void> {
    await this.request(`mutation RailwayDeploymentStop($id: String!) { deploymentStop(id: $id) }`, { id: deploymentId });
  }

  async deleteProject(projectId: string): Promise<void> {
    await this.request(`mutation RailwayProjectDelete($id: String!) { projectDelete(id: $id) }`, { id: projectId });
  }

  async deploymentLogs(deploymentId: string, limit = 200): Promise<RailwayLogLine[]> {
    const { deploymentLogs } = await this.request<{ deploymentLogs: RailwayLogLine[] | null }>(
      `query RailwayDeploymentLogs($id: String!, $limit: Int) { deploymentLogs(deploymentId: $id, limit: $limit) { timestamp message severity } }`,
      { id: deploymentId, limit },
    );
    return deploymentLogs ?? [];
  }

  // ---- Volume backups (feasibility doc §28) ----

  /** The volume mounted on the service, with the volume instance ID Railway's backup API takes. */
  async volumeInstance(projectId: string, serviceId: string): Promise<{ volumeId: string; volumeInstanceId: string } | null> {
    const { project } = await this.request<{
      project: { volumes: { edges: { node: { id: string; volumeInstances: { edges: { node: { id: string; serviceId: string | null; isPendingDeletion: boolean | null } }[] } } }[] } } | null;
    }>(`query RailwayVolumeInstances($id: String!) { project(id: $id) { volumes { edges { node { id volumeInstances { edges { node { id serviceId isPendingDeletion } } } } } } } }`, {
      id: projectId,
    });
    for (const { node } of project?.volumes.edges ?? []) {
      const mounted = node.volumeInstances.edges.find((edge) => edge.node.serviceId === serviceId && edge.node.isPendingDeletion !== true);
      if (mounted) return { volumeId: node.id, volumeInstanceId: mounted.node.id };
    }
    return null;
  }

  /** Newest first. */
  async listBackups(volumeInstanceId: string): Promise<RailwayBackup[]> {
    const { volumeInstanceBackupList } = await this.request<{
      volumeInstanceBackupList: { id: string; name: string | null; createdAt: string; expiresAt: string | null; usedMB: number | null; scheduleId: string | null }[];
    }>(`query RailwayBackups($id: String!) { volumeInstanceBackupList(volumeInstanceId: $id) { id name createdAt expiresAt usedMB scheduleId } }`, { id: volumeInstanceId });
    return volumeInstanceBackupList
      .map((backup) => ({ id: backup.id, name: backup.name, createdAt: backup.createdAt, expiresAt: backup.expiresAt, usedMB: backup.usedMB, scheduled: backup.scheduleId !== null }))
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  }

  async backupSchedules(volumeInstanceId: string): Promise<RailwayBackupScheduleKind[]> {
    const { volumeInstanceBackupScheduleList } = await this.request<{ volumeInstanceBackupScheduleList: { kind: RailwayBackupScheduleKind }[] }>(
      `query RailwayBackupSchedules($id: String!) { volumeInstanceBackupScheduleList(volumeInstanceId: $id) { kind } }`,
      { id: volumeInstanceId },
    );
    return RAILWAY_BACKUP_SCHEDULES.filter((kind) => volumeInstanceBackupScheduleList.some((schedule) => schedule.kind === kind));
  }

  /** Replaces the volume's schedules with exactly these. */
  async setBackupSchedules(volumeInstanceId: string, kinds: RailwayBackupScheduleKind[]): Promise<void> {
    await this.request(`mutation RailwayBackupSchedulesUpdate($id: String!, $kinds: [VolumeInstanceBackupScheduleKind!]!) { volumeInstanceBackupScheduleUpdate(volumeInstanceId: $id, kinds: $kinds) }`, {
      id: volumeInstanceId,
      kinds,
    });
  }

  /** Starts a backup; returns Railway's workflow ID to follow, if it gave one. */
  async createBackup(volumeInstanceId: string, name?: string): Promise<string | null> {
    const { volumeInstanceBackupCreate } = await this.request<{ volumeInstanceBackupCreate: { workflowId: string | null } }>(
      `mutation RailwayBackupCreate($id: String!, $name: String) { volumeInstanceBackupCreate(volumeInstanceId: $id, name: $name) { workflowId } }`,
      { id: volumeInstanceId, name: name ?? null },
    );
    return volumeInstanceBackupCreate.workflowId;
  }

  async deleteBackup(volumeInstanceId: string, backupId: string): Promise<string | null> {
    const { volumeInstanceBackupDelete } = await this.request<{ volumeInstanceBackupDelete: { workflowId: string | null } }>(
      `mutation RailwayBackupDelete($backupId: String!, $id: String!) { volumeInstanceBackupDelete(volumeInstanceBackupId: $backupId, volumeInstanceId: $id) { workflowId } }`,
      { backupId, id: volumeInstanceId },
    );
    return volumeInstanceBackupDelete.workflowId;
  }

  /**
   * Restores a backup into a new volume mounted where the old one was; the old
   * volume stays in the project, unmounted. In Railway's dashboard this is
   * staged and needs a deploy to take effect.
   */
  async restoreBackup(volumeInstanceId: string, backupId: string): Promise<string | null> {
    const { volumeInstanceBackupRestore } = await this.request<{ volumeInstanceBackupRestore: { workflowId: string | null } }>(
      `mutation RailwayBackupRestore($backupId: String!, $id: String!) { volumeInstanceBackupRestore(volumeInstanceBackupId: $backupId, volumeInstanceId: $id) { workflowId } }`,
      { backupId, id: volumeInstanceId },
    );
    return volumeInstanceBackupRestore.workflowId;
  }

  async workflowStatus(workflowId: string): Promise<{ status: RailwayWorkflowStatus; error: string | null }> {
    const { workflowStatus } = await this.request<{ workflowStatus: { status: RailwayWorkflowStatus; error: string | null } }>(
      `query RailwayWorkflowStatus($id: String!) { workflowStatus(workflowId: $id) { status error } }`,
      { id: workflowId },
    );
    return workflowStatus;
  }

  /** Whether the environment has changes staged in Railway that no deploy has applied yet. */
  async hasStagedChanges(environmentId: string): Promise<boolean> {
    const { environmentStagedChanges } = await this.request<{ environmentStagedChanges: { status: string; patch: unknown } | null }>(
      `query RailwayStagedChanges($id: String!) { environmentStagedChanges(environmentId: $id) { status patch } }`,
      { id: environmentId },
    );
    return Boolean(environmentStagedChanges && environmentStagedChanges.status === "STAGED" && !emptyPatch(environmentStagedChanges.patch));
  }

  /** Applies the environment's staged changes and deploys what they affect. */
  async commitStagedChanges(environmentId: string, message: string): Promise<void> {
    await this.request(`mutation RailwayCommitStaged($id: String!, $message: String) { environmentPatchCommitStaged(environmentId: $id, commitMessage: $message) }`, {
      id: environmentId,
      message,
    });
  }

  // ---- Existing sites, to bring into InstaticKit (feasibility doc §30) ----

  /** Every service in the workspace's projects, with what an adoption needs to judge it. Read-only. */
  async listServices(): Promise<RailwayExistingService[]> {
    const { projects } = await this.request<{ projects: { edges: { node: RawExistingProject }[] } }>(
      `query RailwayExistingServices { projects { edges { node { id name services { edges { node { id } } } volumes { edges { node { id volumeInstances { edges { node { id serviceId environmentId mountPath isPendingDeletion } } } } } } environments { edges { node { id name serviceInstances { edges { node { serviceId serviceName sleepApplication source { image } domains { serviceDomains { domain } customDomains { domain status { verified } } } } } } } } } } } } }`,
    );
    const found: RailwayExistingService[] = [];
    for (const { node: project } of projects.edges) {
      for (const { node: environment } of project.environments.edges) {
        for (const { node: instance } of environment.serviceInstances.edges) {
          const volume = project.volumes.edges
            .map(({ node }) => ({ volumeId: node.id, instance: node.volumeInstances.edges.map((edge) => edge.node).find((candidate) => candidate.serviceId === instance.serviceId && candidate.environmentId === environment.id && candidate.isPendingDeletion !== true) }))
            .find((candidate) => candidate.instance);
          found.push({
            projectId: project.id,
            projectName: project.name,
            environmentId: environment.id,
            environmentName: environment.name,
            serviceId: instance.serviceId,
            serviceName: instance.serviceName,
            image: instance.source?.image ?? null,
            sleep: instance.sleepApplication === true,
            serviceDomain: instance.domains.serviceDomains[0]?.domain ?? null,
            customDomains: instance.domains.customDomains.map((domain) => ({ hostname: domain.domain, verified: domain.status.verified })),
            volume: volume?.instance ? { volumeId: volume.volumeId, volumeInstanceId: volume.instance.id, mountPath: volume.instance.mountPath } : null,
            otherServices: project.services.edges.filter((edge) => edge.node.id !== instance.serviceId).length,
          });
        }
      }
    }
    return found;
  }

  /** A service's variables with references resolved, as the running service sees them. */
  async serviceVariables(projectId: string, environmentId: string, serviceId: string): Promise<Record<string, string>> {
    const { variables } = await this.request<{ variables: Record<string, string> | null }>(
      `query RailwayServiceVariables($projectId: String!, $environmentId: String!, $serviceId: String) { variables(projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId) }`,
      { projectId, environmentId, serviceId },
    );
    return variables ?? {};
  }

  /** A service's variables as written, with references such as `${{Postgres.DATABASE_URL}}` left in. */
  async rawServiceVariables(projectId: string, environmentId: string, serviceId: string): Promise<Record<string, string>> {
    const { variables } = await this.request<{ variables: Record<string, string> | null }>(
      `query RailwayRawServiceVariables($projectId: String!, $environmentId: String!, $serviceId: String) { variables(projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId, unrendered: true) }`,
      { projectId, environmentId, serviceId },
    );
    return variables ?? {};
  }

  /** Deletes one service (not its project). */
  async deleteService(serviceId: string, environmentId: string): Promise<void> {
    await this.request(`mutation RailwayServiceDelete($id: String!, $environmentId: String) { serviceDelete(id: $id, environmentId: $environmentId) }`, { id: serviceId, environmentId });
  }

  async deleteVolume(volumeId: string): Promise<void> {
    await this.request(`mutation RailwayVolumeDelete($id: String!) { volumeDelete(volumeId: $id) }`, { id: volumeId });
  }

  // ---- Custom domains (feasibility doc §28) ----

  async customDomains(projectId: string, environmentId: string, serviceId: string): Promise<RailwayCustomDomain[]> {
    const { domains } = await this.request<{ domains: { customDomains: RawCustomDomain[] } }>(
      `query RailwayDomains($projectId: String!, $environmentId: String!, $serviceId: String!) { domains(projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId) { customDomains { ${CUSTOM_DOMAIN_FIELDS} } } }`,
      { projectId, environmentId, serviceId },
    );
    return domains.customDomains.map(toCustomDomain);
  }

  async createCustomDomain(input: { projectId: string; environmentId: string; serviceId: string; domain: string; targetPort: number }): Promise<RailwayCustomDomain> {
    const { customDomainCreate } = await this.request<{ customDomainCreate: RawCustomDomain }>(
      `mutation RailwayCustomDomainCreate($input: CustomDomainCreateInput!) { customDomainCreate(input: $input) { ${CUSTOM_DOMAIN_FIELDS} } }`,
      { input },
    );
    return toCustomDomain(customDomainCreate);
  }

  async deleteCustomDomain(id: string): Promise<void> {
    await this.request(`mutation RailwayCustomDomainDelete($id: String!) { customDomainDelete(id: $id) }`, { id });
  }
}

/** Turns Railway's error text into a kind the operations engine can act on. */
function classify(message: string): ProviderError {
  const text = message.slice(0, 1000);
  if (/not authorized|unauthorized|invalid token|token .*(expired|revoked)/i.test(text)) return new ProviderError("railway", "auth_failed", `Railway rejected the token: ${text}`);
  if (/too quickly|rate limit/i.test(text)) return new ProviderError("railway", "rate_limited", text);
  if (/plan .*limit|upgrade to provision|limit exceeded/i.test(text)) return new ProviderError("railway", "conflict", text);
  if (/not found|does not exist/i.test(text)) return new ProviderError("railway", "not_found", text);
  if (/must (have|be)|invalid|cannot|required/i.test(text)) return new ProviderError("railway", "invalid_request", text);
  return new ProviderError("railway", "transient", text);
}

/** Whether another site fits in the workspace's plan. */
export function railwayHasRoom(workspace: Pick<RailwayWorkspace, "projectCount" | "limits">): boolean {
  return workspace.limits.projects <= 0 || workspace.projectCount < workspace.limits.projects;
}
