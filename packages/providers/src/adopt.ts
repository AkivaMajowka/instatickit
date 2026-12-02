import { isValidInstaticSecretKey } from "@instatickit/instatic";
import type { RailwayClient, RailwayExistingService } from "./railway";
import type { RenderClient, RenderService } from "./render";

/**
 * Finding Instatic sites that already run in a connected Railway or Render
 * account, and judging whether InstaticKit can safely take them over
 * (feasibility doc §30). Everything here only reads; bringing a site in never
 * changes it at the provider.
 */

export const INSTATIC_IMAGE = "ghcr.io/corebunch/instatic";

export type AdoptionCandidate = {
  /** Stable reference to the service: `railway:<project>:<environment>:<service>` or `render:<service>`. */
  ref: string;
  name: string;
  /** Where it lives in the provider, in words. */
  location: string;
  hostname: string | null;
  image: string;
  /** The pinned Instatic release it runs, or null for `latest` or a digest. */
  version: string | null;
  storagePath: string | null;
  /** The site's INSTATIC_SECRET_KEY when readable and well formed. Never sent to a browser. */
  secretKey: string | null;
  customDomains: { hostname: string; verified: boolean }[];
  port: number;
  /** SQLite on the site's storage, or (Railway) a Postgres service in the same project. */
  databaseType: "sqlite" | "postgres";
  /** Resource IDs for the instance record. */
  providerRef: Record<string, string>;
  /** Reasons it can't be brought in; empty when it can. */
  blockers: string[];
  /** Things the user should know before bringing it in. */
  notes: string[];
};

export function isInstaticImage(image: string | null | undefined): image is string {
  if (!image) return false;
  const bare = image.replace(/^docker\.io\//, "");
  return bare === INSTATIC_IMAGE || bare.startsWith(`${INSTATIC_IMAGE}:`) || bare.startsWith(`${INSTATIC_IMAGE}@`);
}

/** The pinned release in an image reference, or null. */
export function instaticVersionOf(image: string): string | null {
  const tag = /:([^:@/]+)$/.exec(image.split("@")[0]!)?.[1];
  const version = tag?.replace(/^v/, "");
  return version && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version) ? version : null;
}

const isWellFormedKey = isValidInstaticSecretKey;

const under = (path: string, root: string) => path === root || path.startsWith(`${root.replace(/\/$/, "")}/`);

/** What both providers check: storage, database, uploads, key and version. */
function judge(input: {
  provider: "Railway" | "Render";
  storageWord: "volume" | "disk";
  image: string;
  storagePath: string | null;
  vars: Record<string, string>;
  customDomains: { hostname: string; verified: boolean }[];
  /** The database was already judged by the caller (Railway's Postgres service). */
  databaseJudged?: boolean;
}) {
  const blockers: string[] = [];
  const notes: string[] = [];
  const { vars, storagePath, storageWord, provider } = input;
  if (!storagePath) {
    blockers.push(`It has no ${storageWord}, so its ${input.databaseJudged ? "uploads are" : "database and uploads are"} lost on every deploy. Add a ${storageWord} in ${provider} first.`);
  }
  const database = vars.DATABASE_URL?.trim();
  if (input.databaseJudged) {
    // Judged by the caller.
  } else if (database && !database.startsWith("sqlite:")) {
    blockers.push(
      provider === "Railway"
        ? `It uses a database outside its Railway project (${database.split(":")[0]}). InstaticKit can bring in SQLite sites, and Postgres sites whose database is a service in the same Railway project.`
        : `It uses an external database (${database.split(":")[0]}). InstaticKit can bring in Render sites on SQLite only, for now.`,
    );
  } else if (database && storagePath) {
    const file = database.replace(/^sqlite:(\/\/)?/, "");
    if (!under(file, storagePath)) blockers.push(`Its database (${file}) isn't on its ${storageWord} (${storagePath}), so it would be lost on the next deploy.`);
  } else if (!database) {
    notes.push(`DATABASE_URL isn't set, so Instatic uses its built-in location. Check that it is on the ${storageWord}.`);
  }
  const uploads = vars.UPLOADS_DIR?.trim();
  if (uploads && storagePath && !under(uploads, storagePath)) {
    notes.push(`Its uploads folder (${uploads}) isn't on its ${storageWord}, so uploaded files are lost on every deploy.`);
  }
  const key = vars.INSTATIC_SECRET_KEY?.trim() ?? "";
  if (!key) {
    notes.push(
      "InstaticKit can't read its INSTATIC_SECRET_KEY (it isn't set on the service, or comes from a shared group), so it won't hold the key. Updates still work; restoring encrypted settings elsewhere would need it.",
    );
  } else if (!isWellFormedKey(key)) {
    notes.push("Its INSTATIC_SECRET_KEY isn't 32 bytes of base64, so InstaticKit won't store it.");
  }
  const version = instaticVersionOf(input.image);
  if (!version) notes.push(`It runs ${input.image.split("/").at(-1)} rather than a pinned release. The next update pins one.`);
  if (input.customDomains.length) {
    notes.push(`Its custom domain${input.customDomains.length === 1 ? "" : "s"} come${input.customDomains.length === 1 ? "s" : ""} along: ${input.customDomains.map((domain) => domain.hostname).join(", ")}.`);
  }
  return { blockers, notes, version, secretKey: key && isWellFormedKey(key) ? key : null };
}

const portOf = (vars: Record<string, string>, fallback: number) => {
  const port = Number(vars.PORT);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : fallback;
};

export function railwayRef(service: Pick<RailwayExistingService, "projectId" | "environmentId" | "serviceId">) {
  return `railway:${service.projectId}:${service.environmentId}:${service.serviceId}`;
}

/** How Railway names a service's private address: `<name>.railway.internal`, lowercased, spaces as hyphens. */
const privateName = (serviceName: string) => serviceName.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-");

/**
 * A Railway site's Postgres database, when its DATABASE_URL points at a service in the same
 * project: by reference (`${{Postgres.DATABASE_URL}}`, as Instatic's template does) or by that
 * service's private address. Null for SQLite.
 */
function railwayDatabase(
  service: RailwayExistingService,
  all: RailwayExistingService[],
  raw: Record<string, string>,
  rendered: Record<string, string>,
): { database: RailwayExistingService | null; blockers: string[]; notes: string[] } | null {
  const reference = /^\$\{\{\s*([^.}]+?)\s*\.DATABASE_URL\s*\}\}$/.exec(raw.DATABASE_URL?.trim() ?? "")?.[1];
  const url = rendered.DATABASE_URL?.trim() ?? "";
  if (!reference && !/^postgres(ql)?:\/\//.test(url)) return null;
  const siblings = all.filter((other) => other.projectId === service.projectId && other.environmentId === service.environmentId && other.serviceId !== service.serviceId);
  let database: RailwayExistingService | undefined;
  if (reference) database = siblings.find((other) => other.serviceName === reference);
  else {
    let host = "";
    try {
      host = new URL(url).hostname;
    } catch {}
    if (host.endsWith(".railway.internal")) database = siblings.find((other) => privateName(other.serviceName) === host.slice(0, -".railway.internal".length));
  }
  if (!database) {
    return {
      database: null,
      blockers: [
        reference
          ? `Its DATABASE_URL refers to a service named ${reference}, which isn't in its Railway project.`
          : "It uses a Postgres database outside its Railway project. InstaticKit can bring in Postgres sites whose database is a service in the same project.",
      ],
      notes: [],
    };
  }
  const blockers = database.volume ? [] : [`Its Postgres service ${database.serviceName} has no volume, so the site's content is lost when it redeploys. Add a volume in Railway first.`];
  return {
    database,
    blockers,
    notes: [`Its content is in the Postgres service ${database.serviceName} in the same project. Stopping or deleting the site with its data includes that service.`],
  };
}

/** Instatic services in a Railway workspace, judged. */
export async function railwayCandidates(client: RailwayClient): Promise<AdoptionCandidate[]> {
  const all = await client.listServices();
  const services = all.filter((service) => isInstaticImage(service.image));
  return Promise.all(
    services.map(async (service) => {
      const [vars, raw] = await Promise.all([
        client.serviceVariables(service.projectId, service.environmentId, service.serviceId),
        client.rawServiceVariables(service.projectId, service.environmentId, service.serviceId),
      ]);
      const postgres = railwayDatabase(service, all, raw, vars);
      const verdict = judge({
        provider: "Railway",
        storageWord: "volume",
        image: service.image!,
        storagePath: service.volume?.mountPath ?? null,
        vars,
        customDomains: service.customDomains,
        databaseJudged: postgres !== null,
      });
      if (postgres) {
        verdict.blockers.push(...postgres.blockers);
        verdict.notes.unshift(...postgres.notes);
      }
      const database = postgres?.database ?? null;
      if (!service.serviceDomain) verdict.blockers.push("It has no Railway address. Generate one under the service's Settings → Networking first.");
      const others = service.otherServices - (database ? 1 : 0);
      if (others > 0) {
        verdict.notes.push(
          `Its Railway project holds ${others} other service${others === 1 ? "" : "s"}. InstaticKit only ever touches ${database ? "the site and its database" : "this one"}; deleting the site with its data deletes only ${database ? "those services and their volumes" : "its service and volume"}.`,
        );
      }
      return {
        ref: railwayRef(service),
        name: service.serviceName,
        location: `${service.projectName} · ${service.environmentName}`,
        hostname: service.serviceDomain,
        image: service.image!,
        version: verdict.version,
        storagePath: service.volume?.mountPath ?? null,
        secretKey: verdict.secretKey,
        customDomains: service.customDomains,
        port: portOf(vars, 8080),
        databaseType: database ? "postgres" : "sqlite",
        providerRef: {
          ...(database
            ? {
                databaseServiceId: database.serviceId,
                databaseServiceName: database.serviceName,
                ...(database.volume ? { databaseVolumeId: database.volume.volumeId } : {}),
              }
            : {}),
          projectId: service.projectId,
          environmentId: service.environmentId,
          serviceId: service.serviceId,
          ...(service.volume ? { volumeId: service.volume.volumeId } : {}),
          ...(service.serviceDomain ? { domain: service.serviceDomain } : {}),
          adopted: "true",
          sleep: String(service.sleep),
          // Its own database doesn't make the project shared.
          sharedProject: String(others > 0),
        },
        blockers: verdict.blockers,
        notes: verdict.notes,
      } satisfies AdoptionCandidate;
    }),
  );
}

/** Instatic web services in one Render workspace, judged. */
export async function renderCandidates(client: RenderClient, ownerId: string): Promise<AdoptionCandidate[]> {
  const services = (await client.listServices(ownerId)).filter((service): service is RenderService & { imagePath: string } => isInstaticImage(service.imagePath));
  return Promise.all(
    services.map(async (service) => {
      const [vars, disk, domains] = await Promise.all([client.envVars(service.id), service.diskId ? client.disk(service.diskId) : null, client.listCustomDomains(service.id)]);
      // Render's automatic www/apex twin is a redirect, not an address of its own.
      const customDomains = domains.filter((domain) => !domain.redirectFor).map((domain) => ({ hostname: domain.name, verified: domain.verified }));
      const verdict = judge({ provider: "Render", storageWord: "disk", image: service.imagePath, storagePath: disk?.mountPath ?? null, vars, customDomains });
      if (service.suspended) verdict.blockers.push("It's suspended in Render. Resume it there first.");
      const hostname = new URL(service.url).hostname;
      return {
        ref: `render:${service.id}`,
        name: service.name,
        location: "Render web service",
        hostname,
        image: service.imagePath,
        version: verdict.version,
        storagePath: disk?.mountPath ?? null,
        secretKey: verdict.secretKey,
        customDomains,
        port: portOf(vars, 10000),
        databaseType: "sqlite",
        providerRef: { serviceId: service.id, ownerId, url: service.url, ...(disk ? { diskId: disk.id } : {}), adopted: "true" },
        blockers: verdict.blockers,
        notes: verdict.notes,
      } satisfies AdoptionCandidate;
    }),
  );
}
