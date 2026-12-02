type Window = { count: number; resetAt: number };

export type RateLimiter = {
  /** Records one attempt. Returns false once `key` is over `limit` in the window. */
  consume(key: string, limit: number, windowMs: number): boolean;
};

const SWEEP_THRESHOLD = 10_000;

/** In-process fixed window. Sufficient for the single API process the MVP runs. */
export function createRateLimiter(now: () => number = Date.now): RateLimiter {
  const windows = new Map<string, Window>();

  return {
    consume(key, limit, windowMs) {
      const time = now();
      if (windows.size >= SWEEP_THRESHOLD) {
        for (const [existing, window] of windows) {
          if (window.resetAt <= time) windows.delete(existing);
        }
      }
      const current = windows.get(key);
      if (!current || current.resetAt <= time) {
        windows.set(key, { count: 1, resetAt: time + windowMs });
        return true;
      }
      current.count += 1;
      return current.count <= limit;
    },
  };
}
