import type { ReactElement } from "react";
import type { NodeAttemptOutputRepairPublic } from "@/lib/flows/graph/output-repair";

import clsx from "clsx";

import {
  AttemptFailure,
  type AttemptFailureLabels,
} from "@/components/runs/attempt-failure";
import { OutputRepairSummary } from "@/components/runs/output-repair-summary";

export interface TimelineGateView {
  gateId: string;
  kind: string;
  mode: string;
  status: string;
  verdict: { verdict: string } | null;
  stale: boolean;
  endedAt: string | null;
}

export interface TimelineHandoffView {
  ownerUserId: string;
  ownerName: string | null;
  ownerEmail: string | null;
  baseRef: string | null;
  returnedCommits: string | null;
  returnedDiff: string | null;
}

export interface TimelineAssignmentEventView {
  id: string;
  assignmentId: string;
  actionKind: string;
  title: string;
  eventKind: string;
  fromStatus: string | null;
  toStatus: string | null;
  actorLabel: string | null;
  actorKind: string | null;
  nodeId: string | null;
  stepId: string | null;
  createdAt: string;
}

export interface TimelineEntry {
  nodeAttemptId: string;
  nodeId: string;
  nodeType: string;
  attempt: number;
  status: string;
  errorCode: string | null;
  exitCode: number | null;
  decision: string | null;
  reworkFromNode: string | null;
  acpSessionId: string | null;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheCreation: number;
    total: number;
  };
  gates: TimelineGateView[];
  handoff: TimelineHandoffView | null;
  workspacePolicy?: string | null;
  sessionPolicy?: string | null;
  sessionFallback?: boolean;
  outputRepair?: NodeAttemptOutputRepairPublic | null;
}

export interface TimelineLabels {
  failure: AttemptFailureLabels;
  title: string;
  staleGate: string;
  currentGate: string;
  rerunRequired: string;
  handoff: string;
  claimedBy: string;
  elapsed: string;
  returnedCommits: string;
  returnedDiff: string;
  assignmentLedger: string;
  assignmentActor: string;
  assignmentSystemActor: string;
  duration: string;
  tokenTotal: string;
  empty: string;
  decisionLabel: (decision: string) => string;
}

export interface RunTimelineProps {
  entries: TimelineEntry[];
  assignmentEvents: TimelineAssignmentEventView[];
  labels: TimelineLabels;
  locale: string;
}

function ownerLabel(h: TimelineHandoffView): string {
  return h.ownerName ?? h.ownerEmail ?? h.ownerUserId;
}

function formatDuration(durationMs: number | null): string {
  if (durationMs === null) return "-";
  const seconds = Math.round(durationMs / 1000);

  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);

  if (minutes < 60) return `${minutes}m`;

  return `${Math.round(minutes / 60)}h`;
}

function formatTokens(locale: string, tokens: number): string {
  return new Intl.NumberFormat(locale).format(tokens);
}

function GateRow({
  gate,
  labels,
}: {
  gate: TimelineGateView;
  labels: TimelineLabels;
}): ReactElement {
  return (
    <li className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
      <span
        className={clsx(
          "flex-none rounded-[3px] border px-[5px] py-px text-[9px] font-bold uppercase tracking-[0.12em]",
          gate.stale
            ? "border-line bg-ivory text-mute line-through"
            : gate.status === "passed"
              ? "border-[color-mix(in_oklab,var(--accent-4)_40%,var(--line))] bg-accent-4-soft text-accent-4"
              : gate.status === "failed"
                ? "border-amber-line bg-amber-soft text-amber"
                : "border-line bg-paper text-mute",
        )}
      >
        {gate.status}
      </span>
      <span
        className={clsx(
          "min-w-0 truncate",
          gate.stale ? "text-mute line-through" : "text-ink-2",
        )}
      >
        {gate.gateId}
        <span className="text-mute"> · {gate.kind}</span>
      </span>
      {gate.stale ? (
        <span className="flex-none rounded-full border border-amber-line bg-amber-soft px-2 py-[2px] text-[9px] font-bold uppercase tracking-[0.06em] text-amber">
          {labels.rerunRequired}
        </span>
      ) : null}
    </li>
  );
}

function HandoffBlock({
  handoff,
  startedAt,
  labels,
}: {
  handoff: TimelineHandoffView;
  startedAt: string;
  labels: TimelineLabels;
}): ReactElement {
  return (
    <div className="mt-2 rounded-[8px] border border-[color-mix(in_oklab,var(--accent-4)_30%,var(--line))] bg-accent-4-soft/40 p-3">
      <div className="flex flex-wrap items-center gap-2 font-mono text-[10.5px] uppercase tracking-[0.1em] text-accent-4">
        <span className="font-bold">{labels.handoff}</span>
        <span className="text-mute normal-case tracking-normal">
          {labels.claimedBy} {ownerLabel(handoff)}
        </span>
        {handoff.baseRef ? (
          <span className="text-mute normal-case tracking-normal">
            · {handoff.baseRef}
          </span>
        ) : null}
        <span
          suppressHydrationWarning
          className="text-mute normal-case tracking-normal"
        >
          · {labels.elapsed} {new Date(startedAt).toLocaleString()}
        </span>
      </div>

      {handoff.returnedCommits ? (
        <div className="mt-2">
          <div className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-mute">
            {labels.returnedCommits}
          </div>
          <pre className="mt-1 overflow-auto rounded-[6px] border border-line-soft bg-paper p-2 font-mono text-[11px] leading-[1.5] text-ink-2">
            {handoff.returnedCommits}
          </pre>
        </div>
      ) : null}

      {handoff.returnedDiff ? (
        <div className="mt-2">
          <div className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-mute">
            {labels.returnedDiff}
          </div>
          <pre className="mt-1 max-h-[420px] overflow-auto rounded-[6px] border border-line-soft bg-ivory p-2 font-mono text-[11px] leading-[1.5] text-ink-2">
            {handoff.returnedDiff}
          </pre>
        </div>
      ) : null}
    </div>
  );
}

function EntryCard({
  entry,
  labels,
  locale,
}: {
  entry: TimelineEntry;
  labels: TimelineLabels;
  locale: string;
}): ReactElement {
  const isStale = entry.status === "Stale";

  return (
    <li
      className={clsx(
        "rounded-[10px] border px-3.5 py-3",
        isStale
          ? "border-line bg-[color-mix(in_oklab,var(--ivory)_40%,var(--paper))] opacity-85"
          : "border-line bg-paper",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex min-w-0 items-center gap-2 font-mono text-[12.5px] font-bold tracking-[-0.005em] text-ink">
          <span
            className={clsx("truncate", isStale && "line-through text-mute")}
          >
            {entry.nodeId}
          </span>
          <span className="flex-none rounded-full border border-line bg-ivory px-2 py-[2px] font-mono text-[9px] font-semibold uppercase tracking-[0.08em] text-mute">
            #{entry.attempt}
          </span>
          <span className="flex-none font-mono text-[10px] uppercase tracking-[0.08em] text-mute">
            {entry.nodeType}
          </span>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 font-mono text-[10px]">
          <span className="rounded-full border border-line bg-ivory px-2 py-[2px] font-semibold tracking-[0.04em] text-mute">
            {labels.duration}: {formatDuration(entry.durationMs)}
          </span>
          <span className="rounded-full border border-line bg-ivory px-2 py-[2px] font-semibold tracking-[0.04em] text-mute">
            {labels.tokenTotal}: {formatTokens(locale, entry.tokens.total)}
          </span>
          {entry.decision ? (
            <span className="rounded-full border border-amber-line bg-amber-soft px-2 py-[2px] font-bold uppercase tracking-[0.06em] text-amber">
              {labels.decisionLabel(entry.decision)}
            </span>
          ) : null}
          <span
            className={clsx(
              "rounded-full border px-2 py-[2px] font-semibold uppercase tracking-[0.06em]",
              isStale
                ? "border-line bg-ivory text-mute"
                : "border-line bg-paper text-ink-2",
            )}
          >
            {entry.status}
          </span>
        </div>
      </div>

      <AttemptFailure
        errorCode={entry.errorCode}
        exitCode={entry.exitCode}
        labels={labels.failure}
        status={entry.status}
      />
      {entry.outputRepair ? (
        <div className="mt-2">
          <OutputRepairSummary
            outputRepair={entry.outputRepair}
            sessionFallback={entry.sessionFallback}
            sessionPolicy={entry.sessionPolicy}
            workspacePolicy={entry.workspacePolicy}
          />
        </div>
      ) : null}
      {entry.acpSessionId ? (
        <div className="mt-1 font-mono text-[10px] text-mute">
          ↪ {entry.acpSessionId}
        </div>
      ) : null}

      {entry.gates.length > 0 ? (
        <ul className="mt-2 flex flex-col gap-1.5">
          {entry.gates.map((g) => (
            <GateRow key={g.gateId} gate={g} labels={labels} />
          ))}
        </ul>
      ) : null}

      {entry.handoff ? (
        <HandoffBlock
          handoff={entry.handoff}
          labels={labels}
          startedAt={entry.startedAt}
        />
      ) : null}
    </li>
  );
}

function actorText(
  event: TimelineAssignmentEventView,
  labels: TimelineLabels,
): string {
  if (event.actorLabel) return event.actorLabel;
  if (event.actorKind === "system") return labels.assignmentSystemActor;

  return labels.assignmentActor;
}

function AssignmentEventRow({
  event,
  labels,
}: {
  event: TimelineAssignmentEventView;
  labels: TimelineLabels;
}): ReactElement {
  const statusText =
    event.fromStatus || event.toStatus
      ? `${event.fromStatus ?? "none"} -> ${event.toStatus ?? "none"}`
      : null;

  return (
    <li className="rounded-[8px] border border-line bg-ivory px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 font-mono text-[11px] text-ink-2">
          <span className="font-bold uppercase tracking-[0.08em] text-ink">
            {event.eventKind}
          </span>
          <span className="text-mute"> · {event.actionKind}</span>
          <span className="text-mute"> · {event.title}</span>
          {(event.nodeId ?? event.stepId) ? (
            <span className="text-mute"> · {event.nodeId ?? event.stepId}</span>
          ) : null}
        </div>
        <div className="flex flex-none flex-wrap items-center gap-2 font-mono text-[10px] text-mute">
          <span>{actorText(event, labels)}</span>
          {statusText ? <span>{statusText}</span> : null}
          <span suppressHydrationWarning>
            {new Date(event.createdAt).toLocaleString()}
          </span>
        </div>
      </div>
    </li>
  );
}

export function RunTimeline({
  assignmentEvents,
  entries,
  labels,
  locale,
}: RunTimelineProps): ReactElement {
  const hasEntries = entries.length > 0;
  const hasAssignmentEvents = assignmentEvents.length > 0;

  return (
    <section className="mt-8">
      <h2 className="mb-3 font-sans text-[14px] font-bold tracking-[-0.01em] text-ink">
        {labels.title}
      </h2>
      {!hasEntries && !hasAssignmentEvents ? (
        <p className="rounded-[14px] border border-dashed border-line p-6 text-center font-mono text-[12px] text-mute">
          {labels.empty}
        </p>
      ) : null}
      {hasEntries ? (
        <ol className="flex flex-col gap-2.5">
          {entries.map((entry) => (
            <EntryCard
              key={entry.nodeAttemptId}
              entry={entry}
              labels={labels}
              locale={locale}
            />
          ))}
        </ol>
      ) : null}
      {hasAssignmentEvents ? (
        <details className="mt-4" data-testid="assignment-ledger">
          <summary className="mb-2 cursor-pointer font-mono text-[10px] font-bold uppercase tracking-[0.12em] text-mute">
            {labels.assignmentLedger}
          </summary>
          <ol className="flex flex-col gap-1.5">
            {assignmentEvents.map((event) => (
              <AssignmentEventRow
                key={event.id}
                event={event}
                labels={labels}
              />
            ))}
          </ol>
        </details>
      ) : null}
    </section>
  );
}
