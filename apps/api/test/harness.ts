import * as schema from "@instatickit/db";
import type { Db } from "@instatickit/db";
import { resetTestDatabase, testDb, truncateAllTables } from "@instatickit/db/testing";
import { buildInstaticDeployment, instaticKeyFingerprint } from "@instatickit/instatic";
import { SecretValue, createLogger, createSecretBox, encryptionContext, type SecretBox } from "@instatickit/security";
import { randomBytes } from "node:crypto";
import type { Role } from "@instatickit/shared";
import { createApp } from "../src/app";
import { createRateLimiter } from "../src/rate-limit";
import { SESSION_COOKIE, hashPassword } from "../src/session";

export const ORIGIN = "http://studio.test";
export const SETUP_TOKEN = "test-setup-code-0123456789";
export const OWNER = {
  setupToken: SETUP_TOKEN,
  name: "Ada Owner",
  email: "ada@example.com",
  password: "correct-horse-battery-staple",
  workspaceName: "Northstar Studio",
};

/** One master key for the test process, shared by the app and the seed helpers. */
export const TEST_SECRET_BOX = createSecretBox(new Map([[1, randomBytes(32)]]), 1);

export const resetSchema = resetTestDatabase;
export const db = testDb();
export const truncateAll = () => truncateAllTables(db);

export type Exchange = { status: number; headers: string; body: string };

export function makeApp(options: { db?: Db; publicOrigin?: string; railwayFetch?: typeof fetch; renderFetch?: typeof fetch; releasesFetch?: typeof fetch; secretBox?: SecretBox; localAgentSecretFile?: string } = {}) {
  const logs: string[] = [];
  const exchanges: Exchange[] = [];
  const app = createApp({
    db: options.db ?? db,
    log: createLogger((line) => logs.push(line)),
    publicOrigin: options.publicOrigin ?? ORIGIN,
    limiter: createRateLimiter(),
    setupToken: SETUP_TOKEN,
    trustedProxies: null,
    secretBox: options.secretBox ?? TEST_SECRET_BOX,
    localAgentSecretFile: options.localAgentSecretFile,
    railwayFetch: options.railwayFetch,
    renderFetch: options.renderFetch,
    releasesFetch: options.releasesFetch ?? ((async () => new Response("[]", { status: 200 })) as unknown as typeof fetch),
    // No real DNS in tests: InstaticKit's and the sites' test addresses resolve to the test server (TEST_SERVER_IP).
    lookupAddresses: async (hostname) => (hostname === "studio.test" || hostname.endsWith(".sites.test") ? ["203.0.113.10"] : []),
  });

  /** A browser stand-in that keeps its cookie and records every response. */
  class Client {
    cookie?: string;

    async request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
      const response = await app.request(path, {
        method,
        headers: {
          ...(method === "GET" ? {} : { origin: ORIGIN }),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(this.cookie ? { cookie: `${SESSION_COOKIE}=${this.cookie}` } : {}),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

      const setCookie = response.headers.get("set-cookie");
      if (setCookie?.startsWith(`${SESSION_COOKIE}=`)) {
        const value = setCookie.slice(SESSION_COOKIE.length + 1).split(";")[0]!;
        this.cookie = value || undefined;
      }

      const text = await response.clone().text();
      exchanges.push({
        status: response.status,
        headers: JSON.stringify([...response.headers.entries()]),
        body: text,
      });
      return response;
    }

    get = (path: string) => this.request("GET", path);
    post = (path: string, body?: unknown) => this.request("POST", path, body);
    patch = (path: string, body?: unknown) => this.request("PATCH", path, body);
  }

  return { app, logs, exchanges, client: () => new Client(), Client };
}

export type TestClient = ReturnType<ReturnType<typeof makeApp>["client"]>;

/** Adds a user to a workspace directly, since invitations are not built yet. */
export async function seedMember(
  workspaceId: string,
  role: Role,
  email: string,
  password = "another-long-password",
) {
  const [user] = await db
    .insert(schema.users)
    .values({ email, name: email.split("@")[0]!, passwordHash: await hashPassword(password) })
    .returning();
  await db.insert(schema.workspaceMembers).values({ workspaceId, userId: user!.id, role });
  return { user: user!, password };
}

export async function seedWorkspace(slug: string) {
  const [workspace] = await db.insert(schema.workspaces).values({ name: slug, slug }).returning();
  return workspace!;
}

export async function seedProject(workspaceId: string, slug: string) {
  const [project] = await db.insert(schema.projects).values({ workspaceId, name: slug, slug }).returning();
  return project!;
}

/**
 * A Railway-placed instance with its write-once secret key. Railway keeps the
 * fixture free of host enrollment; Docker placement requires a host row.
 */
export async function seedInstance(
  workspaceId: string,
  projectId: string,
  options: { connectionId?: string; hostname?: string; secretKey?: string } = {},
) {
  const box = TEST_SECRET_BOX;
  const secretKey = new SecretValue(options.secretKey ?? randomBytes(32).toString("base64"));
  const deployment = buildInstaticDeployment("railway-v1", {
    version: "0.0.21",
    secretKey,
    database: { type: "sqlite" },
  });

  const [environment] = await db
    .insert(schema.environments)
    .values({ workspaceId, projectId, name: "production", environmentType: "production", isDefault: true })
    .returning();
  // A Railway site always belongs to a Railway account.
  const connectionId =
    options.connectionId ??
    (
      await db
        .insert(schema.providerConnections)
        .values({
          workspaceId,
          providerId: "railway",
          displayName: "Railway · seed",
          authType: "workspace_token",
          ...(() => {
            const sealed = box.seal("seed-token", encryptionContext.providerCredentials(projectId));
            return { encryptedCredentials: sealed.value, credentialKeyVersion: sealed.keyVersion };
          })(),
          providerAccountRef: `ws_seed_${projectId.slice(0, 8)}`,
          status: "valid",
        })
        .returning()
    )[0]!.id;
  const [instance] = await db
    .insert(schema.instances)
    .values({
      workspaceId,
      projectId,
      environmentId: environment!.id,
      providerId: "railway",
      providerConnectionId: connectionId,
      deploymentProfile: deployment.config.profile,
      profileVersion: deployment.config.profileVersion,
      runtimeConfigJson: deployment.config,
      instaticVersion: "0.0.21",
      imageRef: deployment.config.imageRef,
      hostname: options.hostname,
      databaseType: "sqlite",
      setupState: "not_gatable",
    })
    .returning();

  const sealed = box.seal(secretKey.reveal(), encryptionContext.instanceSecret(instance!.id, "INSTATIC_SECRET_KEY"));
  await db.insert(schema.instanceSecrets).values({
    workspaceId,
    instanceId: instance!.id,
    secretName: "INSTATIC_SECRET_KEY",
    encryptedValue: sealed.value,
    keyVersion: sealed.keyVersion,
    fingerprint: instaticKeyFingerprint(secretKey),
  });

  return { instance: instance!, environment: environment!, secretKey, sealed };
}
