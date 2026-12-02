import { describe, expect, test } from "bun:test";
import { ROLES, can, isValidSlug, setupRequestSchema, slugify, uniqueSlug } from "../src";

describe("slugify", () => {
  test.each([
    ["Northstar Studio", "northstar-studio"],
    ["  Café  Münster! ", "cafe-munster"],
    ["---a---b---", "a-b"],
    ["$(rm -rf /)", "rm-rf"],
    ["日本語", ""],
  ])("%s -> %s", (input, expected) => {
    expect(slugify(input)).toBe(expected);
  });

  test("never ends in a hyphen after truncation", () => {
    const slug = slugify(`${"a".repeat(47)} b`);
    expect(slug).toBe("a".repeat(47));
    expect(isValidSlug(slug)).toBe(true);
  });
});

describe("isValidSlug", () => {
  test.each(["a", "a-b", "a1-2b"])("accepts %s", (slug) => expect(isValidSlug(slug)).toBe(true));
  test.each(["", "-a", "a-", "a--b", "A", "a_b", "a.b", "a".repeat(49)])("rejects %s", (slug) =>
    expect(isValidSlug(slug)).toBe(false),
  );
});

describe("uniqueSlug", () => {
  test("keeps a free slug", () => expect(uniqueSlug("a", new Set())).toBe("a"));
  test("counts past taken slugs", () =>
    expect(uniqueSlug("a", new Set(["a", "a-2"]))).toBe("a-3"));
  test("stays within the length limit", () => {
    const base = "a".repeat(48);
    const result = uniqueSlug(base, new Set([base]));
    expect(result).toHaveLength(48);
    expect(isValidSlug(result)).toBe(true);
  });
});

describe("authorization policy", () => {
  test("only owners and admins can update the workspace", () => {
    expect(ROLES.filter((role) => can(role, "workspace:update"))).toEqual(["owner", "admin"]);
  });
  test("every role can read projects", () => {
    expect(ROLES.every((role) => can(role, "projects:read"))).toBe(true);
  });
});

describe("setup request validation", () => {
  const valid = {
    setupToken: "code",
    name: "Ada",
    email: "ADA@Example.com ",
    password: "correct horse battery",
    workspaceName: "Studio",
  };

  test("normalizes email", () => {
    expect(setupRequestSchema.parse(valid).email).toBe("ada@example.com");
  });
  test("rejects short passwords", () => {
    expect(setupRequestSchema.safeParse({ ...valid, password: "short" }).success).toBe(false);
  });
  test.each(["sites.example.com", "a-b.example.co.uk"])("accepts base domain %s", (baseDomain) => {
    expect(setupRequestSchema.safeParse({ ...valid, baseDomain }).success).toBe(true);
  });
  test.each(["localhost", "http://example.com", "exa mple.com", "-a.example.com", "1.2.3.4"])(
    "rejects base domain %s",
    (baseDomain) => {
      expect(setupRequestSchema.safeParse({ ...valid, baseDomain }).success).toBe(false);
    },
  );
});
