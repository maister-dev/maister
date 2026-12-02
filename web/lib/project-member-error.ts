import type { MaisterErrorCode } from "@/lib/errors-core";

const PROJECT_MEMBER_ERRORS = {
  project_member_idp_managed: {
    code: "PRECONDITION",
    key: "projectMemberIdpManaged",
  },
} as const satisfies Record<string, { code: MaisterErrorCode; key: string }>;

export type ProjectMemberErrorReason = keyof typeof PROJECT_MEMBER_ERRORS;

export function isProjectMemberErrorReason(
  code: string | undefined,
  reason: unknown,
): reason is ProjectMemberErrorReason {
  return (
    typeof reason === "string" &&
    Object.hasOwn(PROJECT_MEMBER_ERRORS, reason) &&
    PROJECT_MEMBER_ERRORS[reason as ProjectMemberErrorReason].code === code
  );
}

export function projectMemberErrorKey(
  code: string | undefined,
  reason: unknown,
): string | undefined {
  return isProjectMemberErrorReason(code, reason)
    ? PROJECT_MEMBER_ERRORS[reason].key
    : undefined;
}
