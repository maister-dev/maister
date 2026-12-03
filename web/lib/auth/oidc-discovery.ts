import "server-only";

import type { OidcProviderConfig } from "@/lib/auth/config";

import pino from "pino";
import { z } from "zod";

import {
  isAllowedDiscoveredEndpointUrl,
  isAllowedProviderUrl,
} from "@/lib/auth/config";
import { readBoundedUtf8Body } from "@/lib/auth/http-body";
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
  authorization_response_iss_parameter_supported: z.boolean().optional(),
  code_challenge_methods_supported: z.array(z.string()).optional(),
  id_token_signing_alg_values_supported: z.array(z.string()).optional(),
});

export interface OidcDiscoveryMetadata {
  issuer: string;
  jwksUri?: string;
  endSessionEndpoint?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  userinfoEndpoint?: string;
  authorizationResponseIssuerParameterSupported?: boolean;
  codeChallengeMethodsSupported?: string[];
  idTokenSigningAlgorithms?: string[];
}

const LOGOUT_ENDPOINTS = ["jwksUri", "endSessionEndpoint"] as const;
const SIGN_IN_ENDPOINTS = [
  "authorizationEndpoint",
  "tokenEndpoint",
  "userinfoEndpoint",
] as const;

type OidcEndpoint =
  (typeof LOGOUT_ENDPOINTS)[number] | (typeof SIGN_IN_ENDPOINTS)[number];

function oidcDiscoveryUrl(issuer: string): string {
  return new URL(
    `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`,
  ).href;
}

export interface OidcDiscoveryCacheOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  ttlMs?: number;
  timeoutMs?: number;
}

export interface OidcDiscoveryCache {
  getMetadata(provider: OidcProviderConfig): Promise<OidcDiscoveryMetadata>;
  getSignInMetadata(
    provider: OidcProviderConfig,
  ): Promise<OidcDiscoveryMetadata>;
  clear(): void;
}

export function createOidcDiscoveryCache(
  options: OidcDiscoveryCacheOptions = {},
): OidcDiscoveryCache {
  const fetchImpl: typeof fetch =
    options.fetchImpl ?? ((input, init) => fetch(input, init));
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
    const discoveryUrl = oidcDiscoveryUrl(provider.issuer);

    if (!isAllowedProviderUrl(discoveryUrl, provider.allowInsecureHttp)) {
      throw new MaisterError(
        "CONFIG",
        `OIDC discovery URL for ${provider.id} is not permitted`,
      );
    }

    const MAX_DISCOVERY_BYTES = 64 * 1024;
    const res = await fetchImpl(discoveryUrl, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "error",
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

    let json: unknown;

    if (res.body && typeof res.body.getReader === "function") {
      const text = await readBoundedUtf8Body(res.body, MAX_DISCOVERY_BYTES);

      if (text === null) {
        throw new MaisterError(
          "CONFIG",
          `OIDC discovery response for ${provider.id} exceeded ${MAX_DISCOVERY_BYTES} bytes`,
        );
      }

      try {
        json = JSON.parse(text);
      } catch {
        throw new MaisterError(
          "CONFIG",
          `Invalid JSON in OIDC discovery metadata for ${provider.id}`,
        );
      }
    } else {
      try {
        json = await res.json();
      } catch {
        throw new MaisterError(
          "CONFIG",
          `Invalid JSON in OIDC discovery metadata for ${provider.id}`,
        );
      }
    }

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

    // Preserve exact RFC 8414 / OIDC Discovery 1.0 issuer string (including any
    // trailing slash used by providers such as Auth0 or Authentik).
    const returnedIssuer = parsed.data.issuer;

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

    const metadata: OidcDiscoveryMetadata = {
      issuer: returnedIssuer,
      jwksUri: provider.jwksUri ?? parsed.data.jwks_uri,
      endSessionEndpoint:
        provider.endSessionUrl ?? parsed.data.end_session_endpoint,
      authorizationEndpoint:
        provider.authorizationUrl ?? parsed.data.authorization_endpoint,
      tokenEndpoint: provider.tokenUrl ?? parsed.data.token_endpoint,
      userinfoEndpoint: provider.userinfoUrl ?? parsed.data.userinfo_endpoint,
      authorizationResponseIssuerParameterSupported:
        parsed.data.authorization_response_iss_parameter_supported,
      codeChallengeMethodsSupported:
        parsed.data.code_challenge_methods_supported,
      idTokenSigningAlgorithms:
        parsed.data.id_token_signing_alg_values_supported,
    };

    validateMetadataEndpoints(provider, metadata);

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

  function validateMetadataEndpoints(
    provider: OidcProviderConfig,
    metadata: OidcDiscoveryMetadata,
  ): void {
    for (const [label, candidate] of [
      ["jwks_uri", metadata.jwksUri],
      ["end_session_endpoint", metadata.endSessionEndpoint],
      ["authorization_endpoint", metadata.authorizationEndpoint],
      ["token_endpoint", metadata.tokenEndpoint],
      ["userinfo_endpoint", metadata.userinfoEndpoint],
    ] as const) {
      if (
        candidate &&
        !isAllowedDiscoveredEndpointUrl(
          candidate,
          provider.issuer,
          provider.allowInsecureHttp,
        )
      ) {
        log.warn(
          { providerId: provider.id, field: label },
          "[FIX:oidc-discovery] disallowed OIDC endpoint URL",
        );
        throw new MaisterError(
          "CONFIG",
          `Disallowed ${label} URL in OIDC discovery for ${provider.id}`,
        );
      }
    }
  }

  async function getMetadata(
    provider: OidcProviderConfig,
    requestedEndpoints: readonly OidcEndpoint[],
  ): Promise<OidcDiscoveryMetadata> {
    const overrides: OidcDiscoveryMetadata = {
      issuer: provider.issuer,
      jwksUri: provider.jwksUri,
      endSessionEndpoint: provider.endSessionUrl,
      authorizationEndpoint: provider.authorizationUrl,
      tokenEndpoint: provider.tokenUrl,
      userinfoEndpoint: provider.userinfoUrl,
    };

    if (requestedEndpoints.every((field) => overrides[field] !== undefined)) {
      validateMetadataEndpoints(provider, overrides);

      return overrides;
    }

    const key = JSON.stringify([
      provider.id,
      overrides,
      provider.allowInsecureHttp,
    ]);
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
  }

  return {
    getMetadata: (provider) => getMetadata(provider, LOGOUT_ENDPOINTS),
    getSignInMetadata: (provider) => getMetadata(provider, SIGN_IN_ENDPOINTS),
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

export function getOidcSignInMetadata(
  provider: OidcProviderConfig,
): Promise<OidcDiscoveryMetadata> {
  return oidcDiscoveryCache.getSignInMetadata(provider);
}

export function clearDiscoveryCache(): void {
  oidcDiscoveryCache.clear();
}
