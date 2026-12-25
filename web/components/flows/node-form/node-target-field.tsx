"use client";

import type { ReactElement } from "react";

import { SelectField } from "@/components/ui/select-field";

export function NodeTargetField({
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
