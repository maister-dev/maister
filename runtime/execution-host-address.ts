export const WORKSPACE_GIT_RECOVERY_HEADER = "x-maister-workspace-git-recovery";
export const WORKSPACE_BRANCH_UPDATE_HEADER = "x-maister-workspace-branch-update";
export const OPERATIONAL_WORKSPACE_HEADER = "x-maister-operational-workspace";
export const WORKSPACE_OUTPUT_VERIFICATION_HEADER =
  "x-maister-workspace-output-verification";
export const CAPABILITY_PROFILE_HEADER = "x-maister-capability-profile";
export const CONVERSATION_WORKSPACE_HEADER = "x-maister-conversation-workspace";
export const EXECUTION_ISOLATION_HEADER = "x-maister-execution-isolation";
export const CAPABILITY_PROFILE_V2 = "capabilities.profile.v2";
export const EXECUTION_HOST_KEY_HEADER = "x-maister-execution-host-key";
export const WORKLOAD_WEB_ORIGIN_HEADER = "x-maister-workload-web-origin";
export const EXECUTION_HOST_KEY_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
export const EXECUTION_HOST_CAPABILITY_VARY = [
  CAPABILITY_PROFILE_HEADER,
  WORKSPACE_GIT_RECOVERY_HEADER,
  WORKSPACE_BRANCH_UPDATE_HEADER,
  OPERATIONAL_WORKSPACE_HEADER,
  WORKSPACE_OUTPUT_VERIFICATION_HEADER,
  EXECUTION_HOST_KEY_HEADER,
  EXECUTION_ISOLATION_HEADER,
  CONVERSATION_WORKSPACE_HEADER,
] as const;
