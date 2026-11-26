import {
  AGENT_HEADERS,
  AGENT_PATHS,
  claimResponseSchema,
  enrollResponseSchema,
  signAgentRequest,
  type AgentKeyPair,
  type ClaimedCommand,
  type CommandResultRequest,
  type EnrollResponse,
  type HostFacts,
  type ManagedResource,
} from "@instatickit/agent-protocol";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export class InstaticKitError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "InstaticKitError";
  }
}

async function ensureOk(response: Response): Promise<void> {
  if (response.ok) return;
  const body = (await response.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
  throw new InstaticKitError(response.status, body?.error?.code ?? "HTTP_ERROR", body?.error?.message ?? response.statusText);
}

/** Signs a request with the agent key and sends it to InstaticKit. */
async function send(
  fetchImpl: FetchLike,
  baseUrl: string,
  path: string,
  body: unknown,
  auth: { hostId: string; privateKeyPem: string; extraHeaders?: Record<string, string> },
  signal?: AbortSignal,
): Promise<Response> {
  const text = JSON.stringify(body);
  const headers = {
    "content-type": "application/json",
    ...signAgentRequest({ privateKeyPem: auth.privateKeyPem, hostId: auth.hostId, method: "POST", path, body: text }),
    ...auth.extraHeaders,
  };
  return fetchImpl(`${baseUrl}${path}`, { method: "POST", headers, body: text, signal });
}

export async function enrollAgent(input: {
  fetch?: FetchLike;
  baseUrl: string;
  token: string;
  keys: AgentKeyPair;
  facts: HostFacts;
}): Promise<EnrollResponse> {
  const response = await send(
    input.fetch ?? fetch,
    input.baseUrl,
    AGENT_PATHS.enroll,
    { token: input.token, facts: input.facts },
    {
      // The host ID does not exist yet; the server identifies the agent by the key it registers.
      hostId: "enrolling",
      privateKeyPem: input.keys.privateKeyPem,
      extraHeaders: { [AGENT_HEADERS.publicKey]: input.keys.publicKey },
    },
  );
  await ensureOk(response);
  return enrollResponseSchema.parse(await response.json());
}

/**
 * On InstaticKit's own server: connects with the secret this agent wrote into the volume it
 * shares with the app, instead of an enrollment token.
 */
export async function localEnrollAgent(input: {
  fetch?: FetchLike;
  baseUrl: string;
  localSecret: string;
  keys: AgentKeyPair;
  facts: HostFacts;
}): Promise<EnrollResponse> {
  const response = await send(
    input.fetch ?? fetch,
    input.baseUrl,
    AGENT_PATHS.localEnroll,
    { localSecret: input.localSecret, facts: input.facts },
    { hostId: "enrolling", privateKeyPem: input.keys.privateKeyPem, extraHeaders: { [AGENT_HEADERS.publicKey]: input.keys.publicKey } },
  );
  await ensureOk(response);
  return enrollResponseSchema.parse(await response.json());
}

export class InstaticKitClient {
  private readonly fetchImpl: FetchLike;

  constructor(
    private readonly options: { baseUrl: string; hostId: string; privateKeyPem: string; fetch?: FetchLike },
  ) {
    this.fetchImpl = options.fetch ?? fetch;
  }

  private post(path: string, body: unknown, signal?: AbortSignal) {
    return send(this.fetchImpl, this.options.baseUrl, path, body, this.options, signal);
  }

  async heartbeat(facts: HostFacts, signal?: AbortSignal, inventory?: ManagedResource[]): Promise<void> {
    await ensureOk(await this.post(AGENT_PATHS.heartbeat, inventory ? { facts, inventory } : { facts }, signal));
  }

  /** Long-polls for up to `waitMs` for the next command. */
  async claim(waitMs: number, signal?: AbortSignal): Promise<ClaimedCommand | null> {
    const response = await this.post(AGENT_PATHS.claim, { waitMs }, signal);
    await ensureOk(response);
    return claimResponseSchema.parse(await response.json()).command;
  }

  /** Returns false when InstaticKit discarded the result because the command was reassigned. */
  async submitResult(result: CommandResultRequest, signal?: AbortSignal): Promise<boolean> {
    const response = await this.post(AGENT_PATHS.result, result, signal);
    if (response.status === 409) return false;
    await ensureOk(response);
    return true;
  }
}
