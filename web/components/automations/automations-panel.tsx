"use client";

import type { ReactElement, ReactNode } from "react";
import type { AutomationListKind } from "@/lib/scheduled-launches/automation-list-selection";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";
import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import { Tabs } from "@/components/navigation/tabs";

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
    scheduledLocalTime: string;
    timezone: string;
    disambiguation: "earlier" | "later" | null;
    launchRequest: Record<string, unknown>;
  };
};

type ScheduledLaunchEdit = ScheduledLaunchDetail["intent"] & {
  etag: string;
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

export function AutomationsPanel(props: {
  canManage: boolean;
  children?: ReactNode;
  initialPage: AutomationPage | null;
  kind?: AutomationListKind;
  labels: Labels;
  slug: string;
  unavailable?: ReactNode;
}): ReactElement {
  return (
    <section aria-label={props.labels.title} className="flex flex-col gap-6">
      <div className="rounded-[12px] border border-line bg-paper p-5">
        <div className="mb-4 flex items-baseline justify-between gap-3">
          <h2 className="text-[18px] font-semibold text-ink">
            {props.labels.title}
          </h2>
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
            canManage={props.canManage}
            initialPage={props.initialPage}
            kind={props.kind}
            labels={props.labels}
            slug={props.slug}
          />
        ) : (
          props.unavailable
        )}
      </div>
      {props.children}
    </section>
  );
}

function AutomationList(props: {
  canManage: boolean;
  initialPage: AutomationPage;
  kind?: AutomationListKind;
  labels: Labels;
  slug: string;
}): ReactElement {
  const router = useRouter();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState<AutomationPanelRow | null>(null);
  const [editing, setEditing] = useState<ScheduledLaunchEdit | null>(null);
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

  async function mutate(
    row: AutomationPanelRow,
    action: "cancel" | "run-now",
  ): Promise<boolean> {
    setBusyId(row.id);
    setError(null);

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

    const cancelled = await mutate(cancelling, "cancel");

    if (cancelled) setCancelling(null);
  }

  function closeCancellation(): void {
    if (busyId === cancelling?.id) return;

    setCancelling(null);
    setError(null);
  }

  async function beginEdit(row: AutomationPanelRow): Promise<void> {
    setBusyId(row.id);
    setError(null);

    try {
      const response = await fetch(
        `/api/projects/${encodeURIComponent(props.slug)}/scheduled-launches/${encodeURIComponent(row.id)}`,
      );
      const etag = response.headers.get("ETag");

      if (!response.ok || !etag) {
        throw new Error("automation revision unavailable");
      }

      const body = (await response.json()) as ScheduledLaunchDetail;

      setEditing({ ...body.intent, etag });
    } catch {
      setError(props.labels.error);
    } finally {
      setBusyId(null);
    }
  }

  async function saveEdit(): Promise<void> {
    if (!editing) return;

    setBusyId(editing.id);
    setError(null);

    try {
      const response = await fetch(
        `/api/projects/${encodeURIComponent(props.slug)}/scheduled-launches/${encodeURIComponent(editing.id)}`,
        {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            "If-Match": editing.etag,
          },
          body: JSON.stringify({
            scheduledLocalTime: editing.scheduledLocalTime,
            timezone: editing.timezone,
            ...(editing.disambiguation
              ? { disambiguation: editing.disambiguation }
              : {}),
            launchRequest: editing.launchRequest,
          }),
        },
      );

      if (!response.ok) {
        throw new Error("automation update failed");
      }

      setEditing(null);
      refreshSelection();
    } catch {
      setError(props.labels.error);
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
      {editing ? (
        <form
          className="mb-4 grid gap-3 rounded-[8px] border border-amber-line bg-amber-soft p-3 md:grid-cols-2"
          onSubmit={(event) => {
            event.preventDefault();
            void saveEdit();
          }}
        >
          <TextField
            label={props.labels.scheduledLocalTime}
            size="sm"
            type="datetime-local"
            value={editing.scheduledLocalTime}
            onChange={(nextValue) =>
              setEditing({
                ...editing,
                scheduledLocalTime: nextValue,
              })
            }
          />
          <TextField
            label={props.labels.timezone}
            size="sm"
            value={editing.timezone}
            onChange={(nextValue) =>
              setEditing({ ...editing, timezone: nextValue })
            }
          />
          <SelectField
            label={props.labels.disambiguation}
            options={[
              { value: "earlier", label: props.labels.earlier },
              { value: "later", label: props.labels.later },
            ]}
            size="sm"
            value={editing.disambiguation ?? "later"}
            onChange={(nextValue) =>
              setEditing({
                ...editing,
                disambiguation: nextValue as "earlier" | "later",
              })
            }
          />
          <div className="flex items-end justify-end gap-2">
            <Button
              disabled={busyId === editing.id}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => setEditing(null)}
            >
              {props.labels.cancelEdit}
            </Button>
            <Button
              disabled={busyId === editing.id}
              size="sm"
              type="submit"
              variant="primary"
            >
              {busyId === editing.id ? props.labels.saving : props.labels.save}
            </Button>
          </div>
        </form>
      ) : null}
      {rows.length === 0 ? (
        <p className="font-mono text-[12px] text-mute">{props.labels.empty}</p>
      ) : (
        <ul className="divide-y divide-line-soft">
          {rows.map((row) => (
            <li
              key={`${row.type}:${row.id}`}
              className="flex flex-wrap items-center justify-between gap-3 py-3"
            >
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-ink">
                  {row.name}
                </p>
                <p className="font-mono text-[11px] text-mute">
                  {row.target} · {row.trigger}
                  {row.timezone ? ` · ${row.timezone}` : ""}
                </p>
                <p className="font-mono text-[10px] text-mute">
                  {localizedValue(props.labels.stateLabels, row.state)}
                  {row.latestOutcome
                    ? ` · ${localizedValue(props.labels.outcomeLabels, row.latestOutcome)}`
                    : ""}
                  {row.errorCode
                    ? ` · ${localizedValue(props.labels.errorLabels, row.errorCode)}`
                    : row.errorMessage
                      ? ` · ${props.labels.attention}`
                      : ""}
                </p>
                {row.lateByMs !== null && row.lateByMs > 0 ? (
                  <p className="font-mono text-[10px] text-amber">
                    {formatLateBy({
                      one: props.labels.lateByOne,
                      other: props.labels.lateByOther,
                      minutes: lateMinutes(row.lateByMs),
                    })}
                  </p>
                ) : null}
              </div>
              <div className="flex items-center gap-2">
                {isMutableOneTimeLaunch(row) && props.canManage ? (
                  <>
                    <Button
                      disabled={busyId === row.id || isRefreshing}
                      size="sm"
                      type="button"
                      variant="secondary"
                      onClick={() => void mutate(row, "run-now")}
                    >
                      {props.labels.runNow}
                    </Button>
                    <Button
                      disabled={busyId === row.id || isRefreshing}
                      size="sm"
                      type="button"
                      variant="secondary"
                      onClick={() => void beginEdit(row)}
                    >
                      {props.labels.edit}
                    </Button>
                    <Button
                      disabled={busyId === row.id || isRefreshing}
                      size="sm"
                      type="button"
                      variant="danger-soft"
                      onClick={() => {
                        setError(null);
                        setCancelling(row);
                      }}
                    >
                      {props.labels.cancel}
                    </Button>
                  </>
                ) : null}
                {row.type === "agent_cron" || row.type === "agent_event" ? (
                  <Link
                    className="font-mono text-[10px] font-bold uppercase text-amber hover:underline"
                    href={`/projects/${props.slug}?tab=agents`}
                  >
                    {props.labels.manageAgent}
                  </Link>
                ) : null}
                {row.resultingRun ? (
                  <Link
                    className="font-mono text-[10px] font-bold uppercase text-amber hover:underline"
                    href={`/runs/${encodeURIComponent(row.resultingRun.id)}`}
                  >
                    {props.labels.viewRun}
                  </Link>
                ) : null}
              </div>
            </li>
          ))}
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
