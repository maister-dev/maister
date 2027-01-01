export const NATIVE_SUBAGENT_POLICIES = [
  "inherited",
  "allowed",
  "forbidden",
] as const;

export const DELIVERY_POLICY_STRATEGIES = [
  "merge",
  "rebase_merge",
  "pull_request",
  "ai_rebase_merge",
  "publish_branch",
] as const;

export const DELIVERY_POLICY_PUSH_MODES = ["never", "on_success"] as const;

export const DELIVERY_POLICY_TRIGGERS = ["manual", "auto_on_ready"] as const;

export const TASK_PARTICIPATION_MODES = [
  "off",
  "manual",
  "automatic",
] as const;

export const AGENT_CAPABILITY_REF_PATTERN =
  /^(?!\.$)(?!.*\.\.)[A-Za-z0-9._-]+$/;
export const AGENT_TOOL_NAME_PATTERN = /^[A-Za-z0-9_.:/-]+$/;
export const AGENT_SKILL_TREE_DIGEST_PATTERN = /^[a-f0-9]{64}$/;
export const AGENT_AUTHORITY_MAX_MCPS = 64;
export const AGENT_AUTHORITY_MAX_TOOLS = 128;

/** Attachment grants. Empty MCP lists deny all servers. Isolation ceilings have separate semantics. */
export function agentAuthorityInputError(override: Readonly<{
  allowedTools?: readonly string[];
  allowedMcpServers?: readonly string[];
  strictEnforcement?: boolean;
}>): Readonly<{ reason: string; message: string }> | null {
  if (override.allowedTools?.length === 0)
    return {
      reason: "empty_tools_allowlist",
      message: "Tool enforcement requires a non-empty allowedTools set",
    };

  const explicit = override.allowedTools !== undefined || override.allowedMcpServers !== undefined;

  if (override.strictEnforcement === false && explicit)
    return {
      reason: "strict_enforcement_conflict",
      message: "Tool and MCP allowlists require strict enforcement and cannot set strictEnforcement to false",
    };
  if (override.strictEnforcement && !explicit)
    return {
      reason: "missing_authority_allowlist",
      message: "Strict enforcement requires a tool or MCP allowlist",
    };
  return null;
}
