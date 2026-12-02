import type { AuthConfig as CoreAuthConfig } from "@auth/core";

import { Auth, skipCSRFCheck } from "@auth/core";
import { generateKeyPair, SignJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";

import { parseAuthConfig } from "@/lib/auth/config";
import { clearDiscoveryCache } from "@/lib/auth/oidc-discovery";
import {
  buildAuthProviders,
  resolveGithubVerifiedPrimaryEmail,
} from "@/lib/auth/providers";

function providerIdOf(p: unknown): string {
  return (p as { id: string }).id;
}

const ISSUER = "https://provider.example.test/realm";
const APP_ORIGIN = "https://maister.example.test";
const CLIENT_ID = "maister";
const DISCOVERY_URL = `${ISSUER}/.well-known/openid-configuration`;
const discovered = {
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  userinfo_endpoint: `${ISSUER}/userinfo`,
};
const overrideUrls = {
  authorizationUrl: `${ISSUER}/override-authorize`,
  tokenUrl: `${ISSUER}/override-token`,
  userinfoUrl: `${ISSUER}/override-userinfo`,
};

type EndpointOverride = keyof typeof overrideUrls;
type EndpointCase = [label: string, ...overrides: EndpointOverride[]];
const endpointCases: EndpointCase[] = [
  ["discovery"],
  ["authorization only", "authorizationUrl"],
  ["token only", "tokenUrl"],
  ["UserInfo only", "userinfoUrl"],
  ["authorization and token", "authorizationUrl", "tokenUrl"],
  ["authorization and UserInfo", "authorizationUrl", "userinfoUrl"],
  ["token and UserInfo", "tokenUrl", "userinfoUrl"],
  ["all endpoints", "authorizationUrl", "tokenUrl", "userinfoUrl"],
];

function oidcConfig(overrides: Record<string, string> = {}) {
  return parseAuthConfig({
    MAISTER_AUTH_PROVIDERS: JSON.stringify([
      {
        id: "oidc",
        kind: "oidc",
        name: "OIDC",
        issuer: ISSUER,
        clientId: CLIENT_ID,
        clientSecret: "test-client-secret",
        ...overrides,
      },
    ]),
  });
}

function signInRequest(): Request {
  return new Request(`${APP_ORIGIN}/api/auth/signin/oidc`, {
    method: "POST",
    body: new URLSearchParams({ callbackUrl: APP_ORIGIN }),
  });
}

describe("buildAuthProviders", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    clearDiscoveryCache();
  });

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

  it.each(endpointCases)(
    "uses validated endpoints (%s) in the actual Auth.js callback",
    async (_label, ...fields) => {
      const overrides: Partial<Record<EndpointOverride, string>> =
        Object.fromEntries(fields.map((field) => [field, overrideUrls[field]]));
      const { authorizationUrl, tokenUrl, userinfoUrl } = overrides;
      const { privateKey } = await generateKeyPair("RS256");
      let nonce = "";
      const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);

        expect(init?.redirect).toBe("error");
        expect(init?.signal).toBeInstanceOf(AbortSignal);

        if (url === DISCOVERY_URL) {
          return Response.json({ issuer: ISSUER, ...discovered });
        }
        if (url === (tokenUrl || discovered.token_endpoint)) {
          expect(init?.method).toBe("POST");
          expect(init?.body).toBeInstanceOf(URLSearchParams);

          const idToken = await new SignJWT({ nonce })
            .setProtectedHeader({ alg: "RS256" })
            .setIssuer(ISSUER)
            .setAudience(CLIENT_ID)
            .setSubject("provider-subject")
            .setIssuedAt()
            .setExpirationTime("5m")
            .sign(privateKey);

          return Response.json({
            token_type: "Bearer",
            access_token: "test-access-token",
            id_token: idToken,
          });
        }
        if (userinfoUrl && url === userinfoUrl) {
          return Response.json({
            sub: "provider-subject",
            name: "UserInfo name",
          });
        }

        throw new Error(`Unexpected auth provider fetch: ${url}`);
      });

      vi.stubGlobal("fetch", fetchMock);

      const signIn = vi.fn(async () => true);
      const authConfig: CoreAuthConfig = {
        providers: buildAuthProviders(oidcConfig(overrides), async () => null),
        callbacks: { signIn },
        basePath: "/api/auth",
        secret: "test-auth-secret-at-least-32-characters",
        trustHost: true,
        skipCSRFCheck,
      };
      const start = await Auth(signInRequest(), authConfig);
      const authorization = new URL(start.headers.get("location") ?? "");

      expect(authorization.origin + authorization.pathname).toBe(
        authorizationUrl || discovered.authorization_endpoint,
      );
      expect(authorization.searchParams.get("code_challenge_method")).toBe(
        "S256",
      );

      nonce = authorization.searchParams.get("nonce") ?? "";
      expect(nonce).not.toBe("");
      const callbackUrl = new URL(
        authorization.searchParams.get("redirect_uri") ?? "",
      );

      callbackUrl.searchParams.set(
        "state",
        authorization.searchParams.get("state") ?? "",
      );
      callbackUrl.searchParams.set("code", "provider-code");
      const cookies = start.headers
        .getSetCookie()
        .map((cookie) => cookie.split(";", 1)[0]);
      const callback = await Auth(
        new Request(callbackUrl, { headers: { cookie: cookies.join("; ") } }),
        authConfig,
      );

      expect(callback.headers.get("location")).toBe(APP_ORIGIN);
      expect(signIn).toHaveBeenCalledWith(
        expect.objectContaining({
          account: expect.objectContaining({
            provider: "oidc",
            providerAccountId: "provider-subject",
          }),
          ...(userinfoUrl
            ? { profile: expect.objectContaining({ name: "UserInfo name" }) }
            : {}),
        }),
      );
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        ...(authorizationUrl && tokenUrl ? [] : [DISCOVERY_URL]),
        tokenUrl || discovered.token_endpoint,
        ...(userinfoUrl ? [userinfoUrl] : []),
      ]);
    },
  );

  it("refuses a sign-in discovered endpoint outside the issuer transport policy", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      Response.json({
        issuer: ISSUER,
        ...discovered,
        token_endpoint: "http://localhost:8080/token",
      }),
    );

    vi.stubGlobal("fetch", fetchMock);
    const error = vi.fn();
    const response = await Auth(signInRequest(), {
      providers: buildAuthProviders(oidcConfig(), async () => null),
      basePath: "/api/auth",
      secret: "test-auth-secret-at-least-32-characters",
      trustHost: true,
      skipCSRFCheck,
      logger: { error },
    });

    expect(response.headers.get("location")).toBe(
      `${APP_ORIGIN}/api/auth/error?error=Configuration`,
    );
    expect(error).toHaveBeenCalled();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([DISCOVERY_URL]);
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
