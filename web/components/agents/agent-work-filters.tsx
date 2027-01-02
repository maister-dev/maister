"use client";

import type { ReactElement } from "react";
import type { ProjectAgentWorkFilters } from "@/lib/agents/work-history-contract";

import { useTranslations } from "next-intl";

import { FilterBar } from "@/components/filters/filter-bar";
import { Button } from "@/components/ui/button";
import { SearchField, TextField } from "@/components/ui/text-field";
import { SelectField } from "@/components/ui/select-field";
import {
  PROJECT_AGENT_WORK_DELIVERIES,
  PROJECT_AGENT_WORK_OUTCOMES,
  PROJECT_AGENT_WORK_ROLES,
} from "@/lib/agents/work-history-contract";

export type WorkFilters = Omit<ProjectAgentWorkFilters, "limit" | "cursor">;

/** Selected dates are inclusive local days. The API uses a half-open UTC interval. */
export function workFilterRequest(
  filters: WorkFilters,
): ProjectAgentWorkFilters {
  const { from, to, ...rest } = filters;
  const end = to ? new Date(`${to}T00:00:00`) : null;

  if (end) end.setDate(end.getDate() + 1);
  return {
    ...rest,
    from: from ? new Date(`${from}T00:00:00`).toISOString() : undefined,
    to: end?.toISOString(),
  };
}

export function AgentWorkFilters({
  filters,
  pending,
  apply,
}: {
  filters: WorkFilters;
  pending: boolean;
  apply: (filters: WorkFilters) => void;
}): ReactElement {
  const t = useTranslations("agentWork");
  const activity = useTranslations("agentActivity");
  const common = useTranslations("common");

  return (
    <form
      autoComplete="off"
      onSubmit={(event) => {
        event.preventDefault();
        if (pending) return;
        const form = new FormData(event.currentTarget);
        const query = String(form.get("query") ?? "").trim();
        const from = String(form.get("from") ?? "");
        const to = String(form.get("to") ?? "");

        apply({
          query: query || undefined,
          role: PROJECT_AGENT_WORK_ROLES.find(
            (role) => role === form.get("role"),
          ),
          outcome: PROJECT_AGENT_WORK_OUTCOMES.find(
            (outcome) => outcome === form.get("outcome"),
          ),
          delivery: PROJECT_AGENT_WORK_DELIVERIES.find(
            (delivery) => delivery === form.get("delivery"),
          ),
          from: from || undefined,
          to: to || undefined,
        });
      }}
    >
      <FilterBar
        ariaLabel={t("filters")}
        className="flex-col items-stretch"
        hasActiveFilters={Object.values(filters).some(Boolean)}
        isPending={pending}
        trailing={
          <Button
            isDisabled={pending}
            size="sm"
            type="submit"
            variant="primary"
          >
            {activity("applyFilters")}
          </Button>
        }
        onClear={() => apply({})}
      >
        <SearchField
          autoComplete="off"
          className="w-full sm:w-64"
          clearLabel={common("clearSearch")}
          defaultValue={filters.query ?? ""}
          label={t("query")}
          maxLength={256}
          name="query"
          size="sm"
          onClear={() => apply({ ...filters, query: undefined })}
        />
        <SelectField
          className="w-full sm:w-48"
          defaultValue={filters.role}
          label={t("responsibility")}
          name="role"
          options={[
            { value: "", label: t("all") },
            ...PROJECT_AGENT_WORK_ROLES.map((value) => ({
              value,
              label: t(`role.${value}`),
            })),
          ]}
          size="sm"
        />
        <SelectField
          className="w-full sm:w-44"
          defaultValue={filters.outcome}
          label={activity("outcomeLabel")}
          name="outcome"
          options={[
            { value: "", label: t("all") },
            ...PROJECT_AGENT_WORK_OUTCOMES.map((value) => ({
              value,
              label: t(`outcome.${value}`),
            })),
          ]}
          size="sm"
        />
        <SelectField
          className="w-full sm:w-44"
          defaultValue={filters.delivery}
          label={t("deliveryLabel")}
          name="delivery"
          options={[
            { value: "", label: t("all") },
            ...PROJECT_AGENT_WORK_DELIVERIES.map((value) => ({
              value,
              label: t(`delivery.${value}`),
            })),
          ]}
          size="sm"
        />
        <TextField
          className="w-full sm:w-40"
          defaultValue={filters.from}
          label={t("from")}
          name="from"
          size="sm"
          type="date"
        />
        <TextField
          className="w-full sm:w-40"
          defaultValue={filters.to}
          label={t("to")}
          name="to"
          size="sm"
          type="date"
        />
      </FilterBar>
    </form>
  );
}
