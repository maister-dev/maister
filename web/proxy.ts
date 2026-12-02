import NextAuth from "next-auth";
import { NextResponse } from "next/server";

import authConfig from "@/auth.config";
import { resolveRequestPublicOrigin } from "@/lib/auth/safe-redirect";

const { auth } = NextAuth(authConfig);
const EXECUTION_HOST_ADMIN_PATH = "/admin/execution-host";
const EXECUTION_HOST_DENIED_PATH = "/access-denied/execution-host";
const PEEK_PARAMS = ["peek", "peekView", "peekNode"] as const;

export default auth(async (req) => {
  const { nextUrl } = req;
  const publicOrigin = resolveRequestPublicOrigin(req);
  const isLoggedIn = Boolean(req.auth);
  const isLoginPage = nextUrl.pathname === "/login";

  if (isLoginPage) {
    if (isLoggedIn && !nextUrl.searchParams.has("error")) {
      return NextResponse.redirect(new URL("/", publicOrigin));
    }

    return NextResponse.next();
  }

  if (!isLoggedIn) {
    const url = new URL("/login", publicOrigin);

    url.searchParams.set("callbackUrl", nextUrl.pathname + nextUrl.search);

    return NextResponse.redirect(url);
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
      return NextResponse.rewrite(
        new URL(EXECUTION_HOST_DENIED_PATH, nextUrl),
        { status: 403 },
      );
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

  return NextResponse.next();
});

export const config = {
  matcher: ["/((?!api|_next/static|_next/image|favicon.ico|.*\\..*).*)"],
};
