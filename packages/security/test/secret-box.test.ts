import { describe, expect, test } from "bun:test";
import { createCipheriv, randomBytes } from "node:crypto";
import { createSecretBox, secretBoxFromEnv } from "../src";

const key = () => randomBytes(32);

/** A value as sealed before the rename: tag "shq1", key version 1. */
function sealLegacy(masterKey: Buffer, plaintext: string, context: string) {
  const aad = Buffer.from(`shq1:1:${context}`);
  const enc = (k: Buffer, data: Buffer) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", k, iv).setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
    return [iv, ciphertext, cipher.getAuthTag()];
  };
  const dataKey = randomBytes(32);
  return ["shq1", ...enc(masterKey, dataKey), ...enc(dataKey, Buffer.from(plaintext))].map((part) => (typeof part === "string" ? part : part.toString("base64url"))).join(".");
}

describe("SecretBox", () => {
  test("round-trips, including unicode", () => {
    const box = createSecretBox(new Map([[1, key()]]), 1);
    const sealed = box.seal("héllo wörld ✓", "ctx");
    expect(box.open(sealed, "ctx")).toBe("héllo wörld ✓");
  });

  test("does not contain the plaintext and is unique per call", () => {
    const box = createSecretBox(new Map([[1, key()]]), 1);
    const a = box.seal("super-secret", "ctx");
    const b = box.seal("super-secret", "ctx");
    expect(a.value).not.toContain("super-secret");
    expect(a.value).not.toBe(b.value);
  });

  test("a value moved to another row fails to decrypt", () => {
    const box = createSecretBox(new Map([[1, key()]]), 1);
    const sealed = box.seal("value", "instance:a:INSTATIC_SECRET_KEY");
    expect(() => box.open(sealed, "instance:b:INSTATIC_SECRET_KEY")).toThrow("failed authentication");
  });

  test("detects tampering in every segment", () => {
    const box = createSecretBox(new Map([[1, key()]]), 1);
    const sealed = box.seal("value", "ctx");
    const parts = sealed.value.split(".");
    for (let index = 1; index < parts.length; index++) {
      const tampered = [...parts];
      const bytes = Buffer.from(tampered[index]!, "base64url");
      bytes[0] = bytes[0]! ^ 0xff;
      tampered[index] = bytes.toString("base64url");
      expect(() => box.open({ ...sealed, value: tampered.join(".") }, "ctx")).toThrow(
        "failed authentication",
      );
    }
  });

  test("the wrong key fails", () => {
    const sealed = createSecretBox(new Map([[1, key()]]), 1).seal("value", "ctx");
    expect(() => createSecretBox(new Map([[1, key()]]), 1).open(sealed, "ctx")).toThrow(
      "failed authentication",
    );
  });

  test("a rotated keyring still opens old values and seals with the new key", () => {
    const oldKey = key();
    const sealedOld = createSecretBox(new Map([[1, oldKey]]), 1).seal("old", "ctx");
    const rotated = createSecretBox(new Map([[1, oldKey], [2, key()]]), 2);

    expect(rotated.open(sealedOld, "ctx")).toBe("old");
    expect(rotated.seal("new", "ctx").keyVersion).toBe(2);
  });

  test("a value cannot be relabelled to a different key version", () => {
    const shared = key();
    const box = createSecretBox(new Map([[1, shared], [2, shared]]), 1);
    const sealed = box.seal("value", "ctx");
    expect(() => box.open({ ...sealed, keyVersion: 2 }, "ctx")).toThrow("failed authentication");
  });

  test("an unloaded key version is reported", () => {
    const box = createSecretBox(new Map([[1, key()]]), 1);
    expect(() => box.open({ value: "ik1.a", keyVersion: 9 }, "ctx")).toThrow("version 9 is not loaded");
  });

  test("new values carry the ik1 tag, and values sealed under the old shq1 tag still open", () => {
    const shared = key();
    const box = createSecretBox(new Map([[1, shared]]), 1);
    const sealed = box.seal("value", "ctx");
    expect(sealed.value.startsWith("ik1.")).toBe(true);
    // An old value: the same scheme, with "shq1" as both the tag and the start of the AAD.
    const old = sealLegacy(shared, "value", "ctx");
    expect(box.open({ value: old, keyVersion: 1 }, "ctx")).toBe("value");
    // The tag is bound into the AAD: relabelling a value doesn't open it.
    expect(() => box.open({ value: old.replace(/^shq1/, "ik1"), keyVersion: 1 }, "ctx")).toThrow();
  });

  test("rejects a malformed value", () => {
    const box = createSecretBox(new Map([[1, key()]]), 1);
    expect(() => box.open({ value: "nope", keyVersion: 1 }, "ctx")).toThrow("unrecognized format");
  });
});

describe("secretBoxFromEnv", () => {
  const b64 = () => key().toString("base64");

  test("loads the current and previous keys", () => {
    const previous = b64();
    const old = secretBoxFromEnv({ INSTATICKIT_MASTER_KEY: previous });
    const sealed = old.seal("v", "ctx");
    const box = secretBoxFromEnv({
      INSTATICKIT_MASTER_KEY: b64(),
      INSTATICKIT_MASTER_KEY_VERSION: "2",
      INSTATICKIT_MASTER_KEY_PREVIOUS: `1:${previous}`,
    });
    expect(box.currentVersion).toBe(2);
    expect(box.open(sealed, "ctx")).toBe("v");
  });

  test("errors never echo the supplied key", () => {
    const bad = "this-is-not-a-valid-master-key";
    let message = "";
    try {
      secretBoxFromEnv({ INSTATICKIT_MASTER_KEY: bad });
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain("INSTATICKIT_MASTER_KEY must be base64");
    expect(message).not.toContain(bad);
  });

  test.each([
    [{}, "is required"],
    [{ INSTATICKIT_MASTER_KEY_VERSION: "0" }, "positive integer"],
    [{ INSTATICKIT_MASTER_KEY_PREVIOUS: "abc" }, "version:base64"],
  ])("rejects %j", (extra, message) => {
    const env = Object.keys(extra).length ? { INSTATICKIT_MASTER_KEY: b64(), ...extra } : {};
    expect(() => secretBoxFromEnv(env)).toThrow(message);
  });
});
