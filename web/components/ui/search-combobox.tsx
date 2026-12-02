"use client";

import type { ReactElement } from "react";

import { ComboBox, Input, Label, ListBox } from "@heroui/react";

type Option = { id: string; label: string };
type Props = {
  label: string;
  placeholder: string;
  emptyLabel: string;
  disabled: boolean;
  query: string;
  items: readonly Option[];
  onOpen: () => void;
  onQueryChange: (query: string) => void;
  onSelect: (id: string) => void;
};

/** Adds one search result to the owning form; the owner renders selected items. */
export function SearchCombobox({
  label,
  placeholder,
  emptyLabel,
  disabled,
  query,
  items,
  onOpen,
  onQueryChange,
  onSelect,
}: Props): ReactElement {
  return (
    <ComboBox<Option>
      fullWidth
      inputValue={query}
      isDisabled={disabled}
      items={items}
      menuTrigger="focus"
      selectedKey={null}
      onInputChange={onQueryChange}
      onOpenChange={(open) => {
        if (open) onOpen();
      }}
      onSelectionChange={(key) => {
        if (typeof key === "string") {
          onSelect(key);
        }
      }}
    >
      <Label>{label}</Label>
      <ComboBox.InputGroup>
        <Input autoComplete="off" maxLength={128} placeholder={placeholder} />
        <ComboBox.Trigger />
      </ComboBox.InputGroup>
      <ComboBox.Popover>
        <ListBox renderEmptyState={() => emptyLabel}>
          {(item: Option) => (
            <ListBox.Item id={item.id} textValue={item.label}>
              {item.label}
            </ListBox.Item>
          )}
        </ListBox>
      </ComboBox.Popover>
    </ComboBox>
  );
}
