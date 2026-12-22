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
const STDERR_ID = "00000000-0000-4000-8000-000000000005";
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

function protectedCommand() {
  const command = succeededCommand();
  const proof = {
    version: 1,
    executionId: OBJECT_ID,
    owner: {
      kind: "workspace_command",
      commandId: "00000000-0000-4000-8000-000000000002",
      runId: "run-1",
      assignmentId: "00000000-0000-4000-8000-000000000003",
      assignmentEpoch: 1,
    },
    target: {
      hostKey: "eh_01234567890123456789012345678901",
      storeId: "store-1",
      bootId: "00000000-0000-4000-8000-000000000004",
      capabilityDigest: SHA_EMPTY,
      workspace: { id: "ws_01234567890123456789012345678901", generation: 1 },
    },
    policyDigest: SHA_EMPTY,
  };
  const observedAt = "2026-12-20T00:00:00.000Z";

  return {
    ...command,
    result: {
      ...command.result,
      objects: [
        ...command.result.objects,
        { objectId: STDERR_ID, sha256: SHA_EMPTY },
      ],
      isolationApplied: {
        ...proof,
        authorityDigest: SHA_EMPTY,
        class: "isolated",
        driver: "darwin_seatbelt",
        appliedAt: observedAt,
      },
      isolationRetirement: {
        ...proof,
        reason: "scope_empty",
        evidenceDigest: SHA_EMPTY,
        observedAt,
      },
    },
  };
}

function runFixture() {
  return runAddressedCliWorkload(
    {
      db: {} as never,
      assignmentId: "assign-1",
      operationKey: "node:attempt-1",
      declarationId: "node:work",
      workload: "cli",
    },
    { runId: "run-1", timeoutMs: 30_000 },
  );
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
    vi.resetAllMocks();
    mocks.reserveWorkspaceWorkload.mockResolvedValue(succeededCommand());
    mocks.getCommand.mockResolvedValue(succeededCommand());
    mocks.getRuntimeObjectForRun.mockResolvedValue(stdoutMetadata());
    mocks.waitWake.mockResolvedValue(undefined);
  });

  it("reads sealed output from a fully retired protected workload", async () => {
    mocks.getCommand.mockResolvedValue(protectedCommand());
    mocks.waitWake.mockRejectedValueOnce(new Error("Should settle from the protected receipt"));
    mocks.getRuntimeObjectForRun
      .mockResolvedValueOnce(stdoutMetadata())
      .mockResolvedValueOnce({
        object: {
          ...stdoutMetadata().object,
          id: STDERR_ID,
          logicalName: "workload-stderr.txt",
        },
      });
    mocks.readRuntimeObjectContent.mockResolvedValue({
      content: { bytes: new Uint8Array(0) },
    });

    await expect(runFixture()).resolves.toMatchObject({
      ok: true,
      exitCode: 0,
      stdout: "",
      stderr: "",
    });
  });

  it.each([
    { exitCode: 0, outputState: "unavailable", objects: [] },
    { exitCode: 0, outputState: "truncated", objects: [] },
    { exitCode: 0, outputState: "sealed", objects: [] },
    { exitCode: 0, outputState: "sealed", objects: succeededCommand().result.objects },
    { exitCode: 7, outputState: "unavailable", objects: [] },
  ])("fails a retired protected workload without a usable success result (%o)", async (result) => {
    const command = protectedCommand();

    mocks.getCommand.mockResolvedValue({ ...command, result: { ...command.result, ...result } });
    mocks.readRuntimeObjectContent.mockResolvedValue({
      content: { bytes: new Uint8Array(0) },
    });
    mocks.waitWake.mockRejectedValueOnce(new Error("Should settle from the protected receipt"));

    await expect(runFixture()).resolves.toMatchObject({
      ok: false,
      exitCode: result.exitCode,
      errorCode: "PRECONDITION",
    });
  });

  it("withholds a result when its stored retirement proof is invalid", async () => {
    const command = protectedCommand();

    mocks.getCommand.mockResolvedValue({
      ...command,
      result: { ...command.result, isolationRetirement: { reason: "scope_empty" } },
    });
    mocks.waitWake.mockRejectedValueOnce(new Error("Invalid receipt unexpectedly reached output handling"));

    await expect(runFixture()).rejects.toMatchObject({
      details: { reason: "flow_workload_continuation_pending" },
    });
    expect(mocks.readRuntimeObjectContent).not.toHaveBeenCalled();
  });

  it.each(["not_sent", "acknowledged"])(
    "terminates a proved protected refusal (%s)",
    async (transportState) => {
      const command = protectedCommand();
      const { executionId: _executionId, ...proof } = command.result.isolationRetirement;

      mocks.getCommand.mockResolvedValue({
        ...command,
        payload: { isolationIntent: {} },
        state: "failed",
        transportState,
        result: null,
        lastError: {
          code: "PRECONDITION",
          details: { reason: "isolation_unavailable" },
          isolationRetirement: transportState === "not_sent"
            ? { ...proof, reason: "no_start" }
            : command.result.isolationRetirement,
        },
      });

      await expect(runFixture()).rejects.toMatchObject({
        code: "PRECONDITION",
        details: {
          reason: "isolation_unavailable",
          commandId: command.id,
        },
      });
      expect(mocks.waitWake).not.toHaveBeenCalled();
      expect(mocks.readRuntimeObjectContent).not.toHaveBeenCalled();
    },
  );

  it.each([
    { reason: "addressed_stop_before_workspace_delivery", transportState: "not_sent", proved: true },
    { reason: "isolation_unavailable", transportState: "reconciliation_required", proved: true },
    { reason: "isolation_unavailable", transportState: "acknowledged", proved: false },
  ])("leaves Stop or an unconfirmed refusal pending (%o)", async ({ reason, transportState, proved }) => {
    const command = protectedCommand();
    const { executionId: _executionId, ...proof } = command.result.isolationRetirement;

    mocks.getCommand.mockResolvedValue({
      ...command,
      payload: { isolationIntent: {} },
      state: "failed",
      transportState,
      result: null,
      lastError: {
        code: "PRECONDITION",
        details: { reason },
        isolationRetirement: proved ? { ...proof, reason: "no_start" } : { reason: "no_start" },
      },
    });

    await expect(runFixture()).rejects.toMatchObject({
      details: { reason: "flow_workload_continuation_pending" },
    });
    expect(mocks.readRuntimeObjectContent).not.toHaveBeenCalled();
  });

  it("preserves legacy status handling for a truncated zero exit", async () => {
    const command = succeededCommand();

    mocks.getCommand.mockResolvedValue({
      ...command,
      result: { ...command.result, outputState: "truncated", objects: [] },
    });

    await expect(runFixture()).resolves.toMatchObject({ ok: true, exitCode: 0 });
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
