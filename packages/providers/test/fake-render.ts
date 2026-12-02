/**
 * An in-memory stand-in for the parts of Render's REST API InstaticKit uses, with
 * the behaviour the live spike showed: creating a service starts its first
 * deploy, a deploy moves through statuses to `live`, deleting a service deletes
 * its disk, and keys see only their own workspaces. Use `fetch` as the client's
 * fetch and `siteFetch` for the service's public address.
 */

type FakeService = {
  id: string;
  ownerId: string;
  name: string;
  imagePath: string;
  env: Record<string, string>;
  plan: string;
  healthCheckPath: string;
  disk: { id: string; name: string; mountPath: string; sizeGB: number } | null;
  suspended: boolean;
  deleted: boolean;
};

type FakeDeploy = { id: string; serviceId: string; statuses: string[]; imagePath: string };
type FakeDomain = { name: string; serviceId: string; type: "apex" | "subdomain"; redirectFor: string | null; verified: boolean };

export class FakeRender {
  apiKey = "rnd_test_key";
  owners: { id: string; name: string; type: string }[] = [{ id: "tea_test", name: "Test team", type: "team" }];
  /** How the next deploys go; each status is returned by one status read. */
  deployOutcome = ["created", "update_in_progress", "live"];
  /** The first request after a deploy goes live gets Render's 502, as seen once live. */
  early502 = false;
  readonly services = new Map<string, FakeService>();
  readonly deploys = new Map<string, FakeDeploy>();
  readonly calls: string[] = [];
  /** Snapshots per disk, as Render's daily job would make them. */
  readonly snapshots = new Map<string, { ref: string; snapshotKey: string; createdAt: string; content: string }[]>();
  /** What each disk holds, so a restore can be checked. */
  readonly diskContent = new Map<string, string>();
  readonly restores: { diskId: string; snapshotKey: string }[] = [];
  /** Service events, oldest first (Render lists them newest first). */
  readonly events: { serviceId: string; type: string; timestamp: string; details: Record<string, unknown> }[] = [];
  readonly domains = new Map<string, FakeDomain>();
  /** Hostnames whose DNS points at Render, so verification passes. */
  readonly dnsReady = new Set<string>();
  /** Render refuses the next restore, as when the snapshot expired after it was listed. */
  refuseRestore = false;
  private seq = 0;
  private pending502 = new Set<string>();

  private id(prefix: string) {
    this.seq += 1;
    return `${prefix}-${this.seq.toString(36).padStart(6, "0")}`;
  }

  liveServices() {
    return [...this.services.values()].filter((service) => !service.deleted);
  }

  private url(service: FakeService) {
    return `https://${service.name}.onrender.com`;
  }

  private json(service: FakeService) {
    return {
      id: service.id,
      name: service.name,
      ownerId: service.ownerId,
      suspended: service.suspended ? "suspended" : "not_suspended",
      image: { imagePath: service.imagePath },
      serviceDetails: { url: this.url(service), plan: service.plan, healthCheckPath: service.healthCheckPath, numInstances: 1, disk: service.disk },
    };
  }

  private startDeploy(service: FakeService) {
    const deploy: FakeDeploy = { id: this.id("dep"), serviceId: service.id, statuses: [...this.deployOutcome], imagePath: service.imagePath };
    this.deploys.set(deploy.id, deploy);
    return deploy;
  }

  private latest(serviceId: string) {
    return [...this.deploys.values()].filter((deploy) => deploy.serviceId === serviceId).at(-1);
  }

  /** Each status read moves a deploy one step on; the last status sticks. */
  private advance(deploy: FakeDeploy) {
    if (deploy.statuses.length > 1) return deploy.statuses.shift()!;
    const status = deploy.statuses[0] ?? "live";
    if (status === "live" && this.early502) this.pending502.add(deploy.serviceId);
    return status;
  }

  /**
   * Like Render's keys: an opaque token of about 600 characters, different every time the
   * snapshots are listed (Render encrypts it with a fresh IV each time).
   */
  static snapshotKey(ref: string) {
    return Buffer.from(JSON.stringify({ protected: "x".repeat(200), ref, iv: crypto.randomUUID(), ciphertext: "y".repeat(200) })).toString("base64url");
  }

  private static snapshotRef(key: unknown): string | null {
    try {
      return (JSON.parse(Buffer.from(String(key), "base64url").toString("utf8")) as { ref?: string }).ref ?? null;
    } catch {
      return null;
    }
  }

  /** Render's daily snapshot job, on demand for tests. */
  takeSnapshot(serviceId: string, createdAt = new Date().toISOString()) {
    const disk = this.services.get(serviceId)!.disk!;
    const list = this.snapshots.get(disk.id) ?? [];
    const ref = `${disk.id}#${list.length + 1}`;
    const snapshotKey = FakeRender.snapshotKey(ref);
    const snapshot = { ref, snapshotKey, createdAt, content: this.diskContent.get(disk.id) ?? "" };
    this.snapshots.set(disk.id, [...list, snapshot]);
    return snapshot;
  }

  // ---- Changes made in Render's dashboard, outside InstaticKit ----

  /** A service made in Render's dashboard, not by InstaticKit. */
  createOutside(input: { name: string; imagePath: string; env?: Record<string, string>; mountPath?: string | null; ownerId?: string }) {
    const service: FakeService = {
      id: this.id("srv"),
      ownerId: input.ownerId ?? this.owners[0]!.id,
      name: input.name,
      imagePath: input.imagePath,
      env: { ...(input.env ?? {}) },
      plan: "starter",
      healthCheckPath: "/health",
      disk: input.mountPath === null ? null : { id: this.id("dsk"), name: "data", mountPath: input.mountPath ?? "/app/storage", sizeGB: 1 },
      suspended: false,
      deleted: false,
    };
    this.services.set(service.id, service);
    const deploy = this.startDeploy(service);
    deploy.statuses = ["live"];
    return service;
  }

  /** A custom domain added in Render's dashboard, with Render's www/apex twin. */
  addDomainOutside(serviceId: string, name: string, verified = true) {
    this.domains.set(name, { name, serviceId, type: name.split(".").length === 2 ? "apex" : "subdomain", redirectFor: null, verified });
    const twin = name.split(".").length === 2 ? `www.${name}` : null;
    if (twin) this.domains.set(twin, { name: twin, serviceId, type: "subdomain", redirectFor: name, verified });
  }

  /** Calls that would change the account. */
  mutations() {
    return this.calls.filter((call) => !call.startsWith("GET "));
  }

  deleteServiceOutside(serviceId: string) {
    this.services.get(serviceId)!.deleted = true;
  }
  suspendOutside(serviceId: string) {
    this.services.get(serviceId)!.suspended = true;
  }
  deleteDiskOutside(serviceId: string) {
    this.services.get(serviceId)!.disk = null;
  }
  failLatestDeploy(serviceId: string) {
    this.latest(serviceId)!.statuses = ["update_failed"];
  }

  /** The site answers when it isn't suspended and its latest deploy is live. */
  siteFetch = async (url: string): Promise<Response> => {
    const host = new URL(url).hostname;
    const service = this.liveServices().find(
      (candidate) => `${candidate.name}.onrender.com` === host || [...this.domains.values()].some((domain) => domain.name === host && domain.serviceId === candidate.id),
    );
    if (!service) return new Response("Not Found", { status: 404 });
    if (this.pending502.delete(service.id)) return new Response("Bad Gateway", { status: 502 });
    const deploy = this.latest(service.id);
    const live = !service.suspended && deploy && (deploy.statuses.length === 0 || deploy.statuses[0] === "live");
    // A custom domain answers only once Render verified it (and issued its certificate).
    if (!host.endsWith(".onrender.com")) {
      const domain = this.domains.get(host);
      if (!domain?.verified) return new Response("Not Found", { status: 404 });
    }
    return new Response(live ? "ok" : "Service Unavailable", { status: live ? 200 : 503 });
  };

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = url.pathname.replace(/^\/v1/, "");
    this.calls.push(`${method} ${path}`);
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${this.apiKey}`) return reply(401, { message: "Unauthorized" });
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const serviceMatch = /^\/services\/([^/]+)(\/.*)?$/.exec(path);

    if (method === "GET" && path === "/owners") return reply(200, this.owners.map((owner) => ({ owner, cursor: owner.id })));
    if (method === "GET" && path === "/services") {
      const ownerId = url.searchParams.get("ownerId");
      const name = url.searchParams.get("name");
      const rows = this.liveServices().filter((service) => (!ownerId || service.ownerId === ownerId) && (!name || service.name === name));
      return reply(200, rows.map((service) => ({ service: this.json(service), cursor: service.id })));
    }
    if (method === "POST" && path === "/services") {
      if (!body.ownerId) return reply(400, { message: "ownerID is a required field" });
      if (!this.owners.some((owner) => owner.id === body.ownerId)) return reply(403, { message: "Forbidden" });
      if (this.liveServices().some((service) => service.name === body.name && service.ownerId === body.ownerId)) {
        return reply(409, { message: "a service with this name already exists" });
      }
      if (body.serviceDetails.plan === "free" && body.serviceDetails.disk) return reply(400, { message: "disks are not supported on the free instance type" });
      const service: FakeService = {
        id: this.id("srv"),
        ownerId: body.ownerId,
        name: body.name,
        imagePath: body.image.imagePath,
        env: Object.fromEntries((body.envVars as { key: string; value: string }[]).map((entry) => [entry.key, entry.value])),
        plan: body.serviceDetails.plan,
        healthCheckPath: body.serviceDetails.healthCheckPath,
        disk: body.serviceDetails.disk ? { id: this.id("dsk"), ...body.serviceDetails.disk } : null,
        suspended: false,
        deleted: false,
      };
      this.services.set(service.id, service);
      const deploy = this.startDeploy(service);
      return reply(201, { service: this.json(service), deployId: deploy.id });
    }
    const diskOnly = /^\/disks\/([^/]+)$/.exec(path);
    if (method === "GET" && diskOnly) {
      const owner = this.liveServices().find((service) => service.disk?.id === decodeURIComponent(diskOnly[1]!));
      if (!owner?.disk) return reply(404, { message: "disk not found" });
      return reply(200, { ...owner.disk, serviceId: owner.id, createdAt: "2026-11-15T10:00:00.000Z", updatedAt: "2026-11-15T10:00:00.000Z" });
    }
    const eventsMatch = /^\/services\/([^/]+)\/events$/.exec(path);
    if (eventsMatch && method === "GET") {
      const serviceId = decodeURIComponent(eventsMatch[1]!);
      return reply(200, this.events.filter((event) => event.serviceId === serviceId).reverse().map(({ serviceId: _service, ...event }) => ({ event: { ...event, serviceId } })));
    }
    const diskMatch = /^\/disks\/([^/]+)\/snapshots(\/restore)?$/.exec(path);
    if (diskMatch) {
      const diskId = decodeURIComponent(diskMatch[1]!);
      const owner = this.liveServices().find((service) => service.disk?.id === diskId);
      if (!owner) return reply(404, { message: "disk not found" });
      const list = this.snapshots.get(diskId) ?? [];
      if (method === "GET" && !diskMatch[2]) return reply(200, list.map(({ ref, createdAt }) => ({ snapshotKey: FakeRender.snapshotKey(ref), createdAt })));
      if (method === "POST" && diskMatch[2]) {
        const ref = FakeRender.snapshotRef(body.snapshotKey);
        const snapshot = list.find((candidate) => candidate.ref === ref);
        if (!snapshot || this.refuseRestore) return reply(404, { message: "snapshot not found" });
        this.diskContent.set(diskId, snapshot.content);
        this.restores.push({ diskId, snapshotKey: snapshot.snapshotKey });
        // Like Render: no deploy. The service restarts on the restored disk (briefly answering
        // 502) and an event records the restore.
        this.pending502.add(owner.id);
        this.events.push({ serviceId: owner.id, type: "disk_snapshot_restored", timestamp: new Date().toISOString(), details: { diskId, snapshotCreatedAt: snapshot.createdAt } });
        return reply(200, null);
      }
    }
    if (method === "GET" && path === "/logs") {
      return reply(200, { logs: [{ timestamp: "2026-11-15T10:00:00.000Z", message: "[server] Listening on http://localhost:10000" }], hasMore: false });
    }

    if (serviceMatch) {
      const service = this.services.get(decodeURIComponent(serviceMatch[1]!));
      if (!service || service.deleted) return reply(404, { message: "Not Found" });
      const rest = serviceMatch[2] ?? "";
      if (method === "GET" && rest === "") return reply(200, this.json(service));
      if (method === "PATCH" && rest === "") {
        if (body.image?.imagePath) service.imagePath = body.image.imagePath;
        return reply(200, this.json(service));
      }
      if (method === "DELETE" && rest === "") {
        service.deleted = true;
        service.disk = null;
        return reply(204, null);
      }
      if (method === "POST" && rest === "/deploys") return reply(201, { id: this.startDeploy(service).id, status: "created" });
      if (method === "GET" && rest === "/deploys") {
        const deploy = this.latest(service.id);
        return reply(200, deploy ? [{ deploy: { id: deploy.id, status: this.advance(deploy) }, cursor: deploy.id }] : []);
      }
      if (method === "POST" && rest === "/restart") return reply(200, null);
      if (method === "GET" && rest === "/env-vars") return reply(200, Object.entries(service.env).map(([key, value]) => ({ envVar: { key, value }, cursor: key })));
      const envMatch = /^\/env-vars\/([^/]+)$/.exec(rest);
      if (envMatch && method === "PUT") {
        service.env[decodeURIComponent(envMatch[1]!)] = body.value;
        return reply(200, { key: decodeURIComponent(envMatch[1]!), value: body.value });
      }
      if (envMatch && method === "DELETE") {
        const key = decodeURIComponent(envMatch[1]!);
        if (!(key in service.env)) return reply(404, { message: "Not Found" });
        delete service.env[key];
        return reply(204, null);
      }
      const domainMatch = /^\/custom-domains(?:\/([^/]+))?(\/verify)?$/.exec(rest);
      if (domainMatch) {
        const name = domainMatch[1] ? decodeURIComponent(domainMatch[1]) : null;
        const json = (domain: FakeDomain) => ({
          id: `cdm-${domain.name}`,
          name: domain.name,
          domainType: domain.type,
          publicSuffix: domain.name.split(".").slice(-1)[0],
          redirectForName: domain.redirectFor ?? "",
          verificationStatus: domain.verified ? "verified" : "unverified",
          createdAt: "2026-11-15T10:00:00.000Z",
          server: { id: service.id, name: service.name },
        });
        if (method === "POST" && !name) {
          if (this.domains.has(body.name)) return reply(409, { message: "custom domain already exists" });
          const apex = body.name.split(".").length === 2;
          const added: FakeDomain = { name: body.name, serviceId: service.id, type: apex ? "apex" : "subdomain", redirectFor: null, verified: false };
          // As on Render: an apex brings a www redirect, and a www brings its apex.
          const twinName = apex ? `www.${body.name}` : body.name.startsWith("www.") ? body.name.slice(4) : null;
          const twin: FakeDomain | null = twinName ? { name: twinName, serviceId: service.id, type: apex ? "subdomain" : "apex", redirectFor: body.name, verified: false } : null;
          for (const domain of [added, ...(twin ? [twin] : [])]) this.domains.set(domain.name, domain);
          return reply(201, [added, ...(twin ? [twin] : [])].map(json));
        }
        if (method === "GET" && !name) {
          return reply(200, [...this.domains.values()].filter((domain) => domain.serviceId === service.id).map((domain) => ({ customDomain: json(domain), cursor: domain.name })));
        }
        const domain = name ? this.domains.get(name) : undefined;
        if (name && (!domain || domain.serviceId !== service.id)) return reply(404, { message: "Not Found" });
        if (method === "GET" && domain) return reply(200, json(domain));
        if (method === "POST" && domain && domainMatch[2]) {
          domain.verified = this.dnsReady.has(domain.name);
          return reply(202, null);
        }
        if (method === "DELETE" && domain) {
          this.domains.delete(domain.name);
          for (const other of [...this.domains.values()]) if (other.redirectFor === domain.name) this.domains.delete(other.name);
          return reply(204, null);
        }
      }
      if (method === "POST" && rest === "/suspend") {
        service.suspended = true;
        return reply(202, null);
      }
      if (method === "POST" && rest === "/resume") {
        service.suspended = false;
        this.startDeploy(service);
        return reply(202, null);
      }
    }
    return reply(404, { message: `FakeRender does not handle ${method} ${path}` });
  };
}

function reply(status: number, body: unknown) {
  return new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
