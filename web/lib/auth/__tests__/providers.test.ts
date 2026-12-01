import { describe, expect, it } from "vitest";

import { parseAuthConfig } from "@/lib/auth/config";
import {
  buildAuthProviders,
  resolveGithubVerifiedPrimaryEmail,
} from "@/lib/auth/providers";

function providerIdOf(p: unknown): string {
  return (p as { id: string }).id;
}

describe("buildAuthProviders", () => {
  it("builds only Credentials provider in default local-only mode", () => {
    const config = parseAuthConfig({});
    const providers = buildAuthProviders(config, async () => null);

    expect(providers).toHaveLength(1);
    expect(providerIdOf(providers[0])).toBe("credentials");
  });

  it("builds Credentials + generic OIDC (PKCE/state/nonce) + GitHub in hybrid mode", () => {
    const config = parseAuthConfig({
      MAISTER_AUTH_PROVIDERS: JSON.stringify([
        {
          id: "keycloak",
          kind: "oidc",
          name: "Keycloak Corp",
          issuer: "https://idp.example.com/realms/maister",
          clientId: "maister-web",
          clientSecret: "kc-secret",
          scopes: "openid profile email groups",
          authorizationUrl: "https://idp.example.com/auth",
          tokenUrl: "https://idp.example.com/token",
          userinfoUrl: "https://idp.example.com/userinfo",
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

    const providers = buildAuthProviders(config, async () => null);

    expect(providers).toHaveLength(3);
    expect(providers.map(providerIdOf)).toEqual([
      "credentials",
      "keycloak",
      "github",
    ]);

    const oidc = providers[1] as unknown as {
      id: string;
      name: string;
      type: string;
      issuer?: string;
      checks?: string[];
      authorization?: { url?: string; params?: { scope?: string } };
      token?: { url?: string } | string;
      userinfo?: { url?: string } | string;
    };

    expect(oidc.type).toBe("oidc");
    expect(oidc.name).toBe("Keycloak Corp");
    expect(oidc.issuer).toBe("https://idp.example.com/realms/maister");
    expect(oidc.checks).toEqual(["pkce", "state", "nonce"]);
    expect(oidc.authorization?.params?.scope).toBe(
      "openid profile email groups",
    );
    expect(oidc.authorization?.url).toBe("https://idp.example.com/auth");
    expect(oidc.token).toBe("https://idp.example.com/token");
    expect(oidc.userinfo).toBe("https://idp.example.com/userinfo");
  });

  it("omits Credentials provider in SSO-only mode (localLoginEnabled=false)", () => {
    const config = parseAuthConfig({
      MAISTER_AUTH_LOCAL_ENABLED: "false",
      MAISTER_OIDC_ISSUER: "https://idp.example.com/realms/maister",
      MAISTER_OIDC_CLIENT_ID: "maister-web",
      MAISTER_OIDC_CLIENT_SECRET: "kc-secret",
    });

    const providers = buildAuthProviders(config, async () => null);

    expect(providers).toHaveLength(1);
    expect(providerIdOf(providers[0])).toBe("oidc");
  });

  it("extracts verified primary email from GitHub /user/emails payload", async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify([
          { email: "secondary@acme.com", primary: false, verified: true },
          { email: "Primary@Acme.com", primary: true, verified: true },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    await expect(
      resolveGithubVerifiedPrimaryEmail("gho_token", mockFetch),
    ).resolves.toEqual({
      email: "primary@acme.com",
      emailVerified: true,
    });

    const unverifiedFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify([
          { email: "unverified@acme.com", primary: true, verified: false },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    await expect(
      resolveGithubVerifiedPrimaryEmail("gho_token", unverifiedFetch),
    ).resolves.toEqual({
      email: "unverified@acme.com",
      emailVerified: false,
    });
  });
});
