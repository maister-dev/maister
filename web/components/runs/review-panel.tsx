"use client";

import type { ReadinessDTO } from "@/lib/queries/readiness";
import type { ExistingBranchUpdateConfirmation } from "@/lib/workbench-git/branch-continuation";
import type { ReactElement, ReactNode } from "react";

import { ArrowPathIcon } from "@heroicons/react/24/outline";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import clsx from "clsx";

import { CheckboxField } from "@/components/ui/checkbox-field";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";
import { branchNameSchema } from "@/lib/git-ref-names";
import {
  DiffView,
  type PreparedFile,
  type RunDiffFile,
} from "@/components/workbench/diff-view";
import { resolveUiErrorMessageKey } from "@/lib/ui-error-message";
import { buildRunHref } from "@/lib/runs/run-query-state";
import { isPhaseReady } from "@/lib/flows/graph/readiness-core";
import {
  buildPromotionRequestBody,
  githubPrErrorText,
  isMergedPrBehindResponse,
  isPublicationDivergedResponse,
  isPublicationPushRejectedResponse,
  isTargetDriftResponse,
  promotionBlockReason,
  type PromotionDeliveryPolicy,
  type PromotionMode,
  type ReviewedPromotionSource,
} from "@/lib/runs/promotion-operation";

// The prepared diff DTO the page builds server-side (`prepareDiff`): a per-file
// summary (path/status + `+`/`−` counts) and the syntax bundles the client diff
// hydrates. Repo-relative paths only — no server handles (FINDING C).
export type ReviewPanelDiff = {
  files: RunDiffFile[];
  perFile: PreparedFile[];
  // The diff was cut at the 4 MiB buffer bound: `files`/`perFile` are a partial
  // prefix. Promotion is blocked behind an explicit acknowledgement so a run is
  // never promoted on a diff the reviewer could not see in full.
  truncated: boolean;
};

export type ReviewPanelConflict = {
  kind?: "merge" | "rebase" | "sync";
  parentRepoPath: string;
  displayParentRepoPath?: string | null;
  targetBranch: string;
  runBranch: string;
  command?: string | null;
};

export type ReviewPanelLabels = {
  promoteTo: string;
  promotionMode: string;
  readinessReady: string;
  readinessBlocked: string;
  prLink: string;
  targetDrift: string;
  promoteAnyway: string;
  diffTruncated: string;
  promoteTruncated: string;
  promotionMerge: string;
  promotionRebaseMerge: string;
  promotionPullRequest: string;
  promotionAiRebaseMerge: string;
  // ADR-141: branch-sync dialog + behind/ahead chip + resolver copy.
  // `behindAhead` / `syncInProgress` are PRE-RESOLVED server-side (their values
  // are known there): this is a client component, and RSC cannot serialize a
  // function across the boundary — every label here must stay a plain string.
  behindAhead: string;
  syncBranch: string;
  syncInProgress: string;
  promotionInProgress: string;
  promotionInProgressHint: string;
  operationTakingLonger: string;
  resolveWithAgent: string;
  autoFinalize: string;
  autoFinalizeHint: string;
};

// ADR-141: the live sync state off the latest attempt. The update itself lives
// in the run git panel (ADR-181 D9); this panel only links into it.
export type ReviewPanelSync = {
  // Non-null ⇒ a sync claim is live (phase from the latest attempt); the panel
  // shows the phase and disables both promote and a second sync launch.
  inProgress: { phase: string } | null;
};

export interface ReviewPanelProps {
  id?: string;
  runId: string;
  // ADR-207: a task Run whose delivery has not started may record partial work.
  taskResolutionEditable?: boolean;
  branchDeliveryError?: string | null;
  branchDeliveryAttempted?: boolean;
  baseBranch: string | null;
  baseCommit: string | null;
  runBranch: string;
  targetBranch: string | null;
  promotionMode: PromotionMode;
  deliveryPolicy: PromotionDeliveryPolicy;
  reviewedTargetCommit: string | null;
  checksLink?: ReactNode;
  readiness: ReadinessDTO | null;
  diff: ReviewPanelDiff;
  diffContent?: ReactNode;
  labels: ReviewPanelLabels;
  prUrl?: string | null;
  prNumber?: number | null;
  // The parent repo path, named in the conflict card so the operator can resolve
  // the merge by hand. Server-state; null on a pre-M18 row.
  parentRepoPath?: string | null;
  displayParentRepoPath?: string | null;
  // A pre-M18 row whose branch metadata cannot be derived: the panel shows the
  // "relaunch to promote" PRECONDITION state instead of the Promote action.
  legacyNeedsRelaunch?: boolean;
  // Server-resolved drift (the live target HEAD moved since this render): the
  // panel opens directly in the drift state offering "Promote anyway".
  driftDetected?: boolean;
  // Server-detected merge conflict context (renders the manual-resolution card).
  conflict?: ReviewPanelConflict;
  // Whether the viewer may promote (= canAct). The review SURFACE (diff,
  // readiness, conflict context) is always visible; only the Promote action is
  // gated. The server `requireProjectAction(…,"promoteRun")` is the real
  // boundary — this is UI consistency / defense-in-depth.
  canPromote?: boolean;
  addressedReviewUnavailable?: boolean;
  addressedDirty?: boolean;
  reviewedSource?: ReviewedPromotionSource;
  continuation?: ExistingBranchUpdateConfirmation;
  // ADR-141: behind/ahead of the run branch vs its target (null when
  // the count could not be derived); branch-sync dialog seed + in-progress state.
  aheadBehind?: { ahead: number; behind: number } | null;
  sync?: ReviewPanelSync | null;
  // ADR-181 D9: the run git panel's Update section (`?git=update`) — every
  // sync entry point here links into it rather than owning a dialog.
  updateHref?: string | null;
}

const shell =
  "rounded-[14px] border border-line bg-[color-mix(in_oklab,var(--ivory)_35%,var(--paper))]";

// A sync entry point is a link into the git panel's Update section, styled as
// the small outline button it replaced.
const syncLink =
  "inline-flex items-center gap-1.5 rounded-md border border-line bg-paper px-3 py-1.5 font-mono text-[10px] font-bold uppercase tracking-[0.06em] text-ink-2 hover:border-mute";

function OperationStatus({
  detail,
  slow,
  slowText,
  title,
}: {
  detail: string;
  slow: boolean;
  slowText: string;
  title: string;
}): ReactElement {
  return (
    <div
      aria-live="polite"
      className="flex items-start gap-3 rounded-[10px] border border-accent-4/40 bg-accent-4-soft p-3 text-accent-4"
      data-testid="review-promotion-in-progress"
      role="status"
    >
      <ArrowPathIcon
        aria-hidden="true"
        className="mt-0.5 h-4 w-4 flex-none animate-spin"
      />
      <div className="min-w-0">
        <p className="font-mono text-[11px] font-bold">{title}</p>
        <p className="mt-0.5 font-mono text-[10.5px] leading-[1.45] text-ink-2">
          {detail}
        </p>
        {slow ? (
          <p className="mt-2 border-t border-accent-4/20 pt-2 font-mono text-[10.5px] leading-[1.45] text-amber">
            {slowText}
          </p>
        ) : null}
      </div>
    </div>
  );
}

export function ReviewPanel({
  id,
  runId,
  taskResolutionEditable = false,
  branchDeliveryError,
  branchDeliveryAttempted,
  baseBranch,
  baseCommit,
  runBranch,
  targetBranch,
  promotionMode,
  deliveryPolicy,
  reviewedTargetCommit,
  checksLink,
  readiness,
  diff,
  diffContent,
  labels,
  prUrl,
  prNumber,
  parentRepoPath,
  displayParentRepoPath,
  legacyNeedsRelaunch = false,
  driftDetected = false,
  conflict,
  canPromote = true,
  addressedReviewUnavailable = false,
  addressedDirty = false,
  reviewedSource,
  continuation,
  aheadBehind = null,
  sync = null,
  updateHref = null,
}: ReviewPanelProps): ReactElement {
  const t = useTranslations("run");
  const tWorkbench = useTranslations("workbench");
  const tGit = useTranslations("workbenchGit.errors");
  const tPublish = useTranslations("workbenchGit.publish");
  const tContinuation = useTranslations("workbenchGit.continuation");
  const router = useRouter();
  const [selectedMode, setMode] = useState<PromotionMode>(promotionMode);
  const mode = continuation ? promotionMode : selectedMode;
  const publishesBranch = promotionMode === "publish_branch";
  const [freshName, setFreshName] = useState<{ runId: string; value: string } | null>(null);
  const freshBranchName = freshName?.runId === runId && reviewedSource && !continuation &&
    (publishesBranch || mode === "pull_request") ? freshName.value : undefined;
  const nameError = freshBranchName === undefined ? null
    : !branchNameSchema.safeParse(freshBranchName).success ? t("invalidFreshBranch")
    : freshBranchName === targetBranch || freshBranchName === baseBranch
      ? tGit("protected_publication_target") : null;
  const needsPushConsent =
    freshBranchName !== undefined ||
    !!continuation ||
    (!!reviewedSource && !publishesBranch && deliveryPolicy.push === "never");
  const [approvedPush, setApprovedPush] = useState<string | null>(null);
  const pushKey = JSON.stringify([
    runId,
    mode,
    targetBranch,
    reviewedTargetCommit,
    reviewedSource?.fingerprint,
    reviewedSource?.head,
    freshBranchName,
    continuation,
  ]);
  const awaitingConsent = needsPushConsent && (approvedPush !== pushKey || !!nameError);
  const [busy, setBusy] = useState(false);
  const [promotionSlow, setPromotionSlow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [drift, setDrift] = useState(driftDetected);
  const [publicationError, setPublicationError] = useState<
    "publicationDiverged" | "publicationPushRejected" | null
  >(null);
  const [truncationAck, setTruncationAck] = useState(false);
  const [autoFinalize, setAutoFinalize] = useState(false);
  const [partialWork, setPartialWork] = useState(false);
  const offersPartialWork = taskResolutionEditable && mode === "pull_request";
  const syncClaimed = sync?.inProgress != null;
  const [conflictState, setConflictState] =
    useState<ReviewPanelConflict | null>(
      conflict
        ? {
            ...conflict,
            displayParentRepoPath:
              displayParentRepoPath ?? conflict.displayParentRepoPath,
          }
        : null,
    );
  const readinessReady =
    readiness && !addressedDirty
      ? publishesBranch
        ? isPhaseReady(readiness.readiness)
        : readiness.readiness === "ready"
      : false;
  const promotionInput = {
    targetBranch,
    deliveryPolicy:
      needsPushConsent && !continuation && !awaitingConsent
        ? { ...deliveryPolicy, push: "on_success" as const }
        : deliveryPolicy,
    mode,
    reviewedTargetCommit,
    reviewedSource,
    freshBranchName,
    continuation,
    canPromote,
    reviewReady: readinessReady,
    diffTruncated: diff.truncated,
    legacyNeedsRelaunch,
    truncationAcknowledged: truncationAck,
    autoFinalize,
  };
  const blockedPromotion = promotionBlockReason(promotionInput);

  useEffect(() => {
    if (!busy) return;

    const timer = window.setTimeout(() => setPromotionSlow(true), 8_000);

    return () => window.clearTimeout(timer);
  }, [busy]);

  function openUpdateSection(event: { preventDefault(): void }): void {
    if (!updateHref) return;
    const { pathname, search, hash, origin } = window.location;
    const target = new URL(updateHref, origin);

    if (target.origin !== origin || target.pathname !== pathname) return;

    event.preventDefault();
    window.history.pushState(
      null,
      "",
      buildRunHref(pathname, search, { git: "update" }) + hash,
    );
  }

  async function promote(allowTargetDrift: boolean): Promise<void> {
    const body = buildPromotionRequestBody(promotionInput, allowTargetDrift);

    if (!body || awaitingConsent || busy) return;

    setBusy(true);
    setError(null);
    setPublicationError(null);
    setConflictState(null);
    setPromotionSlow(false);

    try {
      // The flag freezes once the PR exists, so it lands before the promotion.
      if (offersPartialWork && partialWork) {
        const recorded = await fetch(`/api/runs/${runId}/delivery-policy`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            action: "set_task_resolution",
            resolvesTask: false,
          }),
        });

        if (!recorded.ok) {
          const data = (await recorded.json().catch(() => null)) as {
            code?: string;
          } | null;

          setError(t(resolveUiErrorMessageKey(data?.code)));

          return;
        }
      }

      const res = await fetch(`/api/runs/${runId}/promote`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

      if (res.ok) {
        router.refresh();

        return;
      }

      const data = (await res.json().catch(() => null)) as {
        code?: string;
        message?: string;
        details?: { reason?: string };
      } | null;

      const reason = data?.details?.reason;

      if (reason === "fresh_branch_required" && reviewedSource && !continuation) {
        setFreshName({ runId, value: "" });
        setApprovedPush(null);
        setError(tGit(reason));

        return;
      }

      if (reason === "protected_publication_target" || reason === "public_name_fixed") {
        setApprovedPush(null);
        setError(tGit(reason));

        return;
      }

      if (reason === "workspace_protocol_unsupported") {
        setError(t("addressedDeliveryUnsupported"));

        return;
      }

      if (reason === "dirty_worktree") {
        setError(t("addressedDirty"));

        return;
      }

      if (
        reason === "review_source_changed" ||
        reason === "review_source_required" ||
        reason === "reviewed_target_required"
      ) {
        setError(t("addressedReviewChanged"));
        router.refresh();

        return;
      }

      if (
        reason === "already_in_target" ||
        reason === "publication_base_changed"
      ) {
        setError(tGit(reason));

        return;
      }

      if (continuation && isTargetDriftResponse(data)) {
        setApprovedPush(null);
        setError(tContinuation("reviewTargetChanged"));
        router.refresh();

        return;
      }

      if (publishesBranch) {
        setError(data?.message ?? t(resolveUiErrorMessageKey(data?.code)));

        return;
      }

      if (isTargetDriftResponse(data)) {
        setDrift(true);
        router.refresh();

        return;
      }

      if (isPublicationDivergedResponse(data)) {
        setPublicationError("publicationDiverged");

        return;
      }

      if (isPublicationPushRejectedResponse(data)) {
        setPublicationError("publicationPushRejected");

        return;
      }

      if (isMergedPrBehindResponse(data)) {
        setError(t("mergedPrBehind"));

        return;
      }

      if (
        data?.code === "CONFLICT" &&
        (reason === "merge_conflict" ||
          reason === "rebase_conflict" ||
          reason === "sync_conflict")
      ) {
        const hasLocalRepo = Boolean(parentRepoPath);

        setConflictState({
          kind:
            reason === "sync_conflict"
              ? "sync"
              : reason === "rebase_conflict"
                ? "rebase"
                : "merge",
          displayParentRepoPath,
          parentRepoPath: parentRepoPath ?? "",
          targetBranch: body.targetBranch ?? "",
          runBranch,
          command:
            reason === "sync_conflict" && !hasLocalRepo
              ? null
              : reason === "rebase_conflict" ||
                  (reason === "sync_conflict" &&
                    (mode === "rebase_merge" || mode === "ai_rebase_merge"))
                ? `git rebase ${body.targetBranch ?? ""}`.trim()
                : `git merge --no-ff ${runBranch}`,
        });

        return;
      }

      setError(
        githubPrErrorText(data, {
          authRequired: tGit("github_auth_required"),
          cliFailed: tGit("github_cli_failed"),
        }) ?? t(resolveUiErrorMessageKey(data?.code)),
      );
    } catch {
      setError(t("error.generic"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      aria-busy={busy || syncClaimed}
      className={clsx(shell, !diffContent && "mt-6", "p-5")}
      data-testid="review-panel"
      id={id}
    >
      <h2 className="mb-4 inline-flex items-center gap-2 font-sans text-[14px] font-bold tracking-[-0.01em] text-ink before:h-[7px] before:w-[7px] before:rounded-full before:bg-accent-4 before:content-['']">
        {t("reviewTitle")}
      </h2>

      {!busy && (error ?? branchDeliveryError) ? (
        <p
          aria-live="polite"
          className="font-mono text-[10.5px] text-danger"
          role="alert"
        >
          {error ?? branchDeliveryError}
        </p>
      ) : null}

      {/* base → run → target spine */}
      <div className="mb-4 flex flex-wrap items-center gap-2 font-mono text-[11px] text-ink-2">
        {baseBranch ? (
          <span
            className="rounded-md border border-line bg-paper px-2 py-1 font-semibold"
            data-testid="review-base-branch"
          >
            {baseBranch}
            {baseCommit ? (
              <span className="ml-1.5 text-mute">{baseCommit.slice(0, 7)}</span>
            ) : null}
          </span>
        ) : null}
        <span aria-hidden="true" className="text-mute">
          →
        </span>
        <span
          className="rounded-md border border-amber-line bg-amber-soft px-2 py-1 font-semibold text-amber"
          data-testid="review-run-branch"
        >
          {runBranch}
        </span>
        {!publishesBranch && targetBranch ? (
          <>
            <span aria-hidden="true" className="text-mute">
              →
            </span>
            <span
              className="rounded-md border border-[color-mix(in_oklab,var(--accent-4)_35%,var(--line))] bg-accent-4-soft px-2 py-1 font-semibold text-accent-4"
              data-testid="review-target-branch"
            >
              {targetBranch}
            </span>
          </>
        ) : null}
      </div>

      {/* ADR-141: behind/ahead chip + branch-sync affordance */}
      {aheadBehind && (aheadBehind.behind > 0 || aheadBehind.ahead > 0) ? (
        <div
          className="mb-4 flex flex-wrap items-center gap-2"
          data-testid="review-ahead-behind"
        >
          <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-line bg-amber-soft px-2.5 py-1 font-mono text-[10.5px] font-bold text-amber">
            {labels.behindAhead}
          </span>
          {/* Gated at the ROUTE's granularity: sync is `promoteRun` (member),
              while this surface is `readBoard` (viewer). Offering it to a viewer
              only buys them a 403. */}
          {sync && !syncClaimed && canPromote && updateHref ? (
            <Link
              className={syncLink}
              data-testid="review-sync-open"
              href={updateHref}
              scroll={false}
              onNavigate={openUpdateSection}
            >
              <ArrowPathIcon aria-hidden="true" className="h-3.5 w-3.5" />
              {labels.syncBranch}
            </Link>
          ) : null}
        </div>
      ) : null}

      {/* ADR-141: a live sync claim — promote + a second sync launch are frozen */}
      {syncClaimed ? (
        <p
          className="mb-4 rounded-[10px] border border-accent-4/40 bg-accent-4-soft p-3 font-mono text-[11px] text-accent-4"
          data-testid="review-sync-in-progress"
          role="status"
        >
          {labels.syncInProgress}
        </p>
      ) : null}

      {/* readiness summary */}
      {readiness ? (
        <div className="mb-4" data-testid="review-readiness">
          <span
            className={clsx(
              "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[10.5px] font-bold",
              readinessReady
                ? "border-[color-mix(in_oklab,var(--accent-4)_35%,var(--line))] bg-accent-4-soft text-accent-4"
                : "border-amber-line bg-amber-soft text-amber",
            )}
          >
            {readinessReady ? labels.readinessReady : labels.readinessBlocked}
          </span>
          {checksLink}
          {addressedDirty ? (
            <p className="mt-2 text-sm text-amber" role="status">
              {t("addressedDirty")}
            </p>
          ) : null}
          {!readinessReady && readiness.reasons.length > 0 ? (
            <ul className="mt-2 flex list-none flex-col gap-1 p-0 font-mono text-[10.5px] text-mute">
              {readiness.reasons.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {prUrl ? (
        <p className="mb-4 font-mono text-[11px]">
          <a
            className="text-accent-4 underline hover:text-amber"
            href={prUrl}
            rel="noreferrer"
            target="_blank"
          >
            {labels.prLink}
            {prNumber ? ` #${prNumber}` : ""}
          </a>
        </p>
      ) : null}

      {conflictState ? (
        <div
          className="mb-4 rounded-[10px] border border-danger/40 bg-danger-soft p-4"
          data-testid="review-conflict"
          role="alert"
        >
          <p className="mb-2 font-mono text-[11px] font-bold text-danger">
            {conflictState.kind === "sync"
              ? tGit("sync_conflict")
              : t(
                  conflictState.kind === "rebase"
                    ? "rebaseConflictTitle"
                    : "conflictTitle",
                )}
          </p>
          <dl className="grid gap-1.5 font-mono text-[10.5px] text-ink-2">
            {(conflictState.kind ?? "merge") === "merge" &&
            conflictState.parentRepoPath ? (
              <div className="break-all">
                <dt className="inline text-mute">{t("conflictRepo")}: </dt>
                <dd className="inline">
                  {conflictState.displayParentRepoPath ??
                    conflictState.parentRepoPath}
                </dd>
              </div>
            ) : null}
            {conflictState.targetBranch ? (
              <div className="break-all">
                <dt className="inline text-mute">{t("conflictTarget")}: </dt>
                <dd className="inline">{conflictState.targetBranch}</dd>
              </div>
            ) : null}
            <div className="break-all">
              <dt className="inline text-mute">{t("conflictRunBranch")}: </dt>
              <dd className="inline">{conflictState.runBranch}</dd>
            </div>
            {conflictState.command ? (
              <div className="break-all">
                <dt className="inline text-mute">{t("conflictCommand")}: </dt>
                <dd className="inline font-bold">{conflictState.command}</dd>
              </div>
            ) : null}
          </dl>
          {sync && !syncClaimed && updateHref ? (
            <Link
              className={clsx(syncLink, "mt-3")}
              data-testid="review-conflict-resolve-agent"
              href={updateHref}
              scroll={false}
              onNavigate={openUpdateSection}
            >
              {labels.resolveWithAgent}
            </Link>
          ) : null}
        </div>
      ) : null}

      {addressedReviewUnavailable ? (
        <p className="mb-3 text-sm text-amber" role="status">
          {t("addressedReviewUnavailable")}
        </p>
      ) : legacyNeedsRelaunch ? (
        <p
          className="rounded-[10px] border border-amber-line bg-amber-soft p-4 font-mono text-[11px] leading-[1.5] text-amber"
          data-testid="review-relaunch"
          role="alert"
        >
          {t("relaunchToPromote")}
        </p>
      ) : !canPromote || addressedDirty ? null : diff.truncated &&
        !truncationAck ? (
        <div
          className="rounded-[10px] border border-amber-line bg-amber-soft p-4"
          data-testid="review-diff-truncated"
          role="alert"
        >
          <p className="mb-3 font-mono text-[11px] leading-[1.5] text-amber">
            {labels.diffTruncated}
          </p>
          <Button
            className="border-amber bg-amber font-mono text-[10px] font-bold uppercase tracking-[0.06em] text-on-amber hover:bg-amber-2"
            data-testid="review-promote-truncated"
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => setTruncationAck(true)}
          >
            {labels.promoteTruncated}
          </Button>
        </div>
      ) : blockedPromotion ? null : (
        <div className="flex flex-col gap-3">
          {busy ? (
            <OperationStatus
              detail={
                publishesBranch
                  ? t("branchDeliveryPublishingHint")
                  : mode === "pull_request"
                    ? t("pullRequestInProgressHint")
                    : labels.promotionInProgressHint
              }
              slow={promotionSlow}
              slowText={labels.operationTakingLonger}
              title={
                publishesBranch
                  ? t("branchDeliveryPublishing")
                  : labels.promotionInProgress
              }
            />
          ) : null}

          {!publishesBranch && !continuation ? (
            <SelectField
              className="w-full max-w-[260px]"
              label={labels.promotionMode}
              options={[
                { value: "merge", label: labels.promotionMerge },
                { value: "rebase_merge", label: labels.promotionRebaseMerge },
                { value: "pull_request", label: labels.promotionPullRequest },
                {
                  value: "ai_rebase_merge",
                  label: labels.promotionAiRebaseMerge,
                },
              ]}
              value={mode}
              onChange={(value) => {
                setApprovedPush(null);
                setMode(value as PromotionMode);
              }}
            />
          ) : null}

          {freshBranchName !== undefined ? (
            <TextField
              inputTestId="review-fresh-branch"
              label={tPublish("name")}
              value={freshBranchName}
              maxLength={255}
              isRequired
              isDisabled={busy}
              isInvalid={!!freshBranchName && !!nameError}
              errorMessage={freshBranchName ? nameError : null}
              onChange={(value) => {
                setApprovedPush(null);
                setFreshName({ runId, value });
              }}
            />
          ) : null}

          {needsPushConsent ? (
            <CheckboxField
              isDisabled={busy || !!nameError}
              isSelected={!awaitingConsent}
              testId="review-push-consent"
              onChange={(checked) => setApprovedPush(checked ? pushKey : null)}
            >
              {continuation ? (
                <>
                  {tContinuation("dialogBody", {
                    candidate: reviewedSource?.head.slice(0, 12) ?? "—",
                    ref: `${continuation.remote}/${continuation.remoteBranch}`,
                    head: continuation.expectedPriorHead.slice(0, 12),
                    target: targetBranch ?? "",
                  })}
                  {continuation.expectedPrNumber
                    ? " " +
                      tContinuation("confirmPrAction", {
                        number: continuation.expectedPrNumber,
                      })
                    : null}
                </>
              ) : freshBranchName !== undefined ? (
                nameError ? tPublish("reviewRequired") :
                  t(mode === "pull_request" ? "addressedFreshPr" : "addressedFreshBranch", {
                    branch: freshBranchName, head: reviewedSource?.head.slice(0, 12) ?? "", target: targetBranch ?? "",
                  })
              ) : mode === "pull_request" ? (
                t("addressedPushPr")
              ) : (
                t("addressedPushMerge", { branch: targetBranch ?? "" })
              )}
            </CheckboxField>
          ) : null}

          {offersPartialWork ? (
            <CheckboxField
              isSelected={partialWork}
              testId="review-partial-work"
              onChange={(nextValue) => setPartialWork(nextValue)}
            >
              {t("promotePartialWork")}
            </CheckboxField>
          ) : null}

          {/* ADR-141 (decision 19): ai_rebase_merge one-click chaining — OFF by
              default (two-step: the resolver returns the run to Review). */}
          {mode === "ai_rebase_merge" ? (
            <div data-testid="review-auto-finalize">
              <CheckboxField
                isSelected={autoFinalize}
                onChange={(nextValue) => setAutoFinalize(nextValue)}
              >
                {labels.autoFinalize}
              </CheckboxField>
              <p className="ml-6 mt-0.5 font-mono text-[10.5px] text-mute">
                {labels.autoFinalizeHint}
              </p>
            </div>
          ) : null}

          {drift && !continuation ? (
            <div
              className="rounded-[10px] border border-amber-line bg-amber-soft p-4"
              data-testid="review-drift"
              role="alert"
            >
              <p className="mb-3 font-mono text-[11px] leading-[1.5] text-amber">
                {labels.targetDrift}
              </p>
              <div className="flex items-center gap-2">
                {sync && !syncClaimed && updateHref ? (
                  <Link
                    className={clsx(
                      syncLink,
                      "border-amber bg-amber text-on-amber hover:bg-amber-2",
                    )}
                    data-testid="review-drift-sync"
                    href={updateHref}
                    scroll={false}
                    onNavigate={openUpdateSection}
                  >
                    {labels.syncBranch}
                  </Link>
                ) : null}
                <Button
                  className={clsx(
                    "border-amber font-mono text-[10px] font-bold uppercase tracking-[0.06em]",
                    busy && "opacity-60",
                  )}
                  isDisabled={busy || syncClaimed || awaitingConsent}
                  size="sm"
                  type="button"
                  variant="secondary"
                  onClick={() => void promote(true)}
                >
                  {busy ? (
                    <ArrowPathIcon
                      aria-hidden="true"
                      className="h-3.5 w-3.5 animate-spin"
                    />
                  ) : null}
                  {busy ? labels.promotionInProgress : labels.promoteAnyway}
                </Button>
              </div>
            </div>
          ) : (
            <Button
              className={clsx(
                "w-max bg-amber font-mono text-[11px] font-bold uppercase tracking-[0.06em] text-on-amber hover:bg-amber-2",
                busy && "opacity-60",
              )}
              data-testid="review-promote"
              isDisabled={busy || syncClaimed || awaitingConsent}
              size="sm"
              type="button"
              variant="primary"
              onClick={() => void promote(false)}
            >
              {busy ? (
                <ArrowPathIcon
                  aria-hidden="true"
                  className="h-3.5 w-3.5 animate-spin"
                />
              ) : null}
              {busy
                ? publishesBranch
                  ? t("branchDeliveryPublishing")
                  : labels.promotionInProgress
                : publishesBranch
                  ? t(
                      branchDeliveryAttempted || branchDeliveryError || error
                        ? "branchDeliveryRetry"
                        : "promotionPublishBranch",
                    )
                  : mode === "pull_request"
                    ? continuation?.expectedPrNumber
                      ? tContinuation("confirmPrAction", {
                          number: continuation.expectedPrNumber,
                        })
                      : t("inspectorActionPromotePullRequest")
                    : `${labels.promoteTo} ${targetBranch}`}
            </Button>
          )}

          {/* The live target HEAD this panel rendered against — carried into the
              promote payload as the optimistic-concurrency drift token. */}
          <input
            data-testid="reviewed-target-commit"
            name="reviewedTargetCommit"
            type="hidden"
            value={reviewedTargetCommit ?? ""}
          />

          {publicationError ? (
            <div
              className="rounded-[10px] border border-amber-line bg-amber-soft p-4"
              data-testid="review-publication-diverged"
              role="alert"
            >
              <p className="mb-3 font-mono text-[11px] leading-[1.5] text-amber">
                {t(publicationError)}
              </p>
              {updateHref ? (
                <Link
                  className={syncLink}
                  data-testid="review-publication-diverged-update"
                  href={updateHref}
                  scroll={false}
                  onNavigate={openUpdateSection}
                >
                  <ArrowPathIcon aria-hidden="true" className="h-3.5 w-3.5" />
                  {labels.syncBranch}
                </Link>
              ) : null}
            </div>
          ) : null}
        </div>
      )}
      {/* ADR-066 diff (server-built Shiki bundle, split/inline) */}
      {!addressedReviewUnavailable ? (
        <div className="mt-4">
          {diffContent ?? (
            <DiffView
              files={diff.files}
              labels={{
                empty: tWorkbench("diff.empty"),
                bodyUnavailable: tWorkbench("diff.bodyUnavailable"),
                added: tWorkbench("diff.added"),
                removed: tWorkbench("diff.removed"),
                displayMode: tWorkbench("diff.displayMode"),
                rich: tWorkbench("diff.rich"),
                raw: tWorkbench("diff.raw"),
                filterFiles: tWorkbench("diff.filterFiles"),
                filterFilesPlaceholder: tWorkbench(
                  "diff.filterFilesPlaceholder",
                ),
                filterNoMatches: tWorkbench("diff.filterNoMatches"),
                showFiles: tWorkbench("diff.showFiles"),
                hideFiles: tWorkbench("diff.hideFiles"),
                refresh: tWorkbench("diff.refresh"),
                viewMode: tWorkbench("diff.viewMode"),
                split: tWorkbench("diff.split"),
                unified: tWorkbench("diff.unified"),
                truncated: tWorkbench("diff.truncated"),
              }}
              perFile={diff.perFile}
              truncated={diff.truncated}
            />
          )}
        </div>
      ) : null}
    </section>
  );
}
