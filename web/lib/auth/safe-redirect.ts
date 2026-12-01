/**
 * Validates that a redirect target is a safe same-origin relative path.
 * Rejects absolute URLs (`https://...`), scheme-relative (`//...`), backslashes,
 * and ASCII control characters (CR/LF/NUL).
 */
export function sanitizeRelativeRedirect(
  raw: string | null | undefined,
  fallback = "/",
): string {
  if (!raw) return fallback;
  const trimmed = raw.trim();

  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return fallback;
  }

  try {
    const parsed = new URL(trimmed, "http://maister.local");

    if (parsed.origin !== "http://maister.local") {
      return fallback;
    }

    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
}
