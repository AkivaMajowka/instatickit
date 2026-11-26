export const INSTATIC_IMAGE_REPOSITORY = "ghcr.io/corebunch/instatic";

export class InstaticProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InstaticProfileError";
  }
}

/**
 * Release tags on GitHub carry a leading `v` (v0.0.21); image tags on GHCR do
 * not (0.0.21). Accepts either and returns the image tag. Floating tags such
 * as `latest` are rejected because deployments must be pinned.
 */
export function normalizeInstaticVersion(version: string): string {
  const tag = version.trim().replace(/^v/, "");
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag)) {
    throw new InstaticProfileError(`"${version}" is not a pinned Instatic release version`);
  }
  return tag;
}

export function instaticImageRef(version: string): string {
  return `${INSTATIC_IMAGE_REPOSITORY}:${normalizeInstaticVersion(version)}`;
}
