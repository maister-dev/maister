import type { Db } from "@/lib/execution-host/db";
import type { ExecutionEvent } from "@/lib/db/schema";

import { beforeEach, describe, expect, it, vi } from "vitest";

const { logLines } = vi.hoisted(() => ({
  logLines: [] as string[],
}));

vi.mock("server-only", () => ({}));

vi.mock("pino", async (importOriginal) => {
  const actual = await importOriginal<typeof import("pino")>();
  const realPino = actual.default;

  return {
    ...actual,
    default: () =>
      realPino(
        { base: null, level: "debug" },
        {
          write: (line: string) => {
            logLines.push(line);
          },
        },
      ),
  };
});

const {
  casTransitionMock,
  markSucceededMock,
  setAssignmentWorkspaceMock,
  retainedWorkspacePrepareRequestMock,
} = vi.hoisted(() => ({
  casTransitionMock: vi.fn(),
  markSucceededMock: vi.fn(),
  setAssignmentWorkspaceMock: vi.fn(),
  retainedWorkspacePrepareRequestMock: vi.fn(),
}));

vi.mock("@/lib/execution-host/commands", () => ({
  casTransition: casTransitionMock,
  getCommand: vi.fn(),
  markFailed: vi.fn(),
  markSucceeded: markSucceededMock,
}));
vi.mock("@/lib/execution-host/assignments", () => ({
  releaseAssignmentForRun: vi.fn(),
  setAssignmentWorkspace: setAssignmentWorkspaceMock,
}));
vi.mock("@/lib/execution-host/workspace-prepare-delivery", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/execution-host/workspace-prepare-delivery")
  >()),
  retainedWorkspacePrepareRequest: retainedWorkspacePrepareRequestMock,
}));

import * as schema from "@/lib/db/schema";
import { applyWorkspaceEvidence } from "@/lib/execution-host/events/workspace-prepare-projector";
import {
  WORKSPACE_TERMINAL_EVENT,
  workspaceEvidenceDigest,
  workspaceTerminalOutcome,
} from "../../../../../runtime/workspace-prepare";

describe("workspace-prepare-projector B4 private conversation log redaction", () => {
  const RUN_ID = "00000000-0000-4000-8000-000000001111";
  const ASSIGNMENT_ID = "00000000-0000-4000-8000-000000002222";
  const COMMAND_ID = "00000000-0000-4000-8000-000000003333";
  const EVENT_ID = "00000000-0000-4000-8000-000000004444";
  const STREAM_ID = "00000000-0000-4000-8000-000000005555";
  const WORKSPACE_ID = "00000000-0000-4000-8000-000000006666";
  const HANDLE = `ws_${"1".repeat(32)}`;
  const INPUT_DIGEST = "a".repeat(64);
  const HOST_KEY = "eh_host_1";

  beforeEach(() => {
    logLines.length = 0;
    vi.clearAllMocks();
    casTransitionMock.mockResolvedValue({ changed: true });
    markSucceededMock.mockResolvedValue({ changed: true });
    setAssignmentWorkspaceMock.mockResolvedValue(undefined);
    retainedWorkspacePrepareRequestMock.mockReturnValue({
      payload: {
        mode: "emptyDirectory",
        inputDigest: INPUT_DIGEST,
      },
    });
  });

  async function runLateCleanupPrepare(agentConversationId: string | null) {
    const result = {
      inputDigest: INPUT_DIGEST,
      workspace: {
        handle: HANDLE,
        generation: 1,
        mode: "emptyDirectory" as const,
        observedCommit: null,
      },
    };
    const baseReceipt = {
      operationId: "stageCPrepare" as const,
      commandId: COMMAND_ID,
      eventId: EVENT_ID,
      streamId: STREAM_ID,
      phase: "completed" as const,
      owner: {
        kind: "assignment" as const,
        hostKey: HOST_KEY,
        runId: RUN_ID,
        assignmentId: ASSIGNMENT_ID,
        assignmentEpoch: 1,
      },
      target: { kind: "prepare" as const },
      requestSha256: "b".repeat(64),
      result,
    };
    const outcomeSha256 = workspaceEvidenceDigest(
      workspaceTerminalOutcome({
        ...baseReceipt,
        outcomeSha256: "0".repeat(64),
      }),
    );
    const receipt = { ...baseReceipt, outcomeSha256 };

    const event = {
      id: EVENT_ID,
      eventType: WORKSPACE_TERMINAL_EVENT,
      source: "host",
      ingestDisposition: "accepted",
      runId: RUN_ID,
      executionHostId: "host-1",
      executionAssignmentId: ASSIGNMENT_ID,
      assignmentEpoch: 1,
      occurredAt: new Date("2027-01-01T00:00:00.000Z"),
      payload: { workspaceReceipt: receipt },
    } as unknown as ExecutionEvent;

    const tx = {
      select: () => ({
        from: (table: unknown) => ({
          where: () => ({
            for: () => {
              if (table === schema.runs) {
                return Promise.resolve([
                  {
                    id: RUN_ID,
                    executionAssignmentId: ASSIGNMENT_ID,
                    // Settled run triggers cleanupOnly late-workspace-preparation-retained-for-cleanup log.
                    status: "Done",
                    runKind: "agent",
                    agentKind: "conversation",
                    agentWorkspace: "none",
                    agentConversationId,
                    projectId: "proj-1",
                    companyId: null,
                    taskId: null,
                    parentRunId: null,
                    flowId: null,
                    operationalIntegrityBaseline: null,
                    operationalCleanup: null,
                  },
                ]);
              }
              if (table === schema.executionCommands) {
                return Promise.resolve([
                  {
                    id: COMMAND_ID,
                    kind: "workspace.prepare",
                    state: "accepted",
                    attempts: 1,
                    transportState: "acknowledged",
                    executionHostId: "host-1",
                    executionAssignmentId: ASSIGNMENT_ID,
                    assignmentEpoch: 1,
                    targetSessionId: WORKSPACE_ID,
                    payload: {},
                    retiredAt: null,
                  },
                ]);
              }
              if (table === schema.executionAssignments) {
                return Promise.resolve([
                  {
                    id: ASSIGNMENT_ID,
                    runId: RUN_ID,
                    epoch: 1,
                    executionHostId: "host-1",
                    state: "active",
                    executionWorkspaceId: null,
                    addressedStopRequestedAt: null,
                  },
                ]);
              }
              if (table === schema.workspaces) {
                return Promise.resolve([
                  {
                    id: WORKSPACE_ID,
                    runId: RUN_ID,
                    rootWorkspaceId: null,
                  },
                ]);
              }
              throw new Error("Unexpected select table");
            },
          }),
        }),
      }),
      update: () => ({
        set: () => ({
          where: () => Promise.resolve([]),
        }),
      }),
    } as unknown as Db;

    await applyWorkspaceEvidence(tx, event);
  }

  it("redacts runId, assignmentId, and commandId from gitLog when run.agentConversationId is non-null", async () => {
    await runLateCleanupPrepare("conv-private-9999");

    expect(logLines.length).toBeGreaterThan(0);
    const joined = logLines.join("\n");

    expect(joined).toContain("late-workspace-preparation-retained-for-cleanup");
    expect(joined).not.toContain(RUN_ID);
    expect(joined).not.toContain(ASSIGNMENT_ID);
    expect(joined).not.toContain(COMMAND_ID);
    expect(joined).not.toContain("conv-private-9999");
  });

  it("preserves runId, assignmentId, and commandId on gitLog for non-conversation runs", async () => {
    await runLateCleanupPrepare(null);

    expect(logLines.length).toBeGreaterThan(0);
    const joined = logLines.join("\n");

    expect(joined).toContain("late-workspace-preparation-retained-for-cleanup");
    expect(joined).toContain(RUN_ID);
    expect(joined).toContain(ASSIGNMENT_ID);
    expect(joined).toContain(COMMAND_ID);
  });
});
