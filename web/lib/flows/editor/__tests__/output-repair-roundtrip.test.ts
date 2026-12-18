import { describe, expect, it } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import { flowYamlV1Schema, type FlowYamlV1 } from "@/lib/config.schema";
import { flowYamlDiagnostics } from "@/lib/flows/authored-lint";
import {
  compactSparseDefaults,
  compactSparseOutput,
  pruneEmptyListEntries,
} from "@/lib/flows/editor/manifest-normalize";
import { validateEditorManifest } from "@/lib/flows/editor/validation";
import { syncYamlToCanvas } from "@/lib/flows/editor/yaml-sync";
import en from "@/messages/en.json";
import ru from "@/messages/ru.json";

const LEGACY_370 = `schemaVersion: 1
name: legacy-flow
compat:
  engine_min: 3.7.0
nodes:
  - id: impl
    type: ai_coding
    action:
      prompt: Implement the task
    transitions:
      success: done
`;

const MODERN_318 = `schemaVersion: 1
name: modern-repair
compat:
  engine_min: 3.18.0
defaults:
  session_policy: resume
  output_repair:
    enabled: true
    max_turns: 2
nodes:
  - id: plan
    type: ai_coding
    action:
      prompt: Produce architecture and acceptance criteria
    output:
      changes:
        required: true
      repair:
        enabled: true
        max_turns: 1
        on_session_unavailable: fail
        on_exhaustion: fail
      produces:
        - id: arch
          kind: generic_file
          path: docs/architecture.md
          allow_empty: false
          required_sections:
            - Overview
            - "  "
    transitions:
      success: review
  - id: review
    type: human
    finish:
      human:
        decisions: [approve, rework]
        commentsVar: review_comments
    rework:
      allowedTargets: [plan]
      workspacePolicies: [keep, rewind-to-node-checkpoint, fresh-attempt]
      maxLoops: 2
      commentsVar: review_comments
      session_policy: new_session
      allow_session_override: true
    transitions:
      approve: done
      rework: plan
`;

describe("UT-RWS-08 — Flow Studio sparse YAML round-trip, lint & EN/RU parity", () => {
  it("UT-RWS-08 leaves 3.7.0 manifests untouched and keeps set/clear/re-set strictly sparse", () => {
    const parsedLegacy = flowYamlV1Schema.parse(parseYaml(LEGACY_370));
    const prunedLegacy = pruneEmptyListEntries(parsedLegacy);
    const reserialized = stringifyYaml(prunedLegacy);

    expect(reserialized).not.toContain("output_repair");
    expect(reserialized).not.toContain("allow_session_override");
    expect(reserialized).not.toContain("required_sections");
    expect(syncYamlToCanvas(reserialized, parsedLegacy)).toEqual({
      kind: "noop",
    });

    // Pruning trims blank required_sections and omits empty lists.
    const parsedModern = flowYamlV1Schema.parse(parseYaml(MODERN_318));
    const prunedModern = pruneEmptyListEntries(parsedModern);
    const planNode = prunedModern.nodes?.[0] as Record<string, any>;

    expect(planNode.output.produces[0].required_sections).toEqual(["Overview"]);
    expect(
      compactSparseOutput({
        repair: { enabled: undefined, max_turns: undefined },
        changes: undefined,
        produces: [],
        result: { schema: undefined },
      }),
    ).toBeUndefined();
    expect(
      compactSparseDefaults({
        session_policy: "",
        output_repair: { enabled: undefined },
      }),
    ).toBeUndefined();
  });

  it("UT-RWS-08 flags engine_min < 3.18.0 and defaults.output_repair + on_mismatch: retry conflict in authored-lint and editor validation", () => {
    const lowEngine = `schemaVersion: 1
name: too-old
compat:
  engine_min: 3.17.0
nodes:
  - id: impl
    type: ai_coding
    action:
      prompt: Do work
    output:
      changes:
        required: true
    transitions:
      success: done
`;
    const lowDiags = flowYamlDiagnostics(lowEngine);
    expect(lowDiags.some((d) => d.message.includes("3.18.0"))).toBe(true);
    const lowManifest = flowYamlV1Schema.parse(parseYaml(lowEngine)) as FlowYamlV1;
    expect(
      validateEditorManifest(lowManifest).issues.some((i) =>
        i.message.includes("3.18.0"),
      ),
    ).toBe(true);

    const conflict = `schemaVersion: 1
name: conflict
compat:
  engine_min: 3.18.0
defaults:
  output_repair:
    enabled: true
nodes:
  - id: impl
    type: ai_coding
    action:
      prompt: Do work
    output:
      result:
        schema: ./out.json
        on_mismatch: retry
    rework:
      allowedTargets: [impl]
      workspacePolicies: [keep]
      maxLoops: 1
    transitions:
      success: done
`;
    const conflictDiags = flowYamlDiagnostics(conflict);
    expect(conflictDiags.length).toBeGreaterThan(0);
    expect(
      conflictDiags.some((d) => d.message.toLowerCase().includes("on_mismatch")),
    ).toBe(true);
  });

  it("UT-RWS-08 keeps EN and RU localization keys aligned for all Phase 5 surfaces", () => {
    const runKeys = [
      "reviewPreviewConfirmDestructive",
      "reworkWorkspaceLabel",
      "reworkWorkspaceKeep",
      "reworkWorkspaceRewind",
      "reworkWorkspaceFreshAttempt",
      "reworkSessionLabel",
      "reworkSessionResume",
      "reworkSessionNew",
      "reworkSessionLockedFreshAttempt",
      "reworkSessionLockedPolicy",
      "reworkSessionHintMaxOutputTokens",
      "reworkEligibilityNoPrior",
      "reworkEligibilityContextExhausted",
      "reworkEligibilityAdapterUnsupported",
      "reworkEligibilitySessionUnavailable",
      "reworkEligibilityRunnerIncompatible",
      "reworkStaleContextWarning",
      "reworkCheckpointMissingWarning",
      "outputRepairProgress",
      "outputRepairRepaired",
      "outputRepairExhausted",
      "outputRepairSessionUnavailable",
      "outputRepairCancelled",
      "outputRepairNonRecoverable",
      "outputRepairSessionContinued",
      "outputRepairSessionFresh",
      "outputRepairWorkspacePreserved",
      "outputRepairWorkspaceChanged",
      "outputRepairHistoryToggle",
      "outputRepairOriginalFailureLabel",
      "outputRepairRoundHeading",
      "outputRepairModeLiveReuse",
      "outputRepairModeSessionResume",
      "outputRepairModeFreshFallback",
      "outputRepairResolvedLabel",
      "outputRepairRemainingLabel",
    ];
    for (const key of runKeys) {
      expect(Object.hasOwn(en.run, key), `en.run.${key}`).toBe(true);
      expect(Object.hasOwn(ru.run, key), `ru.run.${key}`).toBe(true);
    }

    const reasonKeys = [
      "session_policy_locked",
      "workspace_checkpoint_unknown",
      "stale_review_preview_fingerprint",
    ];
    for (const key of reasonKeys) {
      expect(Object.hasOwn(en.run.errorReasons, key), `en reason ${key}`).toBe(true);
      expect(Object.hasOwn(ru.run.errorReasons, key), `ru reason ${key}`).toBe(true);
    }

    const studioKeys = [
      "reworkSessionPolicy",
      "reworkAllowSessionOverride",
      "nodeSessionPolicy",
      "outputRepair",
      "outputRepairMode",
      "outputRepairMaxTurns",
      "outputRepairOnSessionUnavailable",
      "outputRepairOnExhaustion",
      "outputChangesRequired",
      "outputProduces",
      "outputProducesAdd",
      "outputProducesRemove",
      "outputProducesId",
      "outputProducesKind",
      "outputProducesPath",
      "outputProducesAllowEmpty",
      "outputProducesRequiredSections",
    ];
    const enNodeForm = (en as Record<string, any>).flowEditor.nodeForm;
    const ruNodeForm = (ru as Record<string, any>).flowEditor.nodeForm;
    for (const key of studioKeys) {
      expect(Object.hasOwn(enNodeForm, key), `en nodeForm.${key}`).toBe(true);
      expect(Object.hasOwn(ruNodeForm, key), `ru nodeForm.${key}`).toBe(true);
    }
  });
});
