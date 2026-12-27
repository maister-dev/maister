import { z } from "zod";

import { ACP_CONTEXT_UPDATE_TYPES } from "../../../runtime/acp-context";
import { parseCommandEventPayloadV2 } from "../../../runtime/command-evidence";
import { containsHostFilesystemPath } from "../../../runtime/host-path-safety";
import { isWorkspaceTerminalEnvelope, type WorkspaceTerminalEnvelope } from "../../../runtime/workspace-prepare";

/** Exact host-owned session payload; the reference event is availability evidence. */
export const SessionContentReferenceSchema = z
  .object({
    schema: z.literal("maister.session-content.v2"),
    sourcePayloadSchema: z.literal("maister.session.command.v2").optional(),
    commandId: z.string().guid(),
    hostSessionId: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/),
    source: z.enum(["raw_stdout", "session_update", "terminal_output"]),
    firstFrame: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    frameCount: z.literal(1),
    objectId: z.string().guid(),
    kind: z.literal("raw_transcript"),
    logicalName: z.literal("session-content.json"),
    mimeType: z.literal("application/json"),
    generation: z.number().int().min(1).max(2_147_483_647),
    sizeBytes: z.number().int().min(0).max(2_097_152),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    retentionClass: z.literal("run"),
    state: z.literal("available"),
    sealedAt: z.string().datetime({ offset: true }),
    expiresAt: z.null(),
  })
  .strict();

export type SessionContentReference = z.infer<
  typeof SessionContentReferenceSchema
>;

export const StdoutSegmentMetadataSchema = z
  .object({
    commandId: z.string().guid(),
    firstLogByteOffset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    capturedBytes: z.number().int().min(1).max(2_097_152),
    completeFrames: z.number().int().min(0).max(2_097_152),
    trailingFrameBytes: z.number().int().min(0).max(2_097_152),
  })
  .strict()
  .refine(
    (value) =>
      value.completeFrames <= value.capturedBytes &&
      value.trailingFrameBytes <= value.capturedBytes &&
      Number.isSafeInteger(value.firstLogByteOffset + value.capturedBytes),
    "stdout segment bounds are inconsistent",
  );

const SessionContentPayloadSchema = z
  .object({
    sourceMonotonicId: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    sourceCommandId: z.string().guid().optional(),
    sessionName: z.string().min(1).max(128),
    nodeAttemptId: z.string().guid().optional(),
    commandId: z.string().guid().optional(),
    kind: z.literal("session.prompt").optional(),
    requestSchema: z.literal("maister.command.request.v2").optional(),
    requestSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    contextType: z.enum(ACP_CONTEXT_UPDATE_TYPES).optional(),
    contextReplay: z.literal(true).optional(),
    contextUsageOnly: z.literal(true).optional(),
    contentRef: SessionContentReferenceSchema,
  })
  .strict();

export function sessionContentSource(
  eventType: string,
): SessionContentReference["source"] {
  if (eventType === "session.line") return "raw_stdout";
  if (
    ["session.command", "session.exited", "session.crashed"].includes(eventType)
  )
    return "terminal_output";

  return "session_update";
}

// Stage B's web-side copy of the transport boundary. It intentionally shares
// JSON fixtures, not a runtime package, with the supervisor so remote adapters
// cannot gain an implicit import dependency on the local control plane.
export const RUNTIME_EVENT_TYPES = [
  "session.created",
  "session.line",
  "session.update",
  "session.permission_request",
  "session.hook_trip",
  "session.command",
  "session.chat_turn",
  "session.exited",
  "session.crashed",
  "usage.recorded",
  "runtime_object.available",
  "runtime_object.state",
] as const;

export const RUNTIME_EVENT_PAYLOAD_SCHEMAS = [
  "maister.session.created.v1",
  "maister.session.line.v1",
  "maister.session.update.v1",
  "maister.session.permission-request.v1",
  "maister.session.hook-trip.v1",
  "maister.session.command.v1",
  "maister.session.chat-turn.v1",
  "maister.session.exited.v1",
  "maister.session.crashed.v1",
  "maister.usage.recorded.v1",
  "maister.runtime-object.available.v1",
  "maister.runtime-object.state.v1",
  "maister.session.content.v2",
  "maister.session.command.v2",
  "maister.session.created.v2",
] as const;

const SEQUENCE = /^(0|[1-9][0-9]{0,18})$/;
// Match the supervisor's durable host-state contract: the default is an
// `eh_` UUID, while a validated operator-pinned key remains supported.
const HOST_KEY = /^[A-Za-z0-9_-]{8,64}$/;
const HOST_SESSION_ID = /^[A-Za-z0-9._-]{1,128}$/;
const SECRET_KEY =
  /authorization|cookie|(^|[_-])(access|refresh|auth)?token(s)?$|secret|password|api[_-]?key|headers|environment|^env$/i;
const MAX_RUNTIME_EVENT_BYTES = 1_048_576;
const MAX_RUNTIME_EVENT_DEPTH = 16;
const MAX_RUNTIME_EVENT_KEYS = 256;
const MAX_RUNTIME_EVENT_ARRAY = 1_024;
const MAX_RUNTIME_EVENT_STRING_BYTES = 65_536;

type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

const EVENT_SCHEMA_PAIRS = new Map(
  RUNTIME_EVENT_TYPES.map((eventType, index) => [
    eventType,
    RUNTIME_EVENT_PAYLOAD_SCHEMAS[index],
  ]),
);

export function assertRuntimeEventPayloadSafe(
  value: Record<string, unknown>,
): void {
  const visit = (current: unknown, key?: string): void => {
    if (key && SECRET_KEY.test(key)) {
      throw new Error(
        `runtime event payload contains a secret-bearing key: ${key}`,
      );
    }
    if (typeof current === "string" && containsHostFilesystemPath(current)) {
      throw new Error("runtime event payload contains a host filesystem path");
    }
    if (Array.isArray(current)) {
      current.forEach((entry) => visit(entry));

      return;
    }
    if (current && typeof current === "object") {
      Object.entries(current).forEach(([entryKey, entry]) =>
        visit(entry, entryKey),
      );
    }
  };

  visit(value);
}

function encodedByteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function normalizeJsonValue(value: unknown): JsonValue {
  const serialized = JSON.stringify(value);

  if (serialized === undefined) {
    throw new Error("runtime event payload is not JSON serializable");
  }

  return JSON.parse(serialized) as JsonValue;
}

function assertJsonValue(
  value: unknown,
  depth: number,
): asserts value is JsonValue {
  if (depth > MAX_RUNTIME_EVENT_DEPTH) {
    throw new Error("runtime event payload exceeds maximum depth");
  }
  if (value === null || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("runtime event payload contains a non-finite number");
    }

    return;
  }
  if (typeof value === "string") {
    if (
      new TextEncoder().encode(value).byteLength >
      MAX_RUNTIME_EVENT_STRING_BYTES
    ) {
      throw new Error("runtime event payload string exceeds maximum bytes");
    }

    return;
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_RUNTIME_EVENT_ARRAY) {
      throw new Error("runtime event payload array exceeds maximum items");
    }
    value.forEach((entry) => assertJsonValue(entry, depth + 1));

    return;
  }
  if (
    !value ||
    typeof value !== "object" ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    throw new Error("runtime event payload must contain plain JSON values");
  }
  const entries = Object.entries(value);

  if (entries.length > MAX_RUNTIME_EVENT_KEYS) {
    throw new Error("runtime event payload object exceeds maximum keys");
  }
  entries.forEach(([, entry]) => assertJsonValue(entry, depth + 1));
}

function redactJsonValue(value: JsonValue): JsonValue {
  if (typeof value === "string") {
    return containsHostFilesystemPath(value) ? "[REDACTED_HOST_PATH]" : value;
  }
  if (Array.isArray(value)) return value.map(redactJsonValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !SECRET_KEY.test(key))
        .map(([key, entry]) => [key, redactJsonValue(entry)]),
    );
  }

  return value;
}

// Legacy import receives pre-Stage-B payloads that were never scrubbed at the
// host boundary. Normalize, bound, and redact them before hashing or writing
// any manager-owned row; callers then apply the stricter safety assertion.
export function redactRuntimeEventPayload(
  value: unknown,
): Record<string, JsonValue> {
  const normalized = normalizeJsonValue(value);

  assertJsonValue(normalized, 0);
  if (
    !normalized ||
    Array.isArray(normalized) ||
    typeof normalized !== "object"
  ) {
    throw new Error("runtime event payload must be an object");
  }
  const redacted = redactJsonValue(normalized) as Record<string, JsonValue>;

  if (encodedByteLength(redacted) > MAX_RUNTIME_EVENT_BYTES) {
    throw new Error("runtime event payload exceeds maximum encoded bytes");
  }
  assertRuntimeEventPayloadSafe(redacted);

  return redacted;
}

export const RuntimeEventEnvelopeSchema = z
  .object({
    envelopeVersion: z.literal(1),
    eventId: z.string().guid(),
    hostKey: z.string().regex(HOST_KEY),
    hostBootId: z.string().guid(),
    streamId: z.string().guid(),
    sequence: z
      .string()
      .regex(SEQUENCE)
      .refine(
        (value) =>
          SEQUENCE.test(value) && BigInt(value) <= 9_223_372_036_854_775_807n,
        "sequence exceeds signed BIGINT",
      ),
    runId: z.string().min(1).max(128),
    assignmentId: z.string().guid(),
    assignmentEpoch: z.number().int().min(1).max(2_147_483_647),
    hostSessionId: z.string().regex(HOST_SESSION_ID).nullable(),
    eventType: z.enum(RUNTIME_EVENT_TYPES),
    occurredAt: z.string().datetime({ offset: true }),
    payloadSchema: z.enum(RUNTIME_EVENT_PAYLOAD_SCHEMAS),
    payload: z.record(z.string(), z.unknown()),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.payload.stdoutSegment !== undefined) {
      const parsed = StdoutSegmentMetadataSchema.safeParse(
        value.payload.stdoutSegment,
      );

      if (
        !parsed.success ||
        value.eventType !== "runtime_object.available" ||
        value.hostSessionId === null ||
        value.payload.kind !== "raw_transcript" ||
        value.payload.logicalName !== "stdout-overflow.ndjson" ||
        value.payload.mimeType !== "application/x-ndjson" ||
        parsed.data.capturedBytes !== value.payload.sizeBytes
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["payload", "stdoutSegment"],
          message:
            "stdout segment metadata does not match its available object",
        });
      }
    }
    if (value.payloadSchema === "maister.session.command.v2") {
      try {
        if (value.eventType !== "session.command")
          throw new Error("event type");
        parseCommandEventPayloadV2(value.payload, value);
      } catch {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["payload"],
          message: "invalid command event v2 evidence",
        });
      }
    } else if (value.payloadSchema === "maister.session.created.v2") {
      // The lifecycle projector compares the proof to its durable owner. Ingest
      // retains contradictory evidence without blocking the contiguous stream.
      if (
        value.eventType !== "session.created" ||
        value.payload.contentRef !== undefined
      )
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["payloadSchema"],
          message: "protected session create schema must match its event type",
        });
    } else if (value.payloadSchema === "maister.session.content.v2") {
      const parsed = SessionContentPayloadSchema.safeParse(value.payload);

      if (
        !value.eventType.startsWith("session.") ||
        !parsed.success ||
        parsed.data.contentRef.hostSessionId !== value.hostSessionId ||
        parsed.data.contentRef.firstFrame !== parsed.data.sourceMonotonicId ||
        (parsed.data.contextType !== undefined &&
          value.eventType !== "session.update") ||
        (parsed.data.contextUsageOnly === true &&
          value.eventType !== "session.line") ||
        (parsed.data.contextReplay === true &&
          parsed.data.contextType === undefined) ||
        (parsed.data.sourceCommandId !== undefined &&
          parsed.data.sourceCommandId !== parsed.data.contentRef.commandId) ||
        (parsed.data.contentRef.sourcePayloadSchema ===
          "maister.session.command.v2" &&
          (value.eventType !== "session.command" ||
            parsed.data.commandId !== parsed.data.contentRef.commandId ||
            parsed.data.sourceCommandId !== parsed.data.commandId ||
            parsed.data.kind !== "session.prompt" ||
            parsed.data.requestSchema !== "maister.command.request.v2" ||
            parsed.data.requestSha256 === undefined)) ||
        (parsed.data.contentRef.sourcePayloadSchema === undefined &&
          [
            parsed.data.commandId,
            parsed.data.kind,
            parsed.data.requestSchema,
            parsed.data.requestSha256,
          ].some((field) => field !== undefined)) ||
        parsed.data.contentRef.source !== sessionContentSource(value.eventType)
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["payload"],
          message:
            "session content reference has an invalid payload or source binding",
        });
      }
    } else if (
      value.payload.contentRef !== undefined ||
      EVENT_SCHEMA_PAIRS.get(value.eventType) !== value.payloadSchema
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["payloadSchema"],
        message: "payloadSchema does not match eventType or referenced content",
      });
    }
    try {
      assertJsonValue(value.payload, 0);
      assertRuntimeEventPayloadSafe(value.payload);
    } catch (error) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["payload"],
        message:
          error instanceof Error
            ? error.message
            : "unsafe runtime event payload",
      });
    }
    if (
      new TextEncoder().encode(JSON.stringify(value)).byteLength >
      MAX_RUNTIME_EVENT_BYTES
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: [],
        message: "runtime event envelope exceeds maximum encoded bytes",
      });
    }
  });

export const RuntimeEventWireEnvelopeSchema = z.union([
  RuntimeEventEnvelopeSchema,
  z.custom<WorkspaceTerminalEnvelope>(isWorkspaceTerminalEnvelope),
]);
export type RuntimeEventWireEnvelope = z.infer<typeof RuntimeEventWireEnvelopeSchema>;
export type RuntimeEventEnvelope =
  | z.infer<typeof RuntimeEventEnvelopeSchema>
  | (WorkspaceTerminalEnvelope & Readonly<{
    runId: string;
    assignmentId: string;
    assignmentEpoch: number;
    hostSessionId: null;
  }>);

export const RuntimeEventAckSchema = z
  .object({
    streamId: z.string().guid(),
    throughSequence: z
      .string()
      .regex(SEQUENCE)
      .refine(
        (value) =>
          SEQUENCE.test(value) && BigInt(value) <= 9_223_372_036_854_775_807n,
        "throughSequence exceeds signed BIGINT",
      ),
  })
  .strict();

export type RuntimeEventAck = z.infer<typeof RuntimeEventAckSchema>;

const RuntimeEventSequenceSchema = z
  .string()
  .regex(SEQUENCE)
  .refine(
    (value) =>
      SEQUENCE.test(value) && BigInt(value) <= 9_223_372_036_854_775_807n,
  );

const RUNTIME_EVENT_SPAN_BOUNDS = {
  streamId: z.string().guid(),
  after: RuntimeEventSequenceSchema,
  through: RuntimeEventSequenceSchema,
};

const RUNTIME_EVENT_SPAN_PAGE = z
  .array(RuntimeEventWireEnvelopeSchema)
  .min(1)
  .max(500);

// ADR-167 D5 amendment (2026-09-23): mirror of the supervisor's
// `GET /runtime-events/span` body. Envelopes parse exactly as SSE ones do. The
// cursor rules make a page that cannot advance a parse failure: a host that
// answered one would otherwise be re-read until the caller's abort.
export const RuntimeEventSpanSchema = z
  .discriminatedUnion("state", [
    z
      .object({
        ...RUNTIME_EVENT_SPAN_BOUNDS,
        state: z.literal("complete"),
        nextAfter: z.null(),
        events: RUNTIME_EVENT_SPAN_PAGE,
      })
      .strict(),
    z
      .object({
        ...RUNTIME_EVENT_SPAN_BOUNDS,
        state: z.literal("partial"),
        nextAfter: RuntimeEventSequenceSchema,
        events: RUNTIME_EVENT_SPAN_PAGE,
      })
      .strict(),
    z
      .object({
        ...RUNTIME_EVENT_SPAN_BOUNDS,
        state: z.literal("unavailable"),
        reason: z.enum([
          "replay_floor_lost",
          "stream_identity_changed",
          "beyond_emitted",
        ]),
        nextAfter: z.null(),
        events: z.array(RuntimeEventEnvelopeSchema).max(0),
      })
      .strict(),
  ])
  .superRefine((span, context) => {
    if (span.state === "unavailable") return;
    const cursors = [span.after, span.through, span.nextAfter];

    // A field that failed its own schema already carries an issue.
    if (cursors.some((cursor) => cursor !== null && !SEQUENCE.test(cursor)))
      return;
    const last = span.events.at(-1)?.sequence;
    const valid =
      span.state === "complete"
        ? last === span.through
        : last === span.nextAfter &&
          BigInt(span.after) < BigInt(span.nextAfter) &&
          BigInt(span.nextAfter) < BigInt(span.through);

    if (!valid)
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["nextAfter"],
        message: "span page cursor does not advance to its last row",
      });
  });
