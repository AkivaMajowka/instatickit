import { expect, test } from "bun:test";
import { loadConfig } from "../src/config";

const base = { DATABASE_URL: "postgres://u:p@h/db", INSTATICKIT_PUBLIC_ORIGIN: "https://instatickit.example.com/x" };

test("normalizes the public origin and defaults the port", () => {
  expect(loadConfig(base)).toMatchObject({ publicOrigin: "https://instatickit.example.com", port: 8080 });
});

test("empty optional variables from Compose count as unset", () => {
  const config = loadConfig({ ...base, INSTATICKIT_SETUP_TOKEN: "", INSTATICKIT_TRUSTED_PROXY_CIDRS: "", WEB_DIST_DIR: "" });
  expect(config.setupToken).toBeUndefined();
  expect(config.trustedProxyCidrs).toBeUndefined();
  expect(config.webDistDir).toBeUndefined();
});

test("a short setup token is rejected without echoing it", () => {
  expect(() => loadConfig({ ...base, INSTATICKIT_SETUP_TOKEN: "short-secret" })).toThrow(
    "INSTATICKIT_SETUP_TOKEN must be at least 16 characters",
  );
  expect(() => loadConfig({ ...base, INSTATICKIT_SETUP_TOKEN: "short-secret" })).not.toThrow("short-secret");
});
