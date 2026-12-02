import type { MaisterErrorCode } from "@/lib/errors-core";

const ADMIN_USER_ERRORS = {
  admin_user_email_in_use: { code: "CONFLICT", key: "adminUserEmailInUse" },
  admin_user_self_disable: {
    code: "PRECONDITION",
    key: "adminUserSelfDisable",
  },
  admin_user_self_demote: { code: "PRECONDITION", key: "adminUserSelfDemote" },
  admin_user_last_active_admin: {
    code: "PRECONDITION",
    key: "adminUserLastActiveAdmin",
  },
  admin_user_missing: { code: "PRECONDITION", key: "adminUserMissing" },
  admin_user_self_delete: { code: "PRECONDITION", key: "adminUserSelfDelete" },
  admin_user_delete_ineligible: {
    code: "PRECONDITION",
    key: "adminUserDeleteIneligible",
  },
  admin_user_delete_referenced: {
    code: "PRECONDITION",
    key: "adminUserDeleteReferenced",
  },
  admin_user_role_idp_managed: {
    code: "PRECONDITION",
    key: "adminUserRoleIdpManaged",
  },
  admin_user_password_idp_managed: {
    code: "PRECONDITION",
    key: "adminUserPasswordIdpManaged",
  },
  local_auth_disabled: {
    code: "PRECONDITION",
    key: "adminUserPasswordLocalDisabled",
  },
} as const satisfies Record<string, { code: MaisterErrorCode; key: string }>;

export type AdminUserErrorReason = keyof typeof ADMIN_USER_ERRORS;

export function isAdminUserErrorReason(
  code: string | undefined,
  reason: unknown,
): reason is AdminUserErrorReason {
  return (
    typeof reason === "string" &&
    Object.hasOwn(ADMIN_USER_ERRORS, reason) &&
    ADMIN_USER_ERRORS[reason as AdminUserErrorReason].code === code
  );
}

export function adminUserErrorKey(
  code: string | undefined,
  reason: unknown,
): string | undefined {
  return isAdminUserErrorReason(code, reason)
    ? ADMIN_USER_ERRORS[reason].key
    : undefined;
}
