import type { ProviderId } from "@instatickit/shared";

/** How a provider call failed, so callers know whether retrying can help. */
export type ProviderErrorKind =
  | "auth_failed"
  | "rate_limited"
  | "not_found"
  | "conflict"
  | "invalid_request"
  | "transient"
  /** The request may or may not have applied. Reconcile before retrying. */
  | "unknown_outcome";

export class ProviderError extends Error {
  constructor(
    readonly providerId: ProviderId,
    readonly kind: ProviderErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}
