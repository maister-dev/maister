import { describe, expect, it } from "vitest";

import { resolveAgentToolEnforcementProfile } from "@/lib/agents/tool-authority";

describe("resolveAgentToolEnforcementProfile (F01)", () => {
  it("always sets allowedToolApproval='execution_policy' so tool allowlists never bypass human approval", async () => {
    const allowedToolsRes = await resolveAgentToolEnforcementProfile({
      projectId: "proj-1",
      agentId: "team:developer",
      adapter: "claude",
      permissionPolicy: "default",
      effectiveExternalMcps: ["github"],
      platformFacadeEnabled: true,
      toolAuthorityOverride: {
        allowedTools: ["Bash", "Edit"],
        allowedMcpServers: ["github"],
      },
    });

    expect(allowedToolsRes.enforcementProfile).toMatchObject({
      allowedToolApproval: "execution_policy",
      tools: { allow: ["Bash", "Edit"] },
      mcps: { allowServers: ["github", "maister"] },
      enforcedClasses: ["tools", "mcps"],
    });

    const forbidNativeRes = await resolveAgentToolEnforcementProfile({
      projectId: "proj-1",
      agentId: "team:developer",
      adapter: "claude",
      permissionPolicy: "default",
      effectiveExternalMcps: [],
      platformFacadeEnabled: false,
      toolAuthorityOverride: null,
      forbidNativeSubagents: true,
    });

    expect(forbidNativeRes.enforcementProfile).toMatchObject({
      allowedToolApproval: "execution_policy",
      forbidNativeSubagents: true,
      enforcedClasses: ["tools"],
    });
  });
});
