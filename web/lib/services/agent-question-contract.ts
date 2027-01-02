import type { FormSchema } from "@/lib/config.schema";
import type { MediaStructuredAsk, StructuredAsk } from "@/lib/structured-ask";

import { z } from "zod";

import { formSchemaSchema } from "@/lib/config.schema";
import { MaisterError } from "@/lib/errors-core";
import {
  structuredAskSchema,
  versionedStructuredAskPublicationSchema,
} from "@/lib/structured-ask";

// Legacy forms share the storage envelope with server-owned checkpoint data.
const checkpointKeys = [
  "agentPrompt", "supervisorSessionId", "parkedWorkspaceSnapshot",
  "flowQuestion", "taskQuestionMediaAssignmentId", "structuredAsk",
];
const answerMetadataKeys = new Set(["_agentResume", "_closed", "_audit", "_delivery"]);

export function hasReservedAnswerMetadata(
  value: Record<string, unknown>,
  storedSchema: unknown,
): boolean {
  return Object.keys(value).some((key) => {
    if (key !== "_delivery") return answerMetadataKeys.has(key);
    // Historical forms could require a user answer under this name.
    // Only a persisted declaration can authorize it on submission or replay.
    const form = formSchemaSchema.safeParse(storedSchema);

    return !form.success || !form.data.fields.some((field) => field.name === key);
  });
}

function validLegacyQuestionForm(form: FormSchema): boolean {
  return form.kind !== "structured_ask" &&
    !checkpointKeys.some((key) => Object.hasOwn(form, key)) &&
    !form.fields.some((field) => answerMetadataKeys.has(field.name));
}

const legacyHumanAskFormSchema = formSchemaSchema
  .extend({ schemaVersion: z.literal(1) })
  .refine(validLegacyQuestionForm, {
    message: "A legacy question must not declare checkpoint, answer or Structured Ask metadata",
  });

export const humanAskFormSchema = z.union([
  structuredAskSchema,
  legacyHumanAskFormSchema,
]);
export type HumanAskForm = FormSchema | StructuredAsk;

export function isStructuredAskForm(
  form: HumanAskForm | MediaStructuredAsk,
): form is z.infer<typeof structuredAskSchema> {
  return form.kind === "structured_ask" && "version" in form && form.version === 1;
}

export function storeHumanAskForm(
  form: HumanAskForm | MediaStructuredAsk,
): Record<string, unknown> {
  if (form.kind === "structured_ask") return { structuredAsk: form };
  if (!("fields" in form) || !validLegacyQuestionForm(form)) {
    throw new MaisterError("CONFIG", "Question contains reserved metadata");
  }
  return form;
}

export function humanAskSchemaIssues(
  error: z.ZodError,
): readonly z.core.$ZodIssue[] {
  return error.issues.flatMap((issue) => {
    if (issue.code !== "invalid_union" || issue.path[0] !== "schema")
      return [issue];
    const legacy = issue.errors[1] ?? [];

    return legacy.map((detail) => ({
      ...detail,
      path: [...issue.path, ...detail.path],
    }));
  });
}

export const SCOPED_HUMAN_ASK_MAX_BYTES = 64 * 1024;
export const ASSIGNED_QUESTION_CONTINUATION_VERSION = 1 as const;
export const CONTINUATION_INSTRUCTION_MAX_CHARS = 2_000;
export const ASSIGNED_QUESTION_DISPOSITIONS = [
  "resume",
  "new_attempt",
  "record_only",
  "human_choice",
] as const;
export type AssignedQuestionDisposition =
  (typeof ASSIGNED_QUESTION_DISPOSITIONS)[number];
export const ASSIGNED_QUESTION_CHOSEN_DISPOSITIONS = [
  "resume",
  "new_attempt",
  "record_only",
] as const;
export type AssignedQuestionChosenDisposition =
  (typeof ASSIGNED_QUESTION_CHOSEN_DISPOSITIONS)[number];

const taskHumanAskBaseSchema = z
  .object({
    question: z.string().min(1).max(10_000),
    schema: humanAskFormSchema.describe(
      "Use Structured Ask v1 with kind, version, and ordered sections for a flat round. Existing schemaVersion:1 forms are supported. Ask dependent questions in separate rounds.",
    ),
    reTriggerMode: z.enum(["agent", "triage"]).default("agent"),
    requestKey: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe(
        "Per-turn idempotency key (required when continuationVersion is 1 or for assigned primary task runs).",
      ),
    continuationVersion: z
      .literal(ASSIGNED_QUESTION_CONTINUATION_VERSION)
      .meta({ type: "integer" })
      .optional()
      .describe(
        "Versioned assigned-task continuation contract (1). Omit for legacy non-assigned callers.",
      ),
    continuationDisposition: z
      .enum(ASSIGNED_QUESTION_DISPOSITIONS)
      .optional()
      .describe(
        "Requested continuation disposition after the human answers (resume, new_attempt, record_only, or human_choice).",
      ),
    continuationInstruction: z
      .string()
      .min(1)
      .max(CONTINUATION_INSTRUCTION_MAX_CHARS)
      .regex(/\S/)
      .optional()
      .describe(
        "Optional bounded (1..2000 chars) untrusted continuation context frozen at ask creation.",
      ),
  })
  .strict();

/** The Human-ask HTTP body and generated MCP input share this form grammar. */
export const humanAskBodySchema = taskHumanAskBaseSchema;

const continuationFields = ["continuationVersion", "continuationDisposition", "continuationInstruction"] as const;

// Mirror the reason-specific HTTP checks in both generated task catalogs.
const taskContinuationConditions = {
  if: { anyOf: continuationFields.map((field) => ({ required: [field] })) },
  then: {
    required: ["requestKey"],
    properties: {
      requestKey: { pattern: "\\S" },
      reTriggerMode: { const: "agent" },
    },
  },
};

export const askHumanToolInputSchema = humanAskBodySchema.extend({
  slug: z.string(),
  taskId: z.string(),
}).register(z.globalRegistry, taskContinuationConditions);

export const versionedTaskHumanAskBodySchema = humanAskBodySchema.extend({
  schema: z.union([versionedStructuredAskPublicationSchema, legacyHumanAskFormSchema]),
});
export const versionedTaskAskHumanToolSchema = versionedTaskHumanAskBodySchema.extend({
  slug: z.string(),
  taskId: z.string(),
}).register(z.globalRegistry, taskContinuationConditions);

export type TaskHumanAskValidationFailure = Readonly<{
  ok: false;
  reason:
    | "unsupported_continuation_version"
    | "contradictory_triage_mode"
    | "request_key_required"
    | "continuation_instruction_invalid"
    | "human_ask_body_invalid";
  message: string;
  issues?: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; code: string }>;
}>;

export type ValidatedTaskHumanAskBody =
  | z.infer<typeof humanAskBodySchema>
  | z.infer<typeof versionedTaskHumanAskBodySchema>;

export function validateTaskHumanAskBody(
  rawBody: unknown,
):
  | Readonly<{ ok: true; data: ValidatedTaskHumanAskBody }>
  | TaskHumanAskValidationFailure {
  if (rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)) {
    const obj = rawBody as Record<string, unknown>;

    if (
      obj.continuationVersion !== undefined &&
      obj.continuationVersion !== ASSIGNED_QUESTION_CONTINUATION_VERSION
    ) {
      return {
        ok: false,
        reason: "unsupported_continuation_version",
        message: "Unsupported assigned-question continuationVersion; expected 1",
      };
    }

    const hasContinuationField = continuationFields.some((field) => obj[field] !== undefined);

    if (obj.reTriggerMode === "triage" && hasContinuationField) {
      return {
        ok: false,
        reason: "contradictory_triage_mode",
        message:
          'reTriggerMode="triage" cannot be combined with assigned-task continuation fields',
      };
    }

    if (
      typeof obj.continuationInstruction === "string" &&
      (obj.continuationInstruction.trim().length === 0 ||
        obj.continuationInstruction.length > CONTINUATION_INSTRUCTION_MAX_CHARS)
    ) {
      return {
        ok: false,
        reason: "continuation_instruction_invalid",
        message:
          "continuationInstruction must contain 1..2000 non-whitespace characters",
      };
    }

    if (
      hasContinuationField &&
      (typeof obj.requestKey !== "string" || obj.requestKey.trim().length === 0)
    ) {
      return {
        ok: false,
        reason: "request_key_required",
        message: "Assigned task continuations require a nonblank requestKey",
      };
    }
  }

  const legacy = humanAskBodySchema.safeParse(rawBody);
  const parsed = legacy.success
    ? legacy
    : versionedTaskHumanAskBodySchema.safeParse(rawBody);

  if (!parsed.success) {
    return {
      ok: false,
      reason: "human_ask_body_invalid",
      message:
        "Invalid Human-ask body: use the owner-supported Structured Ask or MAIster form schema",
      issues: humanAskSchemaIssues(parsed.error)
        .slice(0, 16)
        .map(({ path, code }) => ({ path, code })),
    };
  }

  return { ok: true, data: parsed.data };
}

export const scopedHumanAskBodySchema = taskHumanAskBaseSchema
  .omit({
    reTriggerMode: true,
    requestKey: true,
    continuationVersion: true,
    continuationDisposition: true,
    continuationInstruction: true,
  })
  .extend({ requestKey: z.string().min(1).max(128) });
export const versionedScopedHumanAskBodySchema =
  scopedHumanAskBodySchema.extend({
    schema: z.union([versionedStructuredAskPublicationSchema, legacyHumanAskFormSchema]),
  });
export const privateHumanAskBodySchema = versionedScopedHumanAskBodySchema.extend({
  sourceRunId: z.string().min(1).max(128).optional(),
});
export const STRUCTURED_ASK_VERSION_UNAVAILABLE =
  "structured_ask_version_unavailable";

export function parseScopedHumanAsk(
  raw: unknown,
  invalidMessage: string,
): ScopedHumanAskBody {
  const current = scopedHumanAskBodySchema.safeParse(raw);

  if (current.success) return current.data;
  const versioned = versionedScopedHumanAskBodySchema.safeParse(raw);

  if (versioned.success) return versioned.data;

  throw new MaisterError("CONFIG", invalidMessage);
}

export type ScopedHumanAskBody =
  | z.infer<typeof scopedHumanAskBodySchema>
  | z.infer<typeof versionedScopedHumanAskBodySchema>;

export type PrivateHumanAskBody = z.infer<typeof privateHumanAskBodySchema>;

export function isMediaStructuredAsk(
  form: HumanAskForm | MediaStructuredAsk,
): form is MediaStructuredAsk {
  return (
    form.kind === "structured_ask" && "version" in form && form.version === 2
  );
}

export type HumanAskBody = z.infer<typeof humanAskBodySchema>;
