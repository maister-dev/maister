import { canonicalCommandJson } from "../../../runtime/command-json";

const FOLLOW_UP_DIGEST_RE = /^[a-f0-9]{64}$/u;

/** Return a stored follow-up command payload without its internal isolation digest,
 * or `null` if a malformed `isolationRequestDigest` is present. */
export function storedFollowUpPayload(
  payload: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!payload) return {};
  const { isolationRequestDigest, ...rest } = payload;

  if (
    isolationRequestDigest !== undefined &&
    (typeof isolationRequestDigest !== "string" ||
      !FOLLOW_UP_DIGEST_RE.test(isolationRequestDigest))
  )
    return null;

  return rest;
}

/** Canonical identity comparison between a stored follow-up command payload
 * (which may include `isolationRequestDigest` for protected sessions) and the
 * expected un-bound payload. */
export function matchesStoredFollowUpPayload(
  stored: Record<string, unknown> | null | undefined,
  expected: Record<string, unknown>,
): boolean {
  const clean = storedFollowUpPayload(stored);

  return (
    clean !== null &&
    canonicalCommandJson(clean) === canonicalCommandJson(expected)
  );
}
