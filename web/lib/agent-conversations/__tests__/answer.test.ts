import type { ConversationScope } from "../inputs";
import type { EvidenceSource } from "../source";

import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { validateAnswer } from "../answer";

const scope: ConversationScope = {
  kind: "completed_attempt",
  taskId: "task",
  runId: "run",
};
const general: ConversationScope = { kind: "general" };
const excerpt =
  "💡 Тест упал. Изолируем обработчик, чтобы не повторить ошибку.";
const source: EvidenceSource = {
  handle: "E1",
  kind: "decision",
  taskId: "task",
  runId: "run",
  sourceId: "native-key",
  revision: "revision-4",
  sha256: createHash("sha256").update(excerpt).digest("hex"),
  label: "Review",
  provenance: "Recorded review",
  excerpt,
  author: "Reviewer",
  recordedAt: null,
  truncated: false,
  range: null,
  href: null,
  limitation: null,
  memoryEvidence: [],
  recordedRationale: true,
};
const empty = {
  version: 1,
  facts: [],
  rationale: [],
  interpretations: [],
  suggestions: [],
  missingEvidence: [],
  generalAdvice: null,
  clarification: null,
};
const citation = { handle: "E1", span: { start: 2, end: 12 } };
const fact = { text: "Тест упал.", citations: [citation] };
const recorded = {
  text: "Изолируем обработчик, чтобы не повторить ошибку.",
  citations: [{ handle: "E1", span: null }],
};
const supported = {
  ...empty,
  facts: [fact],
  rationale: [recorded],
  interpretations: [{ ...fact, text: "The change may have reduced coupling." }],
  suggestions: [{ ...fact, text: "Add a regression test." }],
  missingEvidence: ["The deployment result was not retained."],
};
const invalid = { disposition: "invalid_answer" };
const reply = (answer: unknown) =>
  validateAnswer(JSON.stringify(answer), scope, [source]);

describe("PAE-02 AnswerV1 validation", () => {
  it("keeps supported facts, recorded reasons, labelled interpretations, gaps and advice distinct", () => {
    expect(reply(supported)).toEqual({
      disposition: "answered",
      answer: supported,
    });
    const exception = { ...scope, taskException: true as const };

    expect(
      validateAnswer(JSON.stringify(supported), exception, [source]),
    ).toEqual(invalid);
    const gap = { ...empty, missingEvidence: ["Причина не зафиксирована."] };
    expect(validateAnswer(JSON.stringify(gap), scope, [])).toEqual({
      disposition: "answered",
      answer: gap,
    });
    const question = {
      ...empty,
      generalAdvice: "Prefer small changes.",
      clarification: "Which task?",
    };
    expect(reply(question)).toEqual(invalid);
    expect(validateAnswer(JSON.stringify(question), general, [])).toEqual({
      disposition: "answered",
      answer: question,
    });
  });

  it("requires recorded reasons to be attributed or verifiable to an exact authorized range", () => {
    const anonymous = { ...source, author: null };
    expect(
      validateAnswer(JSON.stringify(supported), scope, [anonymous]),
    ).toEqual(invalid);
    const byRange = { ...empty, rationale: [fact] };
    expect(validateAnswer(JSON.stringify(byRange), scope, [anonymous])).toEqual(
      { disposition: "answered", answer: byRange },
    );
    expect(
      validateAnswer(JSON.stringify(byRange), scope, [
        { ...source, recordedRationale: false },
      ]),
    ).toEqual(invalid);
    expect(
      reply({
        ...supported,
        rationale: [{ ...recorded, text: "A new reason." }],
      }),
    ).toEqual(invalid);
  });

  it("refuses substituted text, obsolete digests, unavailable excerpts and ambiguous handle bindings", () => {
    for (const sources of [
      [{ ...source, excerpt: "Changed at the same revision" }],
      [{ ...source, excerpt: null }],
      [{ ...source, sha256: null }],
      [{ ...source, provenance: " " }],
      [source, { ...source, revision: "revision-5" }],
    ]) {
      expect(validateAnswer(JSON.stringify(supported), scope, sources)).toEqual(
        invalid,
      );
    }
    expect(
      reply({ ...supported, facts: [{ ...fact, text: "Тест прошел." }] }),
    ).toEqual(invalid);
  });

  it("uses half-open Unicode code-point spans and rejects invalid, fabricated or duplicate references", () => {
    for (const citations of [
      [],
      [{ ...citation, handle: "E2" }],
      [{ ...citation, handle: "E25" }],
      [{ ...citation, revision: "latest" }],
      [{ ...citation, span: { start: 3, end: 13 } }],
      [{ ...citation, span: { start: 12, end: 12 } }],
      [{ ...citation, span: { start: 2, end: [...excerpt].length + 1 } }],
      [citation, { span: { end: 12, start: 2 }, handle: "E1" }],
    ]) {
      expect(reply({ ...supported, facts: [{ ...fact, citations }] })).toEqual(
        invalid,
      );
    }
    for (const section of ["suggestions", "interpretations"]) {
      expect(
        reply({
          ...supported,
          [section]: [{ text: "A claim", citations: [] }],
        }),
      ).toEqual(invalid);
    }
  });

  it("never publishes malformed, duplicate-key or injected response content", () => {
    const raw = JSON.stringify(supported);
    for (const input of [
      "truncated",
      raw + raw,
      raw.replace('"version":1', '"vers\\u0069on":2,"version":1'),
      raw.replace('"start":2', '"start":0,"start":2'),
      JSON.stringify({ ...supported, thoughts: "private" }),
      JSON.stringify({ ...supported, missingEvidence: ["\uD800"] }),
    ]) {
      expect(validateAnswer(input, scope, [source])).toEqual(invalid);
    }
    for (const text of [
      "[source](#fake)",
      "[x][ref]",
      "https://evil.test/path",
      "javascript:alert(1)",
      "/tmp/raw.txt",
      "src/private.ts",
      "..\\private.key",
      "C:\\private\\note",
      "Source [E99]",
      "<think>private</think>",
      'tool_arguments: {"key":"hidden"}',
      "chain-of-thought: hidden",
      '{"arguments":{"token":"sensitive"}}',
      "Authorization: Bearer hidden",
      "private thought: hidden",
    ]) {
      expect(reply({ ...supported, missingEvidence: [text] }), text).toEqual(
        invalid,
      );
    }
  });

  it("enforces code-point, section and serialized byte limits before returning a validated payload", () => {
    const advice = (text: string) =>
      JSON.stringify({ ...empty, generalAdvice: text });
    const raw = advice("🧪".repeat(2000));
    const exact = raw + " ".repeat(16_384 - Buffer.byteLength(raw));
    expect(validateAnswer(exact, general, []).disposition).toBe("answered");
    expect(validateAnswer(exact + " ", general, [])).toEqual(invalid);
    const payload = JSON.stringify({
      ...empty,
      generalAdvice: "🧪".repeat(2000),
      clarification: "🧪".repeat(2000),
      missingEvidence: [""],
    });
    const compact = payload.replace(
      '[""]',
      '["' + "a".repeat(16_384 - Buffer.byteLength(payload)) + '"]',
    );
    expect(Buffer.byteLength(compact)).toBe(16_384);
    // JSONB adds spaces after separators, so this would be rejected at persistence.
    expect(validateAnswer(compact, general, [])).toEqual(invalid);
    expect(validateAnswer(advice("🧪".repeat(2001)), general, [])).toEqual(
      invalid,
    );
    expect(reply(empty)).toEqual(invalid);
    expect(reply({ ...empty, missingEvidence: [" \t"] })).toEqual(invalid);
    expect(reply({ ...empty, missingEvidence: ["a".repeat(513)] })).toEqual(
      invalid,
    );
    expect(
      reply({
        ...empty,
        missingEvidence: Array.from({ length: 25 }, (_, i) => String(i)),
      }),
    ).toEqual(invalid);
  });
});
