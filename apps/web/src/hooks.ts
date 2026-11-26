import { useCallback, useEffect, useState } from "react";
import { ApiError, api } from "./api";

export type Resource<T> =
  | { state: "loading" }
  | { state: "error"; error: ApiError }
  | { state: "ready"; data: T };

/** Loads `path`; a null path loads nothing and stays "loading" (for data the user may not see). */
export function useResource<T>(path: string | null): [Resource<T>, () => void] {
  const [resource, setResource] = useState<Resource<T>>({ state: "loading" });
  const [version, setVersion] = useState(0);

  useEffect(() => {
    if (path === null) return;
    let cancelled = false;
    api
      .get<T>(path)
      .then((data) => !cancelled && setResource({ state: "ready", data }))
      .catch((error: unknown) => {
        if (cancelled) return;
        setResource({
          state: "error",
          error: error instanceof ApiError ? error : new ApiError(0, "INTERNAL_ERROR", "Unexpected error."),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [path, version]);

  return [resource, useCallback(() => setVersion((value) => value + 1), [])];
}

/** Tracks a form submission and maps API validation errors onto fields. */
export function useSubmit<A extends unknown[]>(action: (...args: A) => Promise<void>) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});

  const submit = useCallback(
    async (...args: A) => {
      setPending(true);
      setError(null);
      setFields({});
      try {
        await action(...args);
      } catch (caught) {
        const apiError = caught instanceof ApiError ? caught : null;
        setFields(apiError?.fields ?? {});
        setError(apiError?.message ?? "Something went wrong. Try again.");
      } finally {
        setPending(false);
      }
    },
    [action],
  );

  return { submit, pending, error, fields };
}

/**
 * Re-fetches a resource on an interval while `shouldPoll` says so, for pages
 * that show work in progress. Stops on its own once the work is done.
 */
export function usePolledResource<T>(path: string, shouldPoll: (data: T) => boolean, intervalMs = 1500): [Resource<T>, () => void] {
  const [resource, reload] = useResource<T>(path);
  const polling = resource.state === "ready" && shouldPoll(resource.data);
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(reload, intervalMs);
    return () => clearInterval(timer);
  }, [polling, reload, intervalMs]);
  return [resource, reload];
}
