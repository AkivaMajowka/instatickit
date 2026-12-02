import type { ErrorCode, ErrorEnvelope } from "@instatickit/shared";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode | "NETWORK_ERROR",
    message: string,
    readonly fields: Record<string, string> = {},
  ) {
    super(message);
  }
}

async function send(method: string, path: string, init: { json?: unknown; form?: FormData } = {}): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(`/api/v1${path}`, {
      method,
      credentials: "same-origin",
      headers: init.json === undefined ? undefined : { "content-type": "application/json" },
      body: init.form ?? (init.json === undefined ? undefined : JSON.stringify(init.json)),
    });
  } catch {
    throw new ApiError(0, "NETWORK_ERROR", "InstaticKit could not be reached. Check your connection.");
  }
  if (!response.ok) {
    const envelope = (await response.json().catch(() => null)) as Partial<ErrorEnvelope> | null;
    throw new ApiError(
      response.status,
      envelope?.error?.code ?? "INTERNAL_ERROR",
      envelope?.error?.message ?? "Something went wrong. Try again.",
      envelope?.error?.fields,
    );
  }
  return response;
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await send(method, path, { json: body });
  if (response.status === 204) return undefined as T;
  return (await response.json().catch(() => null)) as T;
}

export const api = {
  get: <T>(path: string) => request<T>("GET", path),
  post: <T>(path: string, body?: unknown) => request<T>("POST", path, body),
  patch: <T>(path: string, body?: unknown) => request<T>("PATCH", path, body),
  /** A multipart upload, for files. */
  upload: async <T>(path: string, form: FormData) => (await (await send("POST", path, { form })).json()) as T,
  /** A POST whose answer is a file to save. */
  download: async (path: string, body: unknown): Promise<{ blob: Blob; filename: string }> => {
    const response = await send("POST", path, { json: body });
    const filename = /filename="([^"]+)"/.exec(response.headers.get("content-disposition") ?? "")?.[1] ?? "download";
    return { blob: await response.blob(), filename };
  },
};
