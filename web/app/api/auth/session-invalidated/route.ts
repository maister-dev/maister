import "server-only";

import { NextRequest, NextResponse } from "next/server";
import pino from "pino";

import {
  HOST_AUTH_CONTINUATION_COOKIE,
  parseConnectComputerReturnPath,
  resolveRequestPublicOrigin,
} from "@/lib/auth/safe-redirect";
import { OIDC_SIGN_IN_ERROR_CODES } from "@/lib/auth/types";

const log = pino({
  name: "api-auth-session-invalidated",
  level: process.env.LOG_LEVEL ?? "info",
});

const AUTH_COOKIES_TO_CLEAR = [
  { name: "authjs.session-token", secure: false },
  { name: "__Secure-authjs.session-token", secure: true },
  { name: "authjs.callback-url", secure: false },
  { name: "__Secure-authjs.callback-url", secure: true },
] as const;

const CHUNKED_AUTH_COOKIE_RE =
  /^(?:__Secure-)?authjs\.(?:session-token|callback-url)\.\d+$/;

export async function GET(req: NextRequest): Promise<NextResponse> {
  const origin = resolveRequestPublicOrigin(req);
  const rawReason = req.nextUrl.searchParams.get("reason") ?? "";
  const reason =
    rawReason === "none"
      ? null
      : OIDC_SIGN_IN_ERROR_CODES.has(rawReason)
        ? rawReason
        : "session_revoked";

  log.info(
    { reason: reason ?? "none" },
    "[api-auth-session-invalidated] clearing session cookies",
  );

  const target = new URL("/login", origin);
  const continuation = parseConnectComputerReturnPath(
    req.cookies.get(HOST_AUTH_CONTINUATION_COOKIE)?.value,
  );

  if (continuation) target.searchParams.set("callbackUrl", continuation);

  if (reason) {
    target.searchParams.set("error", reason);
  }

  const response = NextResponse.redirect(target, {
    status: 302,
    headers: { "Cache-Control": "no-store" },
  });

  const cookiesToClear: Array<{ name: string; secure: boolean }> = [
    ...AUTH_COOKIES_TO_CLEAR,
  ];
  const seen = new Set(cookiesToClear.map((c) => c.name));

  for (const incoming of req.cookies.getAll()) {
    if (
      (CHUNKED_AUTH_COOKIE_RE.test(incoming.name) ||
        /^__Host-maister-host-review-[a-f0-9-]{36}$/u.test(incoming.name)) &&
      !seen.has(incoming.name)
    ) {
      seen.add(incoming.name);
      cookiesToClear.push({
        name: incoming.name,
        secure:
          incoming.name.startsWith("__Secure-") ||
          incoming.name.startsWith("__Host-"),
      });
    }
  }

  for (const cookie of cookiesToClear) {
    response.cookies.set({
      name: cookie.name,
      value: "",
      path: "/",
      maxAge: 0,
      expires: new Date(0),
      httpOnly: true,
      sameSite: "lax",
      ...(cookie.secure ? { secure: true } : {}),
    });
  }

  return response;
}
