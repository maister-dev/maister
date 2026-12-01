import "server-only";

import { NextRequest, NextResponse } from "next/server";
import pino from "pino";

import { resolveRequestPublicOrigin } from "@/lib/auth/safe-redirect";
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

export async function GET(req: NextRequest): Promise<NextResponse> {
  const origin = resolveRequestPublicOrigin(req);
  const rawReason = req.nextUrl.searchParams.get("reason") ?? "";
  const reason = OIDC_SIGN_IN_ERROR_CODES.has(rawReason)
    ? rawReason
    : "session_revoked";

  log.info(
    { reason },
    "[api-auth-session-invalidated] clearing session cookies",
  );

  const target = new URL("/login", origin);

  target.searchParams.set("error", reason);

  const response = NextResponse.redirect(target, {
    status: 302,
    headers: { "Cache-Control": "no-store" },
  });

  for (const cookie of AUTH_COOKIES_TO_CLEAR) {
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
