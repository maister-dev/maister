import { describe, expect, it } from "vitest";

import {
  SPACE_LIBRARIAN_TOOLSET as MCP_SPACE_LIBRARIAN_TOOLSET,
  TOOLSETS,
} from "../../../../mcp/src/toolsets";
import {
  SPACE_LIBRARIAN_BUILTIN_DENY,
  SPACE_LIBRARIAN_MCP_SERVER,
  SPACE_LIBRARIAN_TOOLSET,
  spaceLibrarianAllowedToolNames,
  spaceLibrarianEnforcementProfile,
} from "../toolset";

import {
  asProjectRunKind,
  assertRunKindInvariant,
} from "@/lib/runs/run-kind-invariants";
import { poolForRunKind } from "@/lib/scheduler";
import { assertTokenNameAllowed, isManagedToken } from "@/lib/tokens/lifecycle";
import {
  composePromptOwnerRegistry,
  createProductionPromptOwnerRegistries,
} from "@/lib/workers/runtime";

const EXPECTED_SPACE_LIBRARIAN_TOOLS = [
  "project_list",
  "project_get",
  "task_list",
  "task_get",
  "task_search",
  "comment_list",
  "relation_list",
  "run_get",
  "run_activity",
  "readiness_get",
  "memory_recall",
  "knowledge_search",
  "knowledge_get",
  "knowledge_evidence",
  "knowledge_witness_get",
  "knowledge_conflicts",
] as const;

const FORBIDDEN_TOOLS = [
  "task_create",
  "task_update",
  "task_statement_accept",
  "task_send_to_triage",
  "task_publish_excerpt",
  "comment_create",
  "relation_add",
  "relation_remove",
  "run_launch",
  "task_launch",
  "task_launch_options",
  "task_launch_status",
  "task_launch_cancel",
  "task_launch_replace",
  "run_stop",
  "run_recover",
  "run_sync",
  "run_reopen",
  "run_operator_message",
  "run_promote",
  "run_discard",
  "run_delegate",
  "run_collect",
  "run_cancel",
  "librarian_card_propose",
  "librarian_memory_remember",
  "librarian_history_search",
  "ask_human",
  "decisions_list",
  "work_list",
  "hitl_list",
  "hitl_inbox",
  "hitl_respond",
  "knowledge_propose",
  "memory_propose",
  "agent_vault_list",
  "agent_vault_view",
  "agent_vault_search",
  "agent_vault_backlinks",
  "agent_vault_tags",
  "agent_vault_propose_edit",
  "product_artifact_publish",
] as const;

describe("Space Librarian MCP toolset & runtime invariants (SDS-04)", () => {
  it("keeps web/lib/spaces/toolset.ts and mcp/src/toolsets.ts in exact parity", () => {
    expect([...SPACE_LIBRARIAN_TOOLSET]).toEqual([
      ...EXPECTED_SPACE_LIBRARIAN_TOOLS,
    ]);
    expect([...MCP_SPACE_LIBRARIAN_TOOLSET]).toEqual([
      ...SPACE_LIBRARIAN_TOOLSET,
    ]);
    expect(TOOLSETS["space-librarian"]).toEqual(MCP_SPACE_LIBRARIAN_TOOLSET);
    expect(new Set(SPACE_LIBRARIAN_TOOLSET).size).toBe(
      SPACE_LIBRARIAN_TOOLSET.length,
    );
  });

  it("strictly excludes every mutating, launch, HITL, personal-librarian, and vault tool", () => {
    const allowed = new Set<string>(SPACE_LIBRARIAN_TOOLSET);

    for (const forbidden of FORBIDDEN_TOOLS) {
      expect(
        allowed.has(forbidden),
        `forbidden tool leaked: ${forbidden}`,
      ).toBe(false);
    }
  });

  it("builds a strict L1 enforcement profile and L2 built-in deny list", () => {
    const profile = spaceLibrarianEnforcementProfile();

    expect(profile.mcps.allowServers).toEqual([SPACE_LIBRARIAN_MCP_SERVER]);
    expect(profile.enforcedClasses).toEqual(["tools", "mcps"]);
    expect(profile.tools.allow).toEqual(spaceLibrarianAllowedToolNames());
    expect(profile.tools.allow).toHaveLength(SPACE_LIBRARIAN_TOOLSET.length);
    for (const name of profile.tools.allow) {
      expect(name.startsWith(`mcp__${SPACE_LIBRARIAN_MCP_SERVER}__`)).toBe(
        true,
      );
    }

    expect(SPACE_LIBRARIAN_BUILTIN_DENY).toEqual(
      expect.arrayContaining([
        "Read",
        "Glob",
        "Grep",
        "LS",
        "WebFetch",
        "WebSearch",
        "Bash",
        "Edit",
        "Write",
      ]),
    );
  });

  it("registers space_discussion_turn in the production prompt-owner registry", () => {
    const composed = composePromptOwnerRegistry(
      createProductionPromptOwnerRegistries(),
    );

    expect(composed.has("space_discussion_turn")).toBe(true);
    expect(composed.has("librarian_turn")).toBe(true);
  });

  it("enforces space_librarian run-kind invariants and scheduler pool mapping", () => {
    expect(() =>
      assertRunKindInvariant({
        runKind: "space_librarian",
        taskId: null,
        flowId: null,
        flowRevisionId: null,
        flowVersion: "space_librarian",
        flowRevision: "manual",
        agentId: null,
      }),
    ).not.toThrow();

    expect(() =>
      assertRunKindInvariant({
        runKind: "space_librarian",
        taskId: "task-1",
        flowId: null,
        flowRevisionId: null,
        flowVersion: "space_librarian",
        flowRevision: "manual",
      }),
    ).toThrow(/space_librarian/);

    expect(() =>
      assertRunKindInvariant({
        runKind: "space_librarian",
        taskId: null,
        flowId: null,
        flowRevisionId: null,
        flowVersion: "librarian",
        flowRevision: "manual",
      }),
    ).toThrow(/flowVersion=space_librarian/);

    expect(() => asProjectRunKind("space_librarian", "run-1")).toThrow(
      /space_librarian/,
    );
    expect(poolForRunKind("space_librarian")).toBe("librarian");
  });

  it("reserves space-librarian-turn: prefix and excludes space_librarian from managed tokens", () => {
    expect(() =>
      assertTokenNameAllowed("space-librarian-turn:turn-123"),
    ).toThrow(/reserved machine-token prefix/);
    expect(() =>
      assertTokenNameAllowed("  SPACE-LIBRARIAN-TURN:turn-123"),
    ).toThrow(/reserved machine-token prefix/);

    expect(
      isManagedToken({
        token_kind: "space_librarian",
        name: "custom",
        origin_kind: null,
        bound_run_id: null,
      }),
    ).toBe(false);
  });
});
