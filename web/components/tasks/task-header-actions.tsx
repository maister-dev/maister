import type { ReactElement, ReactNode } from "react";
import type { TaskEditableTarget } from "@/components/board/task-card-editing";
import type { TaskManualAgentOption } from "@/lib/queries/task-detail-page";
import type {
  TaskPrimaryAction,
  TaskSecondaryAction,
} from "@/lib/tasks/task-next-action";
import type { getTaskDetail } from "@/lib/queries/task-detail";

type TaskDetail = NonNullable<Awaited<ReturnType<typeof getTaskDetail>>>;

import Link from "next/link";

import { TaskBacklogAdmission } from "@/components/agents/task-backlog-admission";
import { TaskHelperTrackingControl } from "@/components/agents/task-helper-tracking-control";
import { ConversationEntry } from "@/components/agents/conversation-entry";
import { conversationBase } from "@/components/agents/conversation-request";
import { LaunchPopover } from "@/components/board/launch-popover";
import { TaskCardEditModal } from "@/components/board/task-card-editing";
import { TaskQueueControls } from "@/components/board/task-queue-controls";
import { FollowButton } from "@/components/social/follow-button";
import { TaskAgentActions } from "@/components/social/task-agent-actions";
import { TaskCompleteAction } from "@/components/social/task-complete-action";

const ACTION_LINK_CLASS =
  "inline-flex h-8 items-center rounded-md border border-amber bg-amber px-3 font-mono text-[11px] font-semibold text-on-amber hover:bg-amber-2";
const SECONDARY_LINK_CLASS =
  "inline-flex h-8 items-center rounded-md border border-line bg-paper px-3 font-mono text-[11px] font-semibold text-ink-2 hover:border-amber hover:text-amber";

export type TaskHeaderActionsLabels = {
  runAgainUnavailable: string;
  launchFirst: string;
  launchBlocked: string;
  openRun: string;
  respond: string;
  openReview: string;
  openPr: string;
  completeTask: string;
  completingTask: string;
  completeTaskFailed: string;
  acceptResult: string;
  acceptingResult: string;
  runAgain: string;
  startNewAttempt: string;
  startNewAttemptHint: string;
  viewResult: string;
  statusAbandoned: string;
  priorityLow: string;
  priorityNormal: string;
  priorityHigh: string;
  priorityUrgent: string;
  queuePause: string;
  queueResume: string;
  queuePaused: string;
  editErrorGeneric: string;
  runAgent: string;
  sendToTriage: string;
  allowTriageReassignment?: string;
  allowTriageReassignmentHint?: string;
  agentActionBusy: string;
  agentPickerLabel: string;
  agentActionFailed: string;
  backlogAdmitted: string;
  moreActions: string;
  follow: string;
  unfollow: string;
  followBusy: string;
};

export function TaskHeaderActions({
  slug,
  detail,
  canAct,
  editableTask,
  nextAction,
  latestRun,
  latestPr,
  launchDisabledReason,
  hasPrimaryReservation,
  trackHelper,
  forceLaunchDisabledReason,
  manualAgents,
  qualification,
  labels,
}: {
  slug: string;
  detail: TaskDetail;
  canAct: boolean;
  editableTask: TaskEditableTarget;
  nextAction: {
    primary: TaskPrimaryAction;
    secondary: TaskSecondaryAction[];
  };
  latestRun: { id: string } | null;
  latestPr: { url: string; number?: number | null } | null;
  launchDisabledReason?: string;
  hasPrimaryReservation?: boolean;
  trackHelper?: boolean;
  forceLaunchDisabledReason?: string;
  manualAgents: TaskManualAgentOption[];
  qualification?: {
    backlogAdmission?: "available" | "admitted" | null;
    inputRevision: number;
    qualificationRevision: number | null;
  };
  labels: TaskHeaderActionsLabels;
}): ReactElement {
  const hasRuns = detail.runs.length > 0;
  const launchLabel = hasRuns ? labels.runAgain : labels.launchFirst;
  const relaunch = (label: string, title?: string): ReactNode =>
    canAct ? (
      <span title={title}>
        <LaunchPopover
          forceRelaunch={!detail.task.assignedAgentLinkId}
          hasRuns
          disabledLabel={labels.runAgainUnavailable}
          disabledReason={
            detail.task.assignedAgentLinkId
              ? launchDisabledReason
              : forceLaunchDisabledReason
          }
          label={label}
          taskId={detail.task.id}
        />
      </span>
    ) : null;

  const renderAction = (
    action: TaskPrimaryAction | TaskSecondaryAction,
    primary: boolean,
  ): ReactNode => {
    const linkClass = primary ? ACTION_LINK_CLASS : SECONDARY_LINK_CLASS;

    switch (action) {
      case "launch":
        return canAct ? (
          <LaunchPopover
            disabledLabel={labels.runAgainUnavailable}
            disabledReason={launchDisabledReason}
            hasRuns={hasRuns}
            label={launchLabel}
            taskId={detail.task.id}
          />
        ) : (
          <span className="font-mono text-[11px] text-mute">
            {launchLabel}
          </span>
        );
      case "blocked":
        return (
          <span className="font-mono text-[11px] text-attention" role="status">
            {launchDisabledReason ?? labels.launchBlocked}
          </span>
        );
      case "open_run":
        return latestRun ? (
          <Link className={linkClass} href={`/runs/${latestRun.id}`}>
            {labels.openRun}
          </Link>
        ) : null;
      case "respond":
        return latestRun ? (
          <Link className={linkClass} href={`/runs/${latestRun.id}`}>
            {labels.respond}
          </Link>
        ) : null;
      case "open_review":
        return latestRun ? (
          <Link className={linkClass} href={`/runs/${latestRun.id}#review`}>
            {labels.openReview}
          </Link>
        ) : null;
      case "open_pr":
        return latestPr ? (
          <a
            className={linkClass}
            href={latestPr.url}
            rel="noreferrer"
            target="_blank"
          >
            {labels.openPr}
          </a>
        ) : null;
      case "complete": {
        if (detail.latestAgentReport?.canAcceptNonCode) {
          return canAct ? (
            <a className={linkClass} href="#task-non-code-report">
              {labels.viewResult}
            </a>
          ) : null;
        }

        return canAct ? (
          <TaskCompleteAction
            expectedRevision={detail.task.revision}
            labels={{
              complete: labels.completeTask,
              completing: labels.completingTask,
              error: labels.completeTaskFailed,
            }}
            slug={slug}
            taskNumber={detail.task.number}
          />
        ) : null;
      }
      case "run_again":
        return relaunch(labels.runAgain);
      case "new_attempt":
        return relaunch(labels.startNewAttempt, labels.startNewAttemptHint);
      case "result":
        return (
          <a className={linkClass} href="#task-result">
            {labels.viewResult}
          </a>
        );
      case "abandoned":
        return (
          <span className="font-mono text-[11px] text-mute">
            {labels.statusAbandoned}
          </span>
        );
      case "queue":
        return (
          <TaskQueueControls
            canAct={canAct}
            labels={{
              priorityLow: labels.priorityLow,
              priorityNormal: labels.priorityNormal,
              priorityHigh: labels.priorityHigh,
              priorityUrgent: labels.priorityUrgent,
              pause: labels.queuePause,
              resume: labels.queueResume,
              paused: labels.queuePaused,
              error: labels.editErrorGeneric,
            }}
            queuePaused={detail.task.queuePaused}
            slug={slug}
            taskNumber={detail.task.number}
            taskPriority={detail.task.priority}
          />
        );
      case "run_agent":
      case "send_to_triage": {
        const both = nextAction.secondary.includes("run_agent");

        // One control renders both entries when both are offered.
        if (action === "send_to_triage" && both) return null;

        const hasProtectedTarget = Boolean(
          detail.task.assignedAgentLinkId ||
          detail.task.flowId ||
          detail.task.targetSource === "explicit",
        );

        return canAct ? (
          <TaskAgentActions
            agents={action === "run_agent" ? manualAgents : []}
            labels={{
              runAgent: labels.runAgent,
              sendToTriage: labels.sendToTriage,
              allowReassignment: labels.allowTriageReassignment,
              allowReassignmentHint: labels.allowTriageReassignmentHint,
              busy: labels.agentActionBusy,
              agentPickerLabel: labels.agentPickerLabel,
              errorGeneric: labels.agentActionFailed,
            }}
            showSendToTriage={nextAction.secondary.includes("send_to_triage")}
            slug={slug}
            taskId={detail.task.id}
            taskNumber={detail.task.number}
            triageReassignment={
              hasProtectedTarget
                ? {
                    hasProtectedTarget: true,
                    expectedInputRevision:
                      qualification?.inputRevision ??
                      detail.task.qualificationInputRevision ??
                      1,
                    expectedTargetRevision: detail.task.targetRevision ?? 0,
                  }
                : undefined
            }
          />
        ) : null;
      }
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-2 sm:justify-end">
      {canAct && detail.task.assignedAgent ? (
        <ConversationEntry
          base={conversationBase(slug, detail.task.assignedAgent.agentId)}
          scope={{ kind: "task", taskId: detail.task.id }}
        />
      ) : null}
      {/* D10: one primary next action; the rest live under "More". */}
      <div
        className="flex flex-wrap items-center gap-2"
        data-testid="task-primary-action"
        id={qualification?.backlogAdmission ? "task-qualification" : undefined}
      >
        {qualification?.backlogAdmission === "available" && canAct ? (
          <TaskBacklogAdmission
            endpoint={`/api/projects/${encodeURIComponent(slug)}/tasks/${detail.task.id}/backlog-admission`}
            inputRevision={qualification.inputRevision}
            qualificationRevision={qualification.qualificationRevision}
          />
        ) : null}
        {qualification?.backlogAdmission === "admitted" &&
        detail.task.status === "Backlog" ? (
          <span className="text-xs text-mute" role="status">
            {labels.backlogAdmitted}
          </span>
        ) : null}
        {renderAction(nextAction.primary, true)}
        {trackHelper && canAct ? <TaskHelperTrackingControl taskId={detail.task.id} /> : null}
        {hasPrimaryReservation && canAct && nextAction.primary !== "launch" ? (
          <LaunchPopover
            trackingOnly
            disabledLabel={labels.runAgainUnavailable}
            disabledReason={launchDisabledReason}
            hasRuns={hasRuns}
            label={launchLabel}
            taskId={detail.task.id}
          />
        ) : null}
      </div>
      {nextAction.secondary.length > 0 ? (
        <details className="relative" data-testid="task-more-actions">
          <summary className="inline-flex h-8 cursor-pointer list-none items-center rounded-md border border-line bg-paper px-2.5 font-mono text-[11px] font-semibold text-ink-2 hover:border-amber hover:text-amber">
            {labels.moreActions}
          </summary>
          <div className="absolute right-0 z-20 mt-1 flex min-w-[220px] flex-col gap-2 rounded-lg border border-line bg-paper p-2 shadow-lg">
            {nextAction.secondary.map((action) => (
              <div key={action}>{renderAction(action, false)}</div>
            ))}
          </div>
        </details>
      ) : null}
      <FollowButton
        isFollowing={detail.isFollowing}
        labels={{
          follow: labels.follow,
          unfollow: labels.unfollow,
          busy: labels.followBusy,
        }}
        slug={slug}
        taskNumber={detail.task.number}
      />
      <TaskCardEditModal
        canEdit={canAct}
        card={editableTask}
        relationCandidates={detail.relationCandidates}
        slug={slug}
        triggerClassName="inline-flex h-8 w-8 flex-none items-center justify-center rounded-md border border-line bg-paper text-mute transition hover:border-amber hover:text-amber focus:border-amber focus:text-amber"
      />
    </div>
  );
}
