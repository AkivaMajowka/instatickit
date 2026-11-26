import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  AGENT_HEADERS,
  MAX_CLOCK_SKEW_MS,
  assertEd25519PublicKey,
  commandPayloadSchemas,
  commandResultRequestSchema,
  generateAgentKeyPair,
  instaticImageRefSchema,
  publicKeyFingerprint,
  referencedSecrets,
  signAgentRequest,
  verifyAgentSignature,
} from "../src";

const keys = generateAgentKeyPair();
const hostId = "4b1f3c2a-0000-4000-8000-000000000001";
const request = { method: "POST", path: "/agent/v1/commands/claim", body: '{"wait":true}' };

function signed(overrides: Partial<{ now: number; privateKeyPem: string }> = {}) {
  const headers = signAgentRequest({ privateKeyPem: overrides.privateKeyPem ?? keys.privateKeyPem, hostId, ...request, now: overrides.now });
  return (name: string) => headers[name];
}

describe("request signatures", () => {
  test("a correctly signed request verifies", () => {
    const result = verifyAgentSignature({ publicKey: keys.publicKey, headers: signed(), ...request });
    expect(result.ok).toBe(true);
  });

  test.each([
    ["method", { method: "GET" }],
    ["path", { path: "/agent/v1/commands/result" }],
    ["body", { body: '{"wait":false}' }],
  ])("changing the %s breaks the signature", (_label, change) => {
    const result = verifyAgentSignature({ publicKey: keys.publicKey, headers: signed(), ...request, ...change });
    expect(result).toEqual({ ok: false, reason: "bad_signature" });
  });

  test("a signature from another key fails", () => {
    const other = generateAgentKeyPair();
    const result = verifyAgentSignature({ publicKey: keys.publicKey, headers: signed({ privateKeyPem: other.privateKeyPem }), ...request });
    expect(result).toEqual({ ok: false, reason: "bad_signature" });
  });

  test("a timestamp outside the allowed skew is rejected", () => {
    const old = signed({ now: Date.now() - MAX_CLOCK_SKEW_MS - 1000 });
    expect(verifyAgentSignature({ publicKey: keys.publicKey, headers: old, ...request })).toEqual({ ok: false, reason: "clock_skew" });
  });

  test("an altered timestamp breaks the signature", () => {
    const headers = signed();
    const shifted = (name: string) => (name === AGENT_HEADERS.timestamp ? String(Number(headers(name)) + 1) : headers(name));
    expect(verifyAgentSignature({ publicKey: keys.publicKey, headers: shifted, ...request })).toEqual({ ok: false, reason: "bad_signature" });
  });

  test("missing headers are rejected", () => {
    expect(verifyAgentSignature({ publicKey: keys.publicKey, headers: () => undefined, ...request })).toEqual({ ok: false, reason: "missing_headers" });
  });

  test("nonces are unique per request", () => {
    expect(signed()(AGENT_HEADERS.nonce)).not.toBe(signed()(AGENT_HEADERS.nonce));
  });
});

describe("keys", () => {
  test("only Ed25519 public keys are accepted", () => {
    expect(() => assertEd25519PublicKey(keys.publicKey)).not.toThrow();
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "der" }).toString("base64");
    expect(() => assertEd25519PublicKey(rsa)).toThrow("Ed25519");
    expect(() => assertEd25519PublicKey("not-a-key")).toThrow();
  });

  test("fingerprints are stable and distinct", () => {
    expect(publicKeyFingerprint(keys.publicKey)).toBe(publicKeyFingerprint(keys.publicKey));
    expect(publicKeyFingerprint(keys.publicKey)).not.toBe(publicKeyFingerprint(generateAgentKeyPair().publicKey));
    expect(publicKeyFingerprint(keys.publicKey)).toStartWith("SHA256:");
  });
});

describe("command validation", () => {
  test.each(["ghcr.io/corebunch/instatic:0.0.21", `ghcr.io/corebunch/instatic@sha256:${"a".repeat(64)}`])("accepts %s", (ref) => {
    expect(instaticImageRefSchema.safeParse(ref).success).toBe(true);
  });

  test.each([
    "ghcr.io/corebunch/instatic:latest",
    "ghcr.io/corebunch/instatic",
    "docker.io/library/alpine:3.22",
    "ghcr.io/corebunch/instatic:0.0.21 --privileged",
    "ghcr.io/corebunch/instatic-evil:0.0.21",
  ])("rejects %s", (ref) => {
    expect(instaticImageRefSchema.safeParse(ref).success).toBe(false);
  });

  test("payloads reject unknown fields, so Docker options cannot be smuggled in", () => {
    expect(commandPayloadSchemas.preflight.safeParse({ binds: ["/:/host"] }).success).toBe(false);
    expect(commandPayloadSchemas.list_managed_resources.safeParse({ privileged: true }).success).toBe(false);
  });

  test("results must say succeeded with a result or failed with an error", () => {
    const id = "4b1f3c2a-0000-4000-8000-000000000002";
    expect(commandResultRequestSchema.safeParse({ commandId: id, attempt: 1, status: "succeeded", result: {} }).success).toBe(true);
    expect(commandResultRequestSchema.safeParse({ commandId: id, attempt: 1, status: "failed" }).success).toBe(false);
  });
});

describe("lifecycle command validation", () => {
  const instanceId = "0b6f8f9e-3c1a-4d2b-9e8f-7a6b5c4d3e2f";
  const digest = `ghcr.io/corebunch/instatic@sha256:${"b".repeat(64)}`;
  const container = {
    instanceId,
    imageRef: digest,
    port: 3001,
    mounts: [{ role: "data", path: "/app/data" }],
    env: { PORT: "3001", INSTATIC_SECRET_KEY: { secret: "INSTATIC_SECRET_KEY" } },
  };

  test("a valid container request parses, with a default memory limit", () => {
    expect(commandPayloadSchemas.ensure_instance_container.parse(container).memoryLimitMb).toBe(1024);
  });

  test.each([
    ["a tag instead of a digest", { imageRef: "ghcr.io/corebunch/instatic:0.0.21" }],
    ["an environment variable outside the allowlist", { env: { NODE_OPTIONS: "--require /tmp/x.js" } }],
    ["a mount path outside the allowlist", { mounts: [{ role: "data", path: "/etc" }] }],
    ["a privileged port", { port: 80 }],
    ["an unknown secret name", { env: { INSTATIC_SECRET_KEY: { secret: "INSTATICKIT_MASTER_KEY" } } }],
    ["extra Docker options", { privileged: true }],
    ["an uppercase instance ID", { instanceId: instanceId.toUpperCase() }],
  ])("rejects %s", (_label, change) => {
    expect(commandPayloadSchemas.ensure_instance_container.safeParse({ ...container, ...change }).success).toBe(false);
  });

  test("routes need a real hostname", () => {
    const route = { instanceId, port: 3001, gate: null };
    expect(commandPayloadSchemas.set_instance_route.safeParse({ ...route, hostname: "a.sites.example.com" }).success).toBe(true);
    expect(commandPayloadSchemas.set_instance_route.safeParse({ ...route, hostname: "a.example.com/../x" }).success).toBe(false);
  });

  test("secret references are found anywhere in a payload", () => {
    expect(referencedSecrets(container).sort()).toEqual(["INSTATIC_SECRET_KEY"]);
    expect(referencedSecrets({ instanceId, hostname: "a.b.c", port: 3001, gate: { secret: "CLAIM_TOKEN" } })).toEqual(["CLAIM_TOKEN"]);
    expect(referencedSecrets({})).toEqual([]);
  });
});
