import type { SessionRecord } from "../types";

import { ChildProcess, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import pino from "pino";
import { expect, it, vi } from "vitest";

import { conversationEnforcementProfile } from "../../../runtime/conversation-session";
import { signalOwnedSessionProcess } from "../execution-fence";
import { openHostState } from "../host-state";
import { workspaceIsolationKey } from "../isolation-store";
import { SessionRegistry } from "../registry";
import { reconcileRunSessionProcesses } from "../session-process-ownership";
import { spawnSession } from "../spawn";
import * as processGroups from "../workload-process-group";
import { conversationAdapterEnvironment } from "../workspace-adapter-environment";

import { directoryWorkspace, HANDLE } from "./_fixtures/workspace";

it("IT-EDGE-PAC-02 sends only provider authority to a fresh private adapter home", () => {
  const home = mkdtempSync(join(tmpdir(), "conversation-home-"));

  try {
    const source = {
      HOME: "/ambient",
      CLAUDE_CONFIG_DIR: "/ambient/settings",
      OPENAI_API_KEY: "other",
      ANTHROPIC_API_KEY: "provider",
      ANTHROPIC_AUTH_TOKEN: "ambient",
      ANTHROPIC_BASE_URL: "https://invalid.example",
      HTTPS_PROXY: "ambient",
      SSH_AUTH_SOCK: "/ambient/socket",
      NODE_OPTIONS: "--invalid",
      PATH: "/ambient",
      MAISTER_SUPERVISOR_TOKEN: "private",
    };
    const observed = JSON.parse(
      execFileSync(
        process.execPath,
        ["-e", "console.log(JSON.stringify(process.env))"],
        {
          env: conversationAdapterEnvironment(home, source),
          encoding: "utf8",
        },
      ),
    );

    expect(observed).toMatchObject({
      HOME: home,
      CLAUDE_CONFIG_DIR: join(home, ".claude"),
      ANTHROPIC_API_KEY: "provider",
    });
    expect(Object.values(observed)).not.toContain("other");
    expect(JSON.stringify(observed)).not.toMatch(
      /ambient|invalid|private|SSH_AUTH_SOCK/u,
    );
    expect(() =>
      conversationAdapterEnvironment(home, {
        ANTHROPIC_AUTH_TOKEN: "fallback",
      }),
    ).toThrow(/provider/iu);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it("IT-EDGE-PAC-02 refuses a private launch without a qualified native owner before creating any files or starting a process", async () => {
  const runtimeRoot = mkdtempSync(join(tmpdir(), "conversation-spawn-"));

  try {
    await expect(
      spawnSession({
        sessionId: randomUUID(),
        request: {
          executionWorkspaceId: HANDLE,
          stepId: "conversation",
          purpose: "project_agent_conversation",
          agentKind: "code_delivery",
          reapOnEndTurn: true,
          executor: { agent: "claude", model: "test" },
          runner: {
            version: 1,
            runnerId: "claude",
            adapter: "claude",
            capabilityAgent: "claude",
            permissionPolicy: "default",
            model: "test",
            provider: { kind: "anthropic" },
          },
          enforcementProfile: conversationEnforcementProfile(),
        },
        createdBy: {
          commandId: randomUUID(),
          assignmentId: randomUUID(),
          assignmentEpoch: 1,
        },
        workspace: directoryWorkspace({
          runtimeRoot,
          cwd: runtimeRoot,
          runId: randomUUID(),
          stepId: "conversation",
        }),
        logger: pino({ level: "silent" }),
        binaryOverride: process.execPath,
        preArgs: ["-e", "process.exit(1)"],
      }),
    ).rejects.toMatchObject({ details: { reason: "isolation_unavailable" } });
    expect(readdirSync(runtimeRoot)).toEqual([]);
  } finally {
    rmSync(runtimeRoot, { recursive: true, force: true });
  }
});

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
