// MEMO-04 (docs/system-analytics/identity-access.md §Per-render memoization) —
// verifies `getSessionUser()` and Auth.js `jwt` callback share one per-render
// `users` query via `loadUserCached`, while re-reading across renders and on
// every call outside an RSC render.
import { beforeEach, describe, expect, it, vi } from "vitest";

type JwtCallback = (args: {
  token: Record<string, unknown>;
  user?: unknown;
}) => Promise<Record<string, unknown> | null>;

type SignInCallback = (args: {
  user: Record<string, unknown>;
  account: Record<string, unknown> | null;
  profile?: Record<string, unknown>;
}) => Promise<boolean | string>;

const {
  selectSpy,
  userRow,
  capturedConfig,
  capturedCallbacks,
  sessionTokenState,
  revocationResult,
  reconcileOidcSignInMock,
  resolveGithubEmailMock,
} = vi.hoisted(() => ({
  selectSpy: vi.fn(),
  userRow: {
    id: "user-1",
    role: "member" as const,
    accountStatus: "active" as "active" | "disabled" | "pending",
    email: "member@example.test",
    name: "Member",
    mustChangePassword: false,
    hasLocalPassword: true,
  },
  capturedConfig: {
    adapter: "UNSET" as unknown,
    configFn: null as
      | (() => {
          adapter?: unknown;
          callbacks?: {
            jwt?: JwtCallback;
            signIn?: SignInCallback;
          };
        })
      | null,
  },
  capturedCallbacks: {
    jwt: null as JwtCallback | null,
    signIn: null as SignInCallback | null,
  },
  sessionTokenState: {
    authProvider: "credentials" as string | undefined,
    oidcSub: undefined as string | undefined,
    oidcSid: undefined as string | undefined,
    sessionIssuedAtMs: undefined as number | undefined,
  },
  revocationResult: {
    revoked: false,
  },
  reconcileOidcSignInMock: vi.fn(),
  resolveGithubEmailMock: vi.fn(),
}));

vi.mock("react", async (importActual) => {
  const { emulatedReactCache } =
    await import("@/test-support/react-cache-emulation");

  return {
    ...(await importActual<typeof import("react")>()),
    cache: emulatedReactCache,
  };
});

vi.mock("@/lib/db/client", () => ({
  getDb: () => ({
    select: (...args: unknown[]) => {
      selectSpy(...args);

      return {
        from: (table: unknown) => ({
          where: () => {
            const tableName =
              typeof table === "object" && table !== null
                ? String(
                    (table as Record<symbol, unknown>)[
                      Symbol.for("drizzle:Name")
                    ] ?? "",
                  )
                : "";

            if (tableName === "oidc_logout_revocations") {
              const rows = revocationResult.revoked ? [{ id: "rev-1" }] : [];

              return Object.assign(Promise.resolve(rows), {
                limit: async () => rows,
              });
            }

            return Promise.resolve([userRow]);
          },
        }),
      };
    },
  }),
}));

vi.mock("next-auth", () => ({
  customFetch: Symbol("custom-fetch"),
  default: (
    configFn: () => {
      adapter?: unknown;
      callbacks?: {
        jwt?: JwtCallback;
        signIn?: SignInCallback;
      };
    },
  ) => {
    const config = configFn();

    capturedConfig.configFn = configFn;
    capturedConfig.adapter = config.adapter;
    capturedCallbacks.jwt = config.callbacks?.jwt ?? null;
    capturedCallbacks.signIn = config.callbacks?.signIn ?? null;

    return {
      handlers: {},
      auth: async () => {
        const jwt = configFn().callbacks?.jwt;
        const token = jwt
          ? await jwt({
              token: {
                id: userRow.id,
                authProvider: sessionTokenState.authProvider,
                oidcSub: sessionTokenState.oidcSub,
                oidcSid: sessionTokenState.oidcSid,
                sessionIssuedAtMs: sessionTokenState.sessionIssuedAtMs,
              },
            })
          : { id: userRow.id };

        return token
          ? {
              user: {
                id: token.id,
                authProvider: token.authProvider,
                oidcSub: token.oidcSub,
                oidcSid: token.oidcSid,
                sessionIssuedAtMs: token.sessionIssuedAtMs,
              },
            }
          : null;
      },
      signIn: vi.fn(),
      signOut: vi.fn(),
    };
  },
}));

vi.mock("@/lib/auth/oidc-sync", () => ({
  reconcileOidcSignIn: reconcileOidcSignInMock,
}));

vi.mock("@/lib/auth/providers", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/auth/providers")>();

  return {
    ...actual,
    resolveGithubVerifiedPrimaryEmail: resolveGithubEmailMock,
  };
});

vi.mock("@/lib/users", () => ({
  verifyCredentialAccount: vi.fn(),
}));

import { withEmulatedRender } from "@/test-support/react-cache-emulation";
import { resetAuthConfigCache } from "@/lib/auth/config";
import {
  getSessionUser,
  loadUserCached,
  requireActiveSession,
} from "@/lib/authz";

describe("session user per-render memoization (MEMO-04) and auth callbacks", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    resetAuthConfigCache();
    selectSpy.mockClear();
    reconcileOidcSignInMock.mockReset();
    resolveGithubEmailMock.mockReset();
    userRow.accountStatus = "active";
    userRow.mustChangePassword = false;
    userRow.hasLocalPassword = true;
    sessionTokenState.authProvider = "credentials";
    sessionTokenState.oidcSub = undefined;
    sessionTokenState.oidcSid = undefined;
    sessionTokenState.sessionIssuedAtMs = undefined;
    revocationResult.revoked = false;
  });

  it("MEMO-04 reads the users row once per render across two getSessionUser() calls and the jwt callback with zero revocation query for credentials", async () => {
    const [first, second, direct] = await withEmulatedRender(async () => {
      const a = await getSessionUser();
      const b = await getSessionUser();
      const c = await loadUserCached(userRow.id);

      return [a, b, c] as const;
    });

    expect(first?.id).toBe(userRow.id);
    expect(first?.hasLocalPassword).toBe(true);
    expect(second?.id).toBe(userRow.id);
    expect(direct?.id).toBe(userRow.id);
    expect(selectSpy).toHaveBeenCalledTimes(1);
  });

  it("MEMO-04 memoizes OIDC revocation lookup once per render and returns null when revoked", async () => {
    sessionTokenState.authProvider = "keycloak";
    sessionTokenState.oidcSub = "sub-1";
    sessionTokenState.oidcSid = "sid-1";
    sessionTokenState.sessionIssuedAtMs = 1_700_000_000_000;

    const okUser = await withEmulatedRender(async () => {
      const a = await getSessionUser();
      const b = await getSessionUser();

      return [a, b] as const;
    });

    expect(okUser[0]?.id).toBe(userRow.id);
    expect(okUser[1]?.id).toBe(userRow.id);
    // 1 query for users + 1 memoized query for oidc_logout_revocations
    expect(selectSpy).toHaveBeenCalledTimes(2);

    selectSpy.mockClear();
    revocationResult.revoked = true;

    const revokedUser = await withEmulatedRender(() => getSessionUser());

    expect(revokedUser).toBeNull();
  });

  it("MEMO-04 re-reads across two separate renders", async () => {
    await withEmulatedRender(() => getSessionUser());
    await withEmulatedRender(() => getSessionUser());

    expect(selectSpy).toHaveBeenCalledTimes(2);
  });

  it("MEMO-04 re-reads on every call outside a render", async () => {
    await loadUserCached(userRow.id);
    await loadUserCached(userRow.id);

    expect(selectSpy).toHaveBeenCalledTimes(2);
  });

  it("OIDC-08 runs in pure-JWT mode and preserves disabled users for ACCOUNT_INACTIVE", async () => {
    await getSessionUser();
    expect(capturedConfig.adapter).toBeUndefined();

    // Disabled user keeps JWT alive so requireActiveSession throws ACCOUNT_INACTIVE (403), not UNAUTHENTICATED (401)
    userRow.accountStatus = "disabled";
    const disabledSession = await withEmulatedRender(() => getSessionUser());

    expect(disabledSession?.accountStatus).toBe("disabled");
    await expect(
      withEmulatedRender(() => requireActiveSession()),
    ).rejects.toMatchObject({ code: "ACCOUNT_INACTIVE" });
  });

  it("rejects existing credentials sessions in SSO-only mode and enforces the persisted rotation when local login returns", async () => {
    userRow.mustChangePassword = true;
    vi.stubEnv("MAISTER_AUTH_LOCAL_ENABLED", "false");
    vi.stubEnv("MAISTER_OIDC_ISSUER", "https://idp.example.com/realms/m");
    vi.stubEnv("MAISTER_OIDC_CLIENT_ID", "cid");
    vi.stubEnv("MAISTER_OIDC_CLIENT_SECRET", "csec");
    resetAuthConfigCache();

    const ssoOnlyJwt = capturedConfig.configFn?.().callbacks?.jwt;

    for (const authProvider of ["credentials", undefined]) {
      await expect(
        ssoOnlyJwt?.({ token: { id: userRow.id, authProvider } }),
      ).resolves.toBeNull();
    }

    sessionTokenState.authProvider = "oidc";
    await expect(withEmulatedRender(requireActiveSession)).resolves.toMatchObject({
      id: userRow.id,
      mustChangePassword: true,
    });

    vi.stubEnv("MAISTER_AUTH_LOCAL_ENABLED", "true");
    sessionTokenState.authProvider = "credentials";
    await expect(withEmulatedRender(requireActiveSession)).rejects.toMatchObject({
      code: "PASSWORD_CHANGE_REQUIRED",
    });
  });

  it("callbacks.signIn pairs email/email_verified from the same claim source, integrates GitHub verified email, and fails closed on unexpected errors", async () => {
    vi.stubEnv(
      "MAISTER_AUTH_PROVIDERS",
      JSON.stringify([
        {
          id: "keycloak",
          kind: "oidc",
          name: "Keycloak",
          issuer: "https://idp.example.com/realms/m",
          clientId: "cid",
          clientSecret: "csec",
        },
        {
          id: "github",
          kind: "github",
          name: "GitHub",
          clientId: "gh-cid",
          clientSecret: "gh-csec",
        },
      ]),
    );
    resetAuthConfigCache();
    await getSessionUser();
    const freshSignIn = capturedConfig.configFn?.().callbacks?.signIn;

    expect(freshSignIn).toBeTypeOf("function");

    const makeIdToken = (payload: Record<string, unknown>) =>
      `hdr.${Buffer.from(JSON.stringify({ iss: "https://idp.example.com/realms/m", ...payload })).toString("base64url")}.sig`;

    // 1. UserInfo unverified different email MUST NOT inherit email_verified=true from id_token
    reconcileOidcSignInMock.mockResolvedValueOnce({
      ok: false,
      error: "email_unverified",
    });
    const res1 = await freshSignIn!({
      user: { id: "u", email: "ignored@example.com" },
      account: {
        provider: "keycloak",
        providerAccountId: "sub-1",
        id_token: makeIdToken({
          sub: "sub-1",
          email: "verified@example.com",
          email_verified: true,
        }),
      },
      profile: {
        email: "unverified-other@example.com",
      },
    });

    expect(res1).toBe("/login?error=email_unverified");
    expect(reconcileOidcSignInMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        email: "unverified-other@example.com",
        emailVerified: false,
      }),
    );

    // 2. UserInfo omitting email_verified for the SAME verified id_token email inherits true
    reconcileOidcSignInMock.mockResolvedValueOnce({
      ok: true,
      action: "updated",
      roleManagedByProvider: null,
      user: {
        id: "user-1",
        email: "verified@example.com",
        name: "Alice",
        image: null,
        role: "member",
        accountStatus: "active",
        mustChangePassword: false,
      },
    });
    const mutableUser: Record<string, unknown> = {};
    const res2 = await freshSignIn!({
      user: mutableUser,
      account: {
        provider: "keycloak",
        providerAccountId: "sub-1",
        id_token: makeIdToken({
          sub: "sub-1",
          email: "verified@example.com",
          email_verified: true,
          sid: "sid-99",
        }),
      },
      profile: {
        email: "VERIFIED@example.com",
        iss: "https://userinfo-issuer.example.test",
        sid: "userinfo-session",
      },
    });

    expect(res2).toBe(true);
    expect(reconcileOidcSignInMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        email: "VERIFIED@example.com",
        emailVerified: true,
        issuer: "https://idp.example.com/realms/m",
      }),
    );
    expect(mutableUser.oidcSid).toBe("sid-99");

    // 3. GitHub provider overrides email/emailVerified from /user/emails
    resolveGithubEmailMock.mockResolvedValueOnce({
      email: "octocat@github.example",
      emailVerified: true,
    });
    reconcileOidcSignInMock.mockResolvedValueOnce({
      ok: false,
      error: "pending",
    });
    const res3 = await freshSignIn!({
      user: {},
      account: {
        provider: "github",
        providerAccountId: "gh-123",
        access_token: "gho_secret",
      },
      profile: { email: null },
    });

    expect(res3).toBe("/login?error=pending");
    expect(resolveGithubEmailMock).toHaveBeenCalledWith("gho_secret");
    expect(reconcileOidcSignInMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        email: "octocat@github.example",
        emailVerified: true,
      }),
    );

    // 4. Unexpected throw from reconcileOidcSignIn fails closed to /login?error=oidc_error
    reconcileOidcSignInMock.mockRejectedValueOnce(new Error("db down"));
    const res4 = await freshSignIn!({
      user: {},
      account: {
        provider: "keycloak",
        providerAccountId: "sub-2",
        id_token: makeIdToken({ sub: "sub-2" }),
      },
      profile: { email: "bob@example.com", email_verified: true },
    });

    expect(res4).toBe("/login?error=oidc_error");
  });
});
