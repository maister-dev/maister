import type { ChildProcess } from "node:child_process";

import { EventEmitter } from "node:events";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { outputBufferStats } from "../bounded-acp-stream";
import { pendingPermissions } from "../pending-permissions";
import { SESSION_EVENT_CHANNEL } from "../registry";
import {
  GATE_CHAT_STEP_PREFIX,
  SupervisorError,
  type SessionEvent,
} from "../types";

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

async function setupGateChatSession(args: {
  sessionId: string;
  onPrompt: (ctx: {
    host: BootedHost;
    sessionId: string;
    emitter: EventEmitter;
    abortController: AbortController;
  }) => Promise<unknown>;
}) {
  booted = await bootHost({ killGraceMs: 500 });
  const runId = `run-${args.sessionId}`;
  const assignmentId = "6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d";
  const createdByCommandId = "2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f";

  booted.hostState.reserveProducerReceipt(
    {
      commandId: createdByCommandId,
      runId,
      kind: "session.create",
      assignmentId,
      epoch: 1,
      hostSessionId: args.sessionId,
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
      sessionId: args.sessionId,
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
        prompt: () =>
          args.onPrompt({
            host: booted!,
            sessionId: args.sessionId,
            emitter,
            abortController,
          }),
      } as never,
    },
  );

  return { host: booted, runId, child, emitter, abortController };
}

describe("gate-chat interrupted prompt output budget accounting", () => {
  it("detaches the gate-chat listener before waiting for child exit on checkpoint so trailing chunks cannot leak retainedOutputBudget", async () => {
    let promptStarted = false;
    let trailingChunkEmitted = false;
    const sessionId = "00000000-0000-4000-8000-000000000091";
    const { host, runId, child, emitter } = await setupGateChatSession({
      sessionId,
      onPrompt: async ({ host: h, emitter: em, abortController }) => {
        promptStarted = true;
        em.emit(SESSION_EVENT_CHANNEL, {
          type: "session.update",
          sessionId,
          monotonicId: 2,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "partial reply before checkpoint" },
          },
        } satisfies SessionEvent);
        const liveEntry = h.registry.get(sessionId)!;

        liveEntry.intentionalShutdown = true;
        liveEntry.intentionalReason = "checkpoint";
        liveEntry.checkpointTransportOpen = true;
        const abortReason = new Error("checkpoint-aborted");

        abortController.abort(abortReason);
        throw abortReason;
      },
    });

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
    const baselineListeners = emitter.listenerCount(SESSION_EVENT_CHANNEL);
    const cmd = envelope("session.prompt", fenceFor(host, runId), {
      stepId: `${GATE_CHAT_STEP_PREFIX}hitl-budget-1`,
      prompt: "Clarify plan",
    });

    const res = await completePrompt(host, sessionId, cmd);

    expect(promptStarted).toBe(true);
    expect(trailingChunkEmitted).toBe(true);
    expect(res.body).toMatchObject({
      code: "CHECKPOINT",
      details: { reason: "session_checkpointed" },
    });
    expect(outputBufferStats().reservedBytes).toBe(baselineReservedBytes);
    expect(emitter.listenerCount(SESSION_EVENT_CHANNEL)).toBe(
      baselineListeners,
    );
  });

  it("emits session.chat_turn, detaches listener, and releases budget on normal completion", async () => {
    const sessionId = "00000000-0000-4000-8000-000000000092";
    const chatTurns: SessionEvent[] = [];
    const { host, runId, emitter } = await setupGateChatSession({
      sessionId,
      onPrompt: async ({ emitter: em }) => {
        em.emit(SESSION_EVENT_CHANNEL, {
          type: "session.update",
          sessionId,
          monotonicId: 2,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "hello " },
          },
        } satisfies SessionEvent);
        em.emit(SESSION_EVENT_CHANNEL, {
          type: "session.update",
          sessionId,
          monotonicId: 3,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "world" },
          },
        } satisfies SessionEvent);

        return { stopReason: "end_turn" };
      },
    });

    const observer = (event: SessionEvent) => {
      if (event.type === "session.chat_turn") chatTurns.push(event);
    };

    emitter.on(SESSION_EVENT_CHANNEL, observer);

    const baselineReservedBytes = outputBufferStats().reservedBytes;
    const baselineListeners = emitter.listenerCount(SESSION_EVENT_CHANNEL);
    const cmd = envelope("session.prompt", fenceFor(host, runId), {
      stepId: `${GATE_CHAT_STEP_PREFIX}hitl-budget-2`,
      prompt: "Clarify plan",
    });

    const res = await completePrompt(host, sessionId, cmd);

    expect(res.status).toBe(200);
    expect(chatTurns).toEqual([
      expect.objectContaining({
        type: "session.chat_turn",
        hitlRequestId: "hitl-budget-2",
        role: "agent",
        body: "hello world",
      }),
    ]);
    expect(outputBufferStats().reservedBytes).toBe(baselineReservedBytes);
    expect(emitter.listenerCount(SESSION_EVENT_CHANNEL)).toBe(
      baselineListeners,
    );
  });

  it("detaches listener and releases budget on non-intentional transport exit with trailing chunks", async () => {
    let trailingChunkEmitted = false;
    const sessionId = "00000000-0000-4000-8000-000000000093";
    const { host, runId, child, emitter } = await setupGateChatSession({
      sessionId,
      onPrompt: async ({ emitter: em, abortController }) => {
        em.emit(SESSION_EVENT_CHANNEL, {
          type: "session.update",
          sessionId,
          monotonicId: 2,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "partial before crash" },
          },
        } satisfies SessionEvent);
        const disconnectErr = new SupervisorError(
          "ACP_PROTOCOL",
          "unexpected adapter disconnect",
        );

        abortController.abort(disconnectErr);
        throw disconnectErr;
      },
    });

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
            content: { type: "text", text: "y".repeat(4096) },
          },
        } satisfies SessionEvent);
        (child as unknown as { exitCode: number | null }).exitCode = 1;
        child.emit("exit", 1, null);
      });
    });

    const baselineReservedBytes = outputBufferStats().reservedBytes;
    const baselineListeners = emitter.listenerCount(SESSION_EVENT_CHANNEL);
    const cmd = envelope("session.prompt", fenceFor(host, runId), {
      stepId: `${GATE_CHAT_STEP_PREFIX}hitl-budget-3`,
      prompt: "Clarify plan",
    });

    const res = await completePrompt(host, sessionId, cmd);

    expect(trailingChunkEmitted).toBe(true);
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ code: "ACP_PROTOCOL" });
    expect(outputBufferStats().reservedBytes).toBe(baselineReservedBytes);
    expect(emitter.listenerCount(SESSION_EVENT_CHANNEL)).toBe(
      baselineListeners,
    );
  });

  it("releases budget and detaches listener when gate-chat chunks exceed producer_retained_limit", async () => {
    const sessionId = "00000000-0000-4000-8000-000000000094";
    const { host, runId, child, emitter } = await setupGateChatSession({
      sessionId,
      onPrompt: async ({ emitter: em }) => {
        // Reserve 1 MiB first, then overflow the 2 MiB per-turn cap.
        em.emit(SESSION_EVENT_CHANNEL, {
          type: "session.update",
          sessionId,
          monotonicId: 2,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "a".repeat(524_288) },
          },
        } satisfies SessionEvent);
        em.emit(SESSION_EVENT_CHANNEL, {
          type: "session.update",
          sessionId,
          monotonicId: 3,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "b".repeat(524_289) },
          },
        } satisfies SessionEvent);

        return { stopReason: "end_turn" };
      },
    });

    child.on("newListener", (eventName: string | symbol) => {
      if (eventName !== "exit") return;
      queueMicrotask(() => {
        (child as unknown as { exitCode: number | null }).exitCode = 0;
        child.emit("exit", 0, null);
      });
    });

    const baselineReservedBytes = outputBufferStats().reservedBytes;
    const baselineListeners = emitter.listenerCount(SESSION_EVENT_CHANNEL);
    const cmd = envelope("session.prompt", fenceFor(host, runId), {
      stepId: `${GATE_CHAT_STEP_PREFIX}hitl-budget-4`,
      prompt: "Clarify plan",
    });

    const res = await completePrompt(host, sessionId, cmd);

    expect(res.body).toMatchObject({
      code: "ACP_PROTOCOL",
      details: {
        reason: "required_output_incomplete",
        outputFailure: "producer_retained_limit",
      },
    });
    expect(outputBufferStats().reservedBytes).toBe(baselineReservedBytes);
    expect(emitter.listenerCount(SESSION_EVENT_CHANNEL)).toBe(
      baselineListeners,
    );
  });
});
