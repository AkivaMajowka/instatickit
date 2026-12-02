import { createCipheriv, createDecipheriv } from "node:crypto";

const KEY_BYTES = 32;
const IV_BYTES = 12;
const FORMAT = "ik1";
/** Values sealed before the rename to InstaticKit: the same scheme under its old tag, still readable. */
const READABLE_FORMATS = new Set([FORMAT, "shq1"]);

export type Sealed = {
  /** Opaque encoded ciphertext, safe to store in a text column. */
  value: string;
  /** Master key version that wrapped this value. Stored alongside it. */
  keyVersion: number;
};

export type SecretBox = {
  currentVersion: number;
  seal(plaintext: string, context: string): Sealed;
  open(sealed: Sealed, context: string): string;
};

export class SecretBoxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretBoxError";
  }
}

// Plain Uint8Array throughout: Bun's and Node's Buffer typings disagree under current TypeScript.
type Bytes = Uint8Array<ArrayBuffer>;

const randomBytesOf = (length: number): Bytes => crypto.getRandomValues(new Uint8Array(length));
const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder("utf-8", { fatal: true });
const toBase64Url = (bytes: Bytes) => Buffer.from(bytes).toString("base64url");
const fromBase64Url = (text: string): Bytes => new Uint8Array(Buffer.from(text, "base64url"));

function concat(parts: readonly Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function encrypt(key: Bytes, plaintext: Bytes, aad: Bytes) {
  const iv = randomBytesOf(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const ciphertext = concat([cipher.update(plaintext), cipher.final()]);
  return { iv, ciphertext, tag: new Uint8Array(cipher.getAuthTag()) };
}

function decrypt(key: Bytes, iv: Bytes, ciphertext: Bytes, tag: Bytes, aad: Bytes): Bytes {
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return concat([decipher.update(ciphertext), decipher.final()]);
}

/**
 * Envelope encryption: each value gets its own data key, and the data key is
 * wrapped by a versioned master key.
 *
 * `context` is authenticated but not stored. Callers pass something that
 * identifies the owning row (for example `instance:<id>:INSTATIC_SECRET_KEY`),
 * so a ciphertext copied onto another row fails to decrypt.
 */
export function createSecretBox(keys: ReadonlyMap<number, Uint8Array>, currentVersion: number): SecretBox {
  const keyring = new Map<number, Bytes>();
  for (const [version, key] of keys) {
    if (key.length !== KEY_BYTES) {
      throw new SecretBoxError(`Master key version ${version} must be ${KEY_BYTES} bytes`);
    }
    keyring.set(version, new Uint8Array(key));
  }
  const currentKey = keyring.get(currentVersion);
  if (!currentKey) throw new SecretBoxError(`Master key version ${currentVersion} is not loaded`);

  return {
    currentVersion,

    seal(plaintext, context) {
      const aad = utf8.encode(`${FORMAT}:${currentVersion}:${context}`);
      const dataKey = randomBytesOf(KEY_BYTES);
      const wrapped = encrypt(currentKey, dataKey, aad);
      const body = encrypt(dataKey, utf8.encode(plaintext), aad);
      dataKey.fill(0);
      const value = [
        FORMAT,
        ...[wrapped.iv, wrapped.ciphertext, wrapped.tag, body.iv, body.ciphertext, body.tag].map(
          toBase64Url,
        ),
      ].join(".");
      return { value, keyVersion: currentVersion };
    },

    open(sealed, context) {
      const key = keyring.get(sealed.keyVersion);
      if (!key) throw new SecretBoxError(`Master key version ${sealed.keyVersion} is not loaded`);

      const [format, ...encoded] = sealed.value.split(".");
      if (!format || !READABLE_FORMATS.has(format) || encoded.length !== 6) {
        throw new SecretBoxError("Sealed value has an unrecognized format");
      }
      const [wrapIv, wrapped, wrapTag, bodyIv, body, bodyTag] = encoded.map(fromBase64Url) as [
        Bytes,
        Bytes,
        Bytes,
        Bytes,
        Bytes,
        Bytes,
      ];

      const aad = utf8.encode(`${format}:${sealed.keyVersion}:${context}`);
      try {
        const dataKey = decrypt(key, wrapIv, wrapped, wrapTag, aad);
        const plaintext = decrypt(dataKey, bodyIv, body, bodyTag, aad);
        dataKey.fill(0);
        return fromUtf8.decode(plaintext);
      } catch {
        // Never chain the underlying error; keep key material out of error paths.
        throw new SecretBoxError("Sealed value failed authentication");
      }
    },
  };
}

function decodeKey(encoded: string, label: string): Bytes {
  const key = new Uint8Array(Buffer.from(encoded, "base64"));
  if (key.length !== KEY_BYTES) {
    throw new SecretBoxError(`${label} must be base64 of exactly ${KEY_BYTES} bytes`);
  }
  return key;
}

/**
 * Reads:
 *   INSTATICKIT_MASTER_KEY            current key, base64 of 32 bytes
 *   INSTATICKIT_MASTER_KEY_VERSION    its version (default 1)
 *   INSTATICKIT_MASTER_KEY_PREVIOUS   retired keys still needed to decrypt, as `version:base64,...`
 */
export function secretBoxFromEnv(env: Record<string, string | undefined>): SecretBox {
  if (!env.INSTATICKIT_MASTER_KEY) throw new SecretBoxError("INSTATICKIT_MASTER_KEY is required");

  const currentVersion = Number(env.INSTATICKIT_MASTER_KEY_VERSION ?? "1");
  if (!Number.isInteger(currentVersion) || currentVersion < 1) {
    throw new SecretBoxError("INSTATICKIT_MASTER_KEY_VERSION must be a positive integer");
  }

  const keys = new Map<number, Uint8Array>([
    [currentVersion, decodeKey(env.INSTATICKIT_MASTER_KEY, "INSTATICKIT_MASTER_KEY")],
  ]);
  for (const entry of (env.INSTATICKIT_MASTER_KEY_PREVIOUS ?? "").split(",").filter(Boolean)) {
    const separator = entry.indexOf(":");
    const version = Number(entry.slice(0, separator));
    if (separator < 1 || !Number.isInteger(version) || version < 1) {
      throw new SecretBoxError("INSTATICKIT_MASTER_KEY_PREVIOUS entries must look like version:base64");
    }
    if (keys.has(version)) {
      throw new SecretBoxError(`Master key version ${version} is defined twice`);
    }
    keys.set(version, decodeKey(entry.slice(separator + 1), "INSTATICKIT_MASTER_KEY_PREVIOUS"));
  }

  return createSecretBox(keys, currentVersion);
}
