import { describe, expect, it, vi } from "vitest";

import { parseAuthConfig } from "@/lib/auth/config";
import { resolveFederatedLogoutUrl } from "@/lib/auth/federated-logout";

describe("resolveFederatedLogoutUrl (T15)", () => {
  it("UT-OIDC-11: returns null for credentials, github, and federatedLogout=false; builds RP-Initiated Logout URL with id_token_hint for OIDC", async () => {
    const config = parseAuthConfig({
      MAISTER_AUTH_PROVIDERS: JSON.stringify([
        {
          id: "keycloak",
          kind: "oidc",
          name: "Keycloak",
          issuer: "https://idp.example.com/realms/maister",
          clientId: "maister-web",
          clientSecret: "kc-secret",
          federatedLogout: true,
        },
        {
          id: "oidc-no-logout",
          kind: "oidc",
          name: "OIDC No Logout",
          issuer: "https://idp2.example.com",
          clientId: "client-2",
          clientSecret: "secret-2",
          federatedLogout: false,
        },
        {
          id: "github",
          kind: "github",
          name: "GitHub",
          clientId: "gh-client",
          clientSecret: "gh-secret",
        },
      ]),
    });

    const getMetadata = vi.fn(async () => ({
      issuer: "https://idp.example.com/realms/maister",
      endSessionEndpoint:
        "https://idp.example.com/realms/maister/protocol/openid-connect/logout",
    }));
    const getIdToken = vi.fn(async () => "decrypted-id-token-jwt");

    // Local credentials -> null
    await expect(
      resolveFederatedLogoutUrl(
        {
          userId: "u1",
          authProvider: "credentials",
          origin: "https://maister.corp.example",
        },
        { config, getMetadata, getIdToken },
      ),
    ).resolves.toBeNull();

    // GitHub -> null
    await expect(
      resolveFederatedLogoutUrl(
        {
          userId: "u1",
          authProvider: "github",
          oidcSub: "gh-1",
          origin: "https://maister.corp.example",
        },
        { config, getMetadata, getIdToken },
      ),
    ).resolves.toBeNull();

    // federatedLogout: false -> null
    await expect(
      resolveFederatedLogoutUrl(
        {
          userId: "u1",
          authProvider: "oidc-no-logout",
          oidcSub: "sub-2",
          origin: "https://maister.corp.example",
        },
        { config, getMetadata, getIdToken },
      ),
    ).resolves.toBeNull();

    // OIDC with federatedLogout: true -> full RP-Initiated Logout URL
    const urlStr = await resolveFederatedLogoutUrl(
      {
        userId: "u1",
        authProvider: "keycloak",
        oidcSub: "kc-sub-1",
        oidcLogoutHintId: "hint-1",
        origin: "https://maister.corp.example",
      },
      { config, getMetadata, getIdToken },
    );

    expect(urlStr).not.toBeNull();
    const parsed = new URL(urlStr!);

    expect(parsed.origin + parsed.pathname).toBe(
      "https://idp.example.com/realms/maister/protocol/openid-connect/logout",
    );
    expect(parsed.searchParams.get("client_id")).toBe("maister-web");
    expect(parsed.searchParams.get("id_token_hint")).toBe(
      "decrypted-id-token-jwt",
    );
    expect(getIdToken).toHaveBeenCalledWith({
      userId: "u1",
      providerId: "keycloak",
      providerAccountId: "kc-sub-1",
      issuer: "https://idp.example.com/realms/maister",
      hintId: "hint-1",
    });
    expect(parsed.searchParams.get("post_logout_redirect_uri")).toBe(
      "https://maister.corp.example/login",
    );
  });

  it("UT-EDGE-OIDC-14: falls back cleanly to null on discovery failure, missing endpoint, or token decryption failure", async () => {
    const config = parseAuthConfig({
      MAISTER_AUTH_PROVIDERS: JSON.stringify([
        {
          id: "keycloak",
          kind: "oidc",
          name: "Keycloak",
          issuer: "https://idp.example.com/realms/maister",
          clientId: "maister-web",
          clientSecret: "kc-secret",
          federatedLogout: true,
        },
      ]),
    });

    // Discovery throws -> null (does not throw)
    await expect(
      resolveFederatedLogoutUrl(
        {
          userId: "u1",
          authProvider: "keycloak",
          oidcSub: "kc-sub-1",
          origin: "https://maister.corp.example",
        },
        {
          config,
          getMetadata: async () => {
            throw new Error("discovery timeout");
          },
          getIdToken: async () => "tok",
        },
      ),
    ).resolves.toBeNull();

    // Decryption throws -> null (does not throw)
    await expect(
      resolveFederatedLogoutUrl(
        {
          userId: "u1",
          authProvider: "keycloak",
          oidcSub: "kc-sub-1",
          oidcLogoutHintId: "hint-1",
          origin: "https://maister.corp.example",
        },
        {
          config,
          getMetadata: async () => ({
            issuer: "https://idp.example.com/realms/maister",
            endSessionEndpoint: "https://idp.example.com/logout",
          }),
          getIdToken: async () => {
            throw new Error("key mismatch");
          },
        },
      ),
    ).resolves.toBeNull();

    // Missing or disallowed (HTTPS->HTTP downgrade) endSessionEndpoint -> null
    await expect(
      resolveFederatedLogoutUrl(
        {
          userId: "u1",
          authProvider: "keycloak",
          oidcSub: "kc-sub-1",
          origin: "https://maister.corp.example",
        },
        {
          config,
          getMetadata: async () => ({
            issuer: "https://idp.example.com/realms/maister",
          }),
          getIdToken: async () => "tok",
        },
      ),
    ).resolves.toBeNull();

    await expect(
      resolveFederatedLogoutUrl(
        {
          userId: "u1",
          authProvider: "keycloak",
          oidcSub: "kc-sub-1",
          origin: "https://maister.corp.example",
        },
        {
          config,
          getMetadata: async () => ({
            issuer: "https://idp.example.com/realms/maister",
            endSessionEndpoint: "http://127.0.0.1:8080/logout",
          }),
          getIdToken: async () => "tok",
        },
      ),
    ).resolves.toBeNull();

    // Missing id_token and null origin -> still builds valid logout URL without id_token_hint / post_logout_redirect_uri
    const prevAuthUrl = process.env.AUTH_URL;

    delete process.env.AUTH_URL;
    try {
      const bareUrl = await resolveFederatedLogoutUrl(
        {
          userId: "u1",
          authProvider: "keycloak",
          oidcSub: "kc-sub-1",
          origin: null,
        },
        {
          config,
          getMetadata: async () => ({
            issuer: "https://idp.example.com/realms/maister",
            endSessionEndpoint: "https://idp.example.com/logout",
          }),
          getIdToken: async () => null,
        },
      );

      expect(bareUrl).toBe(
        "https://idp.example.com/logout?client_id=maister-web",
      );
    } finally {
      if (prevAuthUrl !== undefined) process.env.AUTH_URL = prevAuthUrl;
    }
  });
});
