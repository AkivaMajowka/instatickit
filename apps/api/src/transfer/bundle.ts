import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCallback } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";

/**
 * The `.instatickit` file (design: feasibility doc §24). One line of magic, one
 * line of unencrypted JSON header (format, KDF parameters, IV: nothing about
 * the workspace), then the AES-256-GCM ciphertext of the gzipped snapshot, in
 * base64. The key comes from the owner's passphrase through scrypt.
 */

const MAGIC = "INSTATICKIT-EXPORT";
/** Exports made before the rename to InstaticKit start with this line instead; the format is the same. */
const LEGACY_MAGIC = "STUDIOHQ-EXPORT";
const FORMAT_VERSION = 1;
// scrypt N=2^17, r=8, p=1: about 128 MiB and a fraction of a second to derive.
const KDF = { name: "scrypt", N: 2 ** 17, r: 8, p: 1, keyLength: 32 } as const;
export const MIN_PASSPHRASE_LENGTH = 12;

type Header = {
  format: typeof MAGIC;
  version: number;
  kdf: { name: "scrypt"; N: number; r: number; p: number; salt: string };
  cipher: "aes-256-gcm";
  iv: string;
  tag: string;
};

export class BundleError extends Error {
  constructor(
    readonly code: "NOT_AN_EXPORT" | "UNSUPPORTED_VERSION" | "WRONG_PASSPHRASE_OR_DAMAGED",
    message: string,
  ) {
    super(message);
    this.name = "BundleError";
  }
}

function deriveKey(passphrase: string, salt: Buffer, params: { N: number; r: number; p: number }): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scryptCallback(passphrase.normalize("NFC"), salt, KDF.keyLength, { N: params.N, r: params.r, p: params.p, maxmem: 256 * 1024 * 1024 }, (error, key) =>
      error ? reject(error) : resolve(key),
    ),
  );
}

export async function sealBundle(snapshot: unknown, passphrase: string): Promise<Buffer> {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await deriveKey(passphrase, salt, KDF);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plaintext = gzipSync(Buffer.from(JSON.stringify(snapshot), "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const header: Header = {
    format: MAGIC,
    version: FORMAT_VERSION,
    kdf: { name: "scrypt", N: KDF.N, r: KDF.r, p: KDF.p, salt: salt.toString("base64") },
    cipher: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
  };
  return Buffer.from(`${MAGIC}\n${JSON.stringify(header)}\n${ciphertext.toString("base64")}\n`, "utf8");
}

export async function openBundle(file: Buffer | string, passphrase: string): Promise<unknown> {
  const text = typeof file === "string" ? file : file.toString("utf8");
  const [magic, headerLine, body] = text.split("\n");
  if ((magic !== MAGIC && magic !== LEGACY_MAGIC) || !headerLine || !body) throw new BundleError("NOT_AN_EXPORT", "This isn't an InstaticKit export file.");
  let header: Header;
  try {
    header = JSON.parse(headerLine) as Header;
  } catch {
    throw new BundleError("NOT_AN_EXPORT", "This isn't an InstaticKit export file.");
  }
  if (header.version !== FORMAT_VERSION || header.cipher !== "aes-256-gcm" || header.kdf?.name !== "scrypt") {
    throw new BundleError("UNSUPPORTED_VERSION", "This export was made by a different version of InstaticKit.");
  }
  // Refuse absurd KDF parameters rather than let a crafted file exhaust memory.
  if (header.kdf.N > 2 ** 20 || header.kdf.r > 16 || header.kdf.p > 4) throw new BundleError("NOT_AN_EXPORT", "This export's key parameters are out of range.");
  const key = await deriveKey(passphrase, Buffer.from(header.kdf.salt, "base64"), header.kdf);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(header.iv, "base64"));
    decipher.setAuthTag(Buffer.from(header.tag, "base64"));
    const plaintext = Buffer.concat([decipher.update(Buffer.from(body, "base64")), decipher.final()]);
    return JSON.parse(gunzipSync(plaintext).toString("utf8"));
  } catch {
    // GCM can't tell a wrong passphrase from a changed file, and neither should the message.
    throw new BundleError("WRONG_PASSPHRASE_OR_DAMAGED", "The passphrase is wrong, or the file was changed or damaged.");
  }
}
