import type { TaskRunArtifactLabels } from "@/components/tasks/task-run-artifact";
import type { ReactElement } from "react";
import type { TaskEditableTarget } from "@/components/board/task-card-editing";
import type { TaskHeaderActionsLabels } from "@/components/tasks/task-header-actions";
import type { loadTaskDetailPageData } from "@/lib/queries/task-detail-page";
import type {
  TaskPrimaryAction,
  TaskSecondaryAction,
} from "@/lib/tasks/task-next-action";

import { ChevronRightIcon } from "@heroicons/react/24/outline";
import Link from "next/link";

import { TaskInlineEditableField } from "@/components/board/task-card-editing";
import { TaskClarificationHistory } from "@/components/board/task-clarification-history";
import { TaskUserClarifications } from "@/components/board/task-user-clarifications";
import { RelationsEditor } from "@/components/social/relations-editor";
import { TaskDetailPromptEditor } from "@/components/social/task-detail-prompt-editor";
import { TaskHeaderActions } from "@/components/tasks/task-header-actions";
import {
  TaskNonCodeReportReviewCard,
  TaskResultCard,
  type TaskResultCardLabels,
} from "@/components/tasks/task-result-card";
import {
  TaskReturnAction,
  type TaskReturnActionLabels,
} from "@/components/tasks/task-return-action";
import { TaskSourceChip } from "@/components/tasks/task-source-chip";
import { TaskSourceDetach } from "@/components/tasks/task-source-detach";

type LoadedTaskPageData = NonNullable<
  Awaited<ReturnType<typeof loadTaskDetailPageData>>
>;

// D10: a longer statement opens collapsed to a preview.
const STATEMENT_PREVIEW_LINES = 8;

export type TaskDetailHeaderLabels = {
  statusBadge: string;
  sourceKindLabel: string;
  sourceDetach: {
    detach: string;
    title: string;
    body: string;
    cancel: string;
    confirm: string;
    detaching: string;
    error: string;
  };
  triaged: string;
  flagged: string;
  confidence: string | null;
  headerActions: TaskHeaderActionsLabels;
  artifactLabels: TaskRunArtifactLabels;
  resultCard: TaskResultCardLabels;
  returnAction: TaskReturnActionLabels;
  completionRefused: string | null;
  statementShowFull: string;
  clarificationHistory: Parameters<typeof TaskClarificationHistory>[0]["labels"];
  userClarifications: Parameters<typeof TaskUserClarifications>[0]["labels"];
  relations: Parameters<typeof RelationsEditor>[0]["labels"];
};

export function TaskDetailHeader({
  slug,
  userId,
  detail,
  canAct,
  canReturn,
  discussableAgentIds = [],
  participantAgentIds = [],
  editableTask,
  launchDisabledReason,
  hasPrimaryReservation,
  trackHelper,
  launchStatusLabel,
  forceLaunchDisabledReason,
  latestRun,
  latestPr,
  resolvingRun,
  manualAgents,
  nextAction,
  qualification,
  nameById,
  recipientEligibleById,
  labels,
}: {
  slug: string;
  userId: string;
  detail: LoadedTaskPageData["detail"];
  canAct: boolean;
  canReturn: boolean;
  discussableAgentIds?: readonly string[];
  participantAgentIds?: readonly string[];
  editableTask: TaskEditableTarget;
  launchDisabledReason?: string;
  hasPrimaryReservation?: boolean;
  trackHelper?: boolean;
  launchStatusLabel?: string;
  forceLaunchDisabledReason?: string;
  latestRun: LoadedTaskPageData["detail"]["runs"][number] | null;
  latestPr: { url: string; number?: number | null } | null;
  resolvingRun: LoadedTaskPageData["detail"]["runs"][number] | null;
  manualAgents: LoadedTaskPageData["manualAgents"];
  nextAction: {
    primary: TaskPrimaryAction;
    secondary: TaskSecondaryAction[];
  };
  qualification: LoadedTaskPageData["qualification"];
  nameById: Record<string, string>;
  recipientEligibleById: Record<string, boolean>;
  labels: TaskDetailHeaderLabels;
}): ReactElement {
  return (
    <header className="flex flex-col gap-3">
      <div className="flex flex-col gap-2 border-b border-line-soft pb-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-wrap items-center gap-2 font-mono text-[11px] text-mute">
          <Link className="hover:text-amber" href={`/projects/${slug}`}>
            {detail.project.name}
          </Link>
          <span>/</span>
          <span className="rounded border border-line bg-ivory px-1.5 py-px font-semibold text-ink">
            {detail.keyRef}
          </span>
          <span className="rounded border border-line px-1.5 py-px uppercase tracking-[0.08em]">
            {labels.statusBadge}
          </span>
          {detail.task.source ? (
            <TaskSourceChip
              kindLabel={labels.sourceKindLabel}
              source={detail.task.source}
            />
          ) : null}
          {detail.task.source && canAct ? (
            <TaskSourceDetach
              labels={labels.sourceDetach}
              slug={slug}
              taskNumber={detail.task.number}
            />
          ) : null}
          {detail.task.triageStatus === "triaged" ? (
            <span className="rounded border border-line bg-ivory px-1.5 py-px font-semibold uppercase tracking-[0.08em] text-accent-4">
              {labels.triaged}
            </span>
          ) : null}
          {detail.task.triageStatus === "flagged" ? (
            <span className="rounded border border-attention/40 bg-attention-soft px-1.5 py-px font-semibold uppercase tracking-[0.08em] text-attention">
              {labels.flagged}
            </span>
          ) : null}
          {labels.confidence ? (
            <span className="rounded border border-line px-1.5 py-px uppercase tracking-[0.08em] text-mute">
              {labels.confidence}
            </span>
          ) : null}
          {launchStatusLabel ? (
            <span
              className="rounded border border-line bg-ivory px-1.5 py-px font-semibold text-ink-2"
              data-testid="task-detail-launch-status"
            >
              {launchStatusLabel}
            </span>
          ) : null}
        </div>
        <TaskHeaderActions
          canAct={canAct}
          detail={detail}
          discussableAgentIds={discussableAgentIds}
          editableTask={editableTask}
          forceLaunchDisabledReason={forceLaunchDisabledReason}
          labels={labels.headerActions}
          latestPr={latestPr}
          latestRun={latestRun}
          launchDisabledReason={launchDisabledReason}
          hasPrimaryReservation={hasPrimaryReservation}
          trackHelper={trackHelper}
          manualAgents={manualAgents}
          nextAction={nextAction}
          participantAgentIds={participantAgentIds}
          qualification={qualification}
          slug={slug}
        />
      </div>
      <div
        aria-level={1}
        className="w-full min-w-0 text-[22px] font-semibold leading-tight text-ink"
        role="heading"
      >
        <TaskInlineEditableField
          key={detail.task.id}
          canEdit={canAct}
          className="min-w-0"
          expectedRevision={detail.task.revision}
          field="title"
          slug={slug}
          taskNumber={detail.task.number}
          value={detail.task.title}
        />
      </div>
      {detail.task.status === "Done" ? (
        <TaskResultCard
          artifactLabels={labels.artifactLabels}
          canAct={canAct}
          discussableAgentIds={discussableAgentIds}
          labels={labels.resultCard}
          resolvingRun={resolvingRun}
          retainedReport={detail.latestAgentReport}
          returnActionLabels={canReturn && resolvingRun?.id === latestRun?.id ? labels.returnAction : undefined}
          task={{ slug, id: detail.task.id, assignedAgent: detail.task.assignedAgent }}
        />
      ) : detail.latestAgentReport?.obligation === "non_code_report" ? (
        <TaskNonCodeReportReviewCard
          assignedAgent={detail.task.assignedAgent}
          canAct={canAct}
          discussableAgentIds={discussableAgentIds}
          reportRun={latestRun}
          taskId={detail.task.id}
          expectedRevision={detail.task.revision}
          labels={labels.resultCard}
          report={detail.latestAgentReport}
          returnActionLabels={
            canReturn && latestRun?.id === detail.latestAgentReport.runId
              ? labels.returnAction
              : undefined
          }
          slug={slug}
          taskNumber={detail.task.number}
        />
      ) : canReturn && latestRun ? (
        <div
          className="rounded-lg border border-line bg-paper p-3"
          data-testid="task-agent-review-return-bar"
        >
          <TaskReturnAction labels={labels.returnAction} runId={latestRun.id} />
        </div>
      ) : null}
      {labels.completionRefused ? (
        <p
          className="rounded-lg border border-attention/40 bg-attention-soft px-3 py-2 text-[12px] text-attention"
          data-testid="task-completion-refusal"
          role="status"
        >
          {labels.completionRefused}
        </p>
      ) : null}
      <details
        className="group/statement rounded-lg border border-line-soft bg-paper p-3"
        data-testid="task-statement"
        open={
          detail.task.status !== "Done" &&
          detail.task.prompt.split("\n").length <= STATEMENT_PREVIEW_LINES
        }
      >
        <summary className="flex cursor-pointer list-none items-start gap-2 [&::-webkit-details-marker]:hidden">
          <ChevronRightIcon
            aria-hidden="true"
            className="mt-1 h-3.5 w-3.5 flex-none text-mute transition-transform group-open/statement:rotate-90"
          />
          <span className="min-w-0 flex-1">
            <span className="line-clamp-3 whitespace-pre-line text-[13px] text-ink-2 group-open/statement:hidden">
              {detail.task.prompt}
            </span>
            <span className="mt-1 block font-mono text-[11px] text-amber group-open/statement:mt-0">
              {labels.statementShowFull}
            </span>
          </span>
        </summary>
        <div className="mt-2">
          <TaskDetailPromptEditor
            key={detail.task.id}
            canEdit={canAct}
            expectedRevision={detail.task.revision}
            prompt={detail.task.prompt}
            slug={slug}
            taskNumber={detail.task.number}
          />
        </div>
      </details>
      <TaskClarificationHistory
        awaitingClarification={detail.task.awaitingClarification}
        history={detail.task.clarifications}
        visibleRunIds={new Set(detail.runs.map((run) => run.id))}
        labels={labels.clarificationHistory}
      />
      <TaskUserClarifications
        canAct={canAct}
        history={detail.task.clarifications}
        labels={labels.userClarifications}
        nameById={nameById}
        recipientEligibleById={recipientEligibleById}
        slug={slug}
        taskNumber={detail.task.number}
        userId={userId}
      />
      <RelationsEditor
        collapsedForm
        canEdit={canAct}
        labels={labels.relations}
        relationCandidates={detail.relationCandidates}
        relations={detail.relations}
        slug={slug}
        taskNumber={detail.task.number}
      />
    </header>
  );
}
