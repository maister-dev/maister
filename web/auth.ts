import type { GlobalRole } from "@/lib/db/schema";

import { decodeJwt } from "jose";
import NextAuth from "next-auth";
import pino from "pino";
import { z } from "zod";

import { authConfig } from "@/auth.config";
import { findProviderById, loadAuthConfig } from "@/lib/auth/config";
import { saveOidcLogoutHint } from "@/lib/auth/oidc-logout-hints";
import { reconcileOidcSignIn } from "@/lib/auth/oidc-sync";
import {
  buildAuthProviders,
  resolveGithubVerifiedPrimaryEmail,
} from "@/lib/auth/providers";
import { isOidcSessionRevokedCached } from "@/lib/auth/revocation";
import { loadUserCached } from "@/lib/authz";
import { verifyCredentialAccount } from "@/lib/users";

const log = pino({ name: "auth", level: process.env.LOG_LEVEL ?? "info" });

const credentialsSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

function decodeIdTokenClaims(
  idToken: string | null | undefined,
): Record<string, unknown> {
  if (!idToken) return {};

  try {
    const claims = decodeJwt(idToken);

    return claims as Record<string, unknown>;
  } catch {
    return {};
  }
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

export const { handlers, auth, signIn, signOut } = NextAuth(() => {
  const runtimeConfig = loadAuthConfig();

  return {
    ...authConfig,
    // Pure JWT session strategy — intentionally omits DrizzleAdapter so
    // `reconcileOidcSignIn` is the sole transactional writer for users,
    // AES-256-GCM encrypted accounts, and project memberships (ADR-231).
    callbacks: {
      ...authConfig.callbacks,
      signIn: async ({ user, account, profile }) => {
        if (!account || account.provider === "credentials") {
          return true;
        }

        const provider = findProviderById(runtimeConfig, account.provider);

        if (!provider) {
          log.warn(
            { providerId: account.provider },
            "[auth.signIn] unknown external provider",
          );

          return "/login?error=oidc_error";
        }

        const idTokenClaims = decodeIdTokenClaims(account.id_token);
        const profileClaims =
          typeof profile === "object" && profile !== null
            ? (profile as Record<string, unknown>)
            : {};
        const mergedClaims: Record<string, unknown> = {
          ...idTokenClaims,
          ...profileClaims,
        };

        const providerAccountId =
          provider.kind === "oidc"
            ? idTokenClaims.sub
            : account.providerAccountId;

        if (typeof providerAccountId !== "string" || !providerAccountId.trim()) {
          log.warn(
            { providerId: provider.id },
            "[auth.signIn] missing provider subject identifier",
          );

          return "/login?error=oidc_error";
        }

        // Pair email and email_verified from the SAME claim source so an
        // unverified UserInfo email cannot inherit email_verified=true from
        // a different id_token email. When UserInfo omits email_verified for
        // the exact same email present and verified in id_token, honor id_token.
        const profileEmail = asString(profileClaims.email);
        const idTokenEmail = asString(idTokenClaims.email);
        let email: string | null;
        let emailVerified: boolean;

        if (profileEmail) {
          email = profileEmail;
          if (typeof profileClaims.email_verified === "boolean") {
            emailVerified = profileClaims.email_verified;
          } else if (
            idTokenEmail &&
            idTokenEmail.toLowerCase() === profileEmail.toLowerCase() &&
            idTokenClaims.email_verified === true
          ) {
            emailVerified = true;
          } else {
            emailVerified = false;
          }
        } else if (idTokenEmail) {
          email = idTokenEmail;
          emailVerified = idTokenClaims.email_verified === true;
        } else {
          email = asString(user.email);
          emailVerified = false;
        }

        if (provider.kind === "github" && account.access_token) {
          const ghEmail = await resolveGithubVerifiedPrimaryEmail(
            account.access_token,
          );

          if (ghEmail.email) {
            email = ghEmail.email;
            emailVerified = ghEmail.emailVerified;
          }
        }

        const providerUsername =
          asString(mergedClaims.preferred_username) ??
          asString(mergedClaims.login) ??
          null;
        const issuer =
          provider.kind === "oidc" && typeof idTokenClaims.iss === "string"
            ? idTokenClaims.iss
            : null;

        if (provider.kind === "oidc" && issuer !== provider.issuer) {
          log.warn(
            { providerId: provider.id },
            "[FIX:oidc-issuer] rejected mismatched ID token issuer",
          );

          return "/login?error=oidc_error";
        }
        const oidcSid =
          provider.kind === "oidc" && typeof idTokenClaims.sid === "string"
            ? idTokenClaims.sid
            : undefined;

        let reconciled: Awaited<ReturnType<typeof reconcileOidcSignIn>>;

        try {
          reconciled = await reconcileOidcSignIn({
            provider,
            providerAccountId,
            email,
            emailVerified,
            name: asString(mergedClaims.name) ?? asString(user.name),
            image:
              asString(mergedClaims.picture) ??
              asString(mergedClaims.avatar_url) ??
              asString(user.image),
            providerUsername,
            issuer,
            claims: mergedClaims,
            tokens: {
              type: account.type,
              accessToken: account.access_token ?? null,
              refreshToken: account.refresh_token ?? null,
              idToken: account.id_token ?? null,
              expiresAt: account.expires_at ?? null,
              tokenType: account.token_type ?? null,
              scope: account.scope ?? null,
              sessionState:
                typeof account.session_state === "string"
                  ? account.session_state
                  : null,
            },
          });
        } catch (err) {
          log.error(
            {
              providerId: provider.id,
              error: err instanceof Error ? err.message : String(err),
            },
            "[FIX:auth-signin-catch] unexpected external reconciliation error",
          );

          return "/login?error=oidc_error";
        }

        log.debug(
          {
            providerId: provider.id,
            ok: reconciled.ok,
            ...(reconciled.ok ? {} : { errorCode: reconciled.error }),
          },
          "[auth.signIn] external reconciliation result",
        );

        if (!reconciled.ok) {
          log.info(
            { providerId: provider.id, ok: false, errorCode: reconciled.error },
            "[auth.signIn] external sign-in refused",
          );

          return `/login?error=${reconciled.error}`;
        }

        const mutableUser = user as {
          id?: string;
          email?: string | null;
          name?: string | null;
          image?: string | null;
          role?: GlobalRole;
          mustChangePassword?: boolean;
          authProvider?: string;
          oidcSub?: string;
          oidcSid?: string;
          sessionIssuedAtMs?: number;
        };

        mutableUser.id = reconciled.user.id;
        mutableUser.email = reconciled.user.email;
        mutableUser.name = reconciled.user.name;
        mutableUser.image = reconciled.user.image;
        mutableUser.role = reconciled.user.role;
        mutableUser.mustChangePassword = reconciled.user.mustChangePassword;
        mutableUser.authProvider = provider.id;
        mutableUser.oidcSub = providerAccountId;
        mutableUser.oidcSid = oidcSid;
        mutableUser.sessionIssuedAtMs = Date.now();

        log.info(
          { providerId: provider.id, ok: true, userId: reconciled.user.id },
          "[auth.signIn] external sign-in accepted",
        );

        return true;
      },
      // Node-only JWT callback: re-read the live user status/role and check OIDC
      // back-channel revocations on every refresh. Returns null to invalidate.
      jwt: async ({ token, user, account }) => {
        if (user) {
          const u = user as {
            id?: string;
            role?: GlobalRole;
            mustChangePassword?: boolean;
            authProvider?: string;
            oidcSub?: string;
            oidcSid?: string;
            sessionIssuedAtMs?: number;
          };

          token.id = u.id;
          token.role = u.role ?? "member";
          token.mustChangePassword = u.mustChangePassword ?? false;
          token.authProvider = u.authProvider ?? "credentials";
          token.oidcSub = u.oidcSub;
          token.oidcSid = u.oidcSid;
          token.sessionIssuedAtMs = u.sessionIssuedAtMs ?? Date.now();

          const provider = u.authProvider
            ? findProviderById(runtimeConfig, u.authProvider)
            : undefined;

          if (
            provider?.kind === "oidc" &&
            provider.federatedLogout &&
            account?.id_token &&
            u.id &&
            u.oidcSub
          ) {
            token.oidcLogoutHintId = await saveOidcLogoutHint({
              userId: u.id,
              providerId: provider.id,
              providerAccountId: u.oidcSub,
              issuer: provider.issuer,
              idToken: account.id_token,
            });
          }

          return token;
        }

        const provider = token.authProvider ?? "credentials";

        if (provider === "credentials" && !runtimeConfig.localLoginEnabled) {
          log.info(
            { userId: token.id },
            "[FIX:credentials-disabled] expired local session while local login is disabled",
          );

          return null;
        }

        if (typeof token.id === "string") {
          const row = await loadUserCached(token.id);

          if (!row) {
            log.warn(
              {
                userId: token.id,
                authProvider: token.authProvider,
                reason: "user_missing",
              },
              "[auth.jwt] user gone — invalidating session",
            );

            return null;
          }

          if (
            typeof token.authProvider === "string" &&
            token.authProvider !== "credentials"
          ) {
            const revoked = await isOidcSessionRevokedCached(
              token.authProvider,
              typeof token.oidcSub === "string" ? token.oidcSub : null,
              typeof token.oidcSid === "string" ? token.oidcSid : null,
              typeof token.sessionIssuedAtMs === "number"
                ? token.sessionIssuedAtMs
                : null,
            );

            if (revoked) {
              log.warn(
                {
                  userId: token.id,
                  authProvider: token.authProvider,
                  reason: "session_revoked",
                },
                "[auth.jwt] OIDC session revoked — invalidating session",
              );

              return null;
            }
          }

          // Preserve non-active accounts on the JWT so requireActiveSession()
          // can surface 403 ACCOUNT_INACTIVE and layouts can redirect with the
          // exact reason (disabled/pending) instead of misreporting session_revoked.
          token.role = row.role;
          token.mustChangePassword = row.mustChangePassword;
        }

        return token;
      },
    },
    providers: buildAuthProviders(runtimeConfig, async (raw) => {
      const parsed = credentialsSchema.safeParse(raw);

      if (!parsed.success) {
        log.warn("credentials shape invalid");

        return null;
      }

      const result = await verifyCredentialAccount({
        email: parsed.data.email,
        password: parsed.data.password,
      });

      if (!result.ok) {
        log.warn(
          { email: parsed.data.email.toLowerCase(), reason: result.reason },
          "sign-in failed",
        );

        return null;
      }

      log.info(
        { email: result.user.email, role: result.user.role },
        "sign-in ok",
      );

      return {
        id: result.user.id,
        email: result.user.email,
        name: result.user.name,
        image: result.user.image,
        role: result.user.role,
        mustChangePassword: result.user.mustChangePassword,
        authProvider: "credentials",
        sessionIssuedAtMs: Date.now(),
      };
    }),
  };
});
