import type { ReactElement, ReactNode } from "react";
import type { buildRunDetailTranslations } from "@/components/runs/detail/run-detail-labels";
import type { RunNextAction } from "@/components/runs/run-outcome";
import type { SessionUser } from "@/lib/authz";
import type { loadRunDetailLayoutData } from "@/lib/queries/run-detail/run-detail-loader";

import { ExclamationTriangleIcon } from "@heroicons/react/24/outline";
import Link from "next/link";

import { AgentRetryControl } from "@/components/agents/agent-retry-control";
import { FlowGraphViewSection } from "@/components/board/flow-graph-view-section";
import { ResultWorkspace } from "@/components/product-workspace/result-workspace";
import { ReadinessSummary } from "@/components/run/readiness-summary";
import { AgentRunCenter } from "@/components/runs/agent-run-center";
import { AgentRunTranscript } from "@/components/runs/agent-run-transcript";
import { CutoverFailureBanner } from "@/components/runs/cutover-failure-banner";
import { DeliveryPolicyCancelButton } from "@/components/runs/delivery-policy-cancel-button";
import { ExecutionPolicyBadge } from "@/components/runs/execution-policy-badge";
import { FlowChecksLink } from "@/components/runs/flow-checks-link";
import { FlowRunCenter } from "@/components/runs/flow-run-center";
import { NodeInterruptTrigger } from "@/components/runs/node-interrupt-trigger";
import { OperationalRunResult, PrimaryContinuationNotice } from "@/components/runs/operational-run-result";
import { RunRecoverActions } from "@/components/runs/run-recover-actions";
import { RunSyncAttempt } from "@/components/runs/run-sync-attempt";
import { RunTranscriptHistory } from "@/components/runs/run-transcript-history";
import { TerminalCauseNotice } from "@/components/runs/terminal-cause-notice";
import { WorkspaceIntegrityNotice } from "@/components/runs/workspace-integrity-notice";
import { TaskReturnAction } from "@/components/tasks/task-return-action";
import { WorkbenchLifecycleActions } from "@/components/workbench/lifecycle-actions";
import { hasActiveGlobalRole, projectRolesForActions } from "@/lib/authz";
import { isLiveRunStatus } from "@/lib/runs/live-inspector";

type LoadedRunDetailOk = Extract<
  Awaited<ReturnType<typeof loadRunDetailLayoutData>>,
  { kind: "ok" }
>;
type RunDetailTranslations = Awaited<
  ReturnType<typeof buildRunDetailTranslations>
>;

export function buildRunShellHeaderMeta({
  loaded,
  translations,
  runId,
}: {
  loaded: LoadedRunDetailOk;
  translations: RunDetailTranslations;
  runId: string;
}) {
  const {
    detail,
    role,
    canAct,
    packageProvenance,
    isOperational,
    flowGraph,
    flowResultDto,
    viewerLifecycleActions,
  } = loaded;
  const { t, tOperational } = translations;

  const canInterruptNode =
    detail.status === "Running" &&
    detail.runKind === "flow" &&
    detail.currentStepId !== null;
  const interruptControl = canInterruptNode ? (
    <NodeInterruptTrigger canAct={canAct} runId={runId} />
  ) : null;
  const hasFlowHeading =
    !!flowGraph && !isOperational && flowResultDto.graph.kind === "ready";
  const currentStepHasHeader =
    hasFlowHeading &&
    flowResultDto.graph.kind === "ready" &&
    flowResultDto.graph.nodes.some((node) => node.id === detail.currentStepId);
  const projectFlow = detail.runKind === "flow";
  const policyBadge = (
    <ExecutionPolicyBadge
      labels={{
        supervised: t("execPolicySupervised"),
        assisted: t("execPolicyAssisted"),
        unattended: t("execPolicyUnattended"),
        custom: t("execPolicyCustom"),
      }}
      policy={detail.executionPolicy}
    />
  );
  const detailActions = projectFlow
    ? viewerLifecycleActions.filter((action) => action !== "stop")
    : viewerLifecycleActions;
  const headerStop =
    projectFlow &&
    viewerLifecycleActions.includes("stop") &&
    projectRolesForActions(["recoverRun"]).includes(role) ? (
      <WorkbenchLifecycleActions
        actions={["stop"]}
        runId={runId}
        runKind="flow"
        stopLabel={t("headerStopRun")}
        variant="detail"
      />
    ) : null;

  const currentNodeLabel =
    flowGraph?.topology.nodes.find((n) => n.id === detail.currentStepId)
      ?.displayLabel ?? null;
  const shellTitle =
    detail.taskTitle ??
    detail.taskRef ??
    detail.sourceAgentDisplayName ??
    detail.sourceAgentId ??
    (isOperational ? tOperational("title") : detail.branch);
  const provenanceSuffix = packageProvenance
    ? ` · ${t("fromPackage", {
        name:
          packageProvenance.localPackageName ?? packageProvenance.packageName,
        version: packageProvenance.versionLabel,
      })}`
    : "";
  const shellSubtitle = detail.flowRef
    ? `${detail.flowRef}${currentNodeLabel ? ` › ${currentNodeLabel}` : ""}${provenanceSuffix}`
    : `${t("eyebrow")} / ${detail.projectSlug}`;

  return {
    interruptControl,
    hasFlowHeading,
    currentStepHasHeader,
    projectFlow,
    policyBadge,
    detailActions,
    headerStop,
    shellTitle,
    shellSubtitle,
  };
}

export function buildRunChecksAndOutcome({
  loaded,
  translations,
  hasWorkbench,
  deliveryHref,
  hasHeaderPromotionOperation,
}: {
  loaded: LoadedRunDetailOk;
  translations: RunDetailTranslations;
  hasWorkbench: boolean;
  deliveryHref: string;
  hasHeaderPromotionOperation: boolean;
}) {
  const {
    detail,
    canAct,
    evidence,
    verification,
    publicResult,
    isOperational,
    operational,
    showReview,
    reviewData,
    reviewReadiness,
    isCutoverHistory,
  } = loaded;
  const { t, tOperational, tReadiness, resultStatusLabels } = translations;

  const gateRows = new Set(
    [
      ...(evidence?.results.checks ?? []),
      ...(evidence?.results.previous ?? []),
    ].map((row) => row.id),
  );

  const checksSummary: ReactNode = verification ? (
    <ReadinessSummary
      labels={{
        state: {
          ready: tReadiness("recordedClear"),
          none: tReadiness("noChecks"),
          excluded: tReadiness("policyExcluded"),
          unevaluated: tReadiness("unevaluated"),
          unknown: tReadiness("verificationUnknown"),
          blocked: tReadiness("blocked"),
          stale: tReadiness("stale"),
          failed: tReadiness("failed"),
          waiting: tReadiness("waiting"),
          overridden: tReadiness("overridden"),
        },
        summary: tReadiness("flowVerification"),
        reasons: tReadiness("reasons"),
      }}
      reasons={verification.reasons.map((reason) => {
        if (reason.kind === "artifact") {
          return {
            id: `artifact:${reason.id}`,
            explanation: tReadiness("missingEvidence", { id: reason.id }),
            nextAction: tReadiness("produceEvidence"),
          };
        }

        const { status } = reason;

        return {
          id: `gate:${reason.rowId}`,
          explanation: tReadiness(`gateDetails.${status}.reason`, {
            id: reason.id,
          }),
          nextAction: tReadiness(`gateDetails.${status}.nextAction`),
          evidence:
            hasWorkbench &&
            status !== "pending" &&
            status !== "running" &&
            gateRows.has(`gate:${reason.rowId}`) ? (
              <FlowChecksLink
                workbench
                label={tReadiness("viewGateEvidence", { id: reason.id })}
                rowId={reason.rowId}
              />
            ) : null,
        };
      })}
      state={verification.state}
    />
  ) : null;

  const attention: ReactNode =
    verification &&
    (verification.state === "failed" ||
      verification.state === "stale" ||
      verification.state === "blocked") ? (
      <FlowChecksLink
        label={`${tReadiness("flowVerification")} · ${tReadiness(verification.state)}`}
        workbench={hasWorkbench}
      />
    ) : null;

  const requestCheck = (rowId?: string): ReactNode => {
    if (!rowId) return null;
    const reachable = hasWorkbench
      ? gateRows.has(`gate:${rowId}`)
      : verification?.reasons.some(
          (r) => r.kind === "gate" && r.rowId === rowId,
        );

    return reachable ? (
      <FlowChecksLink
        label={tReadiness("requestCheck")}
        rowId={rowId}
        workbench={hasWorkbench}
      />
    ) : null;
  };

  const isHumanWorking = detail.status === "HumanWorking";
  const hasOperationalResult =
    operational?.state === "terminal" || isLiveRunStatus(detail.status);
  const reviewOwnsChecks = !!(showReview && reviewData && reviewReadiness);

  let nextAction: RunNextAction | undefined;

  if (detail.pendingHitl && !isCutoverHistory) {
    nextAction = {
      label: t(
        canAct ? "inspectorActionOpenPendingInput" : "outcomeInspectDecision",
      ),
      href: "#pending-input",
      reason: t(canAct ? "outcomeDecisionRequired" : "outcomeReadOnly"),
    };
  } else if (detail.continuation.claim || isHumanWorking) {
    nextAction = {
      label: t("handoff"),
      href: "#run-handoff",
      reason: t(canAct ? "outcomeHandoffAvailable" : "outcomeReadOnly"),
    };
  } else if (
    detail.status === "Crashed" &&
    !isOperational &&
    detail.recoverable
  ) {
    nextAction = {
      label: t("crashTitle"),
      href: "#run-recovery",
      reason: t(canAct ? "crashRecoverableHint" : "outcomeReadOnly"),
    };
  } else if (
    isOperational &&
    operational?.state === "terminal" &&
    (!operational.successful || operational.cleanup?.state === "exhausted")
  ) {
    nextAction = {
      label: tOperational("title"),
      href: "#operation-result",
      reason: t(canAct ? "outcomeOperationAttention" : "outcomeReadOnly"),
    };
  } else if (showReview && reviewData) {
    nextAction = {
      label: t("flowCenterReviewChanges"),
      href: deliveryHref,
      reason: t(
        reviewData.addressedDirty
          ? "addressedDirty"
          : !canAct
            ? "outcomeReadOnly"
            : hasHeaderPromotionOperation
              ? "outcomeDeliveryAvailable"
              : "outcomeReviewRequired",
      ),
    };
  } else if (canAct && detail.continuation.reworkClaimAvailable) {
    nextAction = {
      label: t("handoff"),
      href: "#run-handoff",
      reason: t("outcomeReworkClaimAvailable"),
    };
  } else if (detail.status === "Crashed" && !isOperational) {
    nextAction = {
      label: t("crashTitle"),
      href: "#run-recovery",
      reason: t(canAct ? "notRecoverable" : "outcomeReadOnly"),
    };
  }

  const outcomeSummary = isOperational
    ? hasOperationalResult && operational
      ? tOperational(
          operational.continuationAttention
            ? "continuationAttention"
            : (operational.effectiveOutcome ?? "pending"),
        )
      : t("outcomeUnknown")
    : publicResult
      ? resultStatusLabels[publicResult.resultStatus]
      : t(
          isLiveRunStatus(detail.status)
            ? "outcomeRunning"
            : "outcomeNoStructuredResult",
        );

  return {
    checksSummary,
    attention,
    requestCheck,
    reviewOwnsChecks,
    nextAction,
    outcomeSummary,
    hasOperationalResult,
  };
}

export function RunDetailPrimaryResult({
  loaded,
  translations,
  user,
  showAgentCenter,
  hasOperationalResult,
  reviewOwnsChecks,
  attention,
  interruptControl,
}: {
  loaded: LoadedRunDetailOk;
  translations: RunDetailTranslations;
  user: SessionUser;
  showAgentCenter: boolean;
  hasOperationalResult: boolean;
  reviewOwnsChecks: boolean;
  attention: ReactNode;
  interruptControl: ReactNode;
}): ReactElement | null {
  const {
    detail,
    canAct,
    canReadRepoFiles,
    settings,
    isOperational,
    operational,
    flowGraph,
    flowResultDto,
    restartTarget,
  } = loaded;
  const {
    t,
    locale,
    tActivity,
    flowGraphLabels,
    flowRunCenterLabels,
    agentRunCenterLabels,
  } = translations;

  if (!flowGraph && !showAgentCenter) return null;

  return (
    <section className="min-w-0 max-w-full" data-testid="run-primary-result">
      {flowGraph && !isOperational ? (
        <FlowRunCenter
          askViewer={{ id: user.id, canAct }}
          checksLink={reviewOwnsChecks ? null : attention}
          graphView={
            <FlowGraphViewSection
              heightClassName="h-[var(--flow-canvas-height,420px)]"
              labels={flowGraphLabels}
              layout={flowGraph.layout}
              nodeTooltips={flowGraph.nodeTooltips}
              runContext={{
                runId: detail.runId,
                initialStatuses: flowGraph.statuses.nodes,
                currentStepId: flowGraph.statuses.currentStepId,
                runStatus: detail.status,
                restrictedNodeIds: settings
                  ? settings.nodes
                      .filter((n) => n.classes.length > 0)
                      .map((n) => n.nodeId)
                  : [],
              }}
              topology={flowGraph.topology}
            />
          }
          interruptControl={interruptControl}
          labels={flowRunCenterLabels}
          locale={locale}
          restartTarget={
            restartTarget && {
              id: restartTarget.id,
              nodeId: restartTarget.nodeId,
              checkpointAvailable: Boolean(restartTarget.checkpointRef),
            }
          }
          result={flowResultDto}
        />
      ) : (
        <>
          <div
            className="mb-4 flex flex-wrap items-center gap-3"
            data-testid="agent-run-actions"
          >
            {detail.retryOfRunId ? (
              <p className="text-xs text-mute">
                {tActivity("retryOf")}{" "}
                <Link
                  className="underline"
                  href={`/runs/${detail.retryOfRunId}`}
                >
                  {detail.retryOfRunId.slice(0, 8)}
                </Link>
              </p>
            ) : null}
            {canAct &&
            detail.runKind === "agent" &&
            ["Failed", "Crashed"].includes(detail.status) &&
            (detail.agentKind === "operational" ||
              detail.agentWorkspace === "none" ||
              detail.agentWorkspace === "repo_read") ? (
              <AgentRetryControl runId={detail.runId} />
            ) : null}
          </div>
          {isOperational ? (
            <section id="operation-result" tabIndex={-1}>
              {operational && hasOperationalResult ? (
                <OperationalRunResult
                  canAct={canAct}
                  canReadEvidence={canReadRepoFiles}
                  isGlobalAdmin={hasActiveGlobalRole(user, "admin")}
                  outcome={operational}
                  runId={detail.runId}
                />
              ) : (
                <p className="text-sm text-mute">{t("outcomeUnknown")}</p>
              )}
            </section>
          ) : (
            <AgentRunCenter
              labels={agentRunCenterLabels}
              result={flowResultDto}
            />
          )}
          <AgentRunTranscript
            defaultOpen
            canAnswerStructuredAsk={canAct}
            labels={flowRunCenterLabels.transcript}
            live={isLiveRunStatus(detail.status)}
            readerId={user.id}
            runId={detail.runId}
          />
        </>
      )}
    </section>
  );
}

export function RunDetailTopBanners({
  loaded,
  translations,
  userId,
  projectFlow,
  policyBadge,
  detailActions,
}: {
  loaded: LoadedRunDetailOk;
  translations: RunDetailTranslations;
  userId: string;
  projectFlow: boolean;
  policyBadge: ReactNode;
  detailActions: LoadedRunDetailOk["viewerLifecycleActions"];
}): ReactElement {
  const {
    detail,
    canAct,
    productPresentation,
    productRunner,
    artifactLinks,
    handoff,
    syncAttempt,
    syncPanel,
  } = loaded;
  const { t, locale, productText } = translations;
  const policy = detail.deliveryPolicySnapshot;

  return (
    <>
      {translations.returnActionLabels && detail.status === "Done" ? (
        <TaskReturnAction labels={translations.returnActionLabels} runId={detail.runId} />
      ) : null}
      {productText ? (
        <section
          className="min-w-0 rounded-lg border border-line bg-paper p-3"
          data-testid="product-run-transcript"
        >
          {productRunner ? (
            <p className="mb-2 text-xs text-mute">
              {productRunner.id} · {productRunner.model}
            </p>
          ) : null}
          {handoff && detail.taskNumber != null ? (
            <Link
              className="mb-2 inline-block text-xs font-semibold text-ink underline"
              href={`/product/projects/${detail.projectSlug}/new?task=${detail.taskNumber}`}
              prefetch={false}
            >
              {productText("discussTask")}
            </Link>
          ) : null}
          <ResultWorkspace
            canShare={productPresentation}
            followupProjectSlug={handoff?.projectSlug}
            handoff={handoff}
            links={artifactLinks}
            runId={detail.runId}
          >
            <RunTranscriptHistory
              canAnswerStructuredAsk={canAct}
              defaultMode="compact"
              nodeId={null}
              readerId={userId}
              runId={detail.runId}
              scope="run"
            />
          </ResultWorkspace>
        </section>
      ) : null}

      {detail.runnerResolutionWarnings.length > 0 ? (
        <section
          className="flex gap-2 rounded-[10px] border border-amber-line bg-amber-soft px-3 py-2 text-[12px] text-amber"
          data-testid="run-runner-resolution-warnings"
        >
          <ExclamationTriangleIcon
            aria-hidden="true"
            className="mt-[1px] size-4 shrink-0"
          />
          <div className="min-w-0">
            <h2 className="text-[12px] font-semibold">
              {t("runnerResolutionWarningTitle")}
            </h2>
            <ul className="mt-1 flex list-disc flex-col gap-1 pl-4 font-mono text-[10px] leading-snug">
              {detail.runnerResolutionWarnings.map((item) => (
                <li key={item.warning.slotKey}>
                  {item.warning.sessionName
                    ? `${item.warning.sessionName}: ${item.warning.message}`
                    : `${item.sessionName}: ${item.warning.message}`}
                </li>
              ))}
            </ul>
          </div>
        </section>
      ) : null}

      {projectFlow ? null : policyBadge}

      {detail.cutoverFailure ? (
        <CutoverFailureBanner
          labels={{
            title: t("cutoverFailureTitle"),
            reason: t("cutoverFailureReason"),
            history: t("cutoverFailureHistory"),
            evidence: t("cutoverFailureEvidence"),
            worktree: t("cutoverFailureWorktree"),
          }}
          locale={locale}
          occurredAt={detail.cutoverFailure.occurredAt}
          runId={detail.runId}
        />
      ) : null}

      {/* A live refresh during Snapshot temporarily disables every Git
          action. Keep the dialog owner mounted across that claim. */}
      {detailActions.length > 0 || detail.lifecycleFacts.busy || (canAct && syncAttempt) ? (
        <WorkbenchLifecycleActions
          actions={detailActions}
          runId={detail.runId}
          runKind={detail.runKind}
          syncAttempt={
            canAct && syncAttempt ? (
              <RunSyncAttempt attempt={syncAttempt} />
            ) : null
          }
          syncDefaults={{
            strategy: detail.syncStrategyDefault,
            runnerOptions: syncPanel?.sync.runnerOptions ?? [],
            defaultRunnerId: syncPanel?.sync.defaultRunnerId ?? null,
            latestAttemptId: syncAttempt?.id,
          }}
          variant="detail"
          workspaceAvailable={
            Boolean(detail.worktreePath || detail.addressedCheckout) &&
            !detail.pruned
          }
        />
      ) : null}

      {policy?.trigger === "auto_on_ready" && detail.status === "Review" ? (
        <section
          className="rounded-[10px] border border-amber-line bg-amber-soft p-4"
          data-testid="run-delivery-policy-auto"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="m-0 font-mono text-[11px] text-amber">
              {t("policyAutoBanner")}
            </p>
            <DeliveryPolicyCancelButton
              labels={{
                cancel: t("policyCancelAuto"),
                cancelling: t("policyCancelling"),
                error: t("policyCancelError"),
              }}
              runId={detail.runId}
            />
          </div>
        </section>
      ) : null}

      {detail.branchDelivery?.publication ? (
        <p
          className="rounded-md border border-line-soft bg-paper p-3 font-mono text-sm"
          data-testid="run-branch-delivery-published"
        >
          {t("branchDeliveryPublished", detail.branchDelivery.publication)}
        </p>
      ) : null}
    </>
  );
}

export function RunDetailTerminalAndCrash({
  loaded,
  translations,
  user,
}: {
  loaded: LoadedRunDetailOk;
  translations: RunDetailTranslations;
  user: SessionUser;
}): ReactElement {
  const { detail, canAct, isOperational, admissionLimit, primaryContinuationAttention } = loaded;
  const { t, terminalCauseLabels } = translations;
  const runIntegrityLimit =
    admissionLimit ??
    primaryContinuationAttention?.integrityLimit ??
    (!isOperational ? detail.terminalCause?.integrityLimit : undefined);

  return (
    <>
      {runIntegrityLimit ? (
        <WorkspaceIntegrityNotice
          isGlobalAdmin={hasActiveGlobalRole(user, "admin")}
          limit={runIntegrityLimit}
          runId={detail.runId}
        />
      ) : null}

      {primaryContinuationAttention ? (
        <PrimaryContinuationNotice
          attention={primaryContinuationAttention}
          canAct={canAct}
          runId={detail.runId}
        />
      ) : null}

      {detail.status === "Failed" || detail.status === "Abandoned" ? (
        <TerminalCauseNotice
          cause={detail.terminalCause}
          labels={terminalCauseLabels}
          status={detail.status}
        />
      ) : null}

      {detail.status === "Crashed" ? (
        <section
          className="mb-6 rounded-[14px] border border-red-300 bg-red-50/60 p-5 dark:border-red-900/60 dark:bg-red-950/30"
          data-testid="run-crashed-section"
          id="run-recovery"
          tabIndex={-1}
        >
          <h2 className="mb-1 inline-flex items-center gap-2 font-sans text-[14px] font-bold tracking-[-0.01em] text-ink before:h-[7px] before:w-[7px] before:rounded-full before:bg-red-500 before:content-['']">
            {t("crashTitle")}
          </h2>
          <TerminalCauseNotice
            cause={detail.terminalCause}
            labels={terminalCauseLabels}
            showTitle={false}
            status={detail.status}
          />
          {detail.recoverable ? (
            <p className="mb-4 text-[13px] leading-[1.4] text-body">
              {t("crashRecoverableHint")}
            </p>
          ) : (
            <p
              className="mb-4 text-[13px] leading-[1.4] text-body"
              data-testid="run-not-recoverable"
            >
              {t("notRecoverable")}
            </p>
          )}
          {canAct && !isOperational ? (
            <RunRecoverActions
              canRecover={detail.recoverable}
              runId={detail.runId}
            />
          ) : null}
        </section>
      ) : null}
    </>
  );
}
