"use client";

import type { ReactElement } from "react";
import type { AgentEventMatchFilters } from "@/lib/agents/event-match";
import type { RunScheduleOverlapPolicy } from "@/lib/db/schema";

import Link from "next/link";
import { useTranslations } from "next-intl";

import {
  formatCronSummary,
  formatDateTimeInTimezone,
  KNOWN_RUN_STATUS_KEYS,
} from "@/components/schedules/cron-summary-text";
import { Button } from "@/components/ui/button";
import { LocalTime } from "@/components/ui/local-time";
import { StatusChip } from "@/components/ui/status-chip";
import { countActiveEventFilters } from "@/lib/agents/event-match";
import {
  eventCatalogMessageKey,
  getEventCatalogEntry,
} from "@/lib/domain-events/event-catalog";

export type AutomationPanelRow = {
  id: string;
  type:
    | "one_time_task_launch"
    | "recurring_task_schedule"
    | "agent_cron"
    | "agent_event";
  name: string;
  target: string;
  trigger: string;
  timezone: string | null;
  overlapPolicy?: RunScheduleOverlapPolicy;
  queueOnePending?: boolean;
  queuedFireAt?: string | null;
  eventFilters?: AgentEventMatchFilters | null;
  nextActionAt: string | null;
  state: string;
  latestOutcome: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  lateByMs: number | null;
  resultingRun: { id: string; status: string } | null;
  detailHref: string;
  updatedAt: string;
};

export type AutomationPanelLabels = {
  all: string;
  agent: string;
  attention: string;
  cancel: string;
  cancelConfirm: string;
  edit: string;
  empty: string;
  error: string;
  errorLabels: Record<string, string>;
  manageAgent: string;
  lateByOne: string;
  lateByOther: string;
  loadMore: string;
  loadingMore: string;
  oneTime: string;
  outcomeLabels: Record<string, string>;
  recurring: string;
  runNow: string;
  stateLabels: Record<string, string>;
  title: string;
  viewRun: string;
  // Legacy optional fields retained for backward compatibility with older fixtures.
  cancelEdit?: string;
  disambiguation?: string;
  earlier?: string;
  later?: string;
  save?: string;
  saving?: string;
  scheduledLocalTime?: string;
  timezone?: string;
};

function isMutableOneTimeLaunch(row: AutomationPanelRow): boolean {
  return (
    row.type === "one_time_task_launch" &&
    (row.state === "Scheduled" || row.state === "RetryWaiting")
  );
}

function localizedValue(
  labels: Record<string, string>,
  value: string | null,
): string | null {
  if (value === null) return null;

  return labels[value] ?? value;
}

function lateMinutes(lateByMs: number): number {
  return Math.max(1, Math.ceil(lateByMs / 60_000));
}

function formatLateBy(input: {
  one: string;
  other: string;
  minutes: number;
}): string {
  const template = input.minutes === 1 ? input.one : input.other;

  return template.replace("__MINUTES__", String(input.minutes));
}

function overlapLabelKey(policy: RunScheduleOverlapPolicy): string {
  switch (policy) {
    case "queue_one":
      return "panel.overlapQueueOne";
    case "start_anyway":
      return "panel.overlapStartAnyway";
    default:
      return "panel.overlapSkip";
  }
}

export function OneTimeAutomationRow({
  row,
  labels,
  canManage,
  canLaunchRun,
  busy,
  onRunNow,
  onEdit,
  onCancel,
}: {
  row: AutomationPanelRow;
  labels: AutomationPanelLabels;
  canManage: boolean;
  canLaunchRun: boolean;
  busy: boolean;
  onRunNow: () => void;
  onEdit: () => void;
  onCancel: () => void;
}): ReactElement {
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 py-3">
      <div className="min-w-0">
        <p className="truncate text-sm font-semibold text-ink">{row.name}</p>
        <p className="font-mono text-[11px] text-mute">
          {row.target} · {row.trigger}
          {row.timezone ? ` · ${row.timezone}` : ""}
        </p>
        <p className="font-mono text-[10px] text-mute">
          {localizedValue(labels.stateLabels, row.state)}
          {row.latestOutcome
            ? ` · ${localizedValue(labels.outcomeLabels, row.latestOutcome)}`
            : ""}
          {row.errorCode
            ? ` · ${localizedValue(labels.errorLabels, row.errorCode)}`
            : row.errorMessage
              ? ` · ${labels.attention}`
              : ""}
        </p>
        {row.lateByMs !== null && row.lateByMs > 0 ? (
          <p className="font-mono text-[10px] text-attention">
            {formatLateBy({
              one: labels.lateByOne,
              other: labels.lateByOther,
              minutes: lateMinutes(row.lateByMs),
            })}
          </p>
        ) : null}
      </div>
      <div className="flex items-center gap-2">
        {isMutableOneTimeLaunch(row) && canManage && canLaunchRun ? (
          <>
            <Button
              aria-label={`${labels.runNow} · ${row.name}`}
              disabled={busy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={onRunNow}
            >
              {labels.runNow}
            </Button>
            <Button
              aria-label={`${labels.edit} · ${row.name}`}
              disabled={busy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={onEdit}
            >
              {labels.edit}
            </Button>
            <Button
              aria-label={`${labels.cancel} · ${row.name}`}
              disabled={busy}
              size="sm"
              type="button"
              variant="danger-soft"
              onClick={onCancel}
            >
              {labels.cancel}
            </Button>
          </>
        ) : null}
        {row.resultingRun ? (
          <Link
            aria-label={`${labels.viewRun} · ${row.name}`}
            className="font-mono text-[10px] font-bold uppercase text-amber hover:underline"
            href={`/runs/${encodeURIComponent(row.resultingRun.id)}`}
          >
            {labels.viewRun}
          </Link>
        ) : null}
      </div>
    </li>
  );
}

export function RecurringAutomationRow({
  row,
  labels,
  locale,
  canManage,
  busy,
  onToggleEnabled,
  onTriggerNow,
  onEdit,
}: {
  row: AutomationPanelRow;
  labels: AutomationPanelLabels;
  locale: string;
  canManage: boolean;
  busy: boolean;
  onToggleEnabled: () => void;
  onTriggerNow: () => void;
  onEdit: () => void;
}): ReactElement {
  const tBuilder = useTranslations("scheduleBuilder");
  const isEnabled = row.state === "Enabled";
  const cronSummary = formatCronSummary(row.trigger, (k, v) => tBuilder(k, v));
  const nextFireLabel = row.timezone
    ? formatDateTimeInTimezone(row.nextActionAt, row.timezone, locale)
    : null;
  const runStatusLabel =
    row.resultingRun && KNOWN_RUN_STATUS_KEYS.has(row.resultingRun.status)
      ? tBuilder(`panel.runStatuses.${row.resultingRun.status}`)
      : row.resultingRun?.status;
  const recurringErrorText = row.errorCode
    ? localizedValue(labels.errorLabels, row.errorCode)
    : row.errorMessage
      ? labels.attention
      : null;

  return (
    <li className="flex flex-wrap items-center justify-between gap-3 py-3">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <p className="truncate text-sm font-semibold text-ink">{row.name}</p>
          <StatusChip size="sm" tone={isEnabled ? "good" : "muted"}>
            {localizedValue(labels.stateLabels, row.state)}
          </StatusChip>
          {row.overlapPolicy ? (
            <StatusChip size="sm" tone="muted">
              {tBuilder(overlapLabelKey(row.overlapPolicy))}
            </StatusChip>
          ) : null}
          {row.queueOnePending ? (
            <StatusChip size="sm" tone="attention">
              {tBuilder("panel.queuedCatchUp")}
            </StatusChip>
          ) : null}
        </div>

        <p className="text-[12px] text-ink-2">
          {row.target} ·{" "}
          <span className="font-medium text-ink">{cronSummary}</span>{" "}
          <code className="rounded border border-line bg-ivory px-1 py-0.5 font-mono text-[10.5px] text-ink-2">
            {row.trigger}
          </code>
          {row.timezone ? (
            <span className="font-mono text-[10.5px] text-mute">
              {" "}
              · {row.timezone}
            </span>
          ) : null}
        </p>

        <p
          suppressHydrationWarning
          className="font-mono text-[10.5px] text-mute"
        >
          {nextFireLabel ? (
            `${tBuilder("panel.nextFirePrefix")} ${nextFireLabel}`
          ) : row.nextActionAt ? (
            <>
              {tBuilder("panel.nextFirePrefix")}{" "}
              <LocalTime iso={row.nextActionAt} />
            </>
          ) : (
            "—"
          )}
          {row.latestOutcome
            ? ` · ${localizedValue(labels.outcomeLabels, row.latestOutcome)}`
            : ""}
          {runStatusLabel ? ` · ${runStatusLabel}` : ""}
        </p>

        {recurringErrorText ? (
          <p
            className="max-w-[420px] truncate font-mono text-[10.5px] text-danger"
            title={recurringErrorText}
          >
            {recurringErrorText}
          </p>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {canManage ? (
          <>
            <Button
              aria-label={`${isEnabled ? tBuilder("panel.pause") : tBuilder("panel.resume")} · ${row.name}`}
              disabled={busy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={onToggleEnabled}
            >
              {isEnabled ? tBuilder("panel.pause") : tBuilder("panel.resume")}
            </Button>
            <Button
              aria-label={`${tBuilder("panel.triggerNow")} · ${row.name}`}
              disabled={busy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={onTriggerNow}
            >
              {tBuilder("panel.triggerNow")}
            </Button>
            <Button
              aria-label={`${labels.edit} · ${row.name}`}
              disabled={busy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={onEdit}
            >
              {labels.edit}
            </Button>
          </>
        ) : null}
        {row.resultingRun ? (
          <Link
            aria-label={`${labels.viewRun} · ${row.name}`}
            className="font-mono text-[10px] font-bold uppercase text-amber hover:underline"
            href={`/runs/${encodeURIComponent(row.resultingRun.id)}`}
          >
            {labels.viewRun}
          </Link>
        ) : null}
      </div>
    </li>
  );
}

export function AgentAutomationRow({
  row,
  labels,
  locale,
  slug,
}: {
  row: AutomationPanelRow;
  labels: AutomationPanelLabels;
  locale: string;
  slug: string;
}): ReactElement {
  const tBuilder = useTranslations("scheduleBuilder");
  const isCron = row.type === "agent_cron";
  const cronSummary = isCron
    ? formatCronSummary(row.trigger, (k, v) => tBuilder(k, v))
    : null;
  const eventKinds = !isCron
    ? row.trigger
        .split(",")
        .map((token) => token.trim())
        .filter(Boolean)
    : [];
  const activeFilterCount = !isCron
    ? countActiveEventFilters(row.eventFilters)
    : 0;
  const nextFireLabel = row.timezone
    ? formatDateTimeInTimezone(row.nextActionAt, row.timezone, locale)
    : null;
  const hasLocalNextFire = !row.timezone && Boolean(row.nextActionAt);
  const metaParts: string[] = [];

  if (nextFireLabel) {
    metaParts.push(`${tBuilder("panel.nextFirePrefix")} ${nextFireLabel}`);
  }
  if (row.latestOutcome) {
    metaParts.push(
      localizedValue(labels.outcomeLabels, row.latestOutcome) ??
        row.latestOutcome,
    );
  }
  const agentRefusalText =
    !row.resultingRun && row.errorCode
      ? labels.errorLabels[row.errorCode] ?? labels.attention
      : !row.resultingRun && row.errorMessage
        ? labels.attention
        : null;
  if (row.errorCode && row.resultingRun) {
    metaParts.push(labels.errorLabels[row.errorCode] ?? labels.attention);
  } else if (row.errorMessage && row.resultingRun) {
    metaParts.push(labels.attention);
  }

  return (
    <li className="flex flex-wrap items-center justify-between gap-3 py-3">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <p className="truncate text-sm font-semibold text-ink">{row.name}</p>
          <StatusChip
            size="sm"
            tone={row.state === "Enabled" ? "good" : "muted"}
          >
            {localizedValue(labels.stateLabels, row.state)}
          </StatusChip>
          {activeFilterCount > 0 ? (
            <StatusChip size="sm" tone="neutral">
              {tBuilder("panel.filtersBadge", { count: activeFilterCount })}
            </StatusChip>
          ) : null}
        </div>

        {isCron ? (
          <p className="text-[12px] text-ink-2">
            <span className="font-medium text-ink">{cronSummary}</span>{" "}
            <code className="rounded border border-line bg-ivory px-1 py-0.5 font-mono text-[10.5px] text-ink-2">
              {row.trigger}
            </code>
            {row.timezone ? (
              <span className="font-mono text-[10.5px] text-mute">
                {" "}
                · {row.timezone}
              </span>
            ) : null}
          </p>
        ) : (
          <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-ink-2">
            {eventKinds.map((kind) => {
              const entry = getEventCatalogEntry(kind);

              return (
                <span
                  key={kind}
                  className="inline-flex items-center gap-1 rounded-md border border-line bg-ivory px-2 py-0.5"
                >
                  <span className="font-medium text-ink">
                    {entry
                      ? tBuilder(
                          `events.catalog.${eventCatalogMessageKey(entry.kind)}.title`,
                        )
                      : kind}
                  </span>
                  <code className="font-mono text-[10px] text-mute">
                    {kind}
                  </code>
                </span>
              );
            })}
          </div>
        )}

        {hasLocalNextFire || metaParts.length > 0 ? (
          <p
            suppressHydrationWarning
            className="font-mono text-[10px] text-mute"
          >
            {hasLocalNextFire && row.nextActionAt ? (
              <>
                {tBuilder("panel.nextFirePrefix")}{" "}
                <LocalTime iso={row.nextActionAt} />
                {metaParts.length > 0 ? ` · ${metaParts.join(" · ")}` : ""}
              </>
            ) : (
              metaParts.join(" · ")
            )}
          </p>
        ) : null}
        {agentRefusalText ? (
          <p
            className="max-w-[480px] break-words font-mono text-[10.5px] text-danger"
            data-testid="automation-refusal-reason"
          >
            {agentRefusalText}
          </p>
        ) : null}
      </div>

      <div className="flex items-center gap-2">
        <Link
          aria-label={`${labels.manageAgent} · ${row.name}`}
          className="font-mono text-[10px] font-bold uppercase text-amber hover:underline"
          href={`/projects/${encodeURIComponent(slug)}?tab=agents`}
        >
          {labels.manageAgent}
        </Link>
        {row.resultingRun ? (
          <Link
            aria-label={`${labels.viewRun} · ${row.name}`}
            className="font-mono text-[10px] font-bold uppercase text-amber hover:underline"
            href={`/runs/${encodeURIComponent(row.resultingRun.id)}`}
          >
            {labels.viewRun}
          </Link>
        ) : null}
      </div>
    </li>
  );
}
