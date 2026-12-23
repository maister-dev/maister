import type * as acp from "@agentclientprotocol/sdk/unstable";
import type { FastifyReply } from "fastify";
import type { Logger } from "pino";
import type { ImmutableObjectReference } from "../../runtime/command-evidence";
import type { CommandOutcome, CommandReceipts } from "./command-receipts";
import type { HostState } from "./host-state";
import type {
  CommandRunner,
  ParsedCommand,
  SessionCommandEvent,
} from "./http-route-helpers";
import type { TurnWorkspaceViewStore } from "./prompt-confinement";
import type { RegistryEntry, SessionRegistry } from "./registry";
import type { RuntimeEventPublisher } from "./runtime-event-publisher";
import type {
  RuntimeObjectPublicMetadata,
  RuntimeObjectRegistry,
} from "./runtime-objects";
import type { WorkspaceFileRoots } from "./workspace-file-root";

import { dirname } from "node:path";

import { sendPromptOnConnection } from "./acp-client";
import { retainedOutputBudget } from "./bounded-acp-stream";
import { REPLAYED_HEADER } from "./command-receipts";
import { takeContextMountPreamble } from "./context-mounts";
import {
  applyFence,
  requestOwnedSessionTermination,
  terminateSessionProcess,
  waitForChildExit,
} from "./execution-fence";
import { finishProgressTurn } from "./guardrail-progress";
import { HostRuntimeEventError } from "./host-runtime-errors";
import {
  commandStatus,
  createCommandEvent,
  emitCommandEvent,
  receiptAdmission,
  throwIfFenced,
} from "./http-route-helpers";
import { createSessionSteerExecutor } from "./http-session-steer";
import {
  contentBlockUriViolation,
  localFileReference,
} from "./prompt-confinement";
import {
  isWorkspaceFileBlock,
  resolvePromptRuntimeObjects,
} from "./prompt-runtime-objects";
import { SESSION_EVENT_CHANNEL } from "./registry";
import { assertSessionIsolationEffect } from "./session-isolation-authority";
import {
  type CommandEnvelope,
  isSupervisorError,
  parseGateChatHitlId,
  type SendPromptRequest,
  type SessionEvent,
  SupervisorError,
  type SupervisorErrorBody,
} from "./types";
import { invalidFileRefError } from "./workspace-file-root";

export function createSessionTurnExecutor(deps: {
  hostState: HostState;
  registry: SessionRegistry;
  receipts: CommandReceipts;
  runtimeObjects: RuntimeObjectRegistry;
  runtimeEvents: RuntimeEventPublisher;
  turnWorkspaceViews: TurnWorkspaceViewStore;
  runner: CommandRunner;
  killGraceMs: number;
  steerTimeoutMs: number;
  fenceLog: Logger;
  logger: Logger;
}) {
  const {
    hostState,
    registry,
    receipts,
    runtimeObjects,
    runtimeEvents,
    turnWorkspaceViews,
    runner,
    killGraceMs,
    steerTimeoutMs,
    fenceLog,
    logger,
  } = deps;

  async function runAsyncPromptCommand(args: {
    reply: FastifyReply;
    parsed: ParsedCommand<unknown>;
    entry: RegistryEntry;
    execute: () => Promise<CommandOutcome>;
  }): Promise<void> {
    const { reply, parsed, entry } = args;
    const envelope = parsed.envelope;

    if (!receipts.isTerminalReplay(envelope, entry.record.sessionId))
      assertSessionIsolationEffect(
        hostState,
        entry,
        envelope.payload.isolationBinding,
      );
    const commandEvents = new Map<
      "accepted" | "completed" | "rejected",
      SessionCommandEvent
    >();

    applyFence({
      state: hostState,
      fence: envelope.fence,
      expectedRunId: entry.record.runId,
      logger: fenceLog,
    });
    await runner.requirePriorEpochRetirement(envelope);

    const otherActiveIds = new Set(entry.record.activePromptCommandIds);

    if (entry.record.activePromptCommandId) {
      otherActiveIds.add(entry.record.activePromptCommandId);
    }
    otherActiveIds.delete(envelope.command.id);
    if (
      otherActiveIds.size > 0 &&
      (envelope.requestVersion === 2 ||
        [...otherActiveIds].some(
          (id) => receipts.lookup(id)?.requestVersion === 2,
        )) &&
      !receipts.lookup(envelope.command.id)
    ) {
      throw new SupervisorError(
        "PRECONDITION",
        "session already has an active prompt",
        {
          details: { reason: "command_in_progress" },
        },
      );
    }
    let promptViewsCleaned = false;
    const cleanupPromptCommand = (): void => {
      if (promptViewsCleaned) return;
      promptViewsCleaned = true;
      entry.record.activePromptCommandIds?.delete(envelope.command.id);
      if (entry.record.activePromptCommandId === envelope.command.id) {
        const latest = entry.record.activePromptCommandIds
          ? [...entry.record.activePromptCommandIds].at(-1)
          : undefined;

        if (latest) entry.record.activePromptCommandId = latest;
        else delete entry.record.activePromptCommandId;
      }
      if (entry.record.activePromptCommandIds?.size === 0) {
        delete entry.record.activePromptCommandIds;
      }
      const injected = entry.record.injectedSteerViewIds;

      for (const [steerId, parentId] of injected ?? []) {
        if (parentId !== envelope.command.id) continue;
        injected?.delete(steerId);
        void turnWorkspaceViews.releaseTurnViews(entry.record.runId, steerId);
      }
      void turnWorkspaceViews.releaseTurnViews(
        entry.record.runId,
        envelope.command.id,
      );
    };
    const outcome = await receipts.executeAsync({
      admission: receiptAdmission("session.prompt", {}),
      envelope,
      hostSessionId: entry.record.sessionId,
      persistReceipt: (transition) => {
        const persist = (): void => {
          const status = commandStatus(transition.outcome);
          let receiptBody = transition.outcome.body;

          if (
            envelope.requestVersion === 2 &&
            transition.phase === "completed" &&
            status === "succeeded"
          ) {
            const accepted = hostState.getReceipt(envelope.command.id);
            const response = transition.outcome.responseReference;

            if (
              !accepted?.acceptedSequence ||
              !accepted.requestDigest ||
              !response
            ) {
              throw new SupervisorError(
                "ACP_PROTOCOL",
                "command output evidence is incomplete",
                {
                  details: { reason: "required_output_incomplete" },
                },
              );
            }
            const position = hostState.nextRuntimeEventPosition();
            const manifest = {
              schema: "maister.command-output.v2" as const,
              commandId: envelope.command.id,
              ...envelope.fence,
              hostSessionId: entry.record.sessionId,
              requestSha256: accepted.requestDigest,
              streamId: position.streamId,
              acceptedSequence: accepted.acceptedSequence,
              terminalSequence: position.sequence,
              response,
            };
            const output = runtimeObjects.captureCommandOutput({
              manifest,
              funding: {
                kind: "wallet",
                walletId: entry.record.createdByCommandId,
              },
            });

            receiptBody = {
              ...(receiptBody as Record<string, unknown>),
              output: {
                ...output,
                commandId: envelope.command.id,
                hostSessionId: entry.record.sessionId,
                acceptedSequence: accepted.acceptedSequence,
                terminalSequence: position.sequence,
              },
            };
          }
          const event = createCommandEvent(entry, {
            type: "session.command",
            commandId: envelope.command.id,
            kind: "session.prompt",
            phase: transition.phase === "accepted" ? "accepted" : "completed",
            ...(transition.phase === "accepted"
              ? {}
              : status === "succeeded"
                ? {
                    status,
                    result: (receiptBody ?? {}) as Record<string, unknown>,
                  }
                : {
                    status,
                    error: transition.outcome.body as SupervisorErrorBody,
                  }),
          });

          hostState.putReceiptWithRuntimeEvent(
            { ...transition.row, body: receiptBody },
            runtimeEvents.commandReceiptEventInput(entry.record, event, {
              ...transition.row,
              body: receiptBody,
            }),
            transition.admission,
          );
          commandEvents.set(transition.phase, event);
        };

        persist();
      },
      afterReceipt: (transition) => {
        const event = commandEvents.get(transition.phase);

        if (!event) {
          throw new Error(
            `canonical command event was not persisted for ${envelope.command.id}`,
          );
        }
        if (transition.phase === "accepted") {
          entry.record.cancelRequested = false;
          (entry.record.activePromptCommandIds ??= new Set()).add(
            envelope.command.id,
          );
          entry.record.activePromptCommandId = envelope.command.id;
          emitCommandEvent(registry, entry, event, true);

          return;
        }
        emitCommandEvent(registry, entry, event, true);
      },
      onFinally: cleanupPromptCommand,
      run: async () => {
        try {
          return await args.execute();
        } finally {
          if (
            entry.record.outputTeardownStarted ||
            entry.child.exitCode !== null ||
            entry.child.signalCode !== null
          ) {
            await entry.record.outputDrained;
          }
        }
      },
    });

    if (outcome.replayed) reply.header(REPLAYED_HEADER, "true");
    reply.status(outcome.status).send(outcome.body);
  }

  function workspaceFileRootsForTurn(
    entry: RegistryEntry,
    blocks: readonly unknown[] | undefined,
  ): WorkspaceFileRoots | undefined {
    if (!blocks?.some(isWorkspaceFileBlock)) return undefined;
    const ws = hostState.getWorkspace(entry.record.executionWorkspaceId);

    if (!ws?.fileRoots || ws.releasedAt || ws.runId !== entry.record.runId)
      throw invalidFileRefError();
    if (
      entry.record.workspaceGeneration !== undefined &&
      hostState.getWorkspaceExecutionState(ws.id)?.generation !==
        entry.record.workspaceGeneration
    )
      throw new SupervisorError("FENCED", "Workspace generation has changed", {
        details: { reason: "stale_workspace_generation" },
      });

    return ws.fileRoots;
  }

  async function preparePromptContentBlocks(input: {
    entry: RegistryEntry;
    sessionId: string;
    commandId: string;
    fence: CommandEnvelope["fence"];
    blocks: readonly unknown[] | undefined;
    route: "prompt" | "steer";
  }): Promise<acp.ContentBlock[] | undefined> {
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
      logger.warn(
        { sessionId: input.sessionId, status: 409 },
        `${input.route} route: content-block URI confinement violation`,
      );
      throw new SupervisorError(
        "PRECONDITION",
        "Prompt resource reference escapes the run sandbox",
        { details: { reason: "invalid_file_reference" } },
      );
    }

    const roots = workspaceFileRootsForTurn(entry, input.blocks);

    try {
      return await resolvePromptRuntimeObjects({
        blocks: input.blocks,
        resolver: runtimeObjects,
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
                const pinned = await turnWorkspaceViews.pinWorkspaceFileRef({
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
      await turnWorkspaceViews.releaseTurnViews(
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

        logger.warn(
          {
            sessionId: input.sessionId,
            commandId: input.commandId,
            reason: mapped.details?.reason ?? "runtime_storage_unavailable",
          },
          "failed to prepare turn resources",
        );
        throw mapped;
      }
      throw error;
    }
  }

  async function awaitSteerBarrier(entry: RegistryEntry): Promise<void> {
    const barrier = entry.record.steerInFlight;

    if (!barrier) return;
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      await Promise.race([
        barrier,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, steerTimeoutMs);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const executeSteer = createSessionSteerExecutor({
    hostState,
    turnWorkspaceViews,
    steerTimeoutMs,
    logger,
    workspaceFileRootsForTurn,
    preparePromptContentBlocks,
  });

  function throwIfParkedByPressure(
    entry: RegistryEntry,
    error?: unknown,
  ): void {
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

  async function executePromptTurn(input: {
    entry: RegistryEntry;
    sessionId: string;
    parsed: ParsedCommand<SendPromptRequest>;
  }): Promise<CommandOutcome> {
    const { entry, sessionId, parsed } = input;
    const body = parsed.payload;

    if (
      entry.record.status !== "live" ||
      entry.child.exitCode !== null ||
      entry.child.signalCode !== null
    ) {
      throw new SupervisorError("PRECONDITION", "session not live");
    }
    if (!entry.connection || !entry.acpSessionId) {
      throw new SupervisorError(
        "PRECONDITION",
        "session has no ACP connection",
      );
    }
    const contentBlocks = await preparePromptContentBlocks({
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

    const chatHitlId = parseGateChatHitlId(body.stepId);
    let chatBuf = "";
    const chatBudget = retainedOutputBudget();
    const chatListener = (event: SessionEvent): void => {
      if (event.type !== "session.update") return;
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
    entry.record.readOnlyTurn = body.readOnlyTurn === true;
    const mountPreamble = takeContextMountPreamble(entry.record);
    const workspacePreamble = entry.record.workspacePackageInstructions;

    entry.record.workspacePackageInstructions = undefined;
    const preamble = [mountPreamble, workspacePreamble]
      .filter(Boolean)
      .join("\n\n");

    if (mountPreamble) {
      logger.info(
        {
          sessionId,
          mounts: entry.record.contextMounts?.map((mount) => mount.slug),
        },
        "context-mount preamble prepended",
      );
    }

    let response: Awaited<ReturnType<typeof sendPromptOnConnection>>;
    let responseReference: ImmutableObjectReference | undefined;
    let awaitingAcpResponse = true;

    await awaitSteerBarrier(entry);
    try {
      throwIfFenced(entry, parsed.envelope);
      assertSessionIsolationEffect(
        hostState,
        entry,
        parsed.envelope.payload.isolationBinding,
      );
      if (!entry.record.cancelRequested)
        workspaceFileRootsForTurn(entry, body.contentBlocks);
      response = entry.record.cancelRequested
        ? { stopReason: "cancelled" }
        : await sendPromptOnConnection(
            entry.connection,
            {
              adapter: entry.record.adapter,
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
            logger,
          );
      awaitingAcpResponse = false;
      if (parsed.envelope.requestVersion === 2) {
        const accepted = hostState.getReceipt(parsed.envelope.command.id);

        if (!accepted?.requestDigest) {
          throw new SupervisorError(
            "ACP_PROTOCOL",
            "accepted command request digest is missing",
            {
              details: { reason: "required_output_incomplete" },
            },
          );
        }
        responseReference = runtimeObjects.captureCommandResponse({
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
      chatBudget.release();
      throwIfFenced(entry, parsed.envelope);
      throwIfParkedByPressure(entry, error);
      throwIfProducerOutputFailed(entry, error);
      if (
        isSupervisorError(error) &&
        error.code === "CHECKPOINT" &&
        error.details?.reason === "session_checkpointed"
      ) {
        if (!(await waitForChildExit(entry, killGraceMs)))
          throw new SupervisorError(
            "EXECUTOR_UNAVAILABLE",
            "checkpointed prompt has no durable session terminal",
            { details: { reason: "required_output_incomplete" }, cause: error },
          );
        throwIfFenced(entry, parsed.envelope);
        throwIfProducerOutputFailed(entry, error);
        logger.info(
          {
            sessionId,
            commandId: parsed.envelope.command.id,
            ...error.details,
          },
          "prompt interrupted by intentional checkpoint",
        );
        throw error;
      }
      if (
        awaitingAcpResponse &&
        entry.connection?.signal.aborted &&
        !entry.intentionalShutdown
      ) {
        if (entry.child.exitCode === null && entry.child.signalCode === null)
          requestOwnedSessionTermination(entry, "SIGKILL", logger);
        const terminalSettled = await waitForChildExit(entry, killGraceMs);

        throwIfFenced(entry, parsed.envelope);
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
        logger.warn(
          {
            sessionId,
            commandId: parsed.envelope.command.id,
            terminalStatus: entry.record.status,
          },
          "closed-acp-prompt-terminal-settled",
        );
      }
      throw error;
    } finally {
      entry.record.readOnlyTurn = false;
      if (entry.record.noProgressState)
        entry.record.noProgressState = finishProgressTurn(
          entry.record.noProgressState,
        );
      entry.record.cancelRequested = false;
      if (chatHitlId) entry.emitter.off(SESSION_EVENT_CHANNEL, chatListener);
    }
    try {
      throwIfFenced(entry, parsed.envelope);
      throwIfParkedByPressure(entry);
      throwIfProducerOutputFailed(entry);
      if (chatHitlId) {
        entry.record.monotonicId += 1;
        entry.emitter.emit(SESSION_EVENT_CHANNEL, {
          type: "session.chat_turn",
          sessionId,
          monotonicId: entry.record.monotonicId,
          hitlRequestId: chatHitlId,
          role: "agent",
          body: chatBuf,
        } satisfies SessionEvent);
      }
    } finally {
      chatBuf = "";
      chatBudget.release();
    }
    logger.info(
      {
        sessionId,
        stepId: body.stepId,
        stopReason: response.stopReason,
        readOnlyTurn: body.readOnlyTurn === true,
        commandId: parsed.envelope.command.id,
      },
      "prompt-turn-completed",
    );
    const sealedRuntimeObjects: RuntimeObjectPublicMetadata[] = [];
    const reportAll = entry.record.sealMode === "report_all";
    const runtimeObjectOutcomes: Array<Record<string, unknown>> = [];

    for (const objectId of entry.record.runtimeOutputObjectIds ?? []) {
      if (reportAll) {
        const latest = entry.record.runtimeOutputLatest?.get(objectId);
        const outcome = await runtimeObjects.sealOutputRevision({
          objectId,
          hostSessionId: sessionId,
          commandId: parsed.envelope.command.id,
          previousObjectId: latest?.objectId,
          previousSha256: latest?.sha256,
        });

        if (
          (outcome.status === "sealed" ||
            outcome.status === "revision_sealed") &&
          outcome.metadata
        ) {
          const eventInput = runtimeEvents.runtimeObjectInput({
            runId: entry.record.runId,
            assignmentId: entry.record.assignmentId,
            assignmentEpoch: entry.record.assignmentEpoch,
            metadata: outcome.metadata,
            walletId: entry.record.createdByCommandId,
          });

          hostState.appendRuntimeEvent(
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
        runtimeObjectOutcomes.push(
          outcome as unknown as Record<string, unknown>,
        );
        continue;
      }

      const metadata = await runtimeObjects.sealOutput({
        objectId,
        hostSessionId: sessionId,
      });

      hostState.appendRuntimeEvent(
        runtimeEvents.runtimeObjectInput({
          runId: entry.record.runId,
          assignmentId: entry.record.assignmentId,
          assignmentEpoch: entry.record.assignmentEpoch,
          metadata,
          walletId: entry.record.createdByCommandId,
        }),
      );
      sealedRuntimeObjects.push(metadata);
    }
    if (entry.record.reapOnEndTurn && response.stopReason === "end_turn") {
      entry.intentionalShutdown = true;
      const refusal = requestOwnedSessionTermination(entry, "SIGTERM", logger);

      if (
        refusal &&
        (await terminateSessionProcess(entry, killGraceMs, logger)) !==
          "confirmed"
      )
        throw refusal;
    }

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

  return {
    runAsyncPromptCommand,
    executeSteer,
    executePromptTurn,
  };
}
