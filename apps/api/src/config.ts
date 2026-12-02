import { z } from "zod";

/** Compose passes unset optional variables as empty strings; treat those as absent. */
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (value === "" ? undefined : value), schema.optional());

const envSchema = z.object({
  DATABASE_URL: z.string().min(1, "is required"),
  INSTATICKIT_PUBLIC_ORIGIN: z.url("must be a URL such as https://instatickit.example.com"),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  WEB_DIST_DIR: optional(z.string()),
  INSTATICKIT_SETUP_TOKEN: optional(z.string().min(16, "must be at least 16 characters")),
  INSTATICKIT_TRUSTED_PROXY_CIDRS: optional(z.string()),
  /** The secret the agent on this server writes into the volume both mount; see agent routes. */
  INSTATICKIT_LOCAL_AGENT_SECRET_FILE: optional(z.string()),
});

export type ApiConfig = {
  databaseUrl: string;
  publicOrigin: string;
  port: number;
  webDistDir?: string;
  setupToken?: string;
  trustedProxyCidrs?: string;
  localAgentSecretFile?: string;
};

export function loadConfig(env: Record<string, string | undefined>): ApiConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    // Field names and rules only: these values can be secrets.
    const problems = parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`);
    throw new Error(`Invalid configuration: ${problems.join("; ")}`);
  }
  const { DATABASE_URL, INSTATICKIT_PUBLIC_ORIGIN, PORT, WEB_DIST_DIR, INSTATICKIT_SETUP_TOKEN, INSTATICKIT_TRUSTED_PROXY_CIDRS, INSTATICKIT_LOCAL_AGENT_SECRET_FILE } =
    parsed.data;
  return {
    databaseUrl: DATABASE_URL,
    publicOrigin: new URL(INSTATICKIT_PUBLIC_ORIGIN).origin,
    port: PORT,
    webDistDir: WEB_DIST_DIR,
    setupToken: INSTATICKIT_SETUP_TOKEN,
    trustedProxyCidrs: INSTATICKIT_TRUSTED_PROXY_CIDRS,
    localAgentSecretFile: INSTATICKIT_LOCAL_AGENT_SECRET_FILE,
  };
}
