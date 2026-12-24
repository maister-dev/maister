import type { ReceiptAdmission } from "./outbox-budget";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { Logger } from "pino";
import type { AppendRuntimeEventInput, HostState } from "./host-state";
import type {
  IntentionalReason,
  RegistryEntry,
  SessionRegistry,
} from "./registry";
import type { RuntimeEventPublisher } from "./runtime-event-publisher";
import type { RuntimeEventSubscribers } from "./runtime-event-subscribers";
import type { CommandReceipts, CommandOutcome } from "./command-receipts";
import type { ModelCatalogCache } from "./model-catalog/cache";
import type { ModelSourceRegistry } from "./model-catalog/registry";
import type { OfflineIsolationDriver } from "./offline-session-launch";
import type { PendingProtectedCreate } from "./protected-create-admission";
import type { SupervisorRelease } from "./release-manifest";
import type {
  DispatchStandRestart,
  ObserveStandOperation,
  ReadStandLogs,
  ReadStandReceipt,
  VerifyStandOperation,
} from "./stand-operations/contracts";
import type { OfflineWorkspaceCommandDriver } from "./workspace-workload-isolation";
import type { WorkspaceSources } from "./workspace-source";
import type { VerifiedIsolationSource } from "./workload-profile";

import { z, type ZodType } from "zod";

import { REPLAYED_HEADER } from "./command-receipts";
import { checkpointSession } from "./checkpoint-teardown";
import { applyFence, evictLowerEpochSessions } from "./execution-fence";
import { HostRuntimeEventError, outboxLimitOf } from "./host-runtime-errors";
import { SESSION_EVENT_CHANNEL } from "./registry";
import { reconcileRunSessionProcesses } from "./session-process-ownership";
import { assertSessionIsolationEffect } from "./session-isolation-authority";
import {
  CommandEnvelopeSchema,
  isEnvelopedBody,
  SESSION_COMMAND_KINDS,
  StartSessionRequestSchema,
  SupervisorError,
  type CommandEnvelope,
  type CommandFence,
  type CommandKind,
  type SessionEvent,
  type SessionStatus,
  type SupervisorErrorBody,
  type SupervisorHealthResponse,
} from "./types";

// ADR-166: the `payload` of every enveloped teardown-class command
// (checkpoint, cancel, delete, workspace release) is `{}`. Strict, so callers
// cannot smuggle body-controlled fields onto those surfaces (D11
// identifier-table rule).
export const EmptyPayloadSchema = z.object({}).strict();

export const InputBodySchema = z
  .object({
    kind: z.literal("permission"),
    action: z.enum(["select", "cancel"]),
    requestId: z.string().guid(),
    optionId: z.string().min(1).optional(),
    reason: z.string().min(1).max(256).optional(),
  })
  .refine((b) => (b.action === "select" ? Boolean(b.optionId) : true), {
    message: "optionId is required when action='select'",
    path: ["optionId"],
  });

export type CheckpointResponse = {
  alreadyCheckpointed: boolean;
  sessionId: string;
  monotonicId: number;
};

export type InputBody = z.infer<typeof InputBodySchema>;

export const DEFAULT_KILL_GRACE_MS = 5_000;

// ADR-180: the terminal reasons that mean "parked with its deferreds
// cancelled, so the answer is still good".
export const INTENTIONALLY_PARKED: ReadonlySet<IntentionalReason> = new Set([
  "checkpoint",
  "intentional",
]);

export const SESSION_STATUSES: readonly SessionStatus[] = [
  "live",
  "exited",
  "crashed",
];

export type SpawnOverrides = {
  binary?: string;
  preArgs?: string[];
};

export type RegisterRoutesOptions = {
  app: FastifyInstance;
  registry: SessionRegistry;
  logger: Logger;
  runtimeRoot: string;
  softwareRelease?: string;
  workspaceSources?: WorkspaceSources;
  companyWorkspaceEnabled?: boolean;
  verifiedIsolation?: VerifiedIsolationSource;
  offlineIsolation?: OfflineIsolationDriver;
  offlineWorkspaceCommand?: OfflineWorkspaceCommandDriver;
  installedRelease?: SupervisorRelease | null;
  killGraceMs?: number;
  steerTimeoutMs?: number;
  producerPauseMaxMs?: number;
  diagnosticsCacheTtlMs?: number;
  diagnosticsStaleWhileRevalidateMs?: number;
  spawnOverrides?: SpawnOverrides;
  modelCatalog?: {
    registry: ModelSourceRegistry;
    cache?: ModelCatalogCache;
  };
  hostState: HostState;
  workspaceRoots: string[];
  runtimeEventSubscribers?: RuntimeEventSubscribers;
  dispatchStandRestart?: DispatchStandRestart;
  readStandReceipt?: ReadStandReceipt;
  observeStandOperation?: ObserveStandOperation;
  readStandLogs?: ReadStandLogs;
  verifyStandOperation?: VerifyStandOperation;
};

export type SessionIdParams = { Params: { id: string } };
export type CommandIdParams = { Params: { commandId: string } };

export type ParsedCommand<T> = {
  envelope: CommandEnvelope;
  payload: T;
};

export type SessionCommandKind = (typeof SESSION_COMMAND_KINDS)[number];
export type SessionCommandEvent = Extract<
  SessionEvent,
  { type: "session.command" }
>;

const SESSION_COMMAND_KIND_SET: ReadonlySet<string> = new Set(
  SESSION_COMMAND_KINDS,
);

export function isSessionCommandKind(
  kind: CommandKind,
): kind is SessionCommandKind {
  return SESSION_COMMAND_KIND_SET.has(kind);
}

export function countSessionsByStatus(
  records: ReadonlyArray<{ status: SessionStatus }>,
): SupervisorHealthResponse["sessions"] {
  const counts: SupervisorHealthResponse["sessions"] = {
    live: 0,
    exited: 0,
    crashed: 0,
  };

  for (const record of records) {
    if (SESSION_STATUSES.includes(record.status)) {
      counts[record.status] += 1;
    }
  }

  return counts;
}

function queryValue(query: unknown, name: string): unknown {
  return query !== null && typeof query === "object"
    ? (query as Record<string, unknown>)[name]
    : undefined;
}

function invalidQuery(
  message: string,
  reason: "health_query_invalid" | "diagnostics_query_invalid",
): SupervisorError {
  return new SupervisorError("PRECONDITION", message, { details: { reason } });
}

export function parseHealthStreamOption(query: unknown): boolean {
  const value = queryValue(query, "includeStream");

  if (value === undefined || value === "false") return false;
  if (value === "true") return true;

  throw invalidQuery(
    "includeStream must occur once with the literal value true or false",
    "health_query_invalid",
  );
}

export function parseDiagnosticsRefresh(query: unknown): boolean {
  const value = queryValue(query, "refresh");

  if (value === undefined) return false;
  if (value === "1" || value === "true") return true;

  throw invalidQuery(
    "refresh must occur once with the literal value 1 or true",
    "diagnostics_query_invalid",
  );
}

export function receiptAdmission(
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

export function runtimeEventSupervisorError(error: unknown): SupervisorError {
  if (error instanceof HostRuntimeEventError) {
    if (
      error.reason === "runtime_storage_unavailable" ||
      error.reason === "runtime_storage_pressure"
    )
      return new SupervisorError("EXECUTOR_UNAVAILABLE", error.message, {
        details: { reason: error.reason },
      });
    const outboxLimit = outboxLimitOf(error.reason);

    if (outboxLimit)
      return new SupervisorError("PRECONDITION", error.message, {
        details: { reason: "event_outbox_backpressure", outboxLimit },
      });
    const reason =
      error.reason === "replay_floor_exceeded"
        ? "replay_floor_lost"
        : error.reason;

    if (
      reason === "command_in_progress" ||
      reason === "command_invariant_conflict" ||
      reason === "stream_identity_conflict" ||
      reason === "replay_floor_lost" ||
      reason === "ack_not_contiguous" ||
      reason === "ack_beyond_emitted"
    ) {
      return new SupervisorError("PRECONDITION", error.message, {
        details: { reason },
      });
    }
  }

  return new SupervisorError(
    "ACP_PROTOCOL",
    error instanceof Error ? error.message : String(error),
  );
}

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

export function createCommandEvent(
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
  registry: SessionRegistry,
  entry: RegistryEntry,
  event: SessionCommandEvent,
  canonicallyPersisted: boolean,
): void {
  if (canonicallyPersisted) {
    registry.emitCanonicallyPersisted(entry.record.sessionId, event);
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

export function throwIfFenced(
  entry: RegistryEntry,
  envelope: CommandEnvelope,
): void {
  const hostEpoch = entry.record.fencedByEpoch;

  if (hostEpoch === undefined) return;

  throw new SupervisorError(
    "FENCED",
    `session ${entry.record.sessionId} was evicted by assignment epoch ${hostEpoch}`,
    {
      details: {
        reason: "assignment_fenced",
        runId: entry.record.runId,
        commandEpoch: envelope.fence.assignmentEpoch,
        hostEpoch,
      },
    },
  );
}

export function createParkPausedProducer(deps: {
  registry: SessionRegistry;
  hostState: HostState;
  logger: Logger;
  killGraceMs: number;
  producerPauseMaxMs: number;
  permissions: typeof import("./pending-permissions").pendingPermissions;
}) {
  return (sessionId: string, pausedMs: number): void => {
    const entry = deps.registry.get(sessionId);

    if (!entry) return;
    deps.logger.warn(
      {
        sessionId,
        runId: entry.record.runId,
        pausedMs,
        boundMs: deps.producerPauseMaxMs,
        unacknowledgedCount:
          deps.hostState.runtimeEventOutboxStats().unacknowledgedCount,
      },
      "producer-pause-exceeded",
    );
    void checkpointSession({
      entry,
      registry: deps.registry,
      permissions: deps.permissions,
      logger: deps.logger,
      killGraceMs: deps.killGraceMs,
      cause: "outbox_pressure",
    }).catch((err: unknown) => {
      deps.logger.error(
        {
          sessionId,
          err: err instanceof Error ? err.message : String(err),
        },
        "checkpoint-pause-bound-escalated",
      );
    });
  };
}

export function createCommandRunner(deps: {
  hostState: HostState;
  registry: SessionRegistry;
  receipts: CommandReceipts;
  runtimeEvents: RuntimeEventPublisher;
  pendingProtectedCreates: Map<string, PendingProtectedCreate>;
  killGraceMs: number;
  fenceLog: Logger;
}) {
  const {
    hostState,
    registry,
    receipts,
    runtimeEvents,
    pendingProtectedCreates,
    killGraceMs,
    fenceLog,
  } = deps;

  async function requirePriorEpochRetirementForFence(
    fence: CommandFence,
  ): Promise<void> {
    await evictLowerEpochSessions({
      registry,
      runId: fence.runId,
      epoch: fence.assignmentEpoch,
      killGraceMs,
      logger: fenceLog,
      pendingCreates: pendingProtectedCreates.values(),
    });
    await reconcileRunSessionProcesses(hostState, registry, fence.runId);
  }

  async function requirePriorEpochRetirement(
    envelope: CommandEnvelope,
  ): Promise<void> {
    const previous = receipts.lookup(envelope.command.id);

    if (previous && previous.phase !== "accepted") return;
    await requirePriorEpochRetirementForFence(envelope.fence);
  }

  async function runCommand(args: {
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
  }): Promise<void> {
    const { reply, parsed, kind, entry } = args;
    const envelope = parsed.envelope;
    const sessionKind = isSessionCommandKind(kind) ? kind : null;

    if (
      entry &&
      (kind === "session.input" || kind === "session.steer") &&
      !receipts.isTerminalReplay(envelope, entry.record.sessionId)
    )
      assertSessionIsolationEffect(
        hostState,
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

    // Reject mismatched terminal replays before advancing run_fences.
    receipts.isTerminalReplay(envelope, entry?.record.sessionId);

    applyFence({
      state: hostState,
      fence: envelope.fence,
      expectedRunId: args.expectedRunId,
      logger: fenceLog,
    });
    await requirePriorEpochRetirement(envelope);

    if (
      entry &&
      kind === "session.checkpoint" &&
      !receipts.isTerminalReplay(envelope, entry.record.sessionId)
    )
      assertSessionIsolationEffect(
        hostState,
        entry,
        envelope.payload.isolationBinding,
        { checkpoint: true },
      );

    const outcome = await receipts.execute({
      envelope,
      hostSessionId: entry?.record.sessionId,
      persistReceipt: args.runtimeEvent
        ? (transition) => {
            const event = args.runtimeEvent?.(transition);

            if (event)
              hostState.putReceiptWithRuntimeEvent(
                transition.row,
                event,
                transition.admission,
              );
            else hostState.putReceipt(transition.row, transition.admission);
          }
        : entry && sessionKind
          ? (transition) => {
              const status = commandStatus(transition.outcome);
              const event = createCommandEvent(entry, {
                type: "session.command",
                commandId: envelope.command.id,
                kind: sessionKind,
                phase:
                  transition.phase === "accepted" ? "accepted" : "completed",
                ...(transition.phase === "accepted"
                  ? {}
                  : status === "succeeded"
                    ? {
                        status,
                        result: (transition.outcome.body ?? {}) as Record<
                          string,
                          unknown
                        >,
                      }
                    : {
                        status,
                        error: transition.outcome.body as SupervisorErrorBody,
                      }),
              });

              hostState.putReceiptWithRuntimeEvent(
                transition.row,
                runtimeEvents.sessionEventInput(entry.record, event),
                transition.admission,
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
              emitCommandEvent(registry, entry, event, true);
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

    if (outcome.replayed) reply.header(REPLAYED_HEADER, "true");

    if (outcome.status === 204) {
      reply.status(204).send();

      return;
    }

    reply.status(outcome.status).send(outcome.body);
  }

  return {
    requirePriorEpochRetirement,
    requirePriorEpochRetirementForFence,
    runCommand,
  };
}

export type CommandRunner = ReturnType<typeof createCommandRunner>;
