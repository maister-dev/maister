"use client";

import type { ReactElement, ReactNode } from "react";
import type {
  ProjectAgentWorkActor,
  ProjectAgentWorkAttempt,
  ProjectAgentWorkClosure,
  ProjectAgentWorkDetail,
} from "@/lib/agents/work-outcome-contract";
import type { WorkDetailCursors } from "./agent-work-visit";

import { useTranslations } from "next-intl";
import Link from "next/link";
import { useEffect } from "react";

import { CursorPager } from "@/components/navigation/cursor-pager";
import { Button } from "@/components/ui/button";
import { LocalTime } from "@/components/ui/local-time";

import { ConversationEntry } from "./conversation-entry";
import { PickAttempt, type WorkComparison } from "./work-comparison";
import { useAgentWorkRead } from "./use-agent-work-read";

function Actor({ actor }: { actor: ProjectAgentWorkActor }): ReactElement {
  const t = useTranslations("agentWork");

  return (
    <span>
      {t(`actor.${actor.type}`)} {actor.id}
    </span>
  );
}

function Closure({ event }: { event: ProjectAgentWorkClosure }): ReactElement {
  const t = useTranslations("agentWork");
  const acceptance = event.acceptance;

  return (
    <li className="space-y-1 py-2">
      <div>
        <strong>{event.current ? t("current") : t("historical")}</strong>
        {" · "}
        {t(`closure.${event.cause}`)}
        {" · "}
        <Link
          className="font-mono underline"
          href={`/runs/${encodeURIComponent(event.runId)}`}
        >
          {event.runId.slice(0, 8)}
        </Link>
        {" · "}
        <LocalTime iso={event.at} />
        {" · "}
        <Actor actor={event.actor} />
      </div>
      {acceptance ? (
        <details>
          <summary className="cursor-pointer">
            {t("acceptedBy", { user: acceptance.actorUserId })} ·{" "}
            <LocalTime iso={acceptance.acceptedAt} />
          </summary>
          <p>
            {t("revisions", {
              target: acceptance.targetRevision,
              result: acceptance.resultRevision,
            })}{" "}
            · {acceptance.artifactVersion}
          </p>
          <code className="break-all">{acceptance.resultSha256}</code>
        </details>
      ) : null}
    </li>
  );
}

function WorkAttempt({
  base,
  canStart,
  comparison,
  taskRef,
  slug,
  taskId,
  attempt,
  beforeLeaving,
}: {
  attempt: ProjectAgentWorkAttempt;
  comparison?: WorkComparison;
  taskRef: string;
  base: string;
  slug: string;
  canStart?: boolean;
  taskId: string;
  beforeLeaving: (focus: string) => void;
}): ReactElement {
  const t = useTranslations("agentWork");
  const activity = useTranslations("agentActivity");
  const focus = `work-attempt-${encodeURIComponent(attempt.runId)}`;
  const specialist = attempt.specialist;
  const publication = attempt.samePullRequest;
  const discussable =
    attempt.canDiscuss ||
    (canStart &&
      ["primary", "specialist", "carrier", "helper"].includes(attempt.role) &&
      attempt.endedAt !== null &&
      ["Done", "Crashed", "Failed", "Abandoned"].includes(attempt.status));

  return (
    <li className="space-y-1 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Link
          className="font-semibold underline underline-offset-2"
          href={`/runs/${encodeURIComponent(attempt.runId)}`}
          id={focus}
          onNavigate={() => beforeLeaving(focus)}
        >
          {attempt.primaryAttemptNumber !== null && attempt.role === "primary"
            ? t("primaryAttempt", { number: attempt.primaryAttemptNumber })
            : `${t(`role.${attempt.role}`)} · ${attempt.runId.slice(0, 8)}`}
        </Link>
        <span>{activity(`status.${attempt.status}`)}</span>
        {attempt.outcomes.length ? (
          <span>
            {attempt.outcomes.map((value) => t(`outcome.${value}`)).join(", ")}
          </span>
        ) : null}
        <span>{t(`delivery.${attempt.delivery}`)}</span>
        {attempt.branch ? <code>{attempt.branch}</code> : null}
        {comparison && discussable && attempt.launchedAt ? (
          <PickAttempt
            attempt={{
              taskId,
              taskRef,
              runId: attempt.runId,
              launchedAt: attempt.launchedAt,
            }}
            comparison={comparison}
          />
        ) : null}
        {discussable ? (
          <ConversationEntry
            base={base}
            beforeLeaving={() => beforeLeaving(focus + "-discuss")}
            id={focus + "-discuss"}
            scope={{
              kind: attempt.canDiscuss ? "completed_attempt" : "settled_run",
              taskId,
              runId: attempt.runId,
            }}
          />
        ) : null}
      </div>
      <p className="text-xs text-mute">
        <LocalTime iso={attempt.launchedAt} />
        {attempt.estimated ? ` · ${activity("estimatedTime")}` : null}
        {attempt.endedAt ? (
          <>
            {" "}
            → <LocalTime iso={attempt.endedAt} />
          </>
        ) : null}
        {" · "}
        {t(`validity.${attempt.resultValidity}`)}
        {attempt.resultRevision !== null ? ` #${attempt.resultRevision}` : null}
      </p>
      {publication ? (
        <details className="text-xs">
          <summary className="cursor-pointer">
            {t("samePullRequest", { number: publication.prNumber })}
          </summary>
          <p>
            <Link
              className="underline"
              href={`/runs/${encodeURIComponent(publication.predecessorRunId)}`}
            >
              {t("primaryAttempt", {
                number: publication.predecessorAttemptNumber,
              })}
            </Link>
            {publication.predecessorGeneration !== null
              ? ` · ${t("publicationGeneration", { number: publication.predecessorGeneration })}`
              : null}
          </p>
          <p className="break-all font-mono">
            {publication.priorHead} → {publication.head}
          </p>
        </details>
      ) : null}
      {specialist ? (
        <p className="flex flex-wrap gap-x-3 text-xs">
          <Link
            className="underline"
            href={`/specialist-assignments/${encodeURIComponent(specialist.assignmentId)}`}
          >
            {t(`specialist.${specialist.role}`)} ·{" "}
            {t("inputRevision", { revision: specialist.inputRevision })}
          </Link>
          {specialist.sourceTaskNumber ? (
            <Link
              className="underline"
              href={`/projects/${slug}/tasks/${specialist.sourceTaskNumber}`}
            >
              {t("sourceTask")} #{specialist.sourceTaskNumber}
            </Link>
          ) : null}
          {specialist.carrierTaskNumber ? (
            <Link
              className="underline"
              href={`/projects/${slug}/tasks/${specialist.carrierTaskNumber}`}
            >
              {t("role.carrier")} #{specialist.carrierTaskNumber}
            </Link>
          ) : null}
        </p>
      ) : null}
      {attempt.corrections.map((correction) => (
        <p key={correction.intentId}>
          {correction.reopenedCompletedTask
            ? `${t("outcome.reopened")} · `
            : null}
          {correction.successorRunId ? (
            <Link
              className="underline"
              href={`/runs/${encodeURIComponent(correction.successorRunId)}`}
            >
              {t("successor")} · {correction.successorRunId.slice(0, 8)}
            </Link>
          ) : (
            t("correctionsPending")
          )}
        </p>
      ))}
      {attempt.evidence.length ? (
        <details>
          <summary className="cursor-pointer">{t("evidence")}</summary>
          <ul className="mt-2 space-y-1 text-xs">
            {attempt.evidence.map((source) => (
              <li
                key={JSON.stringify([source.kind, source.id, source.revision])}
              >
                <span className="text-mute">{t(`source.${source.kind}`)}</span>{" "}
                {source.label}{" "}
                {source.revision ? <code>{source.revision}</code> : null}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </li>
  );
}

function RelatedPage({
  title,
  page,
  current,
  onSelect,
  children,
}: {
  title: string;
  page: ProjectAgentWorkDetail["attempts" | "assignments" | "closures"];
  current?: string;
  onSelect: (cursor?: string) => void;
  children: ReactNode;
}): ReactElement | null {
  const t = useTranslations("agentWork");
  const common = useTranslations("common");

  if (!page.items.length && !current && !page.limitation) return null;

  return (
    <div>
      <h3 className="font-semibold">{title}</h3>
      <ul className="divide-y divide-line">{children}</ul>
      {page.limitation ? <p role="status">{t("narrow")}</p> : null}
      <CursorPager
        labels={{
          ariaLabel: title,
          first: common("firstPage"),
          next: common("nextPage"),
        }}
        onFirst={current ? () => onSelect() : undefined}
        onNext={
          page.nextCursor
            ? () => onSelect(page.nextCursor ?? undefined)
            : undefined
        }
      />
    </div>
  );
}

export function AgentWorkDetail({
  base,
  canStart,
  comparison,
  slug,
  endpoint,
  cursors,
  onPage,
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
  );
  const detail = result.kind === "ready" ? result.value : null;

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
      aria-label={taskRef}
      className="mt-4 space-y-4 border-t border-line pt-4 text-sm wrap-anywhere"
      id={panelId}
    >
      {result.kind === "pending" ? (
        <p role="status">{activity("loading")}</p>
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
        <div role="alert">
          {activity("loadError")}{" "}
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
              <dd>{detail.currentAgentId ?? "—"}</dd>
            </div>
            <div>
              <dt className="text-mute">{t("humanAssignee")}</dt>
              <dd>{detail.humanAssigneeId ?? "—"}</dd>
            </div>
          </dl>
          <RelatedPage
            current={cursors.attemptCursor}
            page={detail.attempts}
            title={t("attempts")}
            onSelect={(attemptCursor) => onPage({ ...cursors, attemptCursor })}
          >
            {detail.attempts.items.map((attempt) => (
              <WorkAttempt
                key={attempt.runId}
                attempt={attempt}
                base={base}
                beforeLeaving={beforeLeaving}
                canStart={canStart}
                comparison={comparison}
                slug={slug}
                taskId={detail.task.taskId}
                taskRef={taskRef}
              />
            ))}
          </RelatedPage>
          <RelatedPage
            current={cursors.closureCursor}
            page={detail.closures}
            title={t("closures")}
            onSelect={(closureCursor) => onPage({ ...cursors, closureCursor })}
          >
            {detail.closures.items.map((event) => (
              <Closure key={event.activityId} event={event} />
            ))}
          </RelatedPage>
          <RelatedPage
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
                <Actor actor={assignment.actor} /> ·{" "}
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
          </RelatedPage>
        </>
      ) : null}
    </section>
  );
}
