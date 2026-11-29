"use client";

import type { FieldRecipeProps } from "@/components/ui/primitives";
import type { Key, ReactElement } from "react";

import { FieldError, Label, ListBox, Select } from "@heroui/react";
import { useState } from "react";

import { FIELD_LABEL_CLASS, fieldRecipe } from "@/components/ui/primitives";

const EMPTY_OPTION_KEY = "__maister_select_empty__";
const VALUE_KEY_PREFIX = "v:";
const ERROR_CLASS = "font-mono text-[10.5px] text-danger";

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
  "aria-describedby"?: string;
  "aria-label"?: string;
  placeholder?: string;
  size?: NonNullable<FieldRecipeProps["size"]>;
  surface?: NonNullable<FieldRecipeProps["surface"]>;
  font?: NonNullable<FieldRecipeProps["font"]>;
  tone?: NonNullable<FieldRecipeProps["tone"]>;
  invalid?: boolean;
  isInvalid?: boolean;
  errorMessage?: string | null;
  required?: boolean;
  isRequired?: boolean;
  isDisabled?: boolean;
  disabled?: boolean;
  className?: string;
  triggerClassName?: string;
  testId?: string;
}

function toKey(value: string): string {
  return value === "" ? EMPTY_OPTION_KEY : `${VALUE_KEY_PREFIX}${value}`;
}

function fromKey(key: Key | null): string {
  if (key === null) return "";
  const raw = String(key);

  if (raw === EMPTY_OPTION_KEY) return "";

  return raw.startsWith(VALUE_KEY_PREFIX)
    ? raw.slice(VALUE_KEY_PREFIX.length)
    : raw;
}

export function SelectField({
  "aria-describedby": describedBy,
  "aria-label": ariaLabel,
  className,
  defaultValue = "",
  disabled,
  errorMessage,
  font = "sans",
  invalid,
  isDisabled,
  isInvalid,
  isRequired,
  label,
  name,
  onChange,
  options,
  placeholder,
  required,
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

  const rawValue = isControlled ? value : internalValue;
  const hasMatchingOption = options.some((option) => option.value === rawValue);
  const hasEmptyOption = options.some((option) => option.value === "");
  const effectiveValue = hasMatchingOption
    ? rawValue
    : hasEmptyOption
      ? ""
      : rawValue;
  const selectedKey = hasMatchingOption
    ? toKey(rawValue)
    : hasEmptyOption
      ? EMPTY_OPTION_KEY
      : null;

  const effectiveDisabled = Boolean(isDisabled || disabled);
  const effectiveInvalid = Boolean(
    invalid || isInvalid || errorMessage || tone === "invalid",
  );
  const effectiveRequired = Boolean(required || isRequired);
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
        className
          ? `flex min-w-0 flex-col gap-1 ${className}`
          : "flex min-w-0 flex-col gap-1"
      }
    >
      {name ? (
        <input
          disabled={effectiveDisabled}
          name={name}
          type="hidden"
          value={effectiveValue}
        />
      ) : null}
      <Select
        aria-describedby={describedBy}
        aria-label={label ? undefined : effectiveAriaLabel}
        className="flex min-w-0 flex-col gap-1"
        data-testid={testId}
        isDisabled={effectiveDisabled}
        isInvalid={effectiveInvalid}
        isRequired={effectiveRequired}
        placeholder={placeholder}
        selectedKey={selectedKey}
        variant="secondary"
        onSelectionChange={handleSelectionChange}
      >
        {label ? <Label className={FIELD_LABEL_CLASS}>{label}</Label> : null}
        <Select.Trigger
          className={fieldRecipe({
            className: triggerClassName
              ? `flex min-w-0 items-center justify-between gap-2 pe-3 text-left ${triggerClassName}`
              : "flex min-w-0 items-center justify-between gap-2 pe-3 text-left",
            font,
            size,
            surface,
            tone: effectiveInvalid ? "invalid" : "default",
          })}
        >
          <Select.Value className="min-w-0 flex-1 truncate" />
          <Select.Indicator className="static shrink-0 text-mute" />
        </Select.Trigger>
        <Select.Popover className="min-w-[var(--trigger-width)] rounded-lg border border-line bg-paper p-1 shadow-[var(--shadow-md)]">
          <ListBox
            aria-label={effectiveAriaLabel}
            className="max-h-72 overflow-y-auto outline-none"
          >
            {options.map((option) => (
              <ListBox.Item
                key={toKey(option.value)}
                className="flex items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-[12.5px] text-ink outline-none ring-0 data-[disabled=true]:cursor-not-allowed data-[disabled=true]:opacity-50 data-[focus-visible=true]:ring-0 data-[focused=true]:bg-ivory data-[hovered=true]:bg-ivory data-[selected=true]:font-semibold data-[selected=true]:text-amber"
                id={toKey(option.value)}
                isDisabled={option.disabled}
                textValue={option.label}
              >
                {option.label}
              </ListBox.Item>
            ))}
          </ListBox>
        </Select.Popover>
        {errorMessage ? (
          <FieldError className={ERROR_CLASS}>{errorMessage}</FieldError>
        ) : null}
      </Select>
    </div>
  );
}
