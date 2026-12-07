"use client";

import type { ReactElement, ReactNode } from "react";

import { ComboBox, Input, Label, ListBox } from "@heroui/react";
import clsx from "clsx";
import { useId } from "react";

import { FIELD_LABEL_CLASS, fieldRecipe } from "@/components/ui/primitives";

export interface ComboBoxFieldItem {
  readonly id: string;
  readonly textValue: string;
}

export interface ComboBoxFieldProps<T extends ComboBoxFieldItem> {
  id?: string;
  label: string;
  placeholder?: string;
  emptyLabel: string;
  items: readonly T[];
  selectedKey: string | null;
  inputValue: string;
  onInputChange: (next: string) => void;
  onSelectionChange: (key: string) => void;
  onBlur?: () => void;
  onOpenChange?: (open: boolean) => void;
  renderItem: (item: T) => ReactNode;
  disabled?: boolean;
  readOnly?: boolean;
  errorMessage?: string | null;
  size?: "sm" | "md";
  surface?: "paper" | "ivory";
  font?: "sans" | "mono";
  className?: string;
  testId?: string;
  hiddenInputName?: string;
  hiddenInputValue?: string;
}

export function ComboBoxField<T extends ComboBoxFieldItem>({
  id,
  label,
  placeholder,
  emptyLabel,
  items,
  selectedKey,
  inputValue,
  onInputChange,
  onSelectionChange,
  onBlur,
  onOpenChange,
  renderItem,
  disabled = false,
  readOnly = false,
  errorMessage,
  size = "md",
  surface = "paper",
  font = "mono",
  className,
  testId,
  hiddenInputName,
  hiddenInputValue,
}: ComboBoxFieldProps<T>): ReactElement {
  const errorId = useId();
  const isInert = disabled || readOnly;
  const invalid = Boolean(errorMessage);
  const fieldClass = fieldRecipe({
    size,
    surface,
    font,
    tone: invalid ? "invalid" : "default",
  });

  return (
    <div
      className={clsx("flex flex-col gap-1", className)}
      data-testid={testId}
    >
      {hiddenInputName ? (
        <input
          disabled={disabled}
          name={hiddenInputName}
          type="hidden"
          value={hiddenInputValue ?? ""}
        />
      ) : null}
      <ComboBox<T>
        allowsEmptyCollection
        fullWidth
        allowsCustomValue={false}
        id={id}
        inputValue={inputValue}
        isDisabled={disabled}
        isInvalid={invalid}
        isReadOnly={readOnly}
        items={items}
        menuTrigger={readOnly ? "manual" : "focus"}
        selectedKey={selectedKey}
        onBlur={onBlur}
        onInputChange={(next) => {
          if (isInert) return;
          onInputChange(next);
        }}
        onOpenChange={(open) => {
          if (readOnly && open) return;
          onOpenChange?.(open);
        }}
        onSelectionChange={(key) => {
          if (isInert || typeof key !== "string") return;
          onSelectionChange(key);
        }}
      >
        <Label className={FIELD_LABEL_CLASS}>{label}</Label>
        <ComboBox.InputGroup className="relative flex items-center">
          <Input
            aria-describedby={invalid ? errorId : undefined}
            autoComplete="off"
            className={clsx(fieldClass, "w-full pr-8")}
            placeholder={placeholder}
            readOnly={readOnly}
          />
          <ComboBox.Trigger
            className={clsx(
              "absolute right-1.5 flex h-6 w-6 items-center justify-center text-mute",
              readOnly && "pointer-events-none opacity-40",
            )}
          />
        </ComboBox.InputGroup>
        <ComboBox.Popover className="z-[260] min-w-[var(--trigger-width)] rounded-lg border border-line bg-paper p-1 shadow-[var(--shadow-md)]">
          <ListBox
            aria-label={label}
            className="flex max-h-64 flex-col gap-0.5 overflow-y-auto"
            renderEmptyState={() => (
              <div className="px-2.5 py-2 font-mono text-[11px] text-mute">
                {emptyLabel}
              </div>
            )}
          >
            {(item: T) => (
              <ListBox.Item
                className="flex cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-1.5 font-mono text-[11.5px] text-ink outline-none data-[focused=true]:bg-ivory data-[hovered=true]:bg-ivory data-[selected=true]:bg-amber-soft data-[selected=true]:text-amber"
                id={item.id}
                textValue={item.textValue}
              >
                {renderItem(item)}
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
