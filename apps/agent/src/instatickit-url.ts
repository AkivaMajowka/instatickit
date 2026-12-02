import { isIP } from "node:net";

export class InstaticKitUrlError extends Error {}

/**
 * Commands will carry secrets such as an instance's encryption key, so the
 * connection to InstaticKit must be encrypted. Plain HTTP is only accepted for
 * loopback addresses and single-label names (a Docker Compose service such as
 * `http://app:8080`), which never leave the machine or its private network.
 */
export function normalizeInstaticKitUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new InstaticKitUrlError(`"${raw}" is not a valid InstaticKit URL`);
  }
  if (url.username || url.password) throw new InstaticKitUrlError("The InstaticKit URL must not contain credentials");
  if (url.pathname !== "/" || url.search || url.hash) throw new InstaticKitUrlError("Use the InstaticKit origin only, without a path");

  const host = url.hostname.replace(/^\[|\]$/g, "");
  const local = host === "localhost" || host === "127.0.0.1" || host === "::1" || (!host.includes(".") && isIP(host) === 0);
  if (url.protocol === "http:" && !local) {
    throw new InstaticKitUrlError("InstaticKit must be reached over https unless it is on this machine or its Docker network");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new InstaticKitUrlError("Use an http(s) URL");
  return url.origin;
}
