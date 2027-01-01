import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import * as lifecycle from "@/lib/server-lifecycle";

import {
  executionAssignments,
  executionCommands,
  executionHosts,
  executionHostProjectGrants,
  gateChatTurns,
  hitlRequests,
  projectConfigPersistOperations,
  projectConfigPushIntents,
  projectDependencySetupReceipts,
  projectHostOperations,
  runs,
  workspaces,
  type ExecutionCommand,
  type ExecutionHost,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { failRetryable } from "@/lib/execution-host/commands";
import { deliverCommand } from "@/lib/execution-host/deliverer";
import { releaseGateChatRollback } from "@/lib/execution-host/gate-chat-workspace";
import {
  holdOutboundCommandForReceipt,
  recordOutboundPreflightRefusal,
} from "@/lib/execution-host/outbound-command-continuity";
import { pendingScratchActionableSql } from "@/lib/scratch-runs/pending-recovery";
import { readWorkspaceProjectBinding } from "@/lib/execution-host/project-binding-authority";
import {
  compactConfigReceipts,
  rejectConfig,
} from "@/lib/execution-host/project-config-authority";
import { projectMcpPlacement } from "@/lib/execution-host/project-mcp-placement";
import {
  claimProjectOperation,
  recordProjectReply,
} from "@/lib/execution-host/project-operations";
import {
  assertProjectExecutionHost,
  resolveTaskLaunchPlacement,
} from "@/lib/execution-host/project-preference";
import { recoverWorkspacePreparation } from "@/lib/execution-host/workspace-prepare-delivery";
import {
  claimAddressedRunStop,
  hasPendingStopBlockingCommands,
} from "@/lib/execution-host/workspace-stop";
import { failGateChatTurn } from "@/lib/services/gate-chat-turn-completion";
import {
  projectLookup,
  readProjectSetup,
  setupMaterialKey,
  setupOperationDigest,
  setupResourceKey,
} from "../../../../runtime/execution-host-project-operation";
import { WORKSPACE_GIT_RECOVERY } from "../../../../runtime/execution-host-profile";

function baseCommand(
  overrides: Partial<ExecutionCommand> = {},
): ExecutionCommand {
  const now = new Date();
  return {
    id: randomUUID(),
    runId: randomUUID(),
    executionAssignmentId: randomUUID(),
    executionHostId: randomUUID(),
    assignmentEpoch: 1,
    kind: "session.create",
    targetSessionId: "sess-1",
    payload: {},
    createIntent: null,
    requestSchema: null,
    requestSha256: null,
    state: "delivering",
    transportState: "not_sent",
    attempts: 1,
    maxAttempts: 3,
    driverless: false,
    ownerKind: null,
    ownerRef: null,
    logicalOperationKey: null,
    requestCanonicalJson: null,
    coordinatorChildLaunchContext: null,
    receiptEvidence: null,
    terminalEventId: null,
    terminalEvidenceSha256: null,
    settledFrom: null,
    hostSpanVerdict: null,
    applicationState: "pending",
    applicationClaimOwner: null,
    applicationClaimExpiresAt: null,
    applicationAttempts: 0,
    applicationNextRetryAt: null,
    completionAppliedAt: null,
    acceptedAt: null,
    completedAt: null,
    deliveringSince: now,
    nextAttemptAt: null,
    retiredAt: null,
    result: null,
    lastError: null,
    applicationError: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeSetupOperation(overrides: Partial<typeof projectHostOperations.$inferSelect> = {}) {
  const now = new Date();
  const operationId = randomUUID();
  const projectId = randomUUID();
  const hostId = randomUUID();
  const storeId = randomUUID();
  const deadline = new Date(now.getTime() - 10_000).toISOString();
  const scope = {
    projectId,
    hostId,
    operationId,
    storeId,
    deadline,
    grantRevision: "1",
    sourceRevision: "1",
    authorityDigest: "a".repeat(64),
    memberId: randomUUID(),
    memberRef: "dep-1",
    packageId: randomUUID(),
    runnerDigest: "b".repeat(64),
    installGeneration: 1,
    trustRevision: 1,
    physicalKey: setupResourceKey(projectId, "dep-1"),
    scriptDigest: "c".repeat(64),
    projection: {
      objectId: operationId,
      byteLength: 10,
      sha256: "d".repeat(64),
    },
  };
  const request = { ...scope, materialKey: setupMaterialKey(scope) };
  const payload = readProjectSetup({
    ...request,
    requestDigest: setupOperationDigest(request),
  });
  return {
    id: operationId,
    projectId,
    registrationIntentId: null,
    scopedKey: operationId,
    purpose: "dependency_setup" as const,
    actorUserId: null,
    serviceOwnerRef: randomUUID(),
    executionHostId: hostId,
    hostStoreId: storeId,
    consentEpoch: null,
    grantRevision: 1n,
    sourceRevision: 1n,
    checkoutGeneration: null,
    requestDigest: payload.requestDigest,
    requestPayload: payload,
    state: "queued" as const,
    attempts: 0,
    maxAttempts: 3,
    claimToken: null,
    leaseExpiresAt: null,
    nextAttemptAt: new Date(now.getTime() - 1000),
    deadlineAt: new Date(deadline),
    acceptedAt: null,
    completedAt: null,
    appliedAt: null,
    retiredAt: null,
    receiptDigest: null,
    receiptRef: null,
    errorCode: null,
    errorReason: null,
    createdAt: new Date(now.getTime() - 20_000),
    updatedAt: now,
    ...overrides,
  };
}

describe("Group B review regressions", () => {
  it("Finding 1: claimProjectOperation updates projectHostOperations to cancelled before settling dependency_setup receipt", async () => {
    const now = new Date();
    const row = makeSetupOperation();
    const updateOrder: string[] = [];

    const tx = {
      execute: vi.fn(async () => ({
        rows: [{ milliseconds: String(now.getTime()) }],
      })),
      select: vi.fn(() => ({
        from: () => ({
          where: () => ({
            for: async () => [row],
          }),
        }),
      })),
      update: vi.fn((table: unknown) => {
        const name =
          table === projectHostOperations
            ? "ops"
            : table === projectDependencySetupReceipts
              ? "receipts"
              : "other";
        return {
          set: (values: Record<string, unknown>) => ({
            where: () => {
              updateOrder.push(`${name}:${String(values.state ?? values.status ?? "")}`);
              const returning = async () =>
                name === "ops"
                  ? [{ ...row, ...values }]
                  : [{ id: "material-key" }];
              const p = Promise.resolve([]);
              return Object.assign(p, { returning });
            },
          }),
        };
      }),
    };
    const db = {
      transaction: async <T>(fn: (t: typeof tx) => Promise<T>) => fn(tx),
    };

    const result = await claimProjectOperation(db as never, row.id);
    expect(result).toBeNull();
    expect(updateOrder).toEqual(["ops:cancelled", "receipts:failed"]);
  });

  it("Finding 1: recordProjectReply updates projectHostOperations to failed before settling dependency_setup receipt on rejection", async () => {
    const now = new Date();
    const claimToken = randomUUID();
    const row = makeSetupOperation({
      state: "delivering",
      attempts: 1,
      claimToken,
      leaseExpiresAt: new Date(now.getTime() + 60_000),
      deadlineAt: new Date(now.getTime() + 60_000),
    });
    const updateOrder: string[] = [];

    const tx = {
      execute: vi.fn(async () => ({
        rows: [{ milliseconds: String(now.getTime()) }],
      })),
      select: vi.fn(() => ({
        from: () => ({
          where: () => ({
            for: async () => [row],
          }),
        }),
      })),
      update: vi.fn((table: unknown) => {
        const name =
          table === projectHostOperations
            ? "ops"
            : table === projectDependencySetupReceipts
              ? "receipts"
              : "other";
        return {
          set: (values: Record<string, unknown>) => ({
            where: () => {
              updateOrder.push(`${name}:${String(values.state ?? values.status ?? "")}`);
              const returning = async () => [{ id: "material-key" }];
              const p = Promise.resolve([]);
              return Object.assign(p, { returning });
            },
          }),
        };
      }),
    };
    const db = {
      transaction: async <T>(fn: (t: typeof tx) => Promise<T>) => fn(tx),
    };

    const rejectedBody = {
      ...projectLookup(readProjectSetup(row.requestPayload)),
      phase: "rejected",
      error: { code: "PRECONDITION", status: 409, reason: "host_setup_unverified" },
    };

    await recordProjectReply(
      db as never,
      {
        operation: "runProjectSetup",
        arguments: [row.id, row.requestDigest, claimToken],
      },
      { status: 202, body: rejectedBody },
    );
    expect(updateOrder).toEqual(["ops:failed", "receipts:failed"]);
  });

  it("Finding 2: failRetryable transitions transportState to unknown on requeue and reconciliation_required on exhaustion", async () => {
    let stored = baseCommand({
      kind: "session.create",
      state: "delivering",
      transportState: "not_sent",
      attempts: 1,
      maxAttempts: 2,
    });
    const patches: Array<Record<string, unknown>> = [];

    const db = {
      select: vi.fn(() => ({
        from: () => ({
          where: () => {
            const rows = [stored];
            const p = Promise.resolve(rows);
            return Object.assign(p, { limit: async () => rows });
          },
        }),
      })),
      update: vi.fn(() => ({
        set: (patch: Record<string, unknown>) => {
          patches.push(patch);
          stored = { ...stored, ...patch } as ExecutionCommand;
          return {
            where: () => ({
              returning: async () => [stored],
            }),
          };
        },
      })),
    };

    const nextAttemptAt = new Date(Date.now() + 5_000);
    const first = await failRetryable(
      db as never,
      stored.id,
      1,
      { code: "EXECUTOR_UNAVAILABLE" },
      { nextAttemptAt },
    );
    expect(first.exhausted).toBe(false);
    expect(first.row?.state).toBe("queued");
    expect(first.row?.transportState).toBe("unknown");

    stored = { ...stored, state: "delivering", attempts: 2 };
    const second = await failRetryable(
      db as never,
      stored.id,
      2,
      { code: "EXECUTOR_UNAVAILABLE" },
      { nextAttemptAt },
    );
    expect(second.exhausted).toBe(true);
    expect(second.row?.state).toBe("failed");
    expect(second.row?.transportState).toBe("reconciliation_required");
    expect(hasPendingStopBlockingCommands([second.row!])).toBe(true);
  });

  it("Finding 3: deliverCommand holds via reconciliation_required on non-host pre-send refusal when requiresOrdinaryReceipt is true", async () => {
    const now = new Date();
    const command = baseCommand({
      kind: "runtime_object.reserve",
      state: "queued",
      transportState: "unknown",
      attempts: 1,
      maxAttempts: 3,
    });
    let current: ExecutionCommand = { ...command };
    const assignment = {
      id: command.executionAssignmentId,
      runId: command.runId,
      executionHostId: command.executionHostId,
      epoch: command.assignmentEpoch,
      state: "active",
      addressedStopRequestedAt: null,
      executionWorkspaceId: "ws-1",
    };
    const transitions: Array<Record<string, unknown>> = [];

    const db = {
      execute: vi.fn(async () => ({ rows: [] })),
      select: vi.fn(() => ({
        from: (table: unknown) => ({
          where: () => {
            const rows =
              table === executionCommands
                ? [current]
                : table === runs
                  ? [{ conversationId: null }]
                  : [assignment];
            const p = Promise.resolve(rows);
            return Object.assign(p, { limit: async () => rows });
          },
        }),
      })),
      update: vi.fn(() => ({
        set: (patch: Record<string, unknown>) => {
          transitions.push(patch);
          current = { ...current, ...patch } as ExecutionCommand;
          return {
            where: () => ({
              returning: async () => [current],
            }),
          };
        },
      })),
    };

    const envelope = {
      command: {
        id: command.id,
        kind: command.kind,
        issuedAt: now.toISOString(),
      },
      fence: {
        hostKey: "eh_test",
        assignmentId: command.executionAssignmentId,
        assignmentEpoch: command.assignmentEpoch,
        runId: command.runId,
      },
      payload: {},
    };

    await expect(
      deliverCommand({
        db: db as never,
        command,
        envelope: envelope as never,
        send: async () => {
          throw new MaisterError(
            "EXECUTOR_UNAVAILABLE",
            "The original execution host has no active delivery lease",
            {
              details: {
                reason: "execution_host_lease_unavailable",
                transport: "not_sent",
              },
            },
          );
        },
        now: () => now,
      }),
    ).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "effect_unconfirmed" },
    });

    expect(current.state).toBe("delivering");
    expect(current.transportState).toBe("reconciliation_required");
    expect(transitions.some((patch) => patch.state === "failed")).toBe(false);

    // Genuine host refusal (with httpStatus) still settles as failed + acknowledged.
    const hostRejectCmd = baseCommand({
      kind: "runtime_object.reserve",
      state: "queued",
      transportState: "unknown",
      attempts: 1,
      maxAttempts: 3,
    });
    current = { ...hostRejectCmd };
    assignment.id = hostRejectCmd.executionAssignmentId;
    assignment.runId = hostRejectCmd.runId;
    assignment.executionHostId = hostRejectCmd.executionHostId;
    const rejectAtHost = vi.fn(async () => {
      throw new MaisterError("PRECONDITION", "host rejected", {
        details: { reason: "invalid_object", httpStatus: 400 },
      });
    });
    await expect(
      deliverCommand({
        db: db as never,
        command: hostRejectCmd,
        envelope: {
          ...envelope,
          command: { ...envelope.command, id: hostRejectCmd.id },
          fence: {
            ...envelope.fence,
            assignmentId: hostRejectCmd.executionAssignmentId,
            runId: hostRejectCmd.runId,
          },
        } as never,
        send: rejectAtHost,
        now: () => now,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "invalid_object", httpStatus: 400 },
    });
    expect(rejectAtHost).toHaveBeenCalledOnce();
    expect(current.state).toBe("failed");
    expect(current.transportState).toBe("acknowledged");
  });

  it("Finding 4: remote projects never fall back to local_direct in resolveTaskLaunchPlacement, assertProjectExecutionHost, or projectMcpPlacement", async () => {
    const projectId = randomUUID();
    const remoteProject = {
      id: projectId,
      sourceKind: "remote" as const,
      defaultExecutionHostId: null,
      executionHostAutoPlacement: false,
      executionHostPreferenceRevision: 1,
      executionHostSourceRevision: 1n,
    };

    const dbLoadingRemote = {
      select: vi.fn(() => ({
        from: () => ({
          where: () => {
            const rows = [{ sourceKind: "remote" }];
            return Object.assign(Promise.resolve(rows), {
              limit: async () => rows,
            });
          },
          leftJoin: () => ({
            where: () => ({
              for: async () => [
                { project: remoteProject, runnerId: "runner-1" },
              ],
            }),
          }),
        }),
      })),
    };

    await expect(
      resolveTaskLaunchPlacement(
        dbLoadingRemote as never,
        remoteProject,
        undefined,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "host_ineligible" },
    });

    // Even when sourceKind is omitted on the DTO, resolveTaskLaunchPlacement loads it from projects.
    await expect(
      resolveTaskLaunchPlacement(
        dbLoadingRemote as never,
        {
          id: projectId,
          defaultExecutionHostId: null,
          executionHostAutoPlacement: false,
          executionHostPreferenceRevision: 1,
        },
        undefined,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "host_ineligible" },
    });

    const localHost = {
      id: randomUUID(),
      hostKey: "eh_local",
      kind: "local_direct",
      retiredAt: null,
      readinessReason: null,
      capabilities: {},
      transport: { kind: "http", url: "http://127.0.0.1:4319" },
    } as unknown as ExecutionHost;

    expect(() =>
      assertProjectExecutionHost(remoteProject, localHost),
    ).toThrowError(
      expect.objectContaining({
        code: "PRECONDITION",
        details: { reason: "host_ineligible" },
      }),
    );

    await expect(
      projectMcpPlacement(dbLoadingRemote as never, projectId),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "host_ineligible" },
    });
  });

  it("Finding 5: isWorkspaceRunProved treats fenced not_sent/acknowledged as proved and recoverWorkspacePreparation fences unsent pre-send refusals", async () => {
    for (const transportState of ["not_sent", "acknowledged"] as const) {
      const fencedRun = baseCommand({
        kind: "workspace.run",
        state: "fenced",
        transportState,
        attempts: 1,
      });
      expect(hasPendingStopBlockingCommands([fencedRun])).toBe(false);
    }
    for (const transportState of [
      "unknown",
      "reconciliation_required",
    ] as const) {
      const unprovedFencedRun = baseCommand({
        kind: "workspace.run",
        state: "fenced",
        transportState,
        attempts: 1,
      });
      expect(hasPendingStopBlockingCommands([unprovedFencedRun])).toBe(true);
    }

    const now = new Date();
    const command = baseCommand({
      kind: "workspace.checkpoint",
      state: "queued",
      transportState: "not_sent",
      attempts: 0,
      maxAttempts: 3,
      targetSessionId: "ws_123",
      payload: {
        generation: 1,
        recovery: {
          variant: WORKSPACE_GIT_RECOVERY,
          action: "gate_chat_baseline",
          actorId: randomUUID(),
          claimId: randomUUID(),
          runId: randomUUID(),
          assignmentId: randomUUID(),
          assignmentEpoch: 1,
          hostId: randomUUID(),
          storeId: randomUUID(),
          checkpointId: randomUUID(),
          expectedTree: "a".repeat(40),
          expectedHead: "b".repeat(40),
          indexDigest: "c".repeat(64),
          fence: 1,
        },
      },
    });
    let current: ExecutionCommand = { ...command };
    const host = {
      id: command.executionHostId,
      hostKey: "eh_outbound_test",
      kind: "outbound",
      retiredAt: null,
      readiness: "ready",
      readinessReason: null,
      lastSeenAt: now,
      transport: { kind: "outbound" },
      capabilities: { workspaceProtocol: [1] },
    };
    const stoppedAssignment = {
      id: command.executionAssignmentId,
      runId: command.runId,
      executionHostId: command.executionHostId,
      epoch: command.assignmentEpoch,
      state: "active",
      executionWorkspaceId: "ws_123",
      addressedStopRequestedAt: now,
    };
    let clearedGitRecoveryClaim = false;

    type FakeChain<T> = Promise<T[]> & {
      innerJoin: () => FakeChain<T>;
      leftJoin: () => FakeChain<T>;
      where: () => FakeChain<T>;
      orderBy: () => FakeChain<T>;
      limit: () => Promise<T[]>;
      for: () => Promise<T[]>;
    };
    const makeChain = (rows: unknown[]): FakeChain<unknown> => {
      const p = Promise.resolve(rows);
      const chain: FakeChain<unknown> = Object.assign(p, {
        innerJoin: () => chain,
        leftJoin: () => chain,
        where: () => chain,
        orderBy: () => chain,
        limit: async () => rows,
        for: async () => rows,
      });
      return chain;
    };

    const db: Record<string, unknown> = {
      execute: vi.fn(async () => ({ rows: [] })),
      select: vi.fn(() => ({
        from: (table: unknown) => {
          const rows =
            table === executionHosts
              ? [host]
              : table === executionCommands
                ? [current]
                : [stoppedAssignment];
          return makeChain(rows);
        },
      })),
      update: vi.fn((table: unknown) => ({
        set: (patch: Record<string, unknown>) => ({
          where: () => {
            if (table === workspaces && patch.gitRecoveryClaim === null) {
              clearedGitRecoveryClaim = true;
            }
            if (table === executionCommands) {
              current = { ...current, ...patch } as ExecutionCommand;
            }
            const returning = async () => [current];
            const p = Promise.resolve([]);
            return Object.assign(p, { returning });
          },
        }),
      })),
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(db),
    };

    const sendWorkspaceGitCommand = vi.fn();
    const transport = {
      health: vi.fn(async () => ({
        hostKey: "eh_local_direct_test",
        version: "1",
        status: "ok",
      })),
      sendWorkspacePreparation: vi.fn(),
      getWorkspaceCommandReceipt: vi.fn(async () => null),
      sendWorkspaceGitCommand,
    };

    const lifecycleSpy = vi
      .spyOn(lifecycle, "applicationLifecycle")
      .mockReturnValue({
        outboundExecutionHostTransport: () => transport as never,
        quiesce() {},
        async drain() {},
      } as never);
    try {
      await expect(
        recoverWorkspacePreparation(
          db as never,
          command,
          transport as never,
          now,
        ),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "assignment_fenced" },
      });
    } finally {
      lifecycleSpy.mockRestore();
    }

    expect(sendWorkspaceGitCommand).not.toHaveBeenCalled();
    expect(current.state).toBe("fenced");
    expect(current.transportState).toBe("not_sent");
    expect(clearedGitRecoveryClaim).toBe(true);
  });

  it("Finding 6: stopping clears the unsent checkpoint claim and cancels only the accepted protected workload", async () => {
    const runId = randomUUID();
    const projectId = randomUUID();
    const userId = randomUUID();
    const assignmentId = randomUUID();
    const hostId = randomUUID();
    const unsentCheckpoint = baseCommand({
      runId,
      executionAssignmentId: assignmentId,
      executionHostId: hostId,
      kind: "workspace.checkpoint",
      state: "queued",
      transportState: "not_sent",
      attempts: 0,
    });
    const protectedWorkload = baseCommand({
      runId,
      executionAssignmentId: assignmentId,
      executionHostId: hostId,
      kind: "workspace.run",
      state: "accepted",
      transportState: "acknowledged",
      attempts: 1,
      payload: { isolationIntent: { version: 1 } },
    });
    let clearedGitRecoveryClaim = false;

    const assignment = {
      id: assignmentId,
      runId,
      executionHostId: hostId,
      epoch: 1,
      state: "active",
      releasedReason: null,
      addressedStopRequestedAt: null,
      addressedStopRequestedBy: null,
      executionWorkspaceId: "ws_1",
    };
    let runsSelectCount = 0;
    let assignmentsSelectCount = 0;
    const inserted: ExecutionCommand[] = [];

    const tx = {
      execute: vi.fn(async () => ({
        rows: [{ role: "admin", must_change_password: false, has_local_password: true }],
      })),
      insert: (table: unknown) => ({
        values: (values: Partial<ExecutionCommand>) => ({
          returning: async () => {
            expect(table).toBe(executionCommands);
            const row = baseCommand(values);
            inserted.push(row);
            return [row];
          },
        }),
      }),
      select: vi.fn(() => {
        let rows: unknown[] = [];
        const chain: Record<string, unknown> = {
          from: (table: unknown) => {
            if (table === runs) {
              rows =
                runsSelectCount++ === 0
                  ? [
                      {
                        id: runId,
                        projectId,
                        companyId: null,
                        executionAssignmentId: assignmentId,
                        runKind: "flow",
                        agentKind: null,
                        status: "NeedsInput",
                        taskId: null,
                      },
                    ]
                  : [{ id: runId }];
            } else if (table === executionAssignments) {
              rows =
                assignmentsSelectCount++ === 0
                  ? [assignment]
                  : [
                      {
                        ...assignment,
                        addressedStopRequestedAt: new Date(),
                        addressedStopRequestedBy: userId,
                      },
                    ];
            } else if (table === workspaces) {
              rows = [{ generation: 1 }];
            } else if (table === executionHosts) {
              rows = [{ id: hostId, hostKey: "eh_1", retiredAt: null }];
            } else if (table === executionCommands) {
              rows = [unsentCheckpoint, protectedWorkload];
            }
            return chain;
          },
          where: () =>
            Object.assign(Promise.resolve(rows), {
              for: async () => rows,
              limit: async () => rows,
            }),
          for: async () => rows,
          limit: async () => rows,
        };
        return chain;
      }),
      update: vi.fn((table: unknown) => ({
        set: (patch: Record<string, unknown>) => ({
          where: () => {
            if (table === workspaces && patch.gitRecoveryClaim === null) {
              clearedGitRecoveryClaim = true;
            }
            const returning = async () =>
              table === executionCommands
                ? [{ ...unsentCheckpoint, ...patch }]
                : [];
            const p = Promise.resolve([]);
            return Object.assign(p, { returning });
          },
        }),
      })),
    };
    const db = {
      transaction: async <T>(fn: (t: typeof tx) => Promise<T>) => fn(tx),
    };

    const claim = await claimAddressedRunStop(db as never, runId, userId);
    expect(claim.alreadyStopped).toBe(false);
    expect(inserted).toMatchObject([{
      kind: "workspace.cancel",
      executionAssignmentId: assignmentId,
      executionHostId: hostId,
      targetSessionId: assignment.executionWorkspaceId,
      payload: { generation: 1, targetCommandId: protectedWorkload.id },
    }]);
    expect(claim.commands).toEqual([inserted[0].id]);
    expect(clearedGitRecoveryClaim).toBe(true);
  });

  it("Finding 7: readWorkspaceProjectBinding classifies momentarily disconnected host with valid grant as 503 host_channel_unavailable", async () => {
    const hostId = randomUUID();
    const projectId = randomUUID();
    const locator = "https://git.example.test/team/repo.git";
    const locatorDigest = createHash("sha256").update(locator).digest("hex");
    const project = {
      id: projectId,
      repoUrl: locator,
      mainBranch: "main",
      executionHostSourceRevision: 1n,
      sourceKind: "remote" as const,
      sourceLocatorDigest: locatorDigest,
      repoPath: null,
      maisterYamlPath: null,
      archivedAt: null,
    };
    const { bindingDigest } = await import(
      "@/lib/execution-host/project-binding-authority"
    );
    const digest = bindingDigest(project, hostId, null);

    let selectCount = 0;
    const dbOfflineValidGrant = {
      select: vi.fn(() => {
        const call = selectCount++;
        const rows =
          call === 0
            ? // initial grant lookup
              [{ projectId, revision: 1n, generation: 1n }]
            : call === 1
              ? // bindingControl lookup
                [
                  {
                    grant: {
                      projectId,
                      repositoryId: projectId,
                      revision: 1n,
                      sourceRevision: "1",
                      bindingDigest: digest,
                      offerRevision: null,
                      revokedAt: null,
                    },
                    project,
                    ownerId: null,
                    credentialRevokedAt: null,
                    ownerStatus: null,
                    offer: null,
                  },
                ]
              : // readActiveDeliveryLease -> disconnected (empty)
                [];
        type BindingChain = Promise<unknown[]> & {
          from: () => BindingChain;
          innerJoin: () => BindingChain;
          leftJoin: () => BindingChain;
          where: () => BindingChain;
          orderBy: () => BindingChain;
          limit: () => Promise<unknown[]>;
        };
        const p = Promise.resolve<unknown[]>(rows);
        const chain: BindingChain = Object.assign(p, {
          from: () => chain,
          innerJoin: () => chain,
          leftJoin: () => chain,
          where: () => chain,
          orderBy: () => chain,
          limit: async () => rows,
        });
        return chain;
      }),
    };

    await expect(
      readWorkspaceProjectBinding(
        dbOfflineValidGrant as never,
        hostId,
        projectId,
      ),
    ).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "host_channel_unavailable" },
    });

    // Missing/revoked grant still throws 403 UNAUTHORIZED project_binding_required.
    const dbMissingGrant = {
      select: vi.fn(() => {
        const chain: Record<string, unknown> = {
          from: () => chain,
          where: () => chain,
          limit: async () => [],
        };
        return chain;
      }),
    };
    await expect(
      readWorkspaceProjectBinding(dbMissingGrant as never, hostId, projectId),
    ).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      details: { reason: "project_binding_required" },
    });
  });

  it("Finding 8: Gate Chat release verifies generation, releases fenced baseline, and skipBaselineRetry avoids redundant wait", async () => {
    const runId = randomUUID();
    const hitlRequestId = randomUUID();
    const turnId = randomUUID();
    const commandId = randomUUID();
    const tree = "a".repeat(40);
    const turn = { runId, hitlRequestId, turnId };

    const makeReleaseTx = (
      action: "gate_chat_baseline" | "gate_chat_rollback",
      command: ExecutionCommand,
    ) => {
      let cleared = false;
      const tx = {
        select: vi.fn(() => ({
          from: (table: unknown) => ({
            where: () => {
              if (table === workspaces) {
                return {
                  for: async () => [
                    {
                      claim: {
                        commandId,
                        turnId,
                        recovery: {
                          action,
                          claimId: hitlRequestId,
                          checkpointId: commandId,
                          expectedTree: tree,
                        },
                      },
                    },
                  ],
                };
              }
              return { limit: async () => [command] };
            },
          }),
        })),
        update: vi.fn(() => ({
          set: (patch: Record<string, unknown>) => ({
            where: async () => {
              if (patch.gitRecoveryClaim === null) cleared = true;
            },
          }),
        })),
      };
      return { tx, wasCleared: () => cleared };
    };

    // 1. Fenced baseline with transportState !== reconciliation_required is releasable.
    const fencedBaseline = makeReleaseTx(
      "gate_chat_baseline",
      baseCommand({
        id: commandId,
        kind: "workspace.checkpoint",
        state: "fenced",
        transportState: "not_sent",
        payload: { generation: 2 },
      }),
    );
    await releaseGateChatRollback(fencedBaseline.tx as never, turn);
    expect(fencedBaseline.wasCleared()).toBe(true);

    // 2. Succeeded baseline with mismatched generation is releasable as failed verification.
    const genMismatchBaseline = makeReleaseTx(
      "gate_chat_baseline",
      baseCommand({
        id: commandId,
        kind: "workspace.checkpoint",
        state: "succeeded",
        transportState: "acknowledged",
        payload: { generation: 2 },
        result: { checkpointId: commandId, tree, generation: 1 },
      }),
    );
    await releaseGateChatRollback(genMismatchBaseline.tx as never, turn);
    expect(genMismatchBaseline.wasCleared()).toBe(true);

    // 3. Succeeded rollback with mismatched generation MUST NOT release.
    const genMismatchRollback = makeReleaseTx(
      "gate_chat_rollback",
      baseCommand({
        id: commandId,
        kind: "workspace.restore",
        state: "succeeded",
        transportState: "acknowledged",
        payload: { generation: 2 },
        result: { checkpointId: commandId, tree, generation: 1 },
      }),
    );
    await expect(
      releaseGateChatRollback(genMismatchRollback.tx as never, turn),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(genMismatchRollback.wasCleared()).toBe(false);

    // 4. failGateChatTurn with skipBaselineRetry on unsettled (delivering) baseline returns cleanly
    //    without triggering rollback/prepareHostGateChat or closing the turn.
    const txSpy = vi.fn();
    const deliveringDb = {
      select: vi.fn(() => ({
        from: (table: unknown) => ({
          innerJoin: () => ({
            where: async () => [
              {
                runId,
                state: "pending",
                ownership: "host_owned",
                gitRecoveryClaim: {
                  commandId,
                  turnId,
                  recovery: {
                    action: "gate_chat_baseline",
                    claimId: hitlRequestId,
                    checkpointId: commandId,
                    expectedTree: tree,
                  },
                },
              },
            ],
          }),
          where: async () =>
            table === executionCommands
              ? [
                  {
                    id: commandId,
                    state: "delivering",
                    transportState: "dispatching",
                    payload: { generation: 1 },
                    result: null,
                  },
                ]
              : [],
        }),
      })),
      transaction: txSpy,
    };

    await failGateChatTurn({
      db: deliveringDb,
      turnId,
      hitlRequestId,
      errorCode: "CHECKPOINT",
      skipBaselineRetry: true,
    });
    expect(txSpy).not.toHaveBeenCalled();

    // 5. failGateChatTurn with skipBaselineRetry on fenced (not_sent) baseline closes turn and releases claim.
    let closedTurn = false;
    let releasedClaim = false;
    const fencedDb = {
      select: vi.fn(() => ({
        from: (table: unknown) => ({
          innerJoin: () => ({
            where: async () => [
              {
                runId,
                state: "pending",
                ownership: "host_owned",
                gitRecoveryClaim: {
                  commandId,
                  turnId,
                  recovery: {
                    action: "gate_chat_baseline",
                    claimId: hitlRequestId,
                    checkpointId: commandId,
                    expectedTree: tree,
                  },
                },
              },
            ],
          }),
          where: async () =>
            table === executionCommands
              ? [
                  {
                    id: commandId,
                    state: "fenced",
                    transportState: "not_sent",
                    payload: { generation: 1 },
                    result: null,
                  },
                ]
              : [],
        }),
      })),
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => {
        const innerTx = {
          select: vi.fn(() => ({
            from: (table: unknown) => ({
              where: () => {
                if (table === hitlRequests)
                  return { for: async () => [{ response: null, respondedAt: null }] };
                if (table === gateChatTurns)
                  return { for: async () => [{ id: turnId, state: "pending" }] };
                if (table === workspaces)
                  return {
                    for: async () => [
                      {
                        claim: {
                          commandId,
                          turnId,
                          recovery: {
                            action: "gate_chat_baseline",
                            claimId: hitlRequestId,
                            checkpointId: commandId,
                            expectedTree: tree,
                          },
                        },
                      },
                    ],
                  };
                return {
                  limit: async () => [
                    baseCommand({
                      id: commandId,
                      kind: "workspace.checkpoint",
                      state: "fenced",
                      transportState: "not_sent",
                      payload: { generation: 1 },
                    }),
                  ],
                };
              },
            }),
          })),
          update: vi.fn((table: unknown) => ({
            set: (patch: Record<string, unknown>) => ({
              where: async () => {
                if (table === gateChatTurns && patch.state === "failed")
                  closedTurn = true;
                if (table === workspaces && patch.gitRecoveryClaim === null)
                  releasedClaim = true;
              },
            }),
          })),
        };
        return fn(innerTx);
      },
    };

    await failGateChatTurn({
      db: fencedDb,
      turnId,
      hitlRequestId,
      errorCode: "CHECKPOINT",
      skipBaselineRetry: true,
    });
    expect(closedTurn).toBe(true);
    expect(releasedClaim).toBe(true);
  });

  it("Finding 9: cancelled config_commit/config_push marks cleanup complete, compacts with cancelled outcome, and keeps SQL parity", async () => {
    const now = new Date();
    const updates: Array<{ table: unknown; patch: Record<string, unknown> }> = [];
    const db = {
      update: vi.fn((table: unknown) => ({
        set: (patch: Record<string, unknown>) => ({
          where: async () => {
            updates.push({ table, patch });
          },
        }),
      })),
      execute: vi.fn(async () => ({ rows: [] })),
    };

    await rejectConfig(
      db as never,
      {
        id: randomUUID(),
        purpose: "config_commit",
        state: "cancelled",
      } as never,
      now,
    );
    await rejectConfig(
      db as never,
      {
        id: randomUUID(),
        purpose: "config_push",
        state: "cancelled",
      } as never,
      now,
    );
    await rejectConfig(
      db as never,
      {
        id: randomUUID(),
        purpose: "config_commit",
        state: "failed",
      } as never,
      now,
    );

    expect(updates[0]).toMatchObject({
      table: projectConfigPersistOperations,
      patch: { state: "failed", cleanupState: "complete", cleanupCheckedAt: now },
    });
    expect(updates[1]).toMatchObject({
      table: projectConfigPushIntents,
      patch: { state: "failed", cleanupState: "complete", cleanupCheckedAt: now },
    });
    expect(updates[2].patch.cleanupState).toBeUndefined();

    const executedSql: string[] = [];
    const dialect = new PgDialect();
    const compactDb = {
      execute: vi.fn(async (query: Parameters<PgDialect["sqlToQuery"]>[0]) => {
        executedSql.push(dialect.sqlToQuery(query).sql);
        return { rows: [] };
      }),
    };
    await compactConfigReceipts(compactDb as never);
    expect(executedSql).toHaveLength(2);
    for (const q of executedSql) {
      expect(q).toContain("op.state='cancelled'");
      expect(q).toContain("op.deadline_at<=statement_timestamp()");
      expect(q).toContain("CASE WHEN op.state='cancelled' THEN 'cancelled' ELSE op.receipt_digest END");
    }

    const dbDir = join(__dirname, "../../db");
    const canonical = readFileSync(
      join(dbDir, "canonical/project_config_guard_intent.sql"),
      "utf8",
    );
    const migration = readFileSync(
      join(dbDir, "migrations/0525_remote_project_guard_parity.sql"),
      "utf8",
    );
    expect(canonical).toContain("op.state='cancelled' AND op.deadline_at<=clock_timestamp()");
    expect(canonical).toContain("'outcome','cancelled'");
    expect(migration).toContain(canonical.trimEnd());
  });

  it("Multi-replica outbound preflight refusal: pendingScratchActionableSql ignores unproven delivering/not_sent, refusal clears nextAttemptAt, and holdOutboundCommandForReceipt guards proven-unsent rows", async () => {
    const dialect = new PgDialect();
    const actionableQuery = dialect.sqlToQuery(pendingScratchActionableSql()).sql;
    expect(actionableQuery).toContain(
      "cmd.transport_state = 'reconciliation_required'",
    );
    expect(actionableQuery).toContain(
      "cmd.transport_state = 'not_sent'",
    );
    expect(actionableQuery).toContain(
      "cmd.last_error->'details'->>'transport' = 'not_sent'",
    );
    expect(actionableQuery).not.toContain(
      "cmd.transport_state IN ('not_sent', 'reconciliation_required')",
    );

    const now = new Date();
    const retryAt = new Date(now.getTime() + 30_000);
    const dispatching = baseCommand({
      kind: "workspace.prepare",
      state: "delivering",
      attempts: 2,
      transportState: "dispatching",
      nextAttemptAt: retryAt,
      deliveringSince: now,
    });
    const recordedPatches: Array<{
      patch: Record<string, unknown>;
      whereSql: string;
    }> = [];
    const mockDb = {
      update: vi.fn(() => ({
        set: (patch: Record<string, unknown>) => ({
          where: (condition: Parameters<PgDialect["sqlToQuery"]>[0]) => {
            recordedPatches.push({
              patch,
              whereSql: dialect.sqlToQuery(condition).sql,
            });
            return {
              returning: async () => [{ ...dispatching, ...patch }],
            };
          },
        }),
      })),
    };

    const refusal = new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The connector refused local admission before dispatch",
      {
        details: {
          reason: "admission_refused",
          operation: "stageCPrepare",
          transport: "not_sent",
        },
      },
    );
    await recordOutboundPreflightRefusal(mockDb as never, dispatching, refusal);
    expect(recordedPatches[0]?.patch).toMatchObject({
      transportState: "not_sent",
      nextAttemptAt: null,
      lastError: {
        code: "EXECUTOR_UNAVAILABLE",
        details: { transport: "not_sent", reason: "admission_refused" },
      },
    });

    await holdOutboundCommandForReceipt(mockDb as never, dispatching, now);
    expect(recordedPatches[1]?.patch).toMatchObject({
      transportState: "reconciliation_required",
    });
    expect(recordedPatches[1]?.whereSql).toContain("transport_state\" <> 'not_sent'");
    expect(recordedPatches[1]?.whereSql).toContain(
      "->'details'->>'transport' IS DISTINCT FROM 'not_sent'",
    );
  });
});
