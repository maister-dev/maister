import "server-only";

import type {
  AuthConfig,
  GithubProviderConfig,
  OidcProviderConfig,
} from "@/lib/auth/config";
import type { Provider } from "next-auth/providers";
import type { OIDCConfig } from "next-auth/providers";

import { customFetch } from "@auth/core";
import Credentials from "next-auth/providers/credentials";
import GitHub from "next-auth/providers/github";
import pino from "pino";

import { isAllowedDiscoveredEndpointUrl } from "@/lib/auth/config";
import { getOidcSignInMetadata } from "@/lib/auth/oidc-discovery";
import { parseConfiguredAuthOrigin } from "@/lib/auth/safe-redirect";
import { MaisterError } from "@/lib/errors";

const log = pino({
  name: "auth-providers",
  level: process.env.LOG_LEVEL ?? "info",
});

const NON_LOCALHOST_LOOPBACK = new Set(["127.0.0.1", "[::1]", "::1"]);

/**
 * Next.js 16 `NextURL` rewrites `127.0.0.1` / `[::1]` to `localhost` inside
 * `NextRequest`, whereas Auth.js Server Actions (`signIn`) use standard `URL`
 * on `AUTH_URL`. When `AUTH_URL` points at a loopback IP, restore the exact
 * configured origin on the `/token` `redirect_uri` parameter so strict OIDC
 * IdPs (RFC 6749 §4.1.3) see the same `redirect_uri` sent to `/authorize`.
 */
export function createLoopbackAwareOAuthFetch(
  providerId: string,
  fetchImpl: typeof fetch = fetch,
  env: Record<string, string | undefined> = process.env,
): typeof fetch {
  return async (input, init) => {
    const configuredOrigin = parseConfiguredAuthOrigin(env);

    if (!configuredOrigin || !(init?.body instanceof URLSearchParams)) {
      return fetchImpl(input, init);
    }

    const configuredUrl = new URL(configuredOrigin);
    const redirect = URL.parse(init.body.get("redirect_uri") ?? "");
    const expectedPath = `/api/auth/callback/${providerId}`;

    if (
      NON_LOCALHOST_LOOPBACK.has(configuredUrl.hostname) &&
      redirect?.hostname === "localhost" &&
      redirect.protocol === configuredUrl.protocol &&
      redirect.port === configuredUrl.port &&
      redirect.pathname === expectedPath
    ) {
      const body = new URLSearchParams(init.body);

      body.set("redirect_uri", `${configuredOrigin}${expectedPath}`);

      return fetchImpl(input, { ...init, body });
    }

    return fetchImpl(input, init);
  };
}

function createOidcFetch(provider: OidcProviderConfig): typeof fetch {
  const fetchEndpoint = createLoopbackAwareOAuthFetch(provider.id);
  const discoveryUrl = new URL(provider.issuer);

  // oauth4webapi normalizes its lookup path before invoking customFetch.
  discoveryUrl.pathname =
    `${discoveryUrl.pathname}/.well-known/openid-configuration`.replace(
      "//",
      "/",
    );

  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method =
      init?.method ?? (input instanceof Request ? input.method : "GET");
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );

    if (
      method === "GET" &&
      url.href === discoveryUrl.href &&
      !headers.has("authorization")
    ) {
      const metadata = await getOidcSignInMetadata(provider);

      return Response.json({
        issuer: metadata.issuer,
        authorization_endpoint: metadata.authorizationEndpoint,
        token_endpoint: metadata.tokenEndpoint,
        userinfo_endpoint: metadata.userinfoEndpoint,
        jwks_uri: metadata.jwksUri,
        end_session_endpoint: metadata.endSessionEndpoint,
        authorization_response_iss_parameter_supported:
          metadata.authorizationResponseIssuerParameterSupported,
        code_challenge_methods_supported:
          metadata.codeChallengeMethodsSupported,
        id_token_signing_alg_values_supported:
          metadata.idTokenSigningAlgorithms,
      });
    }

    const endpoint =
      method === "POST"
        ? (provider.tokenUrl ??
          (await getOidcSignInMetadata(provider)).tokenEndpoint)
        : method === "GET"
          ? provider.userinfoUrl
          : undefined;

    if (
      !endpoint ||
      new URL(endpoint).href !== url.href ||
      !isAllowedDiscoveredEndpointUrl(
        url.href,
        provider.issuer,
        provider.allowInsecureHttp,
      )
    ) {
      log.warn(
        { providerId: provider.id, method },
        "[FIX:oidc-discovery] refused OIDC endpoint request",
      );
      throw new MaisterError(
        "CONFIG",
        `Disallowed OIDC endpoint request for ${provider.id}`,
      );
    }

    const upstreamSignal =
      init?.signal ?? (input instanceof Request ? input.signal : null);
    const timeout = AbortSignal.timeout(5_000);

    return fetchEndpoint(input, {
      ...init,
      cache: "no-store",
      redirect: "error",
      signal: upstreamSignal
        ? AbortSignal.any([upstreamSignal, timeout])
        : timeout,
    });
  };
}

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
    // Auth.js skips callback discovery as soon as either endpoint is
    // configured. A UserInfo-only override is supplied through discovery so
    // Auth.js still resolves the token endpoint.
    ...(cfg.tokenUrl && cfg.userinfoUrl ? { userinfo: cfg.userinfoUrl } : {}),
    ...(cfg.userinfoUrl ? { idToken: false } : {}),
    [customFetch]: createOidcFetch(cfg),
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
    [customFetch]: createLoopbackAwareOAuthFetch(cfg.id),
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
