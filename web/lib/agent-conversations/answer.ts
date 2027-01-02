import type { ConversationScope } from "./inputs";
import type { EvidenceSource } from "./source";

import { createHash } from "node:crypto";

import pino from "pino";
import { z } from "zod";

import { evidenceHandle, taskExceptionId } from "./inputs";
import { supportsComparison } from "./reflection-support";

import { postgresTextSchema } from "@/lib/text-schema";

const log = pino({
  name: "private-agent-answer",
  level: process.env.LOG_LEVEL ?? "info",
});
export const ANSWER_BYTES = 16 * 1024;
const EXCERPT_LENGTH = 2_000;

const span = z
  .strictObject({
    start: z
      .int()
      .min(0)
      .max(EXCERPT_LENGTH - 1),
    end: z.int().min(1).max(EXCERPT_LENGTH),
  })
  .refine(({ start, end }) => start < end);

const citation = z.strictObject({
  handle: evidenceHandle,
  span: span.nullable(),
});

// Answer prose is plain text. Only the server maps typed references to links.
const unsafeProse = [
  /(?:[a-z][a-z0-9+.-]*:\/\/|\b(?:javascript|data|mailto|file|vbscript):|\bwww\.)/iu,
  /\]\s*(?:\(|\[|:)|\[\s*E\d+\s*\]|<\/?[a-z][^>]*>/iu,
  /(?:^|[\s("'=:])(?:[a-z]:[\\/]|[~.]{0,2}[\\/]\S|[\w.-]+[\\/][\w./-]+\.[\w-]+)/iu,
  /\b(?:chain[ _-]of[ _-]thought|(?:private|hidden)[ _-](?:thoughts?|reasoning)|agent_thought_chunk|tool[ _-]?(?:arguments|args|input|payload)|raw[ _-]?input)\b/iu,
  /["'](?:arguments|reasoning|thoughts?|tool_calls?)["']\s*:|\bauthorization\s*:\s*(?:bearer|basic)\s+/iu,
];

function prose(limit: number) {
  return postgresTextSchema.refine(
    (text) =>
      /\S/u.test(text) &&
      [...text].length <= limit &&
      !unsafeProse.some((pattern) => pattern.test(text)),
  );
}

const claim = z.strictObject({
  text: prose(EXCERPT_LENGTH),
  citations: z
    .array(citation)
    .min(1)
    .max(24)
    .refine(
      (refs) =>
        new Set(refs.map((ref) => JSON.stringify(ref))).size === refs.length,
    ),
});
const claims = z.array(claim).max(24);

export const answerV1 = z
  .strictObject({
    version: z.literal(1),
    facts: claims,
    rationale: claims,
    interpretations: claims,
    missingEvidence: z.array(prose(512)).max(24),
    suggestions: claims,
    generalAdvice: prose(EXCERPT_LENGTH).nullable(),
    clarification: prose(EXCERPT_LENGTH).nullable(),
  })
  .refine(
    (answer) =>
      answer.facts.length +
        answer.rationale.length +
        answer.interpretations.length +
        answer.suggestions.length +
        answer.missingEvidence.length >
        0 ||
      answer.generalAdvice !== null ||
      answer.clarification !== null,
  );

export type AnswerV1 = z.infer<typeof answerV1>;
type AnswerResult =
  | { disposition: "invalid_answer" }
  | { disposition: "answered"; answer: AnswerV1 };

/** Run after JSON.parse has validated syntax. Detect escaped duplicate names too. */
function hasDuplicateKeys(raw: string): boolean {
  const stack: Set<string>[] = [];
  for (const [token, name, colon] of raw.matchAll(
    /("(?:[^"\\]|\\.)*")(\s*:)?|[{}]/gu,
  )) {
    if (token === "{") stack.push(new Set());
    else if (token === "}") stack.pop();
    else if (colon) {
      const key: string = JSON.parse(name);
      const keys = stack.at(-1);
      if (!keys || keys.has(key)) return true;
      keys.add(key);
    }
  }
  return false;
}

/** JSONB's text representation includes spaces after structural commas and colons. */
function storedBytes(answer: AnswerV1): number {
  const serialized = JSON.stringify(answer);
  let bytes = Buffer.byteLength(serialized, "utf8");
  for (const [token] of serialized.matchAll(/"(?:[^"\\]|\\.)*"|[:,]/gu)) {
    if (token.length === 1) bytes++;
  }
  return bytes;
}

const claimSections = [
  "facts",
  "rationale",
  "interpretations",
  "suggestions",
] as const;

function verifiedExcerpt(source: EvidenceSource): string[] | null {
  if (!source.excerpt?.trim() || !source.provenance.trim()) return null;
  const excerpt = [...source.excerpt];
  if (excerpt.length > EXCERPT_LENGTH) return null;
  const digest = createHash("sha256")
    .update(source.excerpt, "utf8")
    .digest("hex");
  return source.sha256 === digest ? excerpt : null;
}

/** Sources must be reauthorized and re-resolved at their retained revisions before validation. */
function supportedClaims(
  answer: AnswerV1,
  sources: readonly EvidenceSource[],
): boolean {
  const index = new Map(
    sources.map(
      (source) =>
        [source.handle, { source, excerpt: verifiedExcerpt(source) }] as const,
    ),
  );
  if (index.size !== sources.length) return false;
  for (const section of claimSections) {
    for (const { text, citations } of answer[section]) {
      for (const { handle, span: range } of citations) {
        const entry = index.get(handle);
        if (!entry?.excerpt) return false;
        const { excerpt, source } = entry;
        if (range && range.end > excerpt.length) return false;
        const support = excerpt.slice(range?.start, range?.end).join("");
        if (!support.trim()) return false;
        if (
          section === "rationale" &&
          (!source.recordedRationale ||
            (!source.author?.trim() && !range) ||
            !excerpt
              .slice(
                Math.max(range?.start ?? 0, source.rationaleStart ?? 0),
                range?.end,
              )
              .join("")
              .includes(text))
        )
          return false;
        if (
          (section === "facts" || section === "rationale") &&
          !support.includes(text)
        )
          return false;
      }
    }
  }
  return true;
}

function invalid(
  reason: "size" | "json" | "schema" | "scope" | "citation",
): AnswerResult {
  log.warn({ reason }, "Private agent answer rejected");
  return { disposition: "invalid_answer" };
}

export function validateAnswer(
  raw: string,
  scope: ConversationScope,
  sources: readonly EvidenceSource[],
): AnswerResult {
  if (Buffer.byteLength(raw, "utf8") > ANSWER_BYTES) return invalid("size");
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) return invalid("json");
    throw error;
  }
  if (hasDuplicateKeys(raw)) return invalid("json");
  const parsed = answerV1.safeParse(payload);
  if (!parsed.success) return invalid("schema");
  const answer = parsed.data;
  if (storedBytes(answer) > ANSWER_BYTES) return invalid("size");
  if (taskExceptionId(scope) && answer.suggestions.length)
    return invalid("scope");
  if (
    scope.kind !== "general" &&
    (answer.generalAdvice !== null || answer.clarification !== null)
  )
    return invalid("scope");
  if (!supportedClaims(answer, sources)) return invalid("citation");
  if (
    scope.kind === "comparison" &&
    !supportsComparison(scope, answer, sources)
  )
    return invalid("citation");

  log.info({ disposition: "answered" }, "Private agent answer classified");
  return { disposition: "answered", answer };
}
