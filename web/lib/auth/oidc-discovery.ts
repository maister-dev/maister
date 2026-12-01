import "server-only";

import type { OidcProviderConfig } from "@/lib/auth/config";

import pino from "pino";
import { z } from "zod";

import { isAllowedProviderUrl } from "@/lib/auth/config";
import { MaisterError } from "@/lib/errors";

const log = pino({
  name: "auth-oidc-discovery",
  level: process.env.LOG_LEVEL ?? "info",
});

const DEFAULT_TTL_MS = 15 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 5000;

const discoveryResponseSchema = z.object({
  issuer: z.string().min(1),
  jwks_uri: z.string().min(1).optional(),
  end_session_endpoint: z.string().min(1).optional(),
  authorization_endpoint: z.string().min(1).optional(),
  token_endpoint: z.string().min(1).optional(),
  userinfo_endpoint: z.string().min(1).optional(),
});

export interface OidcDiscoveryMetadata {
  issuer: string;
  jwksUri?: string;
  endSessionEndpoint?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  userinfoEndpoint?: string;
}

export interface OidcDiscoveryCacheOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  ttlMs?: number;
  timeoutMs?: number;
}

export interface OidcDiscoveryCache {
  getMetadata(provider: OidcProviderConfig): Promise<OidcDiscoveryMetadata>;
  clear(): void;
}

export function createOidcDiscoveryCache(
  options: OidcDiscoveryCacheOptions = {},
): OidcDiscoveryCache {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => Date.now());
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const entries = new Map<
    string,
    { metadata: OidcDiscoveryMetadata; expiresAt: number }
  >();
  const inflight = new Map<string, Promise<OidcDiscoveryMetadata>>();

  async function fetchDiscovery(
    provider: OidcProviderConfig,
  ): Promise<OidcDiscoveryMetadata> {
    const discoveryUrl = `${provider.issuer}/.well-known/openid-configuration`;

    if (!isAllowedProviderUrl(discoveryUrl, provider.allowInsecureHttp)) {
      throw new MaisterError(
        "CONFIG",
        `OIDC discovery URL for ${provider.id} is not permitted`,
      );
    }

    const res = await fetchImpl(discoveryUrl, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      log.warn(
        { providerId: provider.id, status: res.status },
        "[auth-oidc-discovery.fetchDiscovery] HTTP error",
      );
      throw new MaisterError(
        "CONFIG",
        `OIDC discovery failed for ${provider.id} (HTTP ${res.status})`,
      );
    }

    const json = await res.json();
    const parsed = discoveryResponseSchema.safeParse(json);

    if (!parsed.success) {
      log.warn(
        { providerId: provider.id },
        "[auth-oidc-discovery.fetchDiscovery] invalid discovery schema",
      );
      throw new MaisterError(
        "CONFIG",
        `Invalid OIDC discovery metadata for ${provider.id}`,
      );
    }

    const returnedIssuer = parsed.data.issuer.replace(/\/+$/, "");

    if (returnedIssuer !== provider.issuer) {
      log.warn(
        {
          providerId: provider.id,
          expected: provider.issuer,
          actual: returnedIssuer,
        },
        "[auth-oidc-discovery.fetchDiscovery] issuer mismatch",
      );
      throw new MaisterError(
        "CONFIG",
        `OIDC discovery issuer mismatch for ${provider.id}`,
      );
    }

    const jwksUri = provider.jwksUri ?? parsed.data.jwks_uri;
    const endSessionEndpoint =
      provider.endSessionUrl ?? parsed.data.end_session_endpoint;

    for (const [label, candidate] of [
      ["jwks_uri", jwksUri],
      ["end_session_endpoint", endSessionEndpoint],
    ] as const) {
      if (
        candidate &&
        !isAllowedProviderUrl(candidate, provider.allowInsecureHttp)
      ) {
        log.warn(
          { providerId: provider.id, field: label },
          "[auth-oidc-discovery.fetchDiscovery] disallowed endpoint scheme",
        );
        throw new MaisterError(
          "CONFIG",
          `Disallowed ${label} URL in OIDC discovery for ${provider.id}`,
        );
      }
    }

    const metadata: OidcDiscoveryMetadata = {
      issuer: returnedIssuer,
      jwksUri,
      endSessionEndpoint,
      authorizationEndpoint:
        provider.authorizationUrl ?? parsed.data.authorization_endpoint,
      tokenEndpoint: provider.tokenUrl ?? parsed.data.token_endpoint,
      userinfoEndpoint: provider.userinfoUrl ?? parsed.data.userinfo_endpoint,
    };

    log.info(
      {
        providerId: provider.id,
        hasJwks: Boolean(metadata.jwksUri),
        hasEndSession: Boolean(metadata.endSessionEndpoint),
      },
      "[auth-oidc-discovery.fetchDiscovery] discovery refreshed",
    );

    return metadata;
  }

  return {
    async getMetadata(provider) {
      // If both discovery-dependent endpoints are explicitly configured, skip network fetch.
      if (provider.jwksUri && provider.endSessionUrl) {
        return {
          issuer: provider.issuer,
          jwksUri: provider.jwksUri,
          endSessionEndpoint: provider.endSessionUrl,
          authorizationEndpoint: provider.authorizationUrl,
          tokenEndpoint: provider.tokenUrl,
          userinfoEndpoint: provider.userinfoUrl,
        };
      }

      const key = `${provider.id}:${provider.issuer}`;
      const cached = entries.get(key);

      if (cached && cached.expiresAt > now()) {
        log.debug(
          { providerId: provider.id },
          "[auth-oidc-discovery.getMetadata] cache hit",
        );

        return cached.metadata;
      }

      const existing = inflight.get(key);

      if (existing) return existing;

      log.debug(
        { providerId: provider.id },
        "[auth-oidc-discovery.getMetadata] cache miss — fetching",
      );

      const promise = fetchDiscovery(provider)
        .then((metadata) => {
          entries.set(key, { metadata, expiresAt: now() + ttlMs });

          return metadata;
        })
        .finally(() => {
          inflight.delete(key);
        });

      inflight.set(key, promise);

      return promise;
    },
    clear() {
      entries.clear();
      inflight.clear();
    },
  };
}

export const oidcDiscoveryCache = createOidcDiscoveryCache();

export function getOidcDiscoveryMetadata(
  provider: OidcProviderConfig,
): Promise<OidcDiscoveryMetadata> {
  return oidcDiscoveryCache.getMetadata(provider);
}

export function clearDiscoveryCache(): void {
  oidcDiscoveryCache.clear();
}
