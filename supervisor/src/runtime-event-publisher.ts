import type { EventFunding } from "./outbox-budget";
import type { CapturedStdoutSegment } from "./bounded-acp-stream";
import type { Logger } from "pino";
import type { CostRecord } from "./cost";
import type {
  AppendRuntimeEventInput,
  HostState,
  CommandReceiptRow,
} from "./host-state";
import type {
  RuntimeObjectPublicMetadata,
  RuntimeObjectRegistry,
} from "./runtime-objects";
import type {
  SessionEvent,
  SessionRecord,
  SessionTextFrameEvents,
} from "./types";

import { conversationSafeLogFields } from "./private-log-fields";
import { acpContextUpdateType } from "../../runtime/acp-context";

import { commandReceiptPayloadV2 } from "./command-event";
import { sessionSteeringSupported } from "./types";
import { CONTROL_EVENT_MAX_BYTES } from "./runtime-limits";
import {
  assertRuntimeEventPayloadSafe,
  SessionContentReferenceSchema,
  sessionContentSource,
  type SessionContentReference,
  type RuntimeEventType,
} from "./runtime-events";
import { SupervisorError } from "./types";

const TERMINAL_EVENT_TYPES = new Set<RuntimeEventType>([
  "session.exited",
  "session.crashed",
]);

function sessionEventPayload(
  record: SessionRecord,
  event: SessionEvent,
): Record<string, unknown> {
  const payload = Object.fromEntries(
    Object.entries(event).filter(
      ([key]) => !["type", "sessionId", "monotonicId"].includes(key),
    ),
  );

  return {
    sourceMonotonicId: event.monotonicId,
    ...(record.activePromptCommandId
      ? { sourceCommandId: record.activePromptCommandId }
      : {}),
    sessionName: record.sessionName,
    ...(record.nodeAttemptId ? { nodeAttemptId: record.nodeAttemptId } : {}),
    ...payload,
    ...(event.type === "session.exited" || event.type === "session.crashed"
      ? {
          createdByCommandId: record.createdByCommandId,
          sessionName: record.sessionName,
          acpSessionId: record.acpSessionId ?? null,
        }
      : {}),
  } as Record<string, unknown>;
}

function isTerminalSessionEvent(event: SessionEvent): boolean {
  return (
    (event.type !== "session.content" &&
      TERMINAL_EVENT_TYPES.has(event.type)) ||
    (event.type === "session.command" && event.phase === "completed")
  );
}

function assignmentForRecord(record: SessionRecord): {
  assignmentId: string;
  assignmentEpoch: number;
} {
  if (!record.assignmentId || !record.assignmentEpoch) {
    throw new Error(
      `session ${record.sessionId} cannot publish a canonical event without an assignment fence`,
    );
  }

  return {
    assignmentId: record.assignmentId,
    assignmentEpoch: record.assignmentEpoch,
  };
}

export class RuntimeEventPublisher {
  private readonly logger: Logger;
  private readonly contentReferences = new WeakMap<
    SessionEvent,
    SessionContentReference
  >();

  constructor(
    private readonly state: HostState,
    logger: Logger,
    private readonly now: () => Date = () => new Date(),
    private readonly objects?: RuntimeObjectRegistry,
  ) {
    this.logger = logger.child({ component: "runtime-event-publisher" });
  }

  sessionEventInput(
    record: SessionRecord,
    event: SessionEvent,
  ): AppendRuntimeEventInput {
    if (event.type === "session.content") {
      throw new SupervisorError(
        "ACP_PROTOCOL",
        "a content hint cannot be republished as a producer event",
      );
    }

    return this.sessionPayloadInput(
      record,
      event,
      sessionEventPayload(record, event),
    );
  }

  commandReceiptEventInput(
    record: SessionRecord,
    event: Extract<SessionEvent, { type: "session.command" }>,
    receipt: CommandReceiptRow,
  ): AppendRuntimeEventInput {
    if (receipt.requestVersion !== 2)
      return this.sessionEventInput(record, event);

    return this.sessionPayloadInput(
      record,
      event,
      commandReceiptPayloadV2(receipt, this.state, {
        sourceMonotonicId: event.monotonicId,
        sessionName: record.sessionName,
        ...(record.nodeAttemptId
          ? { nodeAttemptId: record.nodeAttemptId }
          : {}),
      }),
    );
  }

  private sessionPayloadInput(
    record: SessionRecord,
    event: Exclude<SessionEvent, { type: "session.content" }>,
    original: Record<string, unknown>,
  ): AppendRuntimeEventInput {
    const assignment = assignmentForRecord(record);
    const funding = this.sessionFunding(record, event);
    let payload = original;

    try {
      assertRuntimeEventPayloadSafe(original);
      if (
        funding.partition === "control" &&
        Buffer.byteLength(JSON.stringify(original)) >
          CONTROL_EVENT_MAX_BYTES - 2048
      ) {
        throw new SupervisorError(
          "ACP_PROTOCOL",
          "control event requires a bounded content reference",
        );
      }
    } catch {
      // Preserve opaque content exactly instead of feeding it to a redactor
      // that can alter tool output, paths, or required structured results.
      if (!this.objects) {
        throw new SupervisorError(
          "ACP_PROTOCOL",
          "session output requires a runtime object registry",
          {
            details: { reason: "required_output_incomplete" },
          },
        );
      }
      const metadata = this.objects.captureSessionContent({
        runId: record.runId,
        ...assignment,
        hostSessionId: record.sessionId,
        payload: original,
        funding:
          funding.partition === "control"
            ? { kind: "wallet", walletId: funding.walletId }
            : funding.partition === "regular" && funding.reservationId
              ? {
                  kind: "frame",
                  walletId: record.createdByCommandId,
                  reservationId: funding.reservationId,
                }
              : { kind: "producer", walletId: record.createdByCommandId },
      });
      const sealed = Object.fromEntries(
        Object.entries(metadata).filter(
          ([key]) => key !== "createdAt" && key !== "deletedAt",
        ),
      );
      const contentRef = SessionContentReferenceSchema.parse({
        ...sealed,
        ...(original.requestSchema === "maister.command.request.v2"
          ? { sourcePayloadSchema: "maister.session.command.v2" }
          : {}),
        schema: "maister.session-content.v2",
        source: sessionContentSource(event.type),
        firstFrame: event.monotonicId,
        frameCount: 1,
        commandId: record.activePromptCommandId ?? record.createdByCommandId,
        hostSessionId: record.sessionId,
      });

      this.contentReferences.set(event, contentRef);
      if (this.logger.isLevelEnabled("debug")) {
        this.logger.debug(
          conversationSafeLogFields(record.purpose, {
            runId: record.runId,
            hostSessionId: record.sessionId,
            eventType: event.type,
            objectId: metadata.objectId,
            sizeBytes: metadata.sizeBytes,
          }),
          "runtime-event-payload-offloaded",
        );
      }
      const contextType = acpContextUpdateType(original.update);

      payload = {
        sourceMonotonicId: event.monotonicId,
        ...(contextType ? { contextType } : {}),
        ...(original.contextUsageOnly === true
          ? { contextUsageOnly: true }
          : {}),
        ...(original.contextReplay === true ? { contextReplay: true } : {}),
        ...(record.activePromptCommandId
          ? { sourceCommandId: record.activePromptCommandId }
          : {}),
        sessionName: record.sessionName,
        ...(record.nodeAttemptId
          ? { nodeAttemptId: record.nodeAttemptId }
          : {}),
        ...(original.requestSchema === "maister.command.request.v2"
          ? {
              commandId: original.commandId,
              kind: "session.prompt",
              requestSchema: original.requestSchema,
              requestSha256: original.requestSha256,
            }
          : {}),
        contentRef,
      };
    }

    return {
      draft: {
        runId: record.runId,
        assignmentId: assignment.assignmentId,
        assignmentEpoch: assignment.assignmentEpoch,
        hostSessionId: record.sessionId,
        eventType: event.type,
        occurredAt: this.now().toISOString(),
        payload,
      },
      terminal: isTerminalSessionEvent(event),
      funding,
    };
  }

  private sessionFunding(
    record: SessionRecord,
    event: SessionEvent,
  ): EventFunding {
    const terminal =
      event.type === "session.exited" || event.type === "session.crashed";
    const completion = isTerminalSessionEvent(event);
    const teardown =
      event.type === "session.command" &&
      ["session.cancel", "session.checkpoint", "session.delete"].includes(
        event.kind,
      );

    // ADR-183: an answer is admitted under soft pressure, so its evidence
    // must not drain the credit the producer needs for its own terminal.
    if (
      event.type === "session.command" &&
      (event.kind === "session.input" || event.kind === "session.steer")
    )
      return { partition: "regular" };
    // A teardown of a session whose wallet already closed has no credit; its
    // evidence may still fall back to the emergency floor at the hard budget.
    if (teardown && !this.state.producerWalletOpen(record.createdByCommandId))
      return { partition: "regular", overflow: "emergency" };

    if (
      terminal ||
      ((completion || teardown || event.type === "session.chat_turn") &&
        this.state.runtimeEventOutboxStats().budget.pressured)
    ) {
      return {
        partition: "control",
        walletId: record.createdByCommandId,
        ...(event.type === "session.command"
          ? { commandId: event.commandId }
          : {}),
      };
    }

    const fromFrame = [
      "session.line",
      "session.update",
      "session.permission_request",
      "session.hook_trip",
    ].includes(event.type);

    return {
      partition: "regular",
      reservationId: fromFrame ? record.outputEventReservationId : undefined,
    };
  }

  /** A pressured teardown seals all captured, unsequenced bytes as one object. */
  publishStdoutSegment(
    record: SessionRecord,
    segment: CapturedStdoutSegment,
  ): void {
    if (!this.objects)
      throw new SupervisorError(
        "ACP_PROTOCOL",
        "stdout preservation requires the runtime object registry",
        {
          details: { reason: "required_output_incomplete" },
        },
      );
    const assignment = assignmentForRecord(record);
    const metadata = this.objects.captureStdoutSegment({
      runId: record.runId,
      ...assignment,
      hostSessionId: record.sessionId,
      descriptor: segment.descriptor,
      sizeBytes: segment.sizeBytes,
      funding: { kind: "wallet", walletId: record.createdByCommandId },
    });
    const input = this.runtimeObjectInput({
      runId: record.runId,
      ...assignment,
      metadata,
    });

    this.state.appendRuntimeEvent({
      ...input,
      funding: { partition: "control", walletId: record.createdByCommandId },
      draft: {
        ...input.draft,
        hostSessionId: record.sessionId,
        payload: {
          ...input.draft.payload,
          stdoutSegment: {
            commandId:
              record.activePromptCommandId ?? record.createdByCommandId,
            firstLogByteOffset: segment.firstLogByteOffset,
            capturedBytes: segment.sizeBytes,
            completeFrames: segment.completeFrames,
            trailingFrameBytes: segment.trailingFrameBytes,
          },
        },
      },
    });
  }

  sessionContentReference(
    event: SessionEvent,
  ): SessionContentReference | undefined {
    return this.contentReferences.get(event);
  }

  runtimeObjectInput(input: {
    runId: string;
    assignmentId: string;
    assignmentEpoch: number;
    metadata: RuntimeObjectPublicMetadata;
    walletId?: string;
  }): AppendRuntimeEventInput {
    const metadata = input.metadata;
    const available = metadata.state === "available";

    return {
      ...(input.walletId &&
      this.state.runtimeEventOutboxStats().budget.pressured
        ? {
            funding: {
              partition: "control" as const,
              walletId: input.walletId,
            },
          }
        : metadata.state === "deleted"
          ? // ADR-183: a deletion is a teardown; with no wallet its evidence
            // may fall back to the emergency floor at the hard budget.
            {
              funding: {
                partition: "regular" as const,
                overflow: "emergency" as const,
              },
            }
          : {}),
      terminal: metadata.state === "deleted" || metadata.state === "corrupt",
      draft: {
        runId: input.runId,
        assignmentId: input.assignmentId,
        assignmentEpoch: input.assignmentEpoch,
        hostSessionId: null,
        eventType: available
          ? "runtime_object.available"
          : "runtime_object.state",
        occurredAt: this.now().toISOString(),
        payload: available
          ? {
              objectId: metadata.objectId,
              kind: metadata.kind,
              logicalName: metadata.logicalName,
              mimeType: metadata.mimeType,
              sizeBytes: metadata.sizeBytes,
              sha256: metadata.sha256,
              generation: metadata.generation,
              retentionClass: metadata.retentionClass,
              state: metadata.state,
              sealedAt: metadata.sealedAt,
              expiresAt: metadata.expiresAt,
            }
          : {
              objectId: metadata.objectId,
              generation: metadata.generation,
              state: metadata.state,
              deletedAt: metadata.deletedAt,
            },
      },
    };
  }

  /** Frame pairs are durable in one SQLite commit before any listener runs. */
  publishTextFrames(
    record: SessionRecord,
    frames: readonly SessionTextFrameEvents[],
  ): void {
    if (frames.length === 0) return;
    if (record.terminalPublished)
      throw new SupervisorError(
        "ACP_PROTOCOL",
        "session output arrived after terminal evidence",
        { details: { reason: "required_output_incomplete" } },
      );
    const inputs: AppendRuntimeEventInput[] = [];

    for (const pair of frames) {
      inputs.push(
        this.sessionEventInput(record, pair[0]),
        this.sessionEventInput(record, pair[1]),
      );
    }
    const persisted = this.state.appendRuntimeFrameEvents(inputs);

    if (this.logger.isLevelEnabled("debug"))
      this.logger.debug(
        conversationSafeLogFields(record.purpose, {
          runId: record.runId,
          hostSessionId: record.sessionId,
          firstSequence: persisted[0]!.sequence,
          lastSequence: persisted[persisted.length - 1]!.sequence,
          rows: persisted.length,
          frames: frames.length,
        }),
        "runtime-text-frame-appended",
      );
  }

  /** Both frame rows are durable before either canonical listener is called. */
  publishTextFrame(
    record: SessionRecord,
    events: SessionTextFrameEvents,
  ): void {
    this.publishTextFrames(record, [events]);
  }

  publishSessionEvent(
    record: SessionRecord,
    event: SessionEvent,
  ): SessionContentReference | null {
    const input = this.sessionEventInput(record, event);
    const persisted = this.state.appendRuntimeEvent(input);

    if (this.logger.isLevelEnabled("debug"))
      this.logger.debug(
        conversationSafeLogFields(record.purpose, {
          runId: record.runId,
          hostSessionId: record.sessionId,
          eventId: persisted.eventId,
          sequence: persisted.sequence,
          eventType: event.type,
          bytes: persisted.encodedBytes,
          queueDepth: this.state.runtimeEventOutboxStats().unacknowledgedCount,
        }),
        "runtime-event-appended",
      );
    const reference = input.draft.payload.contentRef;

    return reference === undefined
      ? null
      : SessionContentReferenceSchema.parse(reference);
  }

  publishSessionCreated(record: SessionRecord): void {
    const assignment = assignmentForRecord(record);
    const persisted = this.state.appendRuntimeEvent({
      draft: {
        runId: record.runId,
        assignmentId: assignment.assignmentId,
        assignmentEpoch: assignment.assignmentEpoch,
        hostSessionId: record.sessionId,
        eventType: "session.created",
        occurredAt: this.now().toISOString(),
        payload: {
          createdByCommandId: record.createdByCommandId,
          adapter: record.adapter,
          sessionName: record.sessionName,
          acpSessionId: record.acpSessionId ?? null,
          steeringSupported: sessionSteeringSupported(record),
          ...(record.contextWindowAdvisory
            ? { windowAdvisory: record.contextWindowAdvisory }
            : {}),
        },
      },
    });

    this.logger.info(
      conversationSafeLogFields(record.purpose, {
        runId: record.runId,
        hostSessionId: record.sessionId,
        eventId: persisted.eventId,
        sequence: persisted.sequence,
      }),
      "runtime-session-created-appended",
    );
  }

  publishUsage(record: SessionRecord, cost: CostRecord): void {
    const assignment = assignmentForRecord(record);
    const persisted = this.state.appendRuntimeEvent({
      funding: {
        partition: "regular",
        reservationId: record.outputEventReservationId,
      },
      draft: {
        runId: record.runId,
        assignmentId: assignment.assignmentId,
        assignmentEpoch: assignment.assignmentEpoch,
        hostSessionId: record.sessionId,
        eventType: "usage.recorded",
        occurredAt: cost.ts,
        payload: {
          sessionName: record.sessionName,
          inputTokens: cost.input_tokens ?? null,
          outputTokens: cost.output_tokens ?? null,
          cacheCreationInputTokens: cost.cache_creation_input_tokens ?? null,
          cacheReadInputTokens: cost.cache_read_input_tokens ?? null,
          model: cost.model ?? null,
          resumed: cost.resumed === true,
          nodeAttemptId: cost.nodeAttemptId ?? null,
          stepId: cost.stepId ?? null,
        },
      },
    });

    this.logger.debug(
      conversationSafeLogFields(record.purpose, {
            runId: record.runId,
            hostSessionId: record.sessionId,
            eventId: persisted.eventId,
            sequence: persisted.sequence,
            bytes: persisted.encodedBytes,
          }),
      "runtime-usage-recorded-appended",
    );
  }
}
