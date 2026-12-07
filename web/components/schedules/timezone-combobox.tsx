"use client";

import type { ReactElement } from "react";

import { useMemo, useState } from "react";
import { useTranslations } from "next-intl";

import {
  ComboBoxField,
  type ComboBoxFieldItem,
} from "@/components/ui/combobox-field";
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

interface TimezoneComboItem extends ComboBoxFieldItem {
  readonly option: TimezoneOption;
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
  const filteredItems = useMemo<TimezoneComboItem[]>(() => {
    const filtered =
      query === null ? allOptions : filterTimezoneOptions(allOptions, query);

    return filtered.map((option) => ({
      id: option.id,
      textValue: option.label,
      option,
    }));
  }, [allOptions, query]);

  return (
    <ComboBoxField<TimezoneComboItem>
      className={className}
      disabled={disabled}
      emptyLabel={t("timezone.empty")}
      errorMessage={errorMessage}
      font="mono"
      hiddenInputName={name}
      hiddenInputValue={value}
      id={id}
      inputValue={inputText}
      items={filteredItems}
      label={label ?? t("timezone.label")}
      placeholder={t("timezone.placeholder")}
      readOnly={readOnly}
      renderItem={({ option }) => (
        <>
          <span className="truncate">{option.id}</span>
          <span className="shrink-0 text-[10.5px] text-mute">
            {option.pinned && option.id === resolvedBrowserTz
              ? `${t("timezone.browserPinned")} · ${option.offsetLabel}`
              : option.offsetLabel}
          </span>
        </>
      )}
      selectedKey={selectedOption ? selectedOption.id : null}
      size={size}
      surface={surface}
      testId={testId ?? "timezone-combobox"}
      onBlur={() => {
        setQuery(null);
      }}
      onInputChange={(next) => {
        setQuery(next);
      }}
      onOpenChange={(open) => {
        if (!open) setQuery(null);
      }}
      onSelectionChange={(key) => {
        setQuery(null);
        onChange(key);
      }}
    />
  );
}
