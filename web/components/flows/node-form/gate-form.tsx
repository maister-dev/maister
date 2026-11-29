"use client";

import type { GateKind } from "@/lib/flows/editor/editor-state";
import type { ReactElement } from "react";

import { CheckboxField } from "@/components/ui/checkbox-field";
import { TextField } from "@/components/ui/text-field";
import { SelectField } from "@/components/ui/select-field";
import { Button } from "@/components/ui/button";
import { gateVisual } from "@/lib/flows/node-visuals";

export type GateDraft = {
  id: string;
  kind: GateKind;
  mode?: "blocking" | "advisory";
  command?: string;
  prompt?: string;
  skill?: string;
  calibration?: { confidence_min?: number; allow_missing_confidence?: boolean };
  external?: { description?: string; staleOnNewCommit?: boolean };
};

export type GateFormLabels = {
  mode: string;
  modeBlocking: string;
  modeAdvisory: string;
  command: string;
  prompt: string;
  skill: string;
  confidenceMin: string;
  externalDescription: string;
  staleOnNewCommit: string;
  remove: string;
  kind: Record<GateKind, string>;
};

function showsCalibration(kind: GateKind): boolean {
  return kind === "ai_judgment" || kind === "skill_check";
}

export function GateForm({
  gate,
  labels,
  onChange,
  onRemove,
  readOnly = false,
}: {
  gate: GateDraft;
  labels: GateFormLabels;
  onChange: (next: GateDraft) => void;
  onRemove: () => void;
  // Read-only (package viewer): inputs are disabled + the remove control is
  // dropped. DEFAULTS to false so the live editor render is byte-identical.
  readOnly?: boolean;
}): ReactElement {
  const patch = (next: Partial<GateDraft>): void =>
    onChange({ ...gate, ...next });

  return (
    <div
      className="grid gap-2 rounded-lg border border-line bg-ivory p-3"
      data-testid={`gate-form-${gate.id}`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 font-mono text-[11px] font-bold text-ink">
          <span
            aria-hidden="true"
            className="inline-block h-2.5 w-2.5 shrink-0 rounded-full"
            data-testid={`gate-kind-dot-${gate.kind}`}
            style={{ background: `var(--${gateVisual(gate.kind).colorToken})` }}
          />
          {gate.id} ·{" "}
          <span style={{ color: `var(--${gateVisual(gate.kind).colorToken})` }}>
            {labels.kind[gate.kind]}
          </span>
        </span>
        {readOnly ? null : (
          <Button
            data-testid="gate-remove"
            size="sm"
            type="button"
            variant="secondary"
            onClick={onRemove}
          >
            {labels.remove}
          </Button>
        )}
      </div>

      <SelectField
        disabled={readOnly}
        label={labels.mode}
        options={[
          { value: "blocking", label: labels.modeBlocking },
          { value: "advisory", label: labels.modeAdvisory },
        ]}
        size="sm"
        testId="gate-mode"
        value={gate.mode ?? "blocking"}
        onChange={(nextValue) =>
          patch({ mode: nextValue as GateDraft["mode"] })
        }
      />

      {gate.kind === "command_check" || gate.kind === "external_check" ? (
        <TextField
          label={labels.command}
          readOnly={readOnly}
          size="sm"
          testId="gate-command"
          value={gate.command ?? ""}
          onChange={(nextValue) => patch({ command: nextValue })}
        />
      ) : null}

      {gate.kind === "skill_check" ? (
        <TextField
          label={labels.skill}
          readOnly={readOnly}
          size="sm"
          testId="gate-skill"
          value={gate.skill ?? ""}
          onChange={(nextValue) => patch({ skill: nextValue })}
        />
      ) : null}

      {gate.kind === "ai_judgment" ? (
        <TextField
          label={labels.prompt}
          readOnly={readOnly}
          size="sm"
          testId="gate-prompt"
          value={gate.prompt ?? ""}
          onChange={(nextValue) => patch({ prompt: nextValue })}
        />
      ) : null}

      {showsCalibration(gate.kind) ? (
        <TextField
          label={labels.confidenceMin}
          max={1}
          min={0}
          readOnly={readOnly}
          size="sm"
          step={0.05}
          testId="gate-confidence-min"
          type="number"
          value={String(gate.calibration?.confidence_min ?? "")}
          onChange={(nextValue) =>
            patch({
              calibration: {
                ...gate.calibration,
                confidence_min:
                  nextValue === "" ? undefined : Number(nextValue),
              },
            })
          }
        />
      ) : null}

      {gate.kind === "external_check" ? (
        <div className="grid gap-2">
          <CheckboxField
            disabled={readOnly}
            isSelected={gate.external?.staleOnNewCommit ?? true}
            testId="gate-stale-on-new-commit"
            onChange={(nextValue) =>
              patch({
                external: {
                  ...gate.external,
                  staleOnNewCommit: nextValue,
                },
              })
            }
          >
            {labels.staleOnNewCommit}
          </CheckboxField>
          <TextField
            label={labels.externalDescription}
            readOnly={readOnly}
            size="sm"
            testId="gate-external-description"
            value={gate.external?.description ?? ""}
            onChange={(nextValue) =>
              patch({
                external: { ...gate.external, description: nextValue },
              })
            }
          />
        </div>
      ) : null}
    </div>
  );
}
