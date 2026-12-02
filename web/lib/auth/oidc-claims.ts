import "server-only";

import type { ExternalProviderConfig } from "@/lib/auth/config";
import type { OidcSyncedClaimsSummary } from "@/lib/auth/types";
import type { GlobalRole, ProjectRole } from "@/lib/db/schema";

import pino from "pino";

const log = pino({
  name: "auth-oidc-claims",
  level: process.env.LOG_LEVEL ?? "info",
});

const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_SUMMARY_ITEMS = 64;

const GLOBAL_RANK: Record<GlobalRole, number> = {
  viewer: 0,
  member: 1,
  admin: 2,
};

const PROJECT_RANK: Record<ProjectRole, number> = {
  viewer: 0,
  member: 1,
  admin: 2,
  owner: 3,
};

const VALID_PROJECT_ROLES = new Set<string>([
  "viewer",
  "member",
  "admin",
  "owner",
]);

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

/**
 * Safely traverses nested claim objects using `Object.hasOwn()` and rejecting
 * prototype-pollution segments (`__proto__`, `constructor`, `prototype`).
 */
export function extractClaimStrings(
  claims: Record<string, unknown>,
  dotPath: string,
): string[] {
  if (!dotPath) return [];

  const segments = dotPath.split(".");

  for (const seg of segments) {
    if (FORBIDDEN_SEGMENTS.has(seg)) {
      log.warn(
        { dotPath, segment: seg },
        "[auth-oidc-claims.extractClaimStrings] forbidden claim path segment",
      );

      return [];
    }
  }

  // Support exact top-level URI/namespaced claim keys (e.g. "https://maister.dev/roles")
  if (Object.hasOwn(claims, dotPath)) {
    return coerceToStrings(claims[dotPath]);
  }

  let current: unknown = claims;

  for (const seg of segments) {
    if (!seg) {
      log.warn(
        { dotPath, segment: seg },
        "[auth-oidc-claims.extractClaimStrings] forbidden claim path segment",
      );

      return [];
    }

    if (!isPlainRecord(current) || !Object.hasOwn(current, seg)) {
      return [];
    }

    current = current[seg];
  }

  return coerceToStrings(current);
}

function coerceToStrings(val: unknown): string[] {
  if (typeof val === "string") {
    const trimmed = val.trim();

    return trimmed ? [trimmed] : [];
  }

  if (Array.isArray(val)) {
    const out: string[] = [];

    for (const item of val) {
      if (typeof item === "string") {
        const trimmed = item.trim();

        if (trimmed) out.push(trimmed);
      }
    }

    return out;
  }

  return [];
}

export function extractMergedClaims(
  claims: Record<string, unknown>,
  paths: readonly string[],
): string[] {
  const merged = new Set<string>();

  for (const p of paths) {
    for (const value of extractClaimStrings(claims, p)) {
      merged.add(value);
    }
  }

  return [...merged];
}

export type AccessFilterResult =
  | { allowed: true; groups: string[] }
  | { allowed: false; reason: "domain_not_allowed" | "group_required" };

export function evaluateAccessFilters(
  provider: ExternalProviderConfig,
  input: { email: string; claims: Record<string, unknown> },
): AccessFilterResult {
  const emailLower = input.email.trim().toLowerCase();
  const atIndex = emailLower.lastIndexOf("@");
  const domain = atIndex >= 0 ? emailLower.slice(atIndex + 1) : "";

  if (
    provider.allowedDomains.length > 0 &&
    !provider.allowedDomains.includes(domain)
  ) {
    log.debug(
      { providerId: provider.id, domain },
      "[auth-oidc-claims.evaluateAccessFilters] domain rejected",
    );

    return { allowed: false, reason: "domain_not_allowed" };
  }

  const groups = extractClaimStrings(input.claims, provider.groupsClaim);

  if (provider.requiredGroups.length > 0) {
    const groupSet = new Set(groups);
    const hasMatch = provider.requiredGroups.some((req) => groupSet.has(req));

    if (!hasMatch) {
      log.debug(
        { providerId: provider.id, groupsCount: groups.length },
        "[auth-oidc-claims.evaluateAccessFilters] required group missing",
      );

      return { allowed: false, reason: "group_required" };
    }
  }

  return { allowed: true, groups };
}

export type GlobalRoleResolution =
  | {
      ok: true;
      role: GlobalRole;
      matchedRoles: string[];
      usedDefault: boolean;
    }
  | { ok: false; reason: "role_required" };

export function resolveGlobalRole(
  provider: ExternalProviderConfig,
  claims: Record<string, unknown>,
): GlobalRoleResolution {
  const values = extractMergedClaims(claims, provider.roleClaims);
  const matched: string[] = [];
  let best: GlobalRole | null = null;

  for (const role of ["admin", "member", "viewer"] as const) {
    const mappedValues = provider.roleMap[role];

    if (!mappedValues?.length) continue;
    const mappedSet = new Set(mappedValues);

    for (const v of values) {
      if (mappedSet.has(v)) {
        if (!matched.includes(v)) matched.push(v);
        if (best === null || GLOBAL_RANK[role] > GLOBAL_RANK[best]) {
          best = role;
        }
      }
    }
  }

  if (best === null) {
    if (provider.requireMappedRole) {
      log.debug(
        { providerId: provider.id, extractedCount: values.length },
        "[auth-oidc-claims.resolveGlobalRole] mapped role required but none matched",
      );

      return { ok: false, reason: "role_required" };
    }

    log.debug(
      {
        providerId: provider.id,
        matchedRolesCount: 0,
        resolvedRole: provider.defaultRole,
        usedDefault: true,
      },
      "[auth-oidc-claims.resolveGlobalRole] fell back to defaultRole",
    );

    return {
      ok: true,
      role: provider.defaultRole,
      matchedRoles: [],
      usedDefault: true,
    };
  }

  log.debug(
    {
      providerId: provider.id,
      matchedRolesCount: matched.length,
      resolvedRole: best,
      usedDefault: false,
    },
    "[auth-oidc-claims.resolveGlobalRole] resolved global role",
  );

  return {
    ok: true,
    role: best,
    matchedRoles: matched,
    usedDefault: false,
  };
}

export interface ResolvedProjectRole {
  projectSlug: string;
  role: ProjectRole;
}

export function resolveProjectRoles(
  provider: ExternalProviderConfig,
  claims: Record<string, unknown>,
): ResolvedProjectRole[] {
  const hasPattern = Boolean(provider.projectRolePattern);
  const hasMap = Object.keys(provider.projectRoleMap).length > 0;

  if (!hasPattern && !hasMap) return [];

  const values = extractMergedClaims(claims, provider.projectRoleClaims);
  const regex = provider.projectRolePattern
    ? new RegExp(provider.projectRolePattern)
    : null;
  const bySlug = new Map<string, ProjectRole>();

  const record = (slug: string, role: ProjectRole) => {
    const existing = bySlug.get(slug);

    if (!existing || PROJECT_RANK[role] > PROJECT_RANK[existing]) {
      bySlug.set(slug, role);
    }
  };

  for (const val of values) {
    const explicit = Object.hasOwn(provider.projectRoleMap, val)
      ? provider.projectRoleMap[val]
      : undefined;

    if (explicit) {
      record(explicit.projectSlug, explicit.role);
    }

    if (regex) {
      const m = regex.exec(val);
      const slug = m?.groups?.slug?.trim();
      const role = m?.groups?.role?.trim();

      if (slug && role && VALID_PROJECT_ROLES.has(role)) {
        record(slug, role as ProjectRole);
      }
    }
  }

  const sorted = [...bySlug.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([projectSlug, role]) => ({ projectSlug, role }));

  log.debug(
    { providerId: provider.id, resolvedProjectCount: sorted.length },
    "[auth-oidc-claims.resolveProjectRoles] resolved project roles",
  );

  return sorted;
}

export function buildSyncedClaimsSummary(
  globalRoles: readonly string[],
  projectMappings: readonly ResolvedProjectRole[],
  groups: readonly string[],
): OidcSyncedClaimsSummary {
  return {
    globalRoles: [...new Set(globalRoles)].slice(0, MAX_SUMMARY_ITEMS),
    projectMappings: projectMappings
      .slice(0, MAX_SUMMARY_ITEMS)
      .map((m) => ({ slug: m.projectSlug, role: m.role })),
    groups: [...new Set(groups)].slice(0, MAX_SUMMARY_ITEMS),
  };
}
