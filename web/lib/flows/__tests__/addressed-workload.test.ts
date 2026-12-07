import { beforeEach, describe, expect, it, vi } from "vitest";

import { MaisterError } from "@/lib/errors";

const mocks = vi.hoisted(() => ({
  getCommand: vi.fn(),
  reserveWorkspaceWorkload: vi.fn(),
  dispatchQueuedWorkspaceCommand: vi.fn(),
  getRuntimeObjectForRun: vi.fn(),
  readRuntimeObjectContent: vi.fn(),
  waitWake: vi.fn(),
}));

vi.mock("@/lib/execution-host/commands", () => ({
  getCommand: mocks.getCommand,
}));
vi.mock("@/lib/execution-host/workspace-workloads", () => ({
  reserveWorkspaceWorkload: mocks.reserveWorkspaceWorkload,
  workspaceWorkloadCommandId: vi.fn(() => "cmd-workload-1"),
}));
vi.mock("@/lib/execution-host/workspace-dispatch", () => ({
  dispatchQueuedWorkspaceCommand: mocks.dispatchQueuedWorkspaceCommand,
}));
vi.mock("@/lib/execution-host/runtime-objects", () => ({
  getRuntimeObjectForRun: mocks.getRuntimeObjectForRun,
  readRuntimeObjectContent: mocks.readRuntimeObjectContent,
  deterministicRuntimeObjectId: vi.fn(),
  publishRuntimeObject: vi.fn(),
}));
vi.mock("@/lib/execution-host/events/run-wake", () => ({
  runEventWakeBus: { wait: mocks.waitWake },
}));

import { runAddressedCliWorkload } from "../addressed-workload";

const SHA_EMPTY =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const OBJECT_ID = "00000000-0000-4000-8000-000000000001";

function succeededCommand() {
  return {
    id: "cmd-workload-1",
    runId: "run-1",
    executionAssignmentId: "assign-1",
    executionHostId: "host-1",
    kind: "workspace.run",
    state: "succeeded",
    transportState: "acknowledged",
    lastError: null,
    result: {
      generation: 1,
      processOutcome: "exited",
      exitCode: 0,
      signal: null,
      checkValidity: "notRequested",
      outputState: "sealed",
      quiescence: "proved",
      objects: [{ objectId: OBJECT_ID, sha256: SHA_EMPTY }],
      eventId: "evt-1",
      outcomeSha256: SHA_EMPTY,
    },
  };
}

function stdoutMetadata() {
  return {
    object: {
      id: OBJECT_ID,
      runId: "run-1",
      executionAssignmentId: "assign-1",
      executionHostId: "host-1",
      kind: "diagnostic",
      logicalName: "workload-stdout.txt",
      mimeType: "text/plain",
      sha256: SHA_EMPTY,
      sizeBytes: 0n,
      state: "available",
    },
  };
}

describe("runAddressedCliWorkload output verification retries", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.reserveWorkspaceWorkload.mockResolvedValue(succeededCommand());
    mocks.getCommand.mockResolvedValue(succeededCommand());
    mocks.getRuntimeObjectForRun.mockResolvedValue(stdoutMetadata());
    mocks.waitWake.mockResolvedValue(undefined);
  });

  it("retries transient EXECUTOR_UNAVAILABLE and 502/503 gateway errors when reading sealed outputs", async () => {
    mocks.readRuntimeObjectContent
      .mockRejectedValueOnce(
        new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "The execution host relay did not reply before its deadline",
          { details: { reason: "execution_host_relay_timeout" } },
        ),
      )
      .mockRejectedValueOnce(
        new MaisterError("ACP_PROTOCOL", "supervisor 503", {
          details: { httpStatus: 503 },
        }),
      )
      .mockResolvedValueOnce({
        content: { bytes: new Uint8Array(0) },
      });

    const outcome = await runAddressedCliWorkload(
      {
        db: {} as never,
        assignmentId: "assign-1",
        operationKey: "node:attempt-1",
        declarationId: "node:work",
        workload: "cli",
      },
      { runId: "run-1", timeoutMs: 30_000 },
    );

    expect(outcome.ok).toBe(true);
    expect(outcome.stdout).toBe("");
    expect(mocks.readRuntimeObjectContent).toHaveBeenCalledTimes(3);
    expect(mocks.waitWake).toHaveBeenCalledTimes(2);
  });

  it("does not swallow permanent ACP_PROTOCOL integrity errors when reading sealed outputs", async () => {
    mocks.readRuntimeObjectContent.mockRejectedValueOnce(
      new MaisterError(
        "ACP_PROTOCOL",
        "runtime object representation differs from its manager catalogue",
        { details: { reason: "runtime_object_integrity_mismatch" } },
      ),
    );

    await expect(
      runAddressedCliWorkload(
        {
          db: {} as never,
          assignmentId: "assign-1",
          operationKey: "node:attempt-1",
          declarationId: "node:work",
          workload: "cli",
        },
        { runId: "run-1", timeoutMs: 30_000 },
      ),
    ).rejects.toMatchObject({
      code: "ACP_PROTOCOL",
      details: { reason: "runtime_object_integrity_mismatch" },
    });
    expect(mocks.readRuntimeObjectContent).toHaveBeenCalledTimes(1);
  });
});
