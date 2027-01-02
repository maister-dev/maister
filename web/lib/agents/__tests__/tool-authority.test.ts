import type { SupervisorDiagnosticsStatus } from "@/lib/execution-host";

import { describe, expect, it } from "vitest";

import { nativeSubagentPolicyDigest } from "@/lib/agents/execution-policy";
import {
  assertAgentToolAuthority,
  resolveAgentSessionGuard,
  resolveAgentToolEnforcementProfile,
} from "@/lib/agents/tool-authority";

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

  it("treats empty isolationPolicyCeiling arrays ([]) as zero allowed tools/MCPs and blocks platform facade admission", async () => {
    await expect(
      resolveAgentToolEnforcementProfile({
        projectId: "proj-1",
        agentId: "team:developer",
        adapter: "claude",
        permissionPolicy: "default",
        effectiveExternalMcps: ["github"],
        platformFacadeEnabled: true,
        toolAuthorityOverride: { allowedTools: ["Read"] },
        isolationPolicyCeiling: { toolIds: [], mcpIds: [] },
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: {
        reason: "tool_authority_exceeds_ceiling",
        field: "allowedTools",
        tool: "Read",
      },
    });

    await expect(
      resolveAgentToolEnforcementProfile({
        projectId: "proj-1",
        agentId: "team:developer",
        adapter: "claude",
        permissionPolicy: "default",
        effectiveExternalMcps: ["github"],
        platformFacadeEnabled: true,
        toolAuthorityOverride: { allowedMcpServers: ["github"] },
        isolationPolicyCeiling: { toolIds: [], mcpIds: [] },
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: {
        reason: "tool_authority_exceeds_ceiling",
        field: "allowedMcpServers",
        server: "github",
      },
    });

    // Empty mcpIds ceiling must also block admitFacadeServer("maister") even
    // when platformFacadeEnabled is true.
    const emptyMcpCeiling = await resolveAgentToolEnforcementProfile({
      projectId: "proj-1",
      agentId: "team:developer",
      adapter: "claude",
      permissionPolicy: "default",
      effectiveExternalMcps: [],
      platformFacadeEnabled: true,
      toolAuthorityOverride: { allowedMcpServers: [] },
      isolationPolicyCeiling: { toolIds: [], mcpIds: [] },
    });

    expect(emptyMcpCeiling.enforcementProfile?.mcps?.allowServers).toEqual([]);
    expect(emptyMcpCeiling.enforcementProfile?.mcps?.allowServers).not.toContain(
      "maister",
    );

    const forbidWithEmptyMcpCeiling = await resolveAgentToolEnforcementProfile({
      projectId: "proj-1",
      agentId: "team:developer",
      adapter: "claude",
      permissionPolicy: "default",
      effectiveExternalMcps: [],
      platformFacadeEnabled: true,
      toolAuthorityOverride: null,
      forbidNativeSubagents: true,
      isolationPolicyCeiling: { toolIds: [], mcpIds: [] },
    });

    expect(forbidWithEmptyMcpCeiling.enforcementProfile?.mcps).toBeUndefined();
  });

  it("refuses contradictory strictEnforcement: false alongside tool or MCP allowlists", async () => {
    expect(() =>
      assertAgentToolAuthority([], {
        allowedTools: ["Read"],
        strictEnforcement: false,
      }),
    ).toThrow(
      expect.objectContaining({
        code: "CONFIG",
        details: { reason: "strict_enforcement_conflict" },
      }),
    );

    await expect(
      resolveAgentToolEnforcementProfile({
        projectId: "proj-1",
        agentId: "team:developer",
        adapter: "claude",
        permissionPolicy: "default",
        effectiveExternalMcps: ["github"],
        platformFacadeEnabled: false,
        toolAuthorityOverride: {
          allowedMcpServers: ["github"],
          strictEnforcement: false,
        },
      }),
    ).rejects.toMatchObject({
      code: "CONFIG",
      details: { reason: "strict_enforcement_conflict" },
    });

    // Without allowlists, strictEnforcement: false is not contradictory.
    expect(() =>
      assertAgentToolAuthority([], {
        withheldOptionalMcps: ["optional-mcp"],
        strictEnforcement: false,
      }),
    ).not.toThrow();
  });

  it("threads isolationPolicyCeiling through resolveAgentSessionGuard", async () => {
    const toolAuthorityOverride = { allowedTools: ["Read"] };
    const checkedAt = new Date().toISOString();
    const smoke = {
      status: "ok" as const,
      checkedAt,
      reason: null,
      protocolVersion: 1,
    };
    const diagnostics = async (): Promise<SupervisorDiagnosticsStatus> => ({
      kind: "ready",
      diagnostics: {
        status: "ready",
        version: "1",
        checkedAt,
        envRefs: [],
        adapters: [
          {
            id: "claude",
            binary: "claude-agent-acp",
            source: "path",
            path: "/usr/bin/claude",
            available: true,
            version: "0.75.1",
            error: null,
            smoke: {
              ...smoke,
              readOnlySession: { ...smoke, probeVersion: 1, staleReason: null },
              capabilityEnforcement: smoke,
              nativeSubagentProhibition: {
                status: "ok",
                checkedAt,
                reason: null,
                probeVersion: 1,
                staleReason: null,
                hostId: "host-1",
                adapterVersion: "0.75.1",
                mode: "isolated",
                policyDigest: nativeSubagentPolicyDigest(
                  toolAuthorityOverride,
                  "forbidden",
                ),
                resumeVerified: true,
              },
            },
          },
        ],
      },
    });

    await expect(
      resolveAgentSessionGuard({
        projectId: "proj-1",
        agentId: "team:developer",
        hostId: "host-1",
        runner: {
          id: "runner-1",
          adapter: "claude",
          capabilityAgent: "claude",
          model: "claude-sonnet-4-6",
          providerKind: "anthropic",
          provider: { kind: "anthropic" },
          permissionPolicy: "default",
        },
        mode: "isolated",
        isResume: false,
        nativeSubagentPolicy: "forbidden",
        toolAuthorityOverride,
        effectiveExternalMcps: [],
        platformFacadeEnabled: true,
        isolationPolicyCeiling: { toolIds: [], mcpIds: [] },
        checkDiagnostics: diagnostics,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: {
        reason: "tool_authority_exceeds_ceiling",
        field: "allowedTools",
      },
    });
  });
});
