import { z } from "zod";

import { isLiteralRepositoryPath } from "../../runtime/repository-path";

import { postgresTextSchema } from "@/lib/text-schema";

export const STRUCTURED_ASK_ENGINE_MIN = "3.16.0";
export const MEDIA_STRUCTURED_ASK_ENGINE_MIN = "3.17.0";

const MAX_QUESTIONS = 32;
const MAX_TEXT_LENGTH = 4096;
const NOTE_LENGTH = 2000;
const ANSWER_SCALE = 1_000_000;
const fieldId = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/);

function boundedText(limit: number): z.ZodString {
  return postgresTextSchema
    .refine(
      (text) => Array.from(text).length <= limit,
      "Text exceeds its character limit",
    )
    .meta({ maxLength: limit });
}

const label = boundedText(256).regex(/\S/);
const description = boundedText(1000).regex(/\S/);
const valueId = boundedText(256).regex(/\S/);
const rankingItem = z.strictObject({ id: valueId, label });
const choice = z.union([
  z.strictObject({ value: valueId }),
  z.strictObject({ custom: valueId }),
]);
const choiceOption = z.strictObject({
  value: valueId,
  label,
  description: description.optional(),
  recommended: z.boolean().optional(),
  pros: z.array(description).max(8).optional(),
  cons: z.array(description).max(8).optional(),
  consequence: description.optional(),
});

function withinScale(value: number): boolean {
  const scaled = Math.round(value * ANSWER_SCALE);

  return Number.isSafeInteger(scaled) && scaled / ANSWER_SCALE === value;
}

const numericValue = z.number().refine(withinScale, {
  message: "Expected a finite number with at most six decimal places",
});
const dateValue = z.iso.date();
const timeValue = z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/);
function canonicalInstant(value: string): string {
  return new Date(value).toISOString().replace(/\.000Z$/, "Z");
}
const dateTimeValue = z.iso
  .datetime({ offset: true, precision: 0 })
  .refine(
    (value) => Number.isFinite(Date.parse(value)) && /^\d{4}-/.test(canonicalInstant(value)),
    "Expected an ISO instant with a valid offset",
  );

const core = {
  id: fieldId,
  label,
  required: z.boolean(),
  description: description.optional(),
};

function questionCore<T extends string, S extends z.ZodType>(
  type: T,
  answer: S,
) {
  return {
    ...core,
    type: z.literal(type),
    defaultValue: answer.optional(),
    recommended: answer.optional(),
  };
}

const selection = {
  options: z.array(choiceOption).min(1).max(32),
  allowCustom: z.boolean().optional(),
};
const lengths = {
  minLength: z.number().int().min(0).max(MAX_TEXT_LENGTH).optional(),
  maxLength: z.number().int().min(0).max(MAX_TEXT_LENGTH).optional(),
  placeholder: boundedText(256).optional(),
  pattern: z.string().min(1).max(64).optional(),
};
const numberControls = {
  step: numericValue.positive().optional(),
  unit: boundedText(32).optional(),
};
const textValue = boundedText(MAX_TEXT_LENGTH);
const lookupMode = z.enum(["single", "multiple"]);

export const structuredAskCatalogSchema = z.enum([
  "projects",
  "tasks",
  "branches",
  "repo_files",
  "users",
  "runners",
  "flows",
  "brain_records",
]);
const lookupSource = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("server"),
    catalog: structuredAskCatalogSchema,
  }),
  z.strictObject({
    kind: z.literal("static"),
    options: z.array(rankingItem).min(1).max(256),
  }),
]);

const questionSchema = z.discriminatedUnion("type", [
  z.strictObject({ ...questionCore("single_select", choice), ...selection }),
  z.strictObject({
    ...questionCore("multi_select", z.array(choice).max(32)),
    ...selection,
  }),
  z.strictObject({ ...questionCore("text", textValue), ...lengths }),
  z.strictObject({ ...questionCore("textarea", textValue), ...lengths }),
  z.strictObject({
    ...questionCore("number", numericValue),
    ...numberControls,
    min: numericValue.optional(),
    max: numericValue.optional(),
  }),
  z.strictObject({
    ...questionCore("range", numericValue),
    ...numberControls,
    min: numericValue,
    max: numericValue,
  }),
  z.strictObject({
    ...questionCore("date", dateValue),
    min: dateValue.optional(),
    max: dateValue.optional(),
  }),
  z.strictObject({
    ...questionCore("time", timeValue),
    min: timeValue.optional(),
    max: timeValue.optional(),
  }),
  z.strictObject({
    ...questionCore("datetime", dateTimeValue),
    min: dateTimeValue.optional(),
    max: dateTimeValue.optional(),
  }),
  z.strictObject({
    ...questionCore("boolean", z.boolean()),
    trueLabel: label.optional(),
    falseLabel: label.optional(),
  }),
  z.strictObject({
    ...questionCore("ranking", z.array(valueId).min(2).max(32)),
    items: z.array(rankingItem).min(2).max(32),
  }),
  z.strictObject({
    ...questionCore("lookup", z.union([valueId, z.array(valueId).max(32)])),
    mode: lookupMode,
    source: lookupSource,
  }),
]);

const repoPath = boundedText(4096).regex(/\S/);
const line = z.number().int().positive();
const contextReference = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("file"), path: repoPath }),
  z.strictObject({
    kind: z.literal("hunk"),
    path: repoPath,
    startLine: line,
    endLine: line,
  }),
  z.strictObject({
    kind: z.literal("task"),
    key: boundedText(128).regex(/^[A-Z][A-Z0-9_-]*-[1-9][0-9]*$/),
  }),
  z.strictObject({
    kind: z.literal("brain_record"),
    recordId: valueId,
    revisionId: valueId,
  }),
]);

type AskQuestion = z.infer<typeof questionSchema>;
export type StructuredAskQuestion = AskQuestion;

type PatternAtom = { matches: RegExp; min: number; max: number };
const patternToken =
  /(?:(\[[A-Za-z0-9_ .:+\/-]+\])|([A-Za-z0-9_ .:\/-]))(?:\{(\d{1,2})(?:,(\d{1,2}))?\})?/y;

function compilePattern(pattern: string): PatternAtom[] | null {
  const atoms: PatternAtom[] = [];
  // A sticky scanner advances through one bounded literal or class at a time.
  const scanner = new RegExp(patternToken);

  while (scanner.lastIndex < pattern.length) {
    const token = scanner.exec(pattern);

    if (!token) return null;
    const [, characterClass, literal, rawMin, rawMax] = token;
    const min = rawMin === undefined ? 1 : Number(rawMin);
    const max = rawMax === undefined ? min : Number(rawMax);

    if (min > max || max > 32) return null;
    try {
      const source = characterClass ?? (literal === "." ? "\\." : literal);

      atoms.push({ matches: new RegExp(source), min, max });
    } catch (error) {
      if (error instanceof SyntaxError) return null;
      throw error;
    }
  }

  return atoms;
}

function matchesPattern(value: string, atoms: readonly PatternAtom[]): boolean {
  let positions = new Set([0]);

  for (const { matches, min, max } of atoms) {
    const next = new Set<number>();

    for (const start of positions) {
      if (min === 0) next.add(start);
      for (let count = 1; count <= max; count += 1) {
        const current = value[start + count - 1];

        if (current === undefined || !matches.test(current)) break;
        if (count >= min) next.add(start + count);
      }
    }
    positions = next;
  }

  return positions.has(value.length);
}

function unique(items: readonly string[]): boolean {
  return new Set(items).size === items.length;
}

function boundsValid<T extends number | string>(
  min: T | undefined,
  max: T | undefined,
): boolean {
  return min === undefined || max === undefined || min <= max;
}

function inBounds<T extends number | string>(
  value: T,
  min: T | undefined,
  max: T | undefined,
): boolean {
  return boundsValid(min, value) && boundsValid(value, max);
}

function validChoice(
  value: unknown,
  question: Extract<AskQuestion, { type: "single_select" | "multi_select" }>,
): boolean {
  const result = choice.safeParse(value);

  if (!result.success) return false;
  if ("custom" in result.data) return question.allowCustom === true;
  const selected = result.data.value;

  return question.options.some(({ value: id }) => id === selected);
}

function validSelection(
  value: unknown,
  question: Extract<AskQuestion, { type: "multi_select" }>,
): boolean {
  const parsed = z.array(choice).max(32).safeParse(value);

  return (
    parsed.success &&
    (!question.required || parsed.data.length > 0) &&
    unique(
      parsed.data.map((option) =>
        "value" in option ? `value:${option.value}` : `custom:${option.custom}`,
      ),
    ) &&
    parsed.data.every((option) => validChoice(option, question))
  );
}

function validLookup(
  value: unknown,
  question: Extract<AskQuestion, { type: "lookup" }>,
): boolean {
  const parsed = (
    question.mode === "single" ? valueId : z.array(valueId).max(32)
  ).safeParse(value);

  if (!parsed.success) return false;
  const selected =
    typeof parsed.data === "string" ? [parsed.data] : parsed.data;
  const { source } = question;

  return (
    (!question.required || selected.length > 0) &&
    unique(selected) &&
    (source.kind === "server" ||
      selected.every((id) => source.options.some((option) => option.id === id)))
  );
}

function validText(
  value: unknown,
  question: Extract<AskQuestion, { type: "text" | "textarea" }>,
): boolean {
  if (!textValue.safeParse(value).success || typeof value !== "string")
    return false;
  if (question.required && !value.trim()) return false;
  if (
    !inBounds(Array.from(value).length, question.minLength, question.maxLength)
  )
    return false;
  if (question.pattern === undefined) return true;
  const pattern = compilePattern(question.pattern);

  return pattern !== null && matchesPattern(value, pattern);
}

function validNumeric(
  value: unknown,
  question: Extract<AskQuestion, { type: "number" | "range" }>,
): boolean {
  const { min, max, step } = question;

  if (
    typeof value !== "number" ||
    !withinScale(value) ||
    !inBounds(value, min, max)
  )
    return false;
  const scaled = (number: number): bigint =>
    BigInt(Math.round(number * ANSWER_SCALE));

  return (
    step === undefined ||
    (scaled(value) - scaled(min ?? 0)) % scaled(step) === 0n
  );
}

function instant(value: string | undefined): number | undefined {
  return value === undefined ? undefined : Date.parse(value);
}

function validAnswer(value: unknown, question: VersionedQuestion): boolean {
  switch (question.type) {
    case "file":
    case "image":
      return attachmentAnswerSchema.safeParse(value).success;
    case "single_select":
      return validChoice(value, question);
    case "multi_select":
      return validSelection(value, question);
    case "text":
    case "textarea":
      return validText(value, question);
    case "number":
    case "range":
      return validNumeric(value, question);
    case "date":
      return (
        typeof value === "string" &&
        dateValue.safeParse(value).success &&
        inBounds(value, question.min, question.max)
      );
    case "time":
      return (
        typeof value === "string" &&
        timeValue.safeParse(value).success &&
        inBounds(value, question.min, question.max)
      );
    case "datetime":
      return (
        typeof value === "string" &&
        dateTimeValue.safeParse(value).success &&
        inBounds(
          Date.parse(value),
          instant(question.min),
          instant(question.max),
        )
      );
    case "boolean":
      return typeof value === "boolean";
    case "ranking": {
      const selected = z.array(valueId).max(32).safeParse(value);

      return (
        selected.success &&
        selected.data.length === question.items.length &&
        unique(selected.data) &&
        selected.data.every((id) =>
          question.items.some((item) => item.id === id),
        )
      );
    }
    case "lookup":
      return validLookup(value, question);
  }
}

function validQuestion(question: AskQuestion): boolean {
  switch (question.type) {
    case "single_select":
    case "multi_select":
      return (
        unique(question.options.map(({ value }) => value)) &&
        (question.type === "multi_select" ||
          question.options.filter((option) => option.recommended).length <= 1)
      );
    case "text":
    case "textarea":
      return (
        boundsValid(question.minLength, question.maxLength) &&
        (question.pattern === undefined ||
          compilePattern(question.pattern) !== null)
      );
    case "number":
    case "range":
    case "date":
    case "time":
      return boundsValid(question.min, question.max);
    case "datetime":
      return boundsValid(instant(question.min), instant(question.max));
    case "ranking":
      return unique(question.items.map(({ id }) => id));
    case "lookup":
      return (
        question.source.kind === "server" ||
        unique(question.source.options.map(({ id }) => id))
      );
    case "boolean":
      return true;
  }
}

const v1Declaration = z.strictObject({
  kind: z.literal("structured_ask"),
  version: z.literal(1),
  sections: z
    .array(
      z.strictObject({
        title: label,
        description: description.optional(),
        questions: z.array(questionSchema).min(1).max(MAX_QUESTIONS),
      }),
    )
    .min(1)
    .max(8),
  contextRefs: z.array(contextReference).max(16).optional(),
});

const literalMediaPath = repoPath.refine(
  isLiteralRepositoryPath,
  "Expected a literal repository path",
);
const [fileRef, hunkRef, ...otherRefs] = contextReference.options;
const mediaContextReference = z.discriminatedUnion("kind", [
  fileRef.extend({ path: literalMediaPath }),
  hunkRef.extend({ path: literalMediaPath }),
  ...otherRefs,
  z.strictObject({ kind: z.literal("workspace_file"), path: literalMediaPath }),
]);
const mediaFieldEvidence = {
  contextRefs: z.array(mediaContextReference).max(16).optional(),
  attachments: z
    .array(
      z.discriminatedUnion("kind", [
        z.strictObject({
          kind: z.literal("run_attachment"),
          attachmentId: valueId,
        }),
        z.strictObject({
          kind: z.literal("product_artifact_revision"),
          revisionId: valueId,
        }),
      ]),
    )
    .max(16)
    .optional(),
};
const mediaQuestionSchema = z.discriminatedUnion("type", [
  z.strictObject({ ...core, ...mediaFieldEvidence, type: z.literal("file") }),
  z.strictObject({ ...core, ...mediaFieldEvidence, type: z.literal("image") }),
  ...questionSchema.options.map((question) =>
    question.extend(mediaFieldEvidence),
  ),
]);
export const mediaStructuredAskDeclarationSchema = z.strictObject({
  kind: z.literal("structured_ask"),
  version: z.literal(2),
  sections: z
    .array(
      z.strictObject({
        title: label,
        description: description.optional(),
        questions: z.array(mediaQuestionSchema).min(1).max(MAX_QUESTIONS),
      }),
    )
    .min(1)
    .max(8),
  contextRefs: z.array(mediaContextReference).max(16).optional(),
});

const attachmentAnswerSchema = z.strictObject({ attachmentId: valueId });
type VersionedQuestion = AskQuestion | z.infer<typeof mediaQuestionSchema>;

export type MediaStructuredAsk = z.infer<typeof mediaStructuredAskDeclarationSchema>;
type VersionedDeclaration = z.infer<typeof v1Declaration> | MediaStructuredAsk;

function refineDeclaration(
  form: VersionedDeclaration,
  ctx: z.RefinementCtx,
): void {
  const questionIds = form.sections.flatMap<string>(({ questions }) =>
    questions.map(({ id }) => id),
  );

  if (questionIds.length > MAX_QUESTIONS || !unique(questionIds)) {
    ctx.addIssue({
      code: "custom",
      path: ["sections"],
      message: "Expected at most 32 uniquely named questions",
    });
  }

  for (const [sectionIndex, section] of form.sections.entries()) {
    for (const [questionIndex, question] of section.questions.entries()) {
      const path = ["sections", sectionIndex, "questions", questionIndex];

      if (question.type === "file" || question.type === "image") continue;
      if (!validQuestion(question)) {
        ctx.addIssue({
          code: "custom",
          path,
          message: "Question contains invalid bounds or duplicate options",
        });
      }
      for (const key of ["defaultValue", "recommended"] as const) {
        if (
          question[key] !== undefined &&
          !validAnswer(question[key], question)
        ) {
          ctx.addIssue({
            code: "custom",
            path: [...path, key],
            message: "Suggested value does not match the question",
          });
        }
      }
    }
  }
  checkHunks(form.contextRefs, ["contextRefs"], ctx);
  if (form.version === 1) return;
  const headerRefs = form.contextRefs?.length ?? 0;
  const questionRefs = form.sections.reduce(
    (total, section, sectionIndex) =>
      total +
      section.questions.reduce((count, question, questionIndex) => {
        checkHunks(
          question.contextRefs,
          ["sections", sectionIndex, "questions", questionIndex, "contextRefs"],
          ctx,
        );
        return (
          count +
          (question.contextRefs?.length ?? 0) +
          (question.attachments?.length ?? 0)
        );
      }, 0),
    0,
  );
  if (headerRefs + questionRefs > 16)
    ctx.addIssue({
      code: "custom",
      path: ["sections"],
      message: "Expected at most 16 references and attachments",
    });
}

function checkHunks(
  refs: z.infer<typeof mediaContextReference>[] | undefined,
  path: (string | number)[],
  ctx: z.RefinementCtx,
): void {
  for (const [index, ref] of (refs ?? []).entries()) {
    if (ref.kind === "hunk" && ref.startLine > ref.endLine) {
      ctx.addIssue({
        code: "custom",
        path: [...path, index, "endLine"],
        message: "Hunk ends before its first line",
      });
    }
  }
}

export const structuredAskSchema = v1Declaration.superRefine(refineDeclaration);
/** Stored declarations may predate the publication size limit. */
export const versionedStructuredAskSchema = z
  .discriminatedUnion("version", [v1Declaration, mediaStructuredAskDeclarationSchema])
  .superRefine(refineDeclaration);

/** Package authoring validation can inspect v2 before an execution host advertises it. */
export const versionedStructuredAskPublicationSchema =
  versionedStructuredAskSchema.refine(
    withinDeclarationBytes,
    "Structured Ask declaration exceeds 64 KiB of UTF-8 JSON",
  );

export type StructuredAsk = z.infer<typeof structuredAskSchema>;
export type VersionedStructuredAsk = StructuredAsk | MediaStructuredAsk;
export type VersionedStructuredAskQuestion = VersionedQuestion;
export const STRUCTURED_ASK_DECLARATION_MAX_BYTES = 64 * 1024;
function withinDeclarationBytes(value: VersionedDeclaration): boolean {
  return (
    new TextEncoder().encode(JSON.stringify(value)).byteLength <=
    STRUCTURED_ASK_DECLARATION_MAX_BYTES
  );
}

export const structuredAskPublicationSchema = structuredAskSchema.refine(
  withinDeclarationBytes,
  "Structured Ask declaration exceeds 64 KiB of UTF-8 JSON",
);

export function structuredAskUsesRepositoryFiles(form: VersionedDeclaration): boolean {
  return form.sections.some(({ questions }) =>
    questions.some(
      (question) =>
        question.type === "lookup" &&
        question.source.kind === "server" &&
        question.source.catalog === "repo_files",
    ),
  );
}

export const structuredAskResponseSchema = z.strictObject({
  answers: z.record(fieldId, z.unknown()),
});

export type PackageAnswerDelivery = "pending" | "delivered" | "refused";

/** Read answers from a stored envelope that can also carry native owner metadata. */
export function readStoredStructuredAskResponse(response: unknown) {
  return structuredAskResponseSchema.safeParse(
    response !== null && typeof response === "object" && "answers" in response
      ? { answers: response.answers }
      : undefined,
  );
}
export const structuredAskNoteSchema = boundedText(NOTE_LENGTH)
  .transform((note) => (note.trim() ? note : undefined))
  .optional();

export function structuredAskDeclaration(schema: unknown): unknown {
  if (schema === null || typeof schema !== "object") return undefined;
  if ("structuredAsk" in schema) return schema.structuredAsk ?? null;

  return "kind" in schema && schema.kind === "structured_ask"
    ? schema
    : undefined;
}

/** Projection before an owner has confirmed any referenced record or catalog value. */
export function projectUnresolvedStructuredAsk(form: StructuredAsk): StructuredAsk;
export function projectUnresolvedStructuredAsk(form: VersionedStructuredAsk): VersionedStructuredAsk;
export function projectUnresolvedStructuredAsk(form: VersionedStructuredAsk): VersionedStructuredAsk {
  if (form.version === 2) {
    const { contextRefs: _contextRefs, ...definition } = form;

    return { ...definition, sections: form.sections.map((section) => ({
      ...section,
      questions: section.questions.map((question) => {
        const { contextRefs: _refs, attachments: _attachments, ...unresolved } = question;
        if (unresolved.type !== "lookup" || unresolved.source.kind !== "server") return unresolved;
        const { defaultValue: _default, recommended: _recommended, ...visible } = unresolved;

        return visible;
      }),
    })) };
  }
  const { contextRefs: _contextRefs, ...definition } = form;

  return {
    ...definition,
    sections: form.sections.map((section) => ({
      ...section,
      questions: section.questions.map((question) => {
        if (question.type !== "lookup" || question.source.kind !== "server")
          return question;
        const {
          defaultValue: _default,
          recommended: _recommended,
          ...visible
        } = question;

        return visible;
      }),
    })),
  };
}

/** Omit directory IDs until this particular reader's source access is checked. */
export function publicStructuredAskAnswers(
  form: VersionedStructuredAsk,
  response: unknown,
) {
  const raw = readStoredStructuredAskResponse(response);

  if (!raw.success) return null;
  const declared = new Set(form.sections.flatMap(({ questions }) => questions.map(({ id }) => id)));
  const hidden = new Set(
    form.sections
      .flatMap<VersionedStructuredAskQuestion>(({ questions }) => questions)
      .filter(
        (question) =>
          question.type === "file" || question.type === "image" ||
          (question.type === "lookup" && question.source.kind === "server"),
      )
      .map(({ id }) => id),
  );

  return {
    response: {
      answers: Object.fromEntries(
        Object.entries(raw.data.answers).filter(([id]) => declared.has(id) && !hidden.has(id)),
      ),
    },
    hasHiddenValues: Object.keys(raw.data.answers).some((id) => !declared.has(id) || hidden.has(id)),
  };
}

/** Canonicalize a previously validated tagged answer for persistence and replay. */
export function canonicalStructuredAskResponse(
  schema: unknown,
  response: unknown,
): unknown {
  const raw = structuredAskDeclaration(schema);

  if (raw === undefined) return response;
  const form = versionedStructuredAskSchema.parse(raw);
  const { answers } = structuredAskResponseSchema.parse(response);
  const canonical = form.sections
    .flatMap<VersionedQuestion>(({ questions }) => questions)
    .filter(({ id }) => Object.hasOwn(answers, id))
    .map((field) => {
      const value = answers[field.id];

      if (field.type === "datetime" && typeof value === "string")
        return [field.id, canonicalInstant(value)] as const;
      if (
        (field.type === "multi_select" ||
          (field.type === "lookup" && field.mode === "multiple")) &&
        Array.isArray(value)
      )
        return [
          field.id,
          [...value].sort((left: unknown, right: unknown) => {
            const a = JSON.stringify(left);
            const b = JSON.stringify(right);

            return a === b ? 0 : a < b ? -1 : 1;
          }),
        ] as const;

      return [field.id, value] as const;
    });

  return { answers: Object.fromEntries(canonical) };
}

/** Validate definition and value shape. Native owners resolve live catalog IDs at acceptance. */
export function validateStructuredAskResponse(
  form: unknown,
  answer: unknown,
): { ok: true } | { ok: false; message: string } {
  const definition = versionedStructuredAskSchema.safeParse(form);

  if (!definition.success)
    return { ok: false, message: "Invalid Structured Ask declaration" };
  const response = structuredAskResponseSchema.safeParse(answer);

  if (!response.success)
    return { ok: false, message: "Expected a Structured Ask answers object" };
  const { answers } = response.data;
  const questions = definition.data.sections.flatMap<VersionedQuestion>(
    (section) => section.questions,
  );
  const known = new Set(questions.map(({ id }) => id));

  if (Object.keys(answers).some((id) => !known.has(id))) {
    return { ok: false, message: "Answer names an unknown question" };
  }
  for (const question of questions) {
    if (!Object.hasOwn(answers, question.id)) {
      if (!question.required) continue;

      return {
        ok: false,
        message: `Question "${question.id}" requires an answer`,
      };
    }
    if (!validAnswer(answers[question.id], question)) {
      return {
        ok: false,
        message: `Question "${question.id}" has an invalid answer`,
      };
    }
  }

  return { ok: true };
}
