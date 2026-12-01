"use client";

import type { ObservatoryFilterBarProps } from "@/components/observatory/types";
import type { ObservatoryDrilldownKey } from "@/lib/observatory/views";
import type { ReactElement } from "react";

import { useTranslations } from "next-intl";
import { useState } from "react";

import { FilterBar } from "@/components/filters/filter-bar";
import { useObservatoryFilterState } from "@/components/observatory/observatory-filter-state";
import { SelectField } from "@/components/ui/select-field";
import { SearchField, TextField } from "@/components/ui/text-field";
import {
  buildObservatoryHref,
  observatoryResetPatch,
} from "@/lib/observatory/href";
import {
  DEFAULT_OBSERVATORY_WINDOW_DAYS,
  OBSERVATORY_PERIOD_PRESETS,
} from "@/lib/observatory/period";
import {
  DELIVERY_RUN_KINDS,
  isObservatoryRunKind,
} from "@/lib/observatory/run-kind";
import {
  OBSERVATORY_DRILLDOWN_KEYS,
  observatoryViewOwns,
} from "@/lib/observatory/views";

export function ObservatoryFilterBar({
  current,
  labels,
  pathname,
  projectOptions,
}: ObservatoryFilterBarProps): ReactElement {
  const common = useTranslations("common");
  const { pending, isPending, drafts, commit, setDraft, clear } =
    useObservatoryFilterState();
  const from = current.period.from ?? "";
  const to = current.period.to ?? "";
  const appliedHref = buildObservatoryHref(pathname, current);
  const rangeKey = `${appliedHref}:${pending.windowDays ?? ""}`;
  const [range, setRange] = useState({ key: rangeKey, from, to });
  const editedRange =
    range.key === rangeKey ? range : { key: rangeKey, from, to };

  function setDate(key: "from" | "to", value: string): void {
    const next = { ...editedRange, [key]: value };

    setRange(next);
    if (next.from && next.to && next.from <= next.to) {
      commit({ from: next.from, to: next.to });
    } else if (from && to) {
      commit({ windowDays: DEFAULT_OBSERVATORY_WINDOW_DAYS });
    }
  }

  const presetLabel = {
    7: labels.period.preset7,
    30: labels.period.preset30,
    90: labels.period.preset90,
  };
  const textLabels: Record<ObservatoryDrilldownKey, string> = {
    flowId: labels.flow,
    nodeId: labels.node,
    artifactDefId: labels.artifactDefId,
    artifactKind: labels.artifactKind,
  };
  const hasActiveFilters =
    buildObservatoryHref(pathname, current, pending) !==
      buildObservatoryHref(pathname, current, observatoryResetPatch) ||
    Object.entries(drafts).some(
      ([key, value]) =>
        value !== (current[key as ObservatoryDrilldownKey] ?? ""),
    ) ||
    editedRange.from !== from ||
    editedRange.to !== to;

  return (
    <FilterBar
      ariaLabel={labels.filters}
      className="mb-5"
      hasActiveFilters={hasActiveFilters}
      isPending={isPending}
      pendingLabel={labels.period.pending}
      testId="observatory-filter-bar"
      onClear={() => {
        setRange({ key: rangeKey, from: "", to: "" });
        clear();
      }}
    >
      <fieldset className="m-0 flex min-w-0 flex-col gap-1.5 border-0 p-0">
        <legend className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute">
          {labels.period.label}
        </legend>
        <div className="inline-flex gap-0.5 rounded-full border border-line bg-ivory p-[3px]">
          {OBSERVATORY_PERIOD_PRESETS.map((preset) => {
            const active =
              pending.from || pending.to
                ? false
                : (pending.windowDays ?? current.period.preset) === preset;

            return (
              <button
                key={preset}
                aria-pressed={active}
                className={
                  active
                    ? "inline-flex items-center rounded-full bg-paper px-3 py-[6px] font-mono text-[11px] font-semibold uppercase leading-none tracking-[0.06em] text-ink shadow-[var(--shadow-sm)]"
                    : "inline-flex items-center rounded-full px-3 py-[6px] font-mono text-[11px] font-semibold uppercase leading-none tracking-[0.06em] text-mute transition-colors hover:text-ink"
                }
                type="button"
                onClick={() => commit({ windowDays: preset })}
              >
                {presetLabel[preset]}
              </button>
            );
          })}
        </div>
      </fieldset>
      <TextField
        label={labels.period.from}
        name="from"
        size="sm"
        type="date"
        value={editedRange.from}
        onChange={(value) => setDate("from", value)}
      />
      <TextField
        label={labels.period.to}
        name="to"
        size="sm"
        type="date"
        value={editedRange.to}
        onChange={(value) => setDate("to", value)}
      />
      <SelectField
        label={labels.runKind}
        name="runKind"
        options={[
          { value: "all", label: labels.all },
          ...DELIVERY_RUN_KINDS.map((value) => ({
            value,
            label: labels.runKindName[value],
          })),
        ]}
        size="sm"
        value={pending.runKind ?? current.runKind}
        onChange={(runKind) => {
          if (isObservatoryRunKind(runKind)) commit({ runKind });
        }}
      />
      {projectOptions ? (
        <SelectField
          label={labels.overview.project}
          name="project"
          options={[
            { value: "", label: labels.all },
            ...projectOptions.map(({ slug, name }) => ({
              value: slug,
              label: name,
            })),
          ]}
          size="sm"
          value={
            pending.project === undefined
              ? (current.project ?? "")
              : (pending.project ?? "")
          }
          onChange={(project) => commit({ project: project || null })}
        />
      ) : null}
      {OBSERVATORY_DRILLDOWN_KEYS.filter((key) =>
        observatoryViewOwns(current.view, key),
      ).map((key) => {
        const applied = current[key] ?? "";
        const value =
          drafts[key] ??
          (pending[key] === undefined ? applied : (pending[key] ?? ""));
        const hintId = `observatory-filter-${key}-uncommitted`;

        return (
          <div key={key} className="min-w-0">
            <SearchField
              aria-describedby={value.trim() === applied ? undefined : hintId}
              clearLabel={common("clearSearch")}
              label={textLabels[key]}
              name={key}
              placeholder={labels.all}
              size="sm"
              value={value}
              onChange={(text) => setDraft(key, text)}
              onClear={() => commit({ [key]: null })}
            />
            {value.trim() === applied ? null : (
              <span
                className="font-mono text-[10px] text-mute"
                data-testid={hintId}
                id={hintId}
              >
                {labels.uncommitted}
              </span>
            )}
          </div>
        );
      })}
      {current.period.clamped ? (
        <p className="m-0 self-center font-mono text-[10.5px] text-amber">
          {labels.period.clamped}
        </p>
      ) : null}
    </FilterBar>
  );
}
