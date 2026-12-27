import { createHash } from "node:crypto";

import { z } from "zod";

import { ACP_CONTEXT_UPDATE_TYPES } from "../../runtime/acp-context";
import { parseCommandEventPayloadV2 } from "../../runtime/command-evidence";
import { redactEvidenceText } from "../../runtime/evidence-redaction";
import { parseIsolationApplied } from "../../runtime/execution-isolation";
import { containsHostFilesystemPath } from "../../runtime/host-path-safety";
import { isWorkspaceTerminalEnvelope, type WorkspaceTerminalEnvelope } from "../../runtime/workspace-prepare";

import { ACP_SLOT_PATTERN } from "./isolation-sqlite-helpers";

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

export const MAX_RUNTIME_EVENT_BYTES = 1_048_576;
export const MAX_RUNTIME_EVENT_DEPTH = 16;
export const MAX_RUNTIME_EVENT_KEYS = 256;
export const MAX_RUNTIME_EVENT_ARRAY = 1_024;
export const MAX_RUNTIME_EVENT_STRING_BYTES = 65_536;

const SEQUENCE = /^(0|[1-9][0-9]{0,18})$/;
// The default identity is `eh_<uuid-without-dashes>`, but a pinned local
// identity is deliberately allowed by the execution-host contract too.
const HOST_KEY = /^[A-Za-z0-9_-]{8,64}$/;
const HOST_SESSION_ID = /^[A-Za-z0-9._-]{1,128}$/;
const SECRET_KEY =
  /authorization|cookie|(^|[_-])(access|refresh|auth)?token(s)?$|secret|password|api[_-]?key|headers|environment|^env$/i;

export const PROTECTED_SESSION_CREATED_SCHEMA = "maister.session.created.v2";

const acpApplication = z.unknown().transform((value, context) => {
  try {
    const proof = parseIsolationApplied(value);
    if (proof.owner.kind === "acp_session") return proof;
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
  }
  context.addIssue({ code: "custom", message: "invalid ACP isolation application proof" });

  return z.NEVER;
});
const protectedCreationFields = {
  acpSessionId: z.string().min(1).max(128),
  steeringSupported: z.boolean(),
  isolationApplied: acpApplication,
};
export const ProtectedSessionCreateResultSchema = z.strictObject({
  sessionId: z.uuid(),
  ...protectedCreationFields,
}).refine(({ sessionId, isolationApplied }) => sessionId === isolationApplied.hostSessionId);
export type ProtectedSessionCreateResult = z.infer<typeof ProtectedSessionCreateResultSchema>;

export const ProtectedSessionCreatedPayloadSchema = z.strictObject({
  createdByCommandId: z.uuid(),
  adapter: z.enum(["claude", "codex", "gemini", "opencode", "mimo", "agy"]),
  sessionName: z.string().regex(ACP_SLOT_PATTERN),
  windowAdvisory: z.literal("window_unverified").optional(),
  ...protectedCreationFields,
}).refine(({ createdByCommandId, sessionName, isolationApplied }) =>
  isolationApplied.owner.kind === "acp_session" &&
  isolationApplied.owner.commandId === createdByCommandId &&
  isolationApplied.owner.slot === sessionName);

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
  PROTECTED_SESSION_CREATED_SCHEMA,
] as const;

const EVENT_SCHEMA_PAIRS = new Map(
  RUNTIME_EVENT_TYPES.map((eventType, index) => [
    eventType,
    RUNTIME_EVENT_PAYLOAD_SCHEMAS[index],
  ]),
);

export const RuntimeEventSequenceSchema = z
  .string()
  .regex(SEQUENCE)
  .refine(
    (value) =>
      SEQUENCE.test(value) && BigInt(value) <= 9_223_372_036_854_775_807n,
    "sequence exceeds signed BIGINT",
  );

export const RuntimeEventEnvelopeSchema = z
  .object({
    envelopeVersion: z.literal(1),
    eventId: z.string().guid(),
    hostKey: z.string().regex(HOST_KEY),
    hostBootId: z.string().guid(),
    streamId: z.string().guid(),
    sequence: RuntimeEventSequenceSchema,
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
    } else if (value.payloadSchema === PROTECTED_SESSION_CREATED_SCHEMA) {
      const parsed = ProtectedSessionCreatedPayloadSchema.safeParse(value.payload);
      const proof = parsed.success ? parsed.data.isolationApplied : null;

      if (value.eventType !== "session.created" || !proof || proof.owner.kind !== "acp_session" ||
        proof.owner.runId !== value.runId || proof.owner.assignmentId !== value.assignmentId ||
        proof.owner.assignmentEpoch !== value.assignmentEpoch || proof.hostSessionId !== value.hostSessionId ||
        proof.target.hostKey !== value.hostKey || proof.target.bootId !== value.hostBootId)
        context.addIssue({ code: "custom", path: ["payload"], message: "invalid protected session creation evidence" });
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
      (value.eventType === "session.created" && Object.hasOwn(value.payload, "isolationApplied")) ||
      EVENT_SCHEMA_PAIRS.get(value.eventType) !== value.payloadSchema
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["payloadSchema"],
        message: "payloadSchema does not match eventType or referenced content",
      });
    }
    try {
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
  });

export type RuntimeEventEnvelope = z.infer<typeof RuntimeEventEnvelopeSchema>;
export const RuntimeEventWireEnvelopeSchema = z.union([
  RuntimeEventEnvelopeSchema,
  z.custom<WorkspaceTerminalEnvelope>(isWorkspaceTerminalEnvelope),
]);
export type RuntimeEventType = (typeof RUNTIME_EVENT_TYPES)[number];
export type RuntimeEventPayloadSchema =
  (typeof RUNTIME_EVENT_PAYLOAD_SCHEMAS)[number];

export type RuntimeEventDraft = {
  runId: string;
  assignmentId: string;
  assignmentEpoch: number;
  hostSessionId: string | null;
  eventType: RuntimeEventType;
  occurredAt: string;
  payload: Record<string, unknown>;
};

type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

function encodedByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function normalizeJsonValue(value: unknown): JsonValue {
  let serialized: string | undefined;

  try {
    serialized = JSON.stringify(value);
  } catch (error) {
    throw new Error(
      `runtime event payload is not JSON serializable: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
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
  if (value === null || typeof value === "boolean" || typeof value === "number")
    return;
  if (typeof value === "string") {
    if (Buffer.byteLength(value, "utf8") > MAX_RUNTIME_EVENT_STRING_BYTES) {
      throw new Error("runtime event payload string exceeds maximum bytes");
    }

    return;
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_RUNTIME_EVENT_ARRAY) {
      throw new Error("runtime event payload array exceeds maximum items");
    }
    for (const entry of value) assertJsonValue(entry, depth + 1);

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
  for (const [, entry] of entries) assertJsonValue(entry, depth + 1);
}

function redactValue(value: JsonValue): JsonValue {
  if (typeof value === "string") {
    return containsHostFilesystemPath(value)
      ? "[REDACTED_HOST_PATH]"
      : redactEvidenceText(value).text;
  }
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !SECRET_KEY.test(key))
        .map(([key, entry]) => [key, redactValue(entry)]),
    );
  }

  return value;
}

function assertNoUnsafePayloadValue(value: JsonValue, key?: string): void {
  if (key && SECRET_KEY.test(key)) {
    throw new Error(
      `runtime event payload contains a secret-bearing key: ${key}`,
    );
  }
  if (typeof value === "string" && containsHostFilesystemPath(value)) {
    throw new Error("runtime event payload contains a host filesystem path");
  }
  if (Array.isArray(value)) {
    for (const entry of value) assertNoUnsafePayloadValue(entry);

    return;
  }
  if (value && typeof value === "object") {
    for (const [entryKey, entry] of Object.entries(value)) {
      assertNoUnsafePayloadValue(entry, entryKey);
    }
  }
}

export function assertRuntimeEventPayloadSafe(
  value: unknown,
): asserts value is Record<string, JsonValue> {
  assertJsonValue(value, 0);
  if (!value || Array.isArray(value) || typeof value !== "object") {
    throw new Error("runtime event payload must be an object");
  }
  assertNoUnsafePayloadValue(value);
  if (encodedByteLength(value) > MAX_RUNTIME_EVENT_BYTES) {
    throw new Error("runtime event payload exceeds maximum encoded bytes");
  }
}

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
  const redacted = redactValue(normalized) as Record<string, JsonValue>;

  if (encodedByteLength(redacted) > MAX_RUNTIME_EVENT_BYTES) {
    throw new Error("runtime event payload exceeds maximum encoded bytes");
  }

  return redacted;
}

export function payloadSchemaForRuntimeEvent(
  eventType: RuntimeEventType,
): RuntimeEventPayloadSchema {
  const payloadSchema = EVENT_SCHEMA_PAIRS.get(eventType);

  if (!payloadSchema) {
    throw new Error(`no payload schema is registered for ${eventType}`);
  }

  return payloadSchema as RuntimeEventPayloadSchema;
}

export function buildRuntimeEventEnvelope(input: {
  hostKey: string;
  hostBootId: string;
  streamId: string;
  sequence: string;
  draft: RuntimeEventDraft;
}): RuntimeEventEnvelope {
  const protectedCreation = input.draft.eventType === "session.created" &&
    Object.hasOwn(input.draft.payload, "isolationApplied");
  // The application digest covers the proof byte-for-byte in canonical JSON.
  // Unsafe protected input fails validation instead of being rewritten.
  const payload = protectedCreation ? input.draft.payload : redactRuntimeEventPayload(input.draft.payload);
  const envelope = {
    envelopeVersion: 1 as const,
    eventId: deterministicRuntimeEventId({
      hostKey: input.hostKey,
      streamId: input.streamId,
      sequence: input.sequence,
    }),
    hostKey: input.hostKey,
    hostBootId: input.hostBootId,
    streamId: input.streamId,
    sequence: input.sequence,
    runId: input.draft.runId,
    assignmentId: input.draft.assignmentId,
    assignmentEpoch: input.draft.assignmentEpoch,
    hostSessionId: input.draft.hostSessionId,
    eventType: input.draft.eventType,
    occurredAt: input.draft.occurredAt,
    payloadSchema:
      protectedCreation
        ? PROTECTED_SESSION_CREATED_SCHEMA
        : payload.contentRef !== undefined
        ? "maister.session.content.v2"
        : input.draft.eventType === "session.command" &&
            payload.requestSchema === "maister.command.request.v2"
          ? "maister.session.command.v2"
          : payloadSchemaForRuntimeEvent(input.draft.eventType),
    payload,
  };
  const parsed = RuntimeEventEnvelopeSchema.parse(envelope);

  if (encodedByteLength(parsed) > MAX_RUNTIME_EVENT_BYTES) {
    throw new Error("runtime event envelope exceeds maximum encoded bytes");
  }

  return parsed;
}

export const RuntimeEventAckSchema = z
  .object({
    streamId: z.string().guid(),
    throughSequence: RuntimeEventSequenceSchema,
  })
  .strict();

export type RuntimeEventAck = z.infer<typeof RuntimeEventAckSchema>;

// ADR-167 D5 amendment (2026-09-23): the read-only span a manager verifies to
// settle a finished turn before the shared stream is ingested.
export const RuntimeEventSpanQuerySchema = z
  .object({
    streamId: z.string().guid(),
    after: RuntimeEventSequenceSchema,
    through: RuntimeEventSequenceSchema,
  })
  .strict()
  // Zod 3 still runs an object refinement after a field regex failed.
  .refine(
    (query) =>
      !SEQUENCE.test(query.after) ||
      !SEQUENCE.test(query.through) ||
      BigInt(query.after) < BigInt(query.through),
  );

const RUNTIME_EVENT_SPAN_BOUNDS = {
  streamId: z.string().guid(),
  after: RuntimeEventSequenceSchema,
  through: RuntimeEventSequenceSchema,
};

export const RuntimeEventSpanSchema = z.discriminatedUnion("state", [
  z
    .object({
      ...RUNTIME_EVENT_SPAN_BOUNDS,
      state: z.literal("complete"),
      nextAfter: z.null(),
      events: z.array(RuntimeEventWireEnvelopeSchema).max(500),
    })
    .strict(),
  z
    .object({
      ...RUNTIME_EVENT_SPAN_BOUNDS,
      state: z.literal("partial"),
      nextAfter: RuntimeEventSequenceSchema,
      events: z.array(RuntimeEventWireEnvelopeSchema).min(1).max(500),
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
]);

export type RuntimeEventSpan = z.infer<typeof RuntimeEventSpanSchema>;

function uuidFromSha1(hash: Buffer): string {
  const bytes = Buffer.from(hash.subarray(0, 16));

  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");

  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function deterministicRuntimeEventId(input: {
  hostKey: string;
  streamId: string;
  sequence: string;
}): string {
  const namespace = Buffer.from("6ba7b8119dad11d180b400c04fd430c8", "hex");
  const name = `urn:maister:execution-event:host:${encodeURIComponent(input.hostKey)}:stream:${encodeURIComponent(input.streamId)}:sequence:${encodeURIComponent(input.sequence)}`;

  return uuidFromSha1(
    createHash("sha1")
      .update(namespace.toString("hex"), "hex")
      .update(name, "utf8")
      .digest(),
  );
}
