// MEMO-04 (docs/system-analytics/identity-access.md §Per-render memoization) —
// verifies `getSessionUser()` and Auth.js `jwt` callback share one per-render
// `users` query via `loadUserCached`, while re-reading across renders and on
// every call outside an RSC render.
import { beforeEach, describe, expect, it, vi } from "vitest";

const { selectSpy, userRow, capturedCallbacks, sessionTokenState, revocationResult } =
  vi.hoisted(() => ({
    selectSpy: vi.fn(),
    userRow: {
      id: "user-1",
      role: "member" as const,
      accountStatus: "active" as const,
      email: "member@example.test",
      name: "Member",
      mustChangePassword: false,
    },
    capturedCallbacks: {
      jwt: null as
        | ((args: {
            token: Record<string, unknown>;
            user?: unknown;
          }) => Promise<Record<string, unknown> | null>)
        | null,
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
  default: (
    configFn: () => { callbacks?: { jwt?: typeof capturedCallbacks.jwt } },
  ) => {
    const config = configFn();

    capturedCallbacks.jwt = config.callbacks?.jwt ?? null;

    return {
      handlers: {},
      auth: async () => {
        const token = capturedCallbacks.jwt
          ? await capturedCallbacks.jwt({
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

vi.mock("@auth/drizzle-adapter", () => ({
  DrizzleAdapter: vi.fn(() => ({})),
}));

vi.mock("@/lib/users", () => ({
  verifyCredentialAccount: vi.fn(),
}));

import { withEmulatedRender } from "@/test-support/react-cache-emulation";
import { getSessionUser, loadUserCached } from "@/lib/authz";

describe("session user per-render memoization (MEMO-04)", () => {
  beforeEach(() => {
    selectSpy.mockClear();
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
});
