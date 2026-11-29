"use client";

import type { ReactElement } from "react";

import { PlusIcon, TrashIcon } from "@heroicons/react/24/outline";

import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/text-field";
import { FIELD_LABEL_CLASS } from "@/components/ui/primitives";

export type StringListFieldLabels = {
  add: string;
  remove: string;
  placeholder: string;
};

// One text input per item with a per-row danger trash button; an add-button
// appends an empty row (the add-first affordance when the list is empty). Writes
// a `string[]`. `readOnly` renders the rows read-only and drops add/remove.
export function StringListField({
  testid,
  label,
  values,
  labels,
  readOnly = false,
  onChange,
}: {
  testid: string;
  label: string;
  values: string[];
  labels: StringListFieldLabels;
  readOnly?: boolean;
  onChange: (next: string[]) => void;
}): ReactElement {
  const setAt = (index: number, value: string): void =>
    onChange(
      values.map((entry, position) => (position === index ? value : entry)),
    );

  const removeAt = (index: number): void =>
    onChange(values.filter((_, position) => position !== index));

  const add = (): void => onChange([...values, ""]);

  return (
    <label className="grid gap-1">
      <span className={FIELD_LABEL_CLASS}>{label}</span>
      <div className="grid gap-1.5" data-testid={testid}>
        {values.map((value, index) => (
          <div key={index} className="flex items-center gap-1.5">
            <TextField
              aria-label={`${label} ${index + 1}`}
              placeholder={labels.placeholder}
              readOnly={readOnly}
              size="sm"
              spellCheck={false}
              testId={`${testid}-${index}`}
              type="text"
              value={value}
              onChange={(nextValue) => setAt(index, nextValue)}
            />
            {readOnly ? null : (
              <Button
                aria-label={labels.remove}
                className="shrink-0"
                data-testid={`${testid}-remove-${index}`}
                size="sm"
                type="button"
                variant="danger-soft"
                onClick={() => removeAt(index)}
              >
                <TrashIcon className="h-3.5 w-3.5" />
              </Button>
            )}
          </div>
        ))}
        {readOnly ? null : (
          <Button
            data-testid={`${testid}-add`}
            size="sm"
            type="button"
            variant="secondary"
            onClick={add}
          >
            <PlusIcon className="h-3.5 w-3.5" />
            {labels.add}
          </Button>
        )}
      </div>
    </label>
  );
}
