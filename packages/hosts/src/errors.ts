export type HostErrorCode =
  | "HOST_NOT_FOUND"
  | "HOST_NOT_PENDING"
  | "HOST_REVOKED"
  | "INVALID_ENROLLMENT_TOKEN"
  | "AGENT_KEY_IN_USE"
  | "INVALID_AGENT_KEY"
  | "COMMAND_CONFLICT"
  | "INVALID_COMMAND"
  | "SETUP_PENDING"
  | "NOT_INSTATICKIT_SERVER";

export class HostError extends Error {
  constructor(
    readonly code: HostErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "HostError";
  }
}

export type AgentAuthFailure =
  | "missing_headers"
  | "unknown_host"
  | "not_enrolled"
  | "revoked"
  | "clock_skew"
  | "bad_signature"
  | "bad_key"
  | "replay";

/** Kept apart from HostError so the API answers every case with the same 401. */
export class AgentAuthError extends Error {
  constructor(readonly reason: AgentAuthFailure) {
    super(`Agent authentication failed: ${reason}`);
    this.name = "AgentAuthError";
  }
}
