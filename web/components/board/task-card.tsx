import type { BacklogCard } from "@/lib/queries/board";
import type { RelationCandidate } from "@/components/social/relations-editor";
import type { TaskDecompositionLabels } from "@/components/board/task-decomposition";
import type { TaskQueueControlsLabels } from "@/components/board/task-queue-controls";
import type { ReactElement } from "react";

import clsx from "clsx";
import Link from "next/link";

import { LaunchPopover } from "@/components/board/launch-popover";
import { CollapsibleDescription } from "@/components/board/task-card-description";
import {
  TaskCardEditModal,
  type TaskEditableTarget,
} from "@/components/board/task-card-editing";
import { TaskDecomposition } from "@/components/board/task-decomposition";
import { TaskQueueControls } from "@/components/board/task-queue-controls";
import { WorkbenchLifecycleActions } from "@/components/workbench/lifecycle-actions";

export interface TaskCardProps {
  card: BacklogCard;
  slug: string;
  canAct: boolean;
  launchLabel: string;
  launchDisabledLabel: string;
  launchDisabledReason?: string;
  launchStatusLabel?: string;
  blockedByLabel: string;
  // ADR-163: provenance chip label for a delegated child, and the warning shown
  // beside a relaunch affordance (a launch from the card leaves the tree).
  delegatedByLabel: string;
  delegatedRelaunchHint?: string;
  unconfiguredLabel: string;
  agentTargetLabel?: (name: string) => string;
  triagedLabel: string;
  flaggedLabel: string;
  awaitingClarificationLabel: string;
  runsCountLabel: (count: number) => string;
  decompositionLabels: TaskDecompositionLabels;
  queueControlsLabels: TaskQueueControlsLabels;
  relationCandidates: RelationCandidate[];
}

const PRIO_STRIPE: Record<BacklogCard["priority"], string> = {
  high: "bg-amber",
  med: "bg-accent-2 opacity-60",
  low: "bg-mute-2 opacity-40",
};

export const FLOW_CHIP: Record<string, string> = {
  bugfix: "text-amber bg-amber-soft border-amber-line",
  "spec-clarify":
    "text-accent-2 bg-accent-2-soft border-[color-mix(in_oklab,var(--accent-2)_30%,var(--line))]",
  autonomous:
    "text-accent-3 bg-accent-3-soft border-[color-mix(in_oklab,var(--accent-3)_30%,var(--line))]",
  refactor:
    "text-accent-4 bg-accent-4-soft border-[color-mix(in_oklab,var(--accent-4)_30%,var(--line))]",
};

export function TaskCard({
  card,
  slug,
  canAct,
  launchDisabledLabel,
  launchDisabledReason,
  launchStatusLabel,
  launchLabel,
  blockedByLabel,
  delegatedByLabel,
  delegatedRelaunchHint,
  unconfiguredLabel,
  agentTargetLabel,
  triagedLabel,
  flaggedLabel,
  awaitingClarificationLabel,
  runsCountLabel,
  decompositionLabels,
  queueControlsLabels,
  relationCandidates,
}: TaskCardProps): ReactElement {
  // M34 / ADR-255: an assigned project agent displays its own target chip;
  // only a targetless simple-intent task renders the `unconfigured` chip.
  const targetLabel = card.flowRef
    ? card.flowRef
    : card.assignedAgentName
      ? (agentTargetLabel
          ? agentTargetLabel(card.assignedAgentName)
          : `Agent · ${card.assignedAgentName}`)
      : unconfiguredLabel;
  const chip = card.flowRef
    ? (FLOW_CHIP[card.flowRef] ?? "text-mute bg-ivory border-line")
    : card.assignedAgentName
      ? "text-accent-2 bg-accent-2-soft border-[color-mix(in_oklab,var(--accent-2)_30%,var(--line))]"
      : "text-danger bg-ivory border-line";

  const editableTarget: TaskEditableTarget = {
    taskId: card.taskId,
    revision: card.revision,
    targetOnly: card.targetOnly,
    number: card.number,
    keyRef: card.keyRef,
    title: card.title,
    prompt: card.prompt,
    flowId: card.flowId,
    assignedAgentLinkId: card.assignedAgentLinkId ?? null,
    targetRevision: card.targetRevision,
    runnerId: card.runnerId,
    baseBranch: card.baseBranch,
    targetBranch: card.targetBranch,
    promotionMode: card.promotionMode,
    executionPolicy: card.executionPolicy,
    priority: card.taskPriority,
    relations: card.relations,
  };

  return (
    <article className="group/task relative flex cursor-grab flex-col gap-2 rounded-[10px] border border-line bg-paper px-3.5 pb-3 pt-3 transition-[transform,box-shadow,border-color] hover:-translate-y-px hover:border-mute hover:shadow-[0_6px_18px_-10px_rgba(22,20,15,0.14)] active:cursor-grabbing">
      <span
        className={clsx(
          "absolute -left-px bottom-3 top-3 w-[3px] rounded-[3px]",
          PRIO_STRIPE[card.priority],
        )}
      />
      <div
        className="flex items-center justify-between gap-2 rounded-md border border-line-soft bg-ivory/70 px-2 py-1.5"
        data-testid="task-card-meta-bar"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <Link
            className="rounded border border-line bg-paper px-1.5 py-px font-mono text-[9.5px] font-bold tracking-[0.05em] text-mute transition hover:border-amber hover:text-amber focus:border-amber focus:text-amber"
            href={`/projects/${slug}/tasks/${card.number}`}
          >
            {card.keyRef}
          </Link>
          <span
            className={clsx(
              "rounded border px-1.5 py-px font-mono text-[9.5px] font-bold uppercase tracking-[0.08em]",
              chip,
            )}
            data-testid={
              card.assignedAgentName ? "task-card-agent-target" : undefined
            }
          >
            {targetLabel}
          </span>
        </div>
        <div className="flex flex-none items-center gap-1.5">
          <TaskQueueControls
            canAct={canAct}
            labels={queueControlsLabels}
            queuePaused={card.queuePaused}
            slug={slug}
            taskNumber={card.number}
            taskPriority={card.taskPriority}
          />
          <TaskCardEditModal
            canEdit={canAct}
            card={editableTarget}
            relationCandidates={relationCandidates}
            slug={slug}
            triggerClassName="inline-flex h-6 w-6 flex-none items-center justify-center rounded-md border border-line bg-paper text-mute transition hover:border-amber hover:text-amber focus:border-amber focus:text-amber"
          />
        </div>
      </div>
      <Link
        className="min-w-0 break-words text-[13.5px] font-semibold leading-[1.35] tracking-[-0.005em] text-ink hover:text-amber hover:underline"
        href={`/projects/${slug}/tasks/${card.number}`}
      >
        {card.title}
      </Link>
      {card.runCount > 0 ? (
        <span
          className="w-fit rounded-full border border-line bg-ivory px-2 py-[2px] font-mono text-[10px] font-bold tracking-[0.04em] text-ink-2"
          data-testid="board-runs-count"
        >
          {runsCountLabel(card.runCount)}
        </span>
      ) : null}
      <CollapsibleDescription text={card.prompt} />
      {card.relationBlocked ? (
        <div className="flex flex-wrap items-center gap-1 font-mono text-[10px] text-danger">
          <span>{blockedByLabel}</span>
          {card.blockedBy.map((blocker) => (
            <Link
              key={`${blocker.key}-${blocker.number}`}
              className="rounded border border-line bg-ivory px-1 py-px font-semibold hover:border-amber hover:text-amber"
              href={`/projects/${slug}/tasks/${blocker.number}`}
            >
              {blocker.key}-{blocker.number}
            </Link>
          ))}
        </div>
      ) : null}
      {card.parentTask ? (
        <div
          className="flex flex-wrap items-center gap-1 font-mono text-[10px] text-mute"
          data-testid="task-card-delegated-by"
        >
          <span>↳ {delegatedByLabel}</span>
          <Link
            className="rounded border border-line bg-ivory px-1 py-px font-semibold text-ink-2 hover:border-amber hover:text-amber"
            href={`/projects/${card.parentTask.projectSlug}/tasks/${card.parentTask.number}`}
          >
            {card.parentTask.keyRef}
          </Link>
        </div>
      ) : null}
      {card.childTasks.length > 0 ? (
        <TaskDecomposition
          childTasks={card.childTasks}
          labels={decompositionLabels}
        />
      ) : null}
      <div className="flex items-center justify-between gap-2 border-t border-dashed border-line-soft pt-2">
        <div className="min-w-0 flex-1 font-mono text-[10px] tracking-[0.02em] text-mute">
          {card.triageStatus === "triaged" ? (
            <span className="rounded border border-line bg-ivory px-1.5 py-px font-semibold text-accent-4">
              {triagedLabel}
            </span>
          ) : null}
          {card.triageStatus === "flagged" ? (
            <span className="rounded border border-attention/40 bg-attention-soft px-1.5 py-px font-semibold text-attention">
              {flaggedLabel}
            </span>
          ) : null}
          {card.awaitingClarification ? (
            <span
              className="ml-1 rounded border border-attention/40 bg-attention-soft px-1.5 py-px font-semibold text-attention"
              data-testid="task-card-awaiting-clarification"
            >
              {awaitingClarificationLabel}
            </span>
          ) : null}
          {launchStatusLabel ? (
            <span
              className="mt-1 inline-block rounded border border-line bg-ivory px-1.5 py-px font-semibold text-ink-2"
              data-testid="task-card-launch-status"
            >
              {launchStatusLabel}
            </span>
          ) : null}
          {launchDisabledReason ? (
            <span
              className="block break-words text-[9px] leading-[1.35] text-attention"
              data-testid="task-card-launch-unavailable-reason"
            >
              {launchDisabledReason}
            </span>
          ) : null}
          {canAct &&
          card.runCount > 0 &&
          card.parentTask &&
          delegatedRelaunchHint ? (
            <span
              className="block break-words text-[9px] leading-[1.35] text-attention"
              data-testid="task-card-delegated-relaunch-hint"
            >
              {delegatedRelaunchHint}
            </span>
          ) : null}
        </div>
        {canAct ? (
          <LaunchPopover
            disabledLabel={launchDisabledLabel}
            disabledReason={launchDisabledReason}
            trackingOnly={Boolean(launchDisabledReason && card.hasPrimaryReservation)}
            hasRuns={card.runCount > 0}
            label={launchLabel}
            taskId={card.taskId}
          />
        ) : null}
      </div>
      {/* ADR-181 D14: a Failed/Abandoned latest run's work stays reachable from
          the card while its worktree is usable (the DTO is null otherwise). */}
      {card.latestRun && card.latestRun.lifecycleActions.length > 0 ? (
        <div
          className="relative z-10"
          data-testid="task-card-latest-run-actions"
        >
          <WorkbenchLifecycleActions
            workspaceAvailable
            actions={card.latestRun.lifecycleActions}
            runHref={`/runs/${card.latestRun.id}`}
            runId={card.latestRun.id}
            runKind={card.latestRun.kind}
            variant="menu"
          />
        </div>
      ) : null}
    </article>
  );
}
