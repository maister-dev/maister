export function parsePageParam(value: string | string[] | undefined): number {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return 1;
  const page = Number(value);

  return Number.isSafeInteger(page) && page > 0 ? page : 1;
}

export function resolveOffsetPage(
  requested: number,
  total: number,
  pageSize: number,
  maxPages = Number.MAX_SAFE_INTEGER,
): { page: number; pageCount: number } {
  const pageCount = Math.min(
    maxPages,
    Math.max(1, Math.ceil(total / pageSize)),
  );

  return { page: Math.min(pageCount, Math.max(1, requested)), pageCount };
}
