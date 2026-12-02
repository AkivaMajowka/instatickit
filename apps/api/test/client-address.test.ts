import { describe, expect, test } from "bun:test";
import { parseTrustedProxies, resolveClientAddress } from "../src/client-address";

const trusted = parseTrustedProxies("172.18.0.0/16, fd00::/8");

describe("resolveClientAddress", () => {
  test("uses the socket peer when no proxies are trusted", () => {
    expect(resolveClientAddress("203.0.113.9", "198.51.100.1", null)).toBe("203.0.113.9");
  });

  test("ignores X-Forwarded-For from an untrusted peer", () => {
    expect(resolveClientAddress("203.0.113.9", "198.51.100.1", trusted)).toBe("203.0.113.9");
  });

  test("takes the client from a trusted proxy", () => {
    expect(resolveClientAddress("172.18.0.5", "198.51.100.1", trusted)).toBe("198.51.100.1");
  });

  test("a client cannot spoof an address by prepending its own header", () => {
    expect(resolveClientAddress("172.18.0.5", "1.1.1.1, 198.51.100.1", trusted)).toBe("198.51.100.1");
  });

  test("skips chained trusted hops, including IPv6", () => {
    expect(resolveClientAddress("fd00::2", "198.51.100.1, 172.18.0.9", trusted)).toBe("198.51.100.1");
  });

  test("falls back to the peer on garbage", () => {
    expect(resolveClientAddress("172.18.0.5", "not-an-ip", trusted)).toBe("172.18.0.5");
  });

  test("unknown peer", () => {
    expect(resolveClientAddress(undefined, "198.51.100.1", trusted)).toBe("unknown");
  });

  test("an IPv4 peer in IPv6 form (as Bun reports it) is matched against IPv4 ranges", () => {
    expect(resolveClientAddress("::ffff:172.18.0.5", "198.51.100.1", trusted)).toBe("198.51.100.1");
    expect(resolveClientAddress("::ffff:203.0.113.9", "198.51.100.1", trusted)).toBe("203.0.113.9");
  });
});

describe("parseTrustedProxies", () => {
  test("empty means none", () => expect(parseTrustedProxies("")).toBeNull());
  test.each(["0.0.0.0/0", "::/0", "10.0.0.0", "10.0.0.0/33", "nope/8"])("rejects %s", (value) => {
    expect(() => parseTrustedProxies(value)).toThrow("invalid range");
  });
});
