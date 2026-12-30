import type { BoardColumn } from "@/lib/board";
import type {
  BoardData,
  BoardFlowIncompatibility,
  FlightCard as FlightCardData,
} from "@/lib/queries/board";
import type { TaskDecompositionLabels } from "@/components/board/task-decomposition";
import type { TaskQueueControlsLabels } from "@/components/board/task-queue-controls";
import type { RunStatusKey } from "@/lib/runs/run-status-tone";
import type { PlatformStatus } from "@/types/platform-status";
import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";
import clsx from "clsx";

import { FlightCard } from "@/components/board/flight-card";
import { BoardLaunchDialogs } from "@/components/board/launch-popover";
import { boardTaskGate } from "@/components/board/board-task-gate";
import { TaskCard } from "@/components/board/task-card";
import { buildWorkStageLabels } from "@/lib/work/work-row-labels";
import { RUN_STATUS_KEYS } from "@/lib/runs/run-status-tone";

export interface BoardProps {
  data: BoardData;
  slug: string;
  canAct: boolean;
  platformStatus: PlatformStatus;
}

const STAGE_KEY: Record<BoardColumn, string> = {
  Backlog: "backlog",
  Prepare: "prepare",
  InProduction: "production",
  OnReview: "review",
  InDelivery: "delivery",
  Crashed: "crashed",
  Done: "done",
};

const STAGE_DOT: Record<BoardColumn, string> = {
  Backlog:
    "bg-[repeating-linear-gradient(45deg,var(--mute-2)_0_2px,transparent_2px_3px)] !rounded-[2px]",
  Prepare: "bg-accent-2",
  InProduction:
    "bg-accent-4 shadow-[0_0_0_0_var(--accent-4)] animate-[pulse-dot_2.2s_ease-out_infinite]",
  OnReview: "bg-amber",
  InDelivery: "bg-accent-3",
  // M19: full Crashed-column styling is Phase 5; minimal entry keeps the
  // exhaustive Record typecheck-green.
  Crashed: "bg-danger",
  Done: "bg-accent-4 opacity-[0.45]",
};

const COLUMN_ORDER: readonly BoardColumn[] = [
  "Backlog",
  "Prepare",
  "InProduction",
  "OnReview",
  "InDelivery",
  "Crashed",
  "Done",
];

const COLUMN_LABEL: Record<BoardColumn, string> = {
  Backlog: "colBacklog",
  Prepare: "colPrepare",
  InProduction: "colProduction",
  OnReview: "colReview",
  InDelivery: "colDelivery",
  Crashed: "colCrashed",
  Done: "colDone",
};

export async function Board({
  data,
  slug,
  canAct,
  platformStatus,
}: BoardProps): Promise<ReactElement> {
  const t = await getTranslations("board");
  const tCommon = await getTranslations("common");
  const tLaunch = await getTranslations("launch");
  const tRun = await getTranslations("run");
  const tRunStatus = await getTranslations("run.runStatus");
  const tGit = await getTranslations("workbenchGit");
  const tWorkStage = await getTranslations("workStage");
  const tReadiness = await getTranslations("readiness");
  const runStatusLabels = Object.fromEntries(
    RUN_STATUS_KEYS.map((key) => [key, tRunStatus(key)]),
  ) as Record<RunStatusKey, string>;
  const decompositionLabels: TaskDecompositionLabels = {
    title: (count: number) => t("decompositionTitle", { count }),
    noRun: t("decompositionNoRun"),
    status: runStatusLabels,
  };
  const queueControlsLabels: TaskQueueControlsLabels = {
    priorityLow: t("priorityLow"),
    priorityNormal: t("priorityNormal"),
    priorityHigh: t("priorityHigh"),
    priorityUrgent: t("priorityUrgent"),
    pause: t("queuePause"),
    resume: t("queueResume"),
    paused: t("queuePaused"),
    error: t("editErrorGeneric"),
  };
  const flightLabels = {
    reworking: tRun("reworking"),
    claimedBy: t("claimedBy"),
    takeoverReturn: t("return"),
    elapsed: t("elapsed"),
    settingsRefused: tRun("settingsRefusedHint"),
    // T15 (M15): unified readiness badge labels from the `readiness.<state>`
    // namespace, replacing the old evidenceStale/mergeBlocked/externalGatePending.
    readiness: {
      ready: tReadiness("ready"),
      blocked: tReadiness("blocked"),
      stale: tReadiness("stale"),
      failed: tReadiness("failed"),
      waiting: tReadiness("waiting"),
      overridden: tReadiness("overridden"),
    },
    // M18 (T4.4): ready-to-promote / PR badge label.
    readyToPromote: t("readyToPromote"),
    autoPromoted: (lane: string) => t("autoPromoted", { lane }),
    // ADR-140 PR-state chip labels — sourced from the shared `run` namespace.
    workStage: buildWorkStageLabels(tWorkStage),
    prLink: (number: number | null, state: FlightCardData["prState"]) =>
      tGit("prChip", {
        number: number ?? "?",
        state: tGit(`prState.${state ?? "unknown"}`),
      }),
    prChip: {
      open: tRun("prOpen"),
      merged: tRun("prMerged"),
      closed: tRun("prClosed"),
      conflicts: tRun("prConflicts"),
      reopen: tRun("prReopen"),
    },
    runsCount: (count: number) => t("runsCount", { count }),
    launch: t("runAgain"),
    launchUnavailable: t("launchUnavailable"),
    unconfigured: t("unconfigured"),
    agentTarget: t("agentTarget"),
    needsAttention: t("needsAttention"),
    awaitingClarification: t("awaitingClarification"),
    flagged: t("flagged"),
    waitingOnChildren: t("waitingOnChildren"),
    waitingForCondition: t("waitingForCondition"),
    openRun: t("openRun"),
    activeNodeStatus: {
      running: t("activeNodeRunning"),
      needs: t("activeNodeNeeds"),
      failed: t("activeNodeFailed"),
      waiting: t("activeNodeWaiting"),
    },
    decomposition: decompositionLabels,
    delegatedBy: t("delegatedBy"),
  };
  const launchDisabledReason =
    platformStatus.kind === "ready" || data.usesProjectHostPlacement
      ? undefined
      : t("launchSupervisorUnavailable");
  const flowIncompatibilityReason = (
    incompatibility: BoardFlowIncompatibility | null,
  ): string | undefined => {
    if (!incompatibility) return undefined;

    switch (incompatibility.kind) {
      case "legacy_steps":
        return tLaunch("boardIncompatibility.legacySteps");
      case "engine_incompatible":
        return tLaunch("boardIncompatibility.engine", {
          reason: incompatibility.reason,
        });
      case "invalid_manifest":
        return tLaunch("boardIncompatibility.invalid");
    }
  };
  const launchableLatestRunStatuses = new Set([
    "Done",
    "Review",
    "Failed",
    "Abandoned",
    "Crashed",
  ]);
  const flightLaunchDisabledReason = (
    card: BoardData["columns"][BoardColumn]["flight"][number],
  ): string | undefined => {
    if (launchDisabledReason) return launchDisabledReason;
    if (!launchableLatestRunStatuses.has(card.runStatus)) {
      return t("launchBusy");
    }
    const gate = boardTaskGate({
      triageStatus: card.triageStatus,
      triageFlagOrigin: card.triageFlagOrigin,
      queuePaused: card.queuePaused,
      clarificationPending: card.workStageClarificationPending,
      relationBlocked: card.workStageBlocked,
    });

    if (gate === "flagged") return t("launchFlagged");
    if (gate === "queue_paused") return t("launchQueuePaused");
    if (gate === "clarification_pending")
      return t("launchClarificationPending");
    if (gate === "blocked") {
      if (!card.blockedBy.length) return t("launchBlockedShort");
      return `${t("launchBlocked")} ${card.blockedBy
        .map((b) => `${b.key}-${b.number}`)
        .join(", ")}`;
    }

    return flowIncompatibilityReason(card.flowIncompatibility);
  };
  const backlogLaunchDisabledReason = (
    card: BoardData["columns"][BoardColumn]["backlog"][number],
  ): string | undefined => {
    if (launchDisabledReason) return launchDisabledReason;
    const gate = boardTaskGate({
      triageStatus: card.triageStatus,
      triageFlagOrigin: card.triageFlagOrigin,
      queuePaused: card.queuePaused,
      clarificationPending: card.clarificationPending,
      relationBlocked: card.relationBlocked,
    });

    if (gate === "flagged") return t("launchFlagged");
    if (gate === "queue_paused") return t("launchQueuePaused");
    if (gate === "clarification_pending")
      return t("launchClarificationPending");
    if (gate === "blocked") {
      if (!card.blockedBy.length) return t("launchBlockedShort");
      return `${t("launchBlocked")} ${card.blockedBy.map((b) => `${b.key}-${b.number}`).join(", ")}`;
    }

    return flowIncompatibilityReason(card.flowIncompatibility);
  };

  const grid = (
    <section
      data-board
      aria-label="Task board"
      tabIndex={-1}
      className={clsx(
        "flex items-stretch gap-3.5 overflow-x-auto overflow-y-visible pb-3.5 [scroll-snap-type:x_proximity]",
        "data-[layout=swimlanes]:flex-col data-[layout=swimlanes]:overflow-x-visible",
        "data-[layout=list]:flex-col data-[layout=list]:overflow-x-visible data-[layout=list]:gap-2",
      )}
      data-layout="board"
    >
      {COLUMN_ORDER.map((col) => {
        const column = data.columns[col];

        return (
          <div
            key={col}
            className={clsx(
              "flex min-h-[420px] w-[296px] flex-none flex-col rounded-[14px] border border-line bg-[color-mix(in_oklab,var(--ivory)_40%,var(--paper))] [scroll-snap-align:start]",
              "[[data-layout=swimlanes]_&]:min-h-0 [[data-layout=swimlanes]_&]:w-auto [[data-layout=swimlanes]_&]:flex-1 [[data-layout=swimlanes]_&]:flex-row",
              "[[data-layout=list]_&]:min-h-0 [[data-layout=list]_&]:w-auto [[data-layout=list]_&]:flex-1",
            )}
            data-stage={STAGE_KEY[col]}
          >
            <header
              className={clsx(
                "sticky top-0 z-[2] flex items-center justify-between gap-2 rounded-t-[14px] border-b border-line bg-[color-mix(in_oklab,var(--ivory)_55%,var(--paper))] px-3.5 pb-[11px] pt-[13px]",
                "[[data-layout=swimlanes]_&]:static [[data-layout=swimlanes]_&]:w-[168px] [[data-layout=swimlanes]_&]:flex-none [[data-layout=swimlanes]_&]:flex-col [[data-layout=swimlanes]_&]:items-start [[data-layout=swimlanes]_&]:justify-center [[data-layout=swimlanes]_&]:rounded-[14px_0_0_14px] [[data-layout=swimlanes]_&]:border-b-0 [[data-layout=swimlanes]_&]:border-r",
              )}
            >
              <h3 className="m-0 inline-flex items-center gap-2.5 font-sans text-sm font-bold tracking-[-0.01em] text-ink">
                <span
                  className={clsx(
                    "h-2 w-2 flex-none rounded-full",
                    STAGE_DOT[col],
                  )}
                />
                {t(COLUMN_LABEL[col])}
                <span className="rounded-full border border-line bg-paper px-[7px] py-0.5 font-mono text-[10px] font-bold tracking-[0.04em] text-ink-2">
                  {column.total}
                </span>
              </h3>
              <span className="whitespace-nowrap font-mono text-[10px] font-bold tracking-[0.04em] text-amber">
                {tCommon("viewAll")} →
              </span>
            </header>

            <div
              className={clsx(
                "flex flex-col gap-2 p-2.5",
                "[[data-layout=swimlanes]_&]:flex-1 [[data-layout=swimlanes]_&]:flex-row [[data-layout=swimlanes]_&]:overflow-x-auto",
                "[[data-layout=list]_&]:grid [[data-layout=list]_&]:grid-cols-[repeat(auto-fill,minmax(320px,1fr))]",
              )}
            >
              {column.backlog.map((card) => (
                <div
                  key={card.taskId}
                  className="[[data-layout=swimlanes]_&]:w-[268px] [[data-layout=swimlanes]_&]:flex-none"
                >
                  <TaskCard
                    agentTargetLabel={(name) => t("agentTargetChip", { name })}
                    awaitingClarificationLabel={t("awaitingClarification")}
                    blockedByLabel={t(card.blockedBy.length ? "launchBlocked" : "launchBlockedShort")}
                    canAct={canAct}
                    card={card}
                    decompositionLabels={decompositionLabels}
                    delegatedByLabel={t("delegatedBy")}
                    delegatedRelaunchHint={
                      card.parentTask
                        ? t("delegatedRelaunchHint", {
                            key: card.parentTask.keyRef,
                          })
                        : undefined
                    }
                    flaggedLabel={t("flagged")}
                    launchDisabledLabel={
                      card.relationBlocked && !launchDisabledReason
                        ? t("launchBlockedShort")
                        : t("launchUnavailable")
                    }
                    launchDisabledReason={backlogLaunchDisabledReason(card)}
                    launchLabel={
                      card.runCount > 0 ? t("runAgain") : t("launchFirst")
                    }
                    launchStatusLabel={
                      card.launchStatus
                        ? t(`launchStatus.${card.launchStatus}`)
                        : undefined
                    }
                    queueControlsLabels={queueControlsLabels}
                    relationCandidates={data.relationCandidates}
                    runsCountLabel={(count) => t("runsCount", { count })}
                    slug={slug}
                    triagedLabel={t("triaged")}
                    unconfiguredLabel={t("unconfigured")}
                  />
                </div>
              ))}
              {column.flight.map((card) => (
                <div
                  key={card.runId}
                  className="[[data-layout=swimlanes]_&]:w-[268px] [[data-layout=swimlanes]_&]:flex-none"
                >
                  <FlightCard
                    canAct={canAct}
                    card={card}
                    labels={flightLabels}
                    launchDisabledReason={flightLaunchDisabledReason(card)}
                    slug={slug}
                  />
                </div>
              ))}
              {column.total === 0 ? (
                <div className="m-1.5 rounded-[10px] border-[1.5px] border-dashed border-line px-3.5 py-[22px] text-center font-mono text-[10.5px] leading-[1.5] tracking-[0.03em] text-mute-2">
                  —
                </div>
              ) : null}
            </div>
          </div>
        );
      })}
    </section>
  );

  return <BoardLaunchDialogs>{grid}</BoardLaunchDialogs>;
}
