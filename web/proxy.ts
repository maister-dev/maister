import NextAuth from "next-auth";
import { NextResponse } from "next/server";

import authConfig from "@/auth.config";
import {
  CONNECT_COMPUTER_PATH,
  CONNECT_PATH_HEADER,
  HOST_AUTH_CONTINUATION_COOKIE,
  HOST_AUTH_CONTINUATION_OPTIONS,
  parseConnectComputerReturnPath,
  resolveRequestPublicOrigin,
} from "@/lib/auth/safe-redirect";

const { auth } = NextAuth(authConfig);
const EXECUTION_HOST_ADMIN_PATH = "/admin/execution-host";
const EXECUTION_HOST_DENIED_PATH = "/access-denied/execution-host";
const PEEK_PARAMS = ["peek", "peekView", "peekNode"] as const;

export default auth(async (req) => {
  const { nextUrl } = req;
  const publicOrigin = resolveRequestPublicOrigin(req);
  const isLoggedIn = Boolean(req.auth);
  const isLoginPage = nextUrl.pathname === "/login";
  const connectPath =
    nextUrl.pathname === CONNECT_COMPUTER_PATH
      ? (parseConnectComputerReturnPath(nextUrl.pathname + nextUrl.search) ??
        CONNECT_COMPUTER_PATH)
      : null;

  if (nextUrl.pathname === "/host-authorization") return NextResponse.next();

  if (isLoginPage) {
    if (isLoggedIn && !nextUrl.searchParams.has("error")) {
      const connect = parseConnectComputerReturnPath(
        nextUrl.searchParams.get("callbackUrl"),
      );

      return NextResponse.redirect(new URL(connect ?? "/", publicOrigin));
    }

    return NextResponse.next();
  }

  if (!isLoggedIn) {
    const url = new URL("/login", publicOrigin);

    url.searchParams.set(
      "callbackUrl",
      connectPath ?? nextUrl.pathname + nextUrl.search,
    );
    const response = NextResponse.redirect(url);

    if (connectPath)
      response.cookies.set(
        HOST_AUTH_CONTINUATION_COOKIE,
        connectPath,
        HOST_AUTH_CONTINUATION_OPTIONS,
      );

    return response;
  }

  if (connectPath) {
    const headers = new Headers(req.headers);

    headers.set(CONNECT_PATH_HEADER, connectPath);
    const response = NextResponse.next({ request: { headers } });

    response.headers.set("Cache-Control", "private, no-store");
    response.headers.set("Referrer-Policy", "no-referrer");
    response.headers.set("X-Frame-Options", "DENY");
    response.headers.set("Content-Security-Policy", "frame-ancestors 'none'");

    return response;
  }

  if (
    nextUrl.pathname === EXECUTION_HOST_ADMIN_PATH ||
    nextUrl.pathname.startsWith(`${EXECUTION_HOST_ADMIN_PATH}/`)
  ) {
    const userId = req.auth?.user?.id;

    if (typeof userId !== "string") {
      return NextResponse.redirect(new URL("/login", publicOrigin));
    }

    const { hasActiveGlobalRoleById } = await import("@/lib/authz");

    if (!(await hasActiveGlobalRoleById(userId, "admin"))) {
      return NextResponse.rewrite(new URL(EXECUTION_HOST_DENIED_PATH, nextUrl));
    }
  }

  // Peek changes only the mounted client workbench. Keep the server's rendered
  // query stable across selections so a parent refresh retains its route tree.
  if (
    /^\/runs\/[^/]+\/?$/.test(nextUrl.pathname) &&
    PEEK_PARAMS.some((key) => nextUrl.searchParams.has(key))
  ) {
    const destination = nextUrl.clone();

    for (const key of PEEK_PARAMS) destination.searchParams.delete(key);

    return NextResponse.rewrite(destination);
  }

  if (req.headers.has(CONNECT_PATH_HEADER)) {
    const headers = new Headers(req.headers);

    headers.delete(CONNECT_PATH_HEADER);

    return NextResponse.next({ request: { headers } });
  }

  return NextResponse.next();
});

export const config = {
  matcher: ["/((?!api|_next/static|_next/image|favicon.ico|.*\\..*).*)"],
};
