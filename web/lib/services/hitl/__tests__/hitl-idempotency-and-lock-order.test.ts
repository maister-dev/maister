import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  stopWorkbenchRunMock,
  closeAssignmentsMock,
  claimAssignmentMock,
  assertCurrentPlanReviewMock,
} = vi.hoisted(() => ({
  stopWorkbenchRunMock: vi.fn(),
  closeAssignmentsMock: vi.fn(),
  claimAssignmentMock: vi.fn(),
  assertCurrentPlanReviewMock: vi.fn(),
}));

vi.mock("@/lib/workbench-lifecycle/service", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/workbench-lifecycle/service")>();

  return {
    ...actual,
    stopWorkbenchRun: stopWorkbenchRunMock,
  };
});

vi.mock("@/lib/assignments/service", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/assignments/service")>();

  return {
    ...actual,
    systemCloseActiveAssignmentsForRun: closeAssignmentsMock,
  };
});

vi.mock("@/lib/services/hitl/shared", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/services/hitl/shared")>();

  return {
    ...actual,
    claimAssignmentForResponse: claimAssignmentMock,
  };
});

vi.mock("@/lib/flows/graph/artifact-store", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/flows/graph/artifact-store")>();

  return {
    ...actual,
    getArtifactById: assertCurrentPlanReviewMock,
  };
});

import { artifactInstances, hitlRequests, runs } from "@/lib/db/schema";
import { handleNodeInterruptResponse } from "@/lib/services/hitl/node-interrupt";
import { handlePlanReviewParentResponse } from "@/lib/services/hitl/plan-review";
import { handleInfraRecoveryResponse } from "@/lib/services/hitl/recovery-and-hooks";

describe("HITL idempotency conflict checks and canonical lock order", () => {
  beforeEach(() => {
    stopWorkbenchRunMock.mockReset().mockResolvedValue(undefined);
    closeAssignmentsMock.mockReset().mockResolvedValue(undefined);
    claimAssignmentMock.mockReset().mockResolvedValue(null);
    assertCurrentPlanReviewMock.mockReset();
  });

  it("handleNodeInterruptResponse(stop) rejects conflicting replay after restart without stopping the resumed run", async () => {
    const fakeTx = {
      select: () => ({
        from: (table: unknown) => ({
          where: () => {
            if (table === runs) {
              return {
                for: async () => [{ id: "run-1", status: "Running" }],
                then: (
                  resolve: (v: Array<{ id: string; status: string }>) => void,
                ) => resolve([{ id: "run-1", status: "Running" }]),
              };
            }

            return {
              for: async () => [
                {
                  id: "hitl-1",
                  runId: "run-1",
                  kind: "node_interrupt",
                  respondedAt: new Date("2026-01-01T00:00:00Z"),
                  response: {
                    optionId: "restart_node",
                    workspacePolicy: "keep",
                  },
                },
              ],
            };
          },
        }),
      }),
    };
    const fakeDb = {
      transaction: async <T>(fn: (tx: typeof fakeTx) => Promise<T>) =>
        fn(fakeTx),
    };

    await expect(
      handleNodeInterruptResponse({
        db: fakeDb as never,
        hitlRow: {
          id: "hitl-1",
          runId: "run-1",
          kind: "node_interrupt",
          schema: {
            kind: "node_interrupt",
            nodeId: "implement",
            restartableNodes: [],
          },
        } as never,
        runRow: { id: "run-1", status: "Running", projectId: "proj-1" } as never,
        body: { optionId: "stop" },
        runId: "run-1",
        hitlRequestId: "hitl-1",
        executionHosts: {} as never,
        actor: { kind: "user", userId: "user-1", label: "user-1" },
        startedAt: Date.now(),
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    expect(stopWorkbenchRunMock).not.toHaveBeenCalled();
  });

  it("handleInfraRecoveryResponse locks runs before hitl_requests and rejects conflicting decision replay with CONFLICT", async () => {
    const lockOrder: string[] = [];
    const fakeTx = {
      select: () => ({
        from: (table: unknown) => ({
          where: () => {
            if (table === runs) {
              return {
                for: async (mode: string) => {
                  expect(mode).toBe("no key update");
                  lockOrder.push("runs");

                  return [{ id: "run-1", status: "Running" }];
                },
                then: (
                  resolve: (v: Array<{ id: string; status: string }>) => void,
                ) => resolve([{ id: "run-1", status: "Running" }]),
              };
            }
            if (table === hitlRequests) {
              return {
                for: async () => {
                  lockOrder.push("hitl_requests");

                  return [
                    {
                      id: "hitl-2",
                      runId: "run-1",
                      kind: "infra_recovery",
                      respondedAt: new Date("2026-01-01T00:00:00Z"),
                      response: { optionId: "retry" },
                    },
                  ];
                },
              };
            }

            return { for: async () => [] };
          },
        }),
      }),
    };
    const fakeDb = {
      transaction: async <T>(fn: (tx: typeof fakeTx) => Promise<T>) =>
        fn(fakeTx),
    };

    await expect(
      handleInfraRecoveryResponse({
        db: fakeDb as never,
        hitlRow: {
          id: "hitl-2",
          runId: "run-1",
          kind: "infra_recovery",
          schema: { code: "EXECUTOR_UNAVAILABLE" },
        } as never,
        runRow: { id: "run-1", status: "NeedsInput", projectId: "proj-1" } as never,
        body: { optionId: "abandon" },
        runId: "run-1",
        hitlRequestId: "hitl-2",
        startedAt: Date.now(),
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    expect(lockOrder).toEqual(["runs", "hitl_requests"]);
  });

  it("handlePlanReviewParentResponse rejects conflicting decision replay when parent.respondedAt is already set", async () => {
    assertCurrentPlanReviewMock.mockResolvedValue({
      id: "art-1",
      runId: "run-1",
      validity: "current",
    });
    const parentSchema = {
      kind: "review",
      allowedDecisions: ["approve", "rework"],
      transitions: { approve: "done", rework: "plan" },
      planReview: {
        sourceArtifactId: "art-1",
        answersVar: "plan_answers",
        decisions: [],
        assumptions: [],
      },
      commentsVar: "review_comments",
    };
    const parentRow = {
      id: "parent-1",
      runId: "run-1",
      stepId: "review",
      kind: "human",
      schema: parentSchema,
      decision: "approve",
      respondedAt: new Date("2026-01-01T00:00:00Z"),
      response: {
        decision: "approve",
        workspacePolicy: "keep",
        comments: "",
        commentsVar: "review_comments",
        answersVar: "plan_answers",
        sourceArtifactId: "art-1",
        answers: [],
        assumptions: [],
      },
    };
    let hitlSelectCount = 0;
    const fakeTx = {
      execute: async () => ({ rows: [] }),
      select: () => ({
        from: (table: unknown) => ({
          where: () => {
            if (table === artifactInstances) {
              return Promise.resolve([
                { id: "art-1", runId: "run-1", validity: "current" },
              ]);
            }
            if (table === runs) {
              return { for: async () => [{ id: "run-1", status: "NeedsInput" }] };
            }
            hitlSelectCount += 1;
            if (hitlSelectCount === 1) {
              return Promise.resolve([parentRow]);
            }
            if (hitlSelectCount === 2) {
              return { for: async () => [parentRow] };
            }

            return { orderBy: () => ({ for: async () => [] }) };
          },
        }),
      }),
    };
    const fakeDb = {
      transaction: async <T>(fn: (tx: typeof fakeTx) => Promise<T>) =>
        fn(fakeTx),
    };

    await expect(
      handlePlanReviewParentResponse({
        db: fakeDb as never,
        hitlRow: parentRow as never,
        runRow: { id: "run-1", status: "NeedsInput", projectId: "proj-1" } as never,
        body: {
          response: {
            decision: "rework",
            workspacePolicy: "keep",
            comments: "please redo",
          },
        },
        runId: "run-1",
        hitlRequestId: "parent-1",
        bodyKeys: ["response"],
        executionHosts: {} as never,
        actor: { kind: "user", userId: "user-1", label: "user-1" },
        startedAt: Date.now(),
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
});
