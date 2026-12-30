import { describe, expect, it } from "vitest";

import { hostOwnedAttemptSeed } from "@/lib/tasks/host-owned-attempt-seed";

import {
  assertAssignedQuestionOwnsCurrentParkedTurn,
} from "@/lib/services/hitl/assigned-question-actions";

it("preserves the exact clean host-owned commit without inventing a branch for detached HEAD", () => {
  const ws = { executionWorkspaceId: "ws-1", workspaceGeneration: 3, branch: "maister/run-1" };
  const status = {
    workspace: { handle: "ws-1", generation: 3, mode: "ownWorktree", observedCommit: "a".repeat(40) },
    workingTree: "clean", headState: "detached",
  } as const;
  expect(hostOwnedAttemptSeed(ws, status)).toEqual({
    headSha: status.workspace.observedCommit, preservedSnapshotRef: null,
  });
  expect(() => hostOwnedAttemptSeed(ws, { ...status, workingTree: "dirty" }))
    .toThrow(expect.objectContaining({ details: { reason: "unpreserved_workspace_changes" } }));
  expect(() => hostOwnedAttemptSeed({ ...ws, workspaceGeneration: 4 }, status))
    .toThrow(expect.objectContaining({ details: { reason: "worktree_seed_unavailable" } }));
});

function makeFakeTx(opts: {
  latestHitl?: Array<{ id: string }>;
  latestAssignment?: Array<{
    id: string;
    state: string;
    releasedReason: string | null;
  }>;
}) {
  const results = [opts.latestHitl ?? [], opts.latestAssignment ?? []];
  let idx = 0;

  return {
    select: () => ({
      from: () => {
        const rows = results[idx++] ?? [];
        const chain = {
          where: () => chain,
          orderBy: () => chain,
          limit: async () => rows,
        };

        return chain;
      },
    }),
  } as never;
}

const parkedRun = {
  id: "run-1",
  projectId: "proj-1",
  taskId: "task-1",
  status: "NeedsInputIdle",
} as never;

function makeHitl(overrides: Record<string, unknown> = {}) {
  return {
    id: "hitl-a",
    runId: "run-1",
    taskId: "task-1",
    kind: "agent_question",
    assignedQuestionVersion: 1,
    respondedAt: new Date("2026-12-30T10:00:00.000Z"),
    supersededAt: null,
    activationState: "active",
    continuationOutcome: "record_only",
    successorRunId: null,
    response: { answer: "yes" },
    schema: {
      agentPrompt: {
        version: 1,
        assignmentId: "asgn-1",
        executionHostId: "host-1",
        incarnationId: "inc-1",
        sessionId: "sess-1",
        promptId: "prompt-1",
      },
    },
    ...overrides,
  } as never;
}

describe("assertAssignedQuestionOwnsCurrentParkedTurn (F12)", () => {
  it("refuses a question already consumed by an issued _agentResume grant or continued outcome", async () => {
    await expect(
      assertAssignedQuestionOwnsCurrentParkedTurn(
        makeFakeTx({}),
        parkedRun,
        makeHitl({
          response: {
            answer: "yes",
            _agentResume: { assignmentId: "asgn-2" },
          },
        }),
        "proj-1",
        "run-1",
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "checkpoint_already_consumed" },
    });

    await expect(
      assertAssignedQuestionOwnsCurrentParkedTurn(
        makeFakeTx({}),
        parkedRun,
        makeHitl({ continuationOutcome: "continued" }),
        "proj-1",
        "run-1",
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "checkpoint_already_consumed" },
    });
  });

  it("refuses Question A when a newer question B is the Run's latest non-superseded checkpoint", async () => {
    await expect(
      assertAssignedQuestionOwnsCurrentParkedTurn(
        makeFakeTx({ latestHitl: [{ id: "hitl-b" }] }),
        parkedRun,
        makeHitl(),
        "proj-1",
        "run-1",
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "stale_checkpoint_question" },
    });
  });

  it("refuses Question A when the Run has advanced to a newer checkpointed assignment generation", async () => {
    await expect(
      assertAssignedQuestionOwnsCurrentParkedTurn(
        makeFakeTx({
          latestHitl: [{ id: "hitl-a" }],
          latestAssignment: [
            {
              id: "asgn-2",
              state: "released",
              releasedReason: "checkpointed",
            },
          ],
        }),
        parkedRun,
        makeHitl(),
        "proj-1",
        "run-1",
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "stale_checkpoint_question" },
    });
  });

  it("accepts the active answered question that owns the Run's latest checkpointed assignment", async () => {
    await expect(
      assertAssignedQuestionOwnsCurrentParkedTurn(
        makeFakeTx({
          latestHitl: [{ id: "hitl-a" }],
          latestAssignment: [
            {
              id: "asgn-1",
              state: "released",
              releasedReason: "checkpointed",
            },
          ],
        }),
        parkedRun,
        makeHitl(),
        "proj-1",
        "run-1",
      ),
    ).resolves.toBeUndefined();
  });
});
