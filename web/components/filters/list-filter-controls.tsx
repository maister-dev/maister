"use client";

import type { SelectOption } from "@/components/ui/select-field";
import type { ReactElement } from "react";

import { useTranslations } from "next-intl";

import { FilterBar } from "@/components/filters/filter-bar";
import { useUrlFilters } from "@/components/filters/use-url-filters";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { SelectField } from "@/components/ui/select-field";
import { SearchField } from "@/components/ui/text-field";

type SelectControl = {
  key: string;
  label: string;
  options: readonly SelectOption[];
};
type SearchControl = { key: string; label: string; maxLength?: number };
type CheckboxControl = { key: string; label: string };

export function ListFilterControls({
  applied,
  checkbox,
  label,
  preserveParams,
  resetParams,
  search,
  selects,
}: {
  applied: Record<string, string>;
  checkbox?: CheckboxControl;
  label: string;
  preserveParams?: readonly string[];
  resetParams?: readonly string[];
  search?: SearchControl;
  selects: readonly SelectControl[];
}): ReactElement {
  const t = useTranslations("common");
  const defaults = Object.fromEntries(
    Object.keys(applied).map((key) => [key, ""]),
  );
  const {
    clearFilters,
    hasActiveFilters,
    isPending,
    setFilter,
    setTextFilter,
    values,
  } = useUrlFilters({
    appliedValues: applied,
    defaults,
    preserveParams,
    resetParams,
  });

  return (
    <FilterBar
      ariaLabel={label}
      hasActiveFilters={hasActiveFilters}
      isPending={isPending}
      onClear={clearFilters}
    >
      {search ? (
        <SearchField
          clearLabel={t("clearSearch")}
          label={search.label}
          maxLength={search.maxLength}
          name={search.key}
          size="sm"
          value={values[search.key]}
          onChange={(value) => setTextFilter(search.key, value)}
          onClear={() => setFilter(search.key, "")}
        />
      ) : null}
      {selects.map(({ key, label: selectLabel, options }) => (
        <SelectField
          key={key}
          label={selectLabel}
          name={key}
          options={options}
          size="sm"
          value={values[key]}
          onChange={(value) => setFilter(key, value)}
        />
      ))}
      {checkbox ? (
        <CheckboxField
          isSelected={values[checkbox.key] === "1"}
          name={checkbox.key}
          value="1"
          onChange={(selected) => setFilter(checkbox.key, selected ? "1" : "")}
        >
          {checkbox.label}
        </CheckboxField>
      ) : null}
    </FilterBar>
  );
}
