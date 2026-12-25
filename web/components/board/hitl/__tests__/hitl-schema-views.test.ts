import { describe, expect, it } from "vitest";

import {
  budgetBreachFromSchema,
  coerceFormFieldValue,
  consensusHitlFromSchema,
  formFieldsFromSchema,
  hookTripFromSchema,
  isPlanReviewApprovalBlocked,
  normalizeAgentQuestionField,
  reviewLoopInfo,
} from "@/components/board/hitl/hitl-schema-views";

describe("hitl-schema-views edge cases", () => {
  it("coerces agent_question enum fields to string while preserving options for free-text entry", () => {
    const field = {
      name: "strategy",
      type: "enum",
      options: ["fast", "thorough"],
    };

    expect(normalizeAgentQuestionField("agent_question", field)).toEqual({
      name: "strategy",
      type: "string",
      options: ["fast", "thorough"],
    });
    expect(normalizeAgentQuestionField("form", field)).toBe(field);
    expect(
      normalizeAgentQuestionField("agent_question", {
        name: "note",
        type: "string",
      }),
    ).toEqual({ name: "note", type: "string" });
  });

  it("computes reviewLoopInfo exhaustion strictly at gateAttempt > maxLoops", () => {
    expect(reviewLoopInfo(null)).toBeNull();
    expect(reviewLoopInfo({ maxLoops: null, gateAttempt: 1 })).toBeNull();
    expect(reviewLoopInfo({ maxLoops: 2, gateAttempt: 2 })).toEqual({
      gateAttempt: 2,
      totalVisits: 3,
      exhausted: false,
    });
    expect(reviewLoopInfo({ maxLoops: 2, gateAttempt: 3 })).toEqual({
      gateAttempt: 3,
      totalVisits: 3,
      exhausted: true,
    });
  });

  it("blocks plan-review approval while blocking decisions remain or pending list is omitted", () => {
    expect(isPlanReviewApprovalBlocked(0, null)).toBe(false);
    expect(isPlanReviewApprovalBlocked(2, null)).toBe(true);
    expect(isPlanReviewApprovalBlocked(2, undefined)).toBe(true);
    expect(isPlanReviewApprovalBlocked(2, ["dec-1"])).toBe(true);
    expect(isPlanReviewApprovalBlocked(2, [])).toBe(false);
  });

  it("returns null safely for malformed or unknown HITL schemas", () => {
    for (const bad of [null, undefined, "str", 42, {}, { kind: "other" }]) {
      expect(formFieldsFromSchema(bad)).toBeNull();
      expect(budgetBreachFromSchema(bad)).toBeNull();
      expect(hookTripFromSchema(bad)).toBeNull();
      expect(consensusHitlFromSchema(bad)).toBeNull();
    }
    expect(formFieldsFromSchema({ fields: [{ label: "no name" }] })).toBeNull();
    expect(
      budgetBreachFromSchema({
        kind: "budget_breach",
        scope: "invalid",
        meter: "tokens",
        current: 10,
        limit: 5,
      }),
    ).toBeNull();
  });

  it("falls back to raw text when coercing non-finite numbers, invalid json, or unknown field types", () => {
    expect(coerceFormFieldValue("number", "42")).toBe(42);
    expect(coerceFormFieldValue("number", "not-a-number")).toBe("not-a-number");
    expect(coerceFormFieldValue("json", '{"ok":true}')).toEqual({ ok: true });
    expect(coerceFormFieldValue("json", "{bad")).toBe("{bad");
    expect(coerceFormFieldValue("future_type", "raw")).toBe("raw");
    expect(coerceFormFieldValue(undefined, "raw")).toBe("raw");
  });
});
