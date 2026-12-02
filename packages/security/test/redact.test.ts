import { describe, expect, test } from "bun:test";
import { inspect } from "node:util";
import { REDACTED, SecretValue, createLogger, createRedactor, redact } from "../src";

describe("string redaction", () => {
  test.each([
    ["Authorization: Bearer abc.def-123456", "abc.def-123456"],
    ["authorization=token ghp_abcdef123456", "ghp_abcdef123456"],
    ["sent bearer aBcDeF0123456789", "aBcDeF0123456789"],
    ["Cookie: instatickit_session=abcdef; other=1", "abcdef"],
    ["connect postgres://user:hunter2@db:5432/app failed", "hunter2"],
    ["postgresql://user:hunter2@db/app", "hunter2"],
    ["https://x:hunter2@example.com/a", "hunter2"],
    ["INSTATIC_SECRET_KEY=Zm9vYmFyYmF6", "Zm9vYmFyYmF6"],
    ['RAILWAY_API_TOKEN="abc def"', "abc def"],
    ["DATABASE_URL=sqlite:/app/storage/data/cms.db", "sqlite:/app/storage/data/cms.db"],
    ["POSTGRES_PASSWORD: hunter2", "hunter2"],
  ])("%s", (input, secret) => {
    const out = redact.string(input);
    expect(out).not.toContain(secret);
    expect(out).toContain(REDACTED);
  });

  test("leaves ordinary text alone", () => {
    const text = "Pulled ghcr.io/corebunch/instatic:0.0.21 in 3s; GET https://example.com/health 200";
    expect(redact.string(text)).toBe(text);
  });

  test("redacts known exact secrets wherever they appear", () => {
    const redactor = createRedactor(["s3cr3t-value", "s3cr3t"]);
    expect(redactor.string("provider echoed s3cr3t-value!")).toBe(`provider echoed ${REDACTED}!`);
  });
});

describe("object redaction", () => {
  test("redacts by key at any depth", () => {
    const out = redact.value({
      ok: "kept",
      password: "p",
      nested: [{ apiKey: "k", headers: { Authorization: "a", accept: "json" } }],
      INSTATIC_SECRET_KEY: "x",
      databaseUrl: "y",
    }) as Record<string, unknown>;

    expect(JSON.stringify(out)).toBe(
      JSON.stringify({
        ok: "kept",
        password: REDACTED,
        nested: [{ apiKey: REDACTED, headers: { Authorization: REDACTED, accept: "json" } }],
        INSTATIC_SECRET_KEY: REDACTED,
        databaseUrl: REDACTED,
      }),
    );
  });

  test("handles cycles", () => {
    const value: Record<string, unknown> = {};
    value.self = value;
    expect(redact.value(value)).toEqual({ self: "[Circular]" });
  });

  test("redacts error messages and stacks", () => {
    const out = redact.value(new Error("bad postgres://u:hunter2@h/db")) as Record<string, string>;
    expect(JSON.stringify(out)).not.toContain("hunter2");
  });
});

describe("SecretValue", () => {
  const secret = new SecretValue("hunter2");

  test("only reveals on request", () => {
    expect(secret.reveal()).toBe("hunter2");
  });

  test.each([
    ["JSON", () => JSON.stringify({ secret })],
    ["template string", () => `${secret}`],
    ["inspect", () => inspect({ secret })],
    ["Bun.inspect", () => Bun.inspect({ secret })],
  ])("hidden from %s", (_name, render) => {
    expect(render()).not.toContain("hunter2");
  });
});

describe("logger", () => {
  test("emits JSON with redacted message, fields, and child context", () => {
    const lines: string[] = [];
    const log = createLogger((line) => lines.push(line)).child({ token: "child-secret", op: "abc" });

    log.error("failed DATABASE_URL=postgres://u:hunter2@h/db", { password: "field-secret" });

    const raw = lines[0]!;
    expect(raw).not.toContain("hunter2");
    expect(raw).not.toContain("field-secret");
    expect(raw).not.toContain("child-secret");
    expect(JSON.parse(raw)).toMatchObject({ level: "error", op: "abc" });
  });
});
