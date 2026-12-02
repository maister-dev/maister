import { describe, expect, it } from "vitest";

import { validateHitlResponse } from "@/lib/flows/hitl-validate";
import { canonicalStructuredAskResponse } from "@/lib/structured-ask";
import {
  rolloutAsk as declaration,
  rolloutAnswers as answers,
} from "@/test-support/structured-ask-fixture";

describe("R1-01 Structured Ask HITL validation", () => {
  it("accepts the composite form with false, zero, literal Other, and an ordered ranking", () => {
    expect(validateHitlResponse({ answers }, declaration)).toEqual({
      ok: true,
    });
  });

  it("R1-01 compares lookup and select sets and ISO instants without changing the ranking", () => {
    const first = canonicalStructuredAskResponse(declaration, { answers });
    const replay = canonicalStructuredAskResponse(declaration, {
      answers: {
        ...answers,
        deadline: "2028-02-29T12:00:00Z",
        checks: [...answers.checks].reverse(),
      },
    });

    expect(first).toEqual(replay);
    expect(first).toMatchObject({
      answers: {
        deadline: "2028-02-29T12:00:00Z",
        priority: ["cost", "speed"],
      },
    });
    expect(validateHitlResponse(first, declaration)).toEqual({ ok: true });
  });

  it.each([
    ["replicas", 0.15],
    ["threshold", 2.1],
    ["key", "xx-EU-42"],
    ["reason", "       "],
    ["launch", "2028-02-30"],
    ["check", "7:30"],
    ["deadline", "2028-02-29T15:00:01+03:00"],
    ["region", { value: "eu", custom: "eu" }],
    ["checks", [{ value: "smoke" }, { value: "smoke" }]],
    ["priority", ["speed", "speed"]],
    ["locale", "en"],
    ["tasks", []],
    ["notify", null],
    ["unknown", "surplus"],
  ])("refuses an invalid answer for %s before delivery", (name, value) => {
    expect(
      validateHitlResponse(
        { answers: { ...answers, [name]: value } },
        declaration,
      ),
    ).toMatchObject({ ok: false });
  });

  it("refuses tagged version or extra fields even with a valid legacy form sibling", () => {
    expect(
      validateHitlResponse({}, { ...declaration, version: 2, fields: [] }),
    ).toMatchObject({ ok: false });
    const invalid = {
      ...declaration,
      sections: [
        {
          title: "Conflicting defaults",
          questions: [
            {
              label: "Example",
              required: true,
              id: "x",
              type: "number",
              min: 3,
              defaultValue: 0,
              visibleWhen: true,
            },
          ],
        },
      ],
    };

    expect(validateHitlResponse({ answers: { x: 3 } }, invalid)).toMatchObject({
      ok: false,
    });
  });
});

it("R1-02 validates a scoped ask with the same Structured Ask declaration used at answer time", async () => {
  const { scopedHumanAskBodySchema } =
    await import("@/lib/services/agent-question-contract");

  expect(
    scopedHumanAskBodySchema.parse({
      requestKey: "rollout-round-1",
      question: "Choose the rollout settings",
      schema: declaration,
    }).schema,
  ).toEqual(declaration);
});

it("validates that only a declared downstream Flow node may consume form answer files", async () => {
  const { validateGraphManifest } = await import("@/lib/config");
  const { flowYamlV1Schema } = await import("@/lib/config.schema");
  const declarationFor = (type: "ai_coding" | "human", engine: string, source: string) =>
    flowYamlV1Schema.parse({
      schemaVersion: 1, name: "form-media",
      compat: { engine_min: engine },
      nodes: [{
        id: "intake", type: "form", settings: { form_schema: "./question.json" },
        transitions: { success: "consumer" },
      }, {
        id: "consumer", type,
        action: type === "ai_coding" ? { prompt: "Inspect the supplied correction" } : {},
        input: { form_answers: [{ form: source, field: "correction", as: "LAYOUT" }] },
        transitions: { success: "done" },
      }],
    });
  for (const [type, engine, source, refusal] of [
    ["ai_coding", "3.16.0", "intake", /compat.engine_min/],
    ["human", "3.17.0", "intake", /unsupported.*consumer/i],
    ["ai_coding", "3.17.0", "missing", /predecessor form/],
  ] as const) {
    const manifest = declarationFor(type, engine, source);
    expect(() => validateGraphManifest(manifest, manifest.nodes ?? [], "flow.yaml")).toThrow(refusal);
  }
  const manifest = declarationFor("ai_coding", "3.17.0", "intake");
  expect(() => validateGraphManifest(manifest, manifest.nodes ?? [], "flow.yaml")).not.toThrow();
});

it("refuses an oversized multibyte Space declaration while retaining its ordinary reply", async () => {
  const { parseSpaceAskReply } =
    await import("@/lib/spaces/structured-ask-contract");
  const schema = {
    kind: "structured_ask",
    version: 1,
    sections: [
      {
        title: "Languages",
        questions: [
          {
            id: "locale",
            type: "lookup",
            mode: "single",
            label: "Choose a locale",
            required: false,
            source: {
              kind: "static",
              options: Array.from({ length: 140 }, (_, i) => ({
                id: "locale" + i,
                label: "é".repeat(250),
              })),
            },
          },
        ],
      },
    ],
  };
  const boundedReply =
    "Here are the options.\n```space-ask\n" +
    JSON.stringify({ question: "Choose a language", schema }) +
    "\n```";

  expect(boundedReply.length).toBeLessThan(60000);
  expect(Buffer.byteLength(boundedReply, "utf8")).toBeGreaterThan(65536);
  expect(parseSpaceAskReply(boundedReply, 60000)).toEqual({
    text: "Here are the options.",
    question: null,
  });
});

it("CT-MQ-01 preserves the combined decision and exact v2 attachment reference at the answer boundary", () => {
  const form = {
    kind: "structured_ask",
    version: 2,
    sections: [
      {
        title: "Review",
        questions: [
          { id: "approve", type: "boolean", label: "Ship?", required: true },
          {
            id: "correction",
            type: "image",
            label: "Correction",
            required: false,
          },
        ],
      },
    ],
  };
  const approval = { answers: { approve: false } };
  const corrected = {
    answers: { approve: false, correction: { attachmentId: "sealed-1" } },
  };

  expect(validateHitlResponse(approval, form)).toEqual({ ok: true });
  expect(validateHitlResponse(corrected, form)).toEqual({ ok: true });
  expect(canonicalStructuredAskResponse(form, corrected)).toEqual(corrected);

  for (const correction of [
    null,
    "sealed-1",
    { attachmentId: "sealed-1", bytes: "payload" },
    { attachmentId: "" },
  ]) {
    expect(
      validateHitlResponse(
        {
          answers: { ...approval.answers, correction },
        },
        form,
      ),
    ).toMatchObject({ ok: false });
  }
});
