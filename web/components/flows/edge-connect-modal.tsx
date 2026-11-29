"use client";

import type { ReactElement } from "react";

import { useState } from "react";

import { Button } from "@/components/ui/button";
import { ModalSurface } from "@/components/ui/modal";
import { TextField } from "@/components/ui/text-field";
import { FIELD_LABEL_CLASS } from "@/components/ui/primitives";

// T3.4 — typed-edge connect modal (spec §4.7, D7). Collects the `outcome` for a
// new connection; the parent writes it through `setTransition` → `applyManifest`
// (the same single source of truth the side-form uses — there is NO second edge
// store). The four common outcomes are suggestion chips; free text is allowed.
//
// `duplicate` is parent-computed (via outcomeExistsForSource) against the live
// outcome reported through `onOutcomeChange`; when true the modal warns that
// confirming retargets the existing edge instead of adding a new one.
//
export const EDGE_OUTCOME_SUGGESTIONS = [
  "success",
  "failure",
  "rework",
  "takeover",
] as const;

export type EdgeOutcomeSuggestion = (typeof EDGE_OUTCOME_SUGGESTIONS)[number];

export type EdgeConnectModalLabels = {
  title: string;
  outcome: string;
  suggestionsHint: string;
  freeTextHint: string;
  retargetWarning: string;
  confirm: string;
  cancel: string;
  suggestion: Record<EdgeOutcomeSuggestion, string>;
};

export interface EdgeConnectModalProps {
  labels: EdgeConnectModalLabels;
  source: string;
  target: string;
  duplicate: boolean;
  onOutcomeChange?: (outcome: string) => void;
  onConfirm: (outcome: string) => void;
  onCancel: () => void;
}

export function EdgeConnectModal({
  labels,
  source,
  target,
  duplicate,
  onOutcomeChange,
  onConfirm,
  onCancel,
}: EdgeConnectModalProps): ReactElement {
  const [outcome, setOutcome] = useState("success");

  const changeOutcome = (next: string): void => {
    setOutcome(next);
    onOutcomeChange?.(next);
  };

  const canConfirm = outcome.trim().length > 0;

  return (
    <ModalSurface
      isOpen
      bodyClassName="space-y-3"
      closeLabel={labels.cancel}
      footer={
        <>
          <Button
            data-testid="edge-connect-cancel"
            size="sm"
            variant="secondary"
            onPress={onCancel}
          >
            {labels.cancel}
          </Button>
          <Button
            data-testid="edge-connect-confirm"
            isDisabled={!canConfirm}
            size="sm"
            variant="primary"
            onPress={() => onConfirm(outcome.trim())}
          >
            {labels.confirm}
          </Button>
        </>
      }
      size="md"
      subtitle={
        <>
          {source} → {target}
        </>
      }
      testId="edge-connect-modal"
      title={labels.title}
      titleId="edge-connect-modal-title"
      onClose={onCancel}
    >
      <TextField
        description={labels.freeTextHint}
        label={labels.outcome}
        size="sm"
        spellCheck={false}
        testId="edge-connect-outcome"
        value={outcome}
        onChange={changeOutcome}
      />
      <div className="grid gap-1">
        <span className={FIELD_LABEL_CLASS}>{labels.suggestionsHint}</span>
        <div className="flex flex-wrap gap-1.5">
          {EDGE_OUTCOME_SUGGESTIONS.map((suggestion) => (
            <Button
              key={suggestion}
              data-testid={`edge-connect-suggestion-${suggestion}`}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => changeOutcome(suggestion)}
            >
              {labels.suggestion[suggestion]}
            </Button>
          ))}
        </div>
      </div>

      {duplicate ? (
        <p
          aria-live="polite"
          className="rounded-md border border-amber-line bg-amber-soft px-3 py-2 font-mono text-[10px] text-amber"
          data-testid="edge-connect-retarget-warning"
          role="alert"
        >
          {labels.retargetWarning}
        </p>
      ) : null}
    </ModalSurface>
  );
}
