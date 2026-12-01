import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockState = vi.hoisted(() => ({
  sessionUser: null as {
    id: string;
    role: "admin" | "member" | "viewer";
    accountStatus: "active" | "pending" | "disabled";
    mustChangePassword: boolean;
  } | null,
  proxyAuth: null as { user?: { id?: string } } | null,
}));

vi.mock("@/lib/authz", () => ({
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
  beforeEach(() => {
    mockState.sessionUser = null;
    mockState.proxyAuth = null;
  });

  it("IT-OIDC-10: GET /api/auth/post-login honors NAV-02 role landing and safe relative deep links", async () => {
    const { GET } = await import("@/app/api/auth/post-login/route");

    // Unauthenticated -> /login
    const unauth = await GET(
      new NextRequest("http://localhost:3000/api/auth/post-login"),
    );

    expect(unauth.status).toBe(302);
    expect(new URL(unauth.headers.get("location")!).pathname).toBe("/login");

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
    expect(new URL(evilRes.headers.get("location")!).pathname).toBe("/work");

    // Preserves browser Host header (e.g. 127.0.0.1 vs localhost) so session cookies stay on-origin
    const hostRes = await GET(
      new NextRequest("http://localhost:3000/api/auth/post-login", {
        headers: { host: "127.0.0.1:58398" },
      }),
    );

    expect(hostRes.status).toBe(302);
    expect(hostRes.headers.get("location")).toBe("http://127.0.0.1:58398/work");
  });

  it("IT-EDGE-OIDC-13: GET /api/auth/session-invalidated expires Auth.js cookies and proxy.ts allows /login?error=... without redirect loop", async () => {
    const { GET } = await import("@/app/api/auth/session-invalidated/route");

    const res = await GET(
      new NextRequest(
        "http://localhost:3000/api/auth/session-invalidated?reason=session_revoked",
      ),
    );

    expect(res.status).toBe(302);
    expect(res.headers.get("cache-control")).toContain("no-store");
    const loc = new URL(res.headers.get("location")!);

    expect(loc.pathname + loc.search).toBe("/login?error=session_revoked");

    const cookies = res.headers.getSetCookie();

    expect(
      cookies.some(
        (c) =>
          c.startsWith("authjs.session-token=") &&
          (c.includes("Max-Age=0") || c.includes("1970")),
      ),
    ).toBe(true);
    expect(
      cookies.some(
        (c) =>
          c.startsWith("__Secure-authjs.session-token=") &&
          (c.includes("Max-Age=0") || c.includes("1970")),
      ),
    ).toBe(true);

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
    const proxyModule = await import("@/proxy");
    const proxyFn = proxyModule.default as unknown as (
      req: NextRequest,
    ) => Promise<Response>;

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
