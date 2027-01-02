import type * as acp from "@agentclientprotocol/sdk/unstable";
import type { ImmutableObjectReference } from "../../../runtime/command-evidence";
import type { AcpConnection } from "../acp-connection";
import type { SteerAttempt } from "../acp-client";
import type { CommandOutcome } from "../command-receipts";
import type { RegistryEntry } from "../registry";
import type { RuntimeObjectPublicMetadata } from "../runtime-objects";
import type {
  CommandEnvelope,
  SendPromptRequest,
  SessionEvent,
  SteerAdapterOutcome,
  SteerBody,
} from "../types";
import type { WorkspaceFileRoots } from "../workspace-file-root";
import type { HttpApiContext } from "./context";
import type { ParsedCommand } from "./types";

import { conversationSafeLogFields } from "../private-log-fields";
import { dirname } from "node:path";

import { sendPromptOnConnection, steerOnConnection } from "../acp-client";
import { retainedOutputBudget } from "../bounded-acp-stream";
import { takeContextMountPreamble } from "../context-mounts";
import {
  requestOwnedSessionTermination,
  terminateSessionProcess,
  waitForChildExit,
} from "../execution-fence";
import { finishProgressTurn } from "../guardrail-progress";
import { HostRuntimeEventError } from "../host-state";
import { pendingPermissions } from "../pending-permissions";
import {
  contentBlockUriViolation,
  localFileReference,
} from "../prompt-confinement";
import {
  isWorkspaceFileBlock,
  resolvePromptRuntimeObjects,
} from "../prompt-runtime-objects";
import { SESSION_EVENT_CHANNEL } from "../registry";
import {
  isSupervisorError,
  parseGateChatHitlId,
  sessionSteeringSupported,
  SupervisorError,
} from "../types";
import { invalidFileRefError } from "../workspace-file-root";

import { assertSessionIsolationEffect } from "../session-isolation-authority";
import { throwIfFenced } from "./context";

// Check authority again after asynchronous file preparation and steering
// barriers. A released or superseded handle must not reach the adapter.
function workspaceFileRootsForTurn(
  ctx: HttpApiContext,
  entry: RegistryEntry,
  blocks: readonly unknown[] | undefined,
): WorkspaceFileRoots | undefined {
  if (!blocks?.some(isWorkspaceFileBlock)) return undefined;
  const ws = ctx.hostState.getWorkspace(entry.record.executionWorkspaceId);

  if (!ws?.fileRoots || ws.releasedAt || ws.runId !== entry.record.runId)
    throw invalidFileRefError();
  if (
    entry.record.workspaceGeneration !== undefined &&
    ctx.hostState.getWorkspaceExecutionState(ws.id)?.generation !==
      entry.record.workspaceGeneration
  )
    throw new SupervisorError("FENCED", "Workspace generation has changed", {
      details: { reason: "stale_workspace_generation" },
    });

  return ws.fileRoots;
}

// ADR-182 / ADR-245: the prompt and steer routes confine and resolve content
// blocks through one helper, so a steer can carry exactly what a prompt can.
// Any single bad block aborts the entire turn before ACP is ever invoked.
async function preparePromptContentBlocks(
  ctx: HttpApiContext,
  input: {
    entry: RegistryEntry;
    sessionId: string;
    commandId: string;
    fence: CommandEnvelope["fence"];
    blocks: readonly unknown[] | undefined;
    route: "prompt" | "steer";
  },
): Promise<acp.ContentBlock[] | undefined> {
  const { entry } = input;
  const isHostOwned = entry.record.workspaceOwnershipKind === "host_owned";
  const uriViolation = contentBlockUriViolation(input.blocks, {
    worktreePath: entry.record.worktreePath,
    repoPath: entry.record.repoPath,
    runDir: dirname(entry.record.logPath),
    confineRoot: entry.record.confineRoot,
    forbidCallerFileLinks: isHostOwned,
  });

  if (uriViolation) {
    ctx.logger.warn(
      conversationSafeLogFields(entry.record.purpose, { sessionId: input.sessionId, status: 409 }),
      `${input.route} route: content-block URI confinement violation`,
    );
    throw new SupervisorError(
      "PRECONDITION",
      "Prompt resource reference escapes the run sandbox",
      { details: { reason: "invalid_file_reference" } },
    );
  }

  const roots = workspaceFileRootsForTurn(ctx, entry, input.blocks);

  try {
    return await resolvePromptRuntimeObjects({
      blocks: input.blocks,
      resolver: ctx.runtimeObjects,
      promptImageSupported: entry.record.promptImageSupported,
      workspaceFileResolver: roots
        ? {
            resolveWorkspaceFileRef: async (block, index) => {
              const reference =
                block.type === "workspace_file_ref"
                  ? {
                      root: roots.workspace,
                      relativePath: block.relativePath,
                      ordinal: block.ordinal,
                    }
                  : {
                      ...localFileReference(block.uri, [
                        roots.workspace,
                        roots.repo,
                        entry.record.runFileRoot,
                      ]),
                      // Negotiated workspace ordinals occupy 0 through 29.
                      ordinal: 30 + index,
                    };
              const pinned = await ctx.turnWorkspaceViews.pinWorkspaceFileRef({
                runId: entry.record.runId,
                commandId: input.commandId,
                sessionId: input.sessionId,
                workspaceId: entry.record.executionWorkspaceId,
                workspaceGeneration: entry.record.workspaceGeneration ?? null,
                ...reference,
                name: block.name,
              });

              return { path: pinned.viewPath, name: pinned.name };
            },
          }
        : undefined,
      runId: entry.record.runId,
      assignmentId: input.fence.assignmentId,
      assignmentEpoch: input.fence.assignmentEpoch,
    });
  } catch (error) {
    await ctx.turnWorkspaceViews.releaseTurnViews(
      entry.record.runId,
      input.commandId,
    );
    if (roots) {
      const mapped = isSupervisorError(error)
        ? error
        : error instanceof HostRuntimeEventError &&
            error.reason === "runtime_storage_pressure"
          ? new SupervisorError(
              "EXECUTOR_UNAVAILABLE",
              "Turn resource storage is under pressure",
              {
                cause: error,
                details: { reason: "runtime_storage_pressure" },
              },
            )
          : new SupervisorError(
              "EXECUTOR_UNAVAILABLE",
              "Turn resource storage is unavailable",
              {
                cause: error,
                details: { reason: "runtime_storage_unavailable" },
              },
            );

      ctx.logger.warn(
        conversationSafeLogFields(entry.record.purpose, {
          sessionId: input.sessionId,
          commandId: input.commandId,
          reason: mapped.details?.reason ?? "runtime_storage_unavailable",
        }),
        "failed to prepare turn resources",
      );
      throw mapped;
    }
    throw error;
  }
}

// ADR-182 D-B6: a prompt is not written to the adapter while a steer named
// before it is unanswered, so a steer aimed at an earlier turn never lands in
// this one. A steer admitted after the prompt names this prompt itself. The
// wait is bounded by the steer timeout (EDGE-STR-06 is what lies past it).
async function awaitSteerBarrier(
  ctx: HttpApiContext,
  entry: RegistryEntry,
): Promise<void> {
  const barrier = entry.record.steerInFlight;

  if (!barrier) return;
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    await Promise.race([
      barrier,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ctx.steerTimeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function steerRefusal(
  ctx: HttpApiContext,
  args: {
    purpose: RegistryEntry["record"]["purpose"];
    sessionId: string;
    commandId: string;
    parentCommandId: string;
    reason: "steer_unsupported" | "steer_no_active_turn" | "steer_timeout";
    message: string;
    activePromptCommandId?: string | null;
    adapterOutcome?: SteerAdapterOutcome;
  },
): SupervisorError {
  ctx.logger.warn(
    conversationSafeLogFields(args.purpose, {
      sessionId: args.sessionId,
      commandId: args.commandId,
      parentCommandId: args.parentCommandId,
      reason: args.reason,
      adapterOutcome: args.adapterOutcome ?? null,
    }),
    "steer-refused",
  );

  return new SupervisorError("CONFLICT", args.message, {
    details: {
      reason: args.reason,
      parentCommandId: args.parentCommandId,
      ...(args.activePromptCommandId !== undefined
        ? { activePromptCommandId: args.activePromptCommandId }
        : {}),
      ...(args.adapterOutcome ? { adapterOutcome: args.adapterOutcome } : {}),
    },
  });
}

function isPromptActive(entry: RegistryEntry, commandId: string): boolean {
  return (
    entry.record.activePromptCommandId === commandId ||
    (entry.record.activePromptCommandIds?.has(commandId) ?? false)
  );
}

// ADR-182 D-B2: only the active OWNED prompt can be steered; the checks run
// before any ACP call and again, synchronously, right before it.
function assertSteerable(
  ctx: HttpApiContext,
  entry: RegistryEntry,
  sessionId: string,
  commandId: string,
  parentCommandId: string,
): void {
  if (
    entry.record.status !== "live" ||
    entry.child.exitCode !== null ||
    entry.child.signalCode !== null ||
    !entry.connection ||
    !entry.acpSessionId
  ) {
    throw new SupervisorError("PRECONDITION", "session not live");
  }
  if (!sessionSteeringSupported(entry.record)) {
    throw steerRefusal(ctx, {
      purpose: entry.record.purpose,
      sessionId,
      commandId,
      parentCommandId,
      reason: "steer_unsupported",
      message: "the session's adapter did not advertise steering",
    });
  }
  if (entry.record.cancelRequested || !isPromptActive(entry, parentCommandId)) {
    throw steerRefusal(ctx, {
      purpose: entry.record.purpose,
      sessionId,
      commandId,
      parentCommandId,
      reason: "steer_no_active_turn",
      message: "the parent prompt is not the session's running turn",
      activePromptCommandId: entry.record.activePromptCommandId ?? null,
    });
  }
}

// ADR-182 D-B5: `startedNewTurn` means the adapter found no running turn and
// started one nobody owns. Its cancel is sent (best effort — the adapter
// decides when the turn stops) before the refusal is written, and any
// permission it raised is released rather than leaked.
async function cancelUnownedTurn(
  ctx: HttpApiContext,
  args: {
    entry: RegistryEntry;
    sessionId: string;
    acpSessionId: string;
    commandId: string;
    parentCommandId: string;
  },
): Promise<void> {
  ctx.logger.warn(
    conversationSafeLogFields(args.entry.record.purpose, {
      sessionId: args.sessionId,
      commandId: args.commandId,
      parentCommandId: args.parentCommandId,
    }),
    "steer-started-unowned-turn",
  );
  try {
    await args.entry.connection?.cancel({ sessionId: args.acpSessionId });
  } catch (err) {
    ctx.logger.error(
      conversationSafeLogFields(args.entry.record.purpose, {
        sessionId: args.sessionId,
        commandId: args.commandId,
        err: err instanceof Error ? err.message : String(err),
      }),
      "steer-unowned-turn-cancel-failed",
    );
  }
  for (const requestId of pendingPermissions.requestIds(args.sessionId)) {
    pendingPermissions.cancel(args.sessionId, requestId, "steer-unowned-turn");
  }
}

export async function executeSteer(
  ctx: HttpApiContext,
  input: {
    entry: RegistryEntry;
    sessionId: string;
    parsed: ParsedCommand<SteerBody>;
  },
): Promise<CommandOutcome> {
  const { entry, sessionId, parsed } = input;
  const commandId = parsed.envelope.command.id;
  const { parentCommandId } = parsed.payload;
  const startedAt = Date.now();

  assertSteerable(ctx, entry, sessionId, commandId, parentCommandId);
  const contentBlocks = (await preparePromptContentBlocks(ctx, {
    entry,
    sessionId,
    commandId,
    fence: parsed.envelope.fence,
    blocks: parsed.payload.contentBlocks,
    route: "steer",
  })) as acp.ContentBlock[];

  let retainedByParent = false;
  let release: () => void = () => undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const previous = entry.record.steerInFlight;
  const barrier = previous
    ? Promise.all([previous, current]).then(() => undefined)
    : current;

  entry.record.steerInFlight = barrier;

  try {
    // Steers of one session reach the adapter one at a time: a steer that
    // makes the adapter start an unowned turn has that turn cancelled
    // before the next steer is checked, so none lands in it.
    if (previous) await previous;
    throwIfFenced(entry, parsed.envelope);
    assertSessionIsolationEffect(
      ctx.hostState,
      entry,
      parsed.envelope.payload.isolationBinding,
    );
    assertSteerable(ctx, entry, sessionId, commandId, parentCommandId);
    workspaceFileRootsForTurn(ctx, entry, parsed.payload.contentBlocks);
    const connection = entry.connection as AcpConnection;
    const acpSessionId = entry.acpSessionId as string;

    // One timeout budget per steer, waiting included, so the host still
    // answers before the manager's delivery timeout. A steer whose budget
    // went on the wait is refused without reaching the adapter.
    const remainingMs = ctx.steerTimeoutMs - (Date.now() - startedAt);
    const attempt: SteerAttempt =
      remainingMs > 0
        ? await steerOnConnection(
            connection,
            {
              adapter: entry.record.adapter,
              acpSessionId,
              contentBlocks,
              timeoutMs: remainingMs,
            },
            ctx.logger,
          )
        : { kind: "timeout" };

    throwIfFenced(entry, parsed.envelope);
    // Injection acknowledges delivery. The adapter can defer opening a
    // resource until the parent continues, including after a lost ACK.
    if (
      (attempt.kind === "injected" ||
        (attempt.kind === "timeout" && remainingMs > 0)) &&
      isPromptActive(entry, parentCommandId) &&
      parsed.payload.contentBlocks.some(isWorkspaceFileBlock)
    ) {
      (entry.record.injectedSteerViewIds ??= new Map()).set(
        commandId,
        parentCommandId,
      );
      retainedByParent = true;
    }
    if (attempt.kind === "injected") {
      const latencyMs = Date.now() - startedAt;

      ctx.logger.info(
        conversationSafeLogFields(entry.record.purpose, {
          sessionId,
          commandId,
          parentCommandId,
          promptBytes: Buffer.byteLength(
            JSON.stringify(parsed.payload.contentBlocks),
          ),
          latencyMs,
        }),
        "steer-injected",
      );

      return {
        status: 200,
        body: { outcome: "injected", parentCommandId, latencyMs },
      };
    }
    if (attempt.kind === "timeout") {
      ctx.logger.warn(
        conversationSafeLogFields(entry.record.purpose, { sessionId, commandId, parentCommandId }),
        "steer-timeout",
      );
      throw steerRefusal(ctx, {
        purpose: entry.record.purpose,
        sessionId,
        commandId,
        parentCommandId,
        reason: "steer_timeout",
        message: `the steer was not answered within ${ctx.steerTimeoutMs} ms`,
      });
    }
    if (attempt.adapterOutcome === "startedNewTurn") {
      await cancelUnownedTurn(ctx, {
        entry,
        sessionId,
        acpSessionId,
        commandId,
        parentCommandId,
      });
    }
    throw steerRefusal(ctx, {
      purpose: entry.record.purpose,
      sessionId,
      commandId,
      parentCommandId,
      reason: "steer_no_active_turn",
      message: `the adapter answered ${attempt.adapterOutcome} instead of injecting`,
      adapterOutcome: attempt.adapterOutcome,
    });
  } finally {
    release();
    if (entry.record.steerInFlight === barrier)
      delete entry.record.steerInFlight;
    if (!retainedByParent)
      await ctx.turnWorkspaceViews.releaseTurnViews(
        entry.record.runId,
        commandId,
      );
  }
}

// ADR-183 D7: a prompt the host's own pause bound interrupted names the
// park — the token `/input` already mints — so the manager parks instead of
// failing. Only this checkpoint: a route or permission-cap checkpoint has a
// manager owner already, and its rejection evidence is unchanged. The code
// stays ACP_PROTOCOL; a genuine output failure other than the interrupted
// turn's incomplete output keeps its own evidence.
function throwIfParkedByPressure(entry: RegistryEntry, error?: unknown): void {
  if (
    error !== undefined &&
    !(
      entry.checkpointTransportOpen &&
      entry.connection?.signal.aborted &&
      isSupervisorError(error) &&
      (error === entry.connection.signal.reason ||
        error.cause === entry.connection.signal.reason)
    )
  )
    return;
  if (
    !entry.intentionalShutdown ||
    entry.intentionalReason !== "checkpoint" ||
    entry.intentionalCause !== "outbox_pressure" ||
    (entry.record.outputFailure &&
      entry.record.outputFailure.details?.reason !==
        "required_output_incomplete")
  )
    return;
  throw new SupervisorError(
    "ACP_PROTOCOL",
    "the execution host checkpointed the session while the prompt ran",
    {
      details: { reason: "session_checkpointed", cause: "outbox_pressure" },
    },
  );
}

function throwIfProducerOutputFailed(
  entry: RegistryEntry,
  cause?: unknown,
): void {
  const failure = entry.record.outputFailure;

  if (failure)
    throw new SupervisorError(failure.code, failure.message, {
      details: failure.details,
      cause,
    });
}

function createGateChatCapture(
  entry: RegistryEntry,
  sessionId: string,
  stepId: string,
) {
  const chatHitlId = parseGateChatHitlId(stepId);
  let chatBuf = "";
  let detached = false;
  const chatBudget = retainedOutputBudget();
  const chatListener = (event: SessionEvent): void => {
    if (detached || event.type !== "session.update") return;
    const update = event.update as {
      sessionUpdate?: string;
      content?: { type?: string; text?: string };
    } | null;

    if (
      update?.sessionUpdate === "agent_message_chunk" &&
      update.content?.type === "text" &&
      typeof update.content.text === "string"
    ) {
      chatBudget.reserve(update.content.text.length * 2);
      chatBuf += update.content.text;
    }
  };

  if (chatHitlId) entry.emitter.on(SESSION_EVENT_CHANNEL, chatListener);

  return {
    detachListener: (): void => {
      if (detached) return;
      detached = true;
      if (chatHitlId) entry.emitter.off(SESSION_EVENT_CHANNEL, chatListener);
    },
    emitTurn: (): void => {
      if (!chatHitlId) return;
      entry.record.monotonicId += 1;
      entry.emitter.emit(SESSION_EVENT_CHANNEL, {
        type: "session.chat_turn",
        sessionId,
        monotonicId: entry.record.monotonicId,
        hitlRequestId: chatHitlId,
        role: "agent",
        body: chatBuf,
      } satisfies SessionEvent);
    },
    releaseBudget: (): void => {
      chatBuf = "";
      chatBudget.release();
    },
  };
}

async function settleInterruptedPromptTurn(
  ctx: HttpApiContext,
  entry: RegistryEntry,
  sessionId: string,
  envelope: CommandEnvelope,
  awaitingAcpResponse: boolean,
  error: unknown,
): Promise<never> {
  throwIfFenced(entry, envelope);
  throwIfParkedByPressure(entry, error);
  throwIfProducerOutputFailed(entry, error);
  if (
    isSupervisorError(error) &&
    error.code === "CHECKPOINT" &&
    error.details?.reason === "session_checkpointed"
  ) {
    // The command receipt follows the same durable terminal barrier as
    // an unexpected disconnect; application never races a missing exit.
    if (!(await waitForChildExit(entry, ctx.killGraceMs)))
      throw new SupervisorError(
        "EXECUTOR_UNAVAILABLE",
        "checkpointed prompt has no durable session terminal",
        { details: { reason: "required_output_incomplete" }, cause: error },
      );
    throwIfFenced(entry, envelope);
    throwIfProducerOutputFailed(entry, error);
    ctx.logger.info(
      conversationSafeLogFields(entry.record.purpose, {
        sessionId,
        commandId: envelope.command.id,
        ...error.details,
      }),
      "prompt interrupted by intentional checkpoint",
    );
    throw error;
  }
  // A closed ACP transport cannot carry another turn. Its method rejection
  // may arrive before Node publishes the child's exit; let the heartbeat
  // durably publish the crashed incarnation before this command's failed
  // receipt is written. Otherwise the web owner can apply an ordinary node
  // failure before the causal session.crashed event exists in the stream.
  if (
    awaitingAcpResponse &&
    entry.connection?.signal.aborted &&
    !entry.intentionalShutdown
  ) {
    if (entry.child.exitCode === null && entry.child.signalCode === null)
      requestOwnedSessionTermination(entry, "SIGKILL", ctx.logger);
    const terminalSettled = await waitForChildExit(entry, ctx.killGraceMs);

    // A terminal purge settles the bounded permission callbacks. Derive
    // the same precedence again from this causal barrier, not a timed tick.
    throwIfFenced(entry, envelope);
    throwIfParkedByPressure(entry, error);
    throwIfProducerOutputFailed(entry, error);
    if (!terminalSettled) {
      throw new SupervisorError(
        "EXECUTOR_UNAVAILABLE",
        "closed ACP transport has no durable session terminal",
        {
          details: { reason: "required_output_incomplete" },
          cause: error,
        },
      );
    }
    ctx.logger.warn(
      conversationSafeLogFields(entry.record.purpose, {
        sessionId,
        commandId: envelope.command.id,
        terminalStatus: entry.record.status,
      }),
      "closed-acp-prompt-terminal-settled",
    );
  }
  throw error;
}

async function sealPromptRuntimeOutputs(
  ctx: HttpApiContext,
  entry: RegistryEntry,
  sessionId: string,
  commandId: string,
) {
  const sealedRuntimeObjects: RuntimeObjectPublicMetadata[] = [];
  const reportAll = entry.record.sealMode === "report_all";
  const runtimeObjectOutcomes: Array<
    Awaited<ReturnType<typeof ctx.runtimeObjects.sealOutputRevision>>
  > = [];

  for (const objectId of entry.record.runtimeOutputObjectIds ?? []) {
    if (reportAll) {
      const latest = entry.record.runtimeOutputLatest?.get(objectId);
      const outcome = await ctx.runtimeObjects.sealOutputRevision({
        objectId,
        hostSessionId: sessionId,
        commandId,
        previousObjectId: latest?.objectId,
        previousSha256: latest?.sha256,
      });

      if (
        (outcome.status === "sealed" || outcome.status === "revision_sealed") &&
        outcome.metadata
      ) {
        const eventInput = ctx.runtimeEvents.runtimeObjectInput({
          runId: entry.record.runId,
          assignmentId: entry.record.assignmentId,
          assignmentEpoch: entry.record.assignmentEpoch,
          metadata: outcome.metadata,
          walletId: entry.record.createdByCommandId,
        });

        ctx.hostState.appendRuntimeEvent(
          outcome.status === "revision_sealed"
            ? {
                ...eventInput,
                draft: {
                  ...eventInput.draft,
                  payload: {
                    ...eventInput.draft.payload,
                    baseOutputObjectId: objectId,
                  },
                },
              }
            : eventInput,
        );
        if (outcome.metadata.sha256) {
          if (!entry.record.runtimeOutputLatest) {
            entry.record.runtimeOutputLatest = new Map();
          }
          entry.record.runtimeOutputLatest.set(objectId, {
            objectId: outcome.metadata.objectId,
            sha256: outcome.metadata.sha256,
          });
        }
        sealedRuntimeObjects.push(outcome.metadata);
      } else if (outcome.status === "already_sealed" && outcome.metadata) {
        sealedRuntimeObjects.push(outcome.metadata);
      }
      runtimeObjectOutcomes.push(outcome);
      continue;
    }

    const metadata = await ctx.runtimeObjects.sealOutput({
      objectId,
      hostSessionId: sessionId,
    });

    ctx.hostState.appendRuntimeEvent(
      ctx.runtimeEvents.runtimeObjectInput({
        runId: entry.record.runId,
        assignmentId: entry.record.assignmentId,
        assignmentEpoch: entry.record.assignmentEpoch,
        metadata,
        walletId: entry.record.createdByCommandId,
      }),
    );
    sealedRuntimeObjects.push(metadata);
  }

  return { reportAll, sealedRuntimeObjects, runtimeObjectOutcomes };
}

async function reapSessionOnEndTurnIfRequested(
  ctx: HttpApiContext,
  entry: RegistryEntry,
  stopReason: string,
): Promise<void> {
  const isConversation = entry.record.purpose === "project_agent_conversation";

  if (!entry.record.reapOnEndTurn || (!isConversation && stopReason !== "end_turn"))
    return;
  entry.intentionalShutdown = true;
  const refusal = requestOwnedSessionTermination(entry, "SIGTERM", ctx.logger);

  // Darwin may refuse a signal while the adapter is already exiting.
  // Accept the turn only after positively confirming that lifetime ended.
  if (
    refusal &&
    (await terminateSessionProcess(entry, ctx.killGraceMs, ctx.logger)) !==
      "confirmed"
  ) {
    throw refusal;
  }
}

export async function executePromptTurn(
  ctx: HttpApiContext,
  input: {
    entry: RegistryEntry;
    sessionId: string;
    parsed: ParsedCommand<SendPromptRequest>;
  },
): Promise<CommandOutcome> {
  const { entry, sessionId, parsed } = input;
  const body = parsed.payload;
  const isConversation = entry.record.purpose === "project_agent_conversation";

  if (
    entry.record.status !== "live" ||
    entry.child.exitCode !== null ||
    entry.child.signalCode !== null
  ) {
    throw new SupervisorError("PRECONDITION", "session not live");
  }
  if (!entry.connection || !entry.acpSessionId) {
    throw new SupervisorError("PRECONDITION", "session has no ACP connection");
  }
  if (isConversation) {
    if (
      entry.record.conversationPromptCommandId !== undefined &&
      entry.record.conversationPromptCommandId !== parsed.envelope.command.id
    ) {
      throw new SupervisorError(
        "PRECONDITION",
        "Conversation sessions accept only one prompt turn",
        { details: { reason: "invalid_request" } },
      );
    }
    if (body.contentBlocks && body.contentBlocks.length > 0) {
      throw new SupervisorError(
        "PRECONDITION",
        "Conversation prompts accept text only",
        { details: { reason: "invalid_request" } },
      );
    }
    if (body.readOnlyTurn === true) {
      throw new SupervisorError(
        "PRECONDITION",
        "Conversation sessions do not support readOnlyTurn",
        { details: { reason: "invalid_request" } },
      );
    }
    entry.record.conversationPromptCommandId = parsed.envelope.command.id;
  }
  const contentBlocks = await preparePromptContentBlocks(ctx, {
    entry,
    sessionId,
    commandId: parsed.envelope.command.id,
    fence: parsed.envelope.fence,
    blocks: body.contentBlocks,
    route: "prompt",
  });

  entry.record.stepId = body.stepId;
  (entry.record.activePromptCommandIds ??= new Set()).add(
    parsed.envelope.command.id,
  );
  entry.record.activePromptCommandId = parsed.envelope.command.id;
  if (body.nodeAttemptId) entry.record.nodeAttemptId = body.nodeAttemptId;
  else delete entry.record.nodeAttemptId;

  entry.record.readOnlyTurn = body.readOnlyTurn === true;
  const mountPreamble = takeContextMountPreamble(entry.record);
  const workspacePreamble = entry.record.workspacePackageInstructions;

  entry.record.workspacePackageInstructions = undefined;
  const preamble = [mountPreamble, workspacePreamble]
    .filter(Boolean)
    .join("\n\n");

  if (mountPreamble) {
    ctx.logger.info(
      conversationSafeLogFields(entry.record.purpose, {
        sessionId,
        mounts: entry.record.contextMounts?.map((mount) => mount.slug),
      }),
      "context-mount preamble prepended",
    );
  }

  let response: Awaited<ReturnType<typeof sendPromptOnConnection>>;
  let responseReference: ImmutableObjectReference | undefined;
  let awaitingAcpResponse = true;

  await awaitSteerBarrier(ctx, entry);
  const chatCapture = createGateChatCapture(entry, sessionId, body.stepId);

  try {
    throwIfFenced(entry, parsed.envelope);
    assertSessionIsolationEffect(
      ctx.hostState,
      entry,
      parsed.envelope.payload.isolationBinding,
    );
    if (!entry.record.cancelRequested)
      workspaceFileRootsForTurn(ctx, entry, body.contentBlocks);
    // A cancel during file preparation or the steering barrier reached
    // the adapter before this turn. Do not start work after that ACK.
    response = entry.record.cancelRequested
      ? { stopReason: "cancelled" }
      : await sendPromptOnConnection(
          entry.connection,
          {
            adapter: entry.record.adapter,
            purpose: entry.record.purpose,
            acpSessionId: entry.acpSessionId,
            stepId: body.stepId,
            prompt: body.prompt,
            contentBlocks,
            preamble: preamble || undefined,
            isUserCancel: () => entry.record.cancelRequested === true,
            checkpointStopReason: () =>
              entry.intentionalShutdown &&
              entry.intentionalReason === "checkpoint" &&
              entry.checkpointTransportOpen === true &&
              entry.intentionalCause !== "outbox_pressure" &&
              !entry.record.outputFailure
                ? (entry.record.hookHaltRule ?? "checkpoint")
                : undefined,
          },
          ctx.logger,
        );
    awaitingAcpResponse = false;
    if (isConversation && !entry.record.hookHalted) {
      entry.record.recordPromptUsage?.(response);
    }
    if (parsed.envelope.requestVersion === 2) {
      const accepted = ctx.hostState.getReceipt(parsed.envelope.command.id);

      if (!accepted?.requestDigest) {
        throw new SupervisorError(
          "ACP_PROTOCOL",
          "accepted command request digest is missing",
          { details: { reason: "required_output_incomplete" } },
        );
      }
      // Capture before the decoder releases this response continuation. Large
      // opaque metadata must not survive across asynchronous sealing work.
      responseReference = ctx.runtimeObjects.captureCommandResponse({
        ...parsed.envelope.fence,
        hostSessionId: sessionId,
        commandId: parsed.envelope.command.id,
        requestSha256: accepted.requestDigest,
        response,
        funding: {
          kind: "producer",
          walletId: entry.record.createdByCommandId,
        },
      });
      response = { stopReason: response.stopReason };
    }
  } catch (error) {
    // Detach before releasing so trailing chunks emitted during child-exit
    // settlement cannot reserve global retainedOutputBudget after release.
    chatCapture.detachListener();
    chatCapture.releaseBudget();

    return await settleInterruptedPromptTurn(
      ctx,
      entry,
      sessionId,
      parsed.envelope,
      awaitingAcpResponse,
      error,
    );
  } finally {
    entry.record.readOnlyTurn = false;
    if (entry.record.noProgressState)
      entry.record.noProgressState = finishProgressTurn(
        entry.record.noProgressState,
      );
    entry.record.cancelRequested = false;
    chatCapture.detachListener();
  }
  try {
    throwIfFenced(entry, parsed.envelope);
    // ADR-183: a turn the outbox-pressure bound parked was cut short, even
    // when the adapter answered before it died — it is never a success.
    throwIfParkedByPressure(entry);
    throwIfProducerOutputFailed(entry);
    if (isConversation && entry.record.hookHalted) {
      throw new SupervisorError(
        "ACP_PROTOCOL",
        "Conversation session halted by capability guard",
        {
          details: {
            reason: "required_output_incomplete",
            outputFailure: "producer_update_invalid",
          },
        },
      );
    }
    chatCapture.emitTurn();
  } finally {
    chatCapture.releaseBudget();
  }
  ctx.logger.info(
    conversationSafeLogFields(entry.record.purpose, {
      sessionId,
      stepId: body.stepId,
      stopReason: response.stopReason,
      readOnlyTurn: body.readOnlyTurn === true,
      commandId: parsed.envelope.command.id,
    }),
    "prompt-turn-completed",
  );
  const { reportAll, sealedRuntimeObjects, runtimeObjectOutcomes } =
    await sealPromptRuntimeOutputs(
      ctx,
      entry,
      sessionId,
      parsed.envelope.command.id,
    );

  await reapSessionOnEndTurnIfRequested(ctx, entry, response.stopReason);

  return {
    status: 200,
    ...(responseReference ? { responseReference } : {}),
    body: {
      stopReason: response.stopReason,
      ...(response._meta === undefined ? {} : { meta: response._meta }),
      ...(sealedRuntimeObjects.length > 0
        ? { runtimeObjects: sealedRuntimeObjects }
        : {}),
      ...(reportAll ? { runtimeObjectOutcomes } : {}),
    },
  };
}
