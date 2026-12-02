import "server-only";

import type { GlobalRole, ProjectRole } from "@/lib/db/schema";

import pino from "pino";
import { z } from "zod";

import { MaisterError } from "@/lib/errors";

const log = pino({
  name: "auth-config",
  level: process.env.LOG_LEVEL ?? "info",
});

const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const DEV_HTTP_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
  "host.docker.internal",
]);

const SHORTHAND_KEYS = [
  "MAISTER_OIDC_ISSUER",
  "MAISTER_OIDC_CLIENT_ID",
  "MAISTER_OIDC_CLIENT_SECRET",
  "MAISTER_OIDC_ID",
  "MAISTER_OIDC_NAME",
  "MAISTER_OIDC_SCOPES",
  "MAISTER_OIDC_PROVISIONING_MODE",
  "MAISTER_OIDC_LINK_BY_EMAIL",
  "MAISTER_OIDC_ROLE_SYNC_MODE",
  "MAISTER_OIDC_ROLE_CLAIM",
  "MAISTER_OIDC_ROLE_MAP",
  "MAISTER_OIDC_DEFAULT_ROLE",
  "MAISTER_OIDC_REQUIRE_MAPPED_ROLE",
  "MAISTER_OIDC_GROUPS_CLAIM",
  "MAISTER_OIDC_PROJECT_ROLE_CLAIM",
  "MAISTER_OIDC_PROJECT_ROLE_PATTERN",
  "MAISTER_OIDC_PROJECT_ROLE_MAP",
  "MAISTER_OIDC_ALLOWED_DOMAINS",
  "MAISTER_OIDC_REQUIRED_GROUPS",
  "MAISTER_OIDC_FEDERATED_LOGOUT",
  "MAISTER_OIDC_END_SESSION_URL",
  "MAISTER_OIDC_JWKS_URI",
  "MAISTER_OIDC_BACKCHANNEL_LOGOUT",
  "MAISTER_OIDC_ALLOW_INSECURE_HTTP",
] as const;

export type ProvisioningMode =
  "auto_active" | "pending_approval" | "existing_only";
export type LinkByEmailMode = "verified_only" | "never";
export type RoleSyncMode = "sync_on_login" | "initial_only" | "manual";

export type ProjectRoleMappingTarget = {
  projectSlug: string;
  role: ProjectRole;
};

export type RoleMap = Partial<Record<GlobalRole, string[]>>;

export interface BaseExternalProviderConfig {
  id: string;
  name: string;
  clientId: string;
  clientSecret: string;
  scopes: string;
  provisioningMode: ProvisioningMode;
  linkByEmail: LinkByEmailMode;
  roleSyncMode: RoleSyncMode;
  roleClaims: string[];
  roleMap: RoleMap;
  defaultRole: GlobalRole;
  requireMappedRole: boolean;
  groupsClaim: string;
  projectRoleClaims: string[];
  projectRolePattern?: string;
  projectRoleMap: Record<string, ProjectRoleMappingTarget>;
  allowedDomains: string[];
  requiredGroups: string[];
  syncProfileOnLogin: boolean;
}

export interface OidcProviderConfig extends BaseExternalProviderConfig {
  kind: "oidc";
  issuer: string;
  authorizationUrl?: string;
  tokenUrl?: string;
  userinfoUrl?: string;
  jwksUri?: string;
  endSessionUrl?: string;
  federatedLogout: boolean;
  backchannelLogout: boolean;
  allowInsecureHttp: boolean;
}

export interface GithubProviderConfig extends BaseExternalProviderConfig {
  kind: "github";
  federatedLogout: false;
  backchannelLogout: false;
}

export type ExternalProviderConfig = OidcProviderConfig | GithubProviderConfig;

export interface AuthConfig {
  localLoginEnabled: boolean;
  localRegistrationEnabled: boolean;
  providers: ExternalProviderConfig[];
}

export interface PublicAuthProvider {
  id: string;
  name: string;
  kind: "oidc" | "github";
}

export interface PublicAuthConfig {
  localLoginEnabled: boolean;
  localRegistrationEnabled: boolean;
  providers: PublicAuthProvider[];
}

export function isAllowedProviderUrl(
  rawUrl: string,
  allowInsecureHttp: boolean,
): boolean {
  try {
    const parsed = new URL(rawUrl);

    if (parsed.username || parsed.password || parsed.href.includes("#")) {
      return false;
    }
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol === "http:") {
      if (allowInsecureHttp) return true;

      // In production, never silently downgrade to plain http:// even on loopback
      // or host.docker.internal unless allowInsecureHttp is explicitly enabled.
      return (
        process.env.NODE_ENV !== "production" &&
        DEV_HTTP_HOSTS.has(parsed.hostname)
      );
    }

    return false;
  } catch {
    return false;
  }
}

/**
 * Validates endpoints discovered from an OIDC issuer: an `https:` issuer may
 * never downgrade discovered endpoints (such as `jwks_uri` or `end_session_endpoint`)
 * to `http://` (blocking compromised-IdP loopback SSRF even in non-production).
 */
export function isAllowedDiscoveredEndpointUrl(
  rawUrl: string,
  issuerUrl: string,
  allowInsecureHttp: boolean,
): boolean {
  if (!isAllowedProviderUrl(rawUrl, allowInsecureHttp)) {
    return false;
  }

  try {
    const endpoint = new URL(rawUrl);
    const issuer = new URL(issuerUrl);

    if (issuer.protocol === "https:" && endpoint.protocol !== "https:") {
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

function validateProjectRolePattern(pattern: string): boolean {
  if (!pattern.includes("(?<slug>") || !pattern.includes("(?<role>")) {
    return false;
  }

  try {
    new RegExp(pattern);

    return true;
  } catch {
    return false;
  }
}

function parseBoolEnv(
  name: string,
  raw: string | undefined,
  defaultValue: boolean,
): boolean {
  if (raw === undefined || raw.trim() === "") return defaultValue;
  const v = raw.trim().toLowerCase();

  if (v === "true" || v === "1" || v === "yes" || v === "on") return true;
  if (v === "false" || v === "0" || v === "no" || v === "off") return false;

  log.error({ field: name }, "[auth-config.parseBoolEnv] invalid boolean env");
  throw new MaisterError("CONFIG", `Invalid boolean value for ${name}`);
}

function parseCsv(raw: string | undefined): string[] | undefined {
  if (!raw || raw.trim() === "") return undefined;
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  return items.length > 0 ? items : undefined;
}

function parseJsonEnv(name: string, raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    log.error({ field: name }, "[auth-config.parseJsonEnv] invalid JSON");
    throw new MaisterError("CONFIG", `Invalid JSON in ${name}`);
  }
}

const globalRoleSchema = z.enum(["admin", "member", "viewer"]);
const projectRoleSchema = z.enum(["owner", "admin", "member", "viewer"]);
const provisioningModeSchema = z.enum([
  "auto_active",
  "pending_approval",
  "existing_only",
]);
const linkByEmailSchema = z.enum(["verified_only", "never"]);
const roleSyncModeSchema = z.enum(["sync_on_login", "initial_only", "manual"]);

const roleMapInputSchema = z.union([
  z
    .object({
      admin: z.array(z.string().min(1)).optional(),
      member: z.array(z.string().min(1)).optional(),
      viewer: z.array(z.string().min(1)).optional(),
    })
    .strict(),
  z.record(z.string().min(1), globalRoleSchema),
]);

function normalizeRoleMap(
  input: z.infer<typeof roleMapInputSchema> | undefined,
): RoleMap {
  if (!input) return {};
  const result: RoleMap = {};
  const keys = Object.keys(input);
  const isRoleKeyed = keys.every(
    (k) =>
      (k === "admin" || k === "member" || k === "viewer") &&
      Array.isArray((input as Record<string, unknown>)[k]),
  );

  if (isRoleKeyed) {
    const typed = input as Partial<Record<GlobalRole, string[]>>;

    if (typed.admin?.length) result.admin = [...new Set(typed.admin)];
    if (typed.member?.length) result.member = [...new Set(typed.member)];
    if (typed.viewer?.length) result.viewer = [...new Set(typed.viewer)];

    return result;
  }

  for (const [claimVal, role] of Object.entries(
    input as Record<string, GlobalRole>,
  )) {
    const existing = result[role] ?? [];

    if (!existing.includes(claimVal)) existing.push(claimVal);
    result[role] = existing;
  }

  return result;
}

function hasAnyRoleMapping(
  roleMap: RoleMap,
  projectRolePattern: string | undefined,
  projectRoleMap: Record<string, ProjectRoleMappingTarget>,
): boolean {
  return (
    Boolean(roleMap.admin?.length) ||
    Boolean(roleMap.member?.length) ||
    Boolean(roleMap.viewer?.length) ||
    Boolean(projectRolePattern) ||
    Object.keys(projectRoleMap).length > 0
  );
}

const projectRoleTargetSchema = z
  .object({
    projectSlug: z.string().min(1),
    role: projectRoleSchema,
  })
  .strict();

const baseProviderInputSchema = z.object({
  id: z
    .string()
    .regex(PROVIDER_ID_RE, "must match ^[a-z0-9][a-z0-9_-]{0,31}$")
    .refine((id) => id !== "credentials", {
      message: "provider id 'credentials' is reserved",
    }),
  name: z.string().trim().min(1).max(64),
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  scopes: z.string().trim().min(1).optional(),
  provisioningMode: provisioningModeSchema.optional(),
  linkByEmail: linkByEmailSchema.optional(),
  roleSyncMode: roleSyncModeSchema.optional(),
  roleClaims: z.array(z.string().min(1)).optional(),
  roleMap: roleMapInputSchema.optional(),
  defaultRole: globalRoleSchema.optional(),
  requireMappedRole: z.boolean().optional(),
  groupsClaim: z.string().min(1).optional(),
  projectRoleClaims: z.array(z.string().min(1)).optional(),
  projectRolePattern: z
    .string()
    .min(1)
    .refine(validateProjectRolePattern, {
      message:
        "projectRolePattern must be a valid regex containing (?<slug>...) and (?<role>...)",
    })
    .optional(),
  projectRoleMap: z
    .record(z.string().min(1), projectRoleTargetSchema)
    .optional(),
  allowedDomains: z.array(z.string().trim().min(1)).optional(),
  requiredGroups: z.array(z.string().min(1)).optional(),
  syncProfileOnLogin: z.boolean().optional(),
});

const oidcProviderInputSchema = baseProviderInputSchema
  .extend({
    kind: z.literal("oidc"),
    issuer: z.string().min(1),
    authorizationUrl: z.string().min(1).optional(),
    tokenUrl: z.string().min(1).optional(),
    userinfoUrl: z.string().min(1).optional(),
    jwksUri: z.string().min(1).optional(),
    endSessionUrl: z.string().min(1).optional(),
    federatedLogout: z.boolean().optional(),
    backchannelLogout: z.boolean().optional(),
    allowInsecureHttp: z.boolean().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const allowHttp = val.allowInsecureHttp ?? false;
    const urlFields = [
      ["authorizationUrl", val.authorizationUrl],
      ["tokenUrl", val.tokenUrl],
      ["userinfoUrl", val.userinfoUrl],
      ["jwksUri", val.jwksUri],
      ["endSessionUrl", val.endSessionUrl],
    ] as const;

    const parsedIssuer = URL.parse(val.issuer);

    if (
      !parsedIssuer ||
      parsedIssuer.href.includes("?") ||
      !isAllowedProviderUrl(val.issuer, allowHttp)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["issuer"],
        message: "issuer must be a permitted OIDC URL without a query",
      });
    }

    for (const [field, url] of urlFields) {
      if (url && !isAllowedDiscoveredEndpointUrl(url, val.issuer, allowHttp)) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: `${field} must be a permitted URL for the configured issuer`,
        });
      }
    }
  });

const githubProviderInputSchema = baseProviderInputSchema
  .extend({
    kind: z.literal("github"),
    federatedLogout: z.literal(false).optional(),
    backchannelLogout: z.literal(false).optional(),
  })
  .strict();

const providerUnionSchema = z.discriminatedUnion("kind", [
  oidcProviderInputSchema,
  githubProviderInputSchema,
]);

function normalizeProvider(
  raw: z.infer<typeof providerUnionSchema>,
): ExternalProviderConfig {
  const roleMap = normalizeRoleMap(raw.roleMap);
  const projectRoleMap = raw.projectRoleMap ?? {};
  const defaultRoleSyncMode: RoleSyncMode = hasAnyRoleMapping(
    roleMap,
    raw.projectRolePattern,
    projectRoleMap,
  )
    ? "sync_on_login"
    : "manual";
  const groupsClaim = raw.groupsClaim ?? "groups";
  const roleClaims = raw.roleClaims ?? ["roles", "realm_access.roles"];
  const common: BaseExternalProviderConfig = {
    id: raw.id,
    name: raw.name,
    clientId: raw.clientId,
    clientSecret: raw.clientSecret,
    scopes:
      raw.scopes ??
      (raw.kind === "oidc" ? "openid email profile" : "read:user user:email"),
    provisioningMode:
      raw.provisioningMode ??
      (raw.kind === "oidc" ? "auto_active" : "pending_approval"),
    linkByEmail: raw.linkByEmail ?? "verified_only",
    roleSyncMode: raw.roleSyncMode ?? defaultRoleSyncMode,
    roleClaims,
    roleMap,
    defaultRole: raw.defaultRole ?? "member",
    requireMappedRole: raw.requireMappedRole ?? false,
    groupsClaim,
    projectRoleClaims: raw.projectRoleClaims ?? [groupsClaim, ...roleClaims],
    projectRolePattern: raw.projectRolePattern,
    projectRoleMap,
    allowedDomains: (raw.allowedDomains ?? []).map((d) =>
      d.trim().toLowerCase(),
    ),
    requiredGroups: raw.requiredGroups ?? [],
    syncProfileOnLogin: raw.syncProfileOnLogin ?? true,
  };

  if (raw.kind === "github") {
    return {
      ...common,
      kind: "github",
      federatedLogout: false,
      backchannelLogout: false,
    };
  }

  return {
    ...common,
    kind: "oidc",
    issuer: raw.issuer,
    authorizationUrl: raw.authorizationUrl,
    tokenUrl: raw.tokenUrl,
    userinfoUrl: raw.userinfoUrl,
    jwksUri: raw.jwksUri,
    endSessionUrl: raw.endSessionUrl,
    federatedLogout: raw.federatedLogout ?? true,
    backchannelLogout: raw.backchannelLogout ?? true,
    allowInsecureHttp: raw.allowInsecureHttp ?? false,
  };
}

function buildShorthandProviderInput(
  env: Record<string, string | undefined>,
): Record<string, unknown> {
  const input: Record<string, unknown> = {
    kind: "oidc",
    id: env.MAISTER_OIDC_ID?.trim() || "oidc",
    name: env.MAISTER_OIDC_NAME?.trim() || "SSO",
    issuer: env.MAISTER_OIDC_ISSUER?.trim(),
    clientId: env.MAISTER_OIDC_CLIENT_ID?.trim(),
    clientSecret: env.MAISTER_OIDC_CLIENT_SECRET?.trim(),
  };

  if (env.MAISTER_OIDC_SCOPES?.trim()) {
    input.scopes = env.MAISTER_OIDC_SCOPES.trim();
  }
  if (env.MAISTER_OIDC_PROVISIONING_MODE?.trim()) {
    input.provisioningMode = env.MAISTER_OIDC_PROVISIONING_MODE.trim();
  }
  if (env.MAISTER_OIDC_LINK_BY_EMAIL?.trim()) {
    input.linkByEmail = env.MAISTER_OIDC_LINK_BY_EMAIL.trim();
  }
  if (env.MAISTER_OIDC_ROLE_SYNC_MODE?.trim()) {
    input.roleSyncMode = env.MAISTER_OIDC_ROLE_SYNC_MODE.trim();
  }
  const roleClaims = parseCsv(env.MAISTER_OIDC_ROLE_CLAIM);

  if (roleClaims) input.roleClaims = roleClaims;
  if (env.MAISTER_OIDC_ROLE_MAP?.trim()) {
    input.roleMap = parseJsonEnv(
      "MAISTER_OIDC_ROLE_MAP",
      env.MAISTER_OIDC_ROLE_MAP,
    );
  }
  if (env.MAISTER_OIDC_DEFAULT_ROLE?.trim()) {
    input.defaultRole = env.MAISTER_OIDC_DEFAULT_ROLE.trim();
  }
  if (env.MAISTER_OIDC_REQUIRE_MAPPED_ROLE?.trim()) {
    input.requireMappedRole = parseBoolEnv(
      "MAISTER_OIDC_REQUIRE_MAPPED_ROLE",
      env.MAISTER_OIDC_REQUIRE_MAPPED_ROLE,
      false,
    );
  }
  if (env.MAISTER_OIDC_GROUPS_CLAIM?.trim()) {
    input.groupsClaim = env.MAISTER_OIDC_GROUPS_CLAIM.trim();
  }
  const projectClaims = parseCsv(env.MAISTER_OIDC_PROJECT_ROLE_CLAIM);

  if (projectClaims) input.projectRoleClaims = projectClaims;
  if (env.MAISTER_OIDC_PROJECT_ROLE_PATTERN?.trim()) {
    input.projectRolePattern = env.MAISTER_OIDC_PROJECT_ROLE_PATTERN.trim();
  }
  if (env.MAISTER_OIDC_PROJECT_ROLE_MAP?.trim()) {
    input.projectRoleMap = parseJsonEnv(
      "MAISTER_OIDC_PROJECT_ROLE_MAP",
      env.MAISTER_OIDC_PROJECT_ROLE_MAP,
    );
  }
  const allowedDomains = parseCsv(env.MAISTER_OIDC_ALLOWED_DOMAINS);

  if (allowedDomains) input.allowedDomains = allowedDomains;
  const requiredGroups = parseCsv(env.MAISTER_OIDC_REQUIRED_GROUPS);

  if (requiredGroups) input.requiredGroups = requiredGroups;
  if (env.MAISTER_OIDC_FEDERATED_LOGOUT?.trim()) {
    input.federatedLogout = parseBoolEnv(
      "MAISTER_OIDC_FEDERATED_LOGOUT",
      env.MAISTER_OIDC_FEDERATED_LOGOUT,
      true,
    );
  }
  if (env.MAISTER_OIDC_END_SESSION_URL?.trim()) {
    input.endSessionUrl = env.MAISTER_OIDC_END_SESSION_URL.trim();
  }
  if (env.MAISTER_OIDC_JWKS_URI?.trim()) {
    input.jwksUri = env.MAISTER_OIDC_JWKS_URI.trim();
  }
  if (env.MAISTER_OIDC_BACKCHANNEL_LOGOUT?.trim()) {
    input.backchannelLogout = parseBoolEnv(
      "MAISTER_OIDC_BACKCHANNEL_LOGOUT",
      env.MAISTER_OIDC_BACKCHANNEL_LOGOUT,
      true,
    );
  }
  if (env.MAISTER_OIDC_ALLOW_INSECURE_HTTP?.trim()) {
    input.allowInsecureHttp = parseBoolEnv(
      "MAISTER_OIDC_ALLOW_INSECURE_HTTP",
      env.MAISTER_OIDC_ALLOW_INSECURE_HTTP,
      false,
    );
  }

  return input;
}

export function parseAuthConfig(
  env: Record<string, string | undefined> = process.env,
): AuthConfig {
  const hasJsonProviders = Boolean(env.MAISTER_AUTH_PROVIDERS?.trim());
  const setShorthandKeys = SHORTHAND_KEYS.filter((k) =>
    Boolean(env[k]?.trim()),
  );
  const hasShorthand = setShorthandKeys.length > 0;

  if (hasJsonProviders && hasShorthand) {
    log.error(
      { shorthandKeys: setShorthandKeys },
      "[auth-config.parseAuthConfig] conflicting MAISTER_AUTH_PROVIDERS and MAISTER_OIDC_* env vars",
    );
    throw new MaisterError(
      "CONFIG",
      "Cannot configure both MAISTER_AUTH_PROVIDERS and MAISTER_OIDC_* shorthand variables simultaneously",
    );
  }

  let rawProviders: unknown[] = [];

  if (hasJsonProviders) {
    log.debug(
      "[auth-config.parseAuthConfig] loading MAISTER_AUTH_PROVIDERS JSON",
    );
    const parsedJson = parseJsonEnv(
      "MAISTER_AUTH_PROVIDERS",
      env.MAISTER_AUTH_PROVIDERS!,
    );

    if (!Array.isArray(parsedJson)) {
      log.error(
        { field: "MAISTER_AUTH_PROVIDERS" },
        "[auth-config.parseAuthConfig] expected JSON array",
      );
      throw new MaisterError(
        "CONFIG",
        "MAISTER_AUTH_PROVIDERS must be a JSON array",
      );
    }
    rawProviders = parsedJson;
  } else if (hasShorthand) {
    log.debug("[auth-config.parseAuthConfig] loading MAISTER_OIDC_* shorthand");
    rawProviders = [buildShorthandProviderInput(env)];
  }

  const providers: ExternalProviderConfig[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < rawProviders.length; i += 1) {
    const parsed = providerUnionSchema.safeParse(rawProviders[i]);

    if (!parsed.success) {
      const paths = parsed.error.issues.map((issue) => issue.path.join("."));

      log.error(
        { index: i, fields: paths },
        "[auth-config.parseAuthConfig] provider validation failed",
      );
      throw new MaisterError(
        "CONFIG",
        `Invalid auth provider configuration at index ${i}: ${paths.join(", ") || "invalid shape"}`,
      );
    }

    if (seenIds.has(parsed.data.id)) {
      log.error(
        { id: parsed.data.id },
        "[auth-config.parseAuthConfig] duplicate provider id",
      );
      throw new MaisterError(
        "CONFIG",
        `Duplicate auth provider id: ${parsed.data.id}`,
      );
    }
    seenIds.add(parsed.data.id);
    providers.push(normalizeProvider(parsed.data));
  }

  const localLoginEnabled = parseBoolEnv(
    "MAISTER_AUTH_LOCAL_ENABLED",
    env.MAISTER_AUTH_LOCAL_ENABLED,
    true,
  );
  const localRegistrationEnabled = parseBoolEnv(
    "MAISTER_AUTH_LOCAL_REGISTRATION_ENABLED",
    env.MAISTER_AUTH_LOCAL_REGISTRATION_ENABLED,
    providers.length === 0,
  );

  if (!localLoginEnabled && providers.length === 0) {
    log.error(
      "[auth-config.parseAuthConfig] local login disabled with zero external providers",
    );
    throw new MaisterError(
      "CONFIG",
      "At least one authentication method must be enabled (enable local login or configure an external provider)",
    );
  }

  if (!localLoginEnabled && localRegistrationEnabled) {
    log.error(
      "[FIX:auth-config-registration] local registration enabled while local login is disabled",
    );
    throw new MaisterError(
      "CONFIG",
      "MAISTER_AUTH_LOCAL_REGISTRATION_ENABLED cannot be true when MAISTER_AUTH_LOCAL_ENABLED is false",
    );
  }

  return {
    localLoginEnabled,
    localRegistrationEnabled,
    providers,
  };
}

let cachedEnvSignature: string | null = null;
let cachedConfig: AuthConfig | null = null;

function envSignature(env: Record<string, string | undefined>): string {
  return JSON.stringify([
    env.NODE_ENV ?? "",
    env.MAISTER_AUTH_LOCAL_ENABLED ?? "",
    env.MAISTER_AUTH_LOCAL_REGISTRATION_ENABLED ?? "",
    env.MAISTER_AUTH_PROVIDERS ?? "",
    ...SHORTHAND_KEYS.map((k) => env[k] ?? ""),
  ]);
}

export function loadAuthConfig(
  env: Record<string, string | undefined> = process.env,
): AuthConfig {
  const sig = envSignature(env);

  if (cachedConfig && cachedEnvSignature === sig) {
    return cachedConfig;
  }

  const parsed = parseAuthConfig(env);

  cachedEnvSignature = sig;
  cachedConfig = parsed;

  log.info(
    {
      localLoginEnabled: parsed.localLoginEnabled,
      localRegistrationEnabled: parsed.localRegistrationEnabled,
      providers: parsed.providers.map((p) => ({
        id: p.id,
        kind: p.kind,
        provisioningMode: p.provisioningMode,
        roleSyncMode: p.roleSyncMode,
        linkByEmail: p.linkByEmail,
        federatedLogout: p.federatedLogout,
        backchannelLogout: p.backchannelLogout,
      })),
    },
    "[auth-config.loadAuthConfig] auth configuration loaded",
  );

  return parsed;
}

export function resetAuthConfigCache(): void {
  cachedEnvSignature = null;
  cachedConfig = null;
}

export function getPublicAuthConfig(
  cfg: AuthConfig = loadAuthConfig(),
): PublicAuthConfig {
  return {
    localLoginEnabled: cfg.localLoginEnabled,
    localRegistrationEnabled: cfg.localRegistrationEnabled,
    providers: cfg.providers.map((p) => ({
      id: p.id,
      name: p.name,
      kind: p.kind,
    })),
  };
}

export function isLocalLoginEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return loadAuthConfig(env).localLoginEnabled;
}

export function isLocalRegistrationEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return loadAuthConfig(env).localRegistrationEnabled;
}

export function findProviderById(
  cfg: AuthConfig,
  providerId: string,
): ExternalProviderConfig | undefined {
  return cfg.providers.find((p) => p.id === providerId);
}

export function getConfiguredProvider(
  providerId: string,
  env: Record<string, string | undefined> = process.env,
): ExternalProviderConfig | undefined {
  return findProviderById(loadAuthConfig(env), providerId);
}

export function isSyncOnLoginProvider(
  cfg: AuthConfig,
  providerId: string | null | undefined,
): boolean {
  if (!providerId) return false;
  const provider = findProviderById(cfg, providerId);

  return provider?.roleSyncMode === "sync_on_login";
}

export function isActiveSyncOnLoginProvider(
  providerId: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isSyncOnLoginProvider(loadAuthConfig(env), providerId);
}
