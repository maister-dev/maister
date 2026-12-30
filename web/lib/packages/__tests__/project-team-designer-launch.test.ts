import { readFile } from "node:fs/promises";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { parseAgentDefinition } from "@/lib/agents/definition";
import { classifyAgentDefinitionForTaskAssignment } from "@/lib/tasks/execution-target";

const DESIGNER_FIXTURE = path.resolve(
  "test-support/fixtures/project-team/maister-agents/designer.md",
);

describe("project-team:designer launchability contract (F24)", () => {
  it("parses cleanly as an eligible repo_read non-code task agent without qualifier-only workspace_ref", async () => {
    const raw = await readFile(DESIGNER_FIXTURE, "utf8");
    const parsed = parseAgentDefinition("project-team:designer", raw);

    expect(parsed).toMatchObject({
      kind: "code_delivery",
      workspace: "repo_read",
      workspaceRef: null,
      mode: "session",
      triggers: ["manual"],
      riskTier: "read_only",
      platformMcp: true,
      memory: "enabled",
    });
    expect(parsed.routeWhen).toBeTruthy();
    expect(parsed.prompt).toContain("non-code");
    expect(parsed.prompt).not.toMatch(/when explicitly launched with a writable\s+worktree/i);

    // Direct task assignment admission must accept designer with zero blockers.
    expect(classifyAgentDefinitionForTaskAssignment(parsed)).toEqual([]);
  });

  it("refuses qualifier-only workspace_ref=task_target on non-qualifier code_delivery definitions", () => {
    const badDesigner = [
      "---",
      "name: Broken designer",
      'description: "Attempts qualifier-only workspace_ref."',
      "kind: code_delivery",
      "workspace: repo_read",
      "workspace_ref: task_target",
      "mode: session",
      "triggers: [manual]",
      "risk_tier: read_only",
      "---",
      "Produce a design report.",
    ].join("\n");

    expect(() =>
      parseAgentDefinition("project-team:broken-designer", badDesigner),
    ).toThrow(/workspace_ref=task_target is supported only for task qualifier agents/);
  });
});
