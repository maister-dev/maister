import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import { FlowMetadataForm } from "@/components/flows/node-form/flow-metadata-form";
import { NodeSideForm } from "@/components/flows/node-form/node-side-form";
import { flowYamlV1Schema, type FlowYamlV1 } from "@/lib/config.schema";
import { flowYamlDiagnostics } from "@/lib/flows/authored-lint";
import { buildFlowMetadataFormLabels } from "@/lib/flows/editor/editor-labels";
import {
  compactSparseDefaults,
  compactSparseOutput,
  pruneEmptyListEntries,
} from "@/lib/flows/editor/manifest-normalize";
import { validateEditorManifest } from "@/lib/flows/editor/validation";
import { syncYamlToCanvas } from "@/lib/flows/editor/yaml-sync";
import { buildNodeSideFormLabels } from "@/lib/flows/node-side-form-labels";
import en from "@/messages/en.json";
import ru from "@/messages/ru.json";

function nestedTranslator(root: Record<string, any>) {
  return (key: string): string => {
    let cur: any = root;
    for (const part of key.split(".")) {
      cur = cur?.[part];
    }
    return typeof cur === "string" ? cur : key;
  };
}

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
      "outputChangesPaths",
      "optionUnset",
      "optionResume",
      "optionNewSession",
      "optionRepairEnabled",
      "optionRepairDisabled",
      "optionSessionUnavailableFail",
      "optionSessionUnavailableNewSession",
      "optionExhaustionFail",
      "optionExhaustionOnMismatch",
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

    const flowMetaKeys = [
      "defaultsSessionPolicy",
      "defaultsOutputRepair",
      "defaultsOutputRepairMaxTurns",
      "optionUnset",
      "optionResume",
      "optionNewSession",
      "optionEnabled",
      "optionDisabled",
    ];
    const enFlowMeta = (en as Record<string, any>).flowEditor.flowMeta;
    const ruFlowMeta = (ru as Record<string, any>).flowEditor.flowMeta;
    for (const key of flowMetaKeys) {
      expect(Object.hasOwn(enFlowMeta, key), `en flowMeta.${key}`).toBe(true);
      expect(Object.hasOwn(ruFlowMeta, key), `ru flowMeta.${key}`).toBe(true);
    }
  });

  it("UT-RWS-08 strips max_turns when disabled, renders RU Studio forms without English leakage, gates allow_session_override to human, and edits output.changes.paths", () => {
    // Disabling output_repair strips max_turns / subfields so schema validation passes.
    const disabledDefaults = compactSparseDefaults({
      output_repair: { enabled: false, max_turns: 3 },
    });
    expect(disabledDefaults).toEqual({ output_repair: { enabled: false } });
    const disabledOutput = compactSparseOutput({
      repair: {
        enabled: false,
        max_turns: 2,
        on_session_unavailable: "new_session",
        on_exhaustion: "on_mismatch",
      },
      changes: { required: true, paths: ["src/**", "  "] },
    });
    expect(disabledOutput).toEqual({
      repair: { enabled: false },
      changes: { required: true, paths: ["src/**", "  "] },
    });
    const prunedWithPaths = pruneEmptyListEntries(
      flowYamlV1Schema.parse({
        schemaVersion: 1,
        name: "changes-paths",
        compat: { engine_min: "3.18.0" },
        defaults: disabledDefaults,
        nodes: [
          {
            id: "impl",
            type: "ai_coding",
            action: { prompt: "edit" },
            output: disabledOutput,
            transitions: { success: "done" },
          },
        ],
      }),
    );
    expect(
      (prunedWithPaths.nodes?.[0] as Record<string, any>).output.changes.paths,
    ).toEqual(["src/**"]);

    // FlowMetadataForm in RU renders localized defaults labels with zero English leakage,
    // and hides max_turns when output_repair.enabled is unset or false.
    const ruFlowLabels = buildFlowMetadataFormLabels(
      nestedTranslator((ru as Record<string, any>).flowEditor),
    );
    const metaHtmlUnset = renderToStaticMarkup(
      createElement(FlowMetadataForm, {
        metadata: {},
        defaults: {},
        engineMin: "3.18.0",
        labels: ruFlowLabels,
        onChange: () => {},
        onDefaultsChange: () => {},
      }),
    );
    expect(metaHtmlUnset).toContain("Политика сессии по умолчанию");
    expect(metaHtmlUnset).toContain("Исправление вывода по умолчанию (3.18+)");
    expect(metaHtmlUnset).not.toContain("Default session policy");
    expect(metaHtmlUnset).not.toContain("flow-defaults-output-repair-max-turns");

    const metaHtmlEnabled = renderToStaticMarkup(
      createElement(FlowMetadataForm, {
        metadata: {},
        defaults: { output_repair: { enabled: true, max_turns: 2 } },
        engineMin: "3.18.0",
        labels: ruFlowLabels,
        onChange: () => {},
        onDefaultsChange: () => {},
      }),
    );
    expect(metaHtmlEnabled).toContain("flow-defaults-output-repair-max-turns");
    expect(metaHtmlEnabled).toContain("Макс. ходов исправления по умолчанию (1–5)");

    // NodeSideForm in RU hides allow_session_override on ai_coding, renders output.changes.paths
    // when changes.required === true, and only renders repair subfields when repair.enabled === true.
    const ruNodeLabels = buildNodeSideFormLabels(
      nestedTranslator((ru as Record<string, any>).flowEditor),
    );
    const aiHtml = renderToStaticMarkup(
      createElement(NodeSideForm, {
        node: {
          id: "impl",
          type: "ai_coding",
          action: { prompt: "work" },
          output: {
            changes: { required: true, paths: ["src/**"] },
            repair: { enabled: true, max_turns: 2 },
          },
        } as never,
        engineMin: "3.18.0",
        labels: ruNodeLabels,
        onChange: () => {},
      }),
    );
    expect(aiHtml).not.toContain("node-rework-allow-session-override");
    expect(aiHtml).toContain("node-output-changes-paths");
    expect(aiHtml).toContain("node-output-repair-max-turns");
    expect(aiHtml).toContain("Обязательные пути изменений (glob-маски)");

    const humanHtml = renderToStaticMarkup(
      createElement(NodeSideForm, {
        node: {
          id: "review",
          type: "human",
          finish: { human: { decisions: ["approve", "rework"] } },
        } as never,
        engineMin: "3.18.0",
        labels: ruNodeLabels,
        onChange: () => {},
      }),
    );
    expect(humanHtml).toContain("node-rework-allow-session-override");
  });

  it("keeps produces row React keys stable when Artifact ID is edited and guards max_turns against NaN", () => {
    const enNodeLabels = buildNodeSideFormLabels(
      nestedTranslator((en as Record<string, any>).flowEditor),
    );
    const enFlowLabels = buildFlowMetadataFormLabels(
      nestedTranslator((en as Record<string, any>).flowEditor),
    );

    const findByTestId = (tree: unknown, testId: string): any => {
      if (!tree || typeof tree !== "object") return null;
      if (Array.isArray(tree)) {
        for (const child of tree) {
          const hit = findByTestId(child, testId);
          if (hit) return hit;
        }
        return null;
      }
      const el = tree as { props?: Record<string, unknown> };
      if (
        el.props?.["data-testid"] === testId ||
        el.props?.testId === testId
      ) {
        return el;
      }
      return el.props?.children ? findByTestId(el.props.children, testId) : null;
    };

    const nodePatches: Record<string, unknown>[] = [];
    const baseNode = {
      id: "plan",
      type: "ai_coding",
      action: { prompt: "Produce files" },
      output: {
        repair: { enabled: true, max_turns: 2 },
        produces: [{ id: "arch", kind: "generic_file", path: "docs/arch.md" }],
      },
    };
    const tree1 = NodeSideForm({
      node: baseNode as never,
      engineMin: "3.18.0",
      labels: enNodeLabels,
      onChange: (patch) => nodePatches.push(patch as Record<string, unknown>),
    });
    const tree2 = NodeSideForm({
      node: {
        ...baseNode,
        output: {
          ...baseNode.output,
          produces: [{ id: "arch_renamed", kind: "generic_file", path: "docs/arch.md" }],
        },
      } as never,
      engineMin: "3.18.0",
      labels: enNodeLabels,
      onChange: () => {},
    });

    const row1 = findByTestId(tree1, "node-output-produce-0");
    const row2 = findByTestId(tree2, "node-output-produce-0");
    expect(row1?.key).toBe("produce:0");
    expect(row2?.key).toBe("produce:0");

    const kindSelect = findByTestId(tree1, "node-output-produce-0-kind");
    expect(Array.isArray(kindSelect?.props?.options)).toBe(true);
    expect(
      (kindSelect.props.options as Array<{ value: string }>).map((o) => o.value),
    ).toEqual(expect.arrayContaining(["generic_file", "plan", "diff", "test_report"]));

    const legacyTree = NodeSideForm({
      node: {
        ...baseNode,
        output: {
          ...baseNode.output,
          produces: [{ id: "legacy", kind: "custom_legacy_kind", path: "docs/legacy.md" }],
        },
      } as never,
      engineMin: "3.18.0",
      labels: enNodeLabels,
      onChange: () => {},
    });
    const legacySelect = findByTestId(legacyTree, "node-output-produce-0-kind");
    expect(
      (legacySelect.props.options as Array<{ value: string }>)[0]?.value,
    ).toBe("custom_legacy_kind");

    const nodeMaxTurns = findByTestId(tree1, "node-output-repair-max-turns");
    expect(nodeMaxTurns?.props).toMatchObject({ min: 1, max: 5, step: 1 });
    nodeMaxTurns.props.onChange("not-a-number");
    nodeMaxTurns.props.onChange("");
    nodeMaxTurns.props.onChange("4");
    expect((nodePatches[0] as any).output.repair.max_turns).toBeUndefined();
    expect((nodePatches[1] as any).output.repair.max_turns).toBeUndefined();
    expect((nodePatches[2] as any).output.repair.max_turns).toBe(4);

    const defaultsUpdates: unknown[] = [];
    const metaTree = FlowMetadataForm({
      metadata: {},
      defaults: { output_repair: { enabled: true, max_turns: 2 } },
      engineMin: "3.18.0",
      labels: enFlowLabels,
      onChange: () => {},
      onDefaultsChange: (next) => defaultsUpdates.push(next),
    });
    const defaultsMaxTurns = findByTestId(
      metaTree,
      "flow-defaults-output-repair-max-turns",
    );
    expect(defaultsMaxTurns?.props).toMatchObject({ min: 1, max: 5, step: 1 });
    defaultsMaxTurns.props.onChange("NaN");
    defaultsMaxTurns.props.onChange("3");
    expect((defaultsUpdates[0] as any).output_repair.max_turns).toBeUndefined();
    expect((defaultsUpdates[1] as any).output_repair.max_turns).toBe(3);
  });
});
