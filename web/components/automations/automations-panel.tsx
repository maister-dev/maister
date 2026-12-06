"use client";

import type { AgentEventMatchFilters } from "@/lib/agents/event-match";
import type { RunScheduleOverlapPolicy } from "@/lib/db/schema";
import type { ScheduleDTO } from "@/lib/run-schedules/queries";
import type { AutomationListKind } from "@/lib/scheduled-launches/automation-list-selection";
import type {
  ScheduledLaunchDisambiguation,
  ScheduledLaunchRequest,
} from "@/lib/scheduled-launches/types";
import type { ReactElement, ReactNode } from "react";

import { PlusIcon } from "@heroicons/react/24/outline";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useRef, useState, useTransition } from "react";

import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import { Tabs } from "@/components/navigation/tabs";
import {
  AutomationScheduleModal,
  type OneTimeLaunchEditSeed,
  type ScheduleTaskOption,
} from "@/components/schedules/automation-schedule-modal";
import { formatCronSummary } from "@/components/schedules/cron-summary-text";
import { scheduleUiDebug } from "@/components/schedules/schedule-ui-debug";
import { Button } from "@/components/ui/button";
import { StatusChip } from "@/components/ui/status-chip";
import { countActiveEventFilters } from "@/lib/agents/event-match";
import { readApiError } from "@/lib/api-error";
import { getEventCatalogEntry } from "@/lib/domain-events/event-catalog";

type AutomationType =
  | "one_time_task_launch"
  | "recurring_task_schedule"
  | "agent_cron"
  | "agent_event";

function automationListHref(slug: string, kind?: AutomationListKind): string {
  const query = new URLSearchParams({ tab: "automations" });

  if (kind) query.set("kind", kind);

  return `/projects/${encodeURIComponent(slug)}?${query}`;
}

export type AutomationPanelRow = {
  id: string;
  type: AutomationType;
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

type AutomationPage = {
  nextCursor: string | null;
  rows: AutomationPanelRow[];
};

type Labels = {
  all: string;
  agent: string;
  attention: string;
  cancel: string;
  cancelConfirm: string;
  cancelEdit: string;
  disambiguation: string;
  edit: string;
  earlier: string;
  empty: string;
  error: string;
  errorLabels: Record<string, string>;
  manageAgent: string;
  later: string;
  lateByOne: string;
  lateByOther: string;
  loadMore: string;
  loadingMore: string;
  oneTime: string;
  outcomeLabels: Record<string, string>;
  recurring: string;
  runNow: string;
  save: string;
  saving: string;
  scheduledLocalTime: string;
  stateLabels: Record<string, string>;
  timezone: string;
  title: string;
  viewRun: string;
};

type ScheduledLaunchDetail = {
  intent: {
    id: string;
    revision: number;
    task?: { id: string | null; title: string };
    scheduledLocalTime: string;
    timezone: string;
    disambiguation: ScheduledLaunchDisambiguation | null;
    launchRequest: ScheduledLaunchRequest;
  };
};

type TriggerOutcome = {
  outcome: string;
  runId?: string;
  queuePosition?: number;
  errorCode?: string;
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

function formatDateTime(
  iso: string | null,
  timezone: string | null,
  locale: string,
): string | null {
  if (!iso) return null;
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeStyle: "short",
      ...(timezone ? { timeZone: timezone } : {}),
    }).format(new Date(iso));
  } catch {
    return iso;
  }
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

export function AutomationsPanel(props: {
  canManage: boolean;
  canLaunchRun?: boolean;
  children?: ReactNode;
  initialPage: AutomationPage | null;
  kind?: AutomationListKind;
  labels: Labels;
  slug: string;
  tasks?: ScheduleTaskOption[];
  unavailable?: ReactNode;
}): ReactElement {
  const tBuilder = useTranslations("scheduleBuilder");
  const router = useRouter();
  const [creating, setCreating] = useState(false);

  const initialModalMode =
    props.kind === "one_time_task_launch" ? "one_time" : "recurring";

  return (
    <section aria-label={props.labels.title} className="flex flex-col gap-6">
      <div className="rounded-[12px] border border-line bg-paper p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-[18px] font-semibold text-ink">
            {props.labels.title}
          </h2>
          {props.canManage && props.initialPage !== null ? (
            <Button
              data-testid="automations-create-cta"
              size="sm"
              type="button"
              variant="primary"
              onClick={() => {
                scheduleUiDebug("automations-panel", "createOpen", {
                  slug: props.slug,
                  kind: props.kind ?? "all",
                  initialMode: initialModalMode,
                });
                setCreating(true);
              }}
            >
              <PlusIcon aria-hidden="true" className="h-4 w-4 shrink-0" />
              {tBuilder("panel.createCta")}
            </Button>
          ) : null}
        </div>
        <div className="mb-4">
          <Tabs
            activeKey={props.kind ?? "all"}
            ariaLabel={props.labels.title}
            items={[
              {
                key: "all",
                label: props.labels.all,
                href: automationListHref(props.slug),
              },
              {
                key: "one_time_task_launch",
                label: props.labels.oneTime,
                href: automationListHref(props.slug, "one_time_task_launch"),
              },
              {
                key: "recurring_task_schedule",
                label: props.labels.recurring,
                href: automationListHref(props.slug, "recurring_task_schedule"),
              },
              {
                key: "agent",
                label: props.labels.agent,
                href: automationListHref(props.slug, "agent"),
              },
            ]}
            mode="nav"
            size="sm"
          />
        </div>
        {props.initialPage ? (
          <AutomationList
            key={props.kind ?? "all"}
            canLaunchRun={props.canLaunchRun ?? props.canManage}
            canManage={props.canManage}
            initialPage={props.initialPage}
            kind={props.kind}
            labels={props.labels}
            slug={props.slug}
            tasks={props.tasks ?? []}
          />
        ) : (
          props.unavailable
        )}
      </div>
      {props.children}

      {creating ? (
        <AutomationScheduleModal
          canLaunchRun={props.canLaunchRun ?? props.canManage}
          initialMode={initialModalMode}
          slug={props.slug}
          tasks={props.tasks ?? []}
          onClose={() => setCreating(false)}
          onSaved={() => router.refresh()}
        />
      ) : null}
    </section>
  );
}

function AutomationList(props: {
  canLaunchRun: boolean;
  canManage: boolean;
  initialPage: AutomationPage;
  kind?: AutomationListKind;
  labels: Labels;
  slug: string;
  tasks: ScheduleTaskOption[];
}): ReactElement {
  const tBuilder = useTranslations("scheduleBuilder");
  const tSchedules = useTranslations("projectSchedules");
  const tApiErrors = useTranslations("apiErrors");
  const locale = useLocale();
  const router = useRouter();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState<AutomationPanelRow | null>(null);
  const [editingOneTime, setEditingOneTime] =
    useState<OneTimeLaunchEditSeed | null>(null);
  const [editingRecurring, setEditingRecurring] = useState<ScheduleDTO | null>(
    null,
  );
  const [triggerOutcome, setTriggerOutcome] = useState<TriggerOutcome | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [isRefreshing, startRefresh] = useTransition();
  const [continuation, setContinuation] = useState<{
    source: AutomationPage;
    page: AutomationPage;
    loading: boolean;
  } | null>(null);
  const listRequest = useRef<AbortController | null>(null);
  const current =
    continuation?.source === props.initialPage ? continuation : null;
  const { rows, nextCursor } = current?.page ?? props.initialPage;
  const isLoadingMore = current?.loading ?? false;

  useEffect(
    () => () => {
      listRequest.current?.abort();
      listRequest.current = null;
    },
    [props.initialPage],
  );

  async function fetchPage(
    cursor: string,
    signal: AbortSignal,
  ): Promise<AutomationPage> {
    const query = new URLSearchParams({ limit: "50", cursor });

    if (props.kind) query.set("kind", props.kind);

    const response = await fetch(
      `/api/projects/${encodeURIComponent(props.slug)}/automations?${query.toString()}`,
      { signal },
    );

    if (!response.ok) throw new Error("automation refresh failed");

    const body = (await response.json()) as {
      nextCursor?: string | null;
      rows?: AutomationPanelRow[];
    };

    return {
      nextCursor: body.nextCursor ?? null,
      rows: body.rows ?? [],
    };
  }

  function refreshSelection(): void {
    listRequest.current?.abort();
    listRequest.current = null;
    setContinuation(null);
    startRefresh(() => router.refresh());
  }

  async function loadMore(): Promise<void> {
    if (!nextCursor || listRequest.current || busyId !== null || isRefreshing)
      return;

    const controller = new AbortController();
    const { signal } = controller;
    const source = props.initialPage;
    const previousPage = { rows, nextCursor };

    listRequest.current = controller;
    setError(null);
    setContinuation({ source, page: previousPage, loading: true });
    scheduleUiDebug("automations-panel", "loadMore", {
      slug: props.slug,
      kind: props.kind ?? "all",
    });

    try {
      const page = await fetchPage(nextCursor, signal);

      if (signal.aborted) return;
      setContinuation({
        source,
        page: { rows: [...rows, ...page.rows], nextCursor: page.nextCursor },
        loading: false,
      });
    } catch {
      if (!signal.aborted) {
        setError(props.labels.error);
        setContinuation({ source, page: previousPage, loading: false });
      }
    } finally {
      if (listRequest.current === controller) listRequest.current = null;
    }
  }

  async function mutateOneTime(
    row: AutomationPanelRow,
    action: "cancel" | "run-now",
  ): Promise<boolean> {
    setBusyId(row.id);
    setError(null);
    setTriggerOutcome(null);
    scheduleUiDebug(
      "automations-panel",
      action === "cancel" ? "cancelOneTime" : "runNowOneTime",
      { slug: props.slug, rowType: row.type, rowId: row.id, action },
    );

    try {
      const detail = await fetch(
        `/api/projects/${encodeURIComponent(props.slug)}/scheduled-launches/${encodeURIComponent(row.id)}`,
      );
      const etag = detail.headers.get("ETag");

      if (!detail.ok || !etag) {
        throw new Error("automation revision unavailable");
      }

      const response = await fetch(
        `/api/projects/${encodeURIComponent(props.slug)}/scheduled-launches/${encodeURIComponent(row.id)}/${action}`,
        { method: "POST", headers: { "If-Match": etag } },
      );

      if (!response.ok) throw new Error("automation mutation failed");

      refreshSelection();

      return true;
    } catch {
      setError(props.labels.error);

      return false;
    } finally {
      setBusyId(null);
    }
  }

  async function confirmCancellation(): Promise<void> {
    if (!cancelling) return;

    const cancelled = await mutateOneTime(cancelling, "cancel");

    if (cancelled) setCancelling(null);
  }

  function closeCancellation(): void {
    if (busyId === cancelling?.id) return;

    setCancelling(null);
    setError(null);
  }

  async function beginEditOneTime(row: AutomationPanelRow): Promise<void> {
    setBusyId(row.id);
    setError(null);
    setTriggerOutcome(null);
    scheduleUiDebug("automations-panel", "editHydrate", {
      slug: props.slug,
      rowType: row.type,
      rowId: row.id,
      action: "edit",
    });

    try {
      const response = await fetch(
        `/api/projects/${encodeURIComponent(props.slug)}/scheduled-launches/${encodeURIComponent(row.id)}`,
      );
      const etag = response.headers.get("ETag") ?? undefined;

      if (!response.ok) {
        setError(tBuilder("panel.editLoadFailed"));

        return;
      }

      const body = (await response.json()) as ScheduledLaunchDetail;

      setEditingOneTime({
        id: body.intent.id,
        revision: body.intent.revision,
        etag,
        taskId: body.intent.task?.id ?? null,
        taskLabel: body.intent.task?.title ?? row.target,
        scheduledLocalTime: body.intent.scheduledLocalTime,
        timezone: body.intent.timezone,
        disambiguation: body.intent.disambiguation,
        launchRequest: body.intent.launchRequest,
      });
    } catch {
      setError(tBuilder("panel.editLoadFailed"));
    } finally {
      setBusyId(null);
    }
  }

  async function beginEditRecurring(row: AutomationPanelRow): Promise<void> {
    setBusyId(row.id);
    setError(null);
    setTriggerOutcome(null);
    scheduleUiDebug("automations-panel", "editHydrate", {
      slug: props.slug,
      rowType: row.type,
      rowId: row.id,
      action: "edit",
    });

    try {
      const response = await fetch(
        `/api/projects/${encodeURIComponent(props.slug)}/schedules/${encodeURIComponent(row.id)}`,
      );

      if (!response.ok) {
        setError(await readApiError(response, tApiErrors));

        return;
      }

      const body = (await response.json()) as { schedule: ScheduleDTO };

      setEditingRecurring(body.schedule);
    } catch {
      setError(tBuilder("panel.editLoadFailed"));
    } finally {
      setBusyId(null);
    }
  }

  async function toggleRecurringEnabled(
    row: AutomationPanelRow,
  ): Promise<void> {
    const currentlyEnabled = row.state === "Enabled";

    setBusyId(row.id);
    setError(null);
    setTriggerOutcome(null);
    scheduleUiDebug("automations-panel", "toggleEnabled", {
      slug: props.slug,
      rowType: row.type,
      rowId: row.id,
      action: currentlyEnabled ? "pause" : "resume",
    });

    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(props.slug)}/schedules/${encodeURIComponent(row.id)}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: !currentlyEnabled }),
        },
      );

      if (!res.ok) {
        setError(await readApiError(res, tApiErrors));

        return;
      }

      refreshSelection();
    } catch {
      setError(tApiErrors("requestFailed"));
    } finally {
      setBusyId(null);
    }
  }

  async function triggerRecurringNow(row: AutomationPanelRow): Promise<void> {
    setBusyId(row.id);
    setError(null);
    setTriggerOutcome(null);
    scheduleUiDebug("automations-panel", "triggerNow", {
      slug: props.slug,
      rowType: row.type,
      rowId: row.id,
      action: "trigger",
    });

    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(props.slug)}/schedules/${encodeURIComponent(row.id)}/trigger`,
        { method: "POST" },
      );

      if (!res.ok) {
        setError(await readApiError(res, tApiErrors));

        return;
      }

      const result = (await res.json()) as TriggerOutcome;

      scheduleUiDebug("automations-panel", "triggerNow", {
        slug: props.slug,
        rowType: row.type,
        rowId: row.id,
        action: "trigger",
        outcome: result.outcome,
      });
      setTriggerOutcome(result);
      refreshSelection();
    } catch {
      setError(tApiErrors("requestFailed"));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <>
      {error && !cancelling ? (
        <p
          aria-live="polite"
          className="mb-3 rounded-[8px] border border-danger/40 bg-danger-soft px-3 py-2 font-mono text-[12px] text-danger"
          role="alert"
        >
          {error}
        </p>
      ) : null}

      {triggerOutcome ? (
        <div
          aria-live="polite"
          className="mb-3 rounded-[8px] border border-line bg-ivory px-3 py-2 font-mono text-[11px] font-semibold text-ink-2"
          role="status"
        >
          {tSchedules(`triggerOutcome.${triggerOutcome.outcome}`)}
          {triggerOutcome.runId ? ` · ${triggerOutcome.runId}` : ""}
          {triggerOutcome.queuePosition !== undefined
            ? ` · #${triggerOutcome.queuePosition}`
            : ""}
          {triggerOutcome.errorCode ? ` · ${triggerOutcome.errorCode}` : ""}
        </div>
      ) : null}

      {rows.length === 0 ? (
        <p className="font-mono text-[12px] text-mute">{props.labels.empty}</p>
      ) : (
        <ul className="divide-y divide-line-soft">
          {rows.map((row) => {
            if (row.type === "recurring_task_schedule") {
              return (
                <RecurringAutomationRow
                  key={`${row.type}:${row.id}`}
                  busy={busyId === row.id || isRefreshing}
                  canManage={props.canManage}
                  labels={props.labels}
                  locale={locale}
                  row={row}
                  onEdit={() => void beginEditRecurring(row)}
                  onToggleEnabled={() => void toggleRecurringEnabled(row)}
                  onTriggerNow={() => void triggerRecurringNow(row)}
                />
              );
            }

            if (row.type === "agent_cron" || row.type === "agent_event") {
              return (
                <AgentAutomationRow
                  key={`${row.type}:${row.id}`}
                  labels={props.labels}
                  locale={locale}
                  row={row}
                  slug={props.slug}
                />
              );
            }

            return (
              <OneTimeAutomationRow
                key={`${row.type}:${row.id}`}
                busy={busyId === row.id || isRefreshing}
                canManage={props.canManage}
                labels={props.labels}
                row={row}
                onCancel={() => {
                  setError(null);
                  setCancelling(row);
                }}
                onEdit={() => void beginEditOneTime(row)}
                onRunNow={() => void mutateOneTime(row, "run-now")}
              />
            );
          })}
        </ul>
      )}

      {nextCursor ? (
        <div className="mt-4 flex justify-end">
          <Button
            disabled={isLoadingMore || busyId !== null || isRefreshing}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => void loadMore()}
          >
            {isLoadingMore ? props.labels.loadingMore : props.labels.loadMore}
          </Button>
        </div>
      ) : null}

      {editingRecurring ? (
        <AutomationScheduleModal
          canLaunchRun={props.canLaunchRun}
          editingRecurring={editingRecurring}
          slug={props.slug}
          tasks={props.tasks}
          onClose={() => setEditingRecurring(null)}
          onSaved={refreshSelection}
        />
      ) : null}

      {editingOneTime ? (
        <AutomationScheduleModal
          canLaunchRun={props.canLaunchRun}
          editingOneTime={editingOneTime}
          slug={props.slug}
          tasks={props.tasks}
          onClose={() => setEditingOneTime(null)}
          onSaved={refreshSelection}
        />
      ) : null}

      {cancelling ? (
        <ConfirmDialog
          body={props.labels.cancelConfirm}
          busy={busyId === cancelling.id}
          cancelLabel={props.labels.cancelEdit}
          testId="automation-cancel-confirm"
          title={props.labels.cancel}
          titleId="automation-cancel-confirm-title"
          onClose={closeCancellation}
        >
          {error ? (
            <p
              aria-live="assertive"
              className="rounded-[8px] border border-danger/40 bg-danger-soft px-3 py-2 font-mono text-[12px] text-danger"
              role="alert"
            >
              {error}
            </p>
          ) : null}
          <div className="flex items-center justify-end gap-2">
            <Button
              disabled={busyId === cancelling.id}
              size="sm"
              type="button"
              variant="secondary"
              onClick={closeCancellation}
            >
              {props.labels.cancelEdit}
            </Button>
            <Button
              data-testid="automation-cancel-confirm-submit"
              disabled={busyId === cancelling.id}
              size="sm"
              type="button"
              variant="danger-soft"
              onClick={() => void confirmCancellation()}
            >
              {props.labels.cancel}
            </Button>
          </div>
        </ConfirmDialog>
      ) : null}
    </>
  );
}

function OneTimeAutomationRow({
  row,
  labels,
  canManage,
  busy,
  onRunNow,
  onEdit,
  onCancel,
}: {
  row: AutomationPanelRow;
  labels: Labels;
  canManage: boolean;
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
          <p className="font-mono text-[10px] text-amber">
            {formatLateBy({
              one: labels.lateByOne,
              other: labels.lateByOther,
              minutes: lateMinutes(row.lateByMs),
            })}
          </p>
        ) : null}
      </div>
      <div className="flex items-center gap-2">
        {isMutableOneTimeLaunch(row) && canManage ? (
          <>
            <Button
              disabled={busy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={onRunNow}
            >
              {labels.runNow}
            </Button>
            <Button
              disabled={busy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={onEdit}
            >
              {labels.edit}
            </Button>
            <Button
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

function RecurringAutomationRow({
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
  labels: Labels;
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
  const nextFireLabel = formatDateTime(row.nextActionAt, row.timezone, locale);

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
          {nextFireLabel ? `${nextFireLabel}` : "—"}
          {row.latestOutcome
            ? ` · ${localizedValue(labels.outcomeLabels, row.latestOutcome)}`
            : ""}
          {row.resultingRun ? ` · ${row.resultingRun.status}` : ""}
        </p>

        {row.errorMessage ? (
          <p
            className="max-w-[420px] truncate font-mono text-[10.5px] text-danger"
            title={row.errorMessage}
          >
            {row.errorMessage}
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

function AgentAutomationRow({
  row,
  labels,
  locale,
  slug,
}: {
  row: AutomationPanelRow;
  labels: Labels;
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
  const nextFireLabel = formatDateTime(row.nextActionAt, row.timezone, locale);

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
                      ? tBuilder(`events.catalog.${entry.kind}.title`)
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

        <p suppressHydrationWarning className="font-mono text-[10px] text-mute">
          {nextFireLabel ? `${nextFireLabel} · ` : ""}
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
      </div>

      <div className="flex items-center gap-2">
        <Link
          className="font-mono text-[10px] font-bold uppercase text-amber hover:underline"
          href={`/projects/${slug}?tab=agents`}
        >
          {labels.manageAgent}
        </Link>
        {row.resultingRun ? (
          <Link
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
