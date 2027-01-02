"use client";

import type {
  CheckStrictness,
  HumanGateAutonomy,
  PromotionTrigger,
} from "@/lib/runs/execution-policy";
import type { ReactElement } from "react";
import type { ExecutionPresetChoice } from "./task-card-editing-helpers";

import { useTranslations } from "next-intl";

import { SelectField as SharedSelectField } from "@/components/ui/select-field";
import { blindShipLockedOptions } from "@/lib/runs/execution-policy";

export function TypedSelectField<T extends string>(props: {
  label: string;
  value: T;
  disabled?: boolean;
  options: Array<{ value: T; label: string; disabled?: boolean }>;
  onChange: (value: T) => void;
}): ReactElement {
  return (
    <SharedSelectField
      disabled={props.disabled}
      label={props.label}
      options={props.options}
      value={props.value}
      onChange={(value) => {
        const option = props.options.find(
          (candidate) => candidate.value === value,
        );

        if (option && !option.disabled) props.onChange(option.value);
      }}
    />
  );
}

export function TaskCardEditPolicyFields({
  fieldsDisabled,
  executionPresetDefaultLabel,
  execPreset,
  execChecks,
  execHumanGate,
  execPromotion,
  onExecPresetChange,
  onExecChecksChange,
  onExecHumanGateChange,
  onExecPromotionChange,
}: {
  fieldsDisabled: boolean;
  executionPresetDefaultLabel: string;
  execPreset: ExecutionPresetChoice;
  execChecks: CheckStrictness;
  execHumanGate: HumanGateAutonomy;
  execPromotion: PromotionTrigger;
  onExecPresetChange: (value: ExecutionPresetChoice) => void;
  onExecChecksChange: (value: CheckStrictness) => void;
  onExecHumanGateChange: (value: HumanGateAutonomy) => void;
  onExecPromotionChange: (value: PromotionTrigger) => void;
}): ReactElement {
  const tBoard = useTranslations("board");
  const tLaunch = useTranslations("launch");
  const execDisabled = fieldsDisabled || execPreset === "";
  const execLocks = blindShipLockedOptions({
    checks: execChecks,
    humanGate: execHumanGate,
    promotion: execPromotion,
  });

  return (
    <div className="border-t border-line-soft pt-3">
      <div className="grid gap-3">
        <TypedSelectField<ExecutionPresetChoice>
          disabled={fieldsDisabled}
          label={tLaunch("execPreset")}
          options={[
            { value: "", label: executionPresetDefaultLabel },
            { value: "supervised", label: tLaunch("execPresetSupervised") },
            { value: "assisted", label: tLaunch("execPresetAssisted") },
            { value: "unattended", label: tLaunch("execPresetUnattended") },
          ]}
          value={execPreset}
          onChange={onExecPresetChange}
        />
        <TypedSelectField<CheckStrictness>
          disabled={execDisabled}
          label={tLaunch("execChecks")}
          options={[
            { value: "strict", label: tLaunch("execChecksStrict") },
            {
              value: "advisory",
              label: tLaunch("execChecksAdvisory"),
              disabled: execLocks.relaxedChecksDisabled,
            },
            {
              value: "skip",
              label: tLaunch("execChecksSkip"),
              disabled: execLocks.relaxedChecksDisabled,
            },
          ]}
          value={execChecks}
          onChange={onExecChecksChange}
        />
        <TypedSelectField<HumanGateAutonomy>
          disabled={execDisabled}
          label={tLaunch("execHumanGate")}
          options={[
            { value: "stop", label: tLaunch("execHumanGateStop") },
            {
              value: "auto_pass",
              label: tLaunch("execHumanGateAutoPass"),
              disabled: execLocks.autoPassDisabled,
            },
          ]}
          value={execHumanGate}
          onChange={onExecHumanGateChange}
        />
        <TypedSelectField<PromotionTrigger>
          disabled={execDisabled}
          label={tBoard("editExecutionPromotionLabel")}
          options={[
            { value: "manual", label: tLaunch("execPromotionManual") },
            {
              value: "auto_on_ready",
              label: tLaunch("execPromotionAuto"),
              disabled: execLocks.autoPromoteDisabled,
            },
          ]}
          value={execPromotion}
          onChange={onExecPromotionChange}
        />
      </div>
    </div>
  );
}
