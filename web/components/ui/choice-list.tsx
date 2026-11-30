"use client";

import type { ReactElement } from "react";
import type { SelectOption } from "@/components/ui/select-field";

import { ListBox } from "@heroui/react";

export function ChoiceList({
  className,
  disabled,
  label,
  options,
  value,
  onChange,
}: {
  className?: string;
  disabled?: boolean;
  label: string;
  options: readonly SelectOption[];
  value?: string;
  onChange: (value: string) => void;
}): ReactElement {
  return (
    <ListBox
      disallowEmptySelection
      aria-label={label}
      className={className}
      disabledKeys={options
        .filter((option) => disabled || option.disabled)
        .map((option) => option.value)}
      items={options}
      selectedKeys={value === undefined ? [] : [value]}
      selectionMode="single"
      onSelectionChange={(keys) => {
        if (keys === "all") return;
        const [key] = keys;

        if (typeof key === "string") onChange(key);
      }}
    >
      {(option) => (
        <ListBox.Item id={option.value} textValue={option.label}>
          {option.label}
        </ListBox.Item>
      )}
    </ListBox>
  );
}
