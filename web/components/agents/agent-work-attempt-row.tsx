"use client";

import type { ReactElement, ReactNode } from "react";
import type {
  ProjectAgentWorkActor,
  ProjectAgentWorkAttempt,
  ProjectAgentWorkClosure,
  ProjectAgentWorkDetail,
} from "@/lib/agents/work-outcome-contract";
import type { WorkComparison } from "./work-comparison";

import { useTranslations } from "next-intl";
import Link from "next/link";

import { CursorPager } from "@/components/navigation/cursor-pager";
import { LocalTime } from "@/components/ui/local-time";
import { StatusChip, type StatusChipTone } from "@/components/ui/status-chip";

import { compactId } from "./conversation-composer";
import { ConversationEntry } from "./conversation-entry";
import { PickAttempt } from "./work-comparison";

function attemptTone(status: string): StatusChipTone {
  if (status === "Done") return "good";
  if (status === "Failed" || status === "Crashed") return "danger";
  if (status === "Running" || status === "Review") return "attention";

  return "neutral";
}

export function WorkActor({
  actor,
}: {
  actor: ProjectAgentWorkActor;
}): ReactElement {
  const t = useTranslations("agentWork");

  return (
    <span>
      {t(`actor.${actor.type}`)}
      {actor.id ? (
        <>
          {" "}
          <code className="font-mono text-xs text-mute" title={actor.id}>
            {compactId(actor.id)}
          </code>
        </>
      ) : null}
    </span>
  );
}

export function WorkClosureItem({
  event,
  beforeLeaving,
}: {
  event: ProjectAgentWorkClosure;
  beforeLeaving: (focus: string) => void;
}): ReactElement {
  const t = useTranslations("agentWork");
  const acceptance = event.acceptance;
  const focus = `work-closure-${encodeURIComponent(event.activityId)}`;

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
          id={focus}
          onNavigate={() => beforeLeaving(focus)}
        >
          {event.runId.slice(0, 8)}
        </Link>
        {" · "}
        <LocalTime iso={event.at} />
        {" · "}
        <WorkActor actor={event.actor} />
      </div>
      {acceptance ? (
        <details>
          <summary className="cursor-pointer" title={acceptance.actorUserId}>
            {t("acceptedBy", { user: compactId(acceptance.actorUserId) })} ·{" "}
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

export function WorkAttemptRow({
  base,
  canStart,
  comparison,
  taskRef,
  slug,
  taskId,
  attempt,
  beforeLeaving,
  onUnavailable,
}: {
  attempt: ProjectAgentWorkAttempt;
  comparison?: WorkComparison;
  taskRef: string;
  base: string;
  slug: string;
  canStart?: boolean;
  taskId: string;
  beforeLeaving: (focus: string) => void;
  onUnavailable?: () => void;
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

  const attemptLabel =
    attempt.primaryAttemptNumber !== null && attempt.role === "primary"
      ? t("primaryAttempt", { number: attempt.primaryAttemptNumber })
      : `${t(`role.${attempt.role}`)} · ${attempt.runId.slice(0, 8)}`;

  return (
    <li className="space-y-1 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Link
          className="font-semibold underline underline-offset-2"
          href={`/runs/${encodeURIComponent(attempt.runId)}`}
          id={focus}
          title={attempt.runId}
          onNavigate={() => beforeLeaving(focus)}
        >
          {attemptLabel}
        </Link>
        <StatusChip casing="normal" tone={attemptTone(attempt.status)}>
          {activity(`status.${attempt.status}`)}
        </StatusChip>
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
              runLabel: attemptLabel,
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
            scopeLabels={{ taskRef, runLabel: attemptLabel }}
            onUnavailable={onUnavailable}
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
              id={`${focus}-predecessor`}
              onNavigate={() => beforeLeaving(`${focus}-predecessor`)}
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
            id={`${focus}-specialist`}
            onNavigate={() => beforeLeaving(`${focus}-specialist`)}
          >
            {t(`specialist.${specialist.role}`)} ·{" "}
            {t("inputRevision", { revision: specialist.inputRevision })}
          </Link>
          {specialist.sourceTaskNumber ? (
            <Link
              className="underline"
              href={`/projects/${encodeURIComponent(slug)}/tasks/${specialist.sourceTaskNumber}`}
              id={`${focus}-source-task`}
              onNavigate={() => beforeLeaving(`${focus}-source-task`)}
            >
              {t("sourceTask")} #{specialist.sourceTaskNumber}
            </Link>
          ) : null}
          {specialist.carrierTaskNumber ? (
            <Link
              className="underline"
              href={`/projects/${encodeURIComponent(slug)}/tasks/${specialist.carrierTaskNumber}`}
              id={`${focus}-carrier-task`}
              onNavigate={() => beforeLeaving(`${focus}-carrier-task`)}
            >
              {t("role.carrier")} #{specialist.carrierTaskNumber}
            </Link>
          ) : null}
        </p>
      ) : null}
      {attempt.corrections.map((correction) => {
        const { successorRunId } = correction;

        return (
          <p key={correction.intentId}>
            {correction.reopenedCompletedTask
              ? `${t("outcome.reopened")} · `
              : null}
            {successorRunId ? (
              <Link
                className="underline"
                href={`/runs/${encodeURIComponent(successorRunId)}`}
                id={`${focus}-successor-${encodeURIComponent(successorRunId)}`}
                onNavigate={() =>
                  beforeLeaving(
                    `${focus}-successor-${encodeURIComponent(successorRunId)}`,
                  )
                }
              >
                {t("successor")} · {successorRunId.slice(0, 8)}
              </Link>
            ) : (
              t("correctionsPending")
            )}
          </p>
        );
      })}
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

export function WorkRelatedPage({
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
