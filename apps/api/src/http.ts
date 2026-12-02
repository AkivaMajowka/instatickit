import { AppError } from "@instatickit/shared";
import type { Context } from "hono";
import type { z } from "zod";

/** Parses a JSON body. Errors name fields and rules but never echo submitted values. */
export async function parseBody<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new AppError("VALIDATION_FAILED", 400, "The request body must be valid JSON.");
  }

  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;

  const fields: Record<string, string> = {};
  for (const issue of parsed.error.issues) {
    const key = issue.path.join(".") || "_";
    fields[key] ??= issue.message;
  }
  throw new AppError("VALIDATION_FAILED", 400, "Check the highlighted fields.", fields);
}

export function assertAllowed(allowed: boolean): void {
  if (!allowed) {
    throw new AppError("FORBIDDEN", 403, "Your role does not allow this action.");
  }
}
