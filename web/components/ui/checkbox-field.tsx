"use client";

import type { ReactElement, ReactNode } from "react";

import { Checkbox, Label, Switch } from "@heroui/react";
import { useState } from "react";

export interface CheckboxFieldProps {
  children?: ReactNode;
  "aria-describedby"?: string;
  "aria-label"?: string;
  name?: string;
  value?: string;
  isSelected?: boolean;
  defaultSelected?: boolean;
  isIndeterminate?: boolean;
  isDisabled?: boolean;
  disabled?: boolean;
  isRequired?: boolean;
  required?: boolean;
  onChange?: (isSelected: boolean) => void;
  className?: string;
  labelClassName?: string;
  testId?: string;
}

export function CheckboxField({
  "aria-describedby": describedBy,
  "aria-label": ariaLabel,
  children,
  className,
  defaultSelected,
  disabled,
  isDisabled,
  isIndeterminate,
  isRequired,
  isSelected,
  labelClassName,
  name,
  onChange,
  required,
  testId,
  value,
}: CheckboxFieldProps): ReactElement {
  const effectiveDisabled = Boolean(isDisabled || disabled);
  const effectiveRequired = Boolean(isRequired || required);

  const [selected, setSelected] = useState(defaultSelected ?? false);
  const [previousDefault, setPreviousDefault] = useState(defaultSelected);
  const isControlled = isSelected !== undefined;

  if (!isControlled && previousDefault !== defaultSelected) {
    setPreviousDefault(defaultSelected);
    setSelected(defaultSelected ?? false);
  }

  function handleChange(next: boolean): void {
    if (!isControlled) setSelected(next);
    onChange?.(next);
  }

  return (
    <Checkbox
      aria-describedby={describedBy}
      aria-label={children ? undefined : ariaLabel}
      className={className}
      data-testid={testId}
      defaultSelected={defaultSelected}
      isDisabled={effectiveDisabled}
      isIndeterminate={isIndeterminate}
      isRequired={effectiveRequired}
      isSelected={isSelected ?? selected}
      name={name}
      value={value}
      onChange={handleChange}
    >
      <Checkbox.Content className="group inline-flex cursor-pointer items-start gap-2.5 text-[12.5px] leading-[1.5] text-ink-2 data-[disabled=true]:cursor-not-allowed data-[disabled=true]:opacity-50">
        <Checkbox.Control className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border-[1.5px] border-line bg-paper text-on-amber ring-0 transition-colors before:hidden group-data-[focus-visible=true]:ring-2 group-data-[focus-visible=true]:ring-amber/40 group-data-[focus-visible=true]:ring-offset-1 group-data-[focus-visible=true]:ring-offset-paper group-data-[indeterminate=true]:border-amber group-data-[indeterminate=true]:bg-amber group-data-[selected=true]:border-amber group-data-[selected=true]:bg-amber">
          <Checkbox.Indicator className="h-3 w-3 text-on-amber" />
        </Checkbox.Control>
        {children ? (
          <Label
            className={
              labelClassName ??
              "cursor-pointer font-normal text-ink-2 group-data-[disabled=true]:cursor-not-allowed"
            }
          >
            {children}
          </Label>
        ) : null}
      </Checkbox.Content>
    </Checkbox>
  );
}

export interface SwitchFieldProps {
  children?: ReactNode;
  "aria-label"?: string;
  name?: string;
  value?: string;
  isSelected?: boolean;
  defaultSelected?: boolean;
  isDisabled?: boolean;
  disabled?: boolean;
  onChange?: (isSelected: boolean) => void;
  className?: string;
  labelClassName?: string;
  testId?: string;
}

export function SwitchField({
  "aria-label": ariaLabel,
  children,
  className,
  defaultSelected,
  disabled,
  isDisabled,
  isSelected,
  labelClassName,
  name,
  onChange,
  testId,
  value,
}: SwitchFieldProps): ReactElement {
  const effectiveDisabled = Boolean(isDisabled || disabled);

  return (
    <Switch
      aria-label={children ? undefined : ariaLabel}
      className={className}
      data-testid={testId}
      defaultSelected={defaultSelected}
      isDisabled={effectiveDisabled}
      isSelected={isSelected}
      name={name}
      value={value}
      onChange={onChange}
    >
      <Switch.Content className="group inline-flex cursor-pointer items-center gap-2.5 data-[disabled=true]:cursor-not-allowed data-[disabled=true]:opacity-50">
        <Switch.Control className="inline-flex h-[18px] w-[32px] shrink-0 items-center rounded-full border border-line bg-ivory p-[2px] ring-0 transition-colors group-data-[focus-visible=true]:ring-2 group-data-[focus-visible=true]:ring-amber/40 group-data-[focus-visible=true]:ring-offset-1 group-data-[focus-visible=true]:ring-offset-paper group-data-[selected=true]:border-amber group-data-[selected=true]:bg-amber">
          <Switch.Thumb className="ms-0 h-[12px] w-[12px] rounded-full bg-mute shadow-none transition-transform group-data-[selected=true]:ms-0 group-data-[selected=true]:translate-x-[14px] group-data-[selected=true]:bg-on-amber" />
        </Switch.Control>
        {children ? (
          <Label
            className={
              labelClassName ??
              "cursor-pointer font-mono text-[11.5px] font-semibold text-ink group-data-[disabled=true]:cursor-not-allowed"
            }
          >
            {children}
          </Label>
        ) : null}
      </Switch.Content>
    </Switch>
  );
}
