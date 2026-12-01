import { describe, expect, it } from "vitest";

import {
  getPublicAuthConfig,
  parseAuthConfig,
  type AuthConfig,
} from "@/lib/auth/config";
import { isMaisterError } from "@/lib/errors";

describe("auth config parser (OIDC-R01)", () => {
  it("UT-OIDC-01 preserves simple local DB defaults when no external providers are configured", () => {
    const cfg = parseAuthConfig({});

    expect(cfg.localLoginEnabled).toBe(true);
    expect(cfg.localRegistrationEnabled).toBe(true);
    expect(cfg.providers).toEqual([]);
  });

  it("UT-OIDC-02 parses single-provider MAISTER_OIDC_* shorthand with safe defaults and hides secrets in public config", () => {
    const cfg = parseAuthConfig({
      MAISTER_OIDC_ISSUER: "https://idp.example.com/realms/maister",
      MAISTER_OIDC_CLIENT_ID: "maister-web",
      MAISTER_OIDC_CLIENT_SECRET: "super-secret-value",
      MAISTER_OIDC_ID: "keycloak",
      MAISTER_OIDC_NAME: "Corporate Keycloak",
      MAISTER_OIDC_ROLE_CLAIM:
        "realm_access.roles,resource_access.maister-web.roles",
      MAISTER_OIDC_ROLE_MAP: JSON.stringify({
        admin: ["maister-admin"],
        member: ["maister-member"],
        viewer: ["maister-viewer"],
      }),
      MAISTER_OIDC_PROJECT_ROLE_PATTERN:
        "^maister:project:(?<slug>[a-z0-9-]+):(?<role>viewer|member|admin|owner)$",
      MAISTER_OIDC_ALLOWED_DOMAINS: "Example.com, corp.org",
    });

    expect(cfg.localLoginEnabled).toBe(true);
    expect(cfg.localRegistrationEnabled).toBe(false);
    expect(cfg.providers).toHaveLength(1);
    const p = cfg.providers[0];

    expect(p.kind).toBe("oidc");
    if (p.kind !== "oidc") throw new Error("expected oidc");
    expect(p.id).toBe("keycloak");
    expect(p.name).toBe("Corporate Keycloak");
    expect(p.provisioningMode).toBe("auto_active");
    expect(p.linkByEmail).toBe("verified_only");
    expect(p.roleSyncMode).toBe("sync_on_login");
    expect(p.roleClaims).toEqual([
      "realm_access.roles",
      "resource_access.maister-web.roles",
    ]);
    expect(p.allowedDomains).toEqual(["example.com", "corp.org"]);
    expect(p.federatedLogout).toBe(true);
    expect(p.backchannelLogout).toBe(true);

    const pub = getPublicAuthConfig(cfg);

    expect(pub).toEqual({
      localLoginEnabled: true,
      localRegistrationEnabled: false,
      providers: [{ id: "keycloak", name: "Corporate Keycloak", kind: "oidc" }],
    });
    expect(JSON.stringify(pub)).not.toContain("super-secret-value");
  });

  it("parses multi-provider MAISTER_AUTH_PROVIDERS JSON (oidc + github) and honors explicit local toggle overrides", () => {
    const cfg: AuthConfig = parseAuthConfig({
      MAISTER_AUTH_LOCAL_ENABLED: "false",
      MAISTER_AUTH_LOCAL_REGISTRATION_ENABLED: "true",
      MAISTER_AUTH_PROVIDERS: JSON.stringify([
        {
          id: "keycloak",
          name: "Keycloak",
          kind: "oidc",
          issuer: "http://127.0.0.1:8080/realms/maister",
          clientId: "maister-web",
          clientSecret: "kc-secret",
        },
        {
          id: "github",
          name: "GitHub",
          kind: "github",
          clientId: "gh-client",
          clientSecret: "gh-secret",
          allowedDomains: ["company.io"],
        },
      ]),
    });

    expect(cfg.localLoginEnabled).toBe(false);
    expect(cfg.localRegistrationEnabled).toBe(true);
    expect(cfg.providers).toHaveLength(2);
    expect(cfg.providers[0].kind).toBe("oidc");
    expect(cfg.providers[1].kind).toBe("github");
    expect(cfg.providers[1].provisioningMode).toBe("pending_approval");
  });

  it("UT-EDGE-OIDC-01 rejects conflicting shorthand+JSON, duplicate/reserved provider IDs, and zero enabled auth methods", () => {
    const expectConfigError = (env: Record<string, string>) => {
      try {
        parseAuthConfig(env);
        expect.unreachable("expected MaisterError(CONFIG)");
      } catch (err) {
        expect(isMaisterError(err)).toBe(true);
        if (isMaisterError(err)) expect(err.code).toBe("CONFIG");
      }
    };

    // Conflict: both JSON and shorthand
    expectConfigError({
      MAISTER_OIDC_ISSUER: "https://idp.example.com",
      MAISTER_OIDC_CLIENT_ID: "c1",
      MAISTER_OIDC_CLIENT_SECRET: "s1",
      MAISTER_AUTH_PROVIDERS: JSON.stringify([
        {
          id: "kc",
          name: "KC",
          kind: "oidc",
          issuer: "https://idp.example.com",
          clientId: "c1",
          clientSecret: "s1",
        },
      ]),
    });

    // Reserved provider id "credentials"
    expectConfigError({
      MAISTER_AUTH_PROVIDERS: JSON.stringify([
        {
          id: "credentials",
          name: "Bad",
          kind: "oidc",
          issuer: "https://idp.example.com",
          clientId: "c1",
          clientSecret: "s1",
        },
      ]),
    });

    // Duplicate provider id
    expectConfigError({
      MAISTER_AUTH_PROVIDERS: JSON.stringify([
        {
          id: "sso",
          name: "One",
          kind: "oidc",
          issuer: "https://idp1.example.com",
          clientId: "c1",
          clientSecret: "s1",
        },
        {
          id: "sso",
          name: "Two",
          kind: "oidc",
          issuer: "https://idp2.example.com",
          clientId: "c2",
          clientSecret: "s2",
        },
      ]),
    });

    // Lockout: local disabled and 0 providers
    expectConfigError({
      MAISTER_AUTH_LOCAL_ENABLED: "false",
    });

    // Non-HTTPS non-dev issuer without allowInsecureHttp
    expectConfigError({
      MAISTER_OIDC_ISSUER: "http://idp.example.com/realms/maister",
      MAISTER_OIDC_CLIENT_ID: "c1",
      MAISTER_OIDC_CLIENT_SECRET: "s1",
    });
  });

  it("UT-EDGE-OIDC-02 rejects github federated/backchannel flags and malformed projectRolePattern", () => {
    const expectConfigError = (env: Record<string, string>) => {
      try {
        parseAuthConfig(env);
        expect.unreachable("expected MaisterError(CONFIG)");
      } catch (err) {
        expect(isMaisterError(err)).toBe(true);
        if (isMaisterError(err)) expect(err.code).toBe("CONFIG");
      }
    };

    expectConfigError({
      MAISTER_AUTH_PROVIDERS: JSON.stringify([
        {
          id: "github",
          name: "GitHub",
          kind: "github",
          clientId: "c1",
          clientSecret: "s1",
          federatedLogout: true,
        },
      ]),
    });

    expectConfigError({
      MAISTER_AUTH_PROVIDERS: JSON.stringify([
        {
          id: "github",
          name: "GitHub",
          kind: "github",
          clientId: "c1",
          clientSecret: "s1",
          backchannelLogout: true,
        },
      ]),
    });

    // Missing named capture groups (?<slug>...) and (?<role>...)
    expectConfigError({
      MAISTER_OIDC_ISSUER: "https://idp.example.com",
      MAISTER_OIDC_CLIENT_ID: "c1",
      MAISTER_OIDC_CLIENT_SECRET: "s1",
      MAISTER_OIDC_PROJECT_ROLE_PATTERN: "^project:([a-z]+):([a-z]+)$",
    });
  });
});
