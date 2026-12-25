import type { ToolSpec } from "../specs/types";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type ResolvedRoute = {
  method: HttpMethod;
  path: string;
  body?: unknown;
};

function propertyIsNumeric(prop: unknown): boolean {
  if (typeof prop !== "object" || prop === null) return false;
  const type = (prop as { type?: unknown }).type;
  const numeric = (t: unknown) => t === "number" || t === "integer";

  return numeric(type) || (Array.isArray(type) && type.some(numeric));
}

// LLMs routinely emit numeric arguments as JSON strings ("0.8" instead of 0.8).
// The ext routes own input validation, so such a string would reach their
// strict z.number() gate and fail 422. Normalize every arg whose
// declared inputSchema type admits a number: a finite numeric string becomes a
// number; anything else (null, non-numeric string, an already-numeric value) is
// left untouched so genuinely bad input still surfaces at the route.
export function coerceNumericArgs(
  schema: ToolSpec["inputSchema"] | undefined,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const properties = schema?.properties;

  if (!properties) return args;

  const out: Record<string, unknown> = { ...args };

  for (const [key, value] of Object.entries(out)) {
    if (typeof value !== "string" || !propertyIsNumeric(properties[key])) {
      continue;
    }

    const trimmed = value.trim();

    if (trimmed === "") continue;
    const parsed = Number(trimmed);

    if (Number.isFinite(parsed)) out[key] = parsed;
  }

  return out;
}
