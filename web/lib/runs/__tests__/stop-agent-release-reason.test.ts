import { beforeEach, describe, expect, it, vi } from "vitest";

const mockGetDb = vi.hoisted(() => vi.fn());
const mockRequireActiveUserById = vi.hoisted(() => vi.fn());
const mockRevokeAgentRunTokens = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const mockReleaseAssignmentForRun = vi.hoisted(() => vi.fn());
const mockReleaseSyncClaimOnTerminal = vi.hoisted(() => vi.fn());
const mockEmitWebhookEvent = vi.hoisted(() => vi.fn());
const mockEmitDomainEvent = vi.hoisted(() => vi.fn());
const mockReleaseRunContextMounts = vi.hoisted(() => vi.fn());

const mockClaimAddressedRunStop = vi.hoisted(() => vi.fn());
const mockRetireAddressedRunExecution = vi.hoisted(() => vi.fn());
const mockAssertTaskLaunchUserAuthority = vi.hoisted(() => vi.fn());
const mockAssertAgentSessionBindingsQuiescent = vi.hoisted(() => vi.fn());
const mockWaitForAgentExecutionQuiescence = vi.hoisted(() => vi.fn());
const mockSystemCloseActiveAssignmentsForRun = vi.hoisted(() => vi.fn());
const mockPromoteNextPending = vi.hoisted(() => vi.fn());
const mockPrepareAgentRunFinalization = vi.hoisted(() => vi.fn());

vi.mock("@/lib/db/client", () => ({
  getDb: mockGetDb,
}));
vi.mock("@/lib/authz", () => ({
  requireActiveUserById: mockRequireActiveUserById,
  requireActiveSession: vi.fn(),
  requireProjectAction: vi.fn(),
}));
vi.mock("@/lib/agents/tokens", () => ({
  revokeAgentRunTokensForRun: mockRevokeAgentRunTokens,
}));
vi.mock("@/lib/execution-host/assignments", () => ({
  releaseAssignmentForRun: mockReleaseAssignmentForRun,
}));
vi.mock("@/lib/runs/sync-target", () => ({
  releaseSyncClaimOnTerminal: mockReleaseSyncClaimOnTerminal,
}));
vi.mock("@/lib/webhooks/outbox", () => ({
  emitWebhookEvent: mockEmitWebhookEvent,
}));
vi.mock("@/lib/domain-events/outbox", () => ({
  emitDomainEvent: mockEmitDomainEvent,
  runDomainEventScope: vi.fn(),
}));
vi.mock("@/lib/context-mounts/terminal", () => ({
  releaseRunContextMounts: mockReleaseRunContextMounts,
}));
vi.mock("@/lib/execution-host/workspace-stop", () => ({
  claimAddressedRunStop: mockClaimAddressedRunStop,
  retireAddressedRunExecution: mockRetireAddressedRunExecution,
  settleAddressedWorkloadStops: vi.fn().mockResolvedValue(undefined),
  stopAddressedFlowRun: vi.fn(),
}));
vi.mock("@/lib/execution-host/stop-protected-create", () => ({
  recoverProtectedCreateStops: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/execution-host", () => ({
  releaseAssignmentForRun: mockReleaseAssignmentForRun,
  createExecutionHosts: vi.fn(() => ({
    forAssignment: vi.fn().mockResolvedValue({
      sessionsForRun: vi
        .fn()
        .mockResolvedValue([{ status: "live", sessionId: "sess-1" }]),
      deleteSession: vi.fn().mockResolvedValue(undefined),
    }),
  })),
}));
vi.mock("@/lib/agents/execution-quiescence", () => ({
  waitForAddressedStopQuiescence: mockWaitForAgentExecutionQuiescence,
  assertAddressedStopExecutionQuiescent: vi.fn().mockResolvedValue(undefined),
  assertAgentExecutionQuiescent: vi.fn().mockResolvedValue(undefined),
  assertAddressedStopBindingsQuiescent: mockAssertAgentSessionBindingsQuiescent,
}));
vi.mock("@/lib/tasks/launch-authority", () => ({
  assertTaskLaunchUserAuthority: mockAssertTaskLaunchUserAuthority,
}));
vi.mock("@/lib/execution-host/session-binding", () => ({
  assertAgentExecutionQuiescent: vi.fn().mockResolvedValue(undefined),
  assertAgentSessionBindingsQuiescent: mockAssertAgentSessionBindingsQuiescent,
  staleSessionBinding: vi.fn(),
}));
vi.mock("@/lib/assignments/service", () => ({
  systemCloseActiveAssignmentsForRun: mockSystemCloseActiveAssignmentsForRun,
  cancelActiveAssignmentsForRun: vi.fn(),
}));
vi.mock("@/lib/scheduler/lock", () => ({
  takeSchedulerLock: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/scheduler/capacity", () => ({
  countLiveRuns: vi.fn().mockResolvedValue(0),
  effectivePoolCap: vi.fn().mockResolvedValue({ cap: 10 }),
}));
vi.mock("@/lib/scheduler", () => ({
  promoteNextPending: mockPromoteNextPending,
}));
vi.mock("@/lib/services/hitl/assigned-question-state", () => ({
  settleSourceQuestionContinuations: vi.fn().mockResolvedValue(undefined),
  supersedeOpenAssignedQuestions: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/agents/finalization", () => ({
  prepareAgentRunFinalization: mockPrepareAgentRunFinalization,
}));

import { hitlRequests, runs } from "@/lib/db/schema";
import {
  abandonRunInTransaction,
  markAbandoned,
} from "@/lib/runs/state-transitions";
import { stopRunForUser } from "@/lib/runs/stop";

function emptyQuestionContinuations() {
  return { innerJoin: () => ({ where: async () => [] }) };
}

function createAbandonDb(runRow: Record<string, unknown>) {
  const db = {
    select: vi.fn(() => ({ from: emptyQuestionContinuations })),
    update: vi.fn((table: unknown) => ({
      set: () => ({
        where: () => ({
          returning: () => Promise.resolve(table === hitlRequests ? [] : [runRow]),
          then: (onFulfilled?: (v: unknown) => unknown) =>
            Promise.resolve(undefined).then(onFulfilled),
        }),
      }),
    })),
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(db)),
  };

  return db;
}

function createStopDb(status: "Pending" | "Running") {
  let selectCount = 0;
  const db = {
    select: vi.fn(() => ({
      from: (table: unknown) => {
        if (table === hitlRequests) return emptyQuestionContinuations();
        const chain: Record<string, unknown> = {
          leftJoin: () => chain,
          where: () => {
            selectCount += 1;
            const rows =
              table === runs && selectCount === 1
                ? [
                    {
                      companyId: null,
                      runKind: "agent",
                      agentKind: "code_delivery",
                      status,
                      workspaceOwnership: "host_owned",
                    },
                  ]
                : [{ assignmentId: "assign-1", status }];

            return {
              for: () => Promise.resolve(rows),
              then: (onFulfilled?: (v: unknown[]) => unknown) =>
                Promise.resolve(rows).then(onFulfilled),
            };
          },
        };

        return chain;
      },
    })),
    update: vi.fn((table: unknown) => ({
      set: () => ({
        where: () => ({
          returning: () =>
            Promise.resolve(table === hitlRequests ? [] : [
              {
                id: "run-1",
                projectId: "proj-1",
                taskId: "task-1",
                flowId: null,
                runKind: "agent",
                parentRunId: null,
              },
            ]),
          then: (onFulfilled?: (v: unknown) => unknown) =>
            Promise.resolve(undefined).then(onFulfilled),
        }),
      }),
    })),
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(db)),
  };

  return db;
}

describe("host-owned code_delivery agent Stop assignment release reason", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRequireActiveUserById.mockResolvedValue({ id: "user-1" });
    mockReleaseAssignmentForRun.mockResolvedValue(null);
    mockReleaseSyncClaimOnTerminal.mockResolvedValue(undefined);
    mockEmitWebhookEvent.mockResolvedValue(undefined);
    mockEmitDomainEvent.mockResolvedValue(undefined);
    mockReleaseRunContextMounts.mockResolvedValue(undefined);
    mockClaimAddressedRunStop.mockResolvedValue({
      runId: "run-1",
      taskId: "task-1",
      projectId: "proj-1",
      assignmentId: "assign-1",
      requestedBy: "user-1",
      commands: [],
      alreadyStopped: false,
    });
    mockRetireAddressedRunExecution.mockResolvedValue(true);
    mockAssertTaskLaunchUserAuthority.mockResolvedValue(undefined);
    mockAssertAgentSessionBindingsQuiescent.mockResolvedValue(undefined);
    mockWaitForAgentExecutionQuiescence.mockResolvedValue(undefined);
    mockSystemCloseActiveAssignmentsForRun.mockResolvedValue(undefined);
    mockPromoteNextPending.mockResolvedValue(undefined);
  });

  it("defaults abandonRunInTransaction to 'abandoned' and honors explicit 'stopped'", async () => {
    const db = createAbandonDb({
      id: "run-1",
      projectId: "proj-1",
      taskId: "task-1",
      flowId: null,
      runKind: "agent",
      parentRunId: null,
    });

    await abandonRunInTransaction(db as never, "run-1");
    expect(mockRevokeAgentRunTokens).toHaveBeenCalledWith("run-1", db);
    expect(mockRevokeAgentRunTokens).toHaveBeenCalledBefore(mockReleaseAssignmentForRun);
    expect(mockReleaseAssignmentForRun).toHaveBeenLastCalledWith(
      db,
      "run-1",
      "abandoned",
    );

    await markAbandoned("run-1", {
      db: db as never,
      assignmentReleaseReason: "stopped",
    });
    expect(mockRevokeAgentRunTokens).toHaveBeenCalledTimes(2);
    expect(mockReleaseAssignmentForRun).toHaveBeenLastCalledWith(
      db,
      "run-1",
      "stopped",
    );
  });

  it("passes assignmentReleaseReason: 'stopped' when stopping a Pending host-owned code_delivery agent run", async () => {
    const db = createStopDb("Pending");

    mockGetDb.mockReturnValue(db);
    const res = await stopRunForUser("user-1", "run-1");

    expect(res).toEqual({
      ok: true,
      runId: "run-1",
      runStatus: "Abandoned",
      supervisorStopped: true,
    });
    expect(mockWaitForAgentExecutionQuiescence).toHaveBeenCalledBefore(
      mockReleaseAssignmentForRun,
    );
    expect(mockReleaseAssignmentForRun).toHaveBeenCalledWith(
      db,
      "run-1",
      "stopped",
    );
  });

  it("passes assignmentReleaseReason: 'stopped' to prepareAgentRunFinalization when stopping a Running host-owned code_delivery agent run", async () => {
    const db = createStopDb("Running");
    const apply = vi
      .fn()
      .mockResolvedValue({ finalized: true, status: "Abandoned" });
    const afterCommit = vi.fn().mockResolvedValue(undefined);

    mockGetDb.mockReturnValue(db);
    mockPrepareAgentRunFinalization.mockResolvedValue({ apply, afterCommit });

    const res = await stopRunForUser("user-1", "run-1");

    expect(res).toEqual({
      ok: true,
      runId: "run-1",
      runStatus: "Abandoned",
      supervisorStopped: true,
    });
    expect(mockWaitForAgentExecutionQuiescence).toHaveBeenCalledBefore(
      mockPrepareAgentRunFinalization,
    );
    expect(mockPrepareAgentRunFinalization).toHaveBeenCalledWith(
      "run-1",
      "Abandoned",
      expect.objectContaining({
        db,
        reason: "operator",
        closeOpenHitl: true,
        assignmentReleaseReason: "stopped",
      }),
    );
    expect(apply).toHaveBeenCalledOnce();
    expect(afterCommit).toHaveBeenCalledOnce();
  });
});
