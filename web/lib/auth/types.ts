export type OidcSyncedClaimsSummary = {
  globalRoles: string[];
  projectMappings: Array<{ slug: string; role: string }>;
  groups: string[];
};

export type OidcSignInErrorCode =
  | "pending"
  | "disabled"
  | "domain_not_allowed"
  | "group_required"
  | "role_required"
  | "account_not_provisioned"
  | "link_conflict"
  | "email_unverified"
  | "email_conflict"
  | "email_missing"
  | "session_revoked"
  | "oidc_error";

export const OIDC_SIGN_IN_ERROR_CODES = new Set<string>([
  "pending",
  "disabled",
  "domain_not_allowed",
  "group_required",
  "role_required",
  "account_not_provisioned",
  "link_conflict",
  "email_unverified",
  "email_conflict",
  "email_missing",
  "session_revoked",
  "oidc_error",
]);
