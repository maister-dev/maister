"use client";

import type { NodeDef } from "@/lib/config.schema";
import type { TransitionTarget } from "@/lib/flows/graph/transition-target";
import type { WaitCondition } from "@/lib/waits/manifest";

import { useId, useState } from "react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { TextField, TextareaField } from "@/components/ui/text-field";
import {
  waitConditionSchema,
  waitOutcomes,
  waitSeconds,
  waitTransitionError,
} from "@/lib/waits/manifest";

type WaitNode = Extract<NodeDef, { type: "wait" }>;

const RETAIN_FAILURE = "@classified-failure";

function parseCondition(source: string): WaitCondition | null {
  let value: unknown;

  try {
    value = JSON.parse(source);
  } catch (error: unknown) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const parsed = waitConditionSchema.safeParse(value);

  return parsed.success ? parsed.data : null;
}

export function WaitFields({
  node,
  readOnly,
  targets,
  onChange,
}: {
  node: WaitNode;
  readOnly: boolean;
  targets: readonly string[];
  onChange: (node: WaitNode) => void;
}) {
  const t = useTranslations("flowWait");
  const labelId = useId();
  const [source, setSource] = useState(() => JSON.stringify(node.on, null, 2));
  const [timeout, setTimeout] = useState(String(node.timeout));
  const [overrides, setOverrides] = useState<Record<string, string>>({});
  const [error, setError] = useState<
    "invalidCondition" | "missingTargets" | null
  >(null);
  const condition = parseCondition(source);
  const exhaustion = node.rework?.onExhaustion;
  const outcomes = condition
    ? [
        ...new Set([
          ...waitOutcomes(condition),
          ...(exhaustion ? [exhaustion] : []),
        ]),
      ]
    : [];
  const graphTargets = new Set(["done", ...targets]);

  function selectedTarget(outcome: string): string {
    const existing = node.transitions[outcome];

    return (
      overrides[outcome] ??
      (typeof existing === "object" ? RETAIN_FAILURE : (existing ?? ""))
    );
  }

  function apply(): void {
    const seconds = waitSeconds.safeParse(Number(timeout));

    if (!condition || !seconds.success) {
      setError("invalidCondition");

      return;
    }
    const transitions: Record<string, TransitionTarget> = {};

    for (const outcome of outcomes) {
      const selection = selectedTarget(outcome);
      const existing = node.transitions[outcome];

      if (selection === RETAIN_FAILURE && typeof existing === "object") {
        transitions[outcome] = existing;
      } else if (graphTargets.has(selection)) {
        transitions[outcome] = selection;
      } else {
        setError("missingTargets");

        return;
      }
    }
    if (waitTransitionError(condition, transitions, exhaustion)) {
      setError("missingTargets");

      return;
    }
    setError(null);
    setOverrides({});
    onChange({ ...node, on: condition, timeout: seconds.data, transitions });
  }

  return (
    <div className="flex flex-col gap-3" data-testid="wait-condition-editor">
      <TextareaField
        aria-describedby={error === "invalidCondition" ? labelId : undefined}
        invalid={error === "invalidCondition"}
        label={t("conditionJson")}
        readOnly={readOnly}
        rows={8}
        size="sm"
        spellCheck={false}
        value={source}
        onChange={(nextValue) => setSource(nextValue)}
      />
      <TextField
        label={t("timeoutSeconds")}
        min="1"
        readOnly={readOnly}
        size="sm"
        step={1}
        type="number"
        value={timeout}
        onChange={(nextValue) => setTimeout(nextValue)}
      />
      {condition && (
        <fieldset
          aria-describedby={error === "missingTargets" ? labelId : undefined}
          className="grid gap-2"
        >
          <legend className="text-sm font-medium">{t("transitions")}</legend>
          {outcomes.map((outcome) => {
            const existing = node.transitions[outcome];

            return (
              <div key={outcome} className="grid gap-1 text-sm">
                {readOnly ? (
                  <>
                    <span>{t("targetFor", { outcome })}</span>
                    <span>
                      {typeof existing === "object"
                        ? t(`failure.${existing.reason}`)
                        : (existing ?? "—")}
                    </span>
                  </>
                ) : (
                  <SelectField
                    aria-describedby={
                      error === "missingTargets" ? labelId : undefined
                    }
                    invalid={
                      error === "missingTargets" && !selectedTarget(outcome)
                    }
                    label={t("targetFor", { outcome })}
                    options={[
                      { value: "", label: t("chooseTarget") },
                      ...Array.from(graphTargets, (target) => ({
                        value: target,
                        label: target === "done" ? t("completeGraph") : target,
                      })),
                      ...(typeof existing === "object"
                        ? [
                            {
                              value: RETAIN_FAILURE,
                              label: t(`failure.${existing.reason}`),
                            },
                          ]
                        : []),
                    ]}
                    size="sm"
                    value={selectedTarget(outcome)}
                    onChange={(value) =>
                      setOverrides((current) => ({
                        ...current,
                        [outcome]: value,
                      }))
                    }
                  />
                )}
              </div>
            );
          })}
        </fieldset>
      )}
      {error && (
        <p id={labelId} role="alert">
          {t(error)}
        </p>
      )}
      {!readOnly && (
        <Button
          className="self-start"
          size="sm"
          type="button"
          variant="secondary"
          onClick={apply}
        >
          {t("applyCondition")}
        </Button>
      )}
    </div>
  );
}
