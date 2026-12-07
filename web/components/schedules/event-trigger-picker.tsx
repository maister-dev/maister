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
  eventCatalogMessageKey,
  filterCatalogByAllowedKinds,
  relevantFilterAxesForKinds,
  suggestedCausesForKinds,
  type EventCategoryId,
} from "@/lib/domain-events/event-catalog";

const CHIP_FOCUS_CLASS =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber/35";

const KNOWN_CAUSE_KEYS = new Set<string>([
  "budget_breach",
  "budget_exceeded",
  "rework_exhausted",
  "max_duration",
  "result_invalid",
  "prompt_failed",
  "session_crashed",
  "stream_lost",
  "worktree_gone",
  "owner_poisoned",
  "user",
  "stop",
  "discard",
  "budget_abandoned",
  "graph_completed",
  "agent_exit",
  "operator_stop",
  "classified_failure_review",
  "node_interrupt",
  "hook_trip",
]);

function FilterToggleChip({
  active,
  ariaLabel,
  disabled,
  label,
  testId,
  onClick,
}: {
  active: boolean;
  ariaLabel?: string;
  disabled: boolean;
  label: string;
  testId?: string;
  onClick: () => void;
}): ReactElement {
  return (
    <Button
      aria-label={ariaLabel}
      aria-pressed={active}
      className={clsx(
        "h-auto min-h-0 rounded-md px-2 py-1 font-mono text-[10.5px] font-normal",
        CHIP_FOCUS_CLASS,
        active
          ? "border-amber-line bg-amber-soft text-amber"
          : "border-line bg-paper text-ink-2 hover:border-amber",
      )}
      data-testid={testId}
      disabled={disabled}
      size="sm"
      type="button"
      variant="secondary"
      onClick={onClick}
    >
      {label}
    </Button>
  );
}

const MAX_CUSTOM_FILTER_TOKENS = 32;
const MAX_FILTER_TOKEN_LENGTH = 128;

function TokenAxisInput({
  ariaLabel,
  placeholder,
  addLabel,
  currentCount,
  disabled = false,
  limitReachedMessage,
  uncommittedHint,
  value,
  onChange,
  onAdd,
}: {
  ariaLabel: string;
  placeholder: string;
  addLabel: string;
  currentCount: number;
  disabled?: boolean;
  limitReachedMessage: string;
  uncommittedHint: string;
  value: string;
  onChange: (next: string) => void;
  onAdd: (token: string) => void;
}): ReactElement {
  const limitReached = currentCount >= MAX_CUSTOM_FILTER_TOKENS;
  const isDisabled = disabled || limitReached;
  const commit = (): void => {
    const trimmed = value.trim();

    if (!trimmed || isDisabled) return;
    onAdd(trimmed);
    onChange("");
  };

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1.5">
        <TextField
          aria-label={ariaLabel}
          className="flex-1"
          disabled={isDisabled}
          maxLength={MAX_FILTER_TOKEN_LENGTH}
          placeholder={placeholder}
          size="sm"
          value={value}
          onChange={onChange}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commit();
            }
          }}
        />
        <Button
          isDisabled={isDisabled || value.trim().length === 0}
          size="sm"
          variant="secondary"
          onClick={commit}
        >
          {addLabel}
        </Button>
      </div>
      {limitReached ? (
        <span className="font-mono text-[10px] text-attention" role="status">
          {limitReachedMessage}
        </span>
      ) : value.trim().length > 0 ? (
        <span className="font-mono text-[10px] text-mute" role="status">
          {uncommittedHint}
        </span>
      ) : null}
    </div>
  );
}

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
      const msgKey = eventCatalogMessageKey(entry.kind);
      const title = t(`events.catalog.${msgKey}.title`).toLowerCase();
      const desc = t(`events.catalog.${msgKey}.description`).toLowerCase();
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
    const nextFilters = normalizeAgentEventFilters(recommendedFilters);

    onEventsChange([...recommendedEvents]);
    onFiltersChange?.(nextFilters);
    if (countActiveEventFilters(nextFilters) > 0) {
      setFiltersOpen(true);
    }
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
                  {isUnknown
                    ? kind
                    : t(`events.catalog.${eventCatalogMessageKey(kind)}.title`)}
                </span>
                {!isInert ? (
                  <Button
                    isIconOnly
                    aria-label={t("events.removeEventAria", { event: kind })}
                    className={clsx(
                      "ml-0.5 h-4 min-h-0 w-4 min-w-0 rounded-full p-0 text-current hover:opacity-75",
                      CHIP_FOCUS_CLASS,
                    )}
                    data-testid={`event-remove-chip-${kind}`}
                    size="sm"
                    type="button"
                    variant="ghost"
                    onClick={() => toggleEvent(kind)}
                  >
                    <XMarkIcon aria-hidden="true" className="h-3 w-3" />
                  </Button>
                ) : null}
              </span>
            );
          })}
        </div>
      ) : (
        <p className="text-[11.5px] text-mute" data-testid="event-none-selected">
          {t("events.noEventsSelected")}
        </p>
      )}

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
              <Button
                key={bundle.id}
                aria-pressed={allSelected}
                className={clsx(
                  "h-auto min-h-0 rounded-md px-2 py-1 font-mono text-[10.5px] font-normal",
                  CHIP_FOCUS_CLASS,
                  allSelected
                    ? "border-amber-line bg-amber-soft text-amber"
                    : "border-line bg-ivory text-ink-2 hover:border-amber",
                )}
                data-testid={`event-bundle-${bundle.id}`}
                disabled={isInert}
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => toggleBundle(bundle.id, bundle.kinds)}
              >
                {t(`events.bundles.${bundle.id}`)}
              </Button>
            );
          })}
        </div>
      ) : null}

      {!readOnly ? (
        <SearchField
          aria-label={t("events.searchPlaceholder")}
          clearLabel={t("events.clearSearch")}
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
        {filteredByCategory.length === 0 ? (
          <p
            className="py-4 text-center font-mono text-[11.5px] text-mute"
            data-testid="event-search-empty"
          >
            {t("events.noMatches")}
          </p>
        ) : (
          filteredByCategory.map(({ category, entries }) => (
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
                    <Button
                      key={entry.kind}
                      aria-pressed={selected}
                      className={clsx(
                        "h-auto min-h-0 w-full flex-col items-start justify-start gap-0.5 whitespace-normal rounded-lg px-2.5 py-2 text-left font-normal",
                        CHIP_FOCUS_CLASS,
                        selected
                          ? "border-amber-line bg-amber-soft"
                          : "border-line bg-ivory hover:border-amber",
                      )}
                      data-testid={`event-option-${entry.kind}`}
                      disabled={isInert}
                      size="sm"
                      type="button"
                      variant="secondary"
                      onClick={() => toggleEvent(entry.kind)}
                    >
                      <div className="flex w-full flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                        <span
                          className={clsx(
                            "min-w-0 break-words text-[12px] font-medium",
                            selected ? "text-amber" : "text-ink",
                          )}
                        >
                          {t(
                            `events.catalog.${eventCatalogMessageKey(entry.kind)}.title`,
                          )}
                        </span>
                        <code className="max-w-full break-all font-mono text-[10px] text-mute">
                          {entry.kind}
                        </code>
                      </div>
                      <span className="text-[11px] leading-snug text-mute">
                        {t(
                          `events.catalog.${eventCatalogMessageKey(entry.kind)}.description`,
                        )}
                      </span>
                    </Button>
                  );
                })}
              </div>
            </div>
          ))
        )}
      </div>

      {/* Collapsible structured filter editor */}
      {showFilters && onFiltersChange ? (
        <div className="rounded-[10px] border border-line bg-ivory p-2.5">
          <div className="flex items-center justify-between gap-2">
            <Button
              aria-expanded={filtersOpen}
              className={clsx(
                "h-auto min-h-0 gap-1.5 rounded px-1 py-0.5 font-mono text-[11px] font-semibold text-ink-2 hover:text-ink",
                CHIP_FOCUS_CLASS,
              )}
              data-testid="event-filters-toggle"
              size="sm"
              type="button"
              variant="ghost"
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
            </Button>
            {activeFilterCount > 0 && !isInert ? (
              <Button
                className={clsx(
                  "h-auto min-h-0 rounded px-1 py-0.5 font-mono text-[10.5px] font-normal text-mute underline-offset-2 hover:text-ink hover:underline",
                  CHIP_FOCUS_CLASS,
                )}
                data-testid="event-clear-filters"
                size="sm"
                type="button"
                variant="ghost"
                onClick={() => onFiltersChange(undefined)}
              >
                {t("events.clearFilters")}
              </Button>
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
                    {AGENT_EVENT_FILTER_ACTOR_TYPES.map((actor) => (
                      <FilterToggleChip
                        key={actor}
                        active={filters?.actorTypes?.includes(actor) ?? false}
                        disabled={isInert}
                        label={t(`events.actorTypes.${actor}`)}
                        testId={`event-filter-actor-${actor}`}
                        onClick={() =>
                          toggleAxisValue(
                            "actorTypes",
                            actor as AgentEventFilterActorType,
                          )
                        }
                      />
                    ))}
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
                    {AGENT_EVENT_FILTER_RUN_KINDS.map((rk) => (
                      <FilterToggleChip
                        key={rk}
                        active={filters?.runKinds?.includes(rk) ?? false}
                        disabled={isInert}
                        label={t(`events.runKinds.${rk}`)}
                        testId={`event-filter-runkind-${rk}`}
                        onClick={() =>
                          toggleAxisValue(
                            "runKinds",
                            rk as AgentEventFilterRunKind,
                          )
                        }
                      />
                    ))}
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
                    {AGENT_EVENT_FILTER_TASK_STATUSES.map((st) => (
                      <FilterToggleChip
                        key={st}
                        active={filters?.taskStatuses?.includes(st) ?? false}
                        disabled={isInert}
                        label={t(`events.taskStatuses.${st}`)}
                        testId={`event-filter-status-${st}`}
                        onClick={() =>
                          toggleAxisValue(
                            "taskStatuses",
                            st as AgentEventFilterTaskStatus,
                          )
                        }
                      />
                    ))}
                  </div>
                </div>
              ) : null}

              {/* Flow IDs */}
              {(relevantAxes.includes("flowIds") ||
                Boolean(filters?.flowIds?.length)) &&
              (!isInert ||
                availableFlows.length > 0 ||
                Boolean(filters?.flowIds?.length)) ? (
                <div className="flex flex-col gap-1.5">
                  <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-mute">
                    {t("events.axes.flowIds")}
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {availableFlows.map((flow) => (
                      <FilterToggleChip
                        key={flow.id}
                        active={filters?.flowIds?.includes(flow.id) ?? false}
                        disabled={isInert}
                        label={flow.label}
                        testId={`event-filter-flow-${flow.id}`}
                        onClick={() => toggleAxisValue("flowIds", flow.id)}
                      />
                    ))}
                    {(filters?.flowIds ?? [])
                      .filter((id) => !availableFlows.some((f) => f.id === id))
                      .map((id) => (
                        <span
                          key={id}
                          className="inline-flex items-center gap-1 rounded-md border border-amber-line bg-amber-soft px-2 py-1 font-mono text-[10.5px] text-amber"
                        >
                          <span>{id}</span>
                          {!isInert ? (
                            <Button
                              isIconOnly
                              aria-label={t("events.removeEventAria", {
                                event: id,
                              })}
                              className={clsx(
                                "h-4 min-h-0 w-4 min-w-0 rounded-full p-0 text-current hover:opacity-75",
                                CHIP_FOCUS_CLASS,
                              )}
                              size="sm"
                              type="button"
                              variant="ghost"
                              onClick={() => toggleAxisValue("flowIds", id)}
                            >
                              <XMarkIcon
                                aria-hidden="true"
                                className="h-3 w-3"
                              />
                            </Button>
                          ) : null}
                        </span>
                      ))}
                  </div>
                  {!readOnly ? (
                    <TokenAxisInput
                      addLabel={t("events.addToken")}
                      ariaLabel={t("events.axes.flowIds")}
                      currentCount={(filters?.flowIds ?? []).length}
                      disabled={disabled}
                      limitReachedMessage={t("events.tokenLimitReached", {
                        max: MAX_CUSTOM_FILTER_TOKENS,
                      })}
                      placeholder={t("events.customFlowPlaceholder")}
                      uncommittedHint={t("events.uncommittedTokenHint")}
                      value={customFlowDraft}
                      onAdd={(trimmed) =>
                        updateFilterAxis("flowIds", [
                          ...(filters?.flowIds ?? []),
                          trimmed,
                        ])
                      }
                      onChange={setCustomFlowDraft}
                    />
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
                    ].map((cause) => (
                      <FilterToggleChip
                        key={cause}
                        active={filters?.causes?.includes(cause) ?? false}
                        disabled={isInert}
                        label={
                          KNOWN_CAUSE_KEYS.has(cause)
                            ? t(`events.causes.${cause}`)
                            : cause
                        }
                        testId={`event-filter-cause-${cause}`}
                        onClick={() => toggleAxisValue("causes", cause)}
                      />
                    ))}
                  </div>
                  {!readOnly ? (
                    <TokenAxisInput
                      addLabel={t("events.addToken")}
                      ariaLabel={t("events.axes.causes")}
                      currentCount={(filters?.causes ?? []).length}
                      disabled={disabled}
                      limitReachedMessage={t("events.tokenLimitReached", {
                        max: MAX_CUSTOM_FILTER_TOKENS,
                      })}
                      placeholder={t("events.customCausePlaceholder")}
                      uncommittedHint={t("events.uncommittedTokenHint")}
                      value={customCauseDraft}
                      onAdd={(trimmed) =>
                        updateFilterAxis("causes", [
                          ...(filters?.causes ?? []),
                          trimmed,
                        ])
                      }
                      onChange={setCustomCauseDraft}
                    />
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
