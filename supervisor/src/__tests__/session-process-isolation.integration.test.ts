import type { SessionRecord } from "../types";

import { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";

import pino from "pino";
import { expect, it, vi } from "vitest";

import { signalOwnedSessionProcess } from "../execution-fence";
import { openHostState } from "../host-state";
import { workspaceIsolationKey } from "../isolation-store";
import { SessionRegistry } from "../registry";
import { reconcileRunSessionProcesses } from "../session-process-ownership";
import * as processGroups from "../workload-process-group";

it("retains a protected process without a live scope even if its stored process group is absent", async () => {
  const state = openHostState({ inMemory: true });
  const runId = "run-retained-native-owner";
  const assignmentId = randomUUID();
  const commandId = randomUUID();
  const executionId = randomUUID();
  const hostSessionId = randomUUID();
  const workspaceId = `ws_${"a".repeat(32)}`;
  const at = new Date().toISOString();
  const proof = {
    executionId,
    capabilityDigest: "a".repeat(64),
    policyDigest: "b".repeat(64),
    requestDigest: "c".repeat(64),
  };
  const registry = new SessionRegistry(pino({ level: "silent" }));
  const inspect = vi.spyOn(processGroups, "inspectProcessGroup");

  try {
    state.setFence(runId, assignmentId, 1);
    state.insertWorkspace({
      id: workspaceId,
      runId,
      projectSlug: "fixture",
      kind: "directory",
      path: process.cwd(),
      realPath: process.cwd(),
      repoPath: null,
      runDir: process.cwd(),
      adoptedAt: at,
      releasedAt: null,
      contextMounts: null,
    });
    state.putReceipt(
      {
        commandId,
        runId,
        assignmentId,
        epoch: 1,
        kind: "session.create",
        hostKey: state.hostKey,
        hostSessionId: null,
        requestDigest: proof.requestDigest,
        eventId: null,
        phase: "accepted",
        httpStatus: 202,
        body: { commandId, state: "accepted" },
        receivedAt: at,
        completedAt: null,
      },
      { kind: "producer", outputBindingCount: 0 },
      {
        ...proof,
        owner: {
          kind: "acp_session",
          commandId,
          runId,
          assignmentId,
          epoch: 1,
        },
        driver: "darwin_seatbelt",
        authorityDigest: "d".repeat(64),
        workspace: { handle: workspaceId, generation: 1 },
        physical: { key: workspaceIsolationKey(process.cwd()), generation: 1 },
        nextRetryAt: at,
      },
    );
    state.registerSessionProcess({
      commandId,
      runId,
      assignmentId,
      epoch: 1,
      hostSessionId,
      processGroup: 2_147_483_647,
      isolation: {
        ...proof,
        witness: {
          driver: "darwin_seatbelt",
          scopeKey: "12345",
          monitorPid: 123,
        },
      },
    });

    await expect(
      reconcileRunSessionProcesses(state, registry, runId),
    ).rejects.toMatchObject({
      details: {
        reason: "session_process_owner_unconfirmed",
        sessionId: hostSessionId,
      },
    });
    expect(inspect).not.toHaveBeenCalled();
    expect(state.sessionProcessesForRun(runId)[0]?.phase).toBe("registered");
    expect(state.isolation.get(executionId)?.phase).toBe("registered");
  } finally {
    inspect.mockRestore();
    state.close();
  }
});

it("refuses a bare Node signal for a protected record missing its native handle", () => {
  const child = new ChildProcess();
  const kill = vi.spyOn(child, "kill");
  const record: SessionRecord = {
    sessionId: randomUUID(),
    runId: "run-missing-native-handle",
    assignmentId: randomUUID(),
    assignmentEpoch: 1,
    createdByCommandId: randomUUID(),
    executionWorkspaceId: `ws_${"a".repeat(32)}`,
    workspaceGeneration: 1,
    isolationExpiresAt: new Date().toISOString(),
    adapter: "codex",
    sessionName: "default",
    projectSlug: "fixture",
    stepId: "step",
    status: "live",
    pid: 42,
    startedAt: new Date().toISOString(),
    logPath: "",
    worktreePath: "",
    monotonicId: 0,
  };

  expect(() => signalOwnedSessionProcess({ child, record }, "SIGTERM")).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({
        reason: "session_process_owner_unconfirmed",
        sessionId: record.sessionId,
      }),
    }),
  );
  expect(kill).not.toHaveBeenCalled();
});
