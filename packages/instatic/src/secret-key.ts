import { createHash, randomBytes } from "node:crypto";
import { SecretValue } from "@instatickit/security";
import { InstaticProfileError } from "./image";

const KEY_BYTES = 32;

/**
 * InstaticKit always generates the key itself, on every provider, rather than
 * letting Railway or Render generate it: a key we never saw is a key we cannot
 * back up or restore.
 */
export function generateInstaticSecretKey(): SecretValue {
  return new SecretValue(randomBytes(KEY_BYTES).toString("base64"));
}

/**
 * Decoded exactly as Instatic decodes it (server/secrets/masterKey.ts): trimmed, then `atob`.
 * Railway's Instatic template generates 43 random base64 characters plus "=", so the last
 * character usually has non-zero padding bits; `atob` accepts that, and so must we. Returns
 * null for anything Instatic would refuse to boot with.
 */
function decodeKeyText(text: string): Buffer | null {
  let binary: string;
  try {
    binary = atob(text.trim());
  } catch {
    return null;
  }
  return binary.length === KEY_BYTES ? Buffer.from(binary, "latin1") : null;
}

function decodeKey(key: SecretValue): Buffer {
  const bytes = decodeKeyText(key.reveal());
  if (!bytes) throw new InstaticProfileError(`INSTATIC_SECRET_KEY must be base64 of exactly ${KEY_BYTES} bytes`);
  return bytes;
}

/** Whether Instatic would accept this INSTATIC_SECRET_KEY (for keys found on an existing site). */
export function isValidInstaticSecretKey(text: string): boolean {
  return decodeKeyText(text) !== null;
}

export function assertValidInstaticSecretKey(key: SecretValue): void {
  decodeKey(key);
}

/**
 * The fingerprint Instatic records on every row it encrypts
 * (server/secrets/masterKey.ts): the first 16 hex characters of SHA-256 over
 * the raw key bytes. Storing it lets a restore be checked against the site's
 * own data before anything is overwritten.
 */
export function instaticKeyFingerprint(key: SecretValue): string {
  return createHash("sha256").update(decodeKey(key)).digest("hex").slice(0, 16);
}
