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

  it("rejects mismatched issuer, non-200 status, malformed schema, HTTPS-to-HTTP downgrade, oversized bodies, and enforces redirect: error without caching failures", async () => {
    const oversizedPayload = JSON.stringify({
      issuer: "https://idp.example.com/realms/maister",
      jwks_uri: "https://idp.example.com/realms/maister/certs",
      padding: "x".repeat(70 * 1024),
    });

    const fetchMock = vi
      .fn()
      // 1. HTTPS issuer downgrading jwks_uri to loopback HTTP
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            issuer: "https://idp.example.com/realms/maister",
            jwks_uri: "http://127.0.0.1:8080/certs",
          }),
          { status: 200 },
        ),
      )
      // 2. Issuer mismatch
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            issuer: "https://other.example.com/realms/maister",
            jwks_uri: "https://other.example.com/certs",
          }),
          { status: 200 },
        ),
      )
      // 3. HTTP 500
      .mockResolvedValueOnce(new Response("boom", { status: 500 }))
      // 4. Invalid schema (missing issuer)
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ jwks_uri: "not-a-url" }), {
          status: 200,
        }),
      )
      // 5. Oversized (> 64 KiB) body
      .mockResolvedValueOnce(new Response(oversizedPayload, { status: 200 }))
      // 6. Valid response after all failures (proves failures are never cached)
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
    await expect(cache.getMetadata(provider)).rejects.toThrow();
    await expect(cache.getMetadata(provider)).rejects.toThrow();
    await expect(cache.getMetadata(provider)).rejects.toThrow();
    await expect(cache.getMetadata(provider)).rejects.toThrow();

    const ok = await cache.getMetadata(provider);

    expect(ok.jwksUri).toBe("https://idp.example.com/realms/maister/certs");
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://idp.example.com/realms/maister/.well-known/openid-configuration",
      expect.objectContaining({ redirect: "error" }),
    );
  });

  it("preserves trailing-slash issuer equality, honors partial overrides, and recovers cleanly after invalid JSON or aborted timeout", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      // 1. Invalid JSON on HTTP 200
      .mockResolvedValueOnce(new Response("{not-json", { status: 200 }))
      // 2. Disallowed javascript: end_session_endpoint
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            issuer: "https://tenant.auth0.com/",
            jwks_uri: "https://tenant.auth0.com/.well-known/jwks.json",
            end_session_endpoint: "javascript:alert(1)",
          }),
          { status: 200 },
        ),
      )
      // 3. Simulated abort/timeout failure (inflight must clear)
      .mockRejectedValueOnce(new DOMException("Aborted", "AbortError"))
      // 4. Valid trailing-slash discovery; explicit jwksUri override must win
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            issuer: "https://tenant.auth0.com/",
            jwks_uri: "https://tenant.auth0.com/ignored-jwks",
            end_session_endpoint: "https://tenant.auth0.com/v2/logout",
          }),
          { status: 200 },
        ),
      );

    const cache = createOidcDiscoveryCache({ fetchImpl: fetchMock });
    const provider = makeProvider({
      id: "auth0",
      issuer: "https://tenant.auth0.com/",
      jwksUri: "https://tenant.auth0.com/custom-jwks.json",
    });

    await expect(cache.getMetadata(provider)).rejects.toThrow();
    await expect(cache.getMetadata(provider)).rejects.toThrow();
    await expect(cache.getMetadata(provider)).rejects.toThrow();

    const meta = await cache.getMetadata(provider);

    expect(meta.issuer).toBe("https://tenant.auth0.com/");
    expect(meta.jwksUri).toBe("https://tenant.auth0.com/custom-jwks.json");
    expect(meta.endSessionEndpoint).toBe("https://tenant.auth0.com/v2/logout");
    expect(fetchMock).toHaveBeenLastCalledWith(
      "https://tenant.auth0.com/.well-known/openid-configuration",
      expect.objectContaining({
        redirect: "error",
        signal: expect.any(AbortSignal),
      }),
    );
  });
});
