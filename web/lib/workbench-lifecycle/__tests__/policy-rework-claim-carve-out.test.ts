import { describe, expect, it } from "vitest";

import {
  CRASHED_REWORK_CLAIM_DECISION,
  FAILED_REWORK_CLAIM_DECISION,
  REVIEW_REWORK_CLAIM_DECISION,
} from "@/lib/flows/graph/attempt-decisions";
import { openReworkClaimOwnerUserId } from "@/lib/runs/rework-claim";
import {
  deriveWorkbenchLifecycleActions,
  type WorkbenchLifecycleAction,
  type WorkbenchLifecyclePolicyInput,
  type WorkbenchRunStatus,
} from "@/lib/workbench-lifecycle/policy";

// T-A8 (AC-A8) — ADR-160 owner carve-out. `HumanWorking` disables EVERY action
// with `human-owned`. The rework claim pokes exactly one hole in that, for
// exactly one actor: the claim owner. Since ADR-181 D1 the hole is the git set
// (commit, discard, publish, update, open PR, re-attach), never archive / drop /
// stop / finalize. Every other actor keeps today's behaviour byte-for-byte.

const OWNER = "user-owner";
const OTHER = "user-other";

function input(
  over: Partial<WorkbenchLifecyclePolicyInput> = {},
): WorkbenchLifecyclePolicyInput {
  return {
    runKind: "flow",
    runStatus: "HumanWorking",
    scratchDialogStatus: null,
    hasWorkspace: true,
    workspaceRemoved: false,
    workspaceArchived: false,
    claimOwnerUserId: null,
    viewerUserId: null,
    ...over,
  };
}

function byId(
  actions: WorkbenchLifecycleAction[],
): Record<string, WorkbenchLifecycleAction> {
  return Object.fromEntries(actions.map((a) => [a.id, a]));
}

describe("T-A8 ADR-160 — HumanWorking lifecycle owner carve-out", () => {
  it("enables exportBranch for the claim owner and nothing else", () => {
    const actions = byId(
      deriveWorkbenchLifecycleActions(
        input({ claimOwnerUserId: OWNER, viewerUserId: OWNER }),
      ),
    );

    expect(actions.exportBranch.enabled).toBe(true);
    expect(actions.exportBranch.disabledReason).toBeNull();
    // ADR-181 D1: the owner's hole is the whole git set on a usable tree.
    for (const id of ["snapshotCommit", "discardChanges", "update"]) {
      expect(actions[id].enabled).toBe(true);
    }

    // The run is mid-handoff: removing its worktree under the operator editing
    // it is never the right default, even for the owner.
    for (const id of ["stop", "archive", "drop", "finalizePr"]) {
      expect(actions[id].enabled).toBe(false);
      expect(actions[id].disabledReason).toBe("human-owned");
    }
  });

  it("refuses a non-owner every action, so the carve-out cannot race the owner", () => {
    const actions = deriveWorkbenchLifecycleActions(
      input({ claimOwnerUserId: OWNER, viewerUserId: OTHER }),
    );

    expect(actions.every((a) => !a.enabled)).toBe(true);
    expect(actions.every((a) => a.disabledReason === "human-owned")).toBe(true);
  });

  it("refuses an anonymous viewer even when a claim is open", () => {
    const actions = deriveWorkbenchLifecycleActions(
      input({ claimOwnerUserId: OWNER, viewerUserId: null }),
    );

    expect(actions.every((a) => !a.enabled)).toBe(true);
  });

  // A HumanWorking run with no recorded claim owner is the M11b takeover shape
  // (its claim row carries no `review_rework_claim` decision) — unchanged.
  it("refuses everything when no claim owner is recorded (M11b takeover shape)", () => {
    const actions = deriveWorkbenchLifecycleActions(
      input({ claimOwnerUserId: null, viewerUserId: OWNER }),
    );

    expect(actions.every((a) => !a.enabled)).toBe(true);
    expect(actions.every((a) => a.disabledReason === "human-owned")).toBe(true);
  });

  // ADR-181 D10: a removed worktree leaves the owner exactly one way back.
  it("gives the owner only reattach on a removed workspace", () => {
    const actions = deriveWorkbenchLifecycleActions(
      input({
        claimOwnerUserId: OWNER,
        viewerUserId: OWNER,
        workspaceRemoved: true,
      }),
    );

    expect(actions.filter((a) => a.enabled).map((a) => a.id)).toEqual([
      "reattach",
    ]);
  });

  it("refuses the owner the carve-out with an absent workspace", () => {
    const actions = deriveWorkbenchLifecycleActions(
      input({
        claimOwnerUserId: OWNER,
        viewerUserId: OWNER,
        hasWorkspace: false,
      }),
    );

    expect(actions.every((a) => !a.enabled)).toBe(true);
  });

  // Regression fence: the carve-out is keyed on HumanWorking. Passing a matching
  // owner/viewer pair on any OTHER status must change nothing.
  const OTHER_STATUSES: WorkbenchRunStatus[] = [
    "Running",
    "NeedsInput",
    "NeedsInputIdle",
    "Review",
    "Crashed",
    "Done",
    "Abandoned",
    "Failed",
  ];

  it.each(OTHER_STATUSES)(
    "leaves %s byte-identical whether or not an owner matches",
    (runStatus) => {
      const withoutClaim = deriveWorkbenchLifecycleActions(
        input({ runStatus, claimOwnerUserId: null, viewerUserId: null }),
      );
      const withMatchingClaim = deriveWorkbenchLifecycleActions(
        input({ runStatus, claimOwnerUserId: OWNER, viewerUserId: OWNER }),
      );

      expect(withMatchingClaim).toEqual(withoutClaim);
    },
  );
});

describe("T-FC6 ADR-228 — openReworkClaimOwnerUserId recognizes all rework-claim decisions", () => {
  function fakeDbWithActiveClaim(decision: string | null, ownerUserId = OWNER) {
    return {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: async () => [
              {
                id: "att-1",
                runId: "run-1",
                nodeId: "impl",
                nodeType: "ai_coding",
                attempt: 2,
                status: "NeedsInput",
                ownerUserId,
                decision,
                endedAt: null,
              },
            ],
          }),
        }),
      }),
    };
  }

  it.each([
    REVIEW_REWORK_CLAIM_DECISION,
    FAILED_REWORK_CLAIM_DECISION,
    CRASHED_REWORK_CLAIM_DECISION,
  ])(
    "T-FC6: returns ownerUserId for %s and grants owner Git carve-out while denying non-owners and destructive actions",
    async (decision) => {
      const owner = await openReworkClaimOwnerUserId(
        "run-1",
        fakeDbWithActiveClaim(decision) as never,
      );

      expect(owner).toBe(OWNER);

      const ownerActions = byId(
        deriveWorkbenchLifecycleActions(
          input({ claimOwnerUserId: owner, viewerUserId: OWNER }),
        ),
      );

      for (const id of [
        "snapshotCommit",
        "discardChanges",
        "exportBranch",
        "update",
      ]) {
        expect(ownerActions[id].enabled).toBe(true);
      }
      for (const id of ["stop", "archive", "drop", "finalizePr"]) {
        expect(ownerActions[id].enabled).toBe(false);
        expect(ownerActions[id].disabledReason).toBe("human-owned");
      }

      const otherActions = deriveWorkbenchLifecycleActions(
        input({ claimOwnerUserId: owner, viewerUserId: OTHER }),
      );

      expect(otherActions.every((a) => !a.enabled)).toBe(true);
      expect(
        otherActions.every((a) => a.disabledReason === "human-owned"),
      ).toBe(true);
    },
  );

  it("T-FC6: returns null for ADR-030 manual takeover (null decision) and unrelated decisions", async () => {
    expect(
      await openReworkClaimOwnerUserId(
        "run-1",
        fakeDbWithActiveClaim(null) as never,
      ),
    ).toBeNull();
    expect(
      await openReworkClaimOwnerUserId(
        "run-1",
        fakeDbWithActiveClaim("operator_interrupt") as never,
      ),
    ).toBeNull();
  });
});
