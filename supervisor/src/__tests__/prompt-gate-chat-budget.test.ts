import type { ChildProcess } from "node:child_process";

import { EventEmitter } from "node:events";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { outputBufferStats } from "../bounded-acp-stream";
import { pendingPermissions } from "../pending-permissions";
import { SESSION_EVENT_CHANNEL } from "../registry";
import { GATE_CHAT_STEP_PREFIX, type SessionEvent } from "../types";

import {
  bootHost,
  cleanupRuntimeRoot,
  completePrompt,
  envelope,
  fenceFor,
  type BootedHost,
} from "./_fixtures/boot-host";

let booted: BootedHost | null = null;

beforeEach(() => {
  booted = null;
});

afterEach(async () => {
  if (booted) {
    for (const entry of booted.registry.list()) {
      pendingPermissions.purgeSession(entry.sessionId);
    }
    await booted.stop();
    await cleanupRuntimeRoot(booted.runtimeRoot);
    booted = null;
  }
});

describe("gate-chat interrupted prompt output budget accounting", () => {
  it("detaches the gate-chat listener before waiting for child exit so trailing chunks cannot leak retainedOutputBudget", async () => {
    booted = await bootHost({ killGraceMs: 500 });
    const sessionId = "00000000-0000-4000-8000-000000000091";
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

    let promptStarted = false;
    let trailingChunkEmitted = false;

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
      },
      child,
      emitter,
      {
        acpSessionId: "acp-gate-chat-1",
        connection: {
          signal: abortController.signal,
          prompt: async () => {
            promptStarted = true;
            emitter.emit(SESSION_EVENT_CHANNEL, {
              type: "session.update",
              sessionId,
              monotonicId: 2,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "partial reply before checkpoint" },
              },
            } satisfies SessionEvent);
            const liveEntry = booted!.registry.get(sessionId)!;

            liveEntry.intentionalShutdown = true;
            liveEntry.intentionalReason = "checkpoint";
            liveEntry.checkpointTransportOpen = true;
            const abortReason = new Error("checkpoint-aborted");

            abortController.abort(abortReason);
            throw abortReason;
          },
        } as never,
      },
    );

    // Deterministically inject a trailing agent_message_chunk while
    // settleInterruptedPromptTurn is awaiting waitForChildExit(entry, ...).
    child.on("newListener", (eventName: string | symbol) => {
      if (eventName !== "exit") return;
      queueMicrotask(() => {
        trailingChunkEmitted = true;
        emitter.emit(SESSION_EVENT_CHANNEL, {
          type: "session.update",
          sessionId,
          monotonicId: 3,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "x".repeat(4096) },
          },
        } satisfies SessionEvent);
        (child as unknown as { exitCode: number | null }).exitCode = 0;
        child.emit("exit", 0, null);
      });
    });

    const baselineReservedBytes = outputBufferStats().reservedBytes;
    const cmd = envelope("session.prompt", fenceFor(booted, runId), {
      stepId: `${GATE_CHAT_STEP_PREFIX}hitl-budget-1`,
      prompt: "Clarify plan",
    });

    const res = await completePrompt(booted, sessionId, cmd);

    expect(promptStarted).toBe(true);
    expect(trailingChunkEmitted).toBe(true);
    expect(res.body).toMatchObject({
      code: "CHECKPOINT",
      details: { reason: "session_checkpointed" },
    });
    expect(outputBufferStats().reservedBytes).toBe(baselineReservedBytes);
  });
});
