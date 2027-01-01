import type { ParsedAgentDefinition } from "@/lib/agents/definition";

import { describe, expect, it } from "vitest";

import {
  evaluateDetachPreviewBlockers,
  evaluateFlowAgentCapabilityOverrideBlocker,
} from "@/lib/agents/external-binding";
import {
  classifyAgentDefinitionForTaskAssignment,
  proposedAssignmentSettings,
} from "@/lib/tasks/execution-target";

describe("external-binding preview pure policy helpers (R17)", () => {
  it("builds proposed assignment settings for enabled participating updates and skips disabled/off attachments", () => {
    expect(
      proposedAssignmentSettings(
        { enabled: true, taskParticipation: "off" },
        { taskParticipation: "automatic" },
      ),
    ).toEqual({
      candidate: { taskParticipation: "automatic" },
    });

    expect(
      proposedAssignmentSettings(
        { enabled: true, taskParticipation: "manual" },
        { enabled: false },
      ),
    ).toBeNull();

    expect(
      proposedAssignmentSettings(
        { enabled: true, taskParticipation: "automatic" },
        { taskParticipation: "off" },
      ),
    ).toBeNull();

    expect(
      proposedAssignmentSettings(
        { enabled: false, taskParticipation: "automatic" },
        { runnerOverrideId: "runner-1" },
      ),
    ).toBeNull();

    expect(
      proposedAssignmentSettings(
        { enabled: true, taskParticipation: "manual" },
        { runnerOverrideId: null, selectedSkillPins: [] },
      ),
    ).toEqual({
      candidate: { runnerOverrideId: null, selectedSkillPins: [] },
    });
  });

  it("classifies flow-bound agents and rejects unsupported capability overrides on flow agents", () => {
    const flowAgent: ParsedAgentDefinition = {
      id: "team:flow-agent",
      name: "Flow Agent",
      description: "Flow-backed agent",
      routeWhen: null,
      kind: "code_delivery",
      completion: null,
      taskQualification: null,
      runner: null,
      workspace: "worktree",
      workspaceRef: null,
      mode: "session",
      triggers: ["manual"],
      capabilityProfile: { skills: [], mcps: ["github"] },
      platformMcp: false,
      riskTier: "standard",
      flow: "team:build",
      recommended: null,
      hooks: null,
      config: null,
      memory: "none",
      prompt: "Execute build flow.",
    };

    expect(classifyAgentDefinitionForTaskAssignment(flowAgent)).toContain(
      "flow_bound",
    );
    expect(
      evaluateFlowAgentCapabilityOverrideBlocker(flowAgent, {
        toolAuthorityOverride: { allowedMcpServers: ["github"] },
      }),
    ).toBe("flow_agent_capability_override_unsupported");
    expect(
      evaluateFlowAgentCapabilityOverrideBlocker(flowAgent, {
        nativeSubagentPolicy: "forbidden",
      }),
    ).toBe("flow_agent_capability_override_unsupported");
    expect(
      evaluateFlowAgentCapabilityOverrideBlocker(flowAgent, {
        toolAuthorityOverride: null,
        nativeSubagentPolicy: "inherited",
      }),
    ).toBeNull();
    expect(
      evaluateFlowAgentCapabilityOverrideBlocker(
        { flow: null },
        {
          toolAuthorityOverride: { allowedMcpServers: ["github"] },
          nativeSubagentPolicy: "forbidden",
        },
      ),
    ).toBeNull();
  });

  it("computes detach blockers for active and assigned tasks and clears non-active blocker when clearAssignedTasks=true", () => {
    expect(
      evaluateDetachPreviewBlockers(
        { assignedTaskIds: ["task-1"], activeAssignedTaskIds: ["task-1"] },
        true,
      ),
    ).toEqual(["agent_detach_active_owner"]);

    expect(
      evaluateDetachPreviewBlockers(
        { assignedTaskIds: ["task-1"], activeAssignedTaskIds: [] },
        false,
      ),
    ).toEqual(["agent_detach_assigned_tasks_exist"]);

    expect(
      evaluateDetachPreviewBlockers(
        { assignedTaskIds: ["task-1"], activeAssignedTaskIds: [] },
        true,
      ),
    ).toEqual([]);

    expect(
      evaluateDetachPreviewBlockers(
        { assignedTaskIds: [], activeAssignedTaskIds: [] },
        false,
      ),
    ).toEqual([]);
  });
});
