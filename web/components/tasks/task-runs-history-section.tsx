import type { TaskRunArtifactLabels } from "@/components/tasks/task-run-artifact";
import type { ReactElement } from "react";
import type { getTaskDetail } from "@/lib/queries/task-detail";
import type { DeliveryPolicyStrategy } from "@/lib/runs/delivery-policy";

type TaskDetail = NonNullable<Awaited<ReturnType<typeof getTaskDetail>>>;

import Link from "next/link";

import { isDeliveryPolicyStrategy } from "@/components/runs/delivery-strategy-label";
import { RunTimingFacts } from "@/components/runs/run-timing-detail";
import { ConversationEntry } from "@/components/agents/conversation-entry";
import {
  conversationBase,
  runDiscussionKind,
} from "@/components/agents/conversation-request";
import { TaskRunArtifactView } from "@/components/tasks/task-run-artifact";
import { LocalTime } from "@/components/ui/local-time";
import { isTerminalRunStatus } from "@/lib/runs/run-status-sets";
import { formatDurationMs } from "@/lib/format/duration";
import { formatTokenCount } from "@/lib/runs/cost-summary-facts";

export type TaskRunsHistoryLabels = {
  title: string;
  countBadge: string;
  tokensLine: string;
  empty: string;
  attempt: string;
  legacyAttempt: string;
  agent: string;
  flow: string;
  agentTarget: string;
  runnerModel: string;
  status: string;
  delivery: string;
  duration: string;
  execution: string;
  tokenTotal: string;
  started: string;
  ended: string;
  links: string;
  open: string;
  resolvingBadge: string;
  returnedFrom: string;
  strategies: Record<DeliveryPolicyStrategy, string>;
  durationUnits: { h: string; min: string; s: string };
  artifactLabels: TaskRunArtifactLabels;
};

export function TaskRunsHistorySection({
  discussableAgentIds = [],
  discussionTaskId,
  slug,
  taskNumber,
  runs,
  runCount,
  locale,
  statusLabelFor,
  labels,
}: {
  slug: string;
  taskNumber: number;
  discussableAgentIds?: readonly string[];
  discussionTaskId?: string;
  runs: TaskDetail["runs"];
  runCount: number;
  locale: string;
  statusLabelFor: (status: string) => string;
  labels: TaskRunsHistoryLabels;
}): ReactElement {
  return (
    <section className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-[12px] font-semibold uppercase tracking-[0.08em] text-mute">
          {labels.title}
        </h2>
        {runCount > 0 ? (
          <div className="flex items-center gap-2">
            <span className="rounded-full border border-line bg-ivory px-2 py-[2px] font-mono text-[10px] font-bold tracking-[0.04em] text-ink-2">
              {labels.countBadge}
            </span>
          </div>
        ) : null}
      </div>
      {runCount > 0 ? (
        <p
          className="m-0 font-mono text-[11px] tabular-nums text-mute"
          data-testid="task-run-aggregates"
        >
          {labels.tokensLine}
        </p>
      ) : null}
      {runs.length === 0 ? (
        <p className="text-[13px] text-mute">{labels.empty}</p>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-line">
          <table className="w-full min-w-[860px] text-left text-[12px]">
            <thead>
              <tr className="border-b border-line bg-ivory text-[11px] uppercase tracking-[0.08em] text-mute">
                <th className="px-3 py-2 font-semibold">{labels.attempt}</th>
                <th className="px-3 py-2 font-semibold">{labels.flow}</th>
                <th className="px-3 py-2 font-semibold">
                  {labels.runnerModel}
                </th>
                <th className="px-3 py-2 font-semibold">{labels.status}</th>
                <th className="px-3 py-2 font-semibold">{labels.delivery}</th>
                <th className="px-3 py-2 text-right font-semibold tabular-nums">
                  {labels.duration}
                </th>
                <th className="px-3 py-2 text-right font-semibold tabular-nums">
                  {labels.execution}
                </th>
                <th className="px-3 py-2 text-right font-semibold tabular-nums">
                  {labels.tokenTotal}
                </th>
                <th className="px-3 py-2 font-semibold">{labels.started}</th>
                <th className="px-3 py-2 font-semibold">{labels.ended}</th>
                <th className="px-3 py-2 font-semibold">{labels.links}</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => (
                <tr key={run.id} className="border-b border-line-soft">
                  <td className="px-3 py-2 font-mono">
                    <div>
                      {run.primaryAttemptNumber === null ||
                      run.primaryAttemptNumber === undefined
                        ? labels.legacyAttempt
                        : `#${run.primaryAttemptNumber}`}
                    </div>
                    {run.predecessorRunId ? (
                      <Link
                        className="text-[10.5px] text-mute hover:text-amber hover:underline"
                        data-testid="task-run-predecessor-link"
                        href={`/runs/${run.predecessorRunId}`}
                      >
                        {labels.returnedFrom} {run.predecessorRunId.slice(0, 8)}
                      </Link>
                    ) : null}
                  </td>
                  <td className="px-3 py-2 font-mono">
                    {run.runKind === "agent" && run.sourceAgentId ? (
                      <Link
                        className="underline underline-offset-2"
                        href={`/projects/${encodeURIComponent(slug)}/agents/${encodeURIComponent(run.sourceAgentId)}?tab=work&taskNumber=${taskNumber}`}
                      >
                        {labels.agent} · {run.agentName ?? run.sourceAgentId}
                      </Link>
                    ) : (
                      (run.flowRef ??
                      (run.agentName
                        ? `${labels.agentTarget} · ${run.agentName}`
                        : "—"))
                    )}
                  </td>
                  <td className="px-3 py-2 font-mono">
                    {run.runnerModel ?? "—"}
                  </td>
                  <td className="px-3 py-2">
                    <span className="rounded-full border border-line bg-ivory px-2 py-0.5 font-mono text-[10.5px] font-semibold">
                      {statusLabelFor(run.status)}
                    </span>
                    {run.resolving ? (
                      <span
                        className="ml-1.5 font-mono text-[10px] font-semibold text-good"
                        data-testid="task-run-resolving"
                      >
                        {labels.resolvingBadge}
                      </span>
                    ) : null}
                  </td>
                  <td className="px-3 py-2">
                    {run.delivery.artifact.kind !== "report" ? (
                      <div className="font-mono text-[10.5px] text-mute">
                        {run.delivery.strategy === "local_merge"
                          ? labels.strategies.merge
                          : isDeliveryPolicyStrategy(run.delivery.strategy)
                            ? labels.strategies[run.delivery.strategy]
                            : (run.delivery.strategy ?? "—")}
                      </div>
                    ) : null}
                    <TaskRunArtifactView
                      artifact={run.delivery.artifact}
                      labels={labels.artifactLabels}
                    />
                  </td>
                  <td className="px-3 py-2 text-right font-mono tabular-nums">
                    {formatDurationMs(
                      run.timing?.durationMs ?? null,
                      labels.durationUnits,
                    )}
                  </td>
                  <td className="px-3 py-2 text-right font-mono">
                    {run.timing ? (
                      <RunTimingFacts
                        testId={`task-run-timing-${run.id}`}
                        timing={run.timing}
                      />
                    ) : (
                      "—"
                    )}
                  </td>
                  <td className="px-3 py-2 text-right font-mono tabular-nums">
                    {run.tokenTotal === null
                      ? "—"
                      : formatTokenCount(locale, run.tokenTotal)}
                  </td>
                  <td className="px-3 py-2 font-mono">
                    <LocalTime iso={run.startedAt} />
                  </td>
                  <td className="px-3 py-2 font-mono">
                    <LocalTime iso={run.endedAt} />
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <Link
                        className="text-amber hover:underline"
                        href={`/runs/${run.id}`}
                      >
                        {labels.open}
                      </Link>
                      {discussionTaskId &&
                      run.runKind === "agent" &&
                      run.sourceAgentId &&
                      discussableAgentIds.includes(run.sourceAgentId) &&
                      isTerminalRunStatus(run.status) ? (
                        <ConversationEntry
                          base={conversationBase(slug, run.sourceAgentId)}
                          id={`task-history-discuss-${run.id}`}
                          scope={{
                            kind: runDiscussionKind(run),
                            taskId: discussionTaskId,
                            runId: run.id,
                          }}
                          scopeLabels={{ runLabel: run.id.slice(0, 8) }}
                        />
                      ) : null}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
