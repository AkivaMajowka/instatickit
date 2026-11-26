import { ProviderError } from "./types";

/**
 * Render's REST API with an API key (design: feasibility doc §23). A key
 * reaches every workspace ("owner") the account belongs to; callers bind each
 * connection to one owner and only touch services they created.
 */

export const RENDER_ENDPOINT = "https://api.render.com/v1";

export type RenderOwner = { id: string; name: string; type: string };

export type RenderDeployStatus =
  | "created"
  | "queued"
  | "build_in_progress"
  | "update_in_progress"
  | "pre_deploy_in_progress"
  | "live"
  | "deactivated"
  | "build_failed"
  | "update_failed"
  | "pre_deploy_failed"
  | "canceled";

/** A deploy is over when it reaches one of these. */
export const RENDER_SETTLED: ReadonlySet<string> = new Set(["live", "deactivated", "build_failed", "update_failed", "pre_deploy_failed", "canceled"]);

export type RenderService = {
  id: string;
  name: string;
  url: string;
  suspended: boolean;
  diskId: string | null;
  imagePath: string | null;
};

export type RenderLogLine = { timestamp: string; message: string };

/** One of Render's daily disk snapshots, kept for seven days. */
export type RenderSnapshot = { key: string; createdAt: string };

export type RenderDomain = { name: string; verified: boolean; type: "apex" | "subdomain"; redirectFor: string | null };

export type CreateRenderService = {
  ownerId: string;
  name: string;
  imagePath: string;
  env: Record<string, string>;
  plan: string;
  region: string;
  healthCheckPath: string;
  disk: { name: string; mountPath: string; sizeGB: number };
};

export class RenderClient {
  private readonly fetch: typeof fetch;
  private readonly endpoint: string;

  constructor(
    private readonly apiKey: string,
    options: { fetch?: typeof fetch; endpoint?: string } = {},
  ) {
    this.fetch = options.fetch ?? fetch;
    this.endpoint = options.endpoint ?? RENDER_ENDPOINT;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await this.fetch(`${this.endpoint}${path}`, {
        method,
        headers: { accept: "application/json", authorization: `Bearer ${this.apiKey}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new ProviderError("render", "transient", `Could not reach Render: ${error instanceof Error ? error.message : String(error)}`);
    }
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    if (response.ok) return parsed as T;
    const message = typeof parsed === "object" && parsed && "message" in parsed ? String((parsed as { message: unknown }).message) : `Render returned ${response.status}`;
    if (response.status === 401 || response.status === 403) throw new ProviderError("render", "auth_failed", `Render rejected the API key: ${message}`);
    if (response.status === 404) throw new ProviderError("render", "not_found", message);
    if (response.status === 429) throw new ProviderError("render", "rate_limited", message);
    if (response.status === 402) throw new ProviderError("render", "conflict", `Render requires billing for this: ${message}`);
    if (response.status === 409) throw new ProviderError("render", "conflict", message);
    if (response.status >= 500) throw new ProviderError("render", "transient", message);
    throw new ProviderError("render", "invalid_request", message);
  }

  /** The workspaces this key reaches. Also the check that the key works. */
  async owners(): Promise<RenderOwner[]> {
    const rows = await this.request<{ owner: { id: string; name: string; type: string } }[]>("GET", "/owners?limit=100");
    return rows.map(({ owner }) => ({ id: owner.id, name: owner.name, type: owner.type }));
  }

  private toService(raw: any): RenderService {
    return {
      id: raw.id,
      name: raw.name,
      url: raw.serviceDetails?.url ?? `https://${raw.slug ?? raw.name}.onrender.com`,
      suspended: raw.suspended === "suspended",
      diskId: raw.serviceDetails?.disk?.id ?? null,
      imagePath: raw.image?.imagePath ?? raw.imagePath ?? null,
    };
  }

  /** A service by its exact name in one workspace, so a retried creation finds what an earlier attempt made. */
  async findService(ownerId: string, name: string): Promise<RenderService | null> {
    const rows = await this.request<{ service: any }[]>("GET", `/services?ownerId=${encodeURIComponent(ownerId)}&name=${encodeURIComponent(name)}&limit=20`);
    const found = rows.map((row) => row.service).find((service) => service.name === name);
    return found ? this.toService(found) : null;
  }

  async getService(serviceId: string): Promise<RenderService | null> {
    try {
      return this.toService(await this.request<any>("GET", `/services/${encodeURIComponent(serviceId)}`));
    } catch (error) {
      if (error instanceof ProviderError && error.kind === "not_found") return null;
      throw error;
    }
  }

  /** Creates the service; Render starts its first deploy by itself. */
  async createService(input: CreateRenderService): Promise<RenderService> {
    const created = await this.request<{ service: any }>("POST", "/services", {
      type: "web_service",
      name: input.name,
      ownerId: input.ownerId,
      autoDeploy: "no",
      image: { ownerId: input.ownerId, imagePath: input.imagePath },
      envVars: Object.entries(input.env).map(([key, value]) => ({ key, value })),
      serviceDetails: {
        runtime: "image",
        plan: input.plan,
        region: input.region,
        numInstances: 1,
        healthCheckPath: input.healthCheckPath,
        disk: input.disk,
      },
    });
    return this.toService(created.service);
  }

  async setImage(serviceId: string, ownerId: string, imagePath: string): Promise<void> {
    await this.request("PATCH", `/services/${encodeURIComponent(serviceId)}`, { image: { ownerId, imagePath } });
  }

  /** Starts a deploy of the service's current settings; returns its ID. */
  async deploy(serviceId: string): Promise<string> {
    const deploy = await this.request<{ id: string }>("POST", `/services/${encodeURIComponent(serviceId)}/deploys`, {});
    return deploy.id;
  }

  async latestDeploy(serviceId: string): Promise<{ id: string; status: string } | null> {
    const rows = await this.request<{ deploy: { id: string; status: string } }[]>("GET", `/services/${encodeURIComponent(serviceId)}/deploys?limit=1`);
    return rows[0]?.deploy ?? null;
  }

  async restart(serviceId: string): Promise<void> {
    await this.request("POST", `/services/${encodeURIComponent(serviceId)}/restart`);
  }

  async suspend(serviceId: string): Promise<void> {
    await this.request("POST", `/services/${encodeURIComponent(serviceId)}/suspend`);
  }

  async resume(serviceId: string): Promise<void> {
    await this.request("POST", `/services/${encodeURIComponent(serviceId)}/resume`);
  }

  async deleteService(serviceId: string): Promise<void> {
    await this.request("DELETE", `/services/${encodeURIComponent(serviceId)}`);
  }

  /** Render's snapshots of a disk, newest first. */
  async listSnapshots(diskId: string): Promise<RenderSnapshot[]> {
    const rows = await this.request<{ snapshotKey: string; createdAt: string }[]>("GET", `/disks/${encodeURIComponent(diskId)}/snapshots`);
    return rows.map((row) => ({ key: row.snapshotKey, createdAt: row.createdAt })).sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  /**
   * When Render finished restoring a snapshot onto a service's disk, from the service's events
   * (`disk_snapshot_restored`). A restore makes no deploy: Render restarts the service on the
   * restored disk by itself. Null until the event appears.
   */
  async snapshotRestoredAt(serviceId: string, snapshotCreatedAt: string, since: Date): Promise<string | null> {
    const rows = await this.request<{ event: { type: string; timestamp: string; details?: { snapshotCreatedAt?: string } } }[]>(
      "GET",
      `/services/${encodeURIComponent(serviceId)}/events?limit=20`,
    );
    const wanted = Date.parse(snapshotCreatedAt);
    const event = rows
      .map((row) => row.event)
      .find((item) => item.type === "disk_snapshot_restored" && Date.parse(item.details?.snapshotCreatedAt ?? "") === wanted && Date.parse(item.timestamp) >= since.getTime() - 60_000);
    return event?.timestamp ?? null;
  }

  async restoreSnapshot(diskId: string, snapshotKey: string): Promise<void> {
    await this.request("POST", `/disks/${encodeURIComponent(diskId)}/snapshots/restore`, { snapshotKey });
  }

  private toDomain(raw: any): RenderDomain {
    return { name: raw.name, verified: raw.verificationStatus === "verified", type: raw.domainType, redirectFor: raw.redirectForName || null };
  }

  /** Adds a custom domain. Render also adds the www/apex counterpart as a redirect. */
  async addCustomDomain(serviceId: string, name: string): Promise<RenderDomain[]> {
    const rows = await this.request<any[]>("POST", `/services/${encodeURIComponent(serviceId)}/custom-domains`, { name });
    return rows.map((row) => this.toDomain(row));
  }

  async getCustomDomain(serviceId: string, name: string): Promise<RenderDomain | null> {
    try {
      return this.toDomain(await this.request<any>("GET", `/services/${encodeURIComponent(serviceId)}/custom-domains/${encodeURIComponent(name)}`));
    } catch (error) {
      if (error instanceof ProviderError && error.kind === "not_found") return null;
      throw error;
    }
  }

  /** Asks Render to check the domain's DNS now; returns whether it is verified. */
  async verifyCustomDomain(serviceId: string, name: string): Promise<boolean> {
    await this.request("POST", `/services/${encodeURIComponent(serviceId)}/custom-domains/${encodeURIComponent(name)}/verify`);
    return (await this.getCustomDomain(serviceId, name))?.verified ?? false;
  }

  async deleteCustomDomain(serviceId: string, name: string): Promise<void> {
    try {
      await this.request("DELETE", `/services/${encodeURIComponent(serviceId)}/custom-domains/${encodeURIComponent(name)}`);
    } catch (error) {
      if (!(error instanceof ProviderError && error.kind === "not_found")) throw error;
    }
  }

  /** Sets one variable without touching the others. Takes effect on the next deploy. */
  async setEnvVar(serviceId: string, key: string, value: string): Promise<void> {
    await this.request("PUT", `/services/${encodeURIComponent(serviceId)}/env-vars/${encodeURIComponent(key)}`, { value });
  }

  async deleteEnvVar(serviceId: string, key: string): Promise<void> {
    try {
      await this.request("DELETE", `/services/${encodeURIComponent(serviceId)}/env-vars/${encodeURIComponent(key)}`);
    } catch (error) {
      if (!(error instanceof ProviderError && error.kind === "not_found")) throw error;
    }
  }

  // ---- Existing sites, to bring into InstaticKit (feasibility doc §30) ----

  /** Every web service in one workspace, with its image. Read-only. */
  async listServices(ownerId: string): Promise<RenderService[]> {
    const found: RenderService[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const rows = await this.request<{ service: any; cursor: string }[]>(
        "GET",
        `/services?ownerId=${encodeURIComponent(ownerId)}&type=web_service&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      );
      found.push(...rows.map((row) => this.toService(row.service)));
      if (rows.length < 100) break;
      cursor = rows.at(-1)!.cursor;
    }
    return found;
  }

  /** The service's own variables (not those from linked environment groups). */
  async envVars(serviceId: string): Promise<Record<string, string>> {
    const rows = await this.request<{ envVar: { key: string; value: string } }[]>("GET", `/services/${encodeURIComponent(serviceId)}/env-vars?limit=100`);
    return Object.fromEntries(rows.map((row) => [row.envVar.key, row.envVar.value]));
  }

  async disk(diskId: string): Promise<{ id: string; mountPath: string; sizeGB: number }> {
    const disk = await this.request<{ id: string; mountPath: string; sizeGB: number }>("GET", `/disks/${encodeURIComponent(diskId)}`);
    return { id: disk.id, mountPath: disk.mountPath, sizeGB: disk.sizeGB };
  }

  async listCustomDomains(serviceId: string): Promise<RenderDomain[]> {
    const rows = await this.request<{ customDomain: any }[]>("GET", `/services/${encodeURIComponent(serviceId)}/custom-domains?limit=100`);
    return rows.map((row) => this.toDomain(row.customDomain));
  }

  async logs(ownerId: string, serviceId: string, limit = 200): Promise<RenderLogLine[]> {
    const page = await this.request<{ logs?: { timestamp: string; message: string }[] }>(
      "GET",
      `/logs?ownerId=${encodeURIComponent(ownerId)}&resource=${encodeURIComponent(serviceId)}&limit=${limit}&direction=backward`,
    );
    return (page.logs ?? []).map((line) => ({ timestamp: line.timestamp, message: line.message })).reverse();
  }
}
