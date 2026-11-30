import type { Key } from "react";

const EMPTY_OPTION_KEY = "__maister_select_empty__";
const VALUE_KEY_PREFIX = "v:";

export function selectOptionKey(value: string): string {
  return value === "" ? EMPTY_OPTION_KEY : `${VALUE_KEY_PREFIX}${value}`;
}

export function selectOptionValue(key: Key | null): string {
  if (key === null) return "";
  const raw = String(key);

  if (raw === EMPTY_OPTION_KEY) return "";

  return raw.startsWith(VALUE_KEY_PREFIX)
    ? raw.slice(VALUE_KEY_PREFIX.length)
    : raw;
}
