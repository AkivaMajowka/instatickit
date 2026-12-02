import type { RailwayDeploymentStatus, RailwayPlan } from "../src/railway";

/**
 * An in-memory stand-in for Railway's GraphQL API, covering the operations
 * InstaticKit's client sends (recognised by operation name) and the rules the
 * live spike found: the FREE plan's project limit and sleep requirement, and
 * the project-creation rate limit. Use `fetch` as the client's fetch.
 */

type FakeService = {
  id: string;
  name: string;
  image: string | null;
  healthcheckPath: string | null;
  replicas: number | null;
  sleep: boolean | null;
  variables: Record<string, string>;
  volumeMountPath: string | null;
  volumeId: string | null;
  /** Railway keeps a deleted volume listed until its deletion date. */
  volumeDeletesAt: string | null;
  domain: string | null;
  /** Stands in for what is on the volume, so a restore can be checked. */
  volumeData: string;
};

type FakeBackup = { id: string; name: string | null; createdAt: string; scheduleId: string | null; data: string };
type FakeCustomDomain = { id: string; serviceId: string; domain: string; targetPort: number | null; verified: boolean; routed: boolean };
type FakeWorkflow = { polls: number; error: string | null };

type FakeProject = { id: string; name: string; environmentId: string; services: Map<string, FakeService>; deleted: boolean };
type FakeDeployment = { id: string; projectId: string; serviceId: string; image: string; statuses: RailwayDeploymentStatus[]; stopped: boolean };

export class FakeRailway {
  token = "railway-test-token";
  workspace = { id: "ws_test", name: "Test workspace" };
  plan: RailwayPlan = "FREE";
  projectLimit = 1;
  /** Minimum milliseconds between project creations (Railway: 30 s). Zero disables the limit. */
  projectRateLimitMs = 0;
  /** How the next deployments go; each status is returned by one status query. */
  deployOutcome: RailwayDeploymentStatus[] = ["INITIALIZING", "DEPLOYING", "SUCCESS"];
  /**
   * Seen live: Railway replaces a requested deployment with a newer one of its
   * own, marking the first REMOVED. When set, the next deploy behaves that way.
   */
  supersedeNextDeploy = false;
  readonly projects = new Map<string, FakeProject>();
  readonly deployments = new Map<string, FakeDeployment>();
  readonly calls: string[] = [];
  readonly deletedVolumes: string[] = [];
  /** Per volume ID: its backups, oldest first. */
  readonly backups = new Map<string, FakeBackup[]>();
  readonly schedules = new Map<string, string[]>();
  readonly customDomains: FakeCustomDomain[] = [];
  /** Volumes a restore replaced: kept in the project, unmounted, as Railway does. */
  readonly retiredVolumes: { projectId: string; volumeId: string; data: string }[] = [];
  /** Per environment: a change staged in Railway, applied by committing it. */
  readonly staged = new Map<string, { describe: string; apply: () => void }>();
  private readonly workflows = new Map<string, FakeWorkflow>();
  /** Overrides the plan's custom domain allowance (FREE 0, otherwise 20). */
  customDomainLimit: number | null = null;
  /** When set, the next backup or restore workflow ends in this error. */
  failNextWorkflow: string | null = null;
  private lastProjectAt = 0;
  private seq = 0;

  private id(prefix: string) {
    this.seq += 1;
    return `${prefix}_${this.seq.toString().padStart(4, "0")}`;
  }

  liveProjects() {
    return [...this.projects.values()].filter((project) => !project.deleted);
  }

  service(serviceId: string): FakeService {
    for (const project of this.projects.values()) {
      const found = project.services.get(serviceId);
      if (found) return found;
    }
    throw new Error("Service not found");
  }

  // ---- Changes made in Railway's dashboard, outside InstaticKit ----

  deleteProjectOutside(projectId: string) {
    this.projects.get(projectId)!.deleted = true;
  }

  /** As in Railway: deleting a service leaves its volume in the project, detached. */
  deleteServiceOutside(serviceId: string) {
    for (const project of this.projects.values()) {
      const service = project.services.get(serviceId);
      if (!service) continue;
      project.services.delete(serviceId);
      if (service.volumeId) this.detached.set(project.id, [...(this.detached.get(project.id) ?? []), service]);
    }
  }

  /** As in Railway: a deleted volume stays listed, pending deletion, until its deletion date. */
  deleteVolumeOutside(serviceId: string, deletesAt = new Date(Date.now() + 48 * 3_600_000).toISOString()) {
    for (const service of [...this.allServices()]) if (service.id === serviceId) service.volumeDeletesAt = deletesAt;
  }

  /** Once the deletion date passes, the volume is gone from the listing. */
  purgeVolumeOutside(serviceId: string) {
    for (const service of [...this.allServices()]) {
      if (service.id !== serviceId) continue;
      service.volumeId = null;
      service.volumeMountPath = null;
      service.volumeDeletesAt = null;
    }
  }

  private readonly detached = new Map<string, FakeService[]>();
  private detachedVolumes(projectId: string) {
    return this.detached.get(projectId) ?? [];
  }
  private *allServices() {
    for (const project of this.projects.values()) yield* project.services.values();
    for (const list of this.detached.values()) yield* list;
  }

  /** A project made in Railway's dashboard, not by InstaticKit, with one service plus `others` unrelated ones. */
  createOutside(input: {
    name: string;
    image: string | null;
    variables?: Record<string, string>;
    mountPath?: string | null;
    domain?: string | null;
    sleep?: boolean;
    others?: number;
    /** A Postgres service in the same project, as Instatic's Railway Postgres template makes it. */
    database?: { name?: string; volume?: boolean };
  }) {
    const project: FakeProject = { id: this.id("prj"), name: input.name, environmentId: this.id("env"), services: new Map(), deleted: false };
    this.projects.set(project.id, project);
    const service: FakeService = {
      id: this.id("svc"),
      name: input.name,
      image: input.image,
      healthcheckPath: "/health",
      replicas: 1,
      sleep: input.sleep ?? false,
      variables: { ...(input.variables ?? {}) },
      volumeMountPath: input.mountPath === undefined ? "/app/storage" : input.mountPath,
      volumeId: input.mountPath === null ? null : this.id("vol"),
      volumeDeletesAt: null,
      domain: input.domain === undefined ? `${input.name}-production.up.railway.app` : input.domain,
      volumeData: "outside data",
    };
    project.services.set(service.id, service);
    for (let index = 0; index < (input.others ?? 0); index += 1) {
      const other: FakeService = { ...service, id: this.id("svc"), name: `postgres-${index}`, image: "postgres:16", variables: {}, volumeId: this.id("vol"), volumeMountPath: "/var/lib/postgresql/data", domain: null };
      project.services.set(other.id, other);
    }
    let database: FakeService | null = null;
    if (input.database) {
      database = {
        ...service,
        id: this.id("svc"),
        name: input.database.name ?? "Postgres",
        image: "ghcr.io/railwayapp-templates/postgres-ssl:18",
        variables: { POSTGRES_PASSWORD: "outside-password", POSTGRES_USER: "postgres", POSTGRES_DB: "railway", DATABASE_URL: "postgresql://postgres:${{POSTGRES_PASSWORD}}@${{RAILWAY_PRIVATE_DOMAIN}}:5432/railway" },
        volumeId: input.database.volume === false ? null : this.id("vol"),
        volumeMountPath: input.database.volume === false ? null : "/var/lib/postgresql/data",
        domain: null,
      };
      project.services.set(database.id, database);
      const deployment: FakeDeployment = { id: this.id("dep"), projectId: project.id, serviceId: database.id, image: database.image!, statuses: [], stopped: false };
      this.deployments.set(deployment.id, deployment);
    }
    if (input.image) {
      const deployment: FakeDeployment = { id: this.id("dep"), projectId: project.id, serviceId: service.id, image: input.image, statuses: [], stopped: false };
      this.deployments.set(deployment.id, deployment);
    }
    return { project, service, database };
  }

  /** Adds a custom domain in Railway's dashboard. */
  addDomainOutside(serviceId: string, domain: string, verified = true) {
    this.customDomains.push({ id: this.id("cd"), serviceId, domain, targetPort: 8080, verified, routed: verified });
  }

  /** Mutations sent so far: anything that would change the account (queries only read). */
  mutations() {
    return [...this.mutationCalls];
  }
  private readonly mutationCalls: string[] = [];

  /** Someone stages an unrelated change in Railway's dashboard and leaves it. */
  stageOutside(environmentId: string) {
    this.staged.set(environmentId, { describe: "a variable", apply: () => {} });
  }

  /** The user adds the DNS records Railway asked for. */
  dnsOutside(domain: string) {
    for (const item of this.customDomains) if (item.domain === domain) Object.assign(item, { verified: true, routed: true });
  }

  private domainLimit() {
    return this.customDomainLimit ?? (this.plan === "FREE" ? 0 : 20);
  }

  private volumeInstanceId(volumeId: string) {
    return `vi_${volumeId}`;
  }

  private serviceByVolumeInstance(volumeInstanceId: string) {
    for (const service of this.allServices()) if (service.volumeId && this.volumeInstanceId(service.volumeId) === volumeInstanceId) return service;
    throw new Error("Volume instance not found");
  }

  private startWorkflow() {
    const id = this.id("wf");
    this.workflows.set(id, { polls: 1, error: this.failNextWorkflow });
    this.failNextWorkflow = null;
    return { workflowId: id };
  }

  private rawDomain(item: FakeCustomDomain) {
    return {
      id: item.id,
      domain: item.domain,
      status: {
        verified: item.verified,
        verificationDnsHost: `_railway-verify.${item.domain}`,
        verificationToken: `railway-verify=${item.id}`,
        certificateStatus: item.routed ? "CERTIFICATE_STATUS_TYPE_VALID" : "CERTIFICATE_STATUS_TYPE_VALIDATING_OWNERSHIP",
        dnsRecords: [
          {
            recordType: "DNS_RECORD_TYPE_CNAME",
            fqdn: item.domain,
            hostlabel: item.domain.split(".")[0],
            requiredValue: `${item.id}.up.railway.app`,
            status: item.routed ? "DNS_RECORD_STATUS_PROPAGATED" : "DNS_RECORD_STATUS_REQUIRES_UPDATE",
            purpose: "DNS_RECORD_PURPOSE_TRAFFIC_ROUTE",
          },
        ],
      },
    };
  }

  /** Stops the service's deployment in Railway's dashboard: the status stays, deploymentStopped turns true. */
  stopOutside(serviceId: string) {
    [...this.deployments.values()].filter((deployment) => deployment.serviceId === serviceId).at(-1)!.stopped = true;
  }

  crashLatestDeployment(serviceId: string) {
    const latest = [...this.deployments.values()].filter((deployment) => deployment.serviceId === serviceId).at(-1)!;
    latest.statuses = ["CRASHED"];
  }

  private projectOf(serviceId: string) {
    return [...this.projects.values()].find((project) => project.services.has(serviceId));
  }

  /** Variables as the running service sees them: `${{Service.VAR}}`, `${{VAR}}` and Railway's own values resolved. */
  private rendered(serviceId: string): Record<string, string> {
    const project = this.projectOf(serviceId);
    const own = this.service(serviceId);
    const builtIn = (service: FakeService): Record<string, string> => ({
      RAILWAY_PRIVATE_DOMAIN: `${service.name.toLowerCase().replace(/[^a-z0-9-]+/g, "-")}.railway.internal`,
      ...(service.domain ? { RAILWAY_PUBLIC_DOMAIN: service.domain } : {}),
    });
    const resolve = (service: FakeService, value: string, depth: number): string =>
      depth > 4
        ? value
        : value.replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (whole, expression: string) => {
            const [first, second] = expression.split(".");
            if (second !== undefined) {
              const other = [...(project?.services.values() ?? [])].find((candidate) => candidate.name === first);
              const raw = other ? (other.variables[second] ?? builtIn(other)[second]) : undefined;
              return raw === undefined ? "" : resolve(other!, raw, depth + 1);
            }
            const raw = service.variables[first!] ?? builtIn(service)[first!];
            return raw === undefined ? whole : resolve(service, raw, depth + 1);
          });
    return Object.fromEntries(Object.entries(own.variables).map(([key, value]) => [key, resolve(own, value, 0)]));
  }

  /** A Postgres site's database answers when its latest deployment runs. */
  private databaseUp(service: FakeService) {
    const name = /^\$\{\{\s*([^.}]+?)\s*\.DATABASE_URL\s*\}\}$/.exec(service.variables.DATABASE_URL ?? "")?.[1];
    if (!name) return true;
    const database = [...(this.projectOf(service.id)?.services.values() ?? [])].find((candidate) => candidate.name === name);
    if (!database) return false;
    const latest = [...this.deployments.values()].filter((deployment) => deployment.serviceId === database.id).at(-1);
    return Boolean(latest && !latest.stopped && latest.statuses.length === 0);
  }

  /** The site behind a Railway domain answers when its latest deployment succeeded and runs (and its database, if it has one). */
  siteFetch = async (url: string): Promise<Response> => {
    const host = new URL(url).hostname;
    for (const project of this.liveProjects()) {
      for (const service of project.services.values()) {
        const custom = this.customDomains.some((item) => item.serviceId === service.id && item.domain === host && item.routed);
        if (service.domain !== host && !custom) continue;
        const latest = [...this.deployments.values()].filter((deployment) => deployment.serviceId === service.id).at(-1);
        const ok = latest && !latest.stopped && latest.statuses.length === 0 && this.databaseUp(service);
        return new Response(ok ? "ok" : "Application failed to respond", { status: ok ? 200 : 502 });
      }
    }
    return new Response("Not found", { status: 404 });
  };

  fetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const auth = new Headers(init?.headers).get("authorization");
    const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, any> };
    const operation = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "anonymous";
    this.calls.push(operation);
    if (/^\s*mutation\b/.test(query)) this.mutationCalls.push(operation);
    if (auth !== `Bearer ${this.token}`) return json({ errors: [{ message: "Not Authorized" }] });
    try {
      return json({ data: this.handle(operation, variables) });
    } catch (error) {
      return json({ errors: [{ message: error instanceof Error ? error.message : String(error) }] });
    }
  };

  private handle(operation: string, v: Record<string, any>): unknown {
    switch (operation) {
      case "RailwayTokenWorkspaces":
        return { apiToken: { workspaces: [this.workspace] } };
      case "RailwayWorkspace":
        return {
          workspace: {
            plan: this.plan,
            projectCount: this.liveProjects().length,
            subscriptionPlanLimit: {
              projects: this.projectLimit,
              volumes: { maxSizeMB: 500, maxBackupsCount: this.plan === "FREE" ? 0 : 10 },
              networking: { customDomains: this.domainLimit() },
              containers: { memoryBytes: 512_000_000 },
            },
          },
        };
      case "RailwayProject": {
        const project = this.projects.get(v.id);
        if (!project || project.deleted) throw new Error("Project not found");
        const services = [...project.services.values()];
        return {
          project: {
            services: { edges: services.map((service) => ({ node: { id: service.id } })) },
            volumes: { edges: this.volumeEdges(project) },
          },
        };
      }
      case "RailwayExistingServices":
        return {
          projects: {
            edges: this.liveProjects().map((project) => ({
              node: {
                id: project.id,
                name: project.name,
                services: { edges: [...project.services.values()].map((service) => ({ node: { id: service.id } })) },
                volumes: {
                  edges: [...project.services.values()]
                    .filter((service) => service.volumeId)
                    .map((service) => ({
                      node: {
                        id: service.volumeId!,
                        volumeInstances: {
                          edges: [{ node: { id: this.volumeInstanceId(service.volumeId!), serviceId: service.id, environmentId: project.environmentId, mountPath: service.volumeMountPath, isPendingDeletion: Boolean(service.volumeDeletesAt) } }],
                        },
                      },
                    })),
                },
                environments: {
                  edges: [
                    {
                      node: {
                        id: project.environmentId,
                        name: "production",
                        serviceInstances: {
                          edges: [...project.services.values()].map((service) => ({
                            node: {
                              serviceId: service.id,
                              serviceName: service.name,
                              sleepApplication: service.sleep,
                              source: service.image ? { image: service.image } : null,
                              domains: {
                                serviceDomains: service.domain ? [{ domain: service.domain }] : [],
                                customDomains: this.customDomains.filter((item) => item.serviceId === service.id).map((item) => ({ domain: item.domain, status: { verified: item.verified } })),
                              },
                            },
                          })),
                        },
                      },
                    },
                  ],
                },
              },
            })),
          },
        };
      case "RailwayServiceVariables":
        return { variables: this.rendered(v.serviceId) };
      case "RailwayRawServiceVariables":
        return { variables: { ...this.service(v.serviceId).variables } };
      case "RailwayServiceDelete": {
        for (const project of this.projects.values()) project.services.delete(v.id);
        return { serviceDelete: true };
      }
      case "RailwayVolumeDelete": {
        for (const service of this.allServices()) if (service.volumeId === v.id) Object.assign(service, { volumeId: null, volumeMountPath: null });
        this.deletedVolumes.push(v.id);
        return { volumeDelete: true };
      }
      case "RailwayVolumeInstances": {
        const project = this.mustProject(v.id);
        return { project: { volumes: { edges: this.volumeEdges(project) } } };
      }
      case "RailwayBackups": {
        const service = this.serviceByVolumeInstance(v.id);
        return {
          volumeInstanceBackupList: (this.backups.get(service.volumeId!) ?? []).map((backup) => ({
            id: backup.id,
            name: backup.name,
            createdAt: backup.createdAt,
            expiresAt: null,
            usedMB: 12,
            scheduleId: backup.scheduleId,
          })),
        };
      }
      case "RailwayBackupSchedules": {
        const service = this.serviceByVolumeInstance(v.id);
        return { volumeInstanceBackupScheduleList: (this.schedules.get(service.volumeId!) ?? []).map((kind) => ({ kind })) };
      }
      case "RailwayBackupSchedulesUpdate": {
        if (this.plan === "FREE") throw new Error("Volume backups are not available on your plan");
        const service = this.serviceByVolumeInstance(v.id);
        this.schedules.set(service.volumeId!, [...v.kinds]);
        return { volumeInstanceBackupScheduleUpdate: true };
      }
      case "RailwayBackupCreate": {
        if (this.plan === "FREE") throw new Error("Volume backups are not available on your plan");
        const service = this.serviceByVolumeInstance(v.id);
        const list = this.backups.get(service.volumeId!) ?? [];
        if (list.length >= 10) throw new Error("Backup limit exceeded for this volume");
        list.push({ id: this.id("bak"), name: v.name ?? null, createdAt: new Date(Date.now() + this.seq).toISOString(), scheduleId: null, data: service.volumeData });
        this.backups.set(service.volumeId!, list);
        return { volumeInstanceBackupCreate: this.startWorkflow() };
      }
      case "RailwayBackupDelete": {
        const service = this.serviceByVolumeInstance(v.id);
        const list = this.backups.get(service.volumeId!) ?? [];
        if (!list.some((backup) => backup.id === v.backupId)) throw new Error("Backup not found");
        this.backups.set(service.volumeId!, list.filter((backup) => backup.id !== v.backupId));
        return { volumeInstanceBackupDelete: this.startWorkflow() };
      }
      case "RailwayBackupRestore": {
        const service = this.serviceByVolumeInstance(v.id);
        const list = this.backups.get(service.volumeId!) ?? [];
        const index = list.findIndex((backup) => backup.id === v.backupId);
        if (index < 0) throw new Error("Backup not found");
        const project = [...this.projects.values()].find((candidate) => candidate.services.has(service.id))!;
        const backup = list[index]!;
        // As in Railway's dashboard: the restore is staged; a deploy applies it.
        this.staged.set(project.environmentId, {
          describe: "a restored volume",
          apply: () => {
            this.retiredVolumes.push({ projectId: project.id, volumeId: service.volumeId!, data: service.volumeData });
            const restored = this.id("vol");
            this.backups.set(restored, list.slice(0, index + 1));
            service.volumeId = restored;
            service.volumeData = backup.data;
          },
        });
        return { volumeInstanceBackupRestore: this.startWorkflow() };
      }
      case "RailwayWorkflowStatus": {
        const workflow = this.workflows.get(v.id);
        if (!workflow) return { workflowStatus: { status: "NotFound", error: null } };
        if (workflow.polls > 0) {
          workflow.polls -= 1;
          return { workflowStatus: { status: "Running", error: null } };
        }
        return { workflowStatus: workflow.error ? { status: "Error", error: workflow.error } : { status: "Complete", error: null } };
      }
      case "RailwayStagedChanges": {
        const staged = this.staged.get(v.id);
        return { environmentStagedChanges: { status: "STAGED", patch: staged ? { services: { change: staged.describe } } : { services: {} } } };
      }
      case "RailwayCommitStaged": {
        const staged = this.staged.get(v.id);
        if (!staged) throw new Error("No staged changes");
        this.staged.delete(v.id);
        staged.apply();
        // Committing deploys the affected service, as Railway does.
        const project = this.liveProjects().find((candidate) => candidate.environmentId === v.id)!;
        for (const service of project.services.values()) {
          if (!service.image) continue;
          const deployment: FakeDeployment = { id: this.id("dep"), projectId: project.id, serviceId: service.id, image: service.image, statuses: [...this.deployOutcome], stopped: false };
          this.deployments.set(deployment.id, deployment);
        }
        return { environmentPatchCommitStaged: "patch_1" };
      }
      case "RailwayDomains":
        return { domains: { customDomains: this.customDomains.filter((item) => item.serviceId === v.serviceId).map((item) => this.rawDomain(item)) } };
      case "RailwayCustomDomainCreate": {
        const { serviceId, domain, targetPort } = v.input;
        if (this.customDomains.filter((item) => item.serviceId === serviceId).length >= this.domainLimit()) {
          throw new Error("Custom domain limit exceeded for this plan");
        }
        if (this.customDomains.some((item) => item.domain === domain)) throw new Error("Domain is already in use");
        const item: FakeCustomDomain = { id: this.id("cd"), serviceId, domain, targetPort: targetPort ?? null, verified: false, routed: false };
        this.customDomains.push(item);
        return { customDomainCreate: this.rawDomain(item) };
      }
      case "RailwayCustomDomainDelete": {
        const index = this.customDomains.findIndex((item) => item.id === v.id);
        if (index < 0) throw new Error("Custom domain not found");
        this.customDomains.splice(index, 1);
        return { customDomainDelete: true };
      }
      case "RailwayProjects":
        return {
          projects: {
            edges: this.liveProjects().map((project) => ({
              node: { id: project.id, name: project.name, environments: { edges: [{ node: { id: project.environmentId } }] } },
            })),
          },
        };
      case "RailwayProjectCreate": {
        // Railway's real rule and message.
        if (!v.input.name || v.input.name.length > 32) throw new Error("Project names must be between 1 and 32 characters.");
        if (this.projectLimit > 0 && this.liveProjects().length >= this.projectLimit) {
          throw new Error("Free plan resource provision limit exceeded. Please upgrade to provision more resources!");
        }
        if (this.projectRateLimitMs > 0 && Date.now() - this.lastProjectAt < this.projectRateLimitMs) {
          throw new Error("You are creating projects too quickly. This workspace allows 1 project per 30 seconds. Try again shortly.");
        }
        this.lastProjectAt = Date.now();
        const project: FakeProject = { id: this.id("prj"), name: v.input.name, environmentId: this.id("env"), services: new Map(), deleted: false };
        this.projects.set(project.id, project);
        return { projectCreate: { id: project.id, environments: { edges: [{ node: { id: project.environmentId, name: "production" } }] } } };
      }
      case "RailwayServiceCreate": {
        const project = this.mustProject(v.input.projectId);
        const service: FakeService = { id: this.id("svc"), name: v.input.name, image: null, healthcheckPath: null, replicas: null, sleep: null, variables: {}, volumeMountPath: null, volumeId: null, volumeDeletesAt: null, domain: null, volumeData: "" };
        project.services.set(service.id, service);
        return { serviceCreate: { id: service.id } };
      }
      case "RailwayVolumeCreate": {
        const service = this.service(v.input.serviceId);
        service.volumeMountPath = v.input.mountPath;
        service.volumeId = this.id("vol");
        service.volumeData = "fresh";
        return { volumeCreate: { id: service.volumeId } };
      }
      case "RailwayServiceDomainCreate": {
        const service = this.service(v.input.serviceId);
        service.domain = `${service.name}-production-${this.seq.toString(16).padStart(8, "0")}.up.railway.app`;
        return { serviceDomainCreate: { domain: service.domain } };
      }
      case "RailwayVariablesUpsert": {
        if (v.input.skipDeploys !== true) throw new Error("expected skipDeploys");
        Object.assign(this.service(v.input.serviceId).variables, v.input.variables);
        return { variableCollectionUpsert: true };
      }
      case "RailwayServiceUpdate": {
        // The live rule: on FREE, every update must keep services sleeping.
        if (this.plan === "FREE" && v.input.sleepApplication !== true) {
          throw new Error('Free plan services must have "sleepApplication" set to "true" unless they have a cron schedule.');
        }
        const service = this.service(v.serviceId);
        if (v.input.source?.image) service.image = v.input.source.image;
        if (v.input.healthcheckPath) service.healthcheckPath = v.input.healthcheckPath;
        if (v.input.numReplicas !== undefined) service.replicas = v.input.numReplicas;
        service.sleep = v.input.sleepApplication;
        return { serviceInstanceUpdate: true };
      }
      case "RailwayDeploy": {
        const service = this.service(v.serviceId);
        if (!service.image) throw new Error("Service has no source");
        const project = [...this.projects.values()].find((candidate) => candidate.services.has(service.id))!;
        const deployment: FakeDeployment = { id: this.id("dep"), projectId: project.id, serviceId: service.id, image: service.image, statuses: [...this.deployOutcome], stopped: false };
        this.deployments.set(deployment.id, deployment);
        if (this.supersedeNextDeploy) {
          this.supersedeNextDeploy = false;
          deployment.statuses = ["INITIALIZING", "REMOVED"];
          const newer: FakeDeployment = { ...deployment, id: this.id("dep"), statuses: [...this.deployOutcome] };
          this.deployments.set(newer.id, newer);
        }
        return { serviceInstanceDeployV2: deployment.id };
      }
      case "RailwayDeployment": {
        const deployment = this.mustDeployment(v.id);
        return { deployment: { status: this.advance(deployment) } };
      }
      case "RailwayLatestDeployment": {
        const latest = [...this.deployments.values()].filter((deployment) => deployment.serviceId === v.input.serviceId).at(-1);
        return { deployments: { edges: latest ? [{ node: { id: latest.id, status: this.current(latest), deploymentStopped: latest.stopped } }] : [] } };
      }
      case "RailwayDeploymentRestart":
        this.mustDeployment(v.id).stopped = false;
        return { deploymentRestart: true };
      case "RailwayDeploymentStop":
        this.mustDeployment(v.id).stopped = true;
        return { deploymentStop: true };
      case "RailwayProjectDelete":
        this.mustProject(v.id).deleted = true;
        return { projectDelete: true };
      case "RailwayDeploymentLogs":
        this.mustDeployment(v.id);
        return { deploymentLogs: [{ timestamp: "2026-11-13T10:00:00.000Z", message: "Instatic listening on 8080", severity: "info" }] };
      default:
        throw new Error(`FakeRailway does not handle ${operation}`);
    }
  }

  private volumeEdges(project: FakeProject) {
    const services = [...project.services.values()];
    const live = [...services, ...this.detachedVolumes(project.id)]
      .filter((service) => service.volumeId)
      .map((service) => ({
        node: {
          id: service.volumeId!,
          volumeInstances: {
            edges: [
              {
                node: {
                  id: this.volumeInstanceId(service.volumeId!),
                  serviceId: project.services.has(service.id) ? service.id : null,
                  isPendingDeletion: Boolean(service.volumeDeletesAt),
                  deletedAt: service.volumeDeletesAt,
                },
              },
            ],
          },
        },
      }));
    const retired = this.retiredVolumes
      .filter((volume) => volume.projectId === project.id)
      .map((volume) => ({ node: { id: volume.volumeId, volumeInstances: { edges: [{ node: { id: this.volumeInstanceId(volume.volumeId), serviceId: null, isPendingDeletion: false, deletedAt: null } }] } } }));
    return [...live, ...retired];
  }

  private current(deployment: FakeDeployment): RailwayDeploymentStatus {
    // As on Railway, a stopped deployment keeps its status; only deploymentStopped says so.
    return deployment.statuses[0] ?? "SUCCESS";
  }

  /** Each status query moves a deployment one step on; the last status sticks. */
  private advance(deployment: FakeDeployment): RailwayDeploymentStatus {
    if (deployment.stopped) return "REMOVED";
    if (deployment.statuses.length > 1) return deployment.statuses.shift()!;
    const last = deployment.statuses[0] ?? "SUCCESS";
    deployment.statuses = last === "SUCCESS" ? [] : [last];
    return last;
  }

  private mustProject(id: string) {
    const project = this.projects.get(id);
    if (!project || project.deleted) throw new Error("Project not found");
    return project;
  }

  private mustDeployment(id: string) {
    const deployment = this.deployments.get(id);
    if (!deployment) throw new Error("Deployment not found");
    return deployment;
  }
}

function json(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}
