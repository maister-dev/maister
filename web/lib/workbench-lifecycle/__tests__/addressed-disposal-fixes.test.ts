import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  cascadeMock,
  claimMock,
  renewLeaseMock,
  recordDropMock,
  settleCmdMock,
  insertCmdMock,
  getAssignmentMock,
} = vi.hoisted(() => ({
  cascadeMock: vi.fn(),
  claimMock: vi.fn(),
  renewLeaseMock: vi.fn(),
  recordDropMock: vi.fn(),
  settleCmdMock: vi.fn(),
  insertCmdMock: vi.fn(),
  getAssignmentMock: vi.fn(),
}));

vi.mock("@/lib/workbench-lifecycle/orchestrator-cascade", () => ({
  cascadeOrchestratorIfNeeded: cascadeMock,
}));

vi.mock("@/lib/workbench-lifecycle/claims", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/workbench-lifecycle/claims")>();

  return {
    ...actual,
    claimLifecycleOperation: claimMock,
    renewLifecycleOperationLease: renewLeaseMock,
    recordDrop: recordDropMock,
  };
});

vi.mock("@/lib/execution-host/commands", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/execution-host/commands")>();

  return {
    ...actual,
    insertCommand: insertCmdMock,
  };
});

vi.mock("@/lib/execution-host/assignments", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/execution-host/assignments")>();

  return {
    ...actual,
    getAssignmentById: getAssignmentMock,
  };
});

vi.mock("@/lib/execution-host/workspace-retained-operation", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/lib/execution-host/workspace-retained-operation")
    >();

  return {
    ...actual,
    settleRetainedWorkspaceCommand: settleCmdMock,
  };
});

import { workspaceEvidenceDigest } from "../../../../runtime/workspace-prepare";
import {
  disposeAddressedWorkbench,
  removeAddressedWorkbench,
} from "@/lib/workbench-lifecycle/addressed-disposal";

const ATTEMPT_ID = "11111111-1111-4111-8111-111111111111";
const PRESERVE_CMD_ID = "22222222-2222-4222-8222-222222222222";
const RELEASE_CMD_ID = "33333333-3333-4333-8333-333333333333";
const HANDLE = "ws_5f3a8a2b7e344f6d9d2c1d4e5f6a7b8c";

const BASE_WORKSPACE = {
  id: "ws-1",
  runId: "run-1",
  projectId: "proj-1",
  ownershipKind: "host_owned",
  executionHostId: "host-1",
  executionWorkspaceId: HANDLE,
  workspaceGeneration: 1,
  baseCommit: "a".repeat(40),
  removedAt: null,
  lifecycleOperationAttemptId: ATTEMPT_ID,
  lifecycleOperationName: "archive",
  retainedFence: 1,
} as never;

describe("addressed workbench disposal ordering and lease renewal", () => {
  beforeEach(() => {
    cascadeMock.mockReset().mockResolvedValue(undefined);
    claimMock.mockReset().mockResolvedValue({
      attemptId: ATTEMPT_ID,
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    renewLeaseMock.mockReset().mockResolvedValue({
      attemptId: ATTEMPT_ID,
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    recordDropMock.mockReset().mockResolvedValue(undefined);
    settleCmdMock.mockReset();
    insertCmdMock.mockReset();
    getAssignmentMock.mockReset();
  });

  it("removeAddressedWorkbench does not run autocommit FOR UPDATE NOWAIT or cascade orchestrator children before transactional precondition checks", async () => {
    const autocommitSelect = vi.fn(() => {
      throw new Error("autocommit select called before transaction");
    });
    let txSelectIdx = 0;
    const tx = {
      select: () => ({
        from: () => ({
          where: () => {
            txSelectIdx += 1;
            if (txSelectIdx === 1) {
              return { for: async () => [BASE_WORKSPACE] };
            }
            if (txSelectIdx === 2) {
              return {
                for: async () => [
                  {
                    id: "run-1",
                    projectId: "proj-1",
                    runKind: "flow",
                    status: "Review",
                    workspaceMode: "isolated",
                    executionAssignmentId: "assign-1",
                    taskId: "task-1",
                    resultContract: null,
                  },
                ],
              };
            }

            return { limit: async () => [{ id: "capture-pending" }] };
          },
        }),
      }),
    };
    const fakeClient = {
      select: autocommitSelect,
      transaction: async <T>(fn: (t: typeof tx) => Promise<T>) => fn(tx),
    };

    getAssignmentMock.mockResolvedValueOnce({
      id: "assign-1",
      state: "released",
      executionHostId: "host-1",
      executionWorkspaceId: HANDLE,
      epoch: 1,
    });

    await expect(
      removeAddressedWorkbench(
        fakeClient as never,
        BASE_WORKSPACE,
        "drop",
        "user-1",
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "retained_workspace_capture_pending" },
    });

    expect(autocommitSelect).not.toHaveBeenCalled();
    expect(cascadeMock).not.toHaveBeenCalled();
  });

  it("disposeAddressedWorkbench renews lifecycle lease before inserting workspace.release and before recordDrop", async () => {
    const preserveCore = {
      dispositionId: PRESERVE_CMD_ID,
      handle: HANDLE,
      claimId: ATTEMPT_ID,
      disposition: "clean_verified" as const,
      fence: 2,
      quiescenceId: ATTEMPT_ID,
      baseline: "a".repeat(40),
      generation: 1,
    };
    const proof = workspaceEvidenceDigest(preserveCore);
    const preserveCmd = {
      id: PRESERVE_CMD_ID,
      kind: "workspace.preserve",
      state: "succeeded",
      payload: {
        disposition: "clean_verified",
        fence: 2,
        quiescenceId: ATTEMPT_ID,
        claimId: ATTEMPT_ID,
      },
      result: {
        eventId: "evt-preserve",
        outcomeSha256: "b".repeat(64),
        ...preserveCore,
        proof,
      },
    };
    const releaseCmd = {
      id: RELEASE_CMD_ID,
      kind: "workspace.release",
      state: "succeeded",
      payload: {},
      result: {
        eventId: "evt-release",
        outcomeSha256: "c".repeat(64),
        handle: HANDLE,
        generation: 1,
        dispositionId: PRESERVE_CMD_ID,
        proof,
        disposition: "clean_verified",
        fence: 2,
        claimId: ATTEMPT_ID,
        quiescenceId: ATTEMPT_ID,
        removed: true,
        gitRegistration: "removed",
      },
    };

    let txCount = 0;
    const fakeClient = {
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => {
        txCount += 1;
        let selectIdx = 0;
        const tx = {
          select: () => ({
            from: () => ({
              where: () => {
                selectIdx += 1;
                if (txCount === 1) {
                  if (selectIdx === 1)
                    return { for: async () => [BASE_WORKSPACE] };
                  if (selectIdx === 2)
                    return {
                      for: async () => [
                        {
                          id: "run-1",
                          projectId: "proj-1",
                          runKind: "flow",
                          status: "Review",
                          workspaceMode: "isolated",
                          executionAssignmentId: "assign-1",
                          taskId: "task-1",
                          resultContract: null,
                        },
                      ],
                    };
                  if (selectIdx === 3) return { limit: async () => [] };
                  if (selectIdx === 4) return Promise.resolve([preserveCmd]);

                  return Promise.resolve([]);
                }
                if (selectIdx === 1)
                  return { for: async () => [BASE_WORKSPACE] };
                if (selectIdx === 2)
                  return {
                    for: async () => [
                      {
                        id: "run-1",
                        projectId: "proj-1",
                        runKind: "flow",
                        status: "Review",
                        workspaceMode: "isolated",
                        executionAssignmentId: "assign-1",
                        taskId: "task-1",
                        resultContract: null,
                      },
                    ],
                  };

                return Promise.resolve([]);
              },
            }),
          }),
          update: () => ({
            set: () => ({
              where: () => ({
                returning: async () => [{ retainedFence: 2 }],
              }),
            }),
          }),
        };

        return fn(tx);
      },
    };

    getAssignmentMock.mockResolvedValue({
      id: "assign-1",
      state: "released",
      executionHostId: "host-1",
      executionWorkspaceId: HANDLE,
      epoch: 1,
    });
    insertCmdMock
      .mockResolvedValueOnce(releaseCmd);
    settleCmdMock
      .mockResolvedValueOnce(preserveCmd)
      .mockResolvedValueOnce(releaseCmd);

    await disposeAddressedWorkbench(fakeClient as never, BASE_WORKSPACE, {
      kind: "archive",
      actorUserId: "user-1",
    });

    expect(renewLeaseMock).toHaveBeenCalledTimes(2);
    expect(insertCmdMock).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ kind: "workspace.release" }),
    );
    expect(renewLeaseMock.mock.invocationCallOrder[0]).toBeLessThan(
      insertCmdMock.mock.invocationCallOrder[0],
    );
    expect(renewLeaseMock.mock.invocationCallOrder[1]).toBeLessThan(
      recordDropMock.mock.invocationCallOrder[0],
    );
    expect(renewLeaseMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        workspaceId: "ws-1",
        attemptId: ATTEMPT_ID,
      }),
    );
    expect(renewLeaseMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        database: fakeClient,
        workspaceId: "ws-1",
        attemptId: ATTEMPT_ID,
      }),
    );
  });
});
