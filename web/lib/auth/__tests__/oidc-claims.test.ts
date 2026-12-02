import { describe, expect, it } from "vitest";

import { parseAuthConfig, type OidcProviderConfig } from "@/lib/auth/config";
import {
  buildSyncedClaimsSummary,
  evaluateAccessFilters,
  extractClaimStrings,
  resolveGlobalRole,
  resolveProjectRoles,
} from "@/lib/auth/oidc-claims";

function makeOidcProvider(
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
        roleClaims: ["realm_access.roles", "resource_access.maister-web.roles"],
        roleMap: {
          admin: ["maister-admin"],
          member: ["maister-member"],
          viewer: ["maister-viewer"],
        },
        defaultRole: "viewer",
        groupsClaim: "groups",
        projectRoleClaims: ["groups"],
        projectRolePattern:
          "^maister:project:(?<slug>[a-z0-9-]+):(?<role>viewer|member|admin|owner)$",
        projectRoleMap: {
          "payments-leads": { projectSlug: "payments", role: "owner" },
        },
        ...overrides,
      },
    ]),
  });

  return cfg.providers[0] as OidcProviderConfig;
}

describe("OIDC claim extraction and role mapping (OIDC-R05)", () => {
  it("UT-OIDC-06 extracts nested Keycloak and flat claims and resolves highest-privilege global & project roles", () => {
    const provider = makeOidcProvider();
    const claims = {
      realm_access: { roles: ["maister-viewer", "maister-admin"] },
      resource_access: { "maister-web": { roles: ["maister-member"] } },
      groups: [
        "maister:project:payments:member",
        "payments-leads",
        "maister:project:core-api:admin",
      ],
    };

    expect(extractClaimStrings(claims, "realm_access.roles")).toEqual([
      "maister-viewer",
      "maister-admin",
    ]);

    const globalRes = resolveGlobalRole(provider, claims);

    expect(globalRes).toEqual({
      ok: true,
      role: "admin",
      matchedRoles: ["maister-admin", "maister-member", "maister-viewer"],
      usedDefault: false,
    });

    const projects = resolveProjectRoles(provider, claims);

    expect(projects).toEqual([
      { projectSlug: "core-api", role: "admin" },
      { projectSlug: "payments", role: "owner" },
    ]);

    const summary = buildSyncedClaimsSummary(
      globalRes.ok ? globalRes.matchedRoles : [],
      projects,
      extractClaimStrings(claims, "groups"),
    );

    expect(summary.globalRoles).toContain("maister-admin");
    expect(summary.projectMappings).toHaveLength(2);
  });

  it("enforces allowedDomains, requiredGroups, and requireMappedRole filters", () => {
    const provider = makeOidcProvider({
      allowedDomains: ["corp.example.com"],
      requiredGroups: ["engineering"],
      requireMappedRole: true,
    });

    expect(
      evaluateAccessFilters(provider, {
        email: "alice@other.com",
        claims: { groups: ["engineering"] },
      }),
    ).toEqual({ allowed: false, reason: "domain_not_allowed" });

    expect(
      evaluateAccessFilters(provider, {
        email: "alice@corp.example.com",
        claims: { groups: ["marketing"] },
      }),
    ).toEqual({ allowed: false, reason: "group_required" });

    expect(
      evaluateAccessFilters(provider, {
        email: "alice@corp.example.com",
        claims: { groups: ["engineering"] },
      }),
    ).toEqual({ allowed: true, groups: ["engineering"] });

    expect(
      resolveGlobalRole(provider, { realm_access: { roles: [] } }),
    ).toEqual({
      ok: false,
      reason: "role_required",
    });
  });

  it("supports top-level URI claim keys, scalar strings, and defaultRole fallback", () => {
    const provider = makeOidcProvider({
      roleClaims: ["https://maister.dev/roles", "role"],
      defaultRole: "member",
      requireMappedRole: false,
    });

    expect(
      extractClaimStrings(
        { "https://maister.dev/roles": ["maister-admin"], role: "scalar-role" },
        "https://maister.dev/roles",
      ),
    ).toEqual(["maister-admin"]);
    expect(extractClaimStrings({ role: "maister-viewer" }, "role")).toEqual([
      "maister-viewer",
    ]);

    expect(resolveGlobalRole(provider, { role: "unmapped" })).toEqual({
      ok: true,
      role: "member",
      matchedRoles: [],
      usedDefault: true,
    });
  });

  it("UT-EDGE-OIDC-04 rejects prototype-pollution claim paths including exact own __proto__ keys safely", () => {
    const claims = { roles: ["maister-member"] };
    const ownProtoClaims = JSON.parse(
      '{"__proto__":["maister-admin"],"constructor":["maister-admin"]}',
    ) as Record<string, unknown>;

    expect(extractClaimStrings(claims, "__proto__.polluted")).toEqual([]);
    expect(extractClaimStrings(ownProtoClaims, "__proto__")).toEqual([]);
    expect(extractClaimStrings(ownProtoClaims, "constructor")).toEqual([]);
    expect(extractClaimStrings(claims, "constructor.prototype.roles")).toEqual(
      [],
    );
    expect(extractClaimStrings(claims, "roles.toString")).toEqual([]);
  });
});
