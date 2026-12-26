import type { ChildProcess } from "node:child_process";

import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  HostKeyConflictError,
  HostRuntimeEventError,
  openHostState,
} from "../host-state";
import { pendingPermissions } from "../pending-permissions";

import {
  bootHost,
  cleanupRuntimeRoot,
  completePrompt,
  envelope,
  fenceFor,
  type BootedHost,
} from "./_fixtures/boot-host";

const tempDirs: string[] = [];
let booted: BootedHost | null = null;

afterEach(async () => {
  if (booted) {
    for (const entry of booted.registry.list()) {
      pendingPermissions.purgeSession(entry.sessionId);
    }
    await booted.stop();
    await cleanupRuntimeRoot(booted.runtimeRoot);
    booted = null;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;

    rmSync(dir, { recursive: true, force: true });
  }
});

describe("host-state and async prompt error-handling fixes", () => {
  it("failRuntimeObject on unknown id throws stream_corrupt without poisoning runtimeStorageAvailable", () => {
    const state = openHostState({ inMemory: true });

    try {
      let caught: unknown;

      try {
        state.failRuntimeObject("missing-object-id", "missing");
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(HostRuntimeEventError);
      expect((caught as HostRuntimeEventError).reason).toBe("stream_corrupt");
      expect(state.runtimeStorageAvailable()).toBe(true);
    } finally {
      state.close();
    }
  });

  it("insertWorkspaceWait routes through storage.write and refuses writes when runtimeStorageAvailable is false", () => {
    const state = openHostState({ inMemory: true });

    try {
      state.reportRuntimeStorageFailure(
        new HostRuntimeEventError(
          "runtime_storage_unavailable",
          "simulated disk full",
        ),
      );
      expect(state.runtimeStorageAvailable()).toBe(false);

      expect(() =>
        state.insertWorkspaceWait({
          waitId: "wait-1",
          workspaceId: "ws-1",
          runId: "run-1",
          assignmentId: "assign-1",
          generation: 1,
          headSha: "a".repeat(40),
        }),
      ).toThrowError(HostRuntimeEventError);
    } finally {
      state.close();
    }
  });

  it("openHostState closes SQLite handle on mid-startup pinnedKey conflict so stateDir can be reopened cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "maister-host-state-close-"));

    tempDirs.push(dir);
    const first = openHostState({ stateDir: dir });
    const realKey = first.hostKey;

    first.close();

    const closeSpy = vi.spyOn(DatabaseSync.prototype, "close");

    try {
      expect(() =>
        openHostState({ stateDir: dir, pinnedKey: "wrong-pinned-key" }),
      ).toThrow(HostKeyConflictError);

      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      closeSpy.mockRestore();
    }

    // Reopening immediately with the real key succeeds without stale lock issues.
    const reopened = openHostState({ stateDir: dir, pinnedKey: realKey });

    expect(reopened.hostKey).toBe(realKey);
    reopened.close();
  });

  it("closes SQLite when startup inventory fails after identity and audits succeed", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "maister-host-inventory-"));
    const objectRoot = join(stateDir, "runtime-objects");

    tempDirs.push(stateDir);
    writeFileSync(objectRoot, "");
    const closeSpy = vi.spyOn(DatabaseSync.prototype, "close");

    try {
      expect(() => openHostState({ stateDir })).toThrow(
        expect.objectContaining({
          reason: "runtime_storage_unavailable",
          cause: expect.objectContaining({
            message: "runtime inventory root is not a private directory",
          }),
        }),
      );
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      closeSpy.mockRestore();
    }
    unlinkSync(objectRoot);
    openHostState({ stateDir }).close();
  });

  it("runAsyncPromptCommand translates HostRuntimeEventError to EXECUTOR_UNAVAILABLE (503) instead of generic ACP_PROTOCOL", async () => {
    booted = await bootHost({ killGraceMs: 500 });
    const sessionId = "00000000-0000-4000-8000-000000000099";
    const runId = `run-${sessionId}`;
    const assignmentId = "6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d";
    const createdByCommandId = "2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f";

    booted.hostState.reserveProducerReceipt(
      {
        commandId: createdByCommandId,
        runId,
        kind: "session.create",
        assignmentId,
        epoch: 1,
        hostSessionId: sessionId,
        requestDigest: null,
        eventId: null,
        phase: "accepted",
        httpStatus: 202,
        body: {},
        receivedAt: new Date().toISOString(),
        completedAt: null,
      },
      0,
    );

    const child = Object.assign(new EventEmitter(), {
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: () => true,
    }) as unknown as ChildProcess;
    const emitter = new EventEmitter();
    const abortController = new AbortController();

    booted.registry.register(
      {
        sessionId,
        adapter: "claude",
        runId,
        projectSlug: "demo",
        stepId: "step-1",
        sessionName: "default",
        status: "live",
        pid: 1,
        startedAt: new Date().toISOString(),
        logPath: join(booted.runtimeRoot, "log"),
        worktreePath: join(booted.runtimeRoot, "wt"),
        executionWorkspaceId: "ws_5f3a8a2b7e344f6d9d2c1d4e5f6a7b8c",
        assignmentId,
        assignmentEpoch: 1,
        createdByCommandId,
        monotonicId: 1,
        runtimeOutputObjectIds: ["obj-1"],
      },
      child,
      emitter,
      {
        acpSessionId: "acp-prompt-err-1",
        connection: {
          signal: abortController.signal,
          prompt: async () => ({ stopReason: "end_turn" }),
        } as never,
      },
    );

    vi.spyOn(booted.hostState, "getRuntimeObject").mockImplementationOnce(
      () => {
        throw new HostRuntimeEventError(
          "runtime_storage_pressure",
          "outbox storage pressure during prompt",
        );
      },
    );

    const cmd = envelope("session.prompt", fenceFor(booted, runId), {
      stepId: "step-1",
      prompt: "hello",
    });

    const res = await completePrompt(booted, sessionId, cmd);

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "runtime_storage_pressure" },
    });
  });
});
