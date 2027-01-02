import type { HitlRequest, Run } from "@/lib/db/schema";

import { describe, expect, it } from "vitest";

import { hostOwnedAttemptSeed } from "@/lib/tasks/host-owned-attempt-seed";
import {
  assertAssignedQuestionMatchesParkedRun,
  extractCheckpointAssignmentId,
  hasConsumedAgentResumeGrant,
} from "@/lib/services/hitl/assigned-question-ownership";

it("preserves the exact clean host-owned commit without inventing a branch for detached HEAD", () => {
  const ws = {
    executionWorkspaceId: "ws-1",
    workspaceGeneration: 3,
    branch: "maister/run-1",
  };
  const status = {
    workspace: {
      handle: "ws-1",
      generation: 3,
      mode: "ownWorktree",
      observedCommit: "a".repeat(40),
    },
    workingTree: "clean",
    headState: "detached",
  } as const;

  expect(hostOwnedAttemptSeed(ws, status)).toEqual({
    headSha: status.workspace.observedCommit,
    preservedSnapshotRef: null,
  });
  expect(() => hostOwnedAttemptSeed(ws, { ...status, workingTree: "dirty" })).toThrow(
    expect.objectContaining({
      details: { reason: "unpreserved_workspace_changes" },
    }),
  );
  expect(() =>
    hostOwnedAttemptSeed({ ...ws, workspaceGeneration: 4 }, status),
  ).toThrow(
    expect.objectContaining({
      details: { reason: "worktree_seed_unavailable" },
    }),
  );
});

const parkedRun = {
  id: "run-1",
  projectId: "proj-1",
  taskId: "task-1",
  status: "NeedsInputIdle",
} as unknown as Run;

function makeHitl(overrides: Partial<HitlRequest> = {}): HitlRequest {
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
  } as unknown as HitlRequest;
}

describe("assigned question pure ownership helpers (F12)", () => {
  it("detects consumed _agentResume grants strictly on non-null plain objects", () => {
    expect(hasConsumedAgentResumeGrant(null)).toBe(false);
    expect(hasConsumedAgentResumeGrant([])).toBe(false);
    expect(hasConsumedAgentResumeGrant({ answer: "yes" })).toBe(false);
    expect(hasConsumedAgentResumeGrant({ _agentResume: null })).toBe(false);
    expect(hasConsumedAgentResumeGrant({ _agentResume: ["asgn-2"] })).toBe(false);
    expect(
      hasConsumedAgentResumeGrant({
        answer: "yes",
        _agentResume: { assignmentId: "asgn-2" },
      }),
    ).toBe(true);
  });

  it("refuses questions consumed by _agentResume grant, continued/terminal outcome, non-paused run, or successor transfer", () => {
    expect(() =>
      assertAssignedQuestionMatchesParkedRun(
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
    ).toThrow(
      expect.objectContaining({
        code: "CONFLICT",
        details: { reason: "checkpoint_already_consumed" },
      }),
    );

    for (const continuationOutcome of ["continued", "terminal"] as const) {
      expect(() =>
        assertAssignedQuestionMatchesParkedRun(
          parkedRun,
          makeHitl({ continuationOutcome }),
          "proj-1",
          "run-1",
        ),
      ).toThrow(
        expect.objectContaining({
          code: "CONFLICT",
          details: { reason: "checkpoint_already_consumed" },
        }),
      );
    }

    expect(() =>
      assertAssignedQuestionMatchesParkedRun(
        { ...parkedRun, status: "Running" } as Run,
        makeHitl(),
        "proj-1",
        "run-1",
      ),
    ).toThrow(
      expect.objectContaining({
        code: "CONFLICT",
        details: { reason: "checkpoint_no_longer_paused" },
      }),
    );

    expect(() =>
      assertAssignedQuestionMatchesParkedRun(
        parkedRun,
        makeHitl({ successorRunId: "run-2" }),
        "proj-1",
        "run-1",
      ),
    ).toThrow(
      expect.objectContaining({
        code: "CONFLICT",
        details: { reason: "transfer_already_committed" },
      }),
    );

    expect(() =>
      assertAssignedQuestionMatchesParkedRun(
        parkedRun,
        makeHitl({ respondedAt: null }),
        "proj-1",
        "run-1",
      ),
    ).toThrow(expect.objectContaining({ code: "CONFLICT" }));

    expect(() =>
      assertAssignedQuestionMatchesParkedRun(
        parkedRun,
        makeHitl({ supersededAt: new Date() }),
        "proj-1",
        "run-1",
      ),
    ).toThrow(expect.objectContaining({ code: "CONFLICT" }));

    expect(() =>
      assertAssignedQuestionMatchesParkedRun(
        parkedRun,
        makeHitl({ taskId: "other-task" }),
        "proj-1",
        "run-1",
      ),
    ).toThrow(expect.objectContaining({ code: "PRECONDITION" }));

    expect(() =>
      assertAssignedQuestionMatchesParkedRun(
        parkedRun,
        makeHitl(),
        "proj-1",
        "run-1",
      ),
    ).not.toThrow();
  });

  it("extracts checkpoint assignment IDs from valid envelopes and raw fallback shapes, rejecting blanks", () => {
    expect(extractCheckpointAssignmentId(makeHitl().schema)).toBe("asgn-1");
    expect(
      extractCheckpointAssignmentId({
        agentPrompt: { assignmentId: "  asgn-raw  " },
      }),
    ).toBe("asgn-raw");
    expect(
      extractCheckpointAssignmentId({
        agentPrompt: { assignmentId: "   " },
      }),
    ).toBeNull();
    expect(extractCheckpointAssignmentId(null)).toBeNull();
    expect(extractCheckpointAssignmentId({})).toBeNull();
  });
});
