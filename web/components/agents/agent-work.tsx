"use client";

import type { ReactElement } from "react";
import type { ProjectAgentWorkPage } from "@/lib/agents/work-history-contract";
import type { WorkPageSelection } from "./agent-work-visit";

import { useTranslations } from "next-intl";
import Link from "next/link";
import { useCallback, useEffect } from "react";

import { CursorPager } from "@/components/navigation/cursor-pager";
import { Button } from "@/components/ui/button";
import { LocalTime } from "@/components/ui/local-time";
import { StatusChip } from "@/components/ui/status-chip";
import { useLatestRef } from "@/lib/use-latest-ref";

import { AgentWorkDetail } from "./agent-work-detail";
import { AgentWorkFilters, workFilterRequest } from "./agent-work-filters";
import { useAgentWorkVisit } from "./agent-work-visit";
import { useAgentWorkRead } from "./use-agent-work-read";
import { CompareWork, useWorkComparison } from "./work-comparison";

export function AgentWork({
  base,
  canStart,
  initial,
  projectId,
  slug,
  taskKey,
  viewerId,
}: {
  base: string;
  canStart?: boolean;
  initial: WorkPageSelection;
  projectId: string;
  slug: string;
  taskKey: string;
  viewerId: string;
}): ReactElement {
  const t = useTranslations("agentWork");
  const activity = useTranslations("agentActivity");
  const common = useTranslations("common");
  const taskStatus = useTranslations("taskDetail.status");
  const identity = JSON.stringify([base, projectId, viewerId]);
  const comparison = useWorkComparison(identity);
  const {
    selection,
    navigate,
    expand,
    beforeLeaving,
    trackWorkList,
    restoreFocus,
    forget,
    revoked,
  } = useAgentWorkVisit(base, identity, initial);
  const { set: setComparison } = comparison;
  const handleUnavailable = useCallback(() => {
    setComparison(null);
    forget();
  }, [setComparison, forget]);
  const endpoint = `/api${base}/work`;
  const filters = selection?.filters;
  const invalidRange = Boolean(
    filters?.from && filters.to && filters.from > filters.to,
  );
  const result = useAgentWorkRead<ProjectAgentWorkPage>(
    !revoked && selection && !selection.malformed && !invalidRange
      ? `${endpoint}/search`
      : null,
    selection
      ? JSON.stringify({
          ...workFilterRequest(selection.filters),
          cursor: selection.cursor,
        })
      : undefined,
    handleUnavailable,
  );
  const page = result.staleValue;
  const expired = selection?.malformed || result.kind === "expired";
  const pending = !expired && !invalidRange && result.kind === "pending";
  const expandedTaskNumber =
    page?.items.find((item) => item.taskId === selection?.expanded?.taskId)
      ?.taskNumber ?? null;
  const expandedToggleIdRef = useLatestRef(
    expandedTaskNumber !== null ? `work-expand-${expandedTaskNumber}` : null,
  );
  const handleCollapse = useCallback(() => {
    const toggleId = expandedToggleIdRef.current;

    expand(undefined);
    if (toggleId) document.getElementById(toggleId)?.focus();
  }, [expand, expandedToggleIdRef]);

  // A comparison can start with all rows collapsed. Its opener belongs to the list.
  useEffect(() => {
    if (page) restoreFocus();
  }, [canStart, page, selection, restoreFocus]);

  if (revoked || result.kind === "unavailable")
    return <p role="alert">{activity("permissionChanged")}</p>;

  return (
    <section
      aria-busy={pending}
      aria-label={t("tabs.work")}
      className="space-y-4"
      data-testid="agent-work"
    >
      {filters ? (
        <AgentWorkFilters
          key={JSON.stringify([
            filters,
            selection?.cursor,
            selection?.malformed,
          ])}
          apply={(next) => navigate({ filters: next })}
          filters={filters}
          pending={pending}
        />
      ) : null}
      {invalidRange ? <p role="alert">{t("invalidRange")}</p> : null}
      {canStart && page ? (
        <CompareWork
          base={base}
          beforeLeaving={beforeLeaving}
          comparison={comparison}
          onUnavailable={handleUnavailable}
        />
      ) : null}
      {pending && !page ? (
        <div className="space-y-3">
          <p className="text-sm text-mute" role="status">
            {activity("loading")}
          </p>
          <div className="h-20 animate-pulse rounded-xl border border-line/60 bg-ivory" />
          <div className="h-20 animate-pulse rounded-xl border border-line/60 bg-ivory" />
        </div>
      ) : null}
      {result.kind === "error" ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="m-0" role="alert">
            {activity("loadError")}
          </p>
          <Button size="sm" onClick={result.retry}>
            {activity("refresh")}
          </Button>
        </div>
      ) : null}
      {page?.items.length === 0 && !page.limitation ? (
        <p
          className="rounded-xl border border-dashed border-line p-6 text-sm text-mute"
          role="status"
        >
          {t("empty")}
        </p>
      ) : null}
      <ul ref={page ? trackWorkList : undefined} className="space-y-3">
        {page?.items.map((item) => {
          const open =
            selection?.expanded?.taskId === item.taskId
              ? selection.expanded
              : undefined;
          const panelId = `work-detail-${item.taskNumber}`;
          const toggleId = `work-expand-${item.taskNumber}`;
          const taskLinkId = `work-task-${item.taskNumber}`;
          const taskRef = `${taskKey}-${item.taskNumber}`;

          return (
            <li
              key={item.taskId}
              className="min-w-0 rounded-xl border border-line bg-paper p-4 text-sm"
              data-testid="agent-work-row"
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1 basis-56">
                  <div className="flex flex-wrap items-baseline gap-2">
                    <Link
                      className="break-words font-semibold underline underline-offset-2"
                      href={`/projects/${encodeURIComponent(slug)}/tasks/${item.taskNumber}`}
                      id={taskLinkId}
                      onNavigate={() => beforeLeaving(taskLinkId)}
                    >
                      <span className="font-mono">{taskRef}</span>
                      {item.title ? (
                        <>
                          {" "}
                          · <span>{item.title}</span>
                        </>
                      ) : null}
                    </Link>
                    <StatusChip casing="normal" tone="neutral">
                      {taskStatus(item.status)}
                    </StatusChip>
                  </div>
                  <p className="mt-1 flex flex-wrap gap-x-3 gap-y-1">
                    <span>
                      {item.roles.map((role) => t(`role.${role}`)).join(", ")}
                    </span>
                    {item.outcomes.length ? (
                      <span className="text-mute">
                        {item.outcomes
                          .map((value) => t(`outcome.${value}`))
                          .join(", ")}
                      </span>
                    ) : null}
                    {item.deliveries.length ? (
                      <span className="text-mute">
                        {item.deliveries
                          .map((value) => t(`delivery.${value}`))
                          .join(", ")}
                      </span>
                    ) : null}
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2 text-xs text-mute">
                    {item.lastActivityAt ? (
                      <LocalTime iso={item.lastActivityAt} />
                    ) : (
                      t("undated")
                    )}
                    {item.estimated ? (
                      <span>{activity("estimatedTime")}</span>
                    ) : null}
                    {item.attribution === "partial" ? (
                      <span>{t("partial")}</span>
                    ) : null}
                  </div>
                </div>
                {item.canInspect ? (
                  <Button
                    aria-controls={open ? panelId : undefined}
                    aria-expanded={Boolean(open)}
                    data-testid="agent-work-expand"
                    id={toggleId}
                    size="sm"
                    onClick={() =>
                      expand(
                        open ? undefined : { taskId: item.taskId, cursors: {} },
                      )
                    }
                  >
                    {open ? t("collapse") : t("expand")}
                  </Button>
                ) : null}
              </div>
              {item.canInspect && open ? (
                <AgentWorkDetail
                  base={base}
                  beforeLeaving={beforeLeaving}
                  canStart={canStart}
                  comparison={canStart ? comparison : undefined}
                  cursors={open.cursors}
                  endpoint={`${endpoint}/${encodeURIComponent(item.taskId)}`}
                  panelId={panelId}
                  restoreFocus={restoreFocus}
                  slug={slug}
                  taskRef={taskRef}
                  onCollapse={handleCollapse}
                  onPage={(cursors) => expand({ ...open, cursors })}
                  onUnavailable={handleUnavailable}
                />
              ) : null}
            </li>
          );
        })}
      </ul>
      {page?.limitation ? <p role="status">{t("narrow")}</p> : null}
      <CursorPager
        disabled={pending}
        labels={{
          ariaLabel: t("pages"),
          first: common("firstPage"),
          next: activity("nextPage"),
          pageExpired: common("pageExpired"),
        }}
        pageExpired={expired}
        onFirst={
          filters && (selection?.cursor || expired)
            ? () => navigate({ filters })
            : undefined
        }
        onNext={
          filters && page?.nextCursor
            ? () => navigate({ filters, cursor: page.nextCursor ?? undefined })
            : undefined
        }
      />
    </section>
  );
}
