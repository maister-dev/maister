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

/**
 * Resolves the browser-facing origin for redirects using `X-Forwarded-Host` /
 * `Host` so Next.js custom-server loopback binding (`localhost` vs `127.0.0.1`)
 * or reverse proxies never bounce a browser across hostnames and drop cookies.
 */
export function resolveRequestPublicOrigin(
  req: Pick<Request, "headers"> & { nextUrl?: URL },
): string {
  const forwardedHost = req.headers
    .get("x-forwarded-host")
    ?.split(",")[0]
    ?.trim();
  const host = forwardedHost || req.headers.get("host")?.trim();

  if (host && !/[\s/\\]/.test(host)) {
    const forwardedProto = req.headers
      .get("x-forwarded-proto")
      ?.split(",")[0]
      ?.trim()
      .toLowerCase();
    const proto =
      forwardedProto === "https" || forwardedProto === "http"
        ? forwardedProto
        : req.nextUrl?.protocol === "https:"
          ? "https"
          : "http";

    return `${proto}://${host}`;
  }

  return req.nextUrl?.origin ?? "http://localhost:3000";
}
