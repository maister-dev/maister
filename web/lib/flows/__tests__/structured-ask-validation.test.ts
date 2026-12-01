import { describe, expect, it } from "vitest";

import { validateHitlResponse } from "@/lib/flows/hitl-validate";
import { canonicalStructuredAskResponse } from "@/lib/structured-ask";

const required = { label: "Example", required: true };
const declaration = {
  kind: "structured_ask",
  version: 1,
  sections: [
    {
      title: "Rollout",
      questions: [
        { ...required, id: "notify", type: "boolean" },
        {
          ...required,
          id: "replicas",
          type: "number",
          min: 0,
          max: 1,
          step: 0.1,
        },
        { ...required, id: "threshold", type: "range", min: 0, max: 2 },
        {
          ...required,
          id: "key",
          type: "text",
          pattern: "[A-Z]{2}-[0-9]{1,3}",
        },
        { ...required, id: "reason", type: "textarea", minLength: 5 },
        { ...required, id: "launch", type: "date", max: "2028-02-29" },
        { ...required, id: "check", type: "time", min: "08:00" },
        {
          ...required,
          id: "deadline",
          type: "datetime",
          max: "2028-02-29T12:00:00Z",
        },
        {
          ...required,
          id: "region",
          type: "single_select",
          allowCustom: true,
          options: [{ value: "eu", label: "Europe", recommended: true }],
        },
        {
          ...required,
          id: "checks",
          type: "multi_select",
          options: [
            { value: "smoke", label: "Smoke" },
            { value: "full", label: "Full" },
          ],
        },
        {
          ...required,
          id: "priority",
          type: "ranking",
          items: [
            { id: "speed", label: "Speed" },
            { id: "cost", label: "Cost" },
          ],
        },
        {
          ...required,
          id: "locale",
          type: "lookup",
          mode: "single",
          source: { kind: "static", options: [{ id: "ru", label: "Russian" }] },
        },
        {
          ...required,
          id: "tasks",
          type: "lookup",
          mode: "multiple",
          source: { kind: "server", catalog: "tasks" },
        },
      ],
    },
  ],
};

const answers = {
  notify: false,
  replicas: 0,
  threshold: 1.25,
  key: "EU-42",
  reason: "Verify staging",
  launch: "2028-02-29",
  check: "08:00",
  deadline: "2028-02-29T15:00:00+03:00",
  region: { custom: "eu" },
  checks: [{ value: "smoke" }, { value: "full" }],
  priority: ["cost", "speed"],
  locale: "ru",
  tasks: ["TASK-1"],
};

describe("R1-01 Structured Ask HITL validation", () => {
  it("accepts the composite form with false, zero, literal Other, and an ordered ranking", () => {
    expect(validateHitlResponse({ answers }, declaration)).toEqual({
      ok: true,
    });
  });

  it("R1-01 compares lookup and select sets and ISO instants without changing the ranking", () => {
    const first = canonicalStructuredAskResponse(declaration, { answers });
    const replay = canonicalStructuredAskResponse(declaration, {
      answers: { ...answers, deadline: "2028-02-29T12:00:00Z", checks: [...answers.checks].reverse() },
    });
    expect(first).toEqual(replay);
    expect(first).toMatchObject({ answers: { deadline: "2028-02-29T12:00:00Z", priority: ["cost", "speed"] } });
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
              ...required,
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
