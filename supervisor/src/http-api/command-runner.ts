import type { FastifyReply } from "fastify";
import type { ZodType } from "zod";
import type {
  CommandOutcome,
  ExecutedCommand,
  ReceiptTransition,
} from "../command-receipts";
import type {
  AppendRuntimeEventInput,
  HostRuntimeObjectRow,
  HostState,
} from "../host-state";
import type { OfflineIsolationDriver } from "../offline-session-launch";
import type { ReceiptAdmission } from "../outbox-budget";
import type { RegistryEntry } from "../registry";
import type {
  CommandEnvelope,
  CommandKind,
  SupervisorErrorBody,
} from "../types";
import type { HttpApiContext } from "./context";
import type {
  ParsedCommand,
  SessionCommandEvent,
  SessionCommandKind,
} from "./types";

import { REPLAYED_HEADER } from "../command-receipts";
import { applyFence, evictLowerEpochSessions } from "../execution-fence";
import { HostRuntimeEventError } from "../host-state";
import { SESSION_EVENT_CHANNEL } from "../registry";
import { assertSessionIsolationEffect } from "../session-isolation-authority";
import { reconcileRunSessionProcesses } from "../session-process-ownership";
import {
  CommandEnvelopeSchema,
  isEnvelopedBody,
  StartSessionRequestSchema,
  SupervisorError,
} from "../types";

import { runtimeEventSupervisorError } from "./context";
import { isSessionCommandKind } from "./types";

// ADR-183 D-D1: the one admission table. Soft (unACKed) pressure refuses
// `new_work` and `producer`, the hard budget refuses `resolve` too, and
// nothing refuses a `teardown` — whatever the session record's liveness. A
// session teardown names its producer wallet; the store credits it only while
// that wallet is open.
function receiptAdmission(
  kind: CommandKind,
  context: { payload?: unknown; entry?: RegistryEntry },
): ReceiptAdmission {
  switch (kind) {
    case "session.create":
      return {
        kind: "producer",
        outputBindingCount:
          StartSessionRequestSchema.parse(context.payload).outputObjects
            ?.length ?? 0,
      };
    case "session.prompt":
    case "workspace.adopt":
    case "workspace.prepare":
    case "workspace.materialize":
    case "workspace.integrity.capture":
    case "workspace.integrity.advance":
    case "workspace.run":
    case "workspace.checkpoint":
    case "workspace.restore":
    case "workspace.sync":
    case "workspace.publish":
    case "workspace.preserve":
    case "workspace.publication":
    case "runtime_object.reserve":
    case "runtime_object.upload":
    case "mcp.prepare":
    case "stand.dispatch":
      return { kind: "new_work" };
    case "session.input":
    case "session.steer":
    case "workspace.observe_head":
    case "workspace.integrity.verify":
      return { kind: "resolve" };
    case "session.cancel":
    case "session.checkpoint":
    case "session.delete":
      return {
        kind: "teardown",
        walletId: context.entry?.record.createdByCommandId,
      };
    case "workspace.release":
    case "workspace.cancel":
    case "runtime_object.delete":
      return { kind: "teardown" };
  }
}

// ADR-166 D4/D10 (strict): every host-bound command is a `CommandEnvelope`
// whose `payload` is the route's body. A bare body is refused by name
// (`missing_envelope`) before anything else is read; `guard` lets a route
// refuse a payload shape by name too (the create route's `legacy_field`).
export function parseCommandBody<T>(
  body: unknown,
  kind: CommandKind,
  payloadSchema: ZodType<T, unknown>,
  options: {
    route: string;
    offlineIsolation?: OfflineIsolationDriver;
    guard?: (payload: unknown) => void;
  },
): ParsedCommand<T> {
  if (!isEnvelopedBody(body)) {
    throw new SupervisorError(
      "PRECONDITION",
      `${options.route} requires a command envelope`,
      { details: { reason: "missing_envelope" } },
    );
  }

  const envelope = CommandEnvelopeSchema.parse(body);

  if (envelope.command.kind !== kind) {
    throw new SupervisorError(
      "PRECONDITION",
      `command.kind ${envelope.command.kind} does not match route kind ${kind}`,
    );
  }

  // Discovery alone cannot authorize dispatch. The driver is host-owned.
  const protectedCreate =
    kind === "session.create" &&
    options.offlineIsolation &&
    Object.hasOwn(envelope.payload, "isolationIntent");
  const followUp =
    kind === "session.prompt" ||
    kind === "session.input" ||
    kind === "session.steer" ||
    kind === "session.checkpoint";

  if (
    (!protectedCreate && Object.hasOwn(envelope.payload, "isolationIntent")) ||
    (!followUp && Object.hasOwn(envelope.payload, "isolationBinding"))
  )
    throw new SupervisorError(
      "PRECONDITION",
      "The requested workload isolation is unavailable",
      { details: { reason: "isolation_unavailable" } },
    );
  options.guard?.(envelope.payload);

  if (protectedCreate) {
    const payload = { ...envelope.payload };

    delete payload.isolationIntent;

    return { envelope, payload: payloadSchema.parse(payload) };
  }
  // The original envelope, including the binding, owns the request digest.
  if (followUp && Object.hasOwn(envelope.payload, "isolationBinding")) {
    const payload = { ...envelope.payload };

    delete payload.isolationBinding;

    return { envelope, payload: payloadSchema.parse(payload) };
  }

  return { envelope, payload: payloadSchema.parse(envelope.payload) };
}

// ADR-166 D5: the durable completion signal that is NOT the long-lived HTTP
// response. The host outbox records post-terminal completion independently
// of the ACP session's lifecycle.
function createCommandEvent(
  entry: RegistryEntry,
  event: Omit<SessionCommandEvent, "sessionId" | "monotonicId">,
): SessionCommandEvent {
  entry.record.monotonicId += 1;

  return {
    ...event,
    sessionId: entry.record.sessionId,
    monotonicId: entry.record.monotonicId,
  };
}

export function emitCommandEvent(
  ctx: HttpApiContext,
  entry: RegistryEntry,
  event: SessionCommandEvent,
  canonicallyPersisted: boolean,
): void {
  if (canonicallyPersisted) {
    ctx.registry.emitCanonicallyPersisted(entry.record.sessionId, event);
  } else {
    entry.emitter.emit(SESSION_EVENT_CHANNEL, event);
  }
}

export function commandStatus(
  outcome: CommandOutcome,
): "succeeded" | "failed" | "fenced" {
  if (outcome.status < 400) return "succeeded";

  const body = outcome.body as SupervisorErrorBody | null;

  return body?.code === "FENCED" ? "fenced" : "failed";
}

function buildSessionCommandEvent(args: {
  entry: RegistryEntry;
  commandId: string;
  kind: SessionCommandKind;
  transition: ReceiptTransition;
  resultBody?: unknown;
}): SessionCommandEvent {
  const { entry, commandId, kind, transition } = args;
  const status = commandStatus(transition.outcome);
  const result = args.resultBody ?? transition.outcome.body;

  return createCommandEvent(entry, {
    type: "session.command",
    commandId,
    kind,
    phase: transition.phase === "accepted" ? "accepted" : "completed",
    ...(transition.phase === "accepted"
      ? {}
      : status === "succeeded"
        ? {
            status,
            result: (result ?? {}) as Record<string, unknown>,
          }
        : {
            status,
            error: transition.outcome.body as SupervisorErrorBody,
          }),
  });
}

function persistCommandReceipt(
  hostState: HostState,
  transition: ReceiptTransition,
  event: AppendRuntimeEventInput | null,
): void {
  if (event) {
    hostState.putReceiptWithRuntimeEvent(
      transition.row,
      event,
      transition.admission,
    );
  } else {
    hostState.putReceipt(transition.row, transition.admission);
  }
}

export function sendCommandOutcome(
  reply: FastifyReply,
  outcome: ExecutedCommand,
): void {
  if (outcome.replayed) reply.header(REPLAYED_HEADER, "true");

  if (outcome.status === 204) {
    reply.status(204).send();

    return;
  }

  reply.status(outcome.status).send(outcome.body);
}

// ADR-166 D6 handler order for every enveloped route: parse → fence (persist
// the high-water) → receipt lookup / in-flight join → execute → write
// receipt → respond (+ `session.command` events). The lower-epoch eviction
// a fence advance triggers runs INSIDE the in-flight execution, so a
// concurrent duplicate of the same command id joins the eviction instead of
// executing beside it (E-EH-04).
/** Terminal receipts only replay evidence; every potentially executable command must first retire older owners. */
export async function requirePriorEpochRetirement(
  ctx: HttpApiContext,
  envelope: CommandEnvelope,
): Promise<void> {
  const previous = ctx.receipts.lookup(envelope.command.id);

  if (previous && previous.phase !== "accepted") return;
  await requirePriorEpochRetirementForFence(ctx, envelope.fence);
}

export async function requirePriorEpochRetirementForFence(
  ctx: HttpApiContext,
  fence: CommandEnvelope["fence"],
): Promise<void> {
  await evictLowerEpochSessions({
    registry: ctx.registry,
    runId: fence.runId,
    epoch: fence.assignmentEpoch,
    killGraceMs: ctx.killGraceMs,
    logger: ctx.fenceLog,
    pendingCreates: ctx.pendingProtectedCreates.values(),
  });
  await reconcileRunSessionProcesses(ctx.hostState, ctx.registry, fence.runId);
}

export async function runCommand(
  ctx: HttpApiContext,
  args: {
    reply: FastifyReply;
    parsed: ParsedCommand<unknown>;
    kind: CommandKind;
    expectedRunId?: string;
    entry?: RegistryEntry;
    runtimeEvent?: (transition: {
      phase: "accepted" | "completed" | "rejected";
      outcome: CommandOutcome;
    }) => AppendRuntimeEventInput | null;
    execute: () => Promise<CommandOutcome>;
  },
): Promise<void> {
  const { reply, parsed, kind, entry } = args;
  const envelope = parsed.envelope;
  const sessionKind = isSessionCommandKind(kind) ? kind : null;
  // Reject mismatched terminal replays before advancing run_fences.
  const terminalReplay = ctx.receipts.isTerminalReplay(
    envelope,
    entry?.record.sessionId,
  );

  if (
    entry &&
    (kind === "session.input" || kind === "session.steer") &&
    !terminalReplay
  )
    assertSessionIsolationEffect(
      ctx.hostState,
      entry,
      envelope.payload.isolationBinding,
    );

  const admission = receiptAdmission(kind, {
    payload: parsed.payload,
    entry,
  });
  const commandEvents = new Map<
    "accepted" | "completed" | "rejected",
    SessionCommandEvent
  >();

  applyFence({
    state: ctx.hostState,
    fence: envelope.fence,
    expectedRunId: args.expectedRunId,
    logger: ctx.fenceLog,
  });
  await requirePriorEpochRetirement(ctx, envelope);

  if (
    entry &&
    kind === "session.checkpoint" &&
    !ctx.receipts.isTerminalReplay(envelope, entry.record.sessionId)
  )
    assertSessionIsolationEffect(
      ctx.hostState,
      entry,
      envelope.payload.isolationBinding,
      { checkpoint: true },
    );

  const outcome = await ctx.receipts.execute({
    envelope,
    hostSessionId: entry?.record.sessionId,
    persistReceipt: args.runtimeEvent
      ? (transition) => {
          const event = args.runtimeEvent!(transition);

          persistCommandReceipt(ctx.hostState, transition, event);
        }
      : entry && sessionKind
        ? (transition) => {
            const event = buildSessionCommandEvent({
              entry,
              commandId: envelope.command.id,
              kind: sessionKind,
              transition,
            });

            persistCommandReceipt(
              ctx.hostState,
              transition,
              ctx.runtimeEvents.sessionEventInput(entry.record, event),
            );
            commandEvents.set(transition.phase, event);
          }
        : undefined,
    afterReceipt:
      entry && sessionKind
        ? (transition) => {
            const event = commandEvents.get(transition.phase);

            if (!event) {
              throw new Error(
                `canonical command event was not persisted for ${envelope.command.id}`,
              );
            }
            emitCommandEvent(ctx, entry, event, true);
          }
        : undefined,
    admission,
    run: async () => {
      try {
        return await args.execute();
      } catch (error) {
        if (error instanceof HostRuntimeEventError)
          throw runtimeEventSupervisorError(error);
        throw error;
      }
    },
  });

  sendCommandOutcome(reply, outcome);
}

export async function runRestartableUploadCommand(
  ctx: HttpApiContext,
  args: {
    reply: FastifyReply;
    parsed: ParsedCommand<unknown>;
    expectedRunId: string;
    runtimeEvent: (transition: {
      phase: "accepted" | "completed" | "rejected";
      outcome: CommandOutcome;
    }) => AppendRuntimeEventInput | null;
    execute: () => Promise<CommandOutcome>;
  },
): Promise<void> {
  const { envelope } = args.parsed;
  const objectId =
    envelope.payload &&
    typeof envelope.payload === "object" &&
    "objectId" in envelope.payload
      ? String(envelope.payload.objectId)
      : undefined;

  if (!ctx.receipts.isTerminalReplay(envelope, objectId)) {
    applyFence({
      state: ctx.hostState,
      fence: envelope.fence,
      expectedRunId: args.expectedRunId,
      logger: ctx.fenceLog,
    });
    await requirePriorEpochRetirement(ctx, envelope);
  }

  const outcome = await ctx.receipts.executeRestartableUpload({
    admission: receiptAdmission("runtime_object.upload", {}),
    envelope,
    hostSessionId: objectId,
    persistReceipt: (transition) => {
      const event = args.runtimeEvent(transition);

      persistCommandReceipt(ctx.hostState, transition, event);
    },
    run: async () => {
      return args.execute();
    },
  });

  sendCommandOutcome(args.reply, outcome);
}

export function assertRuntimeObjectDeleteHostKey(
  hostState: HostState,
  envelope: CommandEnvelope,
): void {
  if (envelope.fence.hostKey !== hostState.hostKey) {
    throw new SupervisorError(
      "PRECONDITION",
      "runtime object deletion names a different execution host",
      { details: { reason: "host_mismatch", runId: envelope.fence.runId } },
    );
  }
}

function assertRuntimeObjectDeleteFence(
  hostState: HostState,
  object: HostRuntimeObjectRow,
  envelope: CommandEnvelope,
): void {
  assertRuntimeObjectDeleteHostKey(hostState, envelope);
  const fence = envelope.fence;

  if (fence.runId !== object.runId) {
    throw new SupervisorError(
      "PRECONDITION",
      "runtime object deletion names a different run",
      { details: { reason: "run_mismatch", runId: fence.runId } },
    );
  }
  if (
    fence.assignmentId !== object.assignmentId ||
    fence.assignmentEpoch !== object.assignmentEpoch
  ) {
    throw new SupervisorError(
      "FENCED",
      "runtime object deletion does not match the object's immutable assignment",
      { details: { reason: "assignment_fenced", runId: fence.runId } },
    );
  }
}

export async function runRuntimeObjectDeleteCommand(
  ctx: HttpApiContext,
  args: {
    reply: FastifyReply;
    parsed: ParsedCommand<unknown>;
    objectId: string;
    object: HostRuntimeObjectRow | null;
    runtimeEvent: (transition: {
      phase: "accepted" | "completed" | "rejected";
      outcome: CommandOutcome;
    }) => AppendRuntimeEventInput | null;
    execute: () => Promise<CommandOutcome>;
  },
): Promise<void> {
  if (args.object) {
    assertRuntimeObjectDeleteFence(
      ctx.hostState,
      args.object,
      args.parsed.envelope,
    );
  } else {
    assertRuntimeObjectDeleteHostKey(ctx.hostState, args.parsed.envelope);
  }
  const outcome = await ctx.receipts.execute({
    admission: receiptAdmission("runtime_object.delete", {}),
    envelope: args.parsed.envelope,
    hostSessionId: args.object?.id ?? args.objectId,
    persistReceipt: (transition) => {
      const event = args.runtimeEvent(transition);

      persistCommandReceipt(ctx.hostState, transition, event);
    },
    run: args.execute,
  });

  sendCommandOutcome(args.reply, outcome);
}

function cleanupPromptCommand(
  ctx: HttpApiContext,
  entry: RegistryEntry,
  commandId: string,
): void {
  entry.record.activePromptCommandIds?.delete(commandId);
  if (entry.record.activePromptCommandId === commandId) {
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
    if (parentId !== commandId) continue;
    injected?.delete(steerId);
    void ctx.turnWorkspaceViews.releaseTurnViews(entry.record.runId, steerId);
  }
  void ctx.turnWorkspaceViews.releaseTurnViews(entry.record.runId, commandId);
}

function captureCommandOutputV2Receipt(
  ctx: HttpApiContext,
  entry: RegistryEntry,
  envelope: CommandEnvelope,
  transition: ReceiptTransition,
): unknown {
  const status = commandStatus(transition.outcome);

  if (
    envelope.requestVersion !== 2 ||
    transition.phase !== "completed" ||
    status !== "succeeded"
  ) {
    return transition.outcome.body;
  }

  const accepted = ctx.hostState.getReceipt(envelope.command.id);
  const response = transition.outcome.responseReference;

  if (!accepted?.acceptedSequence || !accepted.requestDigest || !response) {
    throw new SupervisorError(
      "ACP_PROTOCOL",
      "command output evidence is incomplete",
      { details: { reason: "required_output_incomplete" } },
    );
  }
  const position = ctx.hostState.nextRuntimeEventPosition();
  const output = ctx.runtimeObjects.captureCommandOutput({
    manifest: {
      schema: "maister.command-output.v2" as const,
      commandId: envelope.command.id,
      ...envelope.fence,
      hostSessionId: entry.record.sessionId,
      requestSha256: accepted.requestDigest,
      streamId: position.streamId,
      acceptedSequence: accepted.acceptedSequence,
      terminalSequence: position.sequence,
      response,
    },
    funding: {
      kind: "wallet",
      walletId: entry.record.createdByCommandId,
    },
  });

  return {
    ...(transition.outcome.body as Record<string, unknown>),
    output: {
      ...output,
      commandId: envelope.command.id,
      hostSessionId: entry.record.sessionId,
      acceptedSequence: accepted.acceptedSequence,
      terminalSequence: position.sequence,
    },
  };
}

export async function runAsyncPromptCommand(
  ctx: HttpApiContext,
  args: {
    reply: FastifyReply;
    parsed: ParsedCommand<unknown>;
    entry: RegistryEntry;
    execute: () => Promise<CommandOutcome>;
  },
): Promise<void> {
  const { reply, parsed, entry } = args;
  const envelope = parsed.envelope;

  if (!ctx.receipts.isTerminalReplay(envelope, entry.record.sessionId))
    assertSessionIsolationEffect(
      ctx.hostState,
      entry,
      envelope.payload.isolationBinding,
    );

  const commandEvents = new Map<
    "accepted" | "completed" | "rejected",
    SessionCommandEvent
  >();

  applyFence({
    state: ctx.hostState,
    fence: envelope.fence,
    expectedRunId: entry.record.runId,
    logger: ctx.fenceLog,
  });
  await requirePriorEpochRetirement(ctx, envelope);

  const otherActiveIds = new Set(entry.record.activePromptCommandIds);

  if (entry.record.activePromptCommandId) {
    otherActiveIds.add(entry.record.activePromptCommandId);
  }
  otherActiveIds.delete(envelope.command.id);
  if (
    otherActiveIds.size > 0 &&
    (envelope.requestVersion === 2 ||
      [...otherActiveIds].some(
        (id) => ctx.receipts.lookup(id)?.requestVersion === 2,
      )) &&
    !ctx.receipts.lookup(envelope.command.id)
  ) {
    throw new SupervisorError(
      "PRECONDITION",
      "session already has an active prompt",
      { details: { reason: "command_in_progress" } },
    );
  }

  let promptViewsCleaned = false;
  const outcome = await ctx.receipts.executeAsync({
    admission: receiptAdmission("session.prompt", {}),
    envelope,
    hostSessionId: entry.record.sessionId,
    persistReceipt: (transition) => {
      const receiptBody = captureCommandOutputV2Receipt(
        ctx,
        entry,
        envelope,
        transition,
      );
      const event = buildSessionCommandEvent({
        entry,
        commandId: envelope.command.id,
        kind: "session.prompt",
        transition,
        resultBody: receiptBody,
      });
      const updatedTransition: ReceiptTransition = {
        ...transition,
        row: { ...transition.row, body: receiptBody },
      };

      persistCommandReceipt(
        ctx.hostState,
        updatedTransition,
        ctx.runtimeEvents.commandReceiptEventInput(
          entry.record,
          event,
          updatedTransition.row,
        ),
      );
      commandEvents.set(transition.phase, event);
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
      }
      emitCommandEvent(ctx, entry, event, true);
    },
    onFinally: () => {
      if (promptViewsCleaned) return;
      promptViewsCleaned = true;
      cleanupPromptCommand(ctx, entry, envelope.command.id);
    },
    run: async () => {
      try {
        return await args.execute();
      } catch (error) {
        if (error instanceof HostRuntimeEventError)
          throw runtimeEventSupervisorError(error);
        throw error;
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

  sendCommandOutcome(reply, outcome);
}
