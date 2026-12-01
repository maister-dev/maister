import "server-only";

import type {
  AuthConfig,
  GithubProviderConfig,
  OidcProviderConfig,
} from "@/lib/auth/config";
import type { Provider } from "next-auth/providers";
import type { OIDCConfig } from "next-auth/providers";

import Credentials from "next-auth/providers/credentials";
import GitHub from "next-auth/providers/github";
import pino from "pino";

const log = pino({
  name: "auth-providers",
  level: process.env.LOG_LEVEL ?? "info",
});

export type CredentialsAuthorizeFn = (
  credentials: Partial<Record<"email" | "password", unknown>>,
) => Promise<{
  id: string;
  email: string;
  name: string | null;
  image: string | null;
  role: "admin" | "member" | "viewer";
  mustChangePassword: boolean;
  authProvider?: string;
  sessionIssuedAtMs?: number;
} | null>;

interface GithubEmailEntry {
  email?: unknown;
  primary?: unknown;
  verified?: unknown;
}

export async function resolveGithubVerifiedPrimaryEmail(
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ email: string | null; emailVerified: boolean }> {
  try {
    const res = await fetchImpl("https://api.github.com/user/emails", {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/vnd.github+json",
      },
      signal: AbortSignal.timeout(5_000),
    });

    if (!res.ok) {
      log.warn(
        { status: res.status },
        "[auth-providers.resolveGithubVerifiedPrimaryEmail] GitHub emails request failed",
      );

      return { email: null, emailVerified: false };
    }

    const entries = (await res.json()) as unknown;

    if (!Array.isArray(entries)) {
      return { email: null, emailVerified: false };
    }

    const parsed = entries.filter(
      (e): e is GithubEmailEntry =>
        typeof e === "object" &&
        e !== null &&
        typeof (e as GithubEmailEntry).email === "string",
    );

    const primary = parsed.find((e) => e.primary === true);

    if (primary && typeof primary.email === "string") {
      return {
        email: primary.email.trim().toLowerCase(),
        emailVerified: primary.verified === true,
      };
    }

    const verifiedFallback = parsed.find((e) => e.verified === true);

    if (verifiedFallback && typeof verifiedFallback.email === "string") {
      return {
        email: verifiedFallback.email.trim().toLowerCase(),
        emailVerified: true,
      };
    }

    return { email: null, emailVerified: false };
  } catch (err) {
    log.warn(
      { reason: err instanceof Error ? err.message : String(err) },
      "[auth-providers.resolveGithubVerifiedPrimaryEmail] fetch failed",
    );

    return { email: null, emailVerified: false };
  }
}

function buildGenericOidcProvider(
  cfg: OidcProviderConfig,
): OIDCConfig<Record<string, unknown>> {
  const provider: OIDCConfig<Record<string, unknown>> = {
    id: cfg.id,
    name: cfg.name,
    type: "oidc",
    issuer: cfg.issuer,
    clientId: cfg.clientId,
    clientSecret: cfg.clientSecret,
    checks: ["pkce", "state", "nonce"],
    authorization: cfg.authorizationUrl
      ? {
          url: cfg.authorizationUrl,
          params: { scope: cfg.scopes },
        }
      : {
          params: { scope: cfg.scopes },
        },
    ...(cfg.tokenUrl ? { token: cfg.tokenUrl } : {}),
    ...(cfg.userinfoUrl ? { userinfo: cfg.userinfoUrl } : {}),
    ...(cfg.jwksUri ? { jwks_endpoint: cfg.jwksUri } : {}),
    profile(profile) {
      return {
        id: String(profile.sub ?? ""),
        name:
          typeof profile.name === "string"
            ? profile.name
            : typeof profile.preferred_username === "string"
              ? profile.preferred_username
              : null,
        email: typeof profile.email === "string" ? profile.email : null,
        image: typeof profile.picture === "string" ? profile.picture : null,
      };
    },
  };

  return provider;
}

function buildGithubProvider(cfg: GithubProviderConfig): Provider {
  return GitHub({
    id: cfg.id,
    name: cfg.name,
    clientId: cfg.clientId,
    clientSecret: cfg.clientSecret,
    authorization: {
      params: {
        scope: cfg.scopes,
      },
    },
  });
}

export function buildAuthProviders(
  config: AuthConfig,
  authorizeCredentials: CredentialsAuthorizeFn,
): Provider[] {
  const providers: Provider[] = [];

  if (config.localLoginEnabled) {
    providers.push(
      Credentials({
        credentials: {
          email: { label: "Email", type: "email" },
          password: { label: "Password", type: "password" },
        },
        authorize: authorizeCredentials,
      }),
    );
  }

  for (const ext of config.providers) {
    if (ext.kind === "github") {
      providers.push(buildGithubProvider(ext));
    } else {
      providers.push(buildGenericOidcProvider(ext));
    }
  }

  return providers;
}
