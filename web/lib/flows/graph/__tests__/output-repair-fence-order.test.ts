import { beforeEach, describe, expect, it, vi } from "vitest";

const { events, persistMock, releaseKeptMock, emitEventMock } = vi.hoisted(
  () => ({
    events: [] as string[],
    persistMock: vi.fn(),
    releaseKeptMock: vi.fn(),
    emitEventMock: vi.fn(),
  }),
);

vi.mock("@/lib/flows/graph/output-repair-runtime", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/lib/flows/graph/output-repair-runtime")
    >();

  return {
    ...actual,
    persistOutputRepairState: persistMock,
    emitOutputRepairStreamEvent: emitEventMock,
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

import { FlowDriverClaimLost } from "@/lib/flows/graph/driver-claim";
import {
  closeRepairCancelled,
  closeRepairUnavailable,
  handleRepairExhausted,
  type RepairLoopContext,
} from "@/lib/flows/graph/runner/output-repair-state";

function makeContext(): RepairLoopContext {
  const claim = {
    scope: "assignment" as const,
    runId: "run-1",
    assignmentId: "assign-1",
    assignmentEpoch: 1,
    token: "lease-1",
  };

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
    repairDriverClaim: claim,
    isHostOwnedForRepair: false,
    args: {
      db: {} as never,
      rootDb: {} as never,
      node: { id: "node-a", nodeType: "ai_coding" } as never,
      nodeAttemptId: "attempt-1",
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      } as never,
    } as never,
    state: {
      repairPendingResume: null,
      currentOutputRepair: {
        schemaVersion: 1,
        status: "running",
        maxTurns: 2,
        usedTurns: 1,
        originalFailure: {
          recordedAt: "2026-01-01T00:00:00.000Z",
          errorCode: "CONFIG",
          summary: "missing field",
          deficiencies: [
            {
              code: "structured_schema_violation",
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
            sessionMode: "live_reuse",
            workspacePreserved: true,
            authorizedAt: "2026-01-01T00:00:00.000Z",
            deficiencies: [],
          },
        ],
      },
      currentOutputRepairSnapshot: null,
      activePromptOrdinal: 1,
      repairDispatchedOnce: true,
      keptSession: {
        sessionId: "kept-session-1",
        client: {} as never,
      } as never,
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

describe("output repair fence ordering before kept-session teardown", () => {
  beforeEach(() => {
    events.length = 0;
    persistMock.mockReset();
    releaseKeptMock.mockReset();
    emitEventMock.mockReset().mockResolvedValue(undefined);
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
            deficiencyCodes: ["schema_mismatch"],
            deficiencies: [{ code: "schema_mismatch", summary: "bad" }],
          },
          truncated: false,
          retainedStructuredOutput: null,
        } as never,
        ctx.state.currentOutputRepair!.originalFailure,
        "schema_mismatch: bad",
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
    expect(releaseKeptMock).not.toHaveBeenCalled();
  });
});
