"use client";

import type { ReactElement } from "react";
import type { DomainEventKind } from "@/lib/domain-events/taxonomy";

import {
  ArrowPathIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ExclamationTriangleIcon,
  FunnelIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import clsx from "clsx";
import { useMemo, useState } from "react";
import { useTranslations } from "next-intl";

import { scheduleUiDebug } from "@/components/schedules/schedule-ui-debug";
import { Button } from "@/components/ui/button";
import { StatusChip } from "@/components/ui/status-chip";
import { SearchField, TextField } from "@/components/ui/text-field";
import {
  AGENT_EVENT_FILTER_ACTOR_TYPES,
  AGENT_EVENT_FILTER_RUN_KINDS,
  AGENT_EVENT_FILTER_TASK_STATUSES,
  areAgentEventFiltersEqual,
  countActiveEventFilters,
  normalizeAgentEventFilters,
  type AgentEventFilterActorType,
  type AgentEventFilterRunKind,
  type AgentEventFilterTaskStatus,
  type AgentEventMatchFilters,
} from "@/lib/agents/event-match";
import {
  AGENT_EVENT_BUNDLES,
  AGENT_EVENT_CATEGORIES,
  filterCatalogByAllowedKinds,
  relevantFilterAxesForKinds,
  suggestedCausesForKinds,
  type EventCategoryId,
} from "@/lib/domain-events/event-catalog";

export interface EventFlowChoice {
  id: string;
  label: string;
}

export interface EventTriggerPickerProps {
  selectedEvents: readonly string[];
  filters?: AgentEventMatchFilters | null;
  onEventsChange: (events: string[]) => void;
  onFiltersChange?: (filters: AgentEventMatchFilters | undefined) => void;
  allowedKinds?: readonly DomainEventKind[];
  recommendedEvents?: readonly string[] | null;
  recommendedFilters?: AgentEventMatchFilters | null;
  availableFlows?: readonly EventFlowChoice[];
  showFilters?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  className?: string;
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  const sa = [...new Set(a)].sort();
  const sb = [...new Set(b)].sort();

  return sa.length === sb.length && sa.every((v, i) => v === sb[i]);
}

export function EventTriggerPicker({
  selectedEvents,
  filters,
  onEventsChange,
  onFiltersChange,
  allowedKinds,
  recommendedEvents = null,
  recommendedFilters = null,
  availableFlows = [],
  showFilters = true,
  disabled = false,
  readOnly = false,
  className,
}: EventTriggerPickerProps): ReactElement {
  const t = useTranslations("scheduleBuilder");
  const isInert = disabled || readOnly;
  const [search, setSearch] = useState("");
  const [filtersOpen, setFiltersOpen] = useState(
    () => countActiveEventFilters(filters) > 0,
  );
  const [customFlowDraft, setCustomFlowDraft] = useState("");
  const [customCauseDraft, setCustomCauseDraft] = useState("");

  const catalog = useMemo(
    () => filterCatalogByAllowedKinds(allowedKinds),
    [allowedKinds],
  );
  const allowedSet = useMemo(
    () => new Set<string>(catalog.map((e) => e.kind)),
    [catalog],
  );
  const unknownSelected = useMemo(
    () => selectedEvents.filter((k) => !allowedSet.has(k)),
    [selectedEvents, allowedSet],
  );

  const visibleBundles = useMemo(
    () =>
      AGENT_EVENT_BUNDLES.map((bundle) => ({
        ...bundle,
        kinds: bundle.kinds.filter((k) => allowedSet.has(k)),
      })).filter((b) => b.kinds.length > 0),
    [allowedSet],
  );

  const filteredByCategory = useMemo(() => {
    const q = search.trim().toLowerCase();
    const groups = new Map<EventCategoryId, (typeof catalog)[number][]>();

    for (const cat of AGENT_EVENT_CATEGORIES) {
      groups.set(cat, []);
    }

    for (const entry of catalog) {
      const title = t(`events.catalog.${entry.kind}.title`).toLowerCase();
      const desc = t(`events.catalog.${entry.kind}.description`).toLowerCase();
      const matches =
        q.length === 0 ||
        entry.kind.toLowerCase().includes(q) ||
        title.includes(q) ||
        desc.includes(q);

      if (matches) {
        groups.get(entry.category)?.push(entry);
      }
    }

    return AGENT_EVENT_CATEGORIES.map((cat) => ({
      category: cat,
      entries: groups.get(cat) ?? [],
    })).filter((g) => g.entries.length > 0);
  }, [catalog, search, t]);

  const activeFilterCount = countActiveEventFilters(filters);
  const relevantAxes = useMemo(
    () => relevantFilterAxesForKinds(selectedEvents),
    [selectedEvents],
  );
  const suggestedCauses = useMemo(
    () => suggestedCausesForKinds(selectedEvents),
    [selectedEvents],
  );

  const matchesRecommended = Boolean(
    recommendedEvents &&
    recommendedEvents.length > 0 &&
    sameStringSet(selectedEvents, recommendedEvents) &&
    areAgentEventFiltersEqual(filters, recommendedFilters),
  );

  const toggleEvent = (kind: string): void => {
    if (isInert) return;
    const exists = selectedEvents.includes(kind);
    const next = exists
      ? selectedEvents.filter((k) => k !== kind)
      : [...selectedEvents, kind];

    scheduleUiDebug("event-picker", "toggleEvent", {
      kind,
      selected: !exists,
      count: next.length,
    });
    onEventsChange(next);
  };

  const toggleBundle = (
    bundleId: string,
    bundleKinds: readonly string[],
  ): void => {
    if (isInert) return;
    const allPresent = bundleKinds.every((k) => selectedEvents.includes(k));
    const next = allPresent
      ? selectedEvents.filter((k) => !bundleKinds.includes(k))
      : [...new Set([...selectedEvents, ...bundleKinds])];

    scheduleUiDebug("event-picker", "bundleClick", {
      bundleId,
      added: !allPresent,
    });
    onEventsChange(next);
  };

  const handleRestoreRecommended = (): void => {
    if (isInert || !recommendedEvents) return;
    scheduleUiDebug("event-picker", "restoreRecommended", {
      count: recommendedEvents.length,
    });
    onEventsChange([...recommendedEvents]);
    onFiltersChange?.(normalizeAgentEventFilters(recommendedFilters));
  };

  const updateFilterAxis = <K extends keyof AgentEventMatchFilters>(
    axis: K,
    nextValues: NonNullable<AgentEventMatchFilters[K]>,
  ): void => {
    if (isInert || !onFiltersChange) return;
    const next = normalizeAgentEventFilters({
      ...(filters ?? {}),
      [axis]: nextValues,
    });

    scheduleUiDebug("event-picker", "filterUpdate", {
      axis,
      activeAxes: countActiveEventFilters(next),
    });
    onFiltersChange(next);
  };

  const toggleAxisValue = <K extends keyof AgentEventMatchFilters>(
    axis: K,
    value: NonNullable<AgentEventMatchFilters[K]>[number],
  ): void => {
    const current = (filters?.[axis] ?? []) as Array<typeof value>;
    const exists = current.includes(value);
    const nextValues = exists
      ? current.filter((v) => v !== value)
      : [...current, value];

    updateFilterAxis(
      axis,
      nextValues as NonNullable<AgentEventMatchFilters[K]>,
    );
  };

  return (
    <div
      className={clsx("flex flex-col gap-3", className)}
      data-testid="event-trigger-picker"
    >
      {/* Top bar: selected count + recommended badge/restore */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <StatusChip
            size="sm"
            tone={selectedEvents.length > 0 ? "neutral" : "attention"}
          >
            {t("events.selectedCount", { count: selectedEvents.length })}
          </StatusChip>
          {matchesRecommended ? (
            <StatusChip
              data-testid="event-recommended-badge"
              size="sm"
              tone="good"
            >
              {t("events.packageRecommended")}
            </StatusChip>
          ) : null}
        </div>
        {recommendedEvents &&
        recommendedEvents.length > 0 &&
        !matchesRecommended &&
        !isInert ? (
          <Button
            data-testid="event-restore-recommended"
            size="sm"
            variant="secondary"
            onClick={handleRestoreRecommended}
          >
            <ArrowPathIcon aria-hidden="true" className="h-3.5 w-3.5" />
            {t("events.restoreRecommended")}
          </Button>
        ) : null}
      </div>

      {/* Lenient warning for unexpected legacy tokens */}
      {unknownSelected.length > 0 ? (
        <div
          className="flex items-start gap-2 rounded-lg border border-attention bg-attention-soft px-3 py-2 text-[11.5px] text-attention"
          data-testid="event-unknown-warning"
          role="alert"
        >
          <ExclamationTriangleIcon
            aria-hidden="true"
            className="mt-0.5 h-4 w-4 shrink-0"
          />
          <span>
            {t("events.unknownTokensWarning", {
              tokens: unknownSelected.join(", "),
            })}
          </span>
        </div>
      ) : null}

      {/* Selected chips bar */}
      {selectedEvents.length > 0 ? (
        <div
          className="flex flex-wrap gap-1.5"
          data-testid="event-selected-chips"
        >
          {selectedEvents.map((kind) => {
            const isUnknown = !allowedSet.has(kind);

            return (
              <span
                key={kind}
                className={clsx(
                  "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-mono text-[10.5px]",
                  isUnknown
                    ? "border-attention bg-attention-soft text-attention"
                    : "border-amber-line bg-amber-soft text-amber",
                )}
              >
                <span>
                  {isUnknown ? kind : t(`events.catalog.${kind}.title`)}
                </span>
                {!isInert ? (
                  <button
                    aria-label={kind}
                    className="ml-0.5 rounded-full hover:opacity-75"
                    type="button"
                    onClick={() => toggleEvent(kind)}
                  >
                    <XMarkIcon aria-hidden="true" className="h-3 w-3" />
                  </button>
                ) : null}
              </span>
            );
          })}
        </div>
      ) : null}

      {/* Quick bundles + Search */}
      {visibleBundles.length > 0 && !readOnly ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-mute">
            {t("events.bundlesLabel")}
          </span>
          {visibleBundles.map((bundle) => {
            const allSelected = bundle.kinds.every((k) =>
              selectedEvents.includes(k),
            );

            return (
              <button
                key={bundle.id}
                aria-pressed={allSelected}
                className={clsx(
                  "rounded-md border px-2 py-1 font-mono text-[10.5px] transition-colors disabled:opacity-50",
                  allSelected
                    ? "border-amber-line bg-amber-soft text-amber"
                    : "border-line bg-ivory text-ink-2 hover:border-amber",
                )}
                data-testid={`event-bundle-${bundle.id}`}
                disabled={isInert}
                type="button"
                onClick={() => toggleBundle(bundle.id, bundle.kinds)}
              >
                {t(`events.bundles.${bundle.id}`)}
              </button>
            );
          })}
        </div>
      ) : null}

      {!readOnly ? (
        <SearchField
          aria-label={t("events.searchPlaceholder")}
          disabled={disabled}
          placeholder={t("events.searchPlaceholder")}
          size="sm"
          testId="event-search-input"
          value={search}
          onChange={setSearch}
        />
      ) : null}

      {/* Grouped event categories */}
      <div className="flex max-h-72 flex-col gap-3 overflow-y-auto rounded-[10px] border border-line bg-paper p-3">
        {filteredByCategory.map(({ category, entries }) => (
          <div
            key={category}
            className="flex flex-col gap-1.5"
            data-testid={`event-category-${category}`}
          >
            <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-mute">
              {t(`events.categories.${category}`)}
            </span>
            <div className="grid gap-1.5 sm:grid-cols-2">
              {entries.map((entry) => {
                const selected = selectedEvents.includes(entry.kind);

                return (
                  <button
                    key={entry.kind}
                    aria-pressed={selected}
                    className={clsx(
                      "flex flex-col items-start gap-0.5 rounded-lg border px-2.5 py-2 text-left transition-colors disabled:opacity-60",
                      selected
                        ? "border-amber-line bg-amber-soft"
                        : "border-line bg-ivory hover:border-amber",
                    )}
                    data-testid={`event-option-${entry.kind}`}
                    disabled={isInert}
                    type="button"
                    onClick={() => toggleEvent(entry.kind)}
                  >
                    <div className="flex w-full items-center justify-between gap-2">
                      <span
                        className={clsx(
                          "text-[12px] font-medium",
                          selected ? "text-amber" : "text-ink",
                        )}
                      >
                        {t(`events.catalog.${entry.kind}.title`)}
                      </span>
                      <code className="shrink-0 font-mono text-[10px] text-mute">
                        {entry.kind}
                      </code>
                    </div>
                    <span className="text-[11px] leading-snug text-mute">
                      {t(`events.catalog.${entry.kind}.description`)}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      {/* Collapsible structured filter editor */}
      {showFilters && onFiltersChange ? (
        <div className="rounded-[10px] border border-line bg-ivory p-2.5">
          <div className="flex items-center justify-between gap-2">
            <button
              aria-expanded={filtersOpen}
              className="flex items-center gap-1.5 font-mono text-[11px] font-semibold text-ink-2 transition-colors hover:text-ink"
              data-testid="event-filters-toggle"
              type="button"
              onClick={() => setFiltersOpen((open) => !open)}
            >
              {filtersOpen ? (
                <ChevronDownIcon aria-hidden="true" className="h-3.5 w-3.5" />
              ) : (
                <ChevronRightIcon aria-hidden="true" className="h-3.5 w-3.5" />
              )}
              <FunnelIcon aria-hidden="true" className="h-3.5 w-3.5" />
              <span>{t("events.filtersToggle")}</span>
              {activeFilterCount > 0 ? (
                <StatusChip size="sm" tone="info">
                  {t("events.filtersCount", { count: activeFilterCount })}
                </StatusChip>
              ) : null}
            </button>
            {activeFilterCount > 0 && !isInert ? (
              <button
                className="font-mono text-[10.5px] text-mute underline-offset-2 hover:text-ink hover:underline"
                data-testid="event-clear-filters"
                type="button"
                onClick={() => onFiltersChange(undefined)}
              >
                {t("events.clearFilters")}
              </button>
            ) : null}
          </div>

          {filtersOpen ? (
            <div
              className="mt-2.5 flex flex-col gap-3 border-t border-line pt-2.5"
              data-testid="event-filters-panel"
            >
              <p className="text-[11px] text-mute">{t("events.filtersHint")}</p>

              {/* Actor types */}
              {relevantAxes.length === 0 ||
              relevantAxes.includes("actorTypes") ||
              Boolean(filters?.actorTypes?.length) ? (
                <div className="flex flex-col gap-1">
                  <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-mute">
                    {t("events.axes.actorTypes")}
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {AGENT_EVENT_FILTER_ACTOR_TYPES.map((actor) => {
                      const active =
                        filters?.actorTypes?.includes(actor) ?? false;

                      return (
                        <button
                          key={actor}
                          aria-pressed={active}
                          className={clsx(
                            "rounded-md border px-2 py-1 font-mono text-[10.5px] transition-colors disabled:opacity-50",
                            active
                              ? "border-amber-line bg-amber-soft text-amber"
                              : "border-line bg-paper text-ink-2 hover:border-amber",
                          )}
                          data-testid={`event-filter-actor-${actor}`}
                          disabled={isInert}
                          type="button"
                          onClick={() =>
                            toggleAxisValue(
                              "actorTypes",
                              actor as AgentEventFilterActorType,
                            )
                          }
                        >
                          {t(`events.actorTypes.${actor}`)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              {/* Run kinds */}
              {relevantAxes.includes("runKinds") ||
              Boolean(filters?.runKinds?.length) ? (
                <div className="flex flex-col gap-1">
                  <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-mute">
                    {t("events.axes.runKinds")}
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {AGENT_EVENT_FILTER_RUN_KINDS.map((rk) => {
                      const active = filters?.runKinds?.includes(rk) ?? false;

                      return (
                        <button
                          key={rk}
                          aria-pressed={active}
                          className={clsx(
                            "rounded-md border px-2 py-1 font-mono text-[10.5px] transition-colors disabled:opacity-50",
                            active
                              ? "border-amber-line bg-amber-soft text-amber"
                              : "border-line bg-paper text-ink-2 hover:border-amber",
                          )}
                          data-testid={`event-filter-runkind-${rk}`}
                          disabled={isInert}
                          type="button"
                          onClick={() =>
                            toggleAxisValue(
                              "runKinds",
                              rk as AgentEventFilterRunKind,
                            )
                          }
                        >
                          {t(`events.runKinds.${rk}`)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              {/* Task statuses */}
              {relevantAxes.includes("taskStatuses") ||
              Boolean(filters?.taskStatuses?.length) ? (
                <div className="flex flex-col gap-1">
                  <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-mute">
                    {t("events.axes.taskStatuses")}
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {AGENT_EVENT_FILTER_TASK_STATUSES.map((st) => {
                      const active =
                        filters?.taskStatuses?.includes(st) ?? false;

                      return (
                        <button
                          key={st}
                          aria-pressed={active}
                          className={clsx(
                            "rounded-md border px-2 py-1 font-mono text-[10.5px] transition-colors disabled:opacity-50",
                            active
                              ? "border-amber-line bg-amber-soft text-amber"
                              : "border-line bg-paper text-ink-2 hover:border-amber",
                          )}
                          data-testid={`event-filter-status-${st}`}
                          disabled={isInert}
                          type="button"
                          onClick={() =>
                            toggleAxisValue(
                              "taskStatuses",
                              st as AgentEventFilterTaskStatus,
                            )
                          }
                        >
                          {t(`events.taskStatuses.${st}`)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              {/* Flow IDs */}
              {relevantAxes.includes("flowIds") ||
              Boolean(filters?.flowIds?.length) ? (
                <div className="flex flex-col gap-1.5">
                  <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-mute">
                    {t("events.axes.flowIds")}
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {availableFlows.map((flow) => {
                      const active =
                        filters?.flowIds?.includes(flow.id) ?? false;

                      return (
                        <button
                          key={flow.id}
                          aria-pressed={active}
                          className={clsx(
                            "rounded-md border px-2 py-1 font-mono text-[10.5px] transition-colors disabled:opacity-50",
                            active
                              ? "border-amber-line bg-amber-soft text-amber"
                              : "border-line bg-paper text-ink-2 hover:border-amber",
                          )}
                          data-testid={`event-filter-flow-${flow.id}`}
                          disabled={isInert}
                          type="button"
                          onClick={() => toggleAxisValue("flowIds", flow.id)}
                        >
                          {flow.label}
                        </button>
                      );
                    })}
                    {(filters?.flowIds ?? [])
                      .filter((id) => !availableFlows.some((f) => f.id === id))
                      .map((id) => (
                        <button
                          key={id}
                          aria-pressed
                          className="rounded-md border border-amber-line bg-amber-soft px-2 py-1 font-mono text-[10.5px] text-amber disabled:opacity-50"
                          disabled={isInert}
                          type="button"
                          onClick={() => toggleAxisValue("flowIds", id)}
                        >
                          {id} ×
                        </button>
                      ))}
                  </div>
                  {!isInert ? (
                    <div className="flex items-center gap-1.5">
                      <TextField
                        aria-label={t("events.axes.flowIds")}
                        className="flex-1"
                        placeholder={t("events.customFlowPlaceholder")}
                        size="sm"
                        value={customFlowDraft}
                        onChange={setCustomFlowDraft}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            const trimmed = customFlowDraft.trim();

                            if (trimmed) {
                              updateFilterAxis("flowIds", [
                                ...(filters?.flowIds ?? []),
                                trimmed,
                              ]);
                              setCustomFlowDraft("");
                            }
                          }
                        }}
                      />
                      <Button
                        isDisabled={customFlowDraft.trim().length === 0}
                        size="sm"
                        variant="secondary"
                        onClick={() => {
                          const trimmed = customFlowDraft.trim();

                          if (!trimmed) return;
                          updateFilterAxis("flowIds", [
                            ...(filters?.flowIds ?? []),
                            trimmed,
                          ]);
                          setCustomFlowDraft("");
                        }}
                      >
                        {t("events.addToken")}
                      </Button>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {/* Causes */}
              {relevantAxes.includes("causes") ||
              Boolean(filters?.causes?.length) ? (
                <div className="flex flex-col gap-1.5">
                  <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-mute">
                    {t("events.axes.causes")}
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {[
                      ...new Set([
                        ...suggestedCauses,
                        ...(filters?.causes ?? []),
                      ]),
                    ].map((cause) => {
                      const active = filters?.causes?.includes(cause) ?? false;

                      return (
                        <button
                          key={cause}
                          aria-pressed={active}
                          className={clsx(
                            "rounded-md border px-2 py-1 font-mono text-[10.5px] transition-colors disabled:opacity-50",
                            active
                              ? "border-amber-line bg-amber-soft text-amber"
                              : "border-line bg-paper text-ink-2 hover:border-amber",
                          )}
                          data-testid={`event-filter-cause-${cause}`}
                          disabled={isInert}
                          type="button"
                          onClick={() => toggleAxisValue("causes", cause)}
                        >
                          {cause}
                        </button>
                      );
                    })}
                  </div>
                  {!isInert ? (
                    <div className="flex items-center gap-1.5">
                      <TextField
                        aria-label={t("events.axes.causes")}
                        className="flex-1"
                        placeholder={t("events.customCausePlaceholder")}
                        size="sm"
                        value={customCauseDraft}
                        onChange={setCustomCauseDraft}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            const trimmed = customCauseDraft.trim();

                            if (trimmed) {
                              updateFilterAxis("causes", [
                                ...(filters?.causes ?? []),
                                trimmed,
                              ]);
                              setCustomCauseDraft("");
                            }
                          }
                        }}
                      />
                      <Button
                        isDisabled={customCauseDraft.trim().length === 0}
                        size="sm"
                        variant="secondary"
                        onClick={() => {
                          const trimmed = customCauseDraft.trim();

                          if (!trimmed) return;
                          updateFilterAxis("causes", [
                            ...(filters?.causes ?? []),
                            trimmed,
                          ]);
                          setCustomCauseDraft("");
                        }}
                      >
                        {t("events.addToken")}
                      </Button>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
