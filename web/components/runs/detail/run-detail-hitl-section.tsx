import type { ReactElement, ReactNode } from "react";
import type { buildRunDetailTranslations } from "@/components/runs/detail/run-detail-labels";
import type { RunDiffReviewContext } from "@/components/workbench/run-diff";
import type { loadRunDetailLayoutData } from "@/lib/queries/run-detail/run-detail-loader";

import { ArrowRightIcon } from "@heroicons/react/24/outline";
import Link from "next/link";

import { AssignmentActions } from "@/components/board/assignment-actions";
import { PendingHitlFocusRestorer } from "@/components/board/pending-hitl-focus-restorer";
import { RunHitlResponse } from "@/components/board/run-hitl-response";
import { RunTakeoverActions } from "@/components/board/run-takeover-actions";
import {
  offersTakeover,
  staleSummaryText,
} from "@/components/runs/detail/run-detail-labels";
import { DirtyResolutionBanner } from "@/components/runs/dirty-resolution-banner";
import { GateChatPanel } from "@/components/runs/gate-chat-panel";
import { RunContinuationActions } from "@/components/runs/run-continuation-actions";
import { buttonRecipe } from "@/components/ui/primitives";
import {
  ReviewWorkspace,
  ReviewWorkspaceUnavailable,
} from "@/components/workbench/review-workspace";
import {
  planReviewDecisionFromSchema,
  planReviewParentFromSchema,
} from "@/lib/flows/plan-review-view";
import { PENDING_HITL_RUN_STATUS } from "@/lib/services/hitl/types";
import { gitPanelHref } from "@/lib/workbench-git/panel-link";

type LoadedRunDetailOk = Extract<
  Awaited<ReturnType<typeof loadRunDetailLayoutData>>,
  { kind: "ok" }
>;
type RunDetailTranslations = Awaited<
  ReturnType<typeof buildRunDetailTranslations>
>;

export function RunDetailPendingHitlCards({
  loaded,
  translations,
  userId,
  displayWorktreePath,
  reviewDiffHref,
  requestCheck,
}: {
  loaded: LoadedRunDetailOk;
  translations: RunDetailTranslations;
  userId: string;
  displayWorktreePath: string;
  reviewDiffHref: string;
  requestCheck: (rowId?: string) => ReactNode;
}): ReactElement {
  const {
    detail,
    canAct,
    canReadRepoFiles,
    structuredAsks,
    hasReviewGate,
    dirtySummary,
    reviewGateCounts,
    isCutoverHistory,
    nextPending,
  } = loaded;
  const { t, workbenchDiffLabels, gateDiffReviewLabels } = translations;

  const canClaim =
    detail.status === "NeedsInput" &&
    (!detail.addressedCheckout || canReadRepoFiles) &&
    offersTakeover(detail.pendingHitl?.schema);

  const planReviewParent = detail.pendingHitl
    ? planReviewParentFromSchema(detail.pendingHitl.schema)
    : null;
  const planDecisionOrder = new Map(
    (planReviewParent?.decisions ?? []).map((decision, index) => [
      decision.id,
      index,
    ]),
  );
  const planDecisionIdOf = (
    pendingHitl: (typeof detail.pendingHitls)[number],
  ): string | null =>
    pendingHitl.kind === "decision_request"
      ? (planReviewDecisionFromSchema(pendingHitl.schema)?.decisionId ?? null)
      : null;
  const pendingPlanDecisionIds = detail.pendingHitls.flatMap((pendingHitl) => {
    const decisionId = planDecisionIdOf(pendingHitl);

    return decisionId ? [decisionId] : [];
  });
  const planDecisionOrdinal = (
    pendingHitl: (typeof detail.pendingHitls)[number],
  ): number | null => {
    const decisionId = planDecisionIdOf(pendingHitl);

    return decisionId === null
      ? null
      : (planDecisionOrder.get(decisionId) ?? null);
  };
  const planDecisionPositionOf = (
    pendingHitl: (typeof detail.pendingHitls)[number],
  ): { index: number; total: number } | null => {
    const ordinal = planDecisionOrdinal(pendingHitl);

    return ordinal === null || !planReviewParent
      ? null
      : { index: ordinal + 1, total: planReviewParent.decisionCount };
  };
  const isPlanDecisionCard = (
    pendingHitl: (typeof detail.pendingHitls)[number],
  ): boolean =>
    pendingHitl.kind === "decision_request" &&
    planReviewDecisionFromSchema(pendingHitl.schema) !== null;
  const secondaryPendingHitls = detail.pendingHitls
    .slice(1)
    .map((pendingHitl, position) => ({ pendingHitl, position }))
    .sort(
      (left, right) =>
        (planDecisionOrdinal(left.pendingHitl) ?? -1) -
          (planDecisionOrdinal(right.pendingHitl) ?? -1) ||
        left.position - right.position,
    )
    .map(({ pendingHitl }) => pendingHitl);

  const gateDiffReview: RunDiffReviewContext | undefined = hasReviewGate
    ? {
        currentUserId: userId,
        canComment: canAct && PENDING_HITL_RUN_STATUS.has(detail.status),
        labels: gateDiffReviewLabels,
      }
    : undefined;

  const primaryHitlResponse = detail.pendingHitl ? (
    <RunHitlResponse
      restoreFocusAfterResponse
      additionalNote={detail.pendingHitl.additionalNote}
      answerAttribution={detail.pendingHitl.answerAttribution}
      answerState={detail.pendingHitl.answerState}
      assignedContinuation={detail.pendingHitl.assignedContinuation}
      availableOptions={detail.pendingHitl.availableOptions}
      budgetProgress={detail.pendingHitl.budgetProgress}
      canAct={canAct}
      canReadRepoFiles={canReadRepoFiles}
      canRetryDelivery={detail.pendingHitl.canRetryDelivery}
      claimStage={detail.pendingHitl.claimStage}
      criticality={detail.pendingHitl.criticality}
      currentUserId={userId}
      declarationFingerprint={
        structuredAsks.get(detail.pendingHitl.hitlRequestId)
          ?.declarationFingerprint
      }
      displayedAskResponse={
        structuredAsks.get(detail.pendingHitl.hitlRequestId)
          ?.displayedAskResponse ?? detail.pendingHitl.displayedAskResponse
      }
      hitlRequestId={detail.pendingHitl.hitlRequestId}
      kind={detail.pendingHitl.kind}
      lookupLabels={
        structuredAsks.get(detail.pendingHitl.hitlRequestId)?.lookupLabels
      }
      nodeInterrupt={detail.pendingHitl.nodeInterrupt}
      options={detail.pendingHitl.options}
      pendingPlanDecisionIds={pendingPlanDecisionIds}
      prompt={detail.pendingHitl.prompt}
      reviewCounts={reviewGateCounts}
      runId={detail.runId}
      schema={
        structuredAsks.get(detail.pendingHitl.hitlRequestId)?.schema ??
        detail.pendingHitl.schema
      }
      storedResponse={detail.pendingHitl.storedResponse}
    />
  ) : null;

  return (
    <>
      <PendingHitlFocusRestorer
        pendingHitlIds={detail.pendingHitls.map(
          (pendingHitl) => pendingHitl.hitlRequestId,
        )}
        runId={detail.runId}
      />

      {detail.pendingHitl && !isCutoverHistory ? (
        (() => {
          const staleText = staleSummaryText(
            detail.pendingHitl.assignmentStaleEvidenceSummary,
          );

          return (
            <section
              className="rounded-[14px] border border-amber-line bg-[color-mix(in_oklab,var(--amber-soft)_45%,var(--paper))] p-5"
              data-pending-hitl-card="true"
              data-testid="pending-input-card"
              id="pending-input"
              tabIndex={-1}
            >
              <h2 className="mb-1 inline-flex items-center gap-2 font-sans text-[14px] font-bold tracking-[-0.01em] text-ink before:h-[7px] before:w-[7px] before:rounded-full before:bg-amber before:content-['']">
                {t("pendingTitle")}
                {detail.pendingHitls.length > 1 ? (
                  <span className="font-mono text-[10.5px] font-semibold tracking-[0.04em] text-mute">
                    {t("pendingCount", {
                      count: detail.pendingHitls.length,
                    })}
                  </span>
                ) : null}
              </h2>
              <p className="mb-4 text-[14px] leading-[1.4] text-ink">
                {planReviewParent
                  ? t("planReviewPrompt")
                  : detail.pendingHitl.prompt}
              </p>
              {requestCheck(detail.pendingHitl.verificationGateRowId)}
              <div className="mb-4 flex flex-wrap gap-2 font-mono text-[10.5px] tracking-[0.02em] text-mute">
                {detail.pendingHitl.assignmentActionKind ? (
                  <span className="rounded-md border border-amber-line bg-paper px-2 py-1 font-semibold text-ink-2">
                    {t("assignmentAction", {
                      action: detail.pendingHitl.assignmentActionKind,
                    })}
                  </span>
                ) : null}
                {detail.pendingHitl.assignmentRoleRefs.length > 0 ? (
                  <span className="rounded-md border border-amber-line bg-paper px-2 py-1 font-semibold text-ink-2">
                    {t("assignmentRoles", {
                      roles: detail.pendingHitl.assignmentRoleRefs.join(", "),
                    })}
                  </span>
                ) : null}
                {staleText ? (
                  <span className="rounded-md border border-amber-line bg-paper px-2 py-1 font-semibold text-amber">
                    {t("assignmentStaleEvidence", {
                      count: staleText,
                    })}
                  </span>
                ) : null}
                <span className="rounded-md border border-amber-line bg-paper px-2 py-1 font-semibold text-ink-2">
                  {detail.pendingHitl.assigneeLabel
                    ? t("assignmentClaimedBy", {
                        actor: detail.pendingHitl.assigneeLabel,
                      })
                    : t("assignmentUnclaimed")}
                </span>
              </div>
              <div className="mb-4 flex flex-wrap gap-2">
                <AssignmentActions
                  assigneeUserId={detail.pendingHitl.assigneeUserId}
                  assignmentId={detail.pendingHitl.assignmentId}
                  canAct={canAct}
                  currentUserId={userId}
                  labels={{
                    claim: t("assignmentClaim"),
                    release: t("assignmentRelease"),
                    takeOver: t("assignmentTakeOver"),
                  }}
                  status={detail.pendingHitl.assignmentStatus}
                />
              </div>
              {detail.pendingHitl.kind === "human" ||
              detail.pendingHitl.kind === "form" ? (
                <div id="agent-chat">
                  <GateChatPanel
                    canAct={canAct}
                    hitlRequestId={detail.pendingHitl.hitlRequestId}
                    labels={{
                      title: t("chatTitle"),
                      placeholder: t("chatPlaceholder"),
                      send: t("chatSend"),
                      sending: t("chatSending"),
                      unavailable: t("chatUnavailable"),
                      idleCostWarning: t("chatIdleCostWarning"),
                      revertNotice: t("chatRevertNotice"),
                      agentLabel: t("chatAgentLabel"),
                      error: t("chatError"),
                      transcript: {
                        thinking: t("chatThinking"),
                        rawEvent: t("chatRawEvent"),
                        input: t("chatToolInput"),
                        result: t("chatToolResult"),
                        copy: t("chatCopy"),
                        copied: t("chatCopied"),
                        toolCount: "{name} ×{count}",
                      },
                    }}
                    runId={detail.runId}
                  />
                </div>
              ) : null}
              {hasReviewGate &&
              (dirtySummary || detail.pendingHitl.dirtyResolution) ? (
                <DirtyResolutionBanner
                  canAct={canAct}
                  diffHref={reviewDiffHref}
                  dirty={
                    dirtySummary ?? {
                      files: [],
                      staged: 0,
                      unstaged: 0,
                      untracked: 0,
                      total: 0,
                    }
                  }
                  dirtyResolution={detail.pendingHitl.dirtyResolution}
                  hitlRequestId={detail.pendingHitl.hitlRequestId}
                  labels={{
                    title: t("dirtyTitle"),
                    summary: t("dirtySummary", {
                      staged: dirtySummary?.staged ?? 0,
                      unstaged: dirtySummary?.unstaged ?? 0,
                      untracked: dirtySummary?.untracked ?? 0,
                    }),
                    viewDiff: t("dirtyViewDiff"),
                    commit: t("dirtyCommit"),
                    discard: t("dirtyDiscard"),
                    discardConfirm: t("dirtyDiscardConfirm"),
                    proceed: t("dirtyProceed"),
                    recordedBadge: t("dirtyProceedBadge"),
                    error: t("dirtyError"),
                  }}
                  runId={detail.runId}
                />
              ) : null}
              {hasReviewGate && gateDiffReview ? (
                <ReviewWorkspace
                  decision={primaryHitlResponse}
                  diffLabels={workbenchDiffLabels}
                  labels={{
                    title: t("reviewWorkspaceTitle"),
                    source: t("reviewWorkspaceSource"),
                    decision: t("reviewWorkspaceDecision"),
                  }}
                  review={gateDiffReview}
                  runId={detail.runId}
                />
              ) : (
                primaryHitlResponse
              )}
              {canClaim ? (
                <div className="mt-4 border-t border-dashed border-amber-line pt-4">
                  <RunTakeoverActions
                    branch={detail.branch}
                    canAct={canAct}
                    displayWorktreePath={displayWorktreePath}
                    isOwner={false}
                    mode="claimable"
                    runId={detail.runId}
                    worktreePath={detail.worktreePath}
                  />
                </div>
              ) : null}
            </section>
          );
        })()
      ) : nextPending ? (
        <section
          aria-labelledby="next-pending-title"
          className="rounded-[14px] border border-amber-line bg-[color-mix(in_oklab,var(--amber-soft)_25%,var(--paper))] p-5"
          data-testid="next-pending-task"
        >
          <p className="font-mono text-[12px] text-mute">{t("noPending")}</p>
          <h2
            className="mt-2 text-[14px] font-semibold text-ink"
            id="next-pending-title"
          >
            {t("nextPending.title")}
          </h2>
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
            <span className="min-w-0 text-[13.5px] text-ink-2">
              {nextPending.taskRef ? (
                <span className="font-mono text-[12px] font-semibold text-ink">
                  {nextPending.taskRef} ·{" "}
                </span>
              ) : null}
              {nextPending.title}
            </span>
            <span className="font-mono text-[11px] text-mute">
              {t("nextPending.requests", {
                count: nextPending.requestCount,
              })}
            </span>
            <Link
              className={buttonRecipe({ variant: "primary", size: "sm" })}
              data-testid="next-pending-link"
              href={nextPending.href}
            >
              {t("nextPending.go")}
              <ArrowRightIcon aria-hidden="true" className="h-3.5 w-3.5" />
            </Link>
          </div>
        </section>
      ) : (
        <p className="rounded-[14px] border border-dashed border-line p-6 text-center font-mono text-[12px] text-mute">
          {t("noPending")}
        </p>
      )}

      {secondaryPendingHitls.map((pendingHitl) => (
        <section
          key={pendingHitl.hitlRequestId}
          className="mt-4 rounded-[14px] border border-amber-line bg-[color-mix(in_oklab,var(--amber-soft)_25%,var(--paper))] p-5"
          data-pending-hitl-card="true"
          data-plan-decision={
            isPlanDecisionCard(pendingHitl) ? "true" : undefined
          }
          data-testid="pending-input-card"
          tabIndex={-1}
        >
          {isPlanDecisionCard(pendingHitl) ? null : (
            <p className="mb-3 text-[14px] leading-[1.4] text-ink">
              {pendingHitl.prompt}
            </p>
          )}
          {requestCheck(pendingHitl.verificationGateRowId)}
          <div className="mb-4 flex flex-wrap gap-2 font-mono text-[10.5px] tracking-[0.02em] text-mute">
            {pendingHitl.assignmentActionKind ? (
              <span className="rounded-md border border-amber-line bg-paper px-2 py-1 font-semibold text-ink-2">
                {t("assignmentAction", {
                  action: pendingHitl.assignmentActionKind,
                })}
              </span>
            ) : null}
            <span className="rounded-md border border-amber-line bg-paper px-2 py-1 font-semibold text-ink-2">
              {pendingHitl.assigneeLabel
                ? t("assignmentClaimedBy", {
                    actor: pendingHitl.assigneeLabel,
                  })
                : t("assignmentUnclaimed")}
            </span>
          </div>
          <RunHitlResponse
            restoreFocusAfterResponse
            additionalNote={pendingHitl.additionalNote}
            answerAttribution={pendingHitl.answerAttribution}
            answerState={pendingHitl.answerState}
            assignedContinuation={pendingHitl.assignedContinuation}
            availableOptions={pendingHitl.availableOptions}
            budgetProgress={pendingHitl.budgetProgress}
            canAct={canAct}
            canReadRepoFiles={canReadRepoFiles}
            canRetryDelivery={pendingHitl.canRetryDelivery}
            claimStage={pendingHitl.claimStage}
            criticality={pendingHitl.criticality}
            currentUserId={userId}
            declarationFingerprint={
              structuredAsks.get(pendingHitl.hitlRequestId)
                ?.declarationFingerprint
            }
            displayedAskResponse={
              structuredAsks.get(pendingHitl.hitlRequestId)
                ?.displayedAskResponse ?? pendingHitl.displayedAskResponse
            }
            hitlRequestId={pendingHitl.hitlRequestId}
            kind={pendingHitl.kind}
            lookupLabels={
              structuredAsks.get(pendingHitl.hitlRequestId)?.lookupLabels
            }
            nodeInterrupt={pendingHitl.nodeInterrupt}
            options={pendingHitl.options}
            planDecisionPosition={planDecisionPositionOf(pendingHitl)}
            prompt={pendingHitl.prompt}
            reviewCounts={
              pendingHitl.kind === "human" ? reviewGateCounts : null
            }
            runId={detail.runId}
            schema={
              structuredAsks.get(pendingHitl.hitlRequestId)?.schema ??
              pendingHitl.schema
            }
            storedResponse={pendingHitl.storedResponse}
          />
        </section>
      ))}
    </>
  );
}

export function RunDetailHandoffSection({
  loaded,
  translations,
  userId,
  displayWorktreePath,
}: {
  loaded: LoadedRunDetailOk;
  translations: RunDetailTranslations;
  userId: string;
  displayWorktreePath: string;
}): ReactElement {
  const {
    detail,
    canAct,
    canReadRepoFiles,
    personalReview,
    hasReviewGate,
    isOperational,
  } = loaded;
  const { t, tAsk } = translations;
  const isHumanWorking = detail.status === "HumanWorking";

  return (
    <>
      {personalReview?.deliveredAt ? (
        <details
          className="mt-4 rounded-lg border border-line bg-paper p-3"
          data-testid="personal-review-answer"
        >
          <summary className="cursor-pointer text-sm font-semibold text-ink">
            {tAsk("answered")} · {personalReview.decision}
            <span
              className="ml-2 rounded border border-line px-2"
              title={personalReview.attribution.tokenLabel}
            >
              {tAsk("viaToken")}
            </span>
          </summary>
          <p className="mt-2 text-sm text-mute">
            {tAsk("responder", { name: personalReview.attribution.ownerUserId })}
          </p>
          {personalReview.note ? (
            <p className="mt-2 whitespace-pre-wrap text-sm text-ink-2">
              {personalReview.note}
            </p>
          ) : null}
        </details>
      ) : null}

      {!hasReviewGate && !isOperational ? (
        <ReviewWorkspaceUnavailable message={t("reviewWorkspaceUnavailable")} />
      ) : null}

      {isHumanWorking && detail.continuation.claim === null ? (
        <section
          className="mt-6 rounded-[14px] border border-[color-mix(in_oklab,var(--accent-4)_30%,var(--line))] bg-accent-4-soft/30 p-5"
          id="run-handoff"
          tabIndex={-1}
        >
          <h2 className="mb-3 inline-flex items-center gap-2 font-sans text-[14px] font-bold tracking-[-0.01em] text-ink before:h-[7px] before:w-[7px] before:rounded-full before:bg-accent-4 before:content-['']">
            {t("handoff")}
          </h2>
          <RunTakeoverActions
            addressedCheckout={detail.addressedCheckout}
            branch={detail.branch}
            canAct={canAct && (!detail.addressedCheckout || canReadRepoFiles)}
            displayWorktreePath={displayWorktreePath}
            isOwner={detail.takeoverOwnerUserId === userId}
            mode="working"
            runId={detail.runId}
            worktreePath={detail.worktreePath}
          />
        </section>
      ) : null}

      {detail.continuation.claim !== null ||
      detail.continuation.reworkClaimAvailable ||
      ((detail.status === "Review" ||
        detail.status === "Failed" ||
        detail.status === "Crashed") &&
        detail.continuation.disabledReason !== null) ? (
        <section
          className="mt-6 rounded-[14px] border border-[color-mix(in_oklab,var(--accent-4)_30%,var(--line))] bg-accent-4-soft/30 p-5"
          id="run-handoff"
          tabIndex={-1}
        >
          <h2 className="mb-3 inline-flex items-center gap-2 font-sans text-[14px] font-bold tracking-[-0.01em] text-ink before:h-[7px] before:w-[7px] before:rounded-full before:bg-accent-4 before:content-['']">
            {t("handoff")}
          </h2>
          <RunContinuationActions
            allowedReturnModes={detail.continuation.allowedReturnModes}
            anchorNodeId={detail.continuation.anchorNodeId}
            anchorNodeType={detail.continuation.anchorNodeType}
            branch={detail.branch}
            canAct={canAct}
            claimOwnerUserId={detail.continuation.claim?.ownerUserId ?? null}
            completeNodeDisabledReason={
              detail.continuation.completeNodeDisabledReason
            }
            defaultReturnMode={detail.continuation.defaultReturnMode}
            disabledReason={detail.continuation.disabledReason}
            disabledReasonCode={detail.continuation.disabledReasonCode}
            displayWorktreePath={
              canAct &&
              canReadRepoFiles &&
              detail.continuation.claim?.ownerUserId === userId
                ? displayWorktreePath
                : undefined
            }
            gitPanelPublishHref={gitPanelHref({
              runId: detail.runId,
              runKind: detail.runKind,
              actionId: "exportBranch",
            })}
            gitPanelTreeHref={gitPanelHref({
              runId: detail.runId,
              runKind: detail.runKind,
              actionId: "snapshotCommit",
            })}
            handoffSource={detail.continuation.handoffSource}
            originStatus={detail.continuation.originStatus}
            publishedSource={detail.continuation.publishedSource}
            reentryNodeId={detail.continuation.reentryNodeId}
            reworkClaimAvailable={detail.continuation.reworkClaimAvailable}
            runId={detail.runId}
            viewerUserId={userId}
            worktreePath={
              canAct &&
              canReadRepoFiles &&
              detail.continuation.claim?.ownerUserId === userId &&
              detail.worktreePath !== null
                ? detail.worktreePath
                : ""
            }
          />
        </section>
      ) : null}
    </>
  );
}
