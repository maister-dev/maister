import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  markNodeFailedMock,
  dispatchVerificationMock,
  getCurrentArtifactMock,
  capturePlanReviewMock,
} = vi.hoisted(() => ({
  markNodeFailedMock: vi.fn(),
  dispatchVerificationMock: vi.fn(),
  getCurrentArtifactMock: vi.fn(),
  capturePlanReviewMock: vi.fn(),
}));

vi.mock("@/lib/flows/graph/ledger", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/flows/graph/ledger")>();

  return {
    ...actual,
    markNodeFailed: markNodeFailedMock,
  };
});

vi.mock("@/lib/flows/graph/output-repair-runtime", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/lib/flows/graph/output-repair-runtime")
    >();

  return {
    ...actual,
    dispatchAiWorkspaceVerification: dispatchVerificationMock,
  };
});

vi.mock("@/lib/flows/graph/artifact-store", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/flows/graph/artifact-store")>();

  return {
    ...actual,
    getCurrentArtifact: getCurrentArtifactMock,
  };
});

vi.mock("@/lib/flows/graph/plan-review-artifact", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/lib/flows/graph/plan-review-artifact")
    >();

  return {
    ...actual,
    capturePlanReviewArtifacts: capturePlanReviewMock,
  };
});

import { MaisterError } from "@/lib/errors";
import { isProjectionTransactionUnavailable } from "@/lib/execution-host/events/projection-transaction";
import { claimNeedsInputResume } from "@/lib/flows/graph/runner/admission";
import {
  captureAiWorkspaceBaselineIfNeeded,
  type RepairLoopContext,
} from "@/lib/flows/graph/runner/output-repair-state";
import { evaluateAndDecideRepairTurn } from "@/lib/flows/graph/runner/output-repair-turn";
import { runPostActionValidationAndOnMismatch } from "@/lib/flows/graph/runner/post-action";
import { captureAndRecordNodeArtifacts } from "@/lib/flows/graph/runner/post-action-artifacts";

const noopLog = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as never;

function makeBaselineRepairContext(): RepairLoopContext {
  return {
    runId: "run-1",
    isRepairEligibleAiNode: true,
    repairPolicy: {
      enabled: true,
      maxTurns: 2,
      onSessionUnavailable: "fail",
      onExhaustion: "fail",
      source: "node",
    },
    initialRepairResume: null,
    repairLoopActive: true,
    adapterSupportsRepairResume: true,
    repairDriverClaim: {
      scope: "assignment",
      runId: "run-1",
      assignmentId: "assign-1",
      assignmentEpoch: 1,
      token: "lease-1",
    },
    isHostOwnedForRepair: true,
    args: {
      loaded: {
        run: { id: "run-1", runKind: "flow" },
        workspace: {
          ownershipKind: "host_owned",
          executionHostId: "host-1",
          executionWorkspaceId: "ws-1",
          workspaceGeneration: 1,
        },
      } as never,
      node: { id: "node-a", nodeType: "ai_coding" } as never,
      db: {} as never,
      rootDb: {} as never,
      log: noopLog,
      opts: {} as never,
      getExecution: () => null,
      ensureExecution: async () =>
        ({
          client: { assignment: { id: "assign-1", epoch: 1 } },
        }) as never,
      nodeAttemptId: "attempt-1",
      nodeAttemptNumber: 1,
      resumingThisNode: false,
      reusesCompletedAttempt: false,
      completedAction: null,
      declaredAiFiles: [{ id: "spec", path: "spec.md", required: true }],
      planReviewCaptureTarget: undefined,
      basePlanReviewBindings: undefined,
      planReviewState: { bindings: undefined, resolvedObjectIds: {} },
    } as never,
    state: {
      repairPendingResume: null,
      currentOutputRepair: null,
      currentOutputRepairSnapshot: null,
      activePromptOrdinal: 0,
      repairDispatchedOnce: false,
      keptSession: null,
      stagedVerifiedArtifacts: [],
      resolvedPlanReviewObjectIds: {},
      planReviewBindings: undefined,
    },
    outcome: {
      kind: "proceed",
      result: undefined,
      structuredOutput: { ok: true },
      breakPayload: { kind: "break", needsInput: false, failed: false },
      failureSite: "output_repair_failed",
      failureCode: "CONFIG",
      failureMessage: "",
    },
  };
}

describe("post-action repairFailure precedence and AI workspace verification guards", () => {
  beforeEach(() => {
    markNodeFailedMock.mockReset().mockResolvedValue(undefined);
    dispatchVerificationMock.mockReset();
    getCurrentArtifactMock.mockReset();
    capturePlanReviewMock.mockReset();
  });

  it("handles repairFailure before !result.ok so terminal session_unavailable repair closure cannot trigger auto-retry", async () => {
    const recordActionFailure = vi.fn().mockResolvedValue("retry");
    const retainFailedOutputs = vi.fn().mockResolvedValue(undefined);

    const outcome = await runPostActionValidationAndOnMismatch({
      loaded: { run: { id: "run-1", runKind: "flow" } } as never,
      graph: {} as never,
      node: { id: "node-a", nodeType: "ai_coding" } as never,
      runId: "run-1",
      nodeAttemptId: "attempt-1",
      nodeAttemptNumber: 1,
      nodeReworkBaseline: 0,
      attempts: [],
      reusesCurrentAttempt: false,
      attemptCheckpointRef: null,
      completedAction: null,
      nodeSession: undefined,
      addressedProject: false,
      worktreePath: undefined,
      runtimeRoot: "/tmp/rt",
      db: {} as never,
      rootDb: {} as never,
      opts: {} as never,
      log: noopLog,
      getExecution: () => null,
      ensureExecution: vi.fn(),
      repairOutcomeKind: "fail_terminal",
      result: {
        ok: false,
        stdout: "partial",
        vars: {},
        acpSessionId: "acp-1",
        errorCode: "EXECUTOR_UNAVAILABLE",
      },
      initialStructuredOutput: { ok: true },
      declaredAiFiles: [],
      repairFailure: {
        failureSite: "output_repair_session_unavailable",
        errorCode: "PRECONDITION",
        message: "session unavailable during live_reuse repair",
      },
      failTerminalOutputContract: undefined,
      recorder: {
        addressedVisualOutputs: [],
        fileOutputs: [],
        files: new Map(),
        recordSealedArtifact: vi.fn(),
        recordFiles: vi.fn(),
        recordVisualArtifact: vi.fn(),
        retainFailedOutputs,
      },
      parkOrYield: vi.fn(),
      applyGraphWorkspacePolicy: vi.fn(),
      recordActionFailure,
      safeProject: vi.fn(),
    });

    expect(outcome).toEqual({
      kind: "break",
      failed: true,
      errorCode: "PRECONDITION",
    });
    expect(recordActionFailure).not.toHaveBeenCalled();
    expect(retainFailedOutputs).toHaveBeenCalledTimes(1);
    expect(markNodeFailedMock).toHaveBeenCalledWith(
      "attempt-1",
      expect.objectContaining({
        errorCode: "PRECONDITION",
        acpSessionId: "acp-1",
      }),
      expect.anything(),
    );
  });

  it("captureAiWorkspaceBaselineIfNeeded yields without markNodeFailed on stale workspace/epoch reasons and rethrows ProjectionTransactionUnavailable", async () => {
    for (const reason of [
      "stale_workspace_claim",
      "workspace_generation_mismatch",
      "stale_assignment_epoch",
    ]) {
      markNodeFailedMock.mockReset();
      dispatchVerificationMock.mockRejectedValueOnce(
        new MaisterError("CONFLICT", `fenced: ${reason}`, {
          details: { reason },
        }),
      );

      const outcome = await captureAiWorkspaceBaselineIfNeeded(
        makeBaselineRepairContext(),
      );

      expect(outcome).toEqual({ kind: "return" });
      expect(markNodeFailedMock).not.toHaveBeenCalled();
    }

    const projErr = new MaisterError("EXECUTOR_UNAVAILABLE", "tx dropped", {
      details: { reason: "projection_transaction_deadline" },
    });

    expect(isProjectionTransactionUnavailable(projErr)).toBe(true);
    dispatchVerificationMock.mockRejectedValueOnce(projErr);
    await expect(
      captureAiWorkspaceBaselineIfNeeded(makeBaselineRepairContext()),
    ).rejects.toBe(projErr);
    expect(markNodeFailedMock).not.toHaveBeenCalled();
  });

  it("evaluateAndDecideRepairTurn rethrows ProjectionTransactionUnavailable from post-turn verification", async () => {
    const projErr = new MaisterError("EXECUTOR_UNAVAILABLE", "tx dropped", {
      details: { reason: "projection_transaction_deadline" },
    });

    dispatchVerificationMock.mockRejectedValueOnce(projErr);

    await expect(
      evaluateAndDecideRepairTurn(makeBaselineRepairContext(), {
        ok: true,
        stdout: "ok",
        vars: {},
      }),
    ).rejects.toBe(projErr);
  });

  it("captureAndRecordNodeArtifacts demotes pre-gate promoted AI files on post-gate failure", async () => {
    const recordFiles = vi.fn().mockResolvedValue(undefined);

    getCurrentArtifactMock.mockResolvedValue(null);

    const outcome = await captureAndRecordNodeArtifacts({
      loaded: {
        run: { id: "run-1", runKind: "flow" },
        projectSlug: "demo",
      } as never,
      node: {
        id: "node-a",
        nodeType: "ai_coding",
        output: {
          produces: [
            { id: "spec", kind: "doc", path: "spec.md", required: true },
            { id: "report", kind: "lint_report", required: true },
          ],
        },
      } as never,
      runId: "run-1",
      nodeAttemptId: "attempt-1",
      nodeAttemptNumber: 1,
      artifactEnforcementActive: true,
      planReviewCaptureTarget: undefined,
      planReviewState: { bindings: undefined, resolvedObjectIds: {} },
      result: { ok: true, stdout: "", vars: {}, acpSessionId: "acp-1" },
      recorder: {
        addressedVisualOutputs: [],
        fileOutputs: [
          { id: "spec", kind: "doc", path: "spec.md", required: true } as never,
        ],
        files: new Map([
          [
            "spec",
            {
              id: "spec",
              objectId: "obj-1",
              sha256: "0".repeat(64),
              sizeBytes: 10,
            },
          ],
        ]),
        recordSealedArtifact: vi.fn(),
        recordFiles,
        recordVisualArtifact: vi.fn(),
        retainFailedOutputs: vi.fn(),
      },
      aiFilesPromoted: true,
      runtimeRoot: "/tmp/rt",
      db: {} as never,
      rootDb: {} as never,
      opts: {} as never,
      log: noopLog,
    });

    expect(outcome).toEqual({ kind: "fail", errorCode: "PRECONDITION" });
    expect(recordFiles).toHaveBeenCalledWith("failed");
  });

  it("claimNeedsInputResume returns false when concurrent UPDATE affects zero rows", async () => {
    const fakeTx = {
      select: () => ({
        from: () => ({
          where: async () => [
            { id: "run-1", status: "NeedsInput", currentStepId: "node-a" },
          ],
        }),
      }),
      update: () => ({
        set: () => ({
          where: () =>
            Object.assign(Promise.resolve([] as Array<{ id: string }>), {
              returning: async () => [] as Array<{ id: string }>,
            }),
        }),
      }),
    };
    const fakeDb = {
      transaction: async <T>(fn: (tx: typeof fakeTx) => Promise<T>) =>
        fn(fakeTx),
    };
    const loaded = {
      run: { id: "run-1", status: "NeedsInput", currentStepId: "node-a" },
    } as never;

    const acquired = await claimNeedsInputResume(
      fakeDb as never,
      loaded,
      "node-a",
      noopLog,
    );

    expect(acquired).toBe(false);
    expect((loaded as { run: { status: string } }).run.status).toBe(
      "NeedsInput",
    );
  });
});
