"use client";

import type { SelectOption } from "@/components/ui/select-field";
import type { ReactElement } from "react";

import { FilterBar } from "@/components/filters/filter-bar";
import { useUrlFilters } from "@/components/filters/use-url-filters";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";

const DEFAULTS = {
  project: "",
  status: "",
  source: "",
  agent: "",
  kind: "",
  bucket: "",
  from: "",
  to: "",
};

type Values = typeof DEFAULTS;
type DateFilter = "from" | "to";
type SelectFilter = Exclude<keyof Values, DateFilter>;

export function RunsFilterBar({
  applied,
  dates,
  selects,
  title,
}: {
  applied: Values;
  dates: Record<DateFilter, string>;
  selects: { key: SelectFilter; label: string; options: SelectOption[] }[];
  title: string;
}): ReactElement {
  const { clearFilters, hasActiveFilters, isPending, setFilter, values } =
    useUrlFilters({ appliedValues: applied, defaults: DEFAULTS });

  return (
    <FilterBar
      ariaLabel={title}
      hasActiveFilters={hasActiveFilters}
      isPending={isPending}
      onClear={clearFilters}
    >
      {selects.map(({ key, label, options }) => (
        <SelectField
          key={key}
          label={label}
          name={key}
          options={options}
          size="sm"
          value={values[key]}
          onChange={(value) => setFilter(key, value)}
        />
      ))}
      {(["from", "to"] as const).map((key) => (
        <TextField
          key={key}
          label={dates[key]}
          name={key}
          size="sm"
          type="date"
          value={values[key]}
          onChange={(value) => setFilter(key, value)}
        />
      ))}
    </FilterBar>
  );
}
