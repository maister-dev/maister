"use client";

import type {
  GateDraft,
  GateFormLabels,
} from "@/components/flows/node-form/gate-form";
import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { ProjectCapabilityCatalogEntry } from "@/lib/capabilities/project-catalog";
import { ARTIFACT_KINDS, type FlowYamlV1 } from "@/lib/config.schema";
import type { TransitionTarget } from "@/lib/flows/graph/transition-target";
import type {
  TemplateVariableEntry,
  TemplateVariableUsageWarning,
} from "@/lib/flows/editor/template-variable-catalog";
import type {
  CapabilityOption,
  ReferenceSourceGroup,
  ReferenceSourceKind,
} from "@/lib/flows/editor/reference-sources";
import type { MultiSelectFieldLabels } from "@/components/flows/node-form/multi-select-field";
import type { StringListFieldLabels } from "@/components/flows/node-form/string-list-field";
import type {
  SchemaRefFieldLabels,
  SchemaRefFile,
} from "@/components/flows/node-form/schema-ref-field";
import type { ReactElement } from "react";

import { PlusIcon, TrashIcon } from "@heroicons/react/24/outline";

import { SelectField } from "@/components/ui/select-field";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { Button } from "@/components/ui/button";
import { TextField, TextareaField } from "@/components/ui/text-field";
import { CapabilityComposer } from "@/components/capabilities/capability-composer";
import { GateForm } from "@/components/flows/node-form/gate-form";
import { MultiSelectField } from "@/components/flows/node-form/multi-select-field";
import { McpSelect } from "@/components/mcp/mcp-select";
import { ReferenceCombobox } from "@/components/flows/node-form/reference-combobox";
import { SchemaRefField } from "@/components/flows/node-form/schema-ref-field";
import { StringListField } from "@/components/flows/node-form/string-list-field";
import { WaitFields } from "@/components/flows/node-form/wait-fields";
import { FIELD_LABEL_CLASS, fieldRecipe } from "@/components/ui/primitives";
import { blankDecide } from "@/lib/flows/editor/node-form";
import { compactSparseOutput } from "@/lib/flows/editor/manifest-normalize";
import {
  isAiOutputNodeType,
  manifestSupportsOutputRepair,
} from "@/lib/flows/graph/output-repair";
import {
  resolveFreeTextSourceKind,
  sourcePatchFromSelection,
} from "@/lib/flows/editor/reference-sources";

type NodeDef = NonNullable<FlowYamlV1["nodes"]>[number];

export type NodeSideFormLabels = {
  empty: string;
  action: string;
  settings: string;
  gates: string;
  transitions: string;
  rework: string;
  output: string;
  prompt: string;
  command: string;
  formSchema: string;
  model: string;
  // M42 (ADR-114): the unified runner picker + session selector for
  // runner-bearing nodes (ai_coding/judge/orchestrator).
  runner: string;
  runnerInline: string;
  session: string;
  sessionDefault: string;
  thinkingEffort: string;
  permissionMode: string;
  workspaceAccess: string;
  restrictions: string;
  mcps: string;
  delegation: string;
  maxFanout: string;
  maxDepth: string;
  delegationAdvisory: string;
  maxActiveChildren: string;
  budget: string;
  budgetMaxTokens: string;
  budgetWallClockMinutes: string;
  budgetMaxChildRuns: string;
  budgetConsecutiveFailures: string;
  budgetHint: string;
  enforcement: {
    title: string;
    mcps: string;
    tools: string;
    restrictions: string;
    permissionMode: string;
    workspaceAccess: string;
    hooks: string;
  };
  timeoutMs: string;
  timeoutMsHint: string;
  environmentPolicy: string;
  failureClass: string;
  decisions: string;
  criticality: string;
  roles: string;
  assignees: string;
  allowTakeover: string;
  outputSchema: string;
  outputRequired: string;
  schemaRef: SchemaRefFieldLabels;
  presentation: string;
  presentationWidth: string;
  presentationHeight: string;
  presentationColor: string;
  reworkAllowedTargets: string;
  reworkWorkspacePolicies: string;
  reworkMaxLoops: string;
  reworkCommentsVar: string;
  reworkSessionPolicy?: string;
  reworkAllowSessionOverride?: string;
  nodeSessionPolicy?: string;
  outputRepair?: string;
  outputRepairMode?: string;
  outputRepairMaxTurns?: string;
  outputRepairOnSessionUnavailable?: string;
  outputRepairOnExhaustion?: string;
  outputChangesRequired?: string;
  outputChangesPaths?: string;
  optionUnset?: string;
  optionResume?: string;
  optionNewSession?: string;
  optionRepairEnabled?: string;
  optionRepairDisabled?: string;
  optionSessionUnavailableFail?: string;
  optionSessionUnavailableNewSession?: string;
  optionExhaustionFail?: string;
  optionExhaustionOnMismatch?: string;
  outputProduces?: string;
  outputProducesAdd?: string;
  outputProducesRemove?: string;
  outputProducesId?: string;
  outputProducesKind?: string;
  outputProducesPath?: string;
  outputProducesAllowEmpty?: string;
  outputProducesRequiredSections?: string;
  transitionOutcome: string;
  transitionTarget: string;
  addTransition: string;
  removeTransition: string;
  noTransitions: string;
  noGates: string;
  consensus: ConsensusFormLabels;
  decide: DecideFormLabels;
  hooks: HooksFormLabels;
  promptComposer: {
    placeholder: string;
    unsupported: string;
    variableButton: string;
    variableConditional: string;
    variableWarning: string;
  };
  multiSelect: MultiSelectFieldLabels;
  stringList: StringListFieldLabels;
  gate: GateFormLabels;
};

// ADR-108 (M40) — the `hooks` capability-class editor labels.
export type HooksFormLabels = {
  title: string;
  repetitionMax: string;
  noProgressMaxTurns: string;
  pathGuardAllowedPaths: string;
  disabled: string;
  hint: string;
};

export type DecideFormLabels = {
  title: string;
  source: string;
  sourceNone: string;
  sourceOutput: string;
  sourceVerdict: string;
  path: string;
  when: string;
  target: string;
  default: string;
  addCase: string;
  removeCase: string;
  noCases: string;
  onMismatch: string;
  onMismatchNone: string;
  onMismatchRetry: string;
  hint: string;
};

export type ConsensusFormLabels = {
  participants: string;
  participantId: string;
  participantSource: string;
  addParticipant: string;
  removeParticipant: string;
  materialAxes: string;
  materialAxesHint: string;
  synthesizerSource: string;
  runnersGroup: string;
  agentsGroup: string;
  sourcePlaceholder: string;
  sourceEmptyHint: string;
  asRunner: string;
  asAgent: string;
  roundsMode: string;
  roundsMax: string;
  onNoConsensus: string;
};

const FIELD_CLS = fieldRecipe({ size: "sm" });
const COMPOSER_FIELD_CLS = fieldRecipe({
  className: "min-h-[90px] overflow-y-auto",
  multiline: true,
  size: "sm",
});
// ADR-165: the four budget keys, table-driven so the form and the loader's
// required-key list stay one list rather than two that drift.
const BUDGET_FIELDS = [
  {
    key: "max_tokens",
    label: "budgetMaxTokens",
    testid: "node-delegation-budget-max-tokens",
  },
  {
    key: "wall_clock_minutes",
    label: "budgetWallClockMinutes",
    testid: "node-delegation-budget-wall-clock-minutes",
  },
  {
    key: "max_child_runs",
    label: "budgetMaxChildRuns",
    testid: "node-delegation-budget-max-child-runs",
  },
  {
    key: "consecutive_failures",
    label: "budgetConsecutiveFailures",
    testid: "node-delegation-budget-consecutive-failures",
  },
] as const;

const SECTION_CLS =
  "font-mono text-[10px] font-bold uppercase tracking-[0.1em] text-ink";

type Rec = Record<string, unknown>;
type ActorSourceSets = {
  runners: ReadonlySet<string>;
  agents: ReadonlySet<string>;
};

function asRec(value: unknown): Rec {
  return (value && typeof value === "object" ? value : {}) as Rec;
}

function str(value: unknown): string {
  return value === undefined || value === null ? "" : String(value);
}

function strList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

const WORKSPACE_POLICY_OPTIONS: CapabilityOption[] = [
  { value: "keep", label: "keep" },
  { value: "rewind-to-node-checkpoint", label: "rewind-to-node-checkpoint" },
  { value: "fresh-attempt", label: "fresh-attempt" },
];

function compactRec(value: Rec): Rec {
  const next: Rec = {};

  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) next[key] = entry;
  }

  return next;
}

function buildKnownSourceSets(
  groups: readonly ReferenceSourceGroup[],
): ActorSourceSets {
  const runners = new Set<string>();
  const agents = new Set<string>();

  for (const group of groups) {
    const target = group.kind === "agent" ? agents : runners;

    if (!isActorSourceKind(group.kind)) continue;

    for (const option of group.options) {
      target.add(option.value);
    }
  }

  return { runners, agents };
}

function isActorSourceKind(kind: ReferenceSourceKind): kind is ActorSourceKind {
  return kind === "runner" || kind === "agent";
}

function sourceValueFor(source: Rec): string {
  return str(source.runner) || str(source.agent);
}

function sourceDeclaredKindFor(source: Rec): ActorSourceKind | undefined {
  if (str(source.runner)) return "runner";
  if (str(source.agent)) return "agent";

  return undefined;
}

function unknownSourceKindFor(
  value: string,
  declaredKind: ActorSourceKind | undefined,
  known: ActorSourceSets,
): ActorSourceKind | undefined {
  const normalized = value.trim();

  if (normalized.length === 0) return undefined;
  if (known.runners.has(normalized) || known.agents.has(normalized)) {
    return undefined;
  }

  return declaredKind ?? resolveFreeTextSourceKind(normalized, known);
}

function patchSourceSelection(kind: ActorSourceKind, value: string): Rec {
  if (value.trim().length === 0) {
    return { agent: undefined, runner: undefined };
  }

  return sourcePatchFromSelection(kind, value);
}

// M42 (ADR-114): a runner-bearing node (ai_coding/judge/orchestrator) selects its
// runner via `settings.runner` (a `runner_profiles` ref string) OR binds a catalog
// agent via `settings.agent` — the same runner/agent duality consensus uses. An
// inline-object `settings.runner` (the advanced unified config form) carries no
// string ref, so the visual picker shows an empty value + a YAML-only hint.
function nodeActorSourceRec(settings: Rec): Rec {
  return {
    runner: typeof settings.runner === "string" ? settings.runner : undefined,
    agent: str(settings.agent) || undefined,
  };
}

function nodeRunnerIsInlineObject(settings: Rec): boolean {
  return settings.runner !== undefined && typeof settings.runner !== "string";
}

function NodeTargetField({
  testid,
  label,
  value,
  options,
  readOnly = false,
  noneLabel = "—",
  onChange,
}: {
  testid: string;
  label: string;
  value: string;
  options: readonly string[];
  readOnly?: boolean;
  noneLabel?: string;
  onChange: (value: string) => void;
}): ReactElement {
  return (
    <SelectField
      disabled={readOnly}
      label={label}
      options={[
        { value: "", label: noneLabel },
        ...options.map((opt) => ({ value: String(opt), label: opt })),
      ]}
      size="sm"
      testId={testid}
      value={value}
      onChange={onChange}
    />
  );
}

export type NodePresentationStyle = {
  width?: number;
  height?: number;
  color?: string;
};

type ActorSourceKind = Exclude<ReferenceSourceKind, "schema">;

export function NodeSideForm({
  node,
  labels,
  participantSources = [],
  sessionNames = [],
  engineMin,
  schemaFiles,
  promptCatalog,
  promptAdapter,
  promptVariableCatalog,
  promptVariableWarnings,
  mcpOptions,
  presentation,
  readOnly = false,
  waitTargets = [],
  onChange,
  onWriteSchemaFile,
  onPresentationChange,
}: {
  node: NodeDef | null;
  labels: NodeSideFormLabels;
  participantSources?: ReferenceSourceGroup[];
  // M42 (ADR-114): names declared in the flow's top-level `sessions:` map, for
  // the runner-bearing node's session selector. Empty → only the implicit
  // `default` (the empty option) is offered.
  sessionNames?: string[];
  // ADR-252: pinned compat.engine_min for gating 3.18.0 authoring controls.
  engineMin?: string;
  schemaFiles?: SchemaRefFile[];
  // The `/`-autosuggest capability catalog for the action.prompt composer
  // (editor mount). Absent → the read-only viewer degrades to a plain textarea.
  promptCatalog?: ProjectCapabilityCatalogEntry[];
  promptAdapter?: AdapterId;
  promptVariableCatalog?: readonly TemplateVariableEntry[];
  promptVariableWarnings?: readonly TemplateVariableUsageWarning[];
  // Catalog options for the MCP multiselect (free-add allowed);
  // absent → empty catalog (free-add still works in the editor).
  mcpOptions?: CapabilityOption[];
  presentation?: NodePresentationStyle;
  // Read-only (package viewer T1.4): every field renders as a disabled/read-only
  // value, add/remove controls are dropped, and edits are no-ops. DEFAULTS to
  // false so the live Flow Studio editor render + behavior is byte-identical.
  readOnly?: boolean;
  waitTargets?: readonly string[];
  onChange: (next: NodeDef) => void;
  onWriteSchemaFile?: (path: string, content: string) => void;
  onPresentationChange?: (patch: NodePresentationStyle) => void;
}): ReactElement {
  if (node === null) {
    return (
      <div
        className="rounded-lg border border-line bg-paper p-4 font-mono text-[11px] text-mute"
        data-testid="node-side-form-empty"
      >
        {labels.empty}
      </div>
    );
  }

  if (node.type === "wait")
    return (
      <WaitFields
        key={node.id}
        node={node}
        readOnly={readOnly}
        targets={waitTargets}
        onChange={onChange}
      />
    );

  const n = node as unknown as Rec;
  const type = str(n.type);
  const action = asRec(n.action);
  const settings = asRec(n.settings);
  const rework = asRec(n.rework);
  const result = asRec(asRec(n.output).result);
  const gates = (asRec(n.pre_finish).gates as GateDraft[] | undefined) ?? [];

  // In read-only mode every setter is a no-op (defense in depth — the inputs are
  // already disabled/read-only, but a synthetic change must not mutate either).
  const emit = (next: Rec): void => {
    if (readOnly) return;
    onChange(next as unknown as NodeDef);
  };
  const setSetting = (key: string, value: unknown): void =>
    emit({ ...n, settings: { ...settings, [key]: value } });
  // M42 (ADR-114): selecting a runner sets `settings.runner` and clears
  // `settings.agent` (and vice versa) — runner XOR agent, mirroring consensus.
  const setNodeActorSource = (kind: ActorSourceKind, value: string): void => {
    const patch = patchSourceSelection(kind, value);

    emit({
      ...n,
      settings: compactRec({
        ...settings,
        runner: patch.runner,
        agent: patch.agent,
      }),
    });
  };
  // M42 (ADR-114): the node's `session:` — empty removes the field (implicit
  // `default`/solo session); a value joins that named `sessions:` group.
  const setNodeSession = (value: string): void => {
    if (value === "") {
      const rest = { ...n };

      delete rest.session;
      emit(rest);

      return;
    }

    emit({ ...n, session: value });
  };
  const setEnforcement = (cls: string, value: string): void => {
    const next: Record<string, unknown> = {
      ...(settings.enforcement as Record<string, unknown> | undefined),
    };

    if (value === "") delete next[cls];
    else next[cls] = value;
    setSetting("enforcement", Object.keys(next).length ? next : undefined);
  };
  // ADR-108 (M40) — the `hooks` block is sparse: its presence is derived from
  // content (any populated sub-field) rather than a separate enable toggle, so
  // clearing every field removes `settings.hooks` entirely. Cross-node concerns
  // (engine_min >= 1.8.0 when `hooks` is declared) stay in compile, never here.
  const hooks = asRec(settings.hooks);
  const setHooks = (patch: Rec): void => {
    const next: Rec = { ...hooks, ...patch };

    for (const key of Object.keys(next)) {
      if (next[key] === undefined) delete next[key];
    }
    setSetting("hooks", Object.keys(next).length ? next : undefined);
  };
  // Orchestrator-only (M37/ADR-098): settings.delegation bounds the run-tree.
  // Sparse like hooks — clearing both fields removes the block entirely.
  const delegation = asRec(settings.delegation);
  const budget = asRec(delegation.budget);
  // ADR-165: the budget sub-block stays sparse the same way — clearing every
  // field removes the block, so an author never persists a half-declared budget
  // the loader would then refuse.
  const setBudget = (patch: Rec): void => {
    const next: Rec = { ...budget, ...patch };

    for (const key of Object.keys(next)) {
      if (next[key] === undefined) delete next[key];
    }
    setDelegation({ budget: Object.keys(next).length ? next : undefined });
  };
  const setDelegation = (patch: Rec): void => {
    const next: Rec = { ...delegation, ...patch };

    for (const key of Object.keys(next)) {
      if (next[key] === undefined) delete next[key];
    }
    setSetting("delegation", Object.keys(next).length ? next : undefined);
  };
  const setAction = (key: string, value: unknown): void =>
    emit({ ...n, action: { ...action, [key]: value } });
  const setRework = (patch: Rec): void => {
    const next: Rec = { ...rework, ...patch };

    for (const key of Object.keys(next)) {
      if (next[key] === undefined) delete next[key];
    }
    if (Object.keys(next).length === 0) {
      const rest = { ...n };

      delete rest.rework;
      emit(rest);

      return;
    }
    emit({ ...n, rework: next });
  };
  const setOutput = (nextOutput: Rec | undefined): void => {
    const compacted = compactSparseOutput(nextOutput);

    if (!compacted) {
      const rest = { ...n };

      delete rest.output;
      emit(rest);

      return;
    }
    emit({ ...n, output: compacted });
  };
  const setResult = (patch: Rec): void =>
    setOutput({ ...asRec(n.output), result: { ...result, ...patch } });
  const isAiOutputType = isAiOutputNodeType(type);
  const supportsRepair318 = manifestSupportsOutputRepair(engineMin);
  const repair = asRec(asRec(n.output).repair);
  const changes = asRec(asRec(n.output).changes);
  const produces = Array.isArray(asRec(n.output).produces)
    ? (asRec(n.output).produces as Rec[])
    : [];
  const setRepair = (patch: Rec): void => {
    if ("enabled" in patch && patch.enabled === undefined) {
      setOutput({ ...asRec(n.output), repair: undefined });

      return;
    }
    if (patch.enabled === false) {
      setOutput({ ...asRec(n.output), repair: { enabled: false } });

      return;
    }
    setOutput({ ...asRec(n.output), repair: { ...repair, ...patch } });
  };
  const setChangesRequired = (required: boolean): void =>
    setOutput({
      ...asRec(n.output),
      changes: required ? { ...changes, required: true } : undefined,
    });
  const setChangesPaths = (paths: string[]): void =>
    setOutput({
      ...asRec(n.output),
      changes: {
        ...changes,
        required: true,
        paths: paths.length > 0 ? paths : undefined,
      },
    });
  const setProducesAt = (index: number, patch: Rec): void => {
    const next = produces.map((item, i) => {
      if (i !== index) return item;
      const merged: Rec = { ...item, ...patch };

      for (const k of Object.keys(merged)) {
        if (merged[k] === undefined || merged[k] === "") delete merged[k];
      }
      if (merged.allow_empty === true) delete merged.allow_empty;
      if (
        Array.isArray(merged.required_sections) &&
        merged.required_sections.length === 0
      ) {
        delete merged.required_sections;
      }

      return merged;
    });

    setOutput({ ...asRec(n.output), produces: next });
  };
  const setGate = (index: number, next: GateDraft): void => {
    const nextGates = gates.map((g, i) => (i === index ? next : g));

    emit({ ...n, pre_finish: { ...asRec(n.pre_finish), gates: nextGates } });
  };
  const removeGateAt = (index: number): void => {
    const nextGates = gates.filter((_, i) => i !== index);

    emit({ ...n, pre_finish: { ...asRec(n.pre_finish), gates: nextGates } });
  };

  const transitions = asRec(n.transitions) as Record<string, TransitionTarget>;
  const transitionRows = Object.entries(transitions);
  const setTransitionRow = (
    index: number,
    outcome: string,
    target: TransitionTarget,
  ): void => {
    const next: Record<string, TransitionTarget> = {};

    transitionRows.forEach(([o, t], i) => {
      if (i === index) {
        if (outcome) next[outcome] = target;
      } else {
        next[o] = t;
      }
    });
    emit({ ...n, transitions: next });
  };
  const removeTransitionRow = (index: number): void => {
    const next = Object.fromEntries(
      transitionRows.filter((_, i) => i !== index),
    );

    emit({ ...n, transitions: next });
  };
  const addTransitionRow = (): void => {
    let i = 1;

    while (transitions[`outcome_${i}`] !== undefined) i += 1;

    emit({ ...n, transitions: { ...transitions, [`outcome_${i}`]: "done" } });
  };

  const participants = Array.isArray(n.participants)
    ? (n.participants as Rec[])
    : [];
  const setParticipant = (index: number, patch: Rec): void => {
    const next = participants.map((participant, i) =>
      i === index ? compactRec({ ...participant, ...patch }) : participant,
    );

    emit({ ...n, participants: next });
  };
  const addParticipant = (): void => {
    let index = participants.length + 1;
    const existing = new Set(participants.map((p) => str(p.id)));

    while (existing.has(`participant_${index}`)) index += 1;

    emit({
      ...n,
      participants: [
        ...participants,
        { id: `participant_${index}`, runner: "" },
      ],
    });
  };
  const removeParticipant = (index: number): void =>
    emit({
      ...n,
      participants: participants.filter((_, i) => i !== index),
    });
  const synthesizer = asRec(n.synthesizer);
  const setSynthesizer = (patch: Rec): void =>
    emit({ ...n, synthesizer: compactRec(patch) });
  const sourceSets = buildKnownSourceSets(participantSources);
  const setParticipantSource = (
    index: number,
    kind: ActorSourceKind,
    value: string,
  ): void => {
    setParticipant(index, patchSourceSelection(kind, value));
  };
  const setSynthesizerSource = (kind: ActorSourceKind, value: string): void => {
    setSynthesizer(patchSourceSelection(kind, value));
  };

  const isPromptType =
    type === "ai_coding" || type === "judge" || type === "orchestrator";
  const isConsensusType = type === "consensus";
  const isCommandType = type === "cli" || type === "check";
  // M42 (ADR-114): the session selector always offers the node's CURRENT session
  // (so an undeclared ref stays visible + correctable) plus every declared name.
  const currentSession = str(n.session);
  const sessionOptions = Array.from(
    new Set([...(currentSession ? [currentSession] : []), ...sessionNames]),
  );

  // M38 (ADR-103) — Routing (`decide`) sub-panel. Offered when the node can
  // produce a routable signal: it declares `output.result` (→ from: output) OR
  // carries a verdict-producing gate (ai_judgment / skill_check → from: verdict).
  const hasOutputResult = typeof result.schema === "string";
  const hasVerdictGate = gates.some(
    (g) => g.kind === "ai_judgment" || g.kind === "skill_check",
  );
  const decide = asRec(n.decide);
  const hasDecide = n.decide !== undefined && n.decide !== null;
  // Always offer the panel for a routable node; also keep it visible when a
  // `decide` already exists so a misconfigured table stays editable/removable.
  const showRouting = hasOutputResult || hasVerdictGate || hasDecide;

  const decideFrom = str(decide.from);
  const decideSource: "" | "output" | "verdict" =
    decideFrom === "verdict"
      ? "verdict"
      : decideFrom.startsWith("output.")
        ? "output"
        : "";
  const decideCases = Array.isArray(decide.cases)
    ? (decide.cases as Rec[])
    : [];
  const whenCases = decideCases
    .map((c, i) => ({ c, i }))
    .filter(({ c }) => typeof c.when === "string");
  const defaultCase = decideCases.find((c) => c.default === true);

  const setDecide = (next: Rec | undefined): void => {
    if (next === undefined) {
      const rest = { ...n };

      delete rest.decide;
      emit(rest);

      return;
    }

    emit({ ...n, decide: next });
  };
  const setDecideSource = (source: "" | "output" | "verdict"): void => {
    if (source === "") {
      setDecide(undefined);
    } else {
      setDecide(blankDecide(source) as Rec);
    }
  };
  const writeDecideCases = (cases: Rec[]): void =>
    setDecide({ from: "verdict", cases });
  const setVerdictCase = (
    caseIndex: number,
    when: string,
    target: string,
  ): void => {
    const next = decideCases.map((c, i) =>
      i === caseIndex ? { when, target } : c,
    );

    writeDecideCases(next);
  };
  const removeVerdictCase = (caseIndex: number): void =>
    writeDecideCases(decideCases.filter((_, i) => i !== caseIndex));
  const addVerdictCase = (): void => {
    const idx = defaultCase
      ? decideCases.indexOf(defaultCase)
      : decideCases.length;
    const next = [...decideCases];

    next.splice(idx, 0, { when: "confidence >= 0.8", target: "done" });
    writeDecideCases(next);
  };
  const setDefaultTarget = (target: string): void => {
    const withoutDefault = decideCases.filter((c) => c.default !== true);

    writeDecideCases([...withoutDefault, { default: true, target }]);
  };
  const onMismatch = str(result.on_mismatch);
  const setOnMismatch = (value: string): void => {
    if (value === "") {
      const restResult = { ...result };

      delete restResult.on_mismatch;
      emit({ ...n, output: { ...asRec(n.output), result: restResult } });

      return;
    }

    setResult({ on_mismatch: value });
  };

  return (
    <div
      className="grid gap-4 rounded-lg border border-line bg-paper p-4"
      data-testid="node-side-form"
    >
      <div className="font-mono text-[11px] font-bold text-ink">
        {str(n.id)} · {type}
      </div>

      <section className="grid gap-2">
        <h3 className={SECTION_CLS}>{labels.action}</h3>
        {isPromptType && promptCatalog ? (
          <div className="grid gap-1">
            <span className={FIELD_LABEL_CLASS}>{labels.prompt}</span>
            <CapabilityComposer
              agent={promptAdapter ?? "claude"}
              ariaLabel={labels.prompt}
              catalog={promptCatalog}
              className={COMPOSER_FIELD_CLS}
              disabled={readOnly}
              labels={{
                placeholder: labels.promptComposer.placeholder,
                unsupportedBadge: labels.promptComposer.unsupported,
                variableButton: labels.promptComposer.variableButton,
                variableConditionalBadge:
                  labels.promptComposer.variableConditional,
                variableWarning: labels.promptComposer.variableWarning,
              }}
              testId="node-action-prompt"
              value={str(action.prompt)}
              variableCatalog={promptVariableCatalog}
              variableWarnings={promptVariableWarnings}
              onChange={(v) => setAction("prompt", v)}
            />
          </div>
        ) : isPromptType ? (
          <TextareaField
            label={labels.prompt}
            readOnly={readOnly}
            size="sm"
            spellCheck={false}
            testId="node-action-prompt"
            value={str(action.prompt)}
            onChange={(nextValue) => setAction("prompt", nextValue)}
          />
        ) : null}
        {isConsensusType ? (
          <TextareaField
            label={labels.prompt}
            readOnly={readOnly}
            size="sm"
            spellCheck={false}
            testId="node-consensus-prompt"
            value={str(n.prompt)}
            onChange={(nextValue) => emit({ ...n, prompt: nextValue })}
          />
        ) : null}
        {isCommandType ? (
          <TextField
            label={labels.command}
            readOnly={readOnly}
            size="sm"
            testId="node-action-command"
            value={str(action.command)}
            onChange={(v) => setAction("command", v)}
          />
        ) : null}
      </section>

      <section className="grid gap-2">
        <h3 className={SECTION_CLS}>{labels.settings}</h3>
        {type === "ai_coding" || type === "judge" || type === "orchestrator" ? (
          <>
            <ReferenceCombobox
              asAgentLabel={labels.consensus.asAgent}
              asRunnerLabel={labels.consensus.asRunner}
              emptyHint={labels.consensus.sourceEmptyHint}
              groups={participantSources}
              label={labels.runner}
              placeholder={labels.consensus.sourcePlaceholder}
              readOnly={readOnly}
              testid="node-runner-source"
              unknownKind={unknownSourceKindFor(
                sourceValueFor(nodeActorSourceRec(settings)),
                sourceDeclaredKindFor(nodeActorSourceRec(settings)),
                sourceSets,
              )}
              value={sourceValueFor(nodeActorSourceRec(settings))}
              onInputValue={(value) =>
                setNodeActorSource(
                  resolveFreeTextSourceKind(value, sourceSets),
                  value,
                )
              }
              onSelect={(value, kind) => {
                if (!isActorSourceKind(kind)) return;
                setNodeActorSource(kind, value);
              }}
              onUnknownKindChange={(kind) =>
                setNodeActorSource(
                  kind,
                  sourceValueFor(nodeActorSourceRec(settings)),
                )
              }
            />
            {nodeRunnerIsInlineObject(settings) ? (
              <p
                className="font-mono text-[10px] text-mute"
                data-testid="node-runner-inline-hint"
              >
                {labels.runnerInline}
              </p>
            ) : null}
            <NodeTargetField
              label={labels.session}
              noneLabel={labels.sessionDefault}
              options={sessionOptions}
              readOnly={readOnly}
              testid="node-session"
              value={currentSession}
              onChange={(v) => setNodeSession(v)}
            />
            <NodeTargetField
              label={labels.thinkingEffort}
              options={["low", "medium", "high"]}
              readOnly={readOnly}
              testid="node-thinking-effort"
              value={str(settings.thinkingEffort)}
              onChange={(v) => setSetting("thinkingEffort", v || undefined)}
            />
            <NodeTargetField
              label={labels.permissionMode}
              options={["ask", "allow", "deny"]}
              readOnly={readOnly}
              testid="node-permission-mode"
              value={str(settings.permissionMode)}
              onChange={(v) => setSetting("permissionMode", v || undefined)}
            />
            <StringListField
              label={labels.restrictions}
              labels={labels.stringList}
              readOnly={readOnly}
              testid="node-restrictions"
              values={strList(settings.restrictions)}
              onChange={(next) =>
                setSetting("restrictions", next.length ? next : undefined)
              }
            />
            <McpSelect
              allowFreeAdd
              label={labels.mcps}
              labels={labels.multiSelect}
              options={(mcpOptions ?? []).map((o) => ({
                value: o.value,
                label: o.label,
              }))}
              readOnly={readOnly}
              testid="node-mcps"
              values={strList(settings.mcps)}
              onChange={(next) =>
                setSetting("mcps", next.length ? next : undefined)
              }
            />
            <div className="grid gap-2">
              <h4 className={SECTION_CLS}>{labels.enforcement.title}</h4>
              {(
                [
                  "mcps",
                  "tools",
                  "restrictions",
                  "permissionMode",
                  "workspaceAccess",
                  "hooks",
                ] as const
              ).map((cls) => (
                <NodeTargetField
                  key={cls}
                  label={labels.enforcement[cls]}
                  options={["strict", "instruct", "off"]}
                  readOnly={readOnly}
                  testid={`node-enforcement-${cls}`}
                  value={str(
                    (
                      settings.enforcement as
                        Record<string, unknown> | undefined
                    )?.[cls],
                  )}
                  onChange={(v) => setEnforcement(cls, v)}
                />
              ))}
            </div>
            <div className="grid gap-2" data-testid="node-hooks">
              <h4 className={SECTION_CLS}>{labels.hooks.title}</h4>
              <TextField
                label={labels.hooks.repetitionMax}
                readOnly={readOnly}
                size="sm"
                testId="node-hooks-repetition-max"
                type="number"
                value={str(asRec(hooks.repetition).max)}
                onChange={(v) =>
                  setHooks({
                    repetition: v === "" ? undefined : { max: Number(v) },
                  })
                }
              />
              <TextField
                label={labels.hooks.noProgressMaxTurns}
                readOnly={readOnly}
                size="sm"
                testId="node-hooks-no-progress-max-turns"
                type="number"
                value={str(asRec(hooks.noProgress).maxTurns)}
                onChange={(v) =>
                  setHooks({
                    noProgress: v === "" ? undefined : { maxTurns: Number(v) },
                  })
                }
              />
              <StringListField
                label={labels.hooks.pathGuardAllowedPaths}
                labels={labels.stringList}
                readOnly={readOnly}
                testid="node-hooks-path-guard-allowed-paths"
                values={strList(asRec(hooks.pathGuard).allowedPaths)}
                onChange={(next) =>
                  setHooks({
                    pathGuard: next.length ? { allowedPaths: next } : undefined,
                  })
                }
              />
              <CheckboxField
                disabled={readOnly}
                isSelected={Boolean(hooks.disabled)}
                testId="node-hooks-disabled"
                onChange={(nextValue) =>
                  setHooks({
                    disabled: nextValue ? true : undefined,
                  })
                }
              >
                {labels.hooks.disabled}
              </CheckboxField>
              <p className="font-mono text-[10px] text-mute">
                {labels.hooks.hint}
              </p>
            </div>
          </>
        ) : null}
        {type === "ai_coding" || type === "orchestrator" ? (
          <NodeTargetField
            label={labels.workspaceAccess}
            options={["read", "write", "none"]}
            readOnly={readOnly}
            testid="node-workspace-access"
            value={str(settings.workspaceAccess)}
            onChange={(v) => setSetting("workspaceAccess", v || undefined)}
          />
        ) : null}
        {type === "orchestrator" ? (
          <div className="grid gap-2" data-testid="node-delegation">
            <h4 className={SECTION_CLS}>{labels.delegation}</h4>
            <p
              className="m-0 font-mono text-[10px] leading-[1.4] text-mute"
              data-testid="node-delegation-advisory"
            >
              {labels.delegationAdvisory}
            </p>
            <TextField
              label={labels.maxFanout}
              readOnly={readOnly}
              size="sm"
              testId="node-delegation-max-fanout"
              type="number"
              value={str(delegation.max_fanout)}
              onChange={(v) =>
                setDelegation({ max_fanout: v === "" ? undefined : Number(v) })
              }
            />
            <TextField
              label={labels.maxDepth}
              readOnly={readOnly}
              size="sm"
              testId="node-delegation-max-depth"
              type="number"
              value={str(delegation.max_depth)}
              onChange={(v) =>
                setDelegation({ max_depth: v === "" ? undefined : Number(v) })
              }
            />
            <TextField
              label={labels.maxActiveChildren}
              readOnly={readOnly}
              size="sm"
              testId="node-delegation-max-active-children"
              type="number"
              value={str(delegation.max_active_children)}
              onChange={(v) =>
                setDelegation({
                  max_active_children: v === "" ? undefined : Number(v),
                })
              }
            />
            <h4 className={SECTION_CLS}>{labels.budget}</h4>
            <p
              className="m-0 font-mono text-[10px] leading-[1.4] text-mute"
              data-testid="node-delegation-budget-hint"
            >
              {labels.budgetHint}
            </p>
            {BUDGET_FIELDS.map((field) => (
              <TextField
                key={field.key}
                label={labels[field.label]}
                readOnly={readOnly}
                size="sm"
                testId={field.testid}
                type="number"
                value={str(budget[field.key])}
                onChange={(v) =>
                  setBudget({ [field.key]: v === "" ? undefined : Number(v) })
                }
              />
            ))}
          </div>
        ) : null}
        {type === "form" ? (
          <SchemaRefField
            label={labels.formSchema}
            labels={labels.schemaRef}
            purpose="hitl"
            readOnly={readOnly}
            schemaFiles={schemaFiles}
            testid="node-form-schema"
            value={str(settings.form_schema)}
            onChange={(v) => setSetting("form_schema", v)}
            onWriteSchemaFile={onWriteSchemaFile}
          />
        ) : null}
        {isCommandType ? (
          <>
            <TextField
              label={labels.timeoutMs}
              readOnly={readOnly}
              size="sm"
              testId="node-timeout-ms"
              type="number"
              value={str(settings.timeoutMs)}
              onChange={(v) =>
                setSetting("timeoutMs", v === "" ? undefined : Number(v))
              }
            />
            <p
              className="font-mono text-[10px] text-mute"
              data-testid="node-timeout-ms-hint"
            >
              {labels.timeoutMsHint}
            </p>
            <NodeTargetField
              label={labels.environmentPolicy}
              options={["inherit", "clean", "whitelist"]}
              readOnly={readOnly}
              testid="node-environment-policy"
              value={str(settings.environmentPolicy)}
              onChange={(v) => setSetting("environmentPolicy", v || undefined)}
            />
            <NodeTargetField
              label={labels.failureClass}
              options={["blocking", "advisory", "retryable"]}
              readOnly={readOnly}
              testid="node-failure-class"
              value={str(settings.failureClass)}
              onChange={(v) => setSetting("failureClass", v || undefined)}
            />
          </>
        ) : null}
        {isConsensusType ? (
          <div className="grid gap-3" data-testid="node-consensus-settings">
            <div className="grid gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className={SECTION_CLS}>
                  {labels.consensus.participants}
                </span>
                {readOnly ? null : (
                  <Button
                    aria-label={labels.consensus.addParticipant}
                    data-testid="node-consensus-add-participant"
                    size="sm"
                    type="button"
                    variant="secondary"
                    onClick={addParticipant}
                  >
                    <PlusIcon aria-hidden="true" className="h-3 w-3" />
                    {labels.consensus.addParticipant}
                  </Button>
                )}
              </div>
              {participants.map((participant, index) => (
                <div
                  key={`${index}:${str(participant.id)}`}
                  className="grid grid-cols-1 gap-2 md:grid-cols-[minmax(0,0.8fr)_minmax(0,1.4fr)_auto]"
                  data-testid={`node-consensus-participant-${index}`}
                >
                  <TextField
                    label={labels.consensus.participantId}
                    readOnly={readOnly}
                    size="sm"
                    testId={`node-consensus-participant-id-${index}`}
                    value={str(participant.id)}
                    onChange={(v) => setParticipant(index, { id: v })}
                  />
                  <ReferenceCombobox
                    asAgentLabel={labels.consensus.asAgent}
                    asRunnerLabel={labels.consensus.asRunner}
                    emptyHint={labels.consensus.sourceEmptyHint}
                    groups={participantSources}
                    label={labels.consensus.participantSource}
                    placeholder={labels.consensus.sourcePlaceholder}
                    readOnly={readOnly}
                    testid={`node-consensus-participant-source-${index}`}
                    unknownKind={unknownSourceKindFor(
                      sourceValueFor(participant),
                      sourceDeclaredKindFor(participant),
                      sourceSets,
                    )}
                    value={sourceValueFor(participant)}
                    onInputValue={(value) =>
                      setParticipantSource(
                        index,
                        resolveFreeTextSourceKind(value, sourceSets),
                        value,
                      )
                    }
                    onSelect={(value, kind) => {
                      if (!isActorSourceKind(kind)) return;
                      setParticipantSource(index, kind, value);
                    }}
                    onUnknownKindChange={(kind) =>
                      setParticipantSource(
                        index,
                        kind,
                        sourceValueFor(participant),
                      )
                    }
                  />
                  {readOnly ? null : (
                    <Button
                      aria-label={labels.consensus.removeParticipant}
                      className="self-end"
                      data-testid={`node-consensus-remove-participant-${index}`}
                      size="sm"
                      type="button"
                      variant="danger-soft"
                      onClick={() => removeParticipant(index)}
                    >
                      <TrashIcon aria-hidden="true" className="h-3.5 w-3.5" />
                    </Button>
                  )}
                </div>
              ))}
            </div>
            <div className="grid gap-1">
              <StringListField
                label={labels.consensus.materialAxes}
                labels={labels.stringList}
                readOnly={readOnly}
                testid="node-consensus-material-axes"
                values={strList(n.material_axes)}
                onChange={(next) => emit({ ...n, material_axes: next })}
              />
              <p className="font-mono text-[10px] text-mute">
                {labels.consensus.materialAxesHint}
              </p>
            </div>
            <div className="grid grid-cols-1 gap-2">
              <ReferenceCombobox
                asAgentLabel={labels.consensus.asAgent}
                asRunnerLabel={labels.consensus.asRunner}
                emptyHint={labels.consensus.sourceEmptyHint}
                groups={participantSources}
                label={labels.consensus.synthesizerSource}
                placeholder={labels.consensus.sourcePlaceholder}
                readOnly={readOnly}
                testid="node-consensus-synthesizer-source"
                unknownKind={unknownSourceKindFor(
                  sourceValueFor(synthesizer),
                  sourceDeclaredKindFor(synthesizer),
                  sourceSets,
                )}
                value={sourceValueFor(synthesizer)}
                onInputValue={(value) =>
                  setSynthesizerSource(
                    resolveFreeTextSourceKind(value, sourceSets),
                    value,
                  )
                }
                onSelect={(value, kind) => {
                  if (!isActorSourceKind(kind)) return;
                  setSynthesizerSource(kind, value);
                }}
                onUnknownKindChange={(kind) =>
                  setSynthesizerSource(kind, sourceValueFor(synthesizer))
                }
              />
            </div>
            <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
              <NodeTargetField
                label={labels.consensus.roundsMode}
                options={["single_pass", "iterate"]}
                readOnly={readOnly}
                testid="node-consensus-rounds-mode"
                value={str(asRec(n.rounds).mode)}
                onChange={(v) =>
                  emit({
                    ...n,
                    rounds: { ...asRec(n.rounds), mode: v || "single_pass" },
                  })
                }
              />
              <TextField
                label={labels.consensus.roundsMax}
                readOnly={readOnly}
                size="sm"
                testId="node-consensus-rounds-max"
                type="number"
                value={str(asRec(n.rounds).max)}
                onChange={(v) =>
                  emit({
                    ...n,
                    rounds: {
                      ...asRec(n.rounds),
                      max: v === "" ? 1 : Number(v),
                    },
                  })
                }
              />
              <NodeTargetField
                label={labels.consensus.onNoConsensus}
                options={["escalate"]}
                readOnly={readOnly}
                testid="node-consensus-on-no-consensus"
                value={str(n.on_no_consensus)}
                onChange={(v) =>
                  emit({ ...n, on_no_consensus: v || "escalate" })
                }
              />
            </div>
          </div>
        ) : null}
        {type === "human" ? (
          <>
            <StringListField
              label={labels.decisions}
              labels={labels.stringList}
              readOnly={readOnly}
              testid="node-decisions"
              values={strList(settings.decisions)}
              onChange={(next) =>
                setSetting("decisions", next.length ? next : undefined)
              }
            />
            <NodeTargetField
              label={labels.criticality}
              options={["low", "medium", "high", "critical"]}
              readOnly={readOnly}
              testid="node-criticality"
              value={str(settings.criticality)}
              onChange={(v) => setSetting("criticality", v || undefined)}
            />
            <StringListField
              label={labels.roles}
              labels={labels.stringList}
              readOnly={readOnly}
              testid="node-roles"
              values={strList(settings.roles)}
              onChange={(next) =>
                setSetting("roles", next.length ? next : undefined)
              }
            />
            <StringListField
              label={labels.assignees}
              labels={labels.stringList}
              readOnly={readOnly}
              testid="node-assignees"
              values={strList(settings.assignees)}
              onChange={(next) =>
                setSetting("assignees", next.length ? next : undefined)
              }
            />
            <CheckboxField
              disabled={readOnly}
              isSelected={Boolean(settings.allowTakeover)}
              testId="node-allow-takeover"
              onChange={(nextValue) => setSetting("allowTakeover", nextValue)}
            >
              {labels.allowTakeover}
            </CheckboxField>
          </>
        ) : null}
      </section>

      <section className="grid gap-2">
        <h3 className={SECTION_CLS}>{labels.gates}</h3>
        {gates.length === 0 ? (
          <p className="font-mono text-[10px] text-mute">{labels.noGates}</p>
        ) : (
          gates.map((gate, index) => (
            <GateForm
              key={gate.id}
              gate={gate}
              labels={labels.gate}
              readOnly={readOnly}
              onChange={(next) => setGate(index, next)}
              onRemove={() => removeGateAt(index)}
            />
          ))
        )}
      </section>

      {showRouting ? (
        <section className="grid gap-2" data-testid="node-decide">
          <h3 className={SECTION_CLS}>{labels.decide.title}</h3>
          <SelectField
            disabled={readOnly}
            label={labels.decide.source}
            options={[
              { value: "", label: labels.decide.sourceNone },
              { value: "output", label: labels.decide.sourceOutput },
              { value: "verdict", label: labels.decide.sourceVerdict },
            ]}
            size="sm"
            testId="node-decide-source"
            value={decideSource}
            onChange={(nextValue) =>
              setDecideSource(nextValue as "" | "output" | "verdict")
            }
          />
          {decideSource === "output" ? (
            <TextField
              label={labels.decide.path}
              readOnly={readOnly}
              size="sm"
              testId="node-decide-path"
              value={decideFrom}
              onChange={(v) => setDecide({ from: v })}
            />
          ) : null}
          {decideSource === "verdict" ? (
            <div className="grid gap-2">
              <div className="flex items-center justify-between">
                <span className={FIELD_LABEL_CLASS}>{labels.decide.title}</span>
                {readOnly ? null : (
                  <Button
                    aria-label={labels.decide.addCase}
                    data-testid="node-decide-add-case"
                    size="sm"
                    type="button"
                    variant="secondary"
                    onClick={addVerdictCase}
                  >
                    <PlusIcon aria-hidden="true" className="h-3 w-3" />
                    {labels.decide.addCase}
                  </Button>
                )}
              </div>
              {whenCases.length === 0 ? (
                <p className="font-mono text-[10px] text-mute">
                  {labels.decide.noCases}
                </p>
              ) : (
                whenCases.map(({ c, i }, row) => (
                  <div
                    key={i}
                    className="grid grid-cols-[1fr_1fr_auto] items-end gap-2"
                    data-testid={`node-decide-case-${row}`}
                  >
                    <TextField
                      label={labels.decide.when}
                      readOnly={readOnly}
                      size="sm"
                      testId={`node-decide-when-${row}`}
                      value={str(c.when)}
                      onChange={(nextValue) =>
                        setVerdictCase(i, nextValue, str(c.target))
                      }
                    />
                    <TextField
                      label={labels.decide.target}
                      readOnly={readOnly}
                      size="sm"
                      testId={`node-decide-case-target-${row}`}
                      value={str(c.target)}
                      onChange={(nextValue) =>
                        setVerdictCase(i, str(c.when), nextValue)
                      }
                    />
                    {readOnly ? null : (
                      <Button
                        aria-label={labels.decide.removeCase}
                        data-testid={`node-decide-remove-case-${row}`}
                        size="sm"
                        type="button"
                        variant="danger-soft"
                        onClick={() => removeVerdictCase(i)}
                      >
                        <TrashIcon aria-hidden="true" className="h-3.5 w-3.5" />
                      </Button>
                    )}
                  </div>
                ))
              )}
              <TextField
                label={labels.decide.default}
                readOnly={readOnly}
                size="sm"
                testId="node-decide-default"
                value={str(defaultCase?.target)}
                onChange={(v) => setDefaultTarget(v)}
              />
            </div>
          ) : null}
          {hasOutputResult ? (
            <>
              <SelectField
                disabled={readOnly}
                label={labels.decide.onMismatch}
                options={[
                  { value: "", label: labels.decide.onMismatchNone },
                  { value: "retry", label: labels.decide.onMismatchRetry },
                  ...Object.keys(transitions).map((outcome) => ({
                    value: String(outcome),
                    label: outcome,
                  })),
                ]}
                size="sm"
                testId="node-decide-onmismatch"
                value={onMismatch}
                onChange={(nextValue) => setOnMismatch(nextValue)}
              />
              <p className="font-mono text-[10px] text-mute">
                {labels.decide.hint}
              </p>
            </>
          ) : null}
        </section>
      ) : null}

      <section className="grid gap-2">
        <div className="flex items-center justify-between">
          <h3 className={SECTION_CLS}>{labels.transitions}</h3>
          {readOnly ? null : (
            <Button
              data-testid="add-transition"
              size="sm"
              type="button"
              variant="secondary"
              onClick={addTransitionRow}
            >
              {labels.addTransition}
            </Button>
          )}
        </div>
        <div className="grid gap-2" data-testid="node-transitions">
          {transitionRows.length === 0 ? (
            <p className="font-mono text-[10px] text-mute">
              {labels.noTransitions}
            </p>
          ) : (
            transitionRows.map(([outcome, target], index) => (
              <div
                key={`${index}:${outcome}`}
                className="grid grid-cols-[1fr_1fr_auto] items-end gap-2"
              >
                <TextField
                  label={labels.transitionOutcome}
                  readOnly={readOnly}
                  size="sm"
                  testId={`transition-outcome-${index}`}
                  value={outcome}
                  onChange={(nextValue) =>
                    setTransitionRow(index, nextValue, target)
                  }
                />
                <TextField
                  label={labels.transitionTarget}
                  readOnly={readOnly || typeof target !== "string"}
                  size="sm"
                  testId={`transition-target-${index}`}
                  value={
                    typeof target === "string" ? target : JSON.stringify(target)
                  }
                  onChange={(nextValue) =>
                    setTransitionRow(index, outcome, nextValue)
                  }
                />
                {readOnly ? null : (
                  <Button
                    data-testid={`transition-remove-${index}`}
                    size="sm"
                    type="button"
                    variant="secondary"
                    onClick={() => removeTransitionRow(index)}
                  >
                    {labels.removeTransition}
                  </Button>
                )}
              </div>
            ))
          )}
        </div>
      </section>

      <section className="grid gap-2">
        <h3 className={SECTION_CLS}>{labels.rework}</h3>
        <StringListField
          label={labels.reworkAllowedTargets}
          labels={labels.stringList}
          readOnly={readOnly}
          testid="node-rework-allowed-targets"
          values={strList(rework.allowedTargets)}
          onChange={(next) =>
            setRework({
              allowedTargets: next,
              workspacePolicies: (rework.workspacePolicies as
                string[] | undefined) ?? ["keep"],
              maxLoops: (rework.maxLoops as number | undefined) ?? 1,
            })
          }
        />
        <TextField
          label={labels.reworkMaxLoops}
          readOnly={readOnly}
          size="sm"
          testId="node-rework-max-loops"
          type="number"
          value={str(rework.maxLoops)}
          onChange={(v) =>
            setRework({ maxLoops: v === "" ? undefined : Number(v) })
          }
        />
        <MultiSelectField
          label={labels.reworkWorkspacePolicies}
          labels={labels.multiSelect}
          mode="fixed"
          options={WORKSPACE_POLICY_OPTIONS}
          readOnly={readOnly}
          testid="node-rework-workspace-policies"
          values={strList(rework.workspacePolicies)}
          onChange={(next) =>
            setRework({
              workspacePolicies: next,
              allowedTargets:
                (rework.allowedTargets as string[] | undefined) ?? [],
              maxLoops: (rework.maxLoops as number | undefined) ?? 1,
            })
          }
        />
        <TextField
          label={labels.reworkCommentsVar}
          readOnly={readOnly}
          size="sm"
          testId="node-rework-comments-var"
          value={str(rework.commentsVar)}
          onChange={(v) => setRework({ commentsVar: v || undefined })}
        />
        <SelectField
          disabled={readOnly}
          label={labels.reworkSessionPolicy ?? "Rework session policy"}
          options={[
            { value: "", label: labels.optionUnset ?? "—" },
            { value: "resume", label: labels.optionResume ?? "resume" },
            {
              value: "new_session",
              label: labels.optionNewSession ?? "new_session",
            },
          ]}
          size="sm"
          testId="node-rework-session-policy"
          value={str(rework.session_policy)}
          onChange={(v) => setRework({ session_policy: v || undefined })}
        />
        {(type === "human" && supportsRepair318) ||
        rework.allow_session_override === true ? (
          <CheckboxField
            disabled={readOnly}
            isSelected={rework.allow_session_override === true}
            testId="node-rework-allow-session-override"
            onChange={(checked) =>
              setRework({
                allow_session_override: checked ? true : undefined,
              })
            }
          >
            {labels.reworkAllowSessionOverride ?? "Allow reviewer session override"}
          </CheckboxField>
        ) : null}
        {isAiOutputType ? (
          <SelectField
            disabled={readOnly}
            label={labels.nodeSessionPolicy ?? "Node session policy"}
            options={[
              { value: "", label: labels.optionUnset ?? "—" },
              { value: "resume", label: labels.optionResume ?? "resume" },
              {
                value: "new_session",
                label: labels.optionNewSession ?? "new_session",
              },
            ]}
            size="sm"
            testId="node-session-policy"
            value={str(n.session_policy)}
            onChange={(v) => {
              if (!v) {
                const rest = { ...n };

                delete rest.session_policy;
                emit(rest);
              } else {
                emit({ ...n, session_policy: v });
              }
            }}
          />
        ) : null}
      </section>

      <section className="grid gap-2">
        <h3 className={SECTION_CLS}>{labels.output}</h3>
        <SchemaRefField
          label={labels.outputSchema}
          labels={labels.schemaRef}
          purpose="output"
          readOnly={readOnly}
          schemaFiles={schemaFiles}
          testid="node-output-schema"
          value={str(result.schema)}
          onChange={(v) => setResult({ schema: v })}
          onWriteSchemaFile={onWriteSchemaFile}
        />
        <CheckboxField
          disabled={readOnly}
          isSelected={Boolean(result.required)}
          testId="node-output-required"
          onChange={(nextValue) => setResult({ required: nextValue })}
        >
          {labels.outputRequired}
        </CheckboxField>
        {isAiOutputType &&
        (supportsRepair318 ||
          n.output !== undefined &&
            (asRec(n.output).repair !== undefined ||
              asRec(n.output).changes !== undefined ||
              produces.length > 0)) ? (
          <div className="mt-1 grid gap-2 border-t border-line pt-2">
            <h4 className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-ink-2">
              {labels.outputRepair ?? "Output repair (3.18+)"}
            </h4>
            <SelectField
              disabled={readOnly}
              label={labels.outputRepairMode ?? "Repair mode"}
              options={[
                { value: "", label: labels.optionUnset ?? "—" },
                {
                  value: "enabled",
                  label: labels.optionRepairEnabled ?? "enabled",
                },
                {
                  value: "disabled",
                  label: labels.optionRepairDisabled ?? "disabled",
                },
              ]}
              size="sm"
              testId="node-output-repair-enabled"
              value={
                repair.enabled === true
                  ? "enabled"
                  : repair.enabled === false
                    ? "disabled"
                    : ""
              }
              onChange={(v) =>
                setRepair({
                  enabled:
                    v === "enabled" ? true : v === "disabled" ? false : undefined,
                })
              }
            />
            {repair.enabled === true ? (
              <div className="grid gap-2">
                <TextField
                  label={labels.outputRepairMaxTurns ?? "Max repair turns (1–5)"}
                  max={5}
                  min={1}
                  readOnly={readOnly}
                  size="sm"
                  step={1}
                  testId="node-output-repair-max-turns"
                  type="number"
                  value={str(repair.max_turns)}
                  onChange={(v) => {
                    const parsed = Number(v);

                    setRepair({
                      max_turns:
                        v === "" || !Number.isFinite(parsed)
                          ? undefined
                          : parsed,
                    });
                  }}
                />
                <SelectField
                  disabled={readOnly}
                  label={
                    labels.outputRepairOnSessionUnavailable ??
                    "On session unavailable"
                  }
                  options={[
                    { value: "", label: labels.optionUnset ?? "—" },
                    {
                      value: "fail",
                      label: labels.optionSessionUnavailableFail ?? "fail",
                    },
                    {
                      value: "new_session",
                      label:
                        labels.optionSessionUnavailableNewSession ??
                        "new_session",
                    },
                  ]}
                  size="sm"
                  testId="node-output-repair-on-session-unavailable"
                  value={str(repair.on_session_unavailable)}
                  onChange={(v) =>
                    setRepair({ on_session_unavailable: v || undefined })
                  }
                />
                <SelectField
                  disabled={readOnly}
                  label={labels.outputRepairOnExhaustion ?? "On exhaustion"}
                  options={[
                    { value: "", label: labels.optionUnset ?? "—" },
                    {
                      value: "fail",
                      label: labels.optionExhaustionFail ?? "fail",
                    },
                    {
                      value: "on_mismatch",
                      label:
                        labels.optionExhaustionOnMismatch ?? "on_mismatch",
                    },
                  ]}
                  size="sm"
                  testId="node-output-repair-on-exhaustion"
                  value={str(repair.on_exhaustion)}
                  onChange={(v) => setRepair({ on_exhaustion: v || undefined })}
                />
              </div>
            ) : null}
            <CheckboxField
              disabled={readOnly}
              isSelected={changes.required === true}
              testId="node-output-changes-required"
              onChange={setChangesRequired}
            >
              {labels.outputChangesRequired ?? "Require repository changes"}
            </CheckboxField>
            {changes.required === true ? (
              <StringListField
                label={
                  labels.outputChangesPaths ?? "Required change paths (globs)"
                }
                labels={labels.stringList}
                readOnly={readOnly}
                testid="node-output-changes-paths"
                values={strList(changes.paths)}
                onChange={setChangesPaths}
              />
            ) : null}

            {supportsRepair318 ? (
              <div className="grid gap-2 border-t border-line pt-2" data-testid="node-output-produces">
                <div className="flex items-center justify-between gap-2">
                  <span className={FIELD_LABEL_CLASS}>
                    {labels.outputProduces ?? "Declared file outputs"}
                  </span>
                  {!readOnly ? (
                    <Button
                      data-testid="node-output-produces-add"
                      size="sm"
                      type="button"
                      variant="secondary"
                      onClick={() =>
                        setOutput({
                          ...asRec(n.output),
                          produces: [
                            ...produces,
                            {
                              id: `file_${produces.length + 1}`,
                              kind: "generic_file",
                              path: "",
                            },
                          ],
                        })
                      }
                    >
                      {labels.outputProducesAdd ?? "Add file"}
                    </Button>
                  ) : null}
                </div>
                {produces.map((item, idx) => (
                  <div
                    key={`produce:${idx}`}
                    className="grid gap-1.5 rounded border border-line bg-ivory p-2"
                    data-testid={`node-output-produce-${idx}`}
                  >
                    <TextField
                      label={labels.outputProducesId ?? "Artifact ID"}
                      readOnly={readOnly}
                      size="sm"
                      testId={`node-output-produce-${idx}-id`}
                      value={str(item.id)}
                      onChange={(v) => setProducesAt(idx, { id: v })}
                    />
                    <SelectField
                      disabled={readOnly}
                      label={labels.outputProducesKind ?? "Kind"}
                      options={(() => {
                        const currentKind = str(item.kind);
                        const base = ARTIFACT_KINDS.map((kind) => ({
                          value: kind,
                          label: kind,
                        }));

                        return currentKind &&
                          !(ARTIFACT_KINDS as readonly string[]).includes(
                            currentKind,
                          )
                          ? [{ value: currentKind, label: currentKind }, ...base]
                          : base;
                      })()}
                      size="sm"
                      testId={`node-output-produce-${idx}-kind`}
                      value={str(item.kind) || "generic_file"}
                      onChange={(v) => setProducesAt(idx, { kind: v })}
                    />
                    <TextField
                      label={labels.outputProducesPath ?? "Logical path"}
                      readOnly={readOnly}
                      size="sm"
                      testId={`node-output-produce-${idx}-path`}
                      value={str(item.path)}
                      onChange={(v) => setProducesAt(idx, { path: v })}
                    />
                    <CheckboxField
                      disabled={readOnly}
                      isSelected={item.allow_empty !== false}
                      testId={`node-output-produce-${idx}-allow-empty`}
                      onChange={(checked) =>
                        setProducesAt(idx, {
                          allow_empty: checked ? undefined : false,
                        })
                      }
                    >
                      {labels.outputProducesAllowEmpty ?? "Allow empty file"}
                    </CheckboxField>
                    <StringListField
                      label={
                        labels.outputProducesRequiredSections ??
                        "Required Markdown sections"
                      }
                      labels={labels.stringList}
                      readOnly={readOnly}
                      testid={`node-output-produce-${idx}-required-sections`}
                      values={strList(item.required_sections)}
                      onChange={(next) =>
                        setProducesAt(idx, { required_sections: next })
                      }
                    />
                    {!readOnly ? (
                      <Button
                        data-testid={`node-output-produce-${idx}-remove`}
                        size="sm"
                        type="button"
                        variant="secondary"
                        onClick={() =>
                          setOutput({
                            ...asRec(n.output),
                            produces: produces.filter((_, j) => j !== idx),
                          })
                        }
                      >
                        {labels.outputProducesRemove ?? "Remove file"}
                      </Button>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </section>

      {onPresentationChange ? (
        <section className="grid gap-2" data-testid="node-presentation">
          <h3 className={SECTION_CLS}>{labels.presentation}</h3>
          <div className="grid grid-cols-2 gap-2">
            <TextField
              label={labels.presentationWidth}
              size="sm"
              testId="node-presentation-width"
              type="number"
              value={str(presentation?.width)}
              onChange={(v) =>
                onPresentationChange({
                  width: v === "" ? undefined : Number(v),
                })
              }
            />
            <TextField
              label={labels.presentationHeight}
              size="sm"
              testId="node-presentation-height"
              type="number"
              value={str(presentation?.height)}
              onChange={(v) =>
                onPresentationChange({
                  height: v === "" ? undefined : Number(v),
                })
              }
            />
          </div>
          <label className="grid gap-1">
            <span className={FIELD_LABEL_CLASS}>
              {labels.presentationColor}
            </span>
            <input
              className={FIELD_CLS}
              data-testid="node-presentation-color"
              type="color"
              value={presentation?.color ?? "#000000"}
              onChange={(e) => onPresentationChange({ color: e.target.value })}
            />
          </label>
        </section>
      ) : null}
    </div>
  );
}
