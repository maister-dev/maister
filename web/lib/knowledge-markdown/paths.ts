import { MaisterError } from "@/lib/errors-core";

export const MAX_PATH_BYTES = 512;
const MAX_PATH_DEPTH = 16;
const UNSAFE_CHARACTER = /[<>:"\\|?*%#\p{Cc}\p{Cs}]/u;
const RESERVED_BASENAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export type KnowledgePath = Readonly<{ path: string; key: string }>;

export function knowledgeLookupKey(value: string): string {
  return value.trim().toLowerCase().normalize("NFC");
}

export function normalizeKnowledgeTag(value: string): string {
  return knowledgeLookupKey(value.replace(/^[#\s]+/, ""));
}

function isSafePathSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    !segment.startsWith(".") &&
    !segment.endsWith(".") &&
    segment.trim() === segment &&
    !RESERVED_BASENAME.test(segment) &&
    !UNSAFE_CHARACTER.test(segment)
  );
}

export function normalizeKnowledgePath(input: string): KnowledgePath {
  const path = input.normalize("NFC");
  const key = knowledgeLookupKey(path);
  const components = path.split("/");
  const encoder = new TextEncoder();

  if (
    encoder.encode(path).length > MAX_PATH_BYTES ||
    encoder.encode(key).length > MAX_PATH_BYTES ||
    components.length > MAX_PATH_DEPTH ||
    !components.every(isSafePathSegment)
  ) {
    throw new MaisterError("CONFIG", "Invalid knowledge path");
  }

  return { path, key };
}
