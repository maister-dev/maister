import type { CompiledNode } from "@/lib/flows/graph/compile";

import pino from "pino";
import { describe, expect, it } from "vitest";

import { isMaisterError, MaisterError } from "@/lib/errors";
import { reworkClaimErrorResponse } from "@/lib/runs/rework-claim-http";
import {
  assertReworkClaimEligible,
  evaluateCompleteNodePreflight,
  FAILED_CLAIM_ANCHOR_NODE_TYPES,
  REWORK_CLAIM_ELIGIBLE_STATUSES,
  resolveFailedOrCrashedClaimAnchor,
  resolveFailedReturnMode,
  type FailedClaimAnchorAttempt,
  type ReworkClaimEligibilityRun,
  type ReworkClaimEligibilityWorkspace,
} from "@/lib/runs/rework-claim";

// T-A1 (AC-A1) / T-A2 (AC-A2) — ADR-160 + ADR-228 eligibility.
// The gate is an ALLOW-LIST: every term must hold, and a status not named is
// rejected by default rather than falling through.

function run(
  over: Partial<ReworkClaimEligibilityRun> = {},
): ReworkClaimEligibilityRun {
  return {
    status: "Review",
    runKind: "flow",
    companyId: null,
    agentKind: null,
    parentRunId: null,
    workspaceMode: null,
    isLaunchedLineage: false,
    isSpecialistLinked: false,
    projectArchivedAt: null,
    ...over,
  };
}

function ws(
  over: Partial<ReworkClaimEligibilityWorkspace> = {},
): ReworkClaimEligibilityWorkspace {
  return {
    removedAt: null,
    archivedAt: null,
    worktreePath: "/tmp/maister/worktrees/run-1",
    ownershipKind: "legacy_path",
    claimBusy: false,
    ...over,
  };
}

function refusal(
  r: ReworkClaimEligibilityRun,
  workspace: ReworkClaimEligibilityWorkspace | null = ws(),
): { code: string; message: string; reason?: unknown } | null {
  try {
    assertReworkClaimEligible(r, workspace);

    return null;
  } catch (err) {
    return {
      code: isMaisterError(err) ? err.code : "UNKNOWN",
      message: err instanceof Error ? err.message : String(err),
      reason: isMaisterError(err) ? err.details?.reason : undefined,
    };
  }
}

describe("T-A1 / T-FC4 ADR-160 + ADR-228 — rework-claim eligibility allow-list", () => {
  it.each(["Review", "Failed", "Crashed"] as const)(
    "T-FC4: admits a top-level, non-shared, non-lineage %s flow run with a live workspace",
    (status) => {
      expect(REWORK_CLAIM_ELIGIBLE_STATUSES).toEqual([
        "Review",
        "Failed",
        "Crashed",
      ]);
      expect(refusal(run({ status }))).toBeNull();
    },
  );

  it.each([
    ["Running"],
    ["NeedsInput"],
    ["NeedsInputIdle"],
    ["HumanWorking"],
    ["Waiting"],
    ["WaitingOnChildren"],
    ["Done"],
    ["Abandoned"],
    ["Pending"],
  ])("refuses status %s with PRECONDITION", (status) => {
    const r = refusal(run({ status }));

    expect(r?.code).toBe("PRECONDITION");
    expect(r?.message).toContain("Review");
  });

  // Allow-list default: an unrecognized status must be refused, not admitted.
  it("rejects an unknown future status by default", () => {
    const r = refusal(run({ status: "PausedByPolicy" }));

    expect(r?.code).toBe("PRECONDITION");
  });

  it("refuses an orchestrator child, protecting SETTLED_RUN_STATUSES", () => {
    const r = refusal(run({ parentRunId: "parent-1" }));

    expect(r?.code).toBe("PRECONDITION");
    expect(r?.message.toLowerCase()).toContain("orchestrator");
  });

  it("refuses a shared-tree run", () => {
    const r = refusal(run({ workspaceMode: "shared" }));

    expect(r?.code).toBe("PRECONDITION");
    expect(r?.message.toLowerCase()).toContain("shared");
  });

  it("refuses a launched evaluation participant", () => {
    const r = refusal(run({ isLaunchedLineage: true }));

    expect(r?.code).toBe("PRECONDITION");
    expect(r?.message.toLowerCase()).toContain("evaluation");
  });

  it("T-FC4: refuses company, agentKind, specialist-linked, archived project, archived/host_owned/future-ownership/missing-path/busy workspace with structured details.reason", () => {
    expect(refusal(run({ status: "Failed", companyId: "co-1" }))).toMatchObject(
      { code: "PRECONDITION", reason: "company_flow_run" },
    );
    expect(
      refusal(run({ status: "Failed", agentKind: "operational" })),
    ).toMatchObject({ code: "PRECONDITION", reason: "agent_kind_run" });
    expect(
      refusal(run({ status: "Failed", isSpecialistLinked: true })),
    ).toMatchObject({ code: "PRECONDITION", reason: "specialist_linked" });
    expect(
      refusal(run({ status: "Failed", projectArchivedAt: new Date() })),
    ).toMatchObject({ code: "PRECONDITION", reason: "project_archived" });
    expect(
      refusal(run({ status: "Failed" }), ws({ archivedAt: new Date() })),
    ).toMatchObject({ code: "PRECONDITION", reason: "workspace_archived" });
    expect(
      refusal(run({ status: "Failed" }), ws({ ownershipKind: "host_owned" })),
    ).toMatchObject({ code: "PRECONDITION", reason: "workspace_host_owned" });
    expect(
      refusal(
        run({ status: "Failed" }),
        ws({ ownershipKind: "future_remote_lease" as never }),
      ),
    ).toMatchObject({ code: "PRECONDITION", reason: "workspace_host_owned" });
    expect(
      refusal(run({ status: "Failed" }), ws({ worktreePath: null })),
    ).toMatchObject({ code: "PRECONDITION", reason: "workspace_path_missing" });
    expect(
      refusal(run({ status: "Failed" }), ws({ worktreePath: "   " })),
    ).toMatchObject({ code: "PRECONDITION", reason: "workspace_path_missing" });

    const busy = refusal(run({ status: "Crashed" }), ws({ claimBusy: true }));

    expect(busy?.code).toBe("CONFLICT");
    expect(busy?.reason).toBe("workspace_busy");
  });

  it("refuses an absent workspace", () => {
    const r = refusal(run(), null);

    expect(r?.code).toBe("PRECONDITION");
    expect(r?.message.toLowerCase()).toContain("workspace");
  });

  it("refuses a removed workspace", () => {
    const r = refusal(run(), ws({ removedAt: new Date() }));

    expect(r?.code).toBe("PRECONDITION");
    expect(r?.message.toLowerCase()).toContain("removed");
  });
});

describe("T-A2 ADR-160 — agent runs are structurally excluded", () => {
  it.each([["agent"], ["scratch"]])(
    "refuses run_kind %s and names the alternatives",
    (runKind) => {
      const r = refusal(run({ runKind }));

      expect(r?.code).toBe("PRECONDITION");
      expect(r?.message.toLowerCase()).toContain("flow");
      expect(r?.message.toLowerCase()).toMatch(/sync|relaunch|new run/);
    },
  );

  it("diverges from ADR-141 sync, which admits agent runs", () => {
    const r = refusal(run({ runKind: "agent" }));

    expect(r).not.toBeNull();
  });
});

function compiledNode(
  id: string,
  nodeType: CompiledNode["nodeType"],
  over: Partial<CompiledNode> = {},
): CompiledNode {
  return {
    id,
    nodeType,
    source: { kind: "node", node: { id, type: nodeType } as never },
    transitions: { success: "done" },
    gates: [],
    retrySafe: false,
    ...over,
  };
}

describe("T-FC4 ADR-228 — resolveFailedOrCrashedClaimAnchor", () => {
  it("T-FC4: selects the latest non-human Failed or open Running attempt for ai_coding, cli, and check (including discard-only crashes)", () => {
    expect(FAILED_CLAIM_ANCHOR_NODE_TYPES).toEqual([
      "ai_coding",
      "cli",
      "check",
    ]);

    for (const nodeType of FAILED_CLAIM_ANCHOR_NODE_TYPES) {
      const graph = {
        nodes: new Map<string, CompiledNode>([
          ["step", compiledNode("step", nodeType)],
        ]),
      };
      const olderFailed: FailedClaimAnchorAttempt = {
        id: "att-1",
        nodeId: "step",
        nodeType,
        attempt: 1,
        status: "Failed",
        ownerUserId: null,
        startedAt: new Date("2026-11-29T10:00:00Z"),
        endedAt: new Date("2026-11-29T10:01:00Z"),
      };
      const openCrashed: FailedClaimAnchorAttempt = {
        id: "att-2",
        nodeId: "step",
        nodeType,
        attempt: 2,
        status: "Running",
        ownerUserId: null,
        startedAt: new Date("2026-11-29T10:02:00Z"),
        endedAt: null,
      };
      const priorClaimRow: FailedClaimAnchorAttempt = {
        id: "att-3",
        nodeId: "step",
        nodeType,
        attempt: 3,
        status: "Failed",
        ownerUserId: "user-1",
        startedAt: new Date("2026-11-29T10:03:00Z"),
        endedAt: new Date("2026-11-29T10:04:00Z"),
      };

      const resolved = resolveFailedOrCrashedClaimAnchor(graph, [
        olderFailed,
        openCrashed,
        priorClaimRow,
      ]);

      expect(resolved.attempt.id).toBe("att-2");
      expect(resolved.node.id).toBe("step");
      expect(resolved.nodeType).toBe(nodeType);
    }
  });

  it.each([
    "judge",
    "human",
    "form",
    "orchestrator",
    "consensus",
    "wait",
  ] as const)(
    "T-FC4: refuses unsupported anchor nodeType %s with PRECONDITION unsupported_anchor_node_type",
    (nodeType) => {
      const graph = {
        nodes: new Map<string, CompiledNode>([
          ["n1", compiledNode("n1", nodeType)],
        ]),
      };

      let caught: unknown = null;

      try {
        resolveFailedOrCrashedClaimAnchor(graph, [
          {
            id: "att-1",
            nodeId: "n1",
            nodeType,
            attempt: 1,
            status: "Failed",
            ownerUserId: null,
            startedAt: new Date("2026-11-29T10:00:00Z"),
            endedAt: new Date("2026-11-29T10:01:00Z"),
          },
        ]);
      } catch (err) {
        caught = err;
      }

      expect(isMaisterError(caught)).toBe(true);
      expect(isMaisterError(caught) ? caught.code : null).toBe("PRECONDITION");
      expect(isMaisterError(caught) ? caught.details?.reason : null).toBe(
        "unsupported_anchor_node_type",
      );
    },
  );

  it("T-FC4: refuses empty/succeeded/unknown-node ledger with PRECONDITION no_failed_anchor_attempt", () => {
    const graph = {
      nodes: new Map<string, CompiledNode>([
        ["impl", compiledNode("impl", "ai_coding")],
      ]),
    };

    for (const ledger of [
      [],
      [
        {
          id: "att-1",
          nodeId: "impl",
          nodeType: "ai_coding",
          attempt: 1,
          status: "Succeeded",
          ownerUserId: null,
          startedAt: new Date(),
          endedAt: new Date(),
        },
      ],
      [
        {
          id: "att-2",
          nodeId: "deleted_node",
          nodeType: "ai_coding",
          attempt: 1,
          status: "Failed",
          ownerUserId: null,
          startedAt: new Date(),
          endedAt: new Date(),
        },
      ],
    ] satisfies FailedClaimAnchorAttempt[][]) {
      let caught: unknown = null;

      try {
        resolveFailedOrCrashedClaimAnchor(graph, ledger);
      } catch (err) {
        caught = err;
      }

      expect(isMaisterError(caught)).toBe(true);
      expect(isMaisterError(caught) ? caught.code : null).toBe("PRECONDITION");
      expect(isMaisterError(caught) ? caught.details?.reason : null).toBe(
        "no_failed_anchor_attempt",
      );
    }
  });
});

describe("T-FC5 ADR-228 — resolveFailedReturnMode & evaluateCompleteNodePreflight", () => {
  it("T-FC5: enforces cli/check restart_node only and ai_coding complete_node default + restart_node opt-in", () => {
    expect(resolveFailedReturnMode("ai_coding", undefined)).toBe(
      "complete_node",
    );
    expect(resolveFailedReturnMode("ai_coding", "complete_node")).toBe(
      "complete_node",
    );
    expect(resolveFailedReturnMode("ai_coding", "restart_node")).toBe(
      "restart_node",
    );

    for (const nodeType of ["cli", "check"] as const) {
      expect(resolveFailedReturnMode(nodeType, undefined)).toBe("restart_node");
      expect(resolveFailedReturnMode(nodeType, "restart_node")).toBe(
        "restart_node",
      );

      let caught: unknown = null;

      try {
        resolveFailedReturnMode(nodeType, "complete_node");
      } catch (err) {
        caught = err;
      }

      expect(isMaisterError(caught)).toBe(true);
      expect(isMaisterError(caught) ? caught.code : null).toBe("PRECONDITION");
      expect(isMaisterError(caught) ? caught.details?.reason : null).toBe(
        "complete_node_unsupported_for_node_type",
      );
    }
  });

  it("T-FC5: evaluateCompleteNodePreflight refuses non-ai_coding, output.result.required, and decide.from output.*", () => {
    expect(
      evaluateCompleteNodePreflight(compiledNode("impl", "ai_coding")),
    ).toEqual({ ok: true });

    expect(
      evaluateCompleteNodePreflight(
        compiledNode("impl", "ai_coding", {
          decide: { from: "verdict", cases: [] } as never,
        }),
      ),
    ).toEqual({ ok: true });

    expect(
      evaluateCompleteNodePreflight(compiledNode("lint", "cli")),
    ).toMatchObject({
      ok: false,
      reason: "complete_node_unsupported_for_node_type",
    });

    expect(
      evaluateCompleteNodePreflight(
        compiledNode("impl", "ai_coding", {
          output: {
            result: { required: true, schema: { type: "object" } },
          } as never,
        }),
      ),
    ).toMatchObject({
      ok: false,
      reason: "complete_node_requires_structured_output",
    });

    expect(
      evaluateCompleteNodePreflight(
        compiledNode("impl", "ai_coding", {
          decide: { from: "output.status", cases: [] } as never,
        }),
      ),
    ).toMatchObject({
      ok: false,
      reason: "complete_node_requires_decide_output",
    });

    expect(
      evaluateCompleteNodePreflight(
        compiledNode("impl", "ai_coding", {
          transitions: { success: { end: "failed", reason: "rework_exhausted" } },
        }),
      ),
    ).toMatchObject({
      ok: false,
      reason: "complete_node_terminal_failure_transition",
    });

    const planReviewGraph = {
      nodes: new Map<string, CompiledNode>([
        [
          "plan",
          compiledNode("plan", "ai_coding", {
            transitions: { success: "approve_plan" },
          }),
        ],
        [
          "approve_plan",
          compiledNode("approve_plan", "human", {
            settings: { plan_review: { allow_rework: true } } as never,
          }),
        ],
      ]),
    };

    expect(
      evaluateCompleteNodePreflight(planReviewGraph.nodes.get("plan")!, {
        graph: planReviewGraph,
      }),
    ).toMatchObject({
      ok: false,
      reason: "complete_node_requires_plan_review_artifacts",
    });

    expect(
      evaluateCompleteNodePreflight(
        compiledNode("impl", "ai_coding", {
          transitions: { success: "done" },
          gates: [],
        }),
        {
          resultContract: {
            kind: "result_only",
            required: true,
          },
        },
      ),
    ).toMatchObject({
      ok: false,
      reason: "complete_node_requires_result_contract",
    });
  });

  it("reworkClaimErrorResponse allow-lists client-safe detail keys and strips internal hostKey/liveRunIds", async () => {
    const err = new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "execution host unavailable",
      {
        details: {
          reason: "host_unreachable",
          hostKey: "internal-secret-host-1",
          liveRunIds: ["other-project-run-1", "other-project-run-2"],
          claimHeadSha: "deadbeef",
        },
      },
    );
    const res = reworkClaimErrorResponse(
      err,
      { runId: "run-1", operation: "claim" },
      pino({ level: "silent" }),
    );

    expect(res.status).toBe(503);
    const body = await res.json();

    expect(body).toEqual({
      code: "EXECUTOR_UNAVAILABLE",
      message: "execution host unavailable",
      details: {
        reason: "host_unreachable",
        claimHeadSha: "deadbeef",
      },
    });
    expect(body.details).not.toHaveProperty("hostKey");
    expect(body.details).not.toHaveProperty("liveRunIds");
  });
});
