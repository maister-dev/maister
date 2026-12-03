"use client";

import type { ReactElement } from "react";
import type { SelectOption } from "@/components/ui/select-field";

import clsx from "clsx";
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
      className={clsx(
        "flex flex-col gap-0.5 rounded-lg border border-line bg-paper p-1 font-sans outline-none",
        className,
      )}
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
        <ListBox.Item
          className="flex cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-1.5 font-sans text-[12.5px] leading-[1.4] text-ink outline-none ring-0 data-[disabled=true]:cursor-not-allowed data-[disabled=true]:opacity-50 data-[focus-visible=true]:ring-0 data-[focused=true]:bg-ivory data-[hovered=true]:bg-ivory data-[selected=true]:bg-amber-soft data-[selected=true]:font-semibold data-[selected=true]:text-ink"
          id={option.value}
          textValue={option.label}
        >
          {option.label}
        </ListBox.Item>
      )}
    </ListBox>
  );
}
