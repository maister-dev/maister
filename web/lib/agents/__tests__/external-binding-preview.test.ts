import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  lockBindingImpactMock,
  resolveEffectiveAgentDefinitionMock,
  resolveAgentSelectedSkillsMock,
  readPackageMcpScopesMock,
  loadTaskAgentAttachmentAdditionalMcpRefsMock,
  evaluateAttachmentTaskEligibilityMock,
} = vi.hoisted(() => ({
  lockBindingImpactMock: vi.fn(),
  resolveEffectiveAgentDefinitionMock: vi.fn(),
  resolveAgentSelectedSkillsMock: vi.fn(),
  readPackageMcpScopesMock: vi.fn(),
  loadTaskAgentAttachmentAdditionalMcpRefsMock: vi.fn(),
  evaluateAttachmentTaskEligibilityMock: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/agents/binding-review", () => ({
  bindingChanged: () => {
    throw new Error("binding_changed");
  },
  lockBindingImpact: lockBindingImpactMock,
}));
vi.mock(import("@/lib/agents/effective"), async (importOriginal) => ({
  ...(await importOriginal()),
  resolveEffectiveAgentDefinition: resolveEffectiveAgentDefinitionMock,
}));
vi.mock("@/lib/capabilities/selected-skills", () => ({
  resolveAgentSelectedSkills: resolveAgentSelectedSkillsMock,
}));
vi.mock("@/lib/packages/mcp-scope", () => ({
  readPackageMcpScopes: readPackageMcpScopesMock,
}));
vi.mock(import("@/lib/agents/project-instance-profile"), async (importOriginal) => ({
  ...(await importOriginal()),
  connectedAgentMcpRefs: async () => ["github"],
}));
vi.mock(import("@/lib/tasks/agent-attachment-digest"), async (importOriginal) => ({
  ...(await importOriginal()),
  loadTaskAgentAttachmentAdditionalMcpRefs:
    loadTaskAgentAttachmentAdditionalMcpRefsMock,
}));
vi.mock("@/lib/tasks/execution-target", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/tasks/execution-target")>();

  return {
    ...actual,
    evaluateAttachmentTaskEligibility: evaluateAttachmentTaskEligibilityMock,
  };
});

import { inspectBinding } from "@/lib/agents/external-binding";
import { MaisterError } from "@/lib/errors";

function fakeTx(rowsByTable: {
  link?: Array<Record<string, unknown>>;
  project?: Array<Record<string, unknown>>;
}) {
  return {
    select: () => ({
      from: () => ({
        where: () =>
          Promise.resolve(rowsByTable.project ?? rowsByTable.link ?? []),
      }),
    }),
  } as never;
}

describe("external-binding inspectBinding preview validation (R17)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readPackageMcpScopesMock.mockResolvedValue([]);
    loadTaskAgentAttachmentAdditionalMcpRefsMock.mockResolvedValue([]);
    resolveAgentSelectedSkillsMock.mockResolvedValue({ drift: [] });
  });

  it("reports taskParticipation=automatic eligibility blockers on update", async () => {
    lockBindingImpactMock.mockResolvedValue({
      guard: {
        installRevision: "inst-1",
        linkId: "link-1",
        expectedRevision: 2,
        schedulesRevision: 1,
      },
      impacts: [],
      assignedTaskIds: [],
      activeAssignedTaskIds: [],
    });
    resolveEffectiveAgentDefinitionMock.mockResolvedValue({
      packageName: "team",
      packageInstallId: "inst-1",
      parsed: {
        id: "team:dev",
        name: "Developer",
        mode: "session",
        kind: "code_delivery",
        workspace: "worktree",
        triggers: ["manual"],
        riskTier: "write",
        flow: null,
        role: null,
        config: null,
        capabilityProfile: { skills: [], mcps: [] },
        platformMcp: false,
      },
    });
    evaluateAttachmentTaskEligibilityMock.mockResolvedValue({
      eligible: false,
      canParticipate: false,
      blockers: ["runner_unavailable"],
    });

    const result = await inspectBinding(
      fakeTx({ link: [{ enabled: true, taskParticipation: "off" }] }),
      { projectId: "proj-1", agentId: "team:dev" },
      "tok-1",
      {
        action: "update",
        installRevision: "inst-1",
        linkId: "link-1",
        expectedRevision: 2,
        schedulesRevision: 1,
        taskParticipation: "automatic",
      },
    );

    expect(evaluateAttachmentTaskEligibilityMock).toHaveBeenCalledOnce();
    expect(result.blockers).toContain("runner_unavailable");
  });

  it("reports P6/P7 blockers during attach preview (flow-backed refusal, skill pin error, MCP override error, delivery restriction)", async () => {
    lockBindingImpactMock.mockResolvedValue({
      guard: {
        installRevision: "inst-1",
        linkId: null,
        expectedRevision: null,
        schedulesRevision: null,
      },
      impacts: [],
      assignedTaskIds: [],
      activeAssignedTaskIds: [],
    });
    resolveEffectiveAgentDefinitionMock.mockResolvedValue({
      packageName: "team",
      packageInstallId: "inst-1",
      parsed: {
        id: "team:flow-agent",
        name: "Flow Agent",
        mode: "session",
        kind: "code_delivery",
        workspace: "worktree",
        triggers: ["manual"],
        riskTier: "write",
        flow: "team:build",
        role: null,
        config: null,
        capabilityProfile: { skills: [], mcps: ["github"] },
        platformMcp: false,
      },
    });
    resolveAgentSelectedSkillsMock.mockRejectedValue(
      new MaisterError("CONFIG", "drifted", {
        details: { reason: "selected_skill_drifted" },
      }),
    );

    const tx = fakeTx({
      project: [
        {
          mainBranch: "main",
          promotionMode: "pull_request",
          deliveryPolicyDefault: {
            strategy: "pull_request",
            push: "never",
            trigger: "manual",
            targetBranch: "main",
          },
          deliveryPolicyRestrictions: {
            allowedStrategies: ["pull_request"],
            allowAutoPush: false,
          },
        },
      ],
    });

    const result = await inspectBinding(
      tx,
      { projectId: "proj-1", agentId: "team:flow-agent" },
      "tok-1",
      {
        action: "attach",
        installRevision: "inst-1",
        enabled: true,
        taskParticipation: "automatic",
        selectedSkillPins: [
          {
            packageName: "team",
            attachmentId: "att-1",
            packageInstallId: "inst-1",
            resolvedRevision: "rev-1",
            bundleId: "team-skills",
            slug: "review",
            treeDigest: "a".repeat(64),
          },
        ],
        toolAuthorityOverride: {
          allowedMcpServers: ["github", "unknown-mcp"],
        },
        nativeSubagentPolicy: "forbidden",
        deliveryPolicyOverride: {
          strategy: "merge",
        },
      },
    );

    expect(readPackageMcpScopesMock).toHaveBeenCalledWith(
      tx,
      "proj-1",
      "inst-1",
    );
    expect(result.blockers).toContain(
      "flow_agent_capability_override_unsupported",
    );
    expect(result.blockers).toContain("selected_skill_drifted");
    expect(result.blockers).toContain("tool_authority_exceeds_ceiling");
    expect(result.blockers).toContain("delivery_policy_restricted");
    expect(result.blockers).toContain("flow_bound");
  });
});
