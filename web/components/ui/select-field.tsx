"use client";

import type { FieldRecipeProps } from "@/components/ui/primitives";
import type { Key, ReactElement } from "react";

import { Label, ListBox, Select } from "@heroui/react";
import { useState } from "react";

import { fieldRecipe } from "@/components/ui/primitives";

const EMPTY_OPTION_KEY = "__maister_select_empty__";

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectFieldProps {
  options: readonly SelectOption[];
  value?: string;
  defaultValue?: string;
  onChange?: (value: string) => void;
  name?: string;
  label?: string;
  "aria-label"?: string;
  placeholder?: string;
  size?: NonNullable<FieldRecipeProps["size"]>;
  surface?: NonNullable<FieldRecipeProps["surface"]>;
  font?: NonNullable<FieldRecipeProps["font"]>;
  tone?: NonNullable<FieldRecipeProps["tone"]>;
  isDisabled?: boolean;
  disabled?: boolean;
  className?: string;
  triggerClassName?: string;
  testId?: string;
}

function toKey(value: string): string {
  return value === "" ? EMPTY_OPTION_KEY : value;
}

function fromKey(key: Key | null): string {
  if (key === null) return "";
  const raw = String(key);

  return raw === EMPTY_OPTION_KEY ? "" : raw;
}

export function SelectField({
  "aria-label": ariaLabel,
  className,
  defaultValue = "",
  disabled,
  font = "sans",
  isDisabled,
  label,
  name,
  onChange,
  options,
  placeholder,
  size = "md",
  surface = "paper",
  testId,
  tone = "default",
  triggerClassName,
  value,
}: SelectFieldProps): ReactElement {
  const isControlled = value !== undefined;
  const [internalValue, setInternalValue] = useState(defaultValue);
  const [prevDefault, setPrevDefault] = useState(defaultValue);

  if (!isControlled && prevDefault !== defaultValue) {
    setPrevDefault(defaultValue);
    setInternalValue(defaultValue);
  }

  const currentValue = isControlled ? value : internalValue;
  const effectiveDisabled = Boolean(isDisabled || disabled);
  const effectiveAriaLabel = ariaLabel ?? label;

  function handleSelectionChange(nextKey: Key | null): void {
    const nextValue = fromKey(nextKey);

    if (!isControlled) {
      setInternalValue(nextValue);
    }
    onChange?.(nextValue);
  }

  return (
    <div
      className={
        className ? `flex flex-col gap-1 ${className}` : "flex flex-col gap-1"
      }
    >
      {name ? <input name={name} type="hidden" value={currentValue} /> : null}
      <Select
        aria-label={label ? undefined : effectiveAriaLabel}
        className="flex flex-col gap-1"
        data-testid={testId}
        isDisabled={effectiveDisabled}
        placeholder={placeholder}
        selectedKey={toKey(currentValue)}
        variant="secondary"
        onSelectionChange={handleSelectionChange}
      >
        {label ? (
          <Label className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.12em] text-mute">
            {label}
          </Label>
        ) : null}
        <Select.Trigger
          className={fieldRecipe({
            className: triggerClassName
              ? `flex items-center justify-between gap-2 text-left ${triggerClassName}`
              : "flex items-center justify-between gap-2 text-left",
            font,
            size,
            surface,
            tone,
          })}
        >
          <Select.Value className="truncate" />
          <Select.Indicator className="shrink-0 text-mute" />
        </Select.Trigger>
        <Select.Popover className="min-w-[var(--trigger-width)] rounded-lg border border-line bg-paper p-1 shadow-[var(--shadow-md)]">
          <ListBox
            aria-label={effectiveAriaLabel}
            className="max-h-72 overflow-y-auto outline-none"
          >
            {options.map((option) => (
              <ListBox.Item
                key={toKey(option.value)}
                className="flex cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-[12.5px] text-ink outline-none data-[disabled=true]:opacity-50 data-[focused=true]:bg-ivory data-[hovered=true]:bg-ivory data-[selected=true]:font-semibold data-[selected=true]:text-amber"
                id={toKey(option.value)}
                isDisabled={option.disabled}
                textValue={option.label}
              >
                {option.label}
              </ListBox.Item>
            ))}
          </ListBox>
        </Select.Popover>
      </Select>
    </div>
  );
}
