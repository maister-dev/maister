"use client";

import type { GateDraft } from "@/components/flows/node-form/gate-form";
import type {
  NodeDef,
  NodeRecord,
  NodeSideFormLabels,
} from "@/components/flows/node-form/node-form-types";
import type { TransitionTarget } from "@/lib/flows/graph/transition-target";
import type { ReactElement } from "react";

import { PlusIcon, TrashIcon } from "@heroicons/react/24/outline";

import { Button } from "@/components/ui/button";
import { FIELD_LABEL_CLASS } from "@/components/ui/primitives";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";
import { SECTION_CLS } from "@/components/flows/node-form/node-form-types";
import {
  addNodeVerdictCase,
  asRec,
  removeNodeVerdictCase,
  setNodeDecide,
  setNodeDecideSource,
  setNodeDefaultTarget,
  setNodeOnMismatch,
  setNodeVerdictCase,
  str,
  toNodeRecord,
} from "@/components/flows/node-form/node-patch-helpers";

export function NodeDecideSection({
  node,
  labels,
  readOnly,
  emit,
}: {
  node: NodeDef;
  labels: NodeSideFormLabels;
  readOnly: boolean;
  emit: (next: NodeDef) => void;
}): ReactElement | null {
  const n = toNodeRecord(node);
  const result = asRec(asRec(n.output).result);
  const gates = (asRec(n.pre_finish).gates as GateDraft[] | undefined) ?? [];
  const hasOutputResult = typeof result.schema === "string";
  const hasVerdictGate = gates.some(
    (g) => g.kind === "ai_judgment" || g.kind === "skill_check",
  );
  const decide = asRec(n.decide);
  const hasDecide = n.decide !== undefined && n.decide !== null;

  if (!hasOutputResult && !hasVerdictGate && !hasDecide) return null;

  const transitions = asRec(n.transitions) as Record<string, TransitionTarget>;
  const decideFrom = str(decide.from);
  const decideSource: "" | "output" | "verdict" =
    decideFrom === "verdict"
      ? "verdict"
      : decideFrom.startsWith("output.")
        ? "output"
        : "";
  const decideCases = Array.isArray(decide.cases)
    ? (decide.cases as NodeRecord[])
    : [];
  const whenCases = decideCases
    .map((c, i) => ({ c, i }))
    .filter(({ c }) => typeof c.when === "string");
  const defaultCase = decideCases.find((c) => c.default === true);
  const onMismatch = str(result.on_mismatch);

  return (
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
          emit(setNodeDecideSource(node, nextValue as "" | "output" | "verdict"))
        }
      />
      {decideSource === "output" ? (
        <TextField
          label={labels.decide.path}
          readOnly={readOnly}
          size="sm"
          testId="node-decide-path"
          value={decideFrom}
          onChange={(v) => emit(setNodeDecide(node, { from: v }))}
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
                onClick={() => emit(addNodeVerdictCase(node))}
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
                    emit(setNodeVerdictCase(node, i, nextValue, str(c.target)))
                  }
                />
                <TextField
                  label={labels.decide.target}
                  readOnly={readOnly}
                  size="sm"
                  testId={`node-decide-case-target-${row}`}
                  value={str(c.target)}
                  onChange={(nextValue) =>
                    emit(setNodeVerdictCase(node, i, str(c.when), nextValue))
                  }
                />
                {readOnly ? null : (
                  <Button
                    aria-label={labels.decide.removeCase}
                    data-testid={`node-decide-remove-case-${row}`}
                    size="sm"
                    type="button"
                    variant="danger-soft"
                    onClick={() => emit(removeNodeVerdictCase(node, i))}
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
            onChange={(v) => emit(setNodeDefaultTarget(node, v))}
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
            onChange={(nextValue) => emit(setNodeOnMismatch(node, nextValue))}
          />
          <p className="font-mono text-[10px] text-mute">{labels.decide.hint}</p>
        </>
      ) : null}
    </section>
  );
}
