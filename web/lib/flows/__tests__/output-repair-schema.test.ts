import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import { WORKSPACE_MAX_ARTIFACTS } from "../../../../runtime/workspace-prepare";
import { findMissingMarkdownSections } from "../../../../runtime/workspace-output-verification";
import { validateGraphManifest } from "@/lib/config";
import { flowYamlV1Schema } from "@/lib/config.schema";
import {
  MAISTER_ENGINE_VERSION,
  OUTPUT_REPAIR_ENGINE_MIN,
  isEngineCompatible,
  semverGte,
} from "@/lib/flows/engine-version";
import { compileManifest } from "@/lib/flows/graph/compile";
import { OUTPUT_REPAIR_MAX_ARTIFACTS } from "@/lib/flows/graph/output-repair";
import {
  hasMutationGate,
  workspaceCheckpointTargets,
} from "@/lib/flows/graph/traversal-requirements";
import { maxOutputRepairTurns } from "@/lib/instance-config";

function parseAndCompile(yaml: string) {
  const parsed = flowYamlV1Schema.parse(parseYaml(yaml));
  const graph = compileManifest(parsed);

  return { parsed, graph };
}

function parseValidateCompile(yaml: string, label = "test/flow.yaml") {
  const parsed = flowYamlV1Schema.parse(parseYaml(yaml));

  validateGraphManifest(parsed, parsed.nodes, label);
  const graph = compileManifest(parsed);

  return { parsed, graph };
}

const EXAMPLE_A = `
schemaVersion: 1
name: review-structured-repair
compat:
  engine_min: "3.18.0"
sessions:
  review: { runner: claude }
nodes:
  - id: code_review
    type: judge
    session: review
    action:
      prompt: "Review the diff and emit the structured verdict block."
    output:
      result:
        schema: ./schemas/review-verdict.json
        required: true
      repair:
        enabled: true
        max_turns: 2
    decide:
      from: output.verdict
    transitions:
      approve: done
      reject: done
`;

const EXAMPLE_B = `
schemaVersion: 1
name: design-docs-repair
compat:
  engine_min: "3.18.0"
nodes:
  - id: author_spec
    type: ai_coding
    action:
      prompt: "Write architecture, implementation plan, acceptance criteria, and diagram."
    output:
      produces:
        - id: architecture
          kind: generic_file
          path: docs/architecture.md
          allow_empty: false
          required_sections: ["Overview", "Components"]
        - id: implementation_plan
          kind: plan
          path: docs/implementation-plan.md
          allow_empty: false
        - id: acceptance_criteria
          kind: generic_file
          path: docs/acceptance-criteria.md
          allow_empty: false
        - id: diagram_bin
          kind: generic_file
          path: docs/architecture.png
          allow_empty: true
      repair:
        enabled: true
        max_turns: 2
    transitions:
      success: done
`;

const EXAMPLE_C = `
schemaVersion: 1
name: implement-combined-repair
compat:
  engine_min: "3.18.0"
sessions:
  implement: { runner: claude }
nodes:
  - id: implement
    type: ai_coding
    session: implement
    action:
      prompt: "Implement the requested fix under src/ and write the release note.\\n{{ triage_notes }}"
    output:
      result:
        schema: ./schemas/implement-result.json
        required: true
        on_mismatch: escalate_review
      produces:
        - id: release_note
          kind: generic_file
          path: docs/release-note.md
          allow_empty: false
      changes:
        required: true
        paths: ["src/**"]
      repair:
        enabled: true
        max_turns: 2
        on_session_unavailable: fail
        on_exhaustion: on_mismatch
    rework:
      allowedTargets: [human_triage]
      workspacePolicies: [keep, rewind-to-node-checkpoint, fresh-attempt]
      maxLoops: 1
      commentsVar: triage_notes
    transitions:
      success: done
      escalate_review: human_triage
  - id: human_triage
    type: human
    finish:
      human:
        decisions: [approve, rework]
    rework:
      allowedTargets: [implement]
      workspacePolicies: [keep, rewind-to-node-checkpoint, fresh-attempt]
      maxLoops: 2
      commentsVar: triage_notes
    transitions:
      approve: done
      rework: implement
`;

const EXAMPLE_D = `
schemaVersion: 1
name: default-repair-with-opt-out
compat:
  engine_min: "3.18.0"
defaults:
  output_repair:
    enabled: true
    max_turns: 1
nodes:
  - id: summarize
    type: ai_coding
    action:
      prompt: "Emit a JSON summary."
    output:
      result:
        schema: ./schemas/summary.json
        required: true
    transitions:
      success: one_shot_audit
  - id: one_shot_audit
    type: judge
    action:
      prompt: "Run a strict single-shot audit with no automatic follow-up."
    output:
      result:
        schema: ./schemas/audit.json
        required: true
      repair:
        enabled: false
    transitions:
      success: done
`;

const EXAMPLE_E = `
schemaVersion: 1
name: legacy-on-mismatch
compat:
  engine_min: "3.7.0"
defaults:
  session_policy: resume
nodes:
  - id: extract
    type: ai_coding
    action:
      prompt: "Extract metadata into the output block.\\n{{ fix_notes }}"
    output:
      result:
        schema: ./schemas/result.json
        required: true
        on_mismatch: retry
    rework:
      allowedTargets: [extract]
      workspacePolicies: [keep]
      maxLoops: 3
      commentsVar: fix_notes
    transitions:
      success: done
`;

const originalEnv = process.env.MAISTER_MAX_OUTPUT_REPAIR_TURNS;

afterEach(() => {
  if (originalEnv === undefined) {
    delete process.env.MAISTER_MAX_OUTPUT_REPAIR_TURNS;
  } else {
    process.env.MAISTER_MAX_OUTPUT_REPAIR_TURNS = originalEnv;
  }
});

describe("UT-AOR-01 output repair engine floor, schemas, compile rules, and env ceiling", () => {
  it("UT-AOR-01 compiles and validates 3.18.0 Examples A, D, and legacy Example E and compiles Examples B/C", () => {
    expect(isEngineCompatible(OUTPUT_REPAIR_ENGINE_MIN).compatible).toBe(true);
    expect(semverGte(MAISTER_ENGINE_VERSION, "3.18.0")).toBe(true);
    expect(OUTPUT_REPAIR_MAX_ARTIFACTS).toBe(WORKSPACE_MAX_ARTIFACTS);

    const a = parseValidateCompile(EXAMPLE_A);
    expect(a.graph.nodes.get("code_review")?.output?.repair?.max_turns).toBe(2);

    const d = parseValidateCompile(EXAMPLE_D);
    expect(d.parsed.defaults?.output_repair?.max_turns).toBe(1);
    expect(d.graph.nodes.get("one_shot_audit")?.output?.repair).toEqual({
      enabled: false,
    });

    const e = parseValidateCompile(EXAMPLE_E);
    expect(e.graph.nodes.get("extract")?.output?.result?.on_mismatch).toBe(
      "retry",
    );

    // Examples B and C parse, validate, and compile at 3.18.0+ (T20 lifted the
    // legacy cli/check-only gate for AI produces[].path).
    const b = parseValidateCompile(EXAMPLE_B).graph;
    expect(b.nodes.get("author_spec")?.output?.produces).toHaveLength(4);

    const c = parseValidateCompile(EXAMPLE_C);
    expect(c.graph.nodes.get("implement")?.output?.changes?.required).toBe(true);
    expect(hasMutationGate(c.graph.nodes.get("implement")!)).toBe(true);
    expect(workspaceCheckpointTargets(c.graph).has("implement")).toBe(true);
  });

  it("UT-AOR-01 includes output.changes.required in workspaceCheckpointTargets even without rework policies", () => {
    const { graph } = parseValidateCompile(`
schemaVersion: 1
name: changes-checkpoint
compat:
  engine_min: "3.18.0"
nodes:
  - id: edit
    type: ai_coding
    action:
      prompt: "Update src/index.ts."
    output:
      changes:
        required: true
        paths: ["src/**"]
      repair:
        enabled: true
    transitions:
      success: done
`);
    const node = graph.nodes.get("edit")!;

    expect(hasMutationGate(node)).toBe(true);
    expect(workspaceCheckpointTargets(graph).has("edit")).toBe(true);
  });

  it.each([
    ["defaults.output_repair", EXAMPLE_D.replace("3.18.0", "3.17.0")],
    ["output.repair", EXAMPLE_A.replace("3.18.0", "3.17.0")],
    [
      "output.changes",
      `
schemaVersion: 1
name: old-changes
compat: { engine_min: "3.17.0" }
nodes:
  - id: n
    type: ai_coding
    action: { prompt: "hi" }
    output: { changes: { required: true } }
`,
    ],
    [
      "rework.allow_session_override",
      `
schemaVersion: 1
name: old-override
compat: { engine_min: "3.17.0" }
nodes:
  - id: n
    type: ai_coding
    action: { prompt: "hi {{ notes }}" }
    transitions: { success: review }
  - id: review
    type: human
    finish: { human: { decisions: [approve, rework] } }
    rework:
      allowedTargets: [n]
      workspacePolicies: [keep]
      maxLoops: 1
      commentsVar: notes
      allow_session_override: true
    transitions: { approve: done, rework: n }
`,
    ],
    [
      "produces.allow_empty",
      `
schemaVersion: 1
name: old-allow-empty
compat: { engine_min: "3.17.0" }
nodes:
  - id: n
    type: cli
    action: { command: "echo hi > out.txt" }
    output:
      produces:
        - id: out
          kind: generic_file
          path: out.txt
          allow_empty: false
`,
    ],
    [
      "produces.required_sections",
      `
schemaVersion: 1
name: old-sections
compat: { engine_min: "3.17.0" }
nodes:
  - id: n
    type: cli
    action: { command: "echo hi > out.md" }
    output:
      produces:
        - id: out
          kind: generic_file
          path: out.md
          required_sections: ["Summary"]
`,
    ],
    [
      "produces.root",
      `
schemaVersion: 1
name: old-root
compat: { engine_min: "3.17.0" }
nodes:
  - id: n
    type: cli
    action: { command: "echo hi > out.txt" }
    output:
      produces:
        - id: out
          kind: generic_file
          path: out.txt
          root: attempt
`,
    ],
  ])("UT-AOR-01 rejects %s below engine_min 3.18.0", (_label, yaml) => {
    expect(() => parseValidateCompile(yaml)).toThrow(/3\.18\.0/);
  });

  it("UT-AOR-01 rejects disabled repair with optional keys and out-of-range max_turns", () => {
    for (const extra of [
      "max_turns: 1",
      "on_session_unavailable: fail",
      "on_exhaustion: fail",
    ]) {
      const yaml = `
schemaVersion: 1
name: bad-disabled
compat: { engine_min: "3.18.0" }
nodes:
  - id: n
    type: ai_coding
    action: { prompt: "hi" }
    output:
      result: { schema: ./schemas/r.json }
      repair:
        enabled: false
        ${extra}
`;
      expect(() => flowYamlV1Schema.parse(parseYaml(yaml)), extra).toThrow();
    }

    for (const badTurns of [0, 6, -1, 1.5]) {
      const yaml = `
schemaVersion: 1
name: bad-turns
compat: { engine_min: "3.18.0" }
nodes:
  - id: n
    type: ai_coding
    action: { prompt: "hi" }
    output:
      result: { schema: ./schemas/r.json }
      repair:
        enabled: true
        max_turns: ${badTurns}
`;
      expect(
        () => flowYamlV1Schema.parse(parseYaml(yaml)),
        String(badTurns),
      ).toThrow();
    }
  });

  it("UT-AOR-01 enforces defaults.output_repair vs on_mismatch retry conflict and allows explicit opt-out", () => {
    const conflict = `
schemaVersion: 1
name: conflict
compat: { engine_min: "3.18.0" }
defaults:
  output_repair: { enabled: true }
nodes:
  - id: n
    type: ai_coding
    action: { prompt: "hi {{ notes }}" }
    output:
      result: { schema: ./schemas/r.json, on_mismatch: retry }
    rework:
      allowedTargets: [n]
      workspacePolicies: [keep]
      maxLoops: 2
      commentsVar: notes
`;
    expect(() => parseAndCompile(conflict)).toThrow(/on_mismatch.*retry/i);

    const optOut = conflict.replace(
      "result: { schema: ./schemas/r.json, on_mismatch: retry }",
      "result: { schema: ./schemas/r.json, on_mismatch: retry }\n      repair: { enabled: false }",
    );
    expect(() => parseValidateCompile(optOut)).not.toThrow();
  });

  it("UT-AOR-01 rejects non-AI repair, zero verifiable contracts, invalid on_exhaustion, workspace none changes, and fresh-attempt self step refs", () => {
    const nonAi = `
schemaVersion: 1
name: non-ai
compat: { engine_min: "3.18.0" }
nodes:
  - id: n
    type: cli
    action: { command: "echo ok" }
    output:
      result: { schema: ./schemas/r.json }
      repair: { enabled: true }
`;
    expect(() => parseAndCompile(nonAi)).toThrow(/ai_coding|judge|orchestrator/i);

    const noContract = `
schemaVersion: 1
name: no-contract
compat: { engine_min: "3.18.0" }
nodes:
  - id: n
    type: ai_coding
    action: { prompt: "hi" }
    output:
      repair: { enabled: true }
`;
    expect(() => parseAndCompile(noContract)).toThrow(/verifiable output/i);

    const badExhaustion = `
schemaVersion: 1
name: bad-exhaustion
compat: { engine_min: "3.18.0" }
nodes:
  - id: n
    type: ai_coding
    action: { prompt: "hi" }
    output:
      result: { schema: ./schemas/r.json }
      repair: { enabled: true, on_exhaustion: on_mismatch }
`;
    expect(() => parseAndCompile(badExhaustion)).toThrow(/on_exhaustion/i);

    const selfExhaustion = `
schemaVersion: 1
name: self-exhaustion
compat: { engine_min: "3.18.0" }
nodes:
  - id: n
    type: ai_coding
    action: { prompt: "hi {{ notes }}" }
    output:
      result: { schema: ./schemas/r.json, on_mismatch: again }
      repair: { enabled: true, on_exhaustion: on_mismatch }
    rework:
      allowedTargets: [n]
      workspacePolicies: [keep]
      maxLoops: 1
      commentsVar: notes
    transitions:
      again: n
`;
    expect(() => parseAndCompile(selfExhaustion)).toThrow(/non-self/i);

    const workspaceNoneChanges = `
schemaVersion: 1
name: none-changes
compat: { engine_min: "3.18.0" }
execution: { workspace: none, completion: result }
result:
  export: { schema: ./schemas/r.json, from: [n], required: true }
nodes:
  - id: n
    type: ai_coding
    action: { prompt: "hi" }
    output:
      result: { schema: ./schemas/r.json, required: true }
      changes: { required: true }
`;
    expect(() => parseAndCompile(workspaceNoneChanges)).toThrow(/workspace.*none/i);

    const freshSelfRef = `
schemaVersion: 1
name: fresh-self-ref
compat: { engine_min: "3.18.0" }
nodes:
  - id: impl
    type: ai_coding
    action: { prompt: "Prev: {{ steps.impl.summary }} Notes: {{ notes }}" }
    transitions: { success: review }
  - id: review
    type: human
    finish: { human: { decisions: [approve, rework] } }
    rework:
      allowedTargets: [impl]
      workspacePolicies: [keep, fresh-attempt]
      maxLoops: 1
      commentsVar: notes
    transitions: { approve: done, rework: impl }
`;
    expect(() => parseAndCompile(freshSelfRef)).toThrow(/fresh-attempt/i);
  });

  it("UT-AOR-01 parses MAISTER_MAX_OUTPUT_REPAIR_TURNS across 0..5 and rejects invalid values", () => {
    delete process.env.MAISTER_MAX_OUTPUT_REPAIR_TURNS;
    expect(maxOutputRepairTurns()).toBe(5);

    for (const valid of [0, 1, 2, 3, 4, 5]) {
      process.env.MAISTER_MAX_OUTPUT_REPAIR_TURNS = String(valid);
      expect(maxOutputRepairTurns()).toBe(valid);
    }

    for (const invalid of ["", "-1", "6", "abc", "2.5", "01", " 2"]) {
      process.env.MAISTER_MAX_OUTPUT_REPAIR_TURNS = invalid;
      expect(() => maxOutputRepairTurns(), JSON.stringify(invalid)).toThrow(
        /MAISTER_MAX_OUTPUT_REPAIR_TURNS/,
      );
    }
  });
});

describe("UT-EDGE-AOV-05 produces path compile-time invariants", () => {
  it("UT-EDGE-AOV-05 rejects case-insensitive duplicate paths, >13 files, root mismatch, and invalid required_sections", () => {
    const dupCase = `
schemaVersion: 1
name: dup-case
compat: { engine_min: "3.18.0" }
nodes:
  - id: n
    type: ai_coding
    action: { prompt: "hi" }
    output:
      produces:
        - { id: a, kind: generic_file, path: docs/Spec.md }
        - { id: b, kind: generic_file, path: docs/spec.md }
`;
    expect(() => parseAndCompile(dupCase)).toThrow(/duplicate.*path/i);

    const tooManyProduces = Array.from(
      { length: WORKSPACE_MAX_ARTIFACTS + 1 },
      (_, i) => `        - { id: f${i}, kind: generic_file, path: docs/f${i}.md }`,
    ).join("\n");
    const overCap = `
schemaVersion: 1
name: over-cap
compat: { engine_min: "3.18.0" }
nodes:
  - id: n
    type: ai_coding
    action: { prompt: "hi" }
    output:
      produces:
${tooManyProduces}
`;
    expect(() => parseAndCompile(overCap)).toThrow(/13/);

    const sectionsNoPath = `
schemaVersion: 1
name: sec-no-path
compat: { engine_min: "3.18.0" }
nodes:
  - id: n
    type: ai_coding
    action: { prompt: "hi" }
    output:
      produces:
        - { id: a, kind: generic_file, required_sections: ["Intro"] }
`;
    expect(() => parseAndCompile(sectionsNoPath)).toThrow(/required_sections/i);

    const sectionsVisual = `
schemaVersion: 1
name: sec-visual
compat: { engine_min: "3.18.0" }
nodes:
  - id: n
    type: ai_coding
    action: { prompt: "hi" }
    output:
      produces:
        - id: shot
          kind: preview
          path: docs/shot.png
          visual_evidence: { role: screenshot }
          required_sections: ["Intro"]
`;
    expect(() => parseAndCompile(sectionsVisual)).toThrow(/visual_evidence/i);

    const aiAttemptRoot = `
schemaVersion: 1
name: ai-root
compat: { engine_min: "3.18.0" }
nodes:
  - id: n
    type: ai_coding
    action: { prompt: "hi" }
    output:
      produces:
        - { id: a, kind: generic_file, path: docs/a.md, root: attempt }
`;
    expect(() => parseAndCompile(aiAttemptRoot)).toThrow(/root/i);

    const cliWorkspaceRoot = `
schemaVersion: 1
name: cli-root
compat: { engine_min: "3.18.0" }
nodes:
  - id: n
    type: cli
    action: { command: "echo ok > a.md" }
    output:
      produces:
        - { id: a, kind: generic_file, path: a.md, root: workspace }
`;
    expect(() => parseAndCompile(cliWorkspaceRoot)).toThrow(/root/i);

    // Pathless produces (e.g. diff) cannot satisfy output.repair verifiable output check.
    const pathlessRepair = `
schemaVersion: 1
name: pathless-repair
compat: { engine_min: "3.18.0" }
nodes:
  - id: n
    type: ai_coding
    action: { prompt: "hi" }
    output:
      produces:
        - { id: diff, kind: diff }
      repair:
        enabled: true
`;
    expect(() => parseAndCompile(pathlessRepair)).toThrow(/verifiable/i);

    // Direct compileManifest rejects secret/internal and Windows-reserved produces[].path.
    for (const badPath of [".git/config", ".env", "docs/CON.md", ".maister/state.json"]) {
      const parsed = flowYamlV1Schema.parse(
        parseYaml(`
schemaVersion: 1
name: bad-path
compat: { engine_min: "3.18.0" }
nodes:
  - id: n
    type: ai_coding
    action: { prompt: "hi" }
    output:
      produces:
        - { id: a, kind: generic_file, path: "${badPath}" }
`),
      );
      expect(() => compileManifest(parsed), `compileManifest should reject ${badPath}`).toThrow();
    }

    // output.changes with required: false on non-AI node or invalid glob paths is rejected.
    const cliChangesFalse = `
schemaVersion: 1
name: cli-changes-false
compat: { engine_min: "3.18.0" }
nodes:
  - id: n
    type: cli
    action: { command: "echo ok" }
    output:
      changes: { required: false, paths: ["src/**"] }
`;
    expect(() => parseAndCompile(cliChangesFalse)).toThrow(/output\.changes/i);

    const badGlob = `
schemaVersion: 1
name: bad-glob
compat: { engine_min: "3.18.0" }
nodes:
  - id: n
    type: ai_coding
    action: { prompt: "hi" }
    output:
      changes: { required: true, paths: ["../escape/**"] }
`;
    expect(() => parseAndCompile(badGlob)).toThrow(/output\.changes\.paths/i);

    // YAML frontmatter closing --- must NOT match as a Setext H2 heading for the last key.
    const mdWithFrontmatter = `---
title: Architecture
Overview: draft
---

# Real Section

Body text.
`;
    expect(findMissingMarkdownSections(mdWithFrontmatter, ["Overview: draft", "Real Section"])).toEqual([
      "Overview: draft",
    ]);
  });
});
