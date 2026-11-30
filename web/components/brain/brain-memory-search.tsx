"use client";

import type { ReactElement } from "react";

import { useTranslations } from "next-intl";

import { useUrlFilters } from "@/components/filters/use-url-filters";
import { SearchField } from "@/components/ui/text-field";

const defaults = { brain_query: "" };
const preserveParams = ["tab", "sourceQuery", "sourcePage"] as const;

export function BrainMemorySearch({
  query,
  placeholder,
}: {
  query: string;
  placeholder: string;
}): ReactElement {
  const t = useTranslations("common");
  const { values, setFilter, setTextFilter } = useUrlFilters({
    appliedValues: { brain_query: query },
    defaults,
    preserveParams,
  });

  return (
    <SearchField
      aria-label={placeholder}
      className="min-w-[260px]"
      clearLabel={t("clearSearch")}
      name="brain_query"
      placeholder={placeholder}
      size="sm"
      testId="brain-memory-search"
      value={values.brain_query}
      onChange={(value) => setTextFilter("brain_query", value)}
      onClear={() => setFilter("brain_query", "")}
    />
  );
}
