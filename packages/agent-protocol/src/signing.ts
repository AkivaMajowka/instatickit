import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";

/**
 * Agent request authentication. Every request from an agent is signed with
 * its Ed25519 key over the method, path, timestamp, nonce and body hash, so a
 * captured request cannot be altered, replayed, or sent to another endpoint.
 */
export const AGENT_HEADERS = {
  host: "x-instatickit-host",
  timestamp: "x-instatickit-timestamp",
  nonce: "x-instatickit-nonce",
  signature: "x-instatickit-signature",
  /** Enrollment only: the public key being registered, base64 SPKI DER. */
  publicKey: "x-instatickit-public-key",
} as const;

export const MAX_CLOCK_SKEW_MS = 60_000;
const SCHEME = "INSTATICKIT-AGENT-V1";

export type AgentKeyPair = {
  /** Base64 of the SPKI DER encoding. Safe to share. */
  publicKey: string;
  /** PKCS#8 PEM. Never leaves the host. */
  privateKeyPem: string;
};

export function generateAgentKeyPair(): AgentKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

/** Stable identifier for a public key: SHA-256 of its DER encoding. */
export function publicKeyFingerprint(publicKey: string): string {
  return `SHA256:${createHash("sha256").update(Buffer.from(publicKey, "base64")).digest("base64url")}`;
}

/** Throws unless the value is a well-formed Ed25519 public key. */
export function assertEd25519PublicKey(publicKey: string): void {
  const key = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Agent keys must be Ed25519");
}

export function canonicalRequest(input: {
  method: string;
  path: string;
  timestamp: string;
  nonce: string;
  body: Uint8Array | string;
}): string {
  const bodyHash = createHash("sha256").update(input.body).digest("hex");
  return [SCHEME, input.method.toUpperCase(), input.path, input.timestamp, input.nonce, bodyHash].join("\n");
}

export type SignedHeaders = Record<string, string>;

export function signAgentRequest(input: {
  privateKeyPem: string;
  hostId: string;
  method: string;
  path: string;
  body: string;
  now?: number;
}): SignedHeaders {
  const timestamp = String(input.now ?? Date.now());
  const nonce = randomBytes(16).toString("base64url");
  const message = canonicalRequest({ method: input.method, path: input.path, timestamp, nonce, body: input.body });
  const signature = sign(null, Buffer.from(message), createPrivateKey(input.privateKeyPem)).toString("base64url");
  return {
    [AGENT_HEADERS.host]: input.hostId,
    [AGENT_HEADERS.timestamp]: timestamp,
    [AGENT_HEADERS.nonce]: nonce,
    [AGENT_HEADERS.signature]: signature,
  };
}

export type SignatureCheck =
  | { ok: true; timestamp: number; nonce: string }
  | { ok: false; reason: "missing_headers" | "clock_skew" | "bad_signature" | "bad_key" };

/** Pure check of one request. Replay protection (nonce reuse) is the caller's job. */
export function verifyAgentSignature(input: {
  publicKey: string;
  headers: (name: string) => string | undefined;
  method: string;
  path: string;
  body: Uint8Array | string;
  now?: number;
}): SignatureCheck {
  const timestamp = input.headers(AGENT_HEADERS.timestamp);
  const nonce = input.headers(AGENT_HEADERS.nonce);
  const signature = input.headers(AGENT_HEADERS.signature);
  if (!timestamp || !nonce || !signature || !/^\d{1,16}$/.test(timestamp) || nonce.length > 64) {
    return { ok: false, reason: "missing_headers" };
  }
  if (Math.abs((input.now ?? Date.now()) - Number(timestamp)) > MAX_CLOCK_SKEW_MS) {
    return { ok: false, reason: "clock_skew" };
  }

  let key;
  try {
    key = createPublicKey({ key: Buffer.from(input.publicKey, "base64"), format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ed25519") return { ok: false, reason: "bad_key" };
  } catch {
    return { ok: false, reason: "bad_key" };
  }

  const message = canonicalRequest({ method: input.method, path: input.path, timestamp, nonce, body: input.body });
  const valid = verify(null, Buffer.from(message), key, Buffer.from(signature, "base64url"));
  return valid ? { ok: true, timestamp: Number(timestamp), nonce } : { ok: false, reason: "bad_signature" };
}
