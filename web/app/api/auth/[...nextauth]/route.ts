import { NextRequest } from "next/server";
import pino from "pino";

import { handlers } from "@/auth";
import { getConfiguredProvider } from "@/lib/auth/config";
import { readBoundedStreamBytes } from "@/lib/auth/http-body";
import {
  hasSameAuthOrigin,
  POST_LOGIN_PATH,
  resolveRequestPublicOrigin,
  sanitizeRelativeRedirect,
} from "@/lib/auth/safe-redirect";

const log = pino({
  name: "api-auth-callback",
  level: process.env.LOG_LEVEL ?? "info",
});

const MAX_AUTH_POST_BYTES = 64 * 1024;
const PROVIDER_CALLBACK_PREFIX = "/api/auth/callback/";

async function withPublicOrigin(
  req: NextRequest,
  publicOrigin: string,
): Promise<NextRequest | null> {
  const isBodyless = req.method === "GET" || req.method === "HEAD";

  if (isBodyless && req.nextUrl.origin === publicOrigin) {
    return req;
  }

  const targetUrl = new URL(
    `${publicOrigin}${req.nextUrl.pathname}${req.nextUrl.search}`,
  );
  const headers = new Headers(req.headers);

  headers.set("x-forwarded-host", targetUrl.host);
  headers.set("x-forwarded-proto", targetUrl.protocol.replace(/:$/, ""));

  if (isBodyless) {
    return new NextRequest(targetUrl, {
      method: req.method,
      headers,
    });
  }

  const contentLengthHeader = req.headers.get("content-length");

  if (contentLengthHeader !== null) {
    const contentLength = Number(contentLengthHeader);

    if (
      !Number.isFinite(contentLength) ||
      contentLength < 0 ||
      contentLength > MAX_AUTH_POST_BYTES
    ) {
      return null;
    }
  }

  const body = await readBoundedStreamBytes(req.body, MAX_AUTH_POST_BYTES);

  if (body === null) {
    return null;
  }

  return new NextRequest(targetUrl, {
    method: req.method,
    headers,
    body: body.byteLength > 0 ? Buffer.from(body) : undefined,
  });
}

function externalLoginRecovery(
  req: NextRequest,
  target: URL,
  origin: URL,
): URL | null {
  if (!req.nextUrl.pathname.startsWith(PROVIDER_CALLBACK_PREFIX)) return null;

  const error = target.searchParams.get("error");
  const refused = target.pathname === "/login" && error !== null;
  const authJsError = target.pathname === "/api/auth/error";
  const authJsRetry = target.pathname === "/api/auth/signin";

  if (!refused && !authJsError && !authJsRetry) return null;

  const providerId = req.nextUrl.pathname.slice(
    PROVIDER_CALLBACK_PREFIX.length,
  );

  if (!getConfiguredProvider(providerId)) return null;

  const cookieName =
    origin.protocol === "https:"
      ? "__Secure-authjs.callback-url"
      : "authjs.callback-url";
  const callbackUrl = req.cookies.get(cookieName)?.value;
  let next = "/";

  if (callbackUrl && URL.canParse(callbackUrl, origin)) {
    const callback = new URL(callbackUrl, origin);

    if (
      hasSameAuthOrigin(callback, origin) &&
      callback.pathname === POST_LOGIN_PATH
    ) {
      next = sanitizeRelativeRedirect(callback.searchParams.get("next"));
    }
  }

  const login = new URL("/login", origin);

  login.searchParams.set("error", error ?? "oidc_error");
  if (next !== "/") login.searchParams.set("callbackUrl", next);

  log.debug(
    { providerId, hasDeepLink: next !== "/" },
    "[FIX:auth-redirect] returning to login after external sign-in refusal",
  );

  return login;
}

function finalizeAuthRedirect(
  req: NextRequest,
  response: Response,
  publicOrigin: string,
): Response {
  const location = response.headers.get("location");

  if (
    !location ||
    response.status < 300 ||
    response.status >= 400 ||
    !URL.canParse(location, publicOrigin)
  ) {
    return response;
  }

  const target = new URL(location, publicOrigin);
  const origin = new URL(publicOrigin);

  if (!hasSameAuthOrigin(target, origin)) return response;

  const recovery = externalLoginRecovery(req, target, origin);

  if (!recovery && target.origin === origin.origin) return response;

  const headers = new Headers(response.headers);

  headers.set(
    "location",
    recovery?.href ??
      `${origin.origin}${target.pathname}${target.search}${target.hash}`,
  );
  if (recovery) headers.set("cache-control", "no-store");

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function GET(req: NextRequest) {
  const publicOrigin = resolveRequestPublicOrigin(req);
  const normalized = await withPublicOrigin(req, publicOrigin);

  if (!normalized) {
    return new Response("Payload Too Large", { status: 413 });
  }

  const response = await handlers.GET(normalized);

  return finalizeAuthRedirect(req, response, publicOrigin);
}

export async function POST(req: NextRequest) {
  const publicOrigin = resolveRequestPublicOrigin(req);
  const normalized = await withPublicOrigin(req, publicOrigin);

  if (!normalized) {
    return new Response("Payload Too Large", { status: 413 });
  }

  const response = await handlers.POST(normalized);

  return finalizeAuthRedirect(req, response, publicOrigin);
}
