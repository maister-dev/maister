import type {
  ActiveNodeState,
  FlightCard as FlightCardData,
  SpineSegment,
} from "@/lib/queries/board";
import type { ReadinessState } from "@/lib/flows/graph/readiness-core";
import type { WorkbenchLifecycleActionId } from "@/lib/workbench-lifecycle/policy";
import type { ReactElement } from "react";

import Link from "next/link";
import clsx from "clsx";

import { FLOW_CHIP } from "@/components/board/task-card";
import { LaunchPopover } from "@/components/board/launch-popover";
import {
  PrStateChip,
  type PrStateChipLabels,
} from "@/components/pr-state-chip";
import {
  WorkStageChip,
  type WorkStageLabels,
} from "@/components/work/work-stage-chip";
import {
  TaskDecomposition,
  type TaskDecompositionLabels,
} from "@/components/board/task-decomposition";
import { READINESS_BADGE } from "@/components/readiness-badge";
import { WorkbenchLifecycleActions } from "@/components/workbench/lifecycle-actions";
import { ADAPTER_UI } from "@/lib/acp-runners/adapter-ui";

export interface FlightCardLabels {
  reworking: string;
  // M11b (ADR-030) takeover surface, `board`-namespace strings.
  claimedBy: string;
  takeoverReturn: string;
  elapsed: string;
  // M11c (ADR-032) Phase 4.3: refused-at-launch settings indicator hint.
  settingsRefused: string;
  // T15 (M15, ADR-048): per-state readiness badge labels, sourced from the
  // `readiness.<state>` i18n namespace.
  readiness: Record<ReadinessState, string>;
  // M18 (T4.4): ready-to-promote / PR badge hint.
  readyToPromote: string;
  // ADR-126: the "auto" glyph tooltip on an auto-promoted Done card ({lane}).
  autoPromoted: (lane: string) => string;
  // ADR-140 PR-state chip labels (open / merged / closed / conflicts / reopen).
  prChip: PrStateChipLabels;
  prLink: (number: number | null, state: FlightCardData["prState"]) => string;
  // ADR-170: the whole `workStage` namespace, so the label lookup happens
  // once here rather than as a switch at every render site.
  workStage: WorkStageLabels;
  runsCount: (count: number) => string;
  launch: string;
  launchUnavailable: string;
  // Compact card: flowless chip fallback, the needs-attention badge, and the
  // accessible name for the whole-card stretched link to the run.
  unconfigured: string;
  agentTarget: string;
  needsAttention: string;
  awaitingClarification: string;
  // M37 (ADR-098): badge for a parked orchestrator (WaitingOnChildren) — it sits
  // in the InProduction column but is blocked on its run-tree children, not
  // actively working.
  waitingOnChildren: string;
  waitingForCondition: string;
  // ADR-112: "needs review" chip for a flagged task (held for a human).
  flagged: string;
  openRun: string;
  activeNodeStatus: Record<ActiveNodeState, string>;
  // M37 Phase 6 (ADR-098): localized labels for the orchestrator decomposition
  // group rendered under a parent task's flight card.
  decomposition: TaskDecompositionLabels;
  // ADR-163: provenance chip label on a delegated child's card.
  delegatedBy: string;
}

export interface FlightCardProps {
  card: FlightCardData;
  slug: string;
  canAct: boolean;
  launchDisabledReason?: string;
  labels: FlightCardLabels;
}

const STRIPE: Record<FlightCardData["status"], string> = {
  running: "bg-accent-4",
  needs: "bg-amber",
  queued: "bg-mute-2",
  crashed: "bg-danger",
  done: "bg-accent-4 opacity-50",
  // M11b: a claimed run reuses the `dev`/accent-4 stripe but the card body
  // makes it unmistakably a manual-takeover surface, not a normal running task.
  humanworking: "bg-accent-3",
  // M37 (ADR-098): a parked orchestrator — accent-2, distinct from accent-4
  // Running, so it reads as "blocked on children" not "actively working".
  waiting: "bg-accent-2",
};

// A run whose active session carries no recorded adapter renders a muted
// placeholder rather than dropping the card (queries/runner-agent.ts).
const UNKNOWN_AGENT_PILL = "border-line bg-ivory text-mute";

const AGENT_PILL: Record<NonNullable<FlightCardData["agent"]>, string> = {
  claude: ADAPTER_UI.claude.pillClass,
  codex: ADAPTER_UI.codex.pillClass,
  gemini: ADAPTER_UI.gemini.pillClass,
  opencode: ADAPTER_UI.opencode.pillClass,
  mimo: ADAPTER_UI.mimo.pillClass,
  agy: ADAPTER_UI.agy.pillClass,
  dev: "text-body bg-accent-4-soft border-[color-mix(in_oklab,var(--accent-4)_30%,var(--line))]",
};

const BADGE =
  "rounded-full border px-2 py-[3px] font-mono text-[10px] font-bold tracking-[0.04em]";

const DELIVERED_PR_GIT_ACTIONS: readonly WorkbenchLifecycleActionId[] = [
  "snapshotCommit",
  "discardChanges",
  "exportBranch",
  "openPr",
];

const ACTIVE_SEGMENT: Record<ActiveNodeState, string> = {
  running: "bg-accent-4 shadow-[0_0_0_0_var(--accent-4)]",
  needs: "bg-amber shadow-[0_0_0_0_var(--amber)]",
  failed: "bg-danger shadow-[0_0_0_0_var(--danger)]",
  waiting: "bg-accent-2 shadow-[0_0_0_0_var(--accent-2)]",
};

const ACTIVE_NODE_BADGE: Record<ActiveNodeState, string> = {
  running:
    "border-[color-mix(in_oklab,var(--accent-4)_35%,var(--line))] bg-accent-4-soft text-accent-4",
  needs: "border-amber-line bg-amber-soft text-amber",
  failed:
    "border-[color-mix(in_oklab,var(--danger)_45%,var(--line))] bg-[color-mix(in_oklab,var(--danger)_14%,var(--paper))] text-danger",
  waiting: "border-line bg-paper text-accent-2",
};

function activeSegmentTone(seg: SpineSegment, needs: boolean): ActiveNodeState {
  if (seg.tone) return seg.tone;

  return needs ? "needs" : "running";
}

function segClass(seg: SpineSegment, needs: boolean): string {
  if (seg.state === "done") return "bg-accent-4 opacity-[0.65]";
  if (seg.state === "skip") {
    return "bg-[repeating-linear-gradient(45deg,var(--line)_0_2px,transparent_2px_4px)]";
  }
  if (seg.state === "active") {
    return ACTIVE_SEGMENT[activeSegmentTone(seg, needs)];
  }

  return "bg-line";
}

export function FlightProgressSpine({
  spine,
  stepLabel,
  isNeeds,
}: {
  spine: readonly SpineSegment[];
  stepLabel: string;
  isNeeds: boolean;
}): ReactElement {
  return (
    <div className="flex items-center gap-2">
      <div className="flex min-w-0 flex-1 items-center gap-[5px]">
        {spine.map((seg, idx) => (
          <span
            key={idx}
            className={clsx(
              "h-1 flex-1 rounded-[2px]",
              segClass(seg, isNeeds),
              seg.state === "active" &&
                "animate-[pulse-seg_2.4s_ease-out_infinite] motion-reduce:animate-none",
            )}
            data-spine-state={seg.state}
            data-spine-tone={
              seg.state === "active"
                ? activeSegmentTone(seg, isNeeds)
                : undefined
            }
          />
        ))}
      </div>
      <span className="max-w-[48%] flex-none truncate font-mono text-[10px] tracking-[0.02em] text-mute">
        {stepLabel}
      </span>
    </div>
  );
}

export function FlightCard({
  card,
  slug,
  canAct,
  launchDisabledReason,
  labels,
}: FlightCardProps): ReactElement {
  const isDone = card.status === "done";
  const hasDeliveredPr =
    isDone && card.prUrl !== null && card.prState !== "closed";
  const isNeeds = card.status === "needs";
  const isRunning = card.status === "running";
  const isHumanWorking = card.status === "humanworking";
  const isWaiting = card.status === "waiting";
  const hasLifecycleActions = card.lifecycleActions.length > 0;
  const targetLabel = card.flowRef
    ? card.flowRef
    : card.assignedAgentName
      ? `${labels.agentTarget} · ${card.assignedAgentName}`
      : labels.unconfigured;
  const flowChip = card.flowRef
    ? (FLOW_CHIP[card.flowRef] ?? "text-mute bg-ivory border-line")
    : card.assignedAgentName
      ? "text-accent-2 bg-accent-2-soft border-[color-mix(in_oklab,var(--accent-2)_30%,var(--line))]"
      : "text-danger bg-ivory border-line";

  const cardClass = clsx(
    "group/fc relative flex flex-col gap-2 overflow-hidden rounded-[10px] border px-3.5 pb-2.5 pt-2.5 transition-[transform,box-shadow,border-color]",
    "hover:-translate-y-px hover:border-[color-mix(in_oklab,var(--accent-4)_40%,var(--line))] hover:shadow-[0_8px_22px_-12px_rgba(22,20,15,0.16)]",
    isNeeds
      ? "border-amber-line bg-[linear-gradient(180deg,color-mix(in_oklab,var(--amber-soft)_30%,var(--paper))_0%,var(--paper)_60%)]"
      : isHumanWorking
        ? "border-[color-mix(in_oklab,var(--accent-3)_45%,var(--line))] bg-[linear-gradient(180deg,color-mix(in_oklab,var(--accent-3-soft)_35%,var(--paper))_0%,var(--paper)_60%)]"
        : isDone
          ? "border-line bg-[color-mix(in_oklab,var(--ivory)_40%,var(--paper))] opacity-85 hover:opacity-100"
          : "border-line bg-paper",
  );

  return (
    <div className={cardClass} data-testid="flight-card">
      <span
        className={clsx(
          "absolute inset-y-0 left-0 w-[3px]",
          STRIPE[card.status],
        )}
      />

      {/* Whole-card stretched link → run. Sits above static content (so a click
          anywhere opens the run) but below the z-10 interactive children. */}
      <Link
        aria-label={`${labels.openRun}: ${card.title}`}
        className="absolute inset-0 z-0"
        data-testid="flight-card-open"
        href={`/runs/${card.runId}`}
      />

      <div className="flex items-center gap-2">
        <span
          className={clsx(
            "h-2 w-2 flex-none rounded-full",
            isRunning
              ? "bg-accent-4 animate-[pulse-dot_2.2s_ease-out_infinite]"
              : isNeeds
                ? "bg-amber"
                : isHumanWorking
                  ? "bg-accent-3"
                  : "bg-mute-2",
          )}
        />
        <Link
          className="relative z-10 flex-none rounded border border-line bg-ivory px-1 py-px font-mono text-[9.5px] font-bold tracking-[0.05em] text-mute hover:border-amber hover:text-amber"
          href={`/projects/${slug}/tasks/${card.number}`}
        >
          {card.keyRef}
        </Link>
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-semibold tracking-[-0.005em] text-ink">
          {card.title}
        </span>
        <span
          className={clsx(
            "flex-none font-mono text-[10.5px] font-semibold tracking-[0.02em]",
            isNeeds
              ? "text-amber"
              : isHumanWorking
                ? "text-accent-3 before:content-['⏱_']"
                : isDone
                  ? "text-mute-2 before:font-bold before:text-accent-4 before:content-['✓_']"
                  : "text-mute-2",
          )}
          title={isHumanWorking ? labels.elapsed : undefined}
        >
          {card.time}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <span
          className={clsx(
            "flex-none rounded border px-[7px] py-[3px] font-mono text-[9.5px] font-bold uppercase tracking-[0.08em]",
            flowChip,
          )}
          data-testid={
            card.assignedAgentName ? "flight-card-agent-target" : undefined
          }
        >
          {targetLabel}
        </span>
        <span
          className={clsx(
            BADGE,
            card.agent ? AGENT_PILL[card.agent] : UNKNOWN_AGENT_PILL,
          )}
        >
          {card.agent ?? "—"}
        </span>
        {isNeeds ? (
          <span
            className={clsx(
              BADGE,
              "border-amber-line bg-amber-soft text-amber",
            )}
            data-testid="flight-card-needs"
          >
            {labels.needsAttention}
          </span>
        ) : null}
        {card.awaitingClarification ? (
          <span
            className={clsx(
              BADGE,
              "border-amber-line bg-amber-soft text-amber",
            )}
            data-testid="flight-card-awaiting-clarification"
          >
            {labels.awaitingClarification}
          </span>
        ) : null}
        {isWaiting ? (
          <span
            className={clsx(BADGE, "border-line bg-paper text-accent-2")}
            data-testid="flight-card-waiting"
          >
            {card.runStatus === "Waiting"
              ? labels.waitingForCondition
              : labels.waitingOnChildren}
          </span>
        ) : null}
        {card.activeNode ? (
          <span
            className={clsx(
              BADGE,
              "max-w-full truncate",
              ACTIVE_NODE_BADGE[card.activeNode.state],
            )}
            data-active-node-state={card.activeNode.state}
            title={`${card.activeNode.label} · ${labels.activeNodeStatus[card.activeNode.state]}`}
          >
            {card.activeNode.label} ·{" "}
            {labels.activeNodeStatus[card.activeNode.state]}
          </span>
        ) : null}
        {card.triageStatus === "flagged" ? (
          <span
            className={clsx(
              BADGE,
              "border-amber-line bg-amber-soft text-amber",
            )}
            data-testid="flight-card-flagged"
          >
            {labels.flagged}
          </span>
        ) : null}
        {card.refused ? (
          <span
            aria-label={labels.settingsRefused}
            className={clsx(
              BADGE,
              "border-amber-line bg-amber-soft text-amber",
            )}
            title={labels.settingsRefused}
          >
            ⚠
          </span>
        ) : null}
        {card.reworking ? (
          <span
            aria-label={labels.reworking}
            className={clsx(
              BADGE,
              "border-amber-line bg-amber-soft text-amber",
            )}
            title={labels.reworking}
          >
            ↺
          </span>
        ) : null}
        {!isDone && card.readiness !== "ready" ? (
          <span
            aria-label={labels.readiness[card.readiness]}
            className={clsx(
              BADGE,
              "uppercase",
              READINESS_BADGE[card.readiness],
            )}
            data-readiness={card.readiness}
            title={labels.readiness[card.readiness]}
          >
            {labels.readiness[card.readiness]}
          </span>
        ) : null}
        {card.readyToPromote ? (
          <span
            aria-label={labels.readyToPromote}
            className={clsx(
              BADGE,
              "border-[color-mix(in_oklab,var(--accent-4)_35%,var(--line))] bg-accent-4-soft text-accent-4",
            )}
            title={labels.readyToPromote}
          >
            {card.prNumber !== null && !card.prUrl
              ? `PR #${card.prNumber}`
              : "↗"}
          </span>
        ) : null}
        {card.autoPromotedLane ? (
          <span
            aria-label={labels.autoPromoted(card.autoPromotedLane)}
            className={clsx(BADGE, "border-good bg-good-soft text-good")}
            data-testid="flight-card-auto-promoted"
            title={labels.autoPromoted(card.autoPromotedLane)}
          >
            ⚡ auto
          </span>
        ) : null}
        {/* Reopen is `promoteRun` (member) while this board is `readBoard`
            (viewer): withholding the runId selects the chip's disabled
            affordance instead of offering a viewer a guaranteed 403. */}
        <WorkStageChip
          blocked={card.workStageBlocked}
          labels={labels.workStage}
          progress={null}
          promotedKind={card.workStagePromotedKind}
          stage={card.workStage}
        />
        {card.prUrl ? (
          <a
            className={clsx(
              BADGE,
              "relative z-10 border-line bg-paper text-ink-2 hover:border-amber hover:text-amber focus-visible:outline-2 focus-visible:outline-offset-2",
              card.prState === "merged" && "border-good bg-good-soft text-good",
            )}
            href={card.prUrl}
            rel="noreferrer"
            target="_blank"
          >
            {labels.prLink(card.prNumber, card.prState)}
          </a>
        ) : null}
        {!card.prUrl || card.prHasConflicts ? (
          <PrStateChip
            labels={labels.prChip}
            prHasConflicts={card.prHasConflicts}
            prState={card.prState}
            runId={canAct ? card.runId : undefined}
          />
        ) : null}
        {card.runCount > 0 ? (
          <span
            className={clsx(BADGE, "border-line bg-ivory text-ink-2")}
            data-testid="board-runs-count"
          >
            {labels.runsCount(card.runCount)}
          </span>
        ) : null}
      </div>

      {isHumanWorking ? (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] leading-[1.4] tracking-[0.005em] text-ink-2">
          <span className="font-semibold text-accent-3">
            {labels.claimedBy}
          </span>
          <span className="min-w-0 truncate font-bold text-ink">
            {card.owner}
          </span>
          <span className="inline-flex items-center gap-1 rounded-[5px] border border-[color-mix(in_oklab,var(--accent-3)_40%,var(--line))] bg-paper px-2 py-[2px] text-[10px] font-bold tracking-[0.04em] text-accent-3">
            {labels.takeoverReturn} →
          </span>
        </div>
      ) : null}

      {!isDone &&
      !isHumanWorking &&
      !(card.latestRunKind === "agent" && card.spine.length === 0) ? (
        <FlightProgressSpine
          spine={card.spine}
          stepLabel={card.stepLabel}
          isNeeds={isNeeds}
        />
      ) : null}

      {canAct ? (
        <div
          className={clsx(
            "relative z-10 flex items-center gap-2 border-t border-dashed border-line-soft pt-2",
            launchDisabledReason ? "justify-between" : "justify-end",
          )}
        >
          {launchDisabledReason ? (
            <span
              className="min-w-0 break-words font-mono text-[9px] leading-[1.35] text-attention"
              data-testid="flight-card-launch-unavailable-reason"
            >
              {launchDisabledReason}
            </span>
          ) : null}
          <LaunchPopover
            disabledLabel={labels.launchUnavailable}
            disabledReason={launchDisabledReason}
            trackingOnly={Boolean(launchDisabledReason && card.hasPrimaryReservation)}
            label={labels.launch}
            taskId={card.taskId}
          />
        </div>
      ) : null}

      {hasLifecycleActions ? (
        <div className="relative z-10">
          <WorkbenchLifecycleActions
            actions={card.lifecycleActions}
            compactHiddenGitActions={
              hasDeliveredPr ? DELIVERED_PR_GIT_ACTIONS : undefined
            }
            runId={card.runId}
            runKind={card.latestRunKind === "agent" ? "agent" : "flow"}
          />
        </div>
      ) : null}

      {card.parentTask ? (
        <div
          className="relative z-10 flex flex-wrap items-center gap-1 font-mono text-[10px] text-mute"
          data-testid="flight-card-delegated-by"
        >
          <span>↳ {labels.delegatedBy}</span>
          <Link
            className="rounded border border-line bg-ivory px-1 py-px font-semibold text-ink-2 hover:border-amber hover:text-amber"
            href={`/projects/${card.parentTask.projectSlug}/tasks/${card.parentTask.number}`}
          >
            {card.parentTask.keyRef}
          </Link>
        </div>
      ) : null}
      {card.childTasks.length > 0 ? (
        <div className="relative z-10">
          <TaskDecomposition
            childTasks={card.childTasks}
            labels={labels.decomposition}
          />
        </div>
      ) : null}
    </div>
  );
}
