import { describe, expect, it, vi } from "vitest";

import { parseAuthConfig, type OidcProviderConfig } from "@/lib/auth/config";
import { createOidcDiscoveryCache } from "@/lib/auth/oidc-discovery";

function makeProvider(
  overrides: Record<string, unknown> = {},
): OidcProviderConfig {
  const cfg = parseAuthConfig({
    MAISTER_AUTH_PROVIDERS: JSON.stringify([
      {
        id: "keycloak",
        name: "Keycloak",
        kind: "oidc",
        issuer: "https://idp.example.com/realms/maister",
        clientId: "maister-web",
        clientSecret: "secret",
        ...overrides,
      },
    ]),
  });

  return cfg.providers[0] as OidcProviderConfig;
}

describe("OIDC discovery cache (OIDC-R10)", () => {
  it("deduplicates concurrent fetches (singleflight), caches within TTL, and respects explicit endpoint overrides", async () => {
    let nowMs = 1_000_000;
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            issuer: "https://idp.example.com/realms/maister",
            jwks_uri: "https://idp.example.com/realms/maister/certs",
            end_session_endpoint:
              "https://idp.example.com/realms/maister/logout",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    const cache = createOidcDiscoveryCache({
      fetchImpl: fetchMock,
      now: () => nowMs,
      ttlMs: 15 * 60 * 1000,
    });
    const provider = makeProvider();

    const [a, b] = await Promise.all([
      cache.getMetadata(provider),
      cache.getMetadata(provider),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(a.jwksUri).toBe("https://idp.example.com/realms/maister/certs");
    expect(b.endSessionEndpoint).toBe(
      "https://idp.example.com/realms/maister/logout",
    );

    // Advance past TTL -> refetches
    nowMs += 16 * 60 * 1000;
    await cache.getMetadata(provider);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Explicit overrides bypass discovery fetch
    const overrideProvider = makeProvider({
      jwksUri: "https://idp.example.com/custom-jwks",
      endSessionUrl: "https://idp.example.com/custom-logout",
    });
    const overridden = await cache.getMetadata(overrideProvider);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(overridden.jwksUri).toBe("https://idp.example.com/custom-jwks");
    expect(overridden.endSessionEndpoint).toBe(
      "https://idp.example.com/custom-logout",
    );
  });

  it("rejects mismatched issuer or insecure non-dev discovery URLs and does not cache failures", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            issuer: "https://idp.example.com/realms/maister",
            jwks_uri: "http://evil.example.com/certs",
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            issuer: "https://idp.example.com/realms/maister",
            jwks_uri: "https://idp.example.com/realms/maister/certs",
          }),
          { status: 200 },
        ),
      );

    const cache = createOidcDiscoveryCache({ fetchImpl: fetchMock });
    const provider = makeProvider();

    await expect(cache.getMetadata(provider)).rejects.toThrow();
    const ok = await cache.getMetadata(provider);

    expect(ok.jwksUri).toBe("https://idp.example.com/realms/maister/certs");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
