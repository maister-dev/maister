import type { GateDraft } from "@/components/flows/node-form/gate-form";
import type {
  ActorSourceKind,
  ActorSourceSets,
  NodeDef,
  NodeRecord,
} from "@/components/flows/node-form/node-form-types";
import type {
  ReferenceSourceGroup,
  ReferenceSourceKind,
} from "@/lib/flows/editor/reference-sources";
import type { TransitionTarget } from "@/lib/flows/graph/transition-target";

import { compactSparseOutput } from "@/lib/flows/editor/manifest-normalize";
import { blankDecide } from "@/lib/flows/editor/node-form";
import {
  resolveFreeTextSourceKind,
  sourcePatchFromSelection,
} from "@/lib/flows/editor/reference-sources";
import {
  isAiOutputNodeType,
  manifestSupportsOutputRepair,
} from "@/lib/flows/graph/output-repair";

export function asRec(value: unknown): NodeRecord {
  return value && typeof value === "object"
    ? { ...(value as NodeRecord) }
    : {};
}

export function toNodeRecord(node: NodeDef): NodeRecord {
  return { ...node };
}

export function str(value: unknown): string {
  return value === undefined || value === null ? "" : String(value);
}

export function strList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

export function compactRec(value: NodeRecord): NodeRecord {
  const next: NodeRecord = {};

  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) next[key] = entry;
  }

  return next;
}

export function isActorSourceKind(
  kind: ReferenceSourceKind,
): kind is ActorSourceKind {
  return kind === "runner" || kind === "agent";
}

export function buildKnownSourceSets(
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

export function sourceValueFor(source: NodeRecord): string {
  return str(source.runner) || str(source.agent);
}

export function sourceDeclaredKindFor(
  source: NodeRecord,
): ActorSourceKind | undefined {
  if (str(source.runner)) return "runner";
  if (str(source.agent)) return "agent";

  return undefined;
}

export function unknownSourceKindFor(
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

export function patchSourceSelection(
  kind: ActorSourceKind,
  value: string,
): NodeRecord {
  if (value.trim().length === 0) {
    return { agent: undefined, runner: undefined };
  }

  return sourcePatchFromSelection(kind, value);
}

export function nodeActorSourceRec(settings: NodeRecord): NodeRecord {
  return {
    runner: typeof settings.runner === "string" ? settings.runner : undefined,
    agent: str(settings.agent) || undefined,
  };
}

export function nodeRunnerIsInlineObject(settings: NodeRecord): boolean {
  return settings.runner !== undefined && typeof settings.runner !== "string";
}

/**
 * Single typed unknown-field-preserving patch boundary for Flow DSL nodes.
 * Preserves arbitrary/future YAML keys verbatim across discriminated node forms.
 */
export function patchNodeRecord(
  node: NodeDef,
  updater: (rec: NodeRecord) => NodeRecord,
): NodeDef {
  const next = updater(toNodeRecord(node));
  // Preserve every key on `next` (including future/unknown Flow DSL keys)
  // while returning a typed `NodeDef` carrying `id` and `type` from `next`.
  const skeleton: NodeDef = {
    id: node.id,
    type: "human",
  };

  return Object.assign(skeleton, next);
}

export function createNodeEmitter(
  readOnly: boolean,
  onChange: (next: NodeDef) => void,
): (next: NodeDef) => void {
  return (next: NodeDef): void => {
    if (readOnly) return;
    onChange(next);
  };
}

export function setNodeAction(
  node: NodeDef,
  key: string,
  value: unknown,
): NodeDef {
  return patchNodeRecord(node, (n) => ({
    ...n,
    action: { ...asRec(n.action), [key]: value },
  }));
}

export function setNodeSetting(
  node: NodeDef,
  key: string,
  value: unknown,
): NodeDef {
  return patchNodeRecord(node, (n) => ({
    ...n,
    settings: { ...asRec(n.settings), [key]: value },
  }));
}

export function setNodeActorSource(
  node: NodeDef,
  kind: ActorSourceKind,
  value: string,
): NodeDef {
  const patch = patchSourceSelection(kind, value);

  return patchNodeRecord(node, (n) => ({
    ...n,
    settings: compactRec({
      ...asRec(n.settings),
      runner: patch.runner,
      agent: patch.agent,
    }),
  }));
}

export function setNodeSession(node: NodeDef, value: string): NodeDef {
  return patchNodeRecord(node, (n) => {
    if (value === "") {
      const rest = { ...n };

      delete rest.session;

      return rest;
    }

    return { ...n, session: value };
  });
}

export function setNodeSessionPolicy(node: NodeDef, value: string): NodeDef {
  return patchNodeRecord(node, (n) => {
    if (!value) {
      const rest = { ...n };

      delete rest.session_policy;

      return rest;
    }

    return { ...n, session_policy: value };
  });
}

export function setNodeEnforcement(
  node: NodeDef,
  cls: string,
  value: string,
): NodeDef {
  const settings = asRec(toNodeRecord(node).settings);
  const next: NodeRecord = { ...asRec(settings.enforcement) };

  if (value === "") delete next[cls];
  else next[cls] = value;

  return setNodeSetting(
    node,
    "enforcement",
    Object.keys(next).length ? next : undefined,
  );
}

export function setNodeHooks(node: NodeDef, patch: NodeRecord): NodeDef {
  const settings = asRec(toNodeRecord(node).settings);
  const next: NodeRecord = { ...asRec(settings.hooks), ...patch };

  for (const key of Object.keys(next)) {
    if (next[key] === undefined) delete next[key];
  }

  return setNodeSetting(
    node,
    "hooks",
    Object.keys(next).length ? next : undefined,
  );
}

export function setNodeDelegation(node: NodeDef, patch: NodeRecord): NodeDef {
  const settings = asRec(toNodeRecord(node).settings);
  const next: NodeRecord = { ...asRec(settings.delegation), ...patch };

  for (const key of Object.keys(next)) {
    if (next[key] === undefined) delete next[key];
  }

  return setNodeSetting(
    node,
    "delegation",
    Object.keys(next).length ? next : undefined,
  );
}

export function setNodeBudget(node: NodeDef, patch: NodeRecord): NodeDef {
  const settings = asRec(toNodeRecord(node).settings);
  const delegation = asRec(settings.delegation);
  const next: NodeRecord = { ...asRec(delegation.budget), ...patch };

  for (const key of Object.keys(next)) {
    if (next[key] === undefined) delete next[key];
  }

  return setNodeDelegation(node, {
    budget: Object.keys(next).length ? next : undefined,
  });
}

export function setNodeRework(node: NodeDef, patch: NodeRecord): NodeDef {
  return patchNodeRecord(node, (n) => {
    const next: NodeRecord = { ...asRec(n.rework), ...patch };

    for (const key of Object.keys(next)) {
      if (next[key] === undefined) delete next[key];
    }
    if (Object.keys(next).length === 0) {
      const rest = { ...n };

      delete rest.rework;

      return rest;
    }

    return { ...n, rework: next };
  });
}

export function setNodeOutput(
  node: NodeDef,
  nextOutput: NodeRecord | undefined,
): NodeDef {
  return patchNodeRecord(node, (n) => {
    const compacted = compactSparseOutput(nextOutput);

    if (!compacted) {
      const rest = { ...n };

      delete rest.output;

      return rest;
    }

    return { ...n, output: compacted };
  });
}

export function setNodeOutputResult(node: NodeDef, patch: NodeRecord): NodeDef {
  const n = toNodeRecord(node);
  const output = asRec(n.output);
  const result = asRec(output.result);

  return setNodeOutput(node, { ...output, result: { ...result, ...patch } });
}

export function setNodeOutputRepair(node: NodeDef, patch: NodeRecord): NodeDef {
  const n = toNodeRecord(node);
  const output = asRec(n.output);
  const repair = asRec(output.repair);

  if ("enabled" in patch && patch.enabled === undefined) {
    return setNodeOutput(node, { ...output, repair: undefined });
  }
  if (patch.enabled === false) {
    return setNodeOutput(node, { ...output, repair: { enabled: false } });
  }

  return setNodeOutput(node, { ...output, repair: { ...repair, ...patch } });
}

export function setNodeOutputChangesRequired(
  node: NodeDef,
  required: boolean,
): NodeDef {
  const n = toNodeRecord(node);
  const output = asRec(n.output);
  const changes = asRec(output.changes);

  return setNodeOutput(node, {
    ...output,
    changes: required ? { ...changes, required: true } : undefined,
  });
}

export function setNodeOutputChangesPaths(
  node: NodeDef,
  paths: string[],
): NodeDef {
  const n = toNodeRecord(node);
  const output = asRec(n.output);
  const changes = asRec(output.changes);

  return setNodeOutput(node, {
    ...output,
    changes: {
      ...changes,
      required: true,
      paths: paths.length > 0 ? paths : undefined,
    },
  });
}

export function setNodeOutputProducesAt(
  node: NodeDef,
  index: number,
  patch: NodeRecord,
): NodeDef {
  const n = toNodeRecord(node);
  const output = asRec(n.output);
  const produces = Array.isArray(output.produces)
    ? (output.produces as NodeRecord[])
    : [];
  const next = produces.map((item, i) => {
    if (i !== index) return item;
    const merged: NodeRecord = { ...item, ...patch };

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

  return setNodeOutput(node, { ...output, produces: next });
}

export function addNodeOutputProduce(node: NodeDef): NodeDef {
  const n = toNodeRecord(node);
  const output = asRec(n.output);
  const produces = Array.isArray(output.produces)
    ? (output.produces as NodeRecord[])
    : [];

  return setNodeOutput(node, {
    ...output,
    produces: [
      ...produces,
      {
        id: `file_${produces.length + 1}`,
        kind: "generic_file",
        path: "",
      },
    ],
  });
}

export function removeNodeOutputProduce(node: NodeDef, index: number): NodeDef {
  const n = toNodeRecord(node);
  const output = asRec(n.output);
  const produces = Array.isArray(output.produces)
    ? (output.produces as NodeRecord[])
    : [];

  return setNodeOutput(node, {
    ...output,
    produces: produces.filter((_, j) => j !== index),
  });
}

export function shouldShowOutputRepairControls(
  node: NodeDef,
  engineMin: string | undefined,
): boolean {
  const n = toNodeRecord(node);

  if (!isAiOutputNodeType(str(n.type))) return false;
  if (manifestSupportsOutputRepair(engineMin)) return true;

  const output = asRec(n.output);
  const produces = Array.isArray(output.produces) ? output.produces : [];

  return (
    n.output !== undefined &&
    (output.repair !== undefined ||
      output.changes !== undefined ||
      produces.length > 0)
  );
}

export function setNodeGate(
  node: NodeDef,
  index: number,
  nextGate: GateDraft,
): NodeDef {
  return patchNodeRecord(node, (n) => {
    const preFinish = asRec(n.pre_finish);
    const gates = (preFinish.gates as GateDraft[] | undefined) ?? [];

    return {
      ...n,
      pre_finish: {
        ...preFinish,
        gates: gates.map((g, i) => (i === index ? nextGate : g)),
      },
    };
  });
}

export function removeNodeGateAt(node: NodeDef, index: number): NodeDef {
  return patchNodeRecord(node, (n) => {
    const preFinish = asRec(n.pre_finish);
    const gates = (preFinish.gates as GateDraft[] | undefined) ?? [];

    return {
      ...n,
      pre_finish: {
        ...preFinish,
        gates: gates.filter((_, i) => i !== index),
      },
    };
  });
}

export function setNodeTransitionRow(
  node: NodeDef,
  index: number,
  outcome: string,
  target: TransitionTarget,
): NodeDef {
  return patchNodeRecord(node, (n) => {
    const transitions = asRec(n.transitions) as Record<
      string,
      TransitionTarget
    >;
    const next: Record<string, TransitionTarget> = {};

    Object.entries(transitions).forEach(([o, t], i) => {
      if (i === index) {
        if (outcome) next[outcome] = target;
      } else {
        next[o] = t;
      }
    });

    return { ...n, transitions: next };
  });
}

export function removeNodeTransitionRow(node: NodeDef, index: number): NodeDef {
  return patchNodeRecord(node, (n) => {
    const transitions = asRec(n.transitions) as Record<
      string,
      TransitionTarget
    >;
    const next = Object.fromEntries(
      Object.entries(transitions).filter((_, i) => i !== index),
    );

    return { ...n, transitions: next };
  });
}

export function addNodeTransitionRow(node: NodeDef): NodeDef {
  return patchNodeRecord(node, (n) => {
    const transitions = asRec(n.transitions) as Record<
      string,
      TransitionTarget
    >;
    let i = 1;

    while (transitions[`outcome_${i}`] !== undefined) i += 1;

    return { ...n, transitions: { ...transitions, [`outcome_${i}`]: "done" } };
  });
}

export function setNodeParticipant(
  node: NodeDef,
  index: number,
  patch: NodeRecord,
): NodeDef {
  return patchNodeRecord(node, (n) => {
    const participants = Array.isArray(n.participants)
      ? (n.participants as NodeRecord[])
      : [];

    return {
      ...n,
      participants: participants.map((participant, i) =>
        i === index ? compactRec({ ...participant, ...patch }) : participant,
      ),
    };
  });
}

export function addNodeParticipant(node: NodeDef): NodeDef {
  return patchNodeRecord(node, (n) => {
    const participants = Array.isArray(n.participants)
      ? (n.participants as NodeRecord[])
      : [];
    let index = participants.length + 1;
    const existing = new Set(participants.map((p) => str(p.id)));

    while (existing.has(`participant_${index}`)) index += 1;

    return {
      ...n,
      participants: [
        ...participants,
        { id: `participant_${index}`, runner: "" },
      ],
    };
  });
}

export function removeNodeParticipant(node: NodeDef, index: number): NodeDef {
  return patchNodeRecord(node, (n) => {
    const participants = Array.isArray(n.participants)
      ? (n.participants as NodeRecord[])
      : [];

    return {
      ...n,
      participants: participants.filter((_, i) => i !== index),
    };
  });
}

export function setNodeSynthesizer(node: NodeDef, patch: NodeRecord): NodeDef {
  return patchNodeRecord(node, (n) => ({
    ...n,
    synthesizer: compactRec(patch),
  }));
}

export function setNodeDecide(
  node: NodeDef,
  next: NodeRecord | undefined,
): NodeDef {
  return patchNodeRecord(node, (n) => {
    if (next === undefined) {
      const rest = { ...n };

      delete rest.decide;

      return rest;
    }

    return { ...n, decide: next };
  });
}

export function setNodeDecideSource(
  node: NodeDef,
  source: "" | "output" | "verdict",
): NodeDef {
  return setNodeDecide(
    node,
    source === "" ? undefined : (blankDecide(source) as NodeRecord),
  );
}

export function setNodeVerdictCase(
  node: NodeDef,
  caseIndex: number,
  when: string,
  target: string,
): NodeDef {
  const decide = asRec(toNodeRecord(node).decide);
  const cases = Array.isArray(decide.cases) ? (decide.cases as NodeRecord[]) : [];
  const next = cases.map((c, i) => (i === caseIndex ? { when, target } : c));

  return setNodeDecide(node, { from: "verdict", cases: next });
}

export function removeNodeVerdictCase(
  node: NodeDef,
  caseIndex: number,
): NodeDef {
  const decide = asRec(toNodeRecord(node).decide);
  const cases = Array.isArray(decide.cases) ? (decide.cases as NodeRecord[]) : [];

  return setNodeDecide(node, {
    from: "verdict",
    cases: cases.filter((_, i) => i !== caseIndex),
  });
}

export function addNodeVerdictCase(node: NodeDef): NodeDef {
  const decide = asRec(toNodeRecord(node).decide);
  const cases = Array.isArray(decide.cases) ? (decide.cases as NodeRecord[]) : [];
  const defaultCase = cases.find((c) => c.default === true);
  const idx = defaultCase ? cases.indexOf(defaultCase) : cases.length;
  const next = [...cases];

  next.splice(idx, 0, { when: "confidence >= 0.8", target: "done" });

  return setNodeDecide(node, { from: "verdict", cases: next });
}

export function setNodeDefaultTarget(node: NodeDef, target: string): NodeDef {
  const decide = asRec(toNodeRecord(node).decide);
  const cases = Array.isArray(decide.cases) ? (decide.cases as NodeRecord[]) : [];
  const withoutDefault = cases.filter((c) => c.default !== true);

  return setNodeDecide(node, {
    from: "verdict",
    cases: [...withoutDefault, { default: true, target }],
  });
}

export function setNodeOnMismatch(node: NodeDef, value: string): NodeDef {
  if (value === "") {
    return patchNodeRecord(node, (n) => {
      const output = asRec(n.output);
      const restResult = asRec(output.result);

      delete restResult.on_mismatch;

      return { ...n, output: { ...output, result: restResult } };
    });
  }

  return setNodeOutputResult(node, { on_mismatch: value });
}
