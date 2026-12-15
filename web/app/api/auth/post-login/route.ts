import "server-only";

import { NextRequest, NextResponse } from "next/server";
import pino from "pino";

import {
  HOST_AUTH_CONTINUATION_COOKIE,
  HOST_AUTH_CONTINUATION_OPTIONS,
  parseConnectComputerReturnPath,
  resolveRequestPublicOrigin,
  sanitizeRelativeRedirect,
} from "@/lib/auth/safe-redirect";
import { getSessionUser, isPasswordChangeEnforced } from "@/lib/authz";
import { resolveLandingRoute } from "@/lib/navigation/landing";

const log = pino({
  name: "api-auth-post-login",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function GET(req: NextRequest): Promise<NextResponse> {
  const origin = resolveRequestPublicOrigin(req);
  const user = await getSessionUser();
  const next = req.nextUrl.searchParams.get("next");
  const continuation = parseConnectComputerReturnPath(next);
  const returnQuery = continuation
    ? "next=" + encodeURIComponent(continuation)
    : "";
  const invalidationQuery = returnQuery ? "&" + returnQuery : "";

  if (!user) {
    return NextResponse.redirect(
      new URL(
        "/api/auth/session-invalidated?reason=none" + invalidationQuery,
        origin,
      ),
      {
        status: 302,
        headers: { "Cache-Control": "no-store" },
      },
    );
  }

  if (user.accountStatus !== "active") {
    const reason = user.accountStatus === "disabled" ? "disabled" : "pending";

    return NextResponse.redirect(
      new URL(
        `/api/auth/session-invalidated?reason=${reason}` + invalidationQuery,
        origin,
      ),
      { status: 302, headers: { "Cache-Control": "no-store" } },
    );
  }

  if (isPasswordChangeEnforced(user)) {
    const response = NextResponse.redirect(
      new URL(
        returnQuery ? "/change-password?" + returnQuery : "/change-password",
        origin,
      ),
      {
        status: 302,
        headers: { "Cache-Control": "no-store" },
      },
    );

    if (continuation)
      response.cookies.set(
        HOST_AUTH_CONTINUATION_COOKIE,
        continuation,
        HOST_AUTH_CONTINUATION_OPTIONS,
      );

    return response;
  }

  const safeNext = sanitizeRelativeRedirect(next);
  const destination = resolveLandingRoute(safeNext, user.role);

  log.debug(
    { userId: user.id, role: user.role, hasDeepLink: safeNext !== "/" },
    "[FIX:auth-redirect] resolved post-login landing",
  );

  const response = NextResponse.redirect(new URL(`${origin}${destination}`), {
    status: 302,
    headers: { "Cache-Control": "no-store" },
  });

  if (req.cookies.has(HOST_AUTH_CONTINUATION_COOKIE))
    response.cookies.set(HOST_AUTH_CONTINUATION_COOKIE, "", {
      ...HOST_AUTH_CONTINUATION_OPTIONS,
      maxAge: 0,
    });

  return response;
}
