"use client";

import type { ReactElement } from "react";
import type { BudgetScope } from "@/lib/runs/execution-policy";
import type {
  BudgetField,
  BudgetTextLimits,
  SelectOption,
} from "@/components/board/launch/launch-pure";

import {
  BUDGET_SCOPE_FIELDS,
  isBudgetFieldInvalid,
} from "@/components/board/launch/launch-pure";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";

export const FIELD_LABEL_CLASS =
  "font-mono text-[9.5px] font-bold uppercase tracking-[0.06em] text-mute";

export function LaunchSelect<T extends string>(props: {
  label: string;
  value: T;
  disabled?: boolean;
  options: Array<SelectOption<T>>;
  onChange: (value: T) => void;
}): ReactElement {
  return (
    <SelectField
      aria-label={props.label}
      disabled={props.disabled}
      options={props.options.map(({ id, label, disabled }) => ({
        value: id,
        label,
        disabled,
      }))}
      value={props.value}
      onChange={(value) => {
        const option = props.options.find((item) => item.id === value);

        if (option) props.onChange(option.id);
      }}
    />
  );
}

export function BudgetScopeFields(props: {
  scope: BudgetScope;
  heading: string;
  values: BudgetTextLimits;
  fieldLabels: Record<BudgetField, string>;
  fieldPlaceholders: Partial<Record<BudgetField, string>>;
  invalidLabel: string;
  onChange: (field: BudgetField, value: string) => void;
}): ReactElement {
  return (
    <div className="flex flex-col gap-1.5">
      <span className={FIELD_LABEL_CLASS}>{props.heading}</span>
      <div className="grid gap-2 md:grid-cols-2">
        {BUDGET_SCOPE_FIELDS[props.scope].map((field) => {
          const raw = props.values[field] ?? "";
          const invalid = isBudgetFieldInvalid(field, raw);

          return (
            <TextField
              key={field}
              errorMessage={invalid ? props.invalidLabel : undefined}
              id={`budget-${props.scope}-${field}`}
              inputMode="numeric"
              label={props.fieldLabels[field]}
              placeholder={props.fieldPlaceholders[field] ?? ""}
              size="sm"
              testId={`budget-${props.scope}-${field}`}
              value={raw}
              onChange={(value) => props.onChange(field, value)}
            />
          );
        })}
      </div>
    </div>
  );
}
