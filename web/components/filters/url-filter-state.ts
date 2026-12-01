export type FilterValues = Record<string, string>;

export const DEFAULT_RESET_PARAMS = ["page", "cursor"] as const;

export interface BuildFilterUrlOptions<T extends FilterValues> {
  defaults: T;
  currentSearchParams?: URLSearchParams | Readonly<URLSearchParams>;
  preserveParams?: readonly string[];
  resetParams?: readonly string[];
}

function normalizeFilterValue(value: string, defaultValue: string): string {
  const trimmed = value.trim();

  if (trimmed === "" && defaultValue === "") return "";

  return value;
}

export function parseUrlFilters<T extends FilterValues>(
  searchParams: Pick<URLSearchParams, "get">,
  defaults: T,
): T {
  const parsed: Record<string, string> = {};

  for (const key of Object.keys(defaults)) {
    const raw = searchParams.get(key);

    parsed[key] = raw === null ? defaults[key]! : raw;
  }

  return parsed as T;
}

export function mergeFilterPatch<T extends FilterValues>(
  base: T,
  patch: Partial<T>,
): T {
  return { ...base, ...patch };
}

export function hasActiveFilters<T extends FilterValues>(
  values: T,
  defaults: T,
): boolean {
  for (const key of Object.keys(defaults)) {
    const defaultValue = defaults[key] ?? "";
    const currentValue = normalizeFilterValue(values[key] ?? "", defaultValue);

    if (currentValue !== defaultValue) return true;
  }

  return false;
}

export function buildFilterUrl<T extends FilterValues>(
  pathname: string,
  values: T,
  options: BuildFilterUrlOptions<T>,
): string {
  const {
    currentSearchParams,
    defaults,
    preserveParams = [],
    resetParams = DEFAULT_RESET_PARAMS,
  } = options;
  const resetSet = new Set(resetParams);
  const entries = new Map<string, readonly string[]>();

  if (currentSearchParams) {
    for (const key of preserveParams) {
      if (resetSet.has(key) || key in defaults) continue;
      const preserved = currentSearchParams.getAll(key);

      if (
        preserved.length > 1 ||
        (preserved.length === 1 && preserved[0] !== "")
      ) {
        entries.set(key, preserved);
      }
    }
  }

  for (const key of Object.keys(defaults)) {
    if (resetSet.has(key)) continue;
    const defaultValue = defaults[key] ?? "";
    const normalized = normalizeFilterValue(values[key] ?? "", defaultValue);

    if (normalized !== defaultValue) {
      entries.set(key, [normalized]);
    }
  }

  if (entries.size === 0) return pathname;

  const sortedKeys = [...entries.keys()].sort((a, b) => a.localeCompare(b));
  const params = new URLSearchParams();

  for (const key of sortedKeys) {
    for (const value of entries.get(key)!) params.append(key, value);
  }

  return `${pathname}?${params.toString()}`;
}
