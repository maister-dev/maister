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
