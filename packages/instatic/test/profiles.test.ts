import { describe, expect, test } from "bun:test";
import { SecretValue } from "@instatickit/security";
import { DEPLOYMENT_PROFILE_IDS } from "@instatickit/shared";
import { createHash, randomBytes } from "node:crypto";
import {
  DEPLOYMENT_PROFILES,
  buildInstaticDeployment,
  generateInstaticSecretKey,
  isValidInstaticSecretKey,
  instaticAdminUrl,
  instaticImageRef,
  instaticKeyFingerprint,
  normalizeInstaticVersion,
  revealEnvironment,
  type InstaticRuntimeInput,
} from "../src";

const KEY = randomBytes(32).toString("base64");
const base: InstaticRuntimeInput = {
  version: "v0.0.21",
  secretKey: new SecretValue(KEY),
  database: { type: "sqlite" },
};

describe("version handling", () => {
  test.each([
    ["v0.0.21", "0.0.21"],
    ["0.0.21", "0.0.21"],
    [" v1.2.3-rc.1 ", "1.2.3-rc.1"],
  ])("%s -> %s", (input, expected) => expect(normalizeInstaticVersion(input)).toBe(expected));

  test.each(["latest", "main", "0.0", "", "0.0.21; rm -rf /", "0.0.21@sha256:abc"])(
    "rejects %s",
    (input) => expect(() => normalizeInstaticVersion(input)).toThrow("not a pinned"),
  );

  test("image refs use the GHCR tag format with no v prefix", () => {
    expect(instaticImageRef("v0.0.21")).toBe("ghcr.io/corebunch/instatic:0.0.21");
  });
});

describe("secret key", () => {
  test("is 32 random bytes of base64, unique per call", () => {
    const a = generateInstaticSecretKey().reveal();
    expect(Buffer.from(a, "base64")).toHaveLength(32);
    expect(a).not.toBe(generateInstaticSecretKey().reveal());
  });

  test("fingerprint matches Instatic's derivation in server/secrets/masterKey.ts", () => {
    const expected = createHash("sha256").update(Buffer.from(KEY, "base64")).digest("hex").slice(0, 16);
    expect(instaticKeyFingerprint(new SecretValue(KEY))).toBe(expected);
  });

  test("accepts a key as Railway's template generates it, decoded as Instatic decodes it", () => {
    // 43 random characters and "=": the last character's padding bits are usually not zero.
    const canonical = Buffer.alloc(32, 7).toString("base64");
    const railway = `${canonical.slice(0, -2)}f=`;
    expect(Buffer.from(railway, "base64").toString("base64")).not.toBe(railway);
    expect(isValidInstaticSecretKey(railway)).toBe(true);
    expect(isValidInstaticSecretKey(` ${railway}\n`)).toBe(true);
    expect(instaticKeyFingerprint(new SecretValue(railway))).toBe(instaticKeyFingerprint(new SecretValue(canonical)));
    expect(isValidInstaticSecretKey(randomBytes(32).toString("hex"))).toBe(false);
    expect(isValidInstaticSecretKey("!".repeat(44))).toBe(false);
  });

  test.each([
    ["too short", Buffer.alloc(16).toString("base64")],
    ["not base64", "!".repeat(44)],
    ["hex instead of base64", randomBytes(32).toString("hex")],
  ])("rejects a key that is %s, without echoing it", (_label, bad) => {
    let message = "";
    try {
      buildInstaticDeployment("docker-vps-v1", {
        ...base,
        secretKey: new SecretValue(bad),
        publicOrigins: ["https://a.example.com"],
      });
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain("exactly 32 bytes");
    expect(message).not.toContain(bad);
  });
});

describe("docker-vps-v1 follows Instatic's compose.prod.yml + compose.sqlite.yml", () => {
  const deployment = buildInstaticDeployment("docker-vps-v1", {
    ...base,
    publicOrigins: ["https://northstar.sites.example.com"],
    trustedProxyCidrs: ["10.88.3.0/24"],
  });

  test("environment", () => {
    expect(revealEnvironment(deployment.env)).toEqual({
      PORT: "3001",
      DATABASE_URL: "sqlite:/app/data/cms.db",
      UPLOADS_DIR: "/app/uploads",
      STATIC_DIR: "/app/dist",
      INSTATIC_SECRET_KEY: KEY,
      PUBLIC_ORIGIN: "https://northstar.sites.example.com",
      TRUSTED_PROXY_CIDRS: "10.88.3.0/24",
    });
  });

  test("two volumes at directories the image owns as uid 1000", () => {
    expect(deployment.config.mounts).toEqual([
      { role: "data", path: "/app/data" },
      { role: "uploads", path: "/app/uploads" },
    ]);
  });

  test("requires a public origin", () => {
    expect(() => buildInstaticDeployment("docker-vps-v1", base)).toThrow("at least one public origin");
  });
});

describe("railway-v1 follows docs/deployment/railway.md", () => {
  test("environment", () => {
    const env = revealEnvironment(buildInstaticDeployment("railway-v1", base).env);
    expect(env).toEqual({
      PORT: "8080",
      DATABASE_URL: "sqlite:/app/storage/data/cms.db",
      UPLOADS_DIR: "/app/storage/uploads",
      STATIC_DIR: "/app/dist",
      INSTATIC_SECRET_KEY: KEY,
      PUBLIC_ORIGIN: "https://${{RAILWAY_PUBLIC_DOMAIN}}",
      RAILWAY_RUN_UID: "0",
    });
  });

  test("custom domains are appended to the platform domain", () => {
    const env = revealEnvironment(
      buildInstaticDeployment("railway-v1", { ...base, publicOrigins: ["https://www.example.com"] }).env,
    );
    expect(env.PUBLIC_ORIGIN).toBe("https://${{RAILWAY_PUBLIC_DOMAIN}},https://www.example.com");
  });
});

describe("render-v1 follows docs/deployment/render/sqlite/render.yaml", () => {
  test("relies on RENDER_EXTERNAL_URL until a custom domain exists", () => {
    const env = revealEnvironment(buildInstaticDeployment("render-v1", base).env);
    expect(env).toEqual({
      PORT: "10000",
      DATABASE_URL: "sqlite:/app/storage/data/cms.db",
      UPLOADS_DIR: "/app/storage/uploads",
      STATIC_DIR: "/app/dist",
      INSTATIC_SECRET_KEY: KEY,
    });
  });

  test("sets PUBLIC_ORIGIN once origins are given", () => {
    const env = revealEnvironment(
      buildInstaticDeployment("render-v1", {
        ...base,
        publicOrigins: ["https://app.onrender.com", "https://www.example.com"],
      }).env,
    );
    expect(env.PUBLIC_ORIGIN).toBe("https://app.onrender.com,https://www.example.com");
  });
});

describe("PUBLIC_ORIGIN and TRUSTED_PROXY_CIDRS stay separate", () => {
  test.each(["railway-v1", "render-v1"] as const)("%s refuses TRUSTED_PROXY_CIDRS", (profile) => {
    expect(() => buildInstaticDeployment(profile, { ...base, trustedProxyCidrs: ["10.0.0.0/8"] })).toThrow(
      "does not set TRUSTED_PROXY_CIDRS",
    );
  });

  test("trusted proxies never become public origins and vice versa", () => {
    const env = revealEnvironment(
      buildInstaticDeployment("docker-vps-v1", { ...base, publicOrigins: ["https://a.example.com"] }).env,
    );
    expect(env).not.toHaveProperty("TRUSTED_PROXY_CIDRS");
    expect(env.PUBLIC_ORIGIN).toBe("https://a.example.com");
  });

  test.each(["0.0.0.0/0", "::/0"])("refuses to trust all addresses via %s", (cidr) => {
    expect(() =>
      buildInstaticDeployment("docker-vps-v1", {
        ...base,
        publicOrigins: ["https://a.example.com"],
        trustedProxyCidrs: [cidr],
      }),
    ).toThrow("every address");
  });
});

describe("all profiles", () => {
  test.each(DEPLOYMENT_PROFILE_IDS)("%s is a single instance with writable /tmp", (id) => {
    expect(DEPLOYMENT_PROFILES[id].maxInstances).toBe(1);
    expect(DEPLOYMENT_PROFILES[id].requiresWritableTmp).toBe(true);
  });

  test.each(DEPLOYMENT_PROFILE_IDS)("%s keeps uploads on persistent storage with Postgres", (id) => {
    const deployment = buildInstaticDeployment(id, {
      ...base,
      database: { type: "postgres", url: new SecretValue("postgres://u:p@db/app") },
      publicOrigins: ["https://a.example.com"],
    });
    const env = revealEnvironment(deployment.env);
    expect(env.DATABASE_URL).toBe("postgres://u:p@db/app");
    expect(deployment.config.mounts.some((mount) => env.UPLOADS_DIR!.startsWith(mount.path))).toBe(true);
  });

  test("rejects a non-Postgres database URL", () => {
    expect(() =>
      buildInstaticDeployment("railway-v1", {
        ...base,
        database: { type: "postgres", url: new SecretValue("mysql://u:p@db/app") },
      }),
    ).toThrow("postgres://");
  });

  test("the stored runtime config and serialized env never contain secrets", () => {
    const deployment = buildInstaticDeployment("docker-vps-v1", {
      ...base,
      database: { type: "postgres", url: new SecretValue("postgres://u:hunter2@db/app") },
      publicOrigins: ["https://a.example.com"],
    });
    const json = JSON.stringify(deployment);
    expect(json).not.toContain(KEY);
    expect(json).not.toContain("hunter2");
  });
});

test("admin URL is /admin on the public origin", () => {
  expect(instaticAdminUrl("https://a.example.com/")).toBe("https://a.example.com/admin");
});
