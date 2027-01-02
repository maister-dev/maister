import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import pino from "pino";
import { expect, it, vi } from "vitest";

import { conversationEnforcementProfile } from "../../../runtime/conversation-session";
import { recordConversationMonitorExit } from "../conversation-scope";
import { createDurableDarwinScopeOwner } from "../isolation-darwin-bridge";
import { captureWorkspaceFileRoot } from "../workspace-file-root";
import { openHostState } from "../host-state";
import { workspaceIsolationKey } from "../isolation-store";
import { SessionRegistry } from "../registry";
import { reconcileRunSessionProcesses } from "../session-process-ownership";
import { spawnSession } from "../spawn";
import * as processGroups from "../workload-process-group";

import { directoryWorkspace, HANDLE } from "./_fixtures/workspace";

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

it("exits the private adapter gate with 125 on partial authorization at EOF", () => {
  const result = spawnSync(
    process.execPath,
    [
      "-e",
      `require("./native/maister-conversation-adapter.cjs")
      .receiveAuthorization().catch(() => process.exit(125))`,
    ],
    { input: '{"env":', timeout: 5_000 },
  );

  expect(result.stderr.toString()).toEqual("");
  expect(result.status).toBe(125);
});

function reserveSession(driver: "linux_bwrap" | "darwin_seatbelt") {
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
  const reservation = {
    ...proof,
    owner: {
      kind: "acp_session",
      commandId,
      runId,
      assignmentId,
      epoch: 1,
    },
    driver,
    authorityDigest: "d".repeat(64),
    workspace: { handle: workspaceId, generation: 1 },
    physical: { key: workspaceIsolationKey(process.cwd()), generation: 1 },
    nextRetryAt: at,
  } as const;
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
    reservation,
  );
  return {
    state,
    reservation,
    assignmentId,
    commandId,
    runId,
    proof,
    hostSessionId,
    executionId,
  };
}

it.each([
  { code: 137, signal: null, authorizationSent: false, phase: "retired" },
  { code: 137, signal: null, authorizationSent: true, phase: "held" },
  { code: 1, signal: null, authorizationSent: false, phase: "held" },
  { code: 0, signal: null, authorizationSent: false, phase: "held" },
  { code: null, signal: "SIGKILL", authorizationSent: false, phase: "held" },
] as const)(
  "fenced pre-registration monitor $code/$signal (authorization sent $authorizationSent) remains $phase",
  async ({ code, signal, authorizationSent, phase }) => {
    const { state, reservation, hostSessionId, runId, executionId } =
      reserveSession("linux_bwrap");

    try {
      const owner = createDurableDarwinScopeOwner(state, {
        reservation,
        hostSessionId,
        workspace: await captureWorkspaceFileRoot(process.cwd()),
        async assertCurrent() {},
      });

      state.setFence(runId, randomUUID(), 2);
      owner.lifecycle!.requestRetirement();
      expect(state.isolation.get(executionId)?.phase).toBe("retiring");
      const exit = () =>
        recordConversationMonitorExit({
          owner,
          scope: undefined,
          authorizationSent,
          code,
          signal,
        });

      if (phase === "held") expect(exit).toThrow();
      else expect(exit()).toEqual({ exitCode: 137, signal: null });
      expect(state.isolation.get(executionId)).toMatchObject({
        phase,
        retirement_kind: phase === "retired" ? "no_start" : null,
      });
    } finally {
      state.close();
    }
  },
);

it("retains a protected process without a live scope even if its stored process group is absent", async () => {
  const {
    state,
    assignmentId,
    commandId,
    runId,
    proof,
    hostSessionId,
    executionId,
  } = reserveSession("darwin_seatbelt");
  const registry = new SessionRegistry(pino({ level: "silent" }));
  const inspect = vi.spyOn(processGroups, "inspectProcessGroup");

  try {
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
