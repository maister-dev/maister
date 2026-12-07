"use client";

import type { ScheduleDTO } from "@/lib/run-schedules/queries";
import type { AutomationListKind } from "@/lib/scheduled-launches/automation-list-selection";
import type {
  ScheduledLaunchDisambiguation,
  ScheduledLaunchRequest,
} from "@/lib/scheduled-launches/types";
import type { ReactElement, ReactNode } from "react";

import { PlusIcon } from "@heroicons/react/24/outline";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useTransition,
} from "react";

import {
  AgentAutomationRow,
  OneTimeAutomationRow,
  RecurringAutomationRow,
  type AutomationPanelLabels,
  type AutomationPanelRow,
} from "@/components/automations/automation-rows";
import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import { Tabs } from "@/components/navigation/tabs";
import {
  AutomationScheduleModal,
  type OneTimeLaunchEditSeed,
  type ScheduleTaskOption,
} from "@/components/schedules/automation-schedule-modal";
import { KNOWN_API_ERROR_CODES } from "@/components/schedules/cron-summary-text";
import { scheduleUiDebug } from "@/components/schedules/schedule-ui-debug";
import { Button } from "@/components/ui/button";
import { readApiError } from "@/lib/api-error";

export type { AutomationPanelRow };

function automationListHref(slug: string, kind?: AutomationListKind): string {
  const query = new URLSearchParams({ tab: "automations" });

  if (kind) query.set("kind", kind);

  return `/projects/${encodeURIComponent(slug)}?${query}`;
}

type AutomationPage = {
  nextCursor: string | null;
  rows: AutomationPanelRow[];
};

type Labels = AutomationPanelLabels;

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

const KNOWN_TRIGGER_OUTCOME_KEYS = new Set([
  "launched",
  "queued_pending",
  "catchup_queued",
  "skipped_task_busy",
  "skipped_cap",
  "skipped_target_terminal",
  "skipped_crashed",
  "skipped_flagged",
  "skipped_blocked",
  "skipped_unconfigured",
  "skipped_clarification_pending",
  "launch_failed",
  "incompatible_disabled",
  "dispatching",
]);

type TriggerOutcome = {
  outcome: string;
  runId?: string;
  queuePosition?: number;
  errorCode?: string;
};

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
  const cancelListModalsRef = useRef<(() => void) | null>(null);
  const registerCancelListModals = useCallback(
    (fn: (() => void) | null) => {
      cancelListModalsRef.current = fn;
    },
    [],
  );

  const initialModalMode =
    props.kind === "one_time_task_launch" ? "one_time" : "recurring";

  return (
    <section aria-label={props.labels.title} className="flex flex-col gap-6">
      <div className="rounded-[14px] border border-line bg-paper p-5">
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
                cancelListModalsRef.current?.();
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
            onCloseCreate={() => setCreating(false)}
            onRegisterCancelModals={registerCancelListModals}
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
  onCloseCreate: () => void;
  onRegisterCancelModals: (fn: (() => void) | null) => void;
  slug: string;
  tasks: ScheduleTaskOption[];
}): ReactElement {
  const tBuilder = useTranslations("scheduleBuilder");
  const tSchedules = useTranslations("projectSchedules");
  const tApiErrors = useTranslations("apiErrors");
  const locale = useLocale();
  const router = useRouter();
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const addBusy = (id: string): void => {
    setBusyIds((prev) => {
      const next = new Set(prev);

      next.add(id);

      return next;
    });
  };
  const removeBusy = (id: string): void => {
    setBusyIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);

      next.delete(id);

      return next;
    });
  };
  const hasAnyBusy = busyIds.size > 0;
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
  const editHydrateController = useRef<AbortController | null>(null);
  const current =
    continuation?.source === props.initialPage ? continuation : null;
  const { rows, nextCursor } = current?.page ?? props.initialPage;
  const isLoadingMore = current?.loading ?? false;

  useEffect(() => {
    return () => {
      listRequest.current?.abort();
      listRequest.current = null;
    };
  }, [props.initialPage]);

  const { onRegisterCancelModals } = props;

  useEffect(() => {
    onRegisterCancelModals(() => {
      editHydrateController.current?.abort();
      editHydrateController.current = null;
      setEditingOneTime(null);
      setEditingRecurring(null);
      setCancelling(null);
    });

    return () => {
      onRegisterCancelModals(null);
      editHydrateController.current?.abort();
      editHydrateController.current = null;
    };
  }, [onRegisterCancelModals]);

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
    if (!nextCursor || listRequest.current || hasAnyBusy || isRefreshing)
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
    addBusy(row.id);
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

      if (!detail.ok) {
        setError(await readApiError(detail, tApiErrors));

        return false;
      }
      if (!etag) {
        setError(props.labels.error);

        return false;
      }

      const response = await fetch(
        `/api/projects/${encodeURIComponent(props.slug)}/scheduled-launches/${encodeURIComponent(row.id)}/${action}`,
        { method: "POST", headers: { "If-Match": etag } },
      );

      if (!response.ok) {
        setError(await readApiError(response, tApiErrors));

        return false;
      }

      refreshSelection();

      return true;
    } catch {
      setError(props.labels.error);

      return false;
    } finally {
      removeBusy(row.id);
    }
  }

  async function confirmCancellation(): Promise<void> {
    if (!cancelling) return;

    const cancelled = await mutateOneTime(cancelling, "cancel");

    if (cancelled) setCancelling(null);
  }

  function closeCancellation(): void {
    if (cancelling && busyIds.has(cancelling.id)) return;

    setCancelling(null);
    setError(null);
  }

  function openCancellation(row: AutomationPanelRow): void {
    props.onCloseCreate();
    editHydrateController.current?.abort();
    editHydrateController.current = null;
    setEditingRecurring(null);
    setEditingOneTime(null);
    setError(null);
    setCancelling(row);
  }

  async function beginEditOneTime(row: AutomationPanelRow): Promise<void> {
    props.onCloseCreate();
    editHydrateController.current?.abort();
    const controller = new AbortController();

    editHydrateController.current = controller;
    setEditingRecurring(null);
    setCancelling(null);
    addBusy(row.id);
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
        { signal: controller.signal },
      );

      if (controller.signal.aborted) return;
      const etag = response.headers.get("ETag") ?? undefined;

      if (!response.ok) {
        setError(await readApiError(response, tApiErrors));

        return;
      }

      const body = (await response.json()) as ScheduledLaunchDetail;

      if (controller.signal.aborted) return;

      setEditingRecurring(null);
      setCancelling(null);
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
      if (controller.signal.aborted) return;
      setError(tBuilder("panel.editLoadFailed"));
    } finally {
      if (editHydrateController.current === controller) {
        editHydrateController.current = null;
      }
      removeBusy(row.id);
    }
  }

  async function beginEditRecurring(row: AutomationPanelRow): Promise<void> {
    props.onCloseCreate();
    editHydrateController.current?.abort();
    const controller = new AbortController();

    editHydrateController.current = controller;
    setEditingOneTime(null);
    setCancelling(null);
    addBusy(row.id);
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
        { signal: controller.signal },
      );

      if (controller.signal.aborted) return;

      if (!response.ok) {
        setError(await readApiError(response, tApiErrors));

        return;
      }

      const body = (await response.json()) as { schedule: ScheduleDTO };

      if (controller.signal.aborted) return;

      setEditingOneTime(null);
      setCancelling(null);
      setEditingRecurring(body.schedule);
    } catch {
      if (controller.signal.aborted) return;
      setError(tBuilder("panel.editLoadFailed"));
    } finally {
      if (editHydrateController.current === controller) {
        editHydrateController.current = null;
      }
      removeBusy(row.id);
    }
  }

  async function toggleRecurringEnabled(
    row: AutomationPanelRow,
  ): Promise<void> {
    const currentlyEnabled = row.state === "Enabled";

    addBusy(row.id);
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
      removeBusy(row.id);
    }
  }

  async function triggerRecurringNow(row: AutomationPanelRow): Promise<void> {
    addBusy(row.id);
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
      removeBusy(row.id);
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
          {KNOWN_TRIGGER_OUTCOME_KEYS.has(triggerOutcome.outcome)
            ? tSchedules(`triggerOutcome.${triggerOutcome.outcome}`)
            : tSchedules("triggerOutcome.launch_failed")}
          {triggerOutcome.runId ? ` · ${triggerOutcome.runId}` : ""}
          {triggerOutcome.queuePosition !== undefined
            ? ` · #${triggerOutcome.queuePosition}`
            : ""}
          {triggerOutcome.errorCode
            ? ` · ${
                KNOWN_API_ERROR_CODES.has(triggerOutcome.errorCode)
                  ? tApiErrors(triggerOutcome.errorCode)
                  : tApiErrors("requestFailed")
              }`
            : ""}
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
                  busy={busyIds.has(row.id) || isRefreshing}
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
                busy={busyIds.has(row.id) || isRefreshing}
                canLaunchRun={props.canLaunchRun}
                canManage={props.canManage}
                labels={props.labels}
                row={row}
                onCancel={() => openCancellation(row)}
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
            disabled={isLoadingMore || hasAnyBusy || isRefreshing}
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
          busy={busyIds.has(cancelling.id)}
          cancelLabel={tBuilder("panel.keepScheduled")}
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
              disabled={busyIds.has(cancelling.id)}
              size="sm"
              type="button"
              variant="secondary"
              onClick={closeCancellation}
            >
              {tBuilder("panel.keepScheduled")}
            </Button>
            <Button
              data-testid="automation-cancel-confirm-submit"
              disabled={busyIds.has(cancelling.id)}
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
