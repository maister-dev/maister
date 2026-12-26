import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  events,
  persistMock,
  releaseKeptMock,
  recoverCheckpointMock,
  recoverVerificationMock,
  emitEventMock,
  evaluateOutputsMock,
  executeNodeActionMock,
} = vi.hoisted(() => ({
  events: [] as string[],
  persistMock: vi.fn(),
  releaseKeptMock: vi.fn(),
  recoverCheckpointMock: vi.fn(),
  recoverVerificationMock: vi.fn(),
  emitEventMock: vi.fn(),
  evaluateOutputsMock: vi.fn(),
  executeNodeActionMock: vi.fn(),
}));

vi.mock("@/lib/flows/graph/output-repair-runtime", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/lib/flows/graph/output-repair-runtime")
    >();

  return {
    ...actual,
    persistOutputRepairState: persistMock,
    recoverOutputVerificationSession: recoverVerificationMock,
    emitOutputRepairStreamEvent: emitEventMock,
    evaluateAiAttemptOutputs: evaluateOutputsMock,
  };
});

vi.mock("@/lib/flows/runner-agent", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/flows/runner-agent")>();

  return {
    ...actual,
    releaseKeptSession: releaseKeptMock,
  };
});

vi.mock("@/lib/flows/graph/prompt-session-cleanup", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/flows/graph/prompt-session-cleanup")>()),
  recoverCheckpointablePromptSession: recoverCheckpointMock,
}));

vi.mock("@/lib/flows/graph/runner/node-action", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/lib/flows/graph/runner/node-action")
    >();

  return {
    ...actual,
    executeNodeAction: executeNodeActionMock,
  };
});

import { MaisterError } from "@/lib/errors";
import { outputVerificationCommandId } from "@/lib/execution-host/workspace-output-verification-control";
import { FlowDriverClaimLost } from "@/lib/flows/graph/driver-claim";
import { executeNodeWithOutputRepair } from "@/lib/flows/graph/runner/output-repair-loop";
import {
  closeRepairCancelled,
  closeRepairUnavailable,
  handleRepairExhausted,
  type ExecuteNodeWithOutputRepairArgs,
  type RepairLoopContext,
} from "@/lib/flows/graph/runner/output-repair-state";
import {
  evaluateAndDecideRepairTurn,
  handleNonOkOrPausedRepairTurn,
} from "@/lib/flows/graph/runner/output-repair-turn";

const TEST_CLAIM = {
  scope: "assignment" as const,
  runId: "run-1",
  assignmentId: "assign-1",
  assignmentEpoch: 1,
  token: "lease-1",
};

const nonRecoverableEval = {
  structuredOutput: { ok: false, reason: "schema_unresolvable" },
  classified: {
    ok: false,
    recoverable: false,
    primaryErrorCode: "CONFIG",
    deficiencyCodes: ["schema_unresolvable"],
    deficiencies: [
      {
        code: "schema_unresolvable",
        recoverable: false,
        summary: "schema missing",
      },
    ],
  },
  truncated: false,
  retainedStructuredOutput: null,
};

function makeKeptSession() {
  return {
    sessionId: "kept-session-1",
    client: {} as never,
  } as never;
}

function makeActiveRepair() {
  return {
    schemaVersion: 1 as const,
    status: "running" as const,
    maxTurns: 2,
    usedTurns: 1,
    originalFailure: {
      recordedAt: "2026-01-01T00:00:00.000Z",
      errorCode: "CONFIG" as const,
      summary: "missing field",
      deficiencies: [
        {
          code: "structured_schema_violation" as const,
          recoverable: true,
          summary: "missing field",
        },
      ],
    },
    rounds: [
      {
        round: 1,
        promptOrdinal: 1,
        promptSha256: "0".repeat(64),
        promptBytes: 64,
        sessionMode: "live_reuse" as const,
        workspacePreserved: true as const,
        authorizedAt: "2026-01-01T00:00:00.000Z",
        deficiencies: [],
      },
    ],
  };
}

function makeLoopArgs(): ExecuteNodeWithOutputRepairArgs {
  return {
    loaded: {
      run: { id: "run-1", runKind: "flow" },
      manifest: { defaults: {} },
      workspace: { ownershipKind: "local" },
    } as never,
    graph: {} as never,
    node: {
      id: "node-a",
      nodeType: "ai_coding",
      output: {
        result: { schema: { type: "object" } },
        repair: { enabled: true, max_turns: 2 },
      },
    } as never,
    context: {} as never,
    db: {} as never,
    rootDb: {} as never,
    runtimeRoot: "/tmp/runtime",
    worktreePath: "/tmp/wt",
    log: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as never,
    opts: { driver: { claim: TEST_CLAIM, signal: new AbortController().signal } },
    getExecution: () => null,
    ensureExecution: vi.fn(),
    materialized: undefined,
    prepareSessionCapabilities: undefined,
    nodeAttemptId: "attempt-1",
    nodeAttemptNumber: 1,
    attemptCheckpointRef: null,
    attemptResumeSessionId: undefined,
    checkpointOnComplete: false,
    nodeSessionName: "default",
    nodeSession: undefined,
    nodeExecutor: { agent: "claude" } as never,
    nodeRunnerSnapshot: {} as never,
    resumingThisNode: true,
    reusesCompletedAttempt: false,
    lastForNode: {
      id: "attempt-1",
      actionResume: null,
      outputRepair: makeActiveRepair(),
      outputRepairSnapshot: null,
      actionPromptOrdinal: 1,
    } as never,
    completedAction: null,
    gatePermissionContinuation: null as never,
    gateParentAttempt: undefined,
    declaredAiFiles: [],
    planReviewCaptureTarget: undefined,
    basePlanReviewBindings: undefined,
    planReviewState: { bindings: undefined, resolvedObjectIds: {} },
    parkOrYield: vi.fn(),
    recordActionFailure: vi.fn(),
    onFailTerminalOutputContract: vi.fn(),
  } as unknown as ExecuteNodeWithOutputRepairArgs;
}

function makeContext(): RepairLoopContext {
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
    repairDriverClaim: TEST_CLAIM,
    isHostOwnedForRepair: false,
    args: makeLoopArgs(),
    state: {
      repairPendingResume: null,
      currentOutputRepair: makeActiveRepair(),
      currentOutputRepairSnapshot: null,
      activePromptOrdinal: 1,
      repairDispatchedOnce: true,
      keptSession: makeKeptSession(),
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

function makeAssignmentFencedError(): MaisterError {
  return new MaisterError("CONFLICT", "assignment fenced", {
    details: { reason: "assignment_fenced" },
  });
}

describe("output repair fence ordering before kept-session teardown", () => {
  function fenceNextPersist(): void {
    persistMock.mockImplementationOnce(async () => {
      events.push("persist");
      throw new FlowDriverClaimLost(TEST_CLAIM);
    });
  }

  beforeEach(() => {
    events.length = 0;
    persistMock.mockReset().mockImplementation(async () => {
      events.push("persist");
    });
    releaseKeptMock.mockReset().mockImplementation(async () => {
      events.push("releaseKeptSession");
    });
    recoverCheckpointMock.mockReset();
    recoverVerificationMock.mockReset();
    emitEventMock.mockReset().mockResolvedValue(undefined);
    evaluateOutputsMock.mockReset();
    executeNodeActionMock.mockReset();
  });

  it("closeRepairCancelled does not drop the kept session when persistOutputRepairState is fenced", async () => {
    const ctx = makeContext();

    fenceNextPersist();

    await closeRepairCancelled(ctx, "cancelled", new Date("2026-01-01T00:01:00Z"));

    expect(events).toEqual(["persist"]);
    expect(persistMock).toHaveBeenCalledWith(
      ctx.args.db,
      expect.objectContaining({ driverClaim: TEST_CLAIM }),
    );
    expect(releaseKeptMock).not.toHaveBeenCalled();
    expect(ctx.state.keptSession).toBeNull();
    expect(ctx.outcome.kind).toBe("return");
  });

  it("closeRepairCancelled persists cancelled state before releasing the kept session when still owner", async () => {
    const ctx = makeContext();

    await closeRepairCancelled(ctx, "cancelled", new Date("2026-01-01T00:01:00Z"));

    expect(events).toEqual(["persist", "releaseKeptSession"]);
    expect(persistMock).toHaveBeenCalledWith(
      ctx.args.db,
      expect.objectContaining({ driverClaim: TEST_CLAIM }),
    );
    expect(ctx.state.keptSession).toBeNull();
  });

  it("closeRepairUnavailable does not release the kept session when fenced before persistence", async () => {
    const ctx = makeContext();

    fenceNextPersist();

    await expect(
      closeRepairUnavailable(
        ctx,
        "session_not_found",
        new Date("2026-01-01T00:01:00Z"),
      ),
    ).rejects.toBeInstanceOf(FlowDriverClaimLost);

    expect(events).toEqual(["persist"]);
    expect(persistMock).toHaveBeenCalledWith(
      ctx.args.db,
      expect.objectContaining({ driverClaim: TEST_CLAIM }),
    );
    expect(releaseKeptMock).not.toHaveBeenCalled();
  });

  it("handleRepairExhausted does not release the kept session when fenced before persistence", async () => {
    const ctx = makeContext();

    fenceNextPersist();

    await expect(
      handleRepairExhausted(
        ctx,
        {
          structuredOutput: { ok: false, reason: "bad" },
          classified: {
            ok: false,
            recoverable: true,
            primaryErrorCode: "CONFIG",
            deficiencyCodes: ["structured_schema_violation"],
            deficiencies: [
              {
                code: "structured_schema_violation",
                recoverable: true,
                summary: "bad",
              },
            ],
          },
          truncated: false,
          retainedStructuredOutput: null,
        } as never,
        ctx.state.currentOutputRepair!.originalFailure,
        "structured_schema_violation: bad",
        {
          schemaVersion: 1,
          validStructuredOutput: null,
          workspaceFileBaseline: null,
          pendingPrompt: null,
          pendingVerification: null,
        },
        new Date("2026-01-01T00:01:00Z"),
      ),
    ).rejects.toBeInstanceOf(FlowDriverClaimLost);

    expect(events).toEqual(["persist"]);
    expect(persistMock).toHaveBeenCalledWith(
      ctx.args.db,
      expect.objectContaining({ driverClaim: TEST_CLAIM }),
    );
    expect(releaseKeptMock).not.toHaveBeenCalled();
  });

  it("handleNonOkOrPausedRepairTurn persists before releasing and skips release on fence", async () => {
    const ownerCtx = makeContext();

    const control = await handleNonOkOrPausedRepairTurn(ownerCtx, {
      ok: false,
      stdout: "",
      vars: {},
      errorCode: "ACP_PROTOCOL",
      errorReason: "context_exhausted",
    });

    expect(control).toBe("break");
    expect(events).toEqual(["persist", "releaseKeptSession"]);
    expect(persistMock).toHaveBeenCalledWith(
      ownerCtx.args.db,
      expect.objectContaining({ driverClaim: TEST_CLAIM }),
    );

    events.length = 0;
    const fencedCtx = makeContext();

    persistMock.mockImplementation(async () => {
      events.push("persist");
      throw makeAssignmentFencedError();
    });

    await expect(
      handleNonOkOrPausedRepairTurn(fencedCtx, {
        ok: false,
        stdout: "",
        vars: {},
        errorCode: "ACP_PROTOCOL",
        errorReason: "context_exhausted",
      }),
    ).rejects.toThrow("assignment fenced");

    expect(events).toEqual(["persist"]);
    expect(releaseKeptMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    { stage: "applied prompt", outcome: "proceed_validated", teardown: "checkpoint" },
    { stage: "verification", outcome: "proceed_validated", teardown: "checkpoint" },
    { stage: "verification", outcome: "fail_terminal", teardown: "delete" },
  ])(
    "recovers a protected session after $stage and waits for $outcome persistence before $teardown",
    async ({ stage, outcome, teardown }) => {
      const args = makeLoopArgs();
      const commandId = "prompt-1";
      const hostSessionId = "host-session-1";
      const client = {
        checkpoint: vi.fn(async () => events.push("checkpoint")),
        deleteSession: vi.fn(async () => events.push("delete")),
      };
      const execution = { client };
      const session = { hostSessionId, execution, appliedCommandId: commandId };
      const pendingVerification = stage === "verification" ? {
        commandId: outputVerificationCommandId({
          nodeAttemptId: args.nodeAttemptId,
          mode: "verify",
          promptOrdinal: 1,
        }),
        mode: "verify" as const,
        promptOrdinal: 1,
        requestDigest: "1".repeat(64),
        startedAt: "2026-01-01T00:00:00.000Z",
      } : null;

      if (pendingVerification) {
        recoverVerificationMock.mockResolvedValue({ session });
      } else {
        recoverCheckpointMock.mockResolvedValue({ ...session, checkpointOnComplete: true });
      }
      const actual = await vi.importActual<typeof import("@/lib/flows/runner-agent")>(
        "@/lib/flows/runner-agent",
      );
      releaseKeptMock.mockImplementation(actual.releaseKeptSession);
      evaluateOutputsMock.mockResolvedValue(
        outcome === "fail_terminal"
          ? nonRecoverableEval
          : { structuredOutput: { ok: true }, classified: { ok: true } },
      );

      const result = await executeNodeWithOutputRepair({
        ...args,
        loaded: {
          ...args.loaded,
          workspace: { ownershipKind: "host_owned" } as never,
        },
        ensureExecution: async () => execution as never,
        checkpointOnComplete: true,
        completedAction: {
          version: 1,
          commandId,
          promptOrdinal: 1,
          result: { ok: true, stdout: "fixed", vars: {} },
          originalOutput: { kind: "absent" },
        },
        lastForNode: {
          ...args.lastForNode!,
          outputRepairSnapshot: { schemaVersion: 1, pendingVerification },
        },
      });

      expect(result.kind).toBe(outcome);
      expect(events).toEqual(["persist", teardown]);
      const operation = teardown === "delete" ? client.deleteSession : client.checkpoint;
      expect(operation).toHaveBeenCalledWith(hostSessionId, {
        assertCommit: expect.any(Function),
        onIssued: expect.any(Function),
      });
      expect(executeNodeActionMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      exit: "repaired",
      outcome: "proceed_validated",
      stdout: "fixed",
      evaluated: {
        structuredOutput: { ok: true },
        classified: {
          ok: true,
          recoverable: true,
          deficiencyCodes: [],
          deficiencies: [],
        },
        truncated: false,
        retainedStructuredOutput: null,
      },
    },
    {
      exit: "non-recoverable",
      outcome: "fail_terminal",
      stdout: "bad",
      evaluated: nonRecoverableEval,
    },
  ])(
    "evaluateAndDecideRepairTurn $exit exit persists before releasing and skips release on fence",
    async ({ outcome, stdout, evaluated }) => {
      evaluateOutputsMock.mockResolvedValue(evaluated);
      const ownerCtx = makeContext();
      const result = { ok: true, stdout, vars: {} };

      const control = await evaluateAndDecideRepairTurn(ownerCtx, result);

      expect(control).toBe("break");
      expect(ownerCtx.outcome.kind).toBe(outcome);
      expect(events).toEqual(["persist", "releaseKeptSession"]);
      expect(persistMock).toHaveBeenCalledWith(
        ownerCtx.args.db,
        expect.objectContaining({ driverClaim: TEST_CLAIM }),
      );
      expect(releaseKeptMock).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: "kept-session-1" }),
        expect.objectContaining({ nodeAttemptId: "attempt-1" }),
        outcome === "fail_terminal"
          ? { ...ownerCtx.args.opts.driver, deleteOnly: true }
          : ownerCtx.args.opts.driver,
      );

      events.length = 0;
      fenceNextPersist();
      await expect(
        evaluateAndDecideRepairTurn(makeContext(), result),
      ).rejects.toBeInstanceOf(FlowDriverClaimLost);

      expect(events).toEqual(["persist"]);
      expect(releaseKeptMock).toHaveBeenCalledTimes(1);
    },
  );

  it("executeNodeWithOutputRepair catch/finally gate suppresses releaseKeptSession on FlowDriverClaimLost and isFencedError, but releases on non-fence DB errors", async () => {
    const kept = makeKeptSession();

    executeNodeActionMock.mockResolvedValue({
      ok: false,
      stdout: "",
      vars: {},
      errorCode: "ACP_PROTOCOL",
      errorReason: "context_exhausted",
      keptSession: kept,
    });
    // 1. FlowDriverClaimLost -> finally MUST NOT release keptSession
    persistMock.mockImplementationOnce(async () => {
      events.push("persist:claim-lost");
      throw new FlowDriverClaimLost(TEST_CLAIM);
    });
    await expect(
      executeNodeWithOutputRepair(makeLoopArgs()),
    ).rejects.toBeInstanceOf(FlowDriverClaimLost);
    expect(events).toEqual(["persist:claim-lost"]);
    expect(releaseKeptMock).not.toHaveBeenCalled();

    // 2. isFencedError (CONFLICT / assignment_fenced) -> finally MUST NOT release keptSession
    events.length = 0;
    persistMock.mockImplementationOnce(async () => {
      events.push("persist:assignment-fenced");
      throw makeAssignmentFencedError();
    });
    await expect(
      executeNodeWithOutputRepair(makeLoopArgs()),
    ).rejects.toThrow("assignment fenced");
    expect(events).toEqual(["persist:assignment-fenced"]);
    expect(releaseKeptMock).not.toHaveBeenCalled();

    // 3. Non-fence DB error -> finally MUST still release keptSession to avoid session leak
    events.length = 0;
    persistMock.mockImplementationOnce(async () => {
      events.push("persist:db-error");
      throw new Error("db connection lost");
    });
    await expect(
      executeNodeWithOutputRepair(makeLoopArgs()),
    ).rejects.toThrow("db connection lost");
    expect(events).toEqual(["persist:db-error", "releaseKeptSession"]);
    expect(releaseKeptMock).toHaveBeenCalledTimes(1);
  });
});
