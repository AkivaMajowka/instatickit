import type { Context } from "hono";
import { getConnInfo } from "hono/bun";
import { BlockList, isIP } from "node:net";

export class TrustedProxyConfigError extends Error {}

/** Parses `10.0.0.0/8,fd00::/8`. A /0 range is refused: that would trust every client. */
export function parseTrustedProxies(value: string | undefined): BlockList | null {
  const entries = (value ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
  if (entries.length === 0) return null;

  const list = new BlockList();
  for (const entry of entries) {
    const [address, prefixText] = entry.split("/");
    const family = isIP(address ?? "");
    const prefix = Number(prefixText);
    const maxPrefix = family === 4 ? 32 : 128;
    if (!family || !Number.isInteger(prefix) || prefix < 1 || prefix > maxPrefix) {
      throw new TrustedProxyConfigError(`INSTATICKIT_TRUSTED_PROXY_CIDRS has an invalid range: ${entry}`);
    }
    list.addSubnet(address!, prefix, family === 4 ? "ipv4" : "ipv6");
  }
  return list;
}

/** `::ffff:172.18.0.5` is how Bun reports an IPv4 peer on a dual-stack socket: compare it as IPv4. */
function unmap(address: string): string {
  return address.replace(/^::ffff:(?=\d{1,3}(\.\d{1,3}){3}$)/i, "");
}

function isTrusted(address: string, trusted: BlockList): boolean {
  const family = isIP(address);
  return family !== 0 && trusted.check(address, family === 4 ? "ipv4" : "ipv6");
}

/**
 * The address to attribute a request to. X-Forwarded-For is honoured only when
 * the socket peer is a trusted proxy, and then read right to left, skipping
 * further trusted hops, so a client cannot spoof it by sending its own header.
 */
export function resolveClientAddress(
  rawPeer: string | undefined,
  forwardedFor: string | undefined,
  trusted: BlockList | null,
): string {
  if (!rawPeer) return "unknown";
  const peer = unmap(rawPeer);
  if (!trusted || !forwardedFor || !isTrusted(peer, trusted)) return peer;

  const hops = forwardedFor.split(",").map((hop) => unmap(hop.trim())).filter(Boolean);
  for (let index = hops.length - 1; index >= 0; index--) {
    const hop = hops[index]!;
    if (!isIP(hop)) return peer;
    if (!isTrusted(hop, trusted)) return hop;
  }
  return hops[0] ?? peer;
}

/** The address to rate-limit and attribute a request to. */
export function requestClientAddress(c: Context, trusted: BlockList | null): string {
  let peer: string | undefined;
  try {
    peer = getConnInfo(c).remote.address;
  } catch {
    // No socket information, for example in app.request() tests.
  }
  return resolveClientAddress(peer, c.req.header("x-forwarded-for"), trusted);
}
