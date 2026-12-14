export const POST_LOGIN_PATH = "/api/auth/post-login";

export const CONNECT_PATH_HEADER = "x-maister-connect-path";
export const CONNECT_COMPUTER_PATH = "/connect-computer";
export const HOST_AUTH_CONTINUATION_COOKIE = "__Host-maister-host-continuation";
export const HOST_AUTH_CONTINUATION_OPTIONS = {
  httpOnly: true,
  secure: true,
  sameSite: "lax",
  path: "/",
  maxAge: 600,
} as const;

export function isHostAuthorizationCookie(name: string): boolean {
  return (
    name === HOST_AUTH_CONTINUATION_COOKIE ||
    /^__Host-maister-host-(?:review-[a-f0-9-]{36}|auth-[A-Za-z0-9_-]{43})$/u.test(
      name,
    )
  );
}

export function parseConnectComputerReturnPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;

  return /^\/connect-computer(?:\?flow=[A-Za-z0-9_-]{43})?$/u.test(raw)
    ? raw
    : null;
}

/**
 * Validates that a redirect target is a safe same-origin relative path.
 * Rejects absolute URLs (`https://...`), scheme-relative (`//...`), backslashes,
 * and ASCII control characters (CR/LF/NUL).
 */
export function sanitizeRelativeRedirect(raw: unknown): string {
  if (typeof raw !== "string") return "/";

  const trimmed = raw.trim();

  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return "/";
  }

  try {
    const parsed = new URL(trimmed, "http://maister.local");

    if (
      parsed.origin !== "http://maister.local" ||
      parsed.pathname.startsWith("//")
    ) {
      return "/";
    }

    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return "/";
  }
}

export const LOOPBACK_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "[::1]",
  "::1",
]);

export function hasSameAuthOrigin(target: URL, origin: URL): boolean {
  return (
    target.origin === origin.origin ||
    (target.protocol === origin.protocol &&
      target.port === origin.port &&
      LOOPBACK_HOSTS.has(target.hostname) &&
      LOOPBACK_HOSTS.has(origin.hostname))
  );
}

export function parseConfiguredAuthOrigin(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const configured = env.AUTH_URL;

  if (configured === undefined || configured === "") {
    return null;
  }

  if (configured.trim() !== configured || /[\r\n\t]/u.test(configured)) {
    return null;
  }

  try {
    const parsed = new URL(configured);

    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password ||
      parsed.href.includes("?") ||
      parsed.href.includes("#")
    ) {
      return null;
    }

    return parsed.origin;
  } catch {
    return null;
  }
}

function parseValidatedHostOrigin(
  rawHost: string | null | undefined,
  proto: "http" | "https",
): { origin: string; hostname: string } | null {
  const host = rawHost?.trim();

  if (!host || /[\s\\/?#@,\u0000-\u001f\u007f]/u.test(host)) {
    return null;
  }

  try {
    const parsed = new URL(`${proto}://${host}`);

    if (
      !parsed.hostname ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== "/" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      return null;
    }

    return { origin: parsed.origin, hostname: parsed.hostname.toLowerCase() };
  } catch {
    return null;
  }
}

/**
 * Resolves the canonical public origin for redirects and OAuth callbacks:
 * 1. When `AUTH_URL` is configured, returns its validated origin unconditionally
 *    (ignoring all forwarded/Host headers — docs/configuration.md).
 * 2. Otherwise, allows the validated HTTP `Host` header ONLY when it names a
 *    loopback host (`localhost` / `127.0.0.1` / `[::1]`) or matches `req.nextUrl.hostname`,
 *    so Next.js loopback binding preserves cookies without enabling arbitrary
 *    Host-header open redirects.
 */
export function resolveRequestPublicOrigin(
  req: Pick<Request, "headers"> & { nextUrl?: URL },
): string {
  const configuredOrigin = parseConfiguredAuthOrigin();

  if (configuredOrigin) {
    return configuredOrigin;
  }

  const proto: "http" | "https" =
    req.nextUrl?.protocol === "https:" ? "https" : "http";
  const hostParsed = parseValidatedHostOrigin(req.headers.get("host"), proto);
  const reqHostname = req.nextUrl?.hostname.toLowerCase();

  if (
    hostParsed &&
    (LOOPBACK_HOSTS.has(hostParsed.hostname) ||
      (reqHostname !== undefined && hostParsed.hostname === reqHostname))
  ) {
    return hostParsed.origin;
  }

  return req.nextUrl?.origin ?? "http://localhost:3000";
}

/**
 * Resolves the canonical public origin inside Server Actions from `AUTH_URL`,
 * falling back ONLY to a validated loopback HTTP `Host` header (never trusting
 * spoofable `X-Forwarded-*` or arbitrary remote hosts, and never downgrading
 * non-loopback HTTPS deployments to `http://`).
 */
export function resolveRequestOriginFromHeaders(
  hdrs: Pick<Headers, "get">,
): string | null {
  const configuredOrigin = parseConfiguredAuthOrigin();

  if (configuredOrigin) {
    return configuredOrigin;
  }

  const hostParsed = parseValidatedHostOrigin(hdrs.get("host"), "http");

  if (hostParsed && LOOPBACK_HOSTS.has(hostParsed.hostname)) {
    return hostParsed.origin;
  }

  return null;
}
