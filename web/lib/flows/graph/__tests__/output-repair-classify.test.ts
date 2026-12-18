import { describe, expect, it } from "vitest";

import {
  classifyOutputDeficiencies,
  classifyRoutingOutcome,
  compactDeficiencyRecord,
  isRecoverableDeficiency,
  OUTPUT_REPAIR_MAX_SUMMARY_CHARS,
  resolveEffectiveRepairPolicy,
} from "@/lib/flows/graph/output-repair";
import {
  validateStructuredOutput,
  validateStructuredOutputAll,
} from "@/lib/flows/output-schema";

describe("UT-AOR-04 multi-issue schema validation, deficiency classifier, and routing", () => {
  it("UT-AOR-04 collects multiple sorted issues and preserves validateStructuredOutput first-error message", () => {
    const schema = {
      schemaVersion: 1,
      fields: [
        { name: "verdict", type: "enum", options: ["approve", "reject"], required: true },
        { name: "summary", type: "string", required: true },
        { name: "score", type: "number" },
        {
          name: "details",
          type: "object",
          fields: [
            { name: "owner", type: "string", required: true },
            { name: "tags", type: "array", items: { type: "string" } },
          ],
        },
      ],
    };
    const bad = {
      verdict: "maybe",
      score: "not-a-number",
      details: { tags: ["ok", 42] },
    };

    const single = validateStructuredOutput(bad, schema);
    expect(single).toEqual({
      ok: false,
      message: 'field "verdict" must be one of [approve, reject]',
    });

    const all = validateStructuredOutputAll(bad, schema);
    expect(all.ok).toBe(false);
    if (all.ok) throw new Error("expected failure");
    expect(all.truncated).toBe(false);
    expect(all.issues.map((i) => i.path)).toEqual([
      "details.owner",
      "details.tags[1]",
      "score",
      "summary",
      "verdict",
    ]);
    expect(all.issues.find((i) => i.path === "summary")?.code).toBe("required");
    expect(all.issues.find((i) => i.path === "verdict")?.code).toBe("enum");
  });

  it("UT-AOR-04 caps validateStructuredOutputAll at maxIssues=25 deterministically", () => {
    const fields = Array.from({ length: 40 }, (_, i) => ({
      name: `f_${String(i).padStart(2, "0")}`,
      type: "string" as const,
      required: true,
    }));
    const schema = { schemaVersion: 1, fields };

    const first = validateStructuredOutputAll({}, schema);
    const second = validateStructuredOutputAll({}, schema);

    expect(first).toEqual(second);
    expect(first.ok).toBe(false);
    if (first.ok) throw new Error("expected failure");
    expect(first.issues).toHaveLength(25);
    expect(first.truncated).toBe(true);
    expect(first.issues[0].path).toBe("f_00");
    expect(first.issues[24].path).toBe("f_24");
  });

  it("UT-AOR-04 classifies valid negative verdicts vs invalid routing values and absent optional outputs", () => {
    for (const valid of ["fail", "reject", "needs_input", "rework"]) {
      expect(
        classifyRoutingOutcome({
          decideFrom: "output.verdict",
          outcome: valid,
          transitionKeys: ["approve", "fail", "reject", "needs_input", "rework"],
        }),
      ).toBeNull();
    }

    // Absent optional output remains a graceful terminal, not a deficiency.
    expect(
      classifyRoutingOutcome({
        decideFrom: "output.verdict",
        outcome: undefined,
        transitionKeys: ["approve", "reject"],
      }),
    ).toBeNull();

    // Unmatched outcome yields recoverable routing_value_invalid.
    const invalid = classifyRoutingOutcome({
      decideFrom: "output.verdict",
      outcome: "ship_it_maybe",
      transitionKeys: ["approve", "reject"],
    });
    expect(invalid).toMatchObject({
      code: "routing_value_invalid",
      recoverable: true,
      fieldPath: "verdict",
    });

    // Empty deficiency list = valid (e.g. omitted required:false block).
    const empty = classifyOutputDeficiencies([]);
    expect(empty.ok).toBe(true);
    expect(empty.recoverable).toBe(false);
    expect(empty.primaryErrorCode).toBeNull();

    // Malformed optional block emits structured_malformed and is recoverable.
    const malformed = classifyOutputDeficiencies([
      { code: "structured_malformed", summary: "invalid JSON in maister:output" },
    ]);
    expect(malformed.ok).toBe(false);
    expect(malformed.recoverable).toBe(true);
    expect(malformed.primaryErrorCode).toBe("CONFIG");
  });

  it("UT-AOR-04 fails closed on mixed recoverable + non-recoverable batches and caps persisted summaries at 160 chars", () => {
    expect(isRecoverableDeficiency("file_missing")).toBe(true);
    expect(isRecoverableDeficiency("file_symlink_or_escape")).toBe(false);
    expect(isRecoverableDeficiency("schema_unresolvable")).toBe(false);
    expect(isRecoverableDeficiency("evidence_storage_unavailable")).toBe(false);
    expect(isRecoverableDeficiency("context_exhausted")).toBe(false);

    const mixed = classifyOutputDeficiencies([
      { code: "file_missing", artifactId: "a", logicalPath: "docs/a.md", summary: "missing" },
      {
        code: "file_symlink_or_escape",
        artifactId: "b",
        logicalPath: "docs/b.md",
        summary: "symlink escape",
      },
      { code: "structured_field_missing", fieldPath: "verdict", summary: "required" },
    ]);

    expect(mixed.ok).toBe(false);
    expect(mixed.recoverable).toBe(false);
    expect(mixed.primaryErrorCode).toBe("PRECONDITION");
    // Non-recoverable entries sort first so truncation never hides an abort cause.
    expect(mixed.deficiencies[0].code).toBe("file_symlink_or_escape");

    const huge = compactDeficiencyRecord({
      code: "structured_schema_violation",
      summary: "x\n".repeat(300),
    });
    expect(huge.summary.length).toBeLessThanOrEqual(OUTPUT_REPAIR_MAX_SUMMARY_CHARS);
    expect(huge.summary).not.toContain("\n");
  });

  it("UT-AOR-04 resolves effective repair policy precedence and clamps by envCeiling", () => {
    // Node opt-out beats defaults.
    expect(
      resolveEffectiveRepairPolicy({
        isAiNode: true,
        hasVerifiableOutput: true,
        nodePolicy: { enabled: false },
        defaultsPolicy: { enabled: true, max_turns: 4 },
        envCeiling: 5,
      }),
    ).toMatchObject({ enabled: false, maxTurns: 0, source: "node" });

    // Defaults ignored for non-AI or contract-less AI nodes.
    expect(
      resolveEffectiveRepairPolicy({
        isAiNode: true,
        hasVerifiableOutput: false,
        defaultsPolicy: { enabled: true, max_turns: 3 },
        envCeiling: 5,
      }),
    ).toMatchObject({ enabled: false, maxTurns: 0, source: "none" });

    // Default max_turns=2 clamped by envCeiling.
    expect(
      resolveEffectiveRepairPolicy({
        isAiNode: true,
        hasVerifiableOutput: true,
        nodePolicy: { enabled: true, max_turns: 5 },
        envCeiling: 2,
      }),
    ).toMatchObject({
      enabled: true,
      maxTurns: 2,
      onSessionUnavailable: "fail",
      onExhaustion: "fail",
      source: "node",
    });

    // Kill-switch envCeiling=0 disables repair.
    expect(
      resolveEffectiveRepairPolicy({
        isAiNode: true,
        hasVerifiableOutput: true,
        nodePolicy: { enabled: true, max_turns: 2 },
        envCeiling: 0,
      }),
    ).toMatchObject({ enabled: false, maxTurns: 0, disabledByCeiling: true });
  });
});
