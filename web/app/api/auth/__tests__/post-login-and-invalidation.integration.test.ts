import { NextRequest } from "next/server";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mockState = vi.hoisted(() => ({
  sessionUser: null as {
    id: string;
    role: "admin" | "member" | "viewer";
    accountStatus: "active" | "pending" | "disabled";
    mustChangePassword: boolean;
  } | null,
  proxyAuth: null as { user?: { id?: string } } | null,
  authHandler: vi.fn<(req: NextRequest) => Promise<Response>>(),
}));

vi.mock("@/auth", () => ({
  handlers: { GET: mockState.authHandler, POST: mockState.authHandler },
}));

vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  getSessionUser: async () => mockState.sessionUser,
  hasActiveGlobalRoleById: vi.fn(async () => false),
}));

vi.mock("next-auth", () => ({
  default: () => ({
    auth: (
      handler: (
        req: NextRequest & { auth?: { user?: { id?: string } } | null },
      ) => unknown,
    ) => {
      return (req: NextRequest) => {
        const enriched = Object.assign(req, { auth: mockState.proxyAuth });

        return handler(enriched);
      };
    },
  }),
}));

describe("post-login landing & loop-free session invalidation (T13)", () => {
  let postLoginGet: (typeof import("@/app/api/auth/post-login/route"))["GET"];
  let invalidatedGet: (typeof import("@/app/api/auth/session-invalidated/route"))["GET"];
  let authGet: (typeof import("@/app/api/auth/[...nextauth]/route"))["GET"];
  let proxyFn: (req: NextRequest) => Promise<Response>;

  beforeAll(async () => {
    postLoginGet = (await import("@/app/api/auth/post-login/route")).GET;
    invalidatedGet = (await import("@/app/api/auth/session-invalidated/route"))
      .GET;
    authGet = (await import("@/app/api/auth/[...nextauth]/route")).GET;
    const proxyModule = await import("@/proxy");

    proxyFn = proxyModule.default as unknown as (
      req: NextRequest,
    ) => Promise<Response>;
  });

  beforeEach(async () => {
    vi.unstubAllEnvs();
    const { resetAuthConfigCache } = await import("@/lib/auth/config");

    resetAuthConfigCache();
    mockState.sessionUser = null;
    mockState.proxyAuth = null;
    mockState.authHandler.mockReset();
  });

  it("serves only the manual recovery link when the desktop bootstrap cannot validate its origin", async () => {
    const { GET: bootstrap } =
      await import("@/app/(auth)/host-authorization/route");
    const path = "/host-authorization?launch=" + "a".repeat(43);
    const headers = { "sec-fetch-dest": "document" };

    vi.stubEnv("AUTH_URL", "https://browser-auth.example.test");
    const foreign = bootstrap(
      new Request("https://other.example.test" + path, {
        headers: {
          ...headers,
          host: "other.example.test",
          "x-forwarded-host": "browser-auth.example.test",
        },
      }),
    );

    expect(foreign.status).toBe(403);
    expect(foreign.headers.get("cache-control")).toBe("private, no-store");
    const fallback = await foreign.text();

    expect(fallback).toContain('href="/connect-computer"');
    expect(fallback).not.toContain("<script");
    vi.stubEnv("AUTH_URL", "http://localhost");
    expect(
      bootstrap(new Request("http://localhost" + path, { headers })).status,
    ).toBe(503);
  });

  it("IT-HBA-09 preserves a public computer-review destination through login and session invalidation", async () => {
    const origin = "https://browser-auth.example.test";
    const next = `/connect-computer?flow=${"a".repeat(43)}`;

    vi.stubEnv("AUTH_URL", origin);
    const toLogin = await proxyFn(new NextRequest(origin + next));
    const login = new URL(toLogin.headers.get("location")!);

    expect(login.origin).toBe(origin);
    expect(login.searchParams.get("callbackUrl")).toBe(next);
    const cookie = toLogin.headers.get("set-cookie")?.split(";")[0] ?? "";

    expect(cookie.startsWith("__Host-maister-host-continuation=")).toBe(true);

    mockState.proxyAuth = { user: { id: "browser-user" } };
    expect(
      (await proxyFn(new NextRequest(login))).headers.get("location"),
    ).toBe(origin + next);
    const activeReview = await proxyFn(new NextRequest(origin + next));

    expect(activeReview.headers.get("content-security-policy")).toBe(
      "frame-ancestors 'none'",
    );
    expect(activeReview.headers.get("set-cookie")).toBeNull();
    mockState.sessionUser = {
      id: "browser-user",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    };
    const loggedIn = await postLoginGet(
      new NextRequest(
        origin + "/api/auth/post-login?next=" + encodeURIComponent(next),
        {
          headers: { cookie },
        },
      ),
    );

    expect(loggedIn.headers.get("location")).toBe(origin + next);
    expect(
      loggedIn.cookies.get("__Host-maister-host-continuation")?.value,
    ).toBe("");

    const invalidated = await invalidatedGet(
      new NextRequest(
        origin + "/api/auth/session-invalidated?reason=session_revoked",
        {
          headers: {
            cookie:
              cookie +
              "; __Host-maister-host-review-00000000-0000-4000-8000-000000000001=sample",
          },
        },
      ),
    );
    const retry = new URL(invalidated.headers.get("location")!);

    expect(retry.searchParams.get("callbackUrl")).toBe(next);
    expect(retry.searchParams.get("error")).toBe("session_revoked");
    expect(invalidated.headers.get("set-cookie")).toContain(
      "__Host-maister-host-review-00000000-0000-4000-8000-000000000001=;",
    );
    expect(
      invalidated.cookies.get("__Host-maister-host-continuation")?.value,
    ).toBe("");
  });

  it("IT-HBA-09 carries only the exact pending desktop binding through a stale JWT and password change", async () => {
    const origin = "https://browser-auth.example.test";

    vi.stubEnv("AUTH_URL", origin);
    const flow = "a".repeat(43);
    const path = "/connect-computer?flow=" + flow;
    const candidate = "__Host-maister-host-auth-" + flow;
    const unrelated = "__Host-maister-host-auth-" + "b".repeat(43);

    mockState.proxyAuth = { user: { id: "stale-browser-user" } };
    const page = await proxyFn(new NextRequest(origin + path));

    expect(
      page.headers.get("x-middleware-request-x-maister-connect-path"),
    ).toBe(path);
    const post =
      origin + "/api/auth/post-login?next=" + encodeURIComponent(path);
    const expired = await postLoginGet(new NextRequest(post));
    const invalidated = await invalidatedGet(
      new NextRequest(expired.headers.get("location")!, {
        headers: { cookie: candidate + "=fixture; " + unrelated + "=other" },
      }),
    );

    expect(
      new URL(invalidated.headers.get("location")!).searchParams.get(
        "callbackUrl",
      ),
    ).toBe(path);
    expect(invalidated.cookies.has(candidate)).toBe(false);
    expect(invalidated.cookies.get(unrelated)?.value).toBe("");
    mockState.sessionUser = {
      id: "browser-user",
      role: "member",
      accountStatus: "active",
      mustChangePassword: true,
    };
    const enforced = await postLoginGet(new NextRequest(post));

    expect(
      new URL(enforced.headers.get("location")!).searchParams.get("next"),
    ).toBe(path);
  });

  it("IT-OIDC-10: GET /api/auth/post-login honors NAV-02 role landing, status redirects, Cache-Control, and ignores spoofed X-Forwarded-Host", async () => {
    const GET = postLoginGet;

    // Unauthenticated -> /api/auth/session-invalidated?reason=none (clears stale cookie)
    const unauth = await GET(
      new NextRequest("http://localhost:3000/api/auth/post-login"),
    );

    expect(unauth.status).toBe(302);
    expect(unauth.headers.get("cache-control")).toContain("no-store");
    const unauthLoc = new URL(unauth.headers.get("location")!);

    expect(unauthLoc.pathname + unauthLoc.search).toBe(
      "/api/auth/session-invalidated?reason=none",
    );

    // Disabled / pending / mustChangePassword redirects
    mockState.sessionUser = {
      id: "u-disabled",
      role: "member",
      accountStatus: "disabled",
      mustChangePassword: false,
    };
    const disabledRes = await GET(
      new NextRequest("http://localhost:3000/api/auth/post-login"),
    );

    expect(disabledRes.status).toBe(302);
    expect(disabledRes.headers.get("cache-control")).toContain("no-store");
    const disabledLoc = new URL(disabledRes.headers.get("location")!);

    expect(disabledLoc.pathname + disabledLoc.search).toBe(
      "/api/auth/session-invalidated?reason=disabled",
    );

    mockState.sessionUser = {
      id: "u-pending",
      role: "member",
      accountStatus: "pending",
      mustChangePassword: false,
    };
    const pendingRes = await GET(
      new NextRequest("http://localhost:3000/api/auth/post-login"),
    );

    expect(pendingRes.status).toBe(302);
    expect(pendingRes.headers.get("cache-control")).toContain("no-store");
    const pendingLoc = new URL(pendingRes.headers.get("location")!);

    expect(pendingLoc.pathname + pendingLoc.search).toBe(
      "/api/auth/session-invalidated?reason=pending",
    );

    mockState.sessionUser = {
      id: "u-must-change",
      role: "member",
      accountStatus: "active",
      mustChangePassword: true,
    };
    const changePwRes = await GET(
      new NextRequest("http://localhost:3000/api/auth/post-login"),
    );

    expect(changePwRes.status).toBe(302);
    expect(changePwRes.headers.get("cache-control")).toContain("no-store");
    expect(new URL(changePwRes.headers.get("location")!).pathname).toBe(
      "/change-password",
    );

    // Hybrid user with mustChangePassword=true in SSO-only mode bypasses /change-password and lands on /work
    vi.stubEnv("MAISTER_AUTH_LOCAL_ENABLED", "false");
    vi.stubEnv("MAISTER_OIDC_ISSUER", "https://idp.example.com/realms/m");
    vi.stubEnv("MAISTER_OIDC_CLIENT_ID", "cid");
    vi.stubEnv("MAISTER_OIDC_CLIENT_SECRET", "csec");
    const { resetAuthConfigCache } = await import("@/lib/auth/config");

    resetAuthConfigCache();
    const ssoOnlyRes = await GET(
      new NextRequest("http://localhost:3000/api/auth/post-login"),
    );

    expect(ssoOnlyRes.status).toBe(302);
    expect(new URL(ssoOnlyRes.headers.get("location")!).pathname).toBe("/work");

    vi.unstubAllEnvs();
    resetAuthConfigCache();

    // Active admin -> /
    mockState.sessionUser = {
      id: "u-admin",
      role: "admin",
      accountStatus: "active",
      mustChangePassword: false,
    };
    const adminRes = await GET(
      new NextRequest("http://localhost:3000/api/auth/post-login"),
    );

    expect(adminRes.status).toBe(302);
    expect(adminRes.headers.get("cache-control")).toContain("no-store");
    expect(new URL(adminRes.headers.get("location")!).pathname).toBe("/");

    // Active member -> /work
    mockState.sessionUser = {
      id: "u-member",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    };
    const memberRes = await GET(
      new NextRequest("http://localhost:3000/api/auth/post-login"),
    );

    expect(memberRes.status).toBe(302);
    expect(memberRes.headers.get("cache-control")).toContain("no-store");
    expect(new URL(memberRes.headers.get("location")!).pathname).toBe("/work");

    // Explicit deep link preserved
    const deepRes = await GET(
      new NextRequest(
        "http://localhost:3000/api/auth/post-login?next=%2Fprojects%2Fdemo%3Ftab%3Dboard",
      ),
    );

    expect(deepRes.status).toBe(302);
    const deepLoc = new URL(deepRes.headers.get("location")!);

    expect(deepLoc.pathname + deepLoc.search).toBe("/projects/demo?tab=board");

    // Malicious external redirect sanitized to safe role landing route
    const evilRes = await GET(
      new NextRequest(
        "http://localhost:3000/api/auth/post-login?next=https%3A%2F%2Fevil.test%2Fphish",
      ),
    );

    expect(evilRes.status).toBe(302);
    expect(evilRes.headers.get("location")).toBe("http://localhost:3000/work");

    const ambiguousPath = encodeURIComponent("/projects/..//work");
    const canonicalRes = await GET(
      new NextRequest(
        `http://localhost:3000/api/auth/post-login?next=${ambiguousPath}`,
      ),
    );

    expect(canonicalRes.status).toBe(302);
    expect(canonicalRes.headers.get("location")).toBe(
      "http://localhost:3000/work",
    );

    // Preserves validated Host header while ignoring spoofed X-Forwarded-Host / X-Forwarded-Proto
    const hostRes = await GET(
      new NextRequest("http://localhost:3000/api/auth/post-login", {
        headers: {
          host: "127.0.0.1:58398",
          "x-forwarded-host": "attacker.example",
          "x-forwarded-proto": "https",
        },
      }),
    );

    expect(hostRes.status).toBe(302);
    expect(hostRes.headers.get("location")).toBe("http://127.0.0.1:58398/work");
  });

  it("preserves the original deep link on an external sign-in refusal", async () => {
    vi.stubEnv("AUTH_URL", "https://maister.example.test");
    vi.stubEnv("MAISTER_OIDC_ISSUER", "https://idp.example.test");
    vi.stubEnv("MAISTER_OIDC_ID", "keycloak");
    vi.stubEnv("MAISTER_OIDC_CLIENT_ID", "cid");
    vi.stubEnv("MAISTER_OIDC_CLIENT_SECRET", "csec");
    const origin = "https://maister.example.test";
    const target = "/projects/demo?tab=board#details";
    const callbackUrl = new URL("/api/auth/post-login", origin);

    callbackUrl.searchParams.set("next", target);
    mockState.authHandler.mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: {
          location: `${origin}/login?error=pending`,
          "set-cookie": "__Secure-authjs.state=; Path=/; Max-Age=0; Secure",
        },
      }),
    );

    const response = await authGet(
      new NextRequest(`${origin}/api/auth/callback/keycloak`, {
        headers: {
          cookie: `__Secure-authjs.callback-url=${encodeURIComponent(callbackUrl.href)}`,
        },
      }),
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      `${origin}/login?error=pending&callbackUrl=${encodeURIComponent(target)}`,
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.getSetCookie()).toEqual([
      "__Secure-authjs.state=; Path=/; Max-Age=0; Secure",
    ]);
  });

  it("IT-EDGE-OIDC-13: GET /api/auth/session-invalidated expires base + chunked Auth.js cookies with attributes and proxy.ts avoids redirect loops", async () => {
    const GET = invalidatedGet;

    const res = await GET(
      new NextRequest(
        "http://localhost:3000/api/auth/session-invalidated?reason=session_revoked",
        {
          headers: {
            cookie:
              "authjs.session-token.0=chunk0; __Secure-authjs.session-token.1=chunk1; other=keep",
          },
        },
      ),
    );

    expect(res.status).toBe(302);
    expect(res.headers.get("cache-control")).toContain("no-store");
    const loc = new URL(res.headers.get("location")!);

    expect(loc.pathname + loc.search).toBe("/login?error=session_revoked");

    const cookies = res.headers.getSetCookie();
    const baseCookie = cookies.find((c) =>
      c.startsWith("authjs.session-token="),
    );
    const secureCookie = cookies.find((c) =>
      c.startsWith("__Secure-authjs.session-token="),
    );
    const chunk0Cookie = cookies.find((c) =>
      c.startsWith("authjs.session-token.0="),
    );
    const chunk1Cookie = cookies.find((c) =>
      c.startsWith("__Secure-authjs.session-token.1="),
    );

    expect(baseCookie).toMatch(/Max-Age=0|1970/);
    expect(baseCookie).toContain("HttpOnly");
    expect(baseCookie).toMatch(/SameSite=Lax/i);
    expect(secureCookie).toMatch(/Max-Age=0|1970/);
    expect(secureCookie).toContain("Secure");
    expect(chunk0Cookie).toMatch(/Max-Age=0|1970/);
    expect(chunk1Cookie).toContain("Secure");
    expect(cookies.some((c) => c.startsWith("other="))).toBe(false);

    // reason=none redirects to clean /login without ?error= (local-only mode)
    const noneReason = await GET(
      new NextRequest(
        "http://localhost:3000/api/auth/session-invalidated?reason=none",
      ),
    );
    const noneLoc = new URL(noneReason.headers.get("location")!);

    expect(noneLoc.pathname).toBe("/login");
    expect(noneLoc.search).toBe("");

    // reason=disabled and reason=pending preserve exact error query
    for (const reason of ["disabled", "pending"] as const) {
      const r = await GET(
        new NextRequest(
          `http://localhost:3000/api/auth/session-invalidated?reason=${reason}`,
        ),
      );

      expect(
        new URL(r.headers.get("location")!).searchParams.get("error"),
      ).toBe(reason);
    }

    // Unknown/injected reason normalizes to session_revoked
    const badReason = await GET(
      new NextRequest(
        "http://localhost:3000/api/auth/session-invalidated?reason=evil_injection",
      ),
    );

    expect(
      new URL(badReason.headers.get("location")!).searchParams.get("error"),
    ).toBe("session_revoked");

    // proxy.ts allows /login?error=session_revoked even when stale req.auth is still present
    mockState.proxyAuth = { user: { id: "u-stale" } };

    const loginWithError = await proxyFn(
      new NextRequest("http://localhost:3000/login?error=session_revoked"),
    );

    expect(loginWithError.headers.get("location")).toBeNull();

    // Without ?error, logged-in user on /login still redirects to /
    const loginClean = await proxyFn(
      new NextRequest("http://localhost:3000/login"),
    );

    expect(loginClean.status).toBe(307);
    expect(new URL(loginClean.headers.get("location")!).pathname).toBe("/");
  });
});
