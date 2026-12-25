import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  events,
  persistMock,
  releaseKeptMock,
  emitEventMock,
  evaluateOutputsMock,
  executeNodeActionMock,
} = vi.hoisted(() => ({
  events: [] as string[],
  persistMock: vi.fn(),
  releaseKeptMock: vi.fn(),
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
    opts: { driver: { claim: TEST_CLAIM } } as never,
    getExecution: () => null,
    ensureExecution: vi.fn(),
    materialized: undefined,
    prepareSessionCapabilities: undefined,
    nodeAttemptId: "attempt-1",
    nodeAttemptNumber: 1,
    attemptCheckpointRef: null,
    attemptResumeSessionId: undefined,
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
  beforeEach(() => {
    events.length = 0;
    persistMock.mockReset();
    releaseKeptMock.mockReset();
    emitEventMock.mockReset().mockResolvedValue(undefined);
    evaluateOutputsMock.mockReset();
    executeNodeActionMock.mockReset();
  });

  it("closeRepairCancelled does not drop the kept session when persistOutputRepairState is fenced", async () => {
    const ctx = makeContext();

    persistMock.mockImplementation(async () => {
      events.push("persist");
      throw new FlowDriverClaimLost(ctx.repairDriverClaim!);
    });
    releaseKeptMock.mockImplementation(async () => {
      events.push("releaseKeptSession");
    });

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

    persistMock.mockImplementation(async () => {
      events.push("persist");
    });
    releaseKeptMock.mockImplementation(async () => {
      events.push("releaseKeptSession");
    });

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

    persistMock.mockImplementation(async () => {
      events.push("persist");
      throw new FlowDriverClaimLost(ctx.repairDriverClaim!);
    });
    releaseKeptMock.mockImplementation(async () => {
      events.push("releaseKeptSession");
    });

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

    persistMock.mockImplementation(async () => {
      events.push("persist");
      throw new FlowDriverClaimLost(ctx.repairDriverClaim!);
    });
    releaseKeptMock.mockImplementation(async () => {
      events.push("releaseKeptSession");
    });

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

    persistMock.mockImplementation(async () => {
      events.push("persist");
    });
    releaseKeptMock.mockImplementation(async () => {
      events.push("releaseKeptSession");
    });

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

  it("evaluateAndDecideRepairTurn repaired exit persists before releasing and skips release on fence", async () => {
    const okEval = {
      structuredOutput: { ok: true },
      classified: {
        ok: true,
        recoverable: true,
        deficiencyCodes: [],
        deficiencies: [],
      },
      truncated: false,
      retainedStructuredOutput: null,
    };

    evaluateOutputsMock.mockResolvedValue(okEval);
    persistMock.mockImplementation(async () => {
      events.push("persist");
    });
    releaseKeptMock.mockImplementation(async () => {
      events.push("releaseKeptSession");
    });

    const ownerCtx = makeContext();
    const control = await evaluateAndDecideRepairTurn(ownerCtx, {
      ok: true,
      stdout: "fixed",
      vars: {},
    });

    expect(control).toBe("break");
    expect(ownerCtx.outcome.kind).toBe("proceed_validated");
    expect(events).toEqual(["persist", "releaseKeptSession"]);
    expect(persistMock).toHaveBeenCalledWith(
      ownerCtx.args.db,
      expect.objectContaining({ driverClaim: TEST_CLAIM }),
    );

    events.length = 0;
    const fencedCtx = makeContext();

    persistMock.mockImplementation(async () => {
      events.push("persist");
      throw new FlowDriverClaimLost(TEST_CLAIM);
    });

    await expect(
      evaluateAndDecideRepairTurn(fencedCtx, {
        ok: true,
        stdout: "fixed",
        vars: {},
      }),
    ).rejects.toBeInstanceOf(FlowDriverClaimLost);

    expect(events).toEqual(["persist"]);
    expect(releaseKeptMock).toHaveBeenCalledTimes(1);
  });

  it("evaluateAndDecideRepairTurn non-recoverable exit persists before releasing and skips release on fence", async () => {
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

    evaluateOutputsMock.mockResolvedValue(nonRecoverableEval);
    persistMock.mockImplementation(async () => {
      events.push("persist");
    });
    releaseKeptMock.mockImplementation(async () => {
      events.push("releaseKeptSession");
    });

    const ownerCtx = makeContext();
    const control = await evaluateAndDecideRepairTurn(ownerCtx, {
      ok: true,
      stdout: "bad",
      vars: {},
    });

    expect(control).toBe("break");
    expect(ownerCtx.outcome.kind).toBe("fail_terminal");
    expect(events).toEqual(["persist", "releaseKeptSession"]);
    expect(persistMock).toHaveBeenCalledWith(
      ownerCtx.args.db,
      expect.objectContaining({ driverClaim: TEST_CLAIM }),
    );

    events.length = 0;
    const fencedCtx = makeContext();

    persistMock.mockImplementation(async () => {
      events.push("persist");
      throw new FlowDriverClaimLost(TEST_CLAIM);
    });

    await expect(
      evaluateAndDecideRepairTurn(fencedCtx, {
        ok: true,
        stdout: "bad",
        vars: {},
      }),
    ).rejects.toBeInstanceOf(FlowDriverClaimLost);

    expect(events).toEqual(["persist"]);
    expect(releaseKeptMock).toHaveBeenCalledTimes(1);
  });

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
    releaseKeptMock.mockImplementation(async () => {
      events.push("releaseKeptSession");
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
