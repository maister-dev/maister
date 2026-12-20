import { TOOL_OP } from "./operation-manifest";

export class InvalidPathSegmentError extends Error {
  readonly field: string;

  constructor(field: string) {
    super(`Invalid path segment for ${field}`);
    this.name = "InvalidPathSegmentError";
    this.field = field;
  }
}

/**
 * Validates and percent-encodes a single URL path segment. Rejects empty
 * values, dot segments (`.` / `..`), path/query/fragment delimiters
 * (`/`, `\`, `?`, `#`), and ASCII control characters so caller arguments
 * cannot traverse across route prefixes or bypass toolset allowlists.
 */
export function encodePathSegment(
  value: unknown,
  field = "segment",
  opts?: { allowSlash?: boolean },
): string {
  if (
    (typeof value !== "string" && typeof value !== "number") ||
    (typeof value === "number" && !Number.isFinite(value))
  ) {
    throw new InvalidPathSegmentError(field);
  }
  const raw = String(value);
  const forbidden = opts?.allowSlash
    ? /[\\?#\u0000-\u001f\u007f]/
    : /[/\\?#\u0000-\u001f\u007f]/;

  if (
    raw.length === 0 ||
    raw.length > 512 ||
    raw === "." ||
    raw === ".." ||
    forbidden.test(raw) ||
    (opts?.allowSlash &&
      raw.split("/").some((part) => part === "." || part === ".."))
  ) {
    throw new InvalidPathSegmentError(field);
  }

  return encodeURIComponent(raw);
}

/**
 * Shared route builder for OpenAPI-manifest-backed tools (`space_*`, `initiative_*`).
 */
export function manifestTemplateRoute(
  name: string,
  args: Record<string, unknown>,
) {
  const binding = TOOL_OP[name]!;
  const path = binding.path.replace(/\{(\w+)\}/g, (_, key: string) =>
    encodePathSegment(args[key], key),
  );
  const body = Object.fromEntries(
    Object.entries(args).filter(
      ([key]) => key !== "ifMatch" && !binding.path.includes("{" + key + "}"),
    ),
  );

  if (binding.method === "patch") return { method: "PATCH" as const, path, body };
  if (binding.method === "post") return { method: "POST" as const, path, body };
  const query = new URLSearchParams(
    Object.entries(body)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]): [string, string] => [k, String(v)]),
  );

  return {
    method: "GET" as const,
    path: path + (query.size ? "?" + query : ""),
  };
}
