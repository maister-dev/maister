"use client";

import type { ReactElement } from "react";

import { ComboBox, Input, Label, ListBox } from "@heroui/react";
import clsx from "clsx";
import { useId, useMemo, useState } from "react";
import { useTranslations } from "next-intl";

import { FIELD_LABEL_CLASS, fieldRecipe } from "@/components/ui/primitives";
import { useIsClient } from "@/lib/use-is-client";
import {
  filterTimezoneOptions,
  getBrowserTimezone,
  listTimezoneOptions,
  type TimezoneOption,
} from "@/lib/run-schedules/timezones";

export interface TimezoneComboboxProps {
  id?: string;
  name?: string;
  label?: string;
  value: string;
  onChange: (timezone: string) => void;
  browserTimezone?: string;
  disabled?: boolean;
  readOnly?: boolean;
  errorMessage?: string | null;
  size?: "sm" | "md";
  surface?: "paper" | "ivory";
  className?: string;
  testId?: string;
}

export function TimezoneCombobox({
  id,
  name,
  label,
  value,
  onChange,
  browserTimezone,
  disabled = false,
  readOnly = false,
  errorMessage,
  size = "md",
  surface = "paper",
  className,
  testId,
}: TimezoneComboboxProps): ReactElement {
  const t = useTranslations("scheduleBuilder");
  const isClient = useIsClient();
  const errorId = useId();
  const resolvedBrowserTz = useMemo(
    () => browserTimezone ?? (isClient ? getBrowserTimezone() : "UTC"),
    [browserTimezone, isClient],
  );
  const allOptions = useMemo(
    () => listTimezoneOptions({ browserTimezone: resolvedBrowserTz }),
    [resolvedBrowserTz],
  );
  const selectedOption = useMemo(
    () => allOptions.find((opt) => opt.id === value) ?? null,
    [allOptions, value],
  );
  const [query, setQuery] = useState<string | null>(null);
  const inputText = query ?? selectedOption?.label ?? value;
  const filteredOptions = useMemo<TimezoneOption[]>(
    () =>
      query === null ? allOptions : filterTimezoneOptions(allOptions, query),
    [allOptions, query],
  );
  const isInert = disabled || readOnly;
  const invalid = Boolean(errorMessage);
  const fieldClass = fieldRecipe({
    size,
    surface,
    font: "mono",
    tone: invalid ? "invalid" : "default",
  });

  return (
    <div
      className={clsx("flex flex-col gap-1", className)}
      data-testid={testId ?? "timezone-combobox"}
    >
      {name ? (
        <input disabled={disabled} name={name} type="hidden" value={value} />
      ) : null}
      <ComboBox<TimezoneOption>
        fullWidth
        allowsCustomValue={false}
        inputValue={inputText}
        isDisabled={isInert}
        isInvalid={invalid}
        items={filteredOptions}
        menuTrigger="focus"
        selectedKey={selectedOption ? selectedOption.id : null}
        onBlur={() => {
          setQuery(null);
        }}
        onInputChange={(next) => {
          if (isInert) return;
          setQuery(next);
        }}
        onOpenChange={(open) => {
          if (!open) setQuery(null);
        }}
        onSelectionChange={(key) => {
          if (isInert || typeof key !== "string") return;
          setQuery(null);
          onChange(key);
        }}
      >
        <Label className={FIELD_LABEL_CLASS}>
          {label ?? t("timezone.label")}
        </Label>
        <ComboBox.InputGroup className="relative flex items-center">
          <Input
            aria-describedby={invalid ? errorId : undefined}
            autoComplete="off"
            className={clsx(fieldClass, "w-full pr-8")}
            id={id}
            placeholder={t("timezone.placeholder")}
            readOnly={readOnly}
          />
          <ComboBox.Trigger className="absolute right-1.5 flex h-6 w-6 items-center justify-center text-mute" />
        </ComboBox.InputGroup>
        <ComboBox.Popover className="z-[260] max-h-64 overflow-y-auto rounded-lg border border-line bg-paper p-1 shadow-lg">
          <ListBox
            className="flex flex-col gap-0.5"
            renderEmptyState={() => (
              <div className="px-2.5 py-2 font-mono text-[11px] text-mute">
                {t("timezone.empty")}
              </div>
            )}
          >
            {(item: TimezoneOption) => (
              <ListBox.Item
                className="flex cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-1.5 font-mono text-[11.5px] text-ink outline-none data-[focused=true]:bg-ivory data-[hovered=true]:bg-ivory data-[selected=true]:bg-amber-soft data-[selected=true]:text-amber"
                id={item.id}
                textValue={item.label}
              >
                <span className="truncate">{item.id}</span>
                <span className="shrink-0 text-[10.5px] text-mute">
                  {item.pinned && item.id === resolvedBrowserTz
                    ? `${t("timezone.browserPinned")} · ${item.offsetLabel}`
                    : item.offsetLabel}
                </span>
              </ListBox.Item>
            )}
          </ListBox>
        </ComboBox.Popover>
      </ComboBox>
      {errorMessage ? (
        <p
          className="font-mono text-[10.5px] text-danger"
          id={errorId}
          role="alert"
        >
          {errorMessage}
        </p>
      ) : null}
    </div>
  );
}
