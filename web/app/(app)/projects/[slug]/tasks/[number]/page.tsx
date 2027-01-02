import type { Metadata } from "next";
import type { ReactElement } from "react";
import type { TaskEditableTarget } from "@/components/board/task-card-editing";
import type { RunStatus, TaskStatus } from "@/lib/db/schema";

import { getTranslations } from "next-intl/server";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import { AttentionPageScope } from "@/components/attention/attention-page-scope";
import { FlowGraphViewSection } from "@/components/board/flow-graph-view-section";
import { CommentComposer } from "@/components/social/comment-composer";
import { TaskTimeline } from "@/components/social/task-timeline";
import { LazyDisclosure } from "@/components/tasks/lazy-disclosure";
import { TaskDetailHeader } from "@/components/tasks/task-detail-header";
import { buildTaskDetailTranslations } from "@/components/tasks/task-detail-labels";
import { TaskLaunchConfigSection } from "@/components/tasks/task-launch-config-section";
import { TaskQualificationSection } from "@/components/tasks/task-qualification-section";
import { TaskRunsHistorySection } from "@/components/tasks/task-runs-history-section";
import RunDiff from "@/components/workbench/run-diff";
import { getSessionUser } from "@/lib/authz";
import { loadTaskDetailPageData } from "@/lib/queries/task-detail-page";
import { readTaskAgentParticipants } from "@/lib/queries/task-detail";
import { taskNextAction } from "@/lib/tasks/task-next-action";
import { isRetryBacklogTask } from "@/lib/tasks/execution-target-schema";

type PageProps = {
  params: Promise<{ slug: string; number: string }>;
};

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("nav");

  return { title: t("board") };
}

function parseTaskNumber(raw: string): number | null {
  const parsed = Number.parseInt(raw, 10);

  return Number.isInteger(parsed) && parsed >= 1 && String(parsed) === raw
    ? parsed
    : null;
}

export default async function TaskDetailPage({
  params,
}: PageProps): Promise<ReactElement> {
  const { slug, number } = await params;

  const user = await getSessionUser();

  if (!user) redirect("/login");

  const taskNumber = parseTaskNumber(number);

  if (taskNumber === null) notFound();

  const pageData = await loadTaskDetailPageData(slug, taskNumber, user);

  if (!pageData) notFound();

  const {
    detail,
    canAct,
    discussableAgentIds,
    reviewed,
    initiatives,
    nameById,
    recipientEligibleById,
    platformStatus,
    launchConfig,
    manualLaunchability,
    forceLaunchability,
    qualification,
    qualificationExecutionContext,
    mentionCandidates,
    manualAgents,
    graph: loadedGraph,
    activeLaunchIntent,
  } = pageData;

  const [work, participants] = await Promise.all([
    getTranslations("agentWork"),
    readTaskAgentParticipants({
      projectId: detail.project.id,
      userId: user.id,
      taskId: detail.task.id,
    }),
  ]);
  const latestRun = detail.latestFlowRun ? detail.runs[0] ?? null : null;
  const latestPr =
    latestRun?.delivery.artifact.kind === "pr"
      ? latestRun.delivery.artifact
      : null;
  const resolvingRun =
    detail.runs.find((run) => run.id === detail.resolvingRunId) ?? null;

  const {
    t,
    tProduct,
    tQualification,
    tRunStatus,
    locale,
    graphLabels,
    diffLabels,
    timelineLabels,
    launchConfigItems,
    headerLabels,
    runsHistoryLabels,
    composerLabels,
  } = await buildTaskDetailTranslations({
    detail,
    launchConfig,
    latestPrNumber: latestPr?.number,
    qualification,
  });

  const launchDisabledReason =
    platformStatus.kind !== "ready" && !detail.project.usesProjectHostPlacement
      ? t("launchSupervisorUnavailable")
      : manualLaunchability === "launchable"
        ? undefined
        : manualLaunchability === "blocked" && detail.openBlockers.length > 0
          ? `${t("launchBlocked")} ${detail.openBlockers
              .map((b) => `${b.key}-${b.number}`)
              .join(", ")}`
          : t(`launchReason.${manualLaunchability}`);

  // ADR-119: the runs-history "Run again" (force-relaunch) button stays enabled
  // while a run is active — only the TASK gates flagged/blocked (and supervisor
  // readiness) disable it.
  const forceLaunchDisabledReason =
    platformStatus.kind !== "ready" && !detail.project.usesProjectHostPlacement
      ? t("launchSupervisorUnavailable")
      : forceLaunchability === "launchable"
        ? undefined
        : forceLaunchability === "blocked" && detail.openBlockers.length > 0
          ? `${t("launchBlocked")} ${detail.openBlockers
              .map((b) => `${b.key}-${b.number}`)
              .join(", ")}`
          : t(`launchReason.${forceLaunchability}`);

  const editableTask: TaskEditableTarget = {
    taskId: detail.task.id,
    number: detail.task.number,
    keyRef: detail.keyRef,
    revision: detail.task.revision,
    targetOnly: !activeLaunchIntent && isRetryBacklogTask(detail.task.status, latestRun?.status ?? null),
    title: detail.task.title,
    prompt: detail.task.prompt,
    flowId: detail.task.flowId,
    assignedAgentLinkId: detail.task.assignedAgentLinkId ?? null,
    targetRevision: detail.task.targetRevision,
    runnerId: detail.task.runnerId,
    baseBranch: detail.task.baseBranch,
    targetBranch: detail.task.targetBranch,
    promotionMode: detail.task.promotionMode,
    executionPolicy: detail.task.executionPolicy,
    priority: detail.task.priority,
    relations: detail.relations,
  };

  // D10: the page is organized around the task's state and its next action.
  const nextAction = taskNextAction({
    taskStatus: detail.task.status as TaskStatus,
    launchable: launchDisabledReason === undefined,
    latestRun: latestRun
      ? { status: latestRun.status as RunStatus, hasPr: latestPr !== null }
      : null,
    completionReady: detail.latestFlowRun?.completionReady ?? false,
    canAct,
    launchStatusInput: pageData.launchStatusInput,
  });
  const launchStatusLabel = nextAction.launchStatus
    ? t(`launchStatus.${nextAction.launchStatus}`)
    : undefined;

  const qualificationSummaryTitle = qualification?.decision
    ? `${t("qualificationTitle")} · ${tQualification(`decision.${qualification.decision}`)}`
    : t("qualificationTitle");

  return (
    <div className="flex flex-col gap-6">
      <AttentionPageScope
        pathname={`/projects/${encodeURIComponent(slug)}/tasks/${detail.task.number}`}
        projectIds={[detail.project.id]}
        surface="task"
      />
      <TaskDetailHeader
        canAct={canAct}
        canReturn={pageData.canReturn}
        detail={detail}
        discussableAgentIds={discussableAgentIds}
        editableTask={editableTask}
        forceLaunchDisabledReason={forceLaunchDisabledReason}
        labels={headerLabels}
        latestPr={latestPr}
        latestRun={latestRun}
        launchDisabledReason={launchDisabledReason}
        launchStatusLabel={launchStatusLabel}
        hasPrimaryReservation={Boolean(activeLaunchIntent && !activeLaunchIntent.auxiliary)}
        trackHelper={activeLaunchIntent?.auxiliary}
        manualAgents={manualAgents}
        nameById={nameById}
        nextAction={nextAction}
        participantAgentIds={participants.map(({agentId}) => agentId)}
        qualification={qualification}
        recipientEligibleById={recipientEligibleById}
        resolvingRun={resolvingRun}
        slug={slug}
        userId={user.id}
      />

      <TaskQualificationSection
        canAct={canAct}
        initiatives={initiatives}
        productLabels={{
          taskMaterial: tProduct("taskMaterial"),
          materialUnavailable: tProduct("materialUnavailable"),
          openDiscussion: tProduct("openDiscussion"),
          discussionSelection: (count) =>
            tProduct("discussionSelection", { count }),
        }}
        qualification={qualification}
        qualificationExecutionContext={qualificationExecutionContext}
        qualificationSummaryTitle={qualificationSummaryTitle}
        reviewed={reviewed}
        slug={slug}
        task={detail.task}
      />

      {launchConfig ? (
        <TaskLaunchConfigSection
          hint={t("nextLaunchSettingsHint")}
          items={launchConfigItems}
          title={t("nextLaunchSettings")}
        />
      ) : null}

      {participants.length ? (
        <details className="text-sm">
          <summary className="cursor-pointer">{work("participants")}</summary>
          <ul className="space-y-1 py-2">
            {participants.map(({ agentId, role }) => {
              const displayName =
                (detail.task.assignedAgent?.agentId === agentId
                  ? detail.task.assignedAgent.name
                  : null) ??
                detail.runs.find((run) => run.sourceAgentId === agentId)
                  ?.agentName ??
                manualAgents.find((agent) => agent.id === agentId)?.name ??
                mentionCandidates.find((agent) => agent.id === agentId)?.name ??
                null;

              return (
                <li key={`${agentId}:${role}`}>
                  <Link
                    className="break-all underline"
                    href={`/projects/${encodeURIComponent(slug)}/agents/${encodeURIComponent(agentId)}?tab=work&role=${role}`}
                    title={agentId}
                  >
                    {work(`role.${role}`)} ·{" "}
                    {displayName && displayName !== agentId ? (
                      <>
                        {displayName}{" "}
                        <span className="font-mono text-xs text-mute">
                          ({agentId})
                        </span>
                      </>
                    ) : (
                      agentId
                    )}
                  </Link>
                </li>
              );
            })}
          </ul>
        </details>
      ) : null}
      <TaskRunsHistorySection
        discussableAgentIds={discussableAgentIds}
        discussionTaskId={canAct ? detail.task.id : undefined}
        labels={runsHistoryLabels}
        locale={locale}
        runCount={detail.totals.runCount}
        runs={detail.runs}
        slug={slug}
        statusLabelFor={(status) =>
          tRunStatus.has(status) ? tRunStatus(status) : status
        }
        taskNumber={detail.task.number}
      />

      <section className="flex flex-col gap-3">
        <h2 className="text-[12px] font-semibold uppercase tracking-[0.08em] text-mute">
          {t("timelineTitle")}
        </h2>
        <TaskTimeline items={detail.timeline} labels={timelineLabels} />
        {canAct ? (
          <CommentComposer
            labels={composerLabels}
            mentionCandidates={mentionCandidates}
            slug={slug}
            taskNumber={detail.task.number}
          />
        ) : null}
      </section>

      {loadedGraph ? (
        <LazyDisclosure summary={t("latestRunTitle")} testId="task-run-graph">
          <FlowGraphViewSection
            labels={graphLabels}
            layout={loadedGraph.layout}
            nodeTooltips={loadedGraph.nodeTooltips}
            runContext={{
              runId: loadedGraph.runId,
              initialStatuses: loadedGraph.statuses.nodes,
              currentStepId: loadedGraph.currentStepId,
              runStatus: loadedGraph.runStatus,
            }}
            topology={loadedGraph.topology}
          />
        </LazyDisclosure>
      ) : null}

      {detail.latestFlowRun?.hasDiff ? (
        <LazyDisclosure summary={t("runDiffTitle")} testId="task-run-diff">
          <RunDiff labels={diffLabels} runId={detail.latestFlowRun.id} />
        </LazyDisclosure>
      ) : null}
    </div>
  );
}
