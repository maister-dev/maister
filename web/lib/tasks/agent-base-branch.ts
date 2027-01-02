export type AgentBaseOverride = Readonly<{
  origin: "workspace_ref" | "link_override" | "recommended";
  branch: string;
}>;

/** These sources precede the task's editable base in admission and its editor. */
export function agentBaseOverride(input: {
  workspaceRef: string | null;
  branchBase: string | null;
  recommended: string | undefined;
}): AgentBaseOverride | null {
  if (input.workspaceRef !== null) return { origin: "workspace_ref", branch: input.workspaceRef };
  if (input.branchBase !== null) return { origin: "link_override", branch: input.branchBase };
  if (input.recommended !== undefined) return { origin: "recommended", branch: input.recommended };

  return null;
}
