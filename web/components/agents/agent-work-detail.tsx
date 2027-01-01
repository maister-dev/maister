"use client";

import type { ReactElement } from "react";
import type { ProjectAgentWorkDetail } from "@/lib/agents/work-outcome-contract";
import type { WorkDetailCursors } from "./agent-work-visit";
import type { WorkComparison } from "./work-comparison";

import { useTranslations } from "next-intl";
import { useEffect } from "react";

import { CursorPager } from "@/components/navigation/cursor-pager";
import { Button } from "@/components/ui/button";
import { LocalTime } from "@/components/ui/local-time";

import {
  WorkActor,
  WorkAttemptRow,
  WorkClosureItem,
  WorkRelatedPage,
} from "./agent-work-attempt-row";
import { compactId } from "./conversation-composer";
import { useAgentWorkRead } from "./use-agent-work-read";

export function AgentWorkDetail({
  base,
  canStart,
  comparison,
  slug,
  endpoint,
  cursors,
  onPage,
  onUnavailable,
  panelId,
  taskRef,
  beforeLeaving,
  restoreFocus,
  onCollapse,
}: {
  endpoint: string;
  canStart?: boolean;
  comparison?: WorkComparison;
  base: string;
  cursors: WorkDetailCursors;
  onPage: (next: WorkDetailCursors) => void;
  onUnavailable?: () => void;
  panelId: string;
  taskRef: string;
  slug: string;
  beforeLeaving: (focus: string) => void;
  restoreFocus: () => void;
  onCollapse: () => void;
}): ReactElement {
  const t = useTranslations("agentWork");
  const activity = useTranslations("agentActivity");
  const common = useTranslations("common");
  const params = new URLSearchParams();

  for (const [key, value] of Object.entries(cursors)) {
    if (value) params.set(key, value);
  }
  const result = useAgentWorkRead<ProjectAgentWorkDetail>(
    params.size ? `${endpoint}?${params}` : endpoint,
    undefined,
    onUnavailable,
  );
  const detail = result.staleValue;

  useEffect(() => {
    const panel = document.getElementById(panelId);

    function handleEscape(event: KeyboardEvent): void {
      if (event.key === "Escape" && !event.defaultPrevented) onCollapse();
    }

    panel?.addEventListener("keydown", handleEscape);

    return () => panel?.removeEventListener("keydown", handleEscape);
  }, [panelId, onCollapse]);

  useEffect(() => {
    if (!detail) return;
    const frame = requestAnimationFrame(restoreFocus);

    return () => cancelAnimationFrame(frame);
  }, [detail, restoreFocus]);

  return (
    <section
      aria-busy={result.kind === "pending"}
      aria-label={taskRef}
      className="mt-4 space-y-4 border-t border-line pt-4 text-sm wrap-anywhere"
      id={panelId}
    >
      {result.kind === "pending" && !detail ? (
        <div className="space-y-2">
          <p className="text-xs text-mute" role="status">
            {activity("loading")}
          </p>
          <div className="h-12 animate-pulse rounded-lg border border-line/60 bg-ivory" />
        </div>
      ) : null}
      {result.kind === "expired" ? (
        <CursorPager
          pageExpired
          labels={{
            ariaLabel: taskRef,
            first: common("firstPage"),
            pageExpired: common("pageExpired"),
          }}
          onFirst={() => onPage({})}
        />
      ) : null}
      {result.kind === "unavailable" ? (
        <p role="alert">{activity("unavailable")}</p>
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
      {detail ? (
        <>
          <dl className="flex flex-wrap gap-x-8 gap-y-2 text-xs">
            <div>
              <dt className="text-mute">{t("currentAgent")}</dt>
              <dd title={detail.currentAgentId ?? undefined}>
                {detail.currentAgentId ? compactId(detail.currentAgentId) : "—"}
              </dd>
            </div>
            {detail.humanAssigneeId ? (
              <div>
                <dt className="text-mute">{t("humanAssignee")}</dt>
                <dd title={detail.humanAssigneeId}>
                  <code className="font-mono text-xs text-mute">
                    {compactId(detail.humanAssigneeId)}
                  </code>
                </dd>
              </div>
            ) : null}
          </dl>
          <WorkRelatedPage
            current={cursors.attemptCursor}
            page={detail.attempts}
            title={t("attempts")}
            onSelect={(attemptCursor) => onPage({ ...cursors, attemptCursor })}
          >
            {detail.attempts.items.map((attempt) => (
              <WorkAttemptRow
                key={attempt.runId}
                attempt={attempt}
                base={base}
                beforeLeaving={beforeLeaving}
                canStart={canStart}
                comparison={comparison}
                slug={slug}
                taskId={detail.task.taskId}
                taskRef={taskRef}
                onUnavailable={onUnavailable}
              />
            ))}
          </WorkRelatedPage>
          <WorkRelatedPage
            current={cursors.closureCursor}
            page={detail.closures}
            title={t("closures")}
            onSelect={(closureCursor) => onPage({ ...cursors, closureCursor })}
          >
            {detail.closures.items.map((event) => (
              <WorkClosureItem
                key={event.activityId}
                beforeLeaving={beforeLeaving}
                event={event}
              />
            ))}
          </WorkRelatedPage>
          <WorkRelatedPage
            current={cursors.assignmentCursor}
            page={detail.assignments}
            title={t("assignments")}
            onSelect={(assignmentCursor) =>
              onPage({ ...cursors, assignmentCursor })
            }
          >
            {detail.assignments.items.map((assignment) => (
              <li key={assignment.activityId} className="py-2">
                <LocalTime iso={assignment.at} /> ·{" "}
                <WorkActor actor={assignment.actor} /> ·{" "}
                {assignment.previousAgentId ?? "—"}{" "}
                {assignment.previousTargetRevision !== null
                  ? `(#${assignment.previousTargetRevision})`
                  : null}
                {" → "}
                {assignment.nextAgentId ?? "—"}{" "}
                {assignment.nextTargetRevision !== null
                  ? `(#${assignment.nextTargetRevision})`
                  : null}
              </li>
            ))}
          </WorkRelatedPage>
        </>
      ) : null}
    </section>
  );
}
