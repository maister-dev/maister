import type { PersonalMemorySearchInput } from "./page-reader";

import { MaisterError } from "@/lib/errors";

function checkParams(
  params: URLSearchParams,
  allowed: readonly string[],
): void {
  const seen = new Set<string>();

  for (const [key] of params) {
    if (!allowed.includes(key) || (seen.has(key) && key !== "tag"))
      throw new MaisterError("CONFIG", "Invalid My Memory query parameters");
    seen.add(key);
  }
}

function positiveInteger(
  value: string | null,
  upper: number,
): number | undefined {
  if (value === null) return undefined;
  const parsed = Number(value);

  if (
    !/^[1-9][0-9]*$/.test(value) ||
    !Number.isSafeInteger(parsed) ||
    parsed > upper
  )
    throw new MaisterError("CONFIG", "Invalid My Memory page selector");

  return parsed;
}

export function personalSearchFromUrl(
  params: URLSearchParams,
): PersonalMemorySearchInput {
  checkParams(params, ["view", "q", "tag", "limit", "cursor"]);

  return {
    q: params.get("q") ?? undefined,
    tags: params.has("tag") ? params.getAll("tag") : undefined,
    limit: positiveInteger(params.get("limit"), 50),
    cursor: params.get("cursor") ?? undefined,
  };
}

export function personalFolderFromUrl(params: URLSearchParams) {
  checkParams(params, ["path", "limit", "cursor"]);

  return {
    path: params.get("path") ?? "",
    limit: positiveInteger(params.get("limit"), 50) ?? 20,
    cursor: params.get("cursor") ?? undefined,
  };
}

export function personalRevisionFromUrl(
  params: URLSearchParams,
): number | undefined {
  checkParams(params, ["revision"]);

  return positiveInteger(params.get("revision"), 2147483647);
}

export function personalConnectionFromUrl(params: URLSearchParams) {
  checkParams(params, ["revision", "direction", "limit", "cursor"]);
  const direction = params.get("direction") ?? "out";

  if (direction !== "in" && direction !== "out")
    throw new MaisterError(
      "CONFIG",
      "Invalid personal memory connection direction",
    );

  return {
    direction: direction as "in" | "out",
    revision: positiveInteger(params.get("revision"), 2147483647),
    limit: positiveInteger(params.get("limit"), 50),
    cursor: params.get("cursor") ?? undefined,
  };
}
