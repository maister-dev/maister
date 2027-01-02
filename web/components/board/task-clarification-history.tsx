import type { TaskClarificationHistory as TaskClarificationHistoryRow } from "@/lib/queries/task-clarifications";
import type { ReactElement } from "react";

import Link from "next/link";

export type TaskClarificationHistoryLabels = {
  openRun?: string;
  openSuccessorRun?: string;
  reasonLabels?: Readonly<Record<string, string>>;
  title: string;
  awaiting: string;
  question: string;
  answer: string;
  viaToken?: string;
  dispositionLabels?: Partial<
    Record<"resume" | "new_attempt" | "record_only", string>
  >;
  outcomeLabels?: Partial<
    Record<
      "pending" | "queued" | "continued" | "refused" | "skipped" | "terminal",
      string
    >
  >;
};

const DEFAULT_DISPOSITION_LABELS: Record<
  "resume" | "new_attempt" | "record_only",
  string
> = {
  resume: "Resume session",
  new_attempt: "New attempt",
  record_only: "Record only",
};

const DEFAULT_OUTCOME_LABELS: Record<
  "pending" | "queued" | "continued" | "refused" | "skipped" | "terminal",
  string
> = {
  pending: "Awaiting confirmation",
  queued: "Resume queued",
  continued: "Continued",
  refused: "Action required",
  skipped: "Paused",
  terminal: "Ended",
};

type TaskClarificationHistoryProps = {
  awaitingClarification: boolean;
  history: readonly TaskClarificationHistoryRow[];
  visibleRunIds?: ReadonlySet<string>;
  labels: TaskClarificationHistoryLabels;
};

function answeredHistory(
  history: readonly TaskClarificationHistoryRow[],
): TaskClarificationHistoryRow[] {
  return history
    .filter(
      (clarification) =>
        clarification.originKind === "agent_run" &&
        clarification.answeredAt !== null &&
        clarification.supersededAt === null &&
        clarification.answer !== null,
    )
    .toSorted(
      (left, right) => left.seq - right.seq || left.id.localeCompare(right.id),
    );
}

function formatAnswer(answer: unknown): string {
  return JSON.stringify(answer) ?? "null";
}

export function TaskClarificationHistory({
  awaitingClarification,
  history,
  visibleRunIds,
  labels,
}: TaskClarificationHistoryProps): ReactElement | null {
  const answered = answeredHistory(history);
  const active = history.filter(
    (row) =>
      row.originKind === "agent_run" &&
      row.status === "open" &&
      row.activeQuestion &&
      row.supersededAt === null,
  );

  if (!awaitingClarification && answered.length === 0) return null;

  return (
    <section
      className="flex flex-col gap-2 rounded-lg border border-line-soft bg-paper p-3"
      data-testid="task-clarification-history"
    >
      <h2 className="text-[12px] font-semibold uppercase tracking-[0.08em] text-mute">
        {labels.title}
      </h2>
      {awaitingClarification ? (
        <p
          className="w-fit rounded border border-attention/40 bg-attention-soft px-2 py-1 font-mono text-[10px] font-semibold text-attention"
          data-testid="task-awaiting-clarification"
        >
          {labels.awaiting}
        </p>
      ) : null}
      {active.map((row) => (
        <article
          key={row.id}
          className="grid gap-1"
          data-testid="task-active-clarification"
        >
          <p className="whitespace-pre-wrap break-words text-xs text-ink">
            {row.question}
          </p>
          {row.originRunId && labels.openRun ? (
            <Link
              className="w-fit text-xs font-semibold text-accent-2 underline"
              href={"/runs/" + row.originRunId}
            >
              {labels.openRun}
            </Link>
          ) : null}
        </article>
      ))}
      {answered.map((clarification) => (
        <article
          key={clarification.id}
          className="flex flex-col gap-1 border-t border-dashed border-line-soft pt-2 first:border-t-0 first:pt-0"
        >
          <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-mute">
            {labels.question}
          </p>
          <p className="text-[12px] text-ink">{clarification.question}</p>
          <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-mute">
            {labels.answer}
          </p>
          <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded border border-line-soft bg-ivory p-2 font-mono text-[11px] text-ink-2">
            {formatAnswer(clarification.answer)}
          </pre>
          {clarification.chosenDisposition ||
          clarification.continuationOutcome ? (
            <div
              className="flex flex-wrap items-center gap-1.5"
              data-testid="task-clarification-continuation-state"
            >
              {clarification.chosenDisposition ? (
                <span className="rounded border border-line bg-ivory px-1.5 py-0.5 font-mono text-[10px] font-semibold text-ink-2">
                  {labels.dispositionLabels?.[
                    clarification.chosenDisposition
                  ] ??
                    DEFAULT_DISPOSITION_LABELS[clarification.chosenDisposition]}
                </span>
              ) : null}
              {clarification.continuationOutcome ? (
                <span className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                  clarification.continuationOutcome === "refused" ||
                  (clarification.continuationOutcome === "skipped" && clarification.continuationReason !== "explicit_end")
                    ? "border-attention/40 bg-attention-soft text-attention"
                    : "border-line bg-ivory text-ink-2"
                }`}>
                  {clarification.continuationReason === "explicit_end"
                    ? labels.outcomeLabels?.terminal ?? DEFAULT_OUTCOME_LABELS.terminal
                    : labels.outcomeLabels?.[clarification.continuationOutcome] ??
                      DEFAULT_OUTCOME_LABELS[clarification.continuationOutcome]}
                </span>
              ) : null}
              {clarification.continuationReason &&
              labels.reasonLabels && Object.hasOwn(labels.reasonLabels, clarification.continuationReason) ? (
                <span className="text-xs text-ink-2">
                  {labels.reasonLabels[clarification.continuationReason]}
                </span>
              ) : null}
              {clarification.successorRunId && labels.openSuccessorRun &&
              clarification.successorRunId !== clarification.originRunId &&
              visibleRunIds?.has(clarification.successorRunId) ? (
                <Link
                  className="text-xs font-semibold text-accent-2 underline"
                  href={"/runs/" + clarification.successorRunId}
                >
                  {labels.openSuccessorRun}
                </Link>
              ) : null}
            </div>
          ) : null}
          {clarification.answerAttribution?.answeredVia === "personal_token" ? (
            <p
              className="m-0 text-sm text-mute"
              title={clarification.answerAttribution.tokenLabel}
            >
              {labels.viaToken}
            </p>
          ) : null}
          {clarification.additionalNote ? (
            <p className="m-0 whitespace-pre-wrap text-sm text-ink-2">
              {clarification.additionalNote}
            </p>
          ) : null}
        </article>
      ))}
    </section>
  );
}
