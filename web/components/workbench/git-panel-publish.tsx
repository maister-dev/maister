import type { ReactElement } from "react";

import { ArrowUpTrayIcon, ShareIcon } from "@heroicons/react/24/outline";
import { useState } from "react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";
import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import {
  primary,
  Section,
  type GitSectionProps,
} from "@/components/workbench/git-panel-kit";
import { HandoffBranchForm } from "@/components/workbench/handoff-branch-form";

// ADR-181 D4: publish under the public name — the remote, the name while no
// upstream fixes it, and a force confirmed against the exact head it replaces;
// the handoff form rides along unchanged.
export function GitPublishSection({
  runId,
  state,
  busy,
  dirtyCount,
  mutate,
  actionButton,
}: GitSectionProps & { runId: string }): ReactElement {
  const t = useTranslations("workbenchGit");
  const pending = state.pendingCreation;
  const [selectedRemote, setRemote] = useState<string | null>(
    () =>
      state.publishedRemote ??
      (state.remotes.includes("origin")
        ? "origin"
        : (state.remotes[0] ?? null)),
  );
  const remote = pending?.remote ?? selectedRemote;
  const publicationReview = state.publicationReviews?.find((review) => review.remote === remote)?.token;
  const [editedName, setNameValue] = useState<string | null>(null);
  const nameValue = editedName ?? state.suggestedPublicBranch ?? "";
  const [confirmedCreation, setConfirmedCreation] = useState<string | null>(null);
  const creationKey = pending && state.head && dirtyCount === 0 && nameValue.trim()
    ? JSON.stringify([runId, pending, nameValue.trim(), state.head, state.runStatus])
    : null;

  if (confirmedCreation && confirmedCreation !== creationKey)
    setConfirmedCreation(null);
  // D4: a non-fast-forward refusal's ref and remote head, while the operator
  // decides whether to replace it.
  const [forceTarget, setForceTarget] = useState<{
    ref: string;
    head: string;
    review: string;
  } | null>(null);
  const [publishedRef, setPublishedRef] = useState<string | null>(null);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [confirmedReview, setConfirmedReview] = useState<string | null>(null);
  const [continuationResetNotice, setContinuationResetNotice] = useState(false);
  const continuation = state.branchContinuation ?? null;
  const addressed = state.workspaceStatus !== undefined;
  const reviewedTarget = continuation && state.targetHead
    ? `${continuation.targetBranch} @ ${state.targetHead.slice(0, 12)}`
    : continuation?.targetBranch ?? "";
  const retryUpdate =
    continuation?.receipt?.state === "indeterminate" &&
    !continuation.hasConflict &&
    continuation.liveRemoteHead === continuation.expectedPriorHead;
  const retryVerification =
    ((continuation?.receipt?.state === "claiming" ||
      (continuation?.receipt?.state === "verified" && state.runStatus === "Review")) &&
      continuation.liveRemoteHead !== continuation.expectedPriorHead &&
      continuation.liveRemoteHead === state.head &&
      !continuation.hasConflict) ||
    continuation?.receipt?.state === "pushed_unverified_pr" ||
    (continuation?.receipt?.state === "indeterminate" &&
      !retryUpdate &&
      !continuation.hasConflict);
  const requiresReview =
    !continuation?.reviewedSource ||
    (!retryVerification && !state.targetHead);
  const reviewKey =
    continuation &&
    !requiresReview &&
    !continuation.hasConflict &&
    dirtyCount === 0 &&
    state.runStatus === "Review"
      ? JSON.stringify([runId, state.head, state.targetHead, continuation])
      : null;

  // A live refresh must never grant consent to a different source, target or receipt.
  if (confirmedReview && confirmedReview !== reviewKey) {
    setConfirmedReview(null);
    setContinuationResetNotice(true);
  }
  const nameFixed = !pending && (
    (state.publicBranch !== null && state.publishedRemote === remote) ||
    (state.upstream != null && state.upstream.remote === remote &&
      state.upstream.branch === state.suggestedPublicBranch));
  const forceReview = JSON.stringify([runId, remote, nameValue.trim(), state.head, publicationReview]);

  if (forceTarget && forceTarget.review !== forceReview)
    setForceTarget(null);

  function confirmBranchContinuation(): void {
    if (!continuation || !reviewKey || confirmedReview !== reviewKey || busy)
      return;
    const strategy = continuation.originalPr
      ? "pull_request"
      : "publish_branch";

    void mutate<{ pullRequestUrl?: string | null; commit?: string }>(
      "exportBranch",
      "promote",
      {
        deliveryPolicyOverride: {
          strategy,
          targetBranch: continuation.targetBranch,
        },
        ...(state.targetHead ? { reviewedTargetCommit: state.targetHead } : {}),
        ...(continuation.reviewedSource
          ? { reviewedSource: continuation.reviewedSource }
          : {}),
        confirmExistingBranchUpdate: {
          predecessorRunId: continuation.predecessorRunId,
          remote: continuation.remote,
          remoteBranch: continuation.remoteBranch,
          expectedPriorHead: continuation.expectedPriorHead,
          ...(continuation.originalPr
            ? { expectedPrNumber: continuation.originalPr.number }
            : {}),
        },
      },
      () => {
        setConfirmedReview(null);
        setPublishedRef(`${continuation.remote}/${continuation.remoteBranch}`);
      },
    ).then((failure) => {
      if (failure) setConfirmedReview(null);
    });
  }

  // `expectedHead`: the remote head the operator confirmed replacing — a force
  // leases exactly it, so newer work that landed since is refused, not lost.
  function publish(expectedHead?: string): void {
    const requested = nameValue.trim();
    const suggested = state.suggestedPublicBranch ?? "";

    if (pending && (!creationKey || confirmedCreation !== creationKey)) {
      setConfirmedCreation(creationKey);
      return;
    }
    // Reconciliation clears pendingCreation. Keep the reviewed remote selected.
    if (pending) setRemote(pending.remote);
    setConfirmedCreation(null);
    void mutate<{ publishedBranch?: string; publishedRef?: string }>(
      "exportBranch",
      "export-branch",
      {
        remote: remote ?? "origin",
        ...(publicationReview
          ? { publicationReview, branchName: nameFixed ? suggested : requested }
          : !nameFixed && requested !== "" && (pending || requested !== suggested)
          ? { branchName: requested }
          : {}),
        ...(pending ? { reviewedCreation: { attemptId: pending.attemptId, head: state.head } } : {}),
        snapshotDirty: false,
        ...(expectedHead ? { force: true, expectedHead } : { force: false }),
      },
      (result) => setPublishedRef(result?.publishedRef ?? null),
    ).then((failure) => {
      // A moved remote refuses again with its NEW head: confirm that one.
      setForceTarget(
        failure?.pushRejected === "non_fast_forward" &&
          failure.canForce &&
          typeof failure.remoteHead === "string" &&
          typeof failure.remoteRef === "string"
          ? { ref: failure.remoteRef, head: failure.remoteHead, review: forceReview }
          : null,
      );
    });
  }

  const retryBody =
    continuation && (retryUpdate || retryVerification)
      ? t(
          retryUpdate
            ? "continuation.retryUpdateBody"
            : "continuation.retryVerificationBody",
          {
            ref: `${continuation.remote}/${continuation.remoteBranch}`,
            head: state.head?.slice(0, 12) ?? "—",
          },
        )
      : null;

  const continuationPanel = continuation ? (
    <div
      className="flex flex-col gap-2 rounded border border-line bg-paper p-2.5"
      data-testid="git-panel-branch-continuation"
    >
      <p className="m-0 font-mono text-[10px] font-bold uppercase tracking-[0.06em] text-ink">
        {t("continuation.title")}
      </p>
      <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 font-mono text-[10px] text-ink-2">
        <dt>{t("continuation.source")}</dt>
        <dd
          className="m-0 min-w-0 break-all text-ink"
          title={`${continuation.preparationRef} @ ${continuation.preparationCommitSha}`}
        >
          {continuation.preparationRef} @{" "}
          {continuation.preparationCommitSha.slice(0, 12)}
        </dd>
        <dt>{t("continuation.destination")}</dt>
        <dd
          className="m-0 min-w-0 break-all text-ink"
          title={`${continuation.remote}/${continuation.remoteBranch} (${continuation.expectedPriorHead})`}
        >
          {continuation.remote}/{continuation.remoteBranch} (
          {t("continuation.expectedHead", {
            head: continuation.expectedPriorHead.slice(0, 12),
          })}
          )
        </dd>
        <dt>{t("continuation.target")}</dt>
        <dd
          className="m-0 min-w-0 break-all text-ink"
          title={
            state.targetHead
              ? `${continuation.targetBranch} @ ${state.targetHead}`
              : continuation.targetBranch
          }
        >
          {reviewedTarget}
        </dd>
        {continuation.originalPr ? (
          <>
            <dt>{t("continuation.originalPr")}</dt>
            <dd className="m-0 min-w-0 break-all">
              <a
                className="text-amber hover:underline"
                data-testid="git-panel-continuation-pr-link"
                href={continuation.originalPr.url}
                rel="noreferrer"
                target="_blank"
              >
                #{continuation.originalPr.number}
              </a>
            </dd>
          </>
        ) : null}
      </dl>
      {requiresReview &&
      state.workspaceStatus?.workingTree === "clean" &&
      !state.warnings.length &&
      continuation.receipt?.state !== "verified" ? (
        <p className="m-0 text-[11px] text-attention" role="status">
          {t("warnings.addressed", {
            facts: continuation.reviewedSource
              ? t("warnings.fact.targetHead")
              : t("warnings.fact.head"),
          })}
        </p>
      ) : null}
      {continuationResetNotice ? (
        <p
          className="m-0 rounded border border-attention/40 bg-attention-soft px-2 py-1 text-[11px] text-attention"
          data-testid="git-panel-continuation-refreshed"
          role="status"
        >
          {t("continuation.refreshedNotice")}
        </p>
      ) : null}
      {continuation.hasConflict || retryVerification || retryUpdate ? (
        <p
          className="m-0 rounded border border-danger/40 bg-danger/10 px-2 py-1 text-[11px] text-danger"
          data-testid="git-panel-continuation-conflict"
          role="alert"
        >
          {continuation.receipt?.state === "pushed_unverified_pr"
            ? t("continuation.pushedUnverifiedPr", {
                head: (
                  continuation.receipt.observedHead ??
                  state.head ??
                  continuation.expectedPriorHead
                ).slice(0, 12),
              })
            : (retryBody ??
              t("continuation.conflictBanner", {
                expected: continuation.expectedPriorHead.slice(0, 12),
                observed: (
                  continuation.liveRemoteHead ??
                  continuation.receipt?.observedHead ??
                  "—"
                ).slice(0, 12),
              }))}
        </p>
      ) : null}
      {continuation.receipt?.state === "verified" && state.runStatus !== "Review" ? (
        <p
          className="m-0 font-mono text-[10px] text-accent-4"
          data-testid="git-panel-continuation-verified"
        >
          {t("continuation.verified", {
            ref: `${continuation.remote}/${continuation.remoteBranch}`,
            head: (
              continuation.receipt.observedHead ??
              continuation.expectedPriorHead
            ).slice(0, 12),
          })}
        </p>
      ) : (
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="primary"
              data-testid="git-panel-continuation-confirm"
              disabled={busy !== null || !reviewKey}
              type="button"
              onClick={() => {
                setContinuationResetNotice(false);
                setConfirmedReview(reviewKey);
              }}
            >
              <ArrowUpTrayIcon aria-hidden="true" className="h-3.5 w-3.5" />
              {retryUpdate
                ? t("continuation.retryUpdate")
                : retryVerification
                  ? t("continuation.retryVerification")
                  : continuation.originalPr
                    ? t("continuation.confirmPrAction", {
                        number: continuation.originalPr.number,
                      })
                    : t("continuation.confirmBranchAction", {
                        branch: continuation.remoteBranch,
                      })}
            </Button>
          </div>
          {!reviewKey && busy === null ? (
            <p className="m-0 font-mono text-[10.5px] text-mute">
              {t("continuation.needsCleanReview")}
            </p>
          ) : null}
        </div>
      )}
      {confirmedReview && confirmedReview === reviewKey ? (
        <ConfirmDialog
          body={
            retryBody ??
            t("continuation.dialogBody", {
              candidate: continuation.reviewedSource?.head.slice(0, 12) ?? "—",
              ref: `${continuation.remote}/${continuation.remoteBranch}`,
              head: continuation.expectedPriorHead.slice(0, 12),
              target: reviewedTarget,
            })
          }
          busy={busy !== null}
          cancelLabel={t("cancel")}
          testId="git-panel-continuation-dialog"
          title={t("continuation.dialogTitle")}
          titleId="git-panel-continuation-title"
          onClose={() => setConfirmedReview(null)}
        >
          <div className="flex justify-end gap-2">
            <Button
              size="sm"
              variant="secondary"
              data-testid="git-panel-continuation-cancel"
              disabled={busy !== null}
              type="button"
              onClick={() => setConfirmedReview(null)}
            >
              {t("cancel")}
            </Button>
            <Button
              size="sm"
              variant="primary"
              data-testid="git-panel-continuation-submit"
              disabled={busy !== null}
              type="button"
              onClick={confirmBranchContinuation}
            >
              <ArrowUpTrayIcon aria-hidden="true" className="h-3.5 w-3.5" />
              {retryUpdate
                ? t("continuation.retryUpdate")
                : retryVerification
                  ? t("continuation.retryVerification")
                  : t("continuation.dialogConfirm")}
            </Button>
          </div>
        </ConfirmDialog>
      ) : null}
    </div>
  ) : null;

  if (addressed || continuation) {
    return (
      <Section id="publish" title={t("section.publish")}>
        {continuationPanel}
      </Section>
    );
  }

  return (
    <Section id="publish" title={t("section.publish")}>
      {state.remotes.length > 1 && !pending ? (
        <SelectField
          label={t("publish.remote")}
          options={state.remotes.map((item) => ({ label: item, value: item }))}
          size="sm"
          value={remote ?? ""}
          onChange={setRemote}
        />
      ) : null}
      {nameFixed ? null : (
        <TextField
          inputTestId="git-panel-name"
          label={t("publish.name")}
          size="sm"
          value={nameValue}
          onChange={setNameValue}
        />
      )}
      {state.unpushedCommits !== null && state.unpushedCommits > 0 ? (
        <p className="m-0 font-mono text-[10px] text-ink-2">
          {t("publish.unpushed", { count: state.unpushedCommits })}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {actionButton({
          id: "exportBranch",
          tone: primary,
          blockedBy: dirtyCount > 0 ? t("hint.commitOrDiscardFirst")
            : state.publicationReviews && (!publicationReview || !nameValue.trim()) ? t("publish.reviewRequired")
            : pending && !creationKey ? t("publish.reviewRequired") : null,
          icon: <ArrowUpTrayIcon aria-hidden="true" className="h-3.5 w-3.5" />,
          onClick: () => publish(),
        })}
        <Button
          aria-expanded={handoffOpen}
          size="sm"
          variant="secondary"
          data-testid="git-panel-handoff-open"
          disabled={busy !== null}
          type="button"
          onClick={() => setHandoffOpen((open) => !open)}
        >
          <ShareIcon aria-hidden="true" className="h-3.5 w-3.5" />
          {t("publish.handoff")}
        </Button>
      </div>
      {publishedRef ? (
        <p className="m-0 font-mono text-[10px] text-accent-4">
          {t("publish.done", { ref: publishedRef })}
        </p>
      ) : null}
      {handoffOpen ? <HandoffBranchForm runId={runId} /> : null}

      {pending && confirmedCreation && confirmedCreation === creationKey && state.head ? (
        <ConfirmDialog
          body={t("publish.retryBody", {
            oldRef: `${pending.remote}/${pending.branch}`,
            oldHead: pending.head.slice(0, 12),
            ref: `${remote}/${nameValue.trim()}`,
            head: state.head.slice(0, 12),
          })}
          busy={busy !== null}
          cancelLabel={t("cancel")}
          testId="git-panel-creation-dialog"
          title={t("publish.retryTitle")}
          titleId="git-panel-creation-title"
          onClose={() => setConfirmedCreation(null)}
        >
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="secondary" type="button"
              disabled={busy !== null} onClick={() => setConfirmedCreation(null)}>
              {t("cancel")}
            </Button>
            <Button size="sm" variant="primary" type="button"
              data-testid="git-panel-creation-confirm"
              disabled={busy !== null} onClick={() => publish()}>
              {t("publish.retryConfirm")}
            </Button>
          </div>
        </ConfirmDialog>
      ) : null}

      {forceTarget ? (
        <ConfirmDialog
          body={t("publish.forceBody", {
            ref: forceTarget.ref,
            head: forceTarget.head.slice(0, 12),
          })}
          busy={busy !== null}
          cancelLabel={t("cancel")}
          testId="git-panel-force-dialog"
          title={t("publish.forceTitle")}
          titleId="git-panel-force-title"
          onClose={() => setForceTarget(null)}
        >
          {state.pr?.state === "open" ? (
            <p
              className="m-0 text-[13px] leading-[1.5] text-body"
              data-testid="git-panel-force-pr"
            >
              {t("publish.forcePr", { number: state.pr.number ?? "?" })}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button
              size="sm"
              variant="secondary"
              data-testid="git-panel-force-cancel"
              disabled={busy !== null}
              type="button"
              onClick={() => setForceTarget(null)}
            >
              {t("cancel")}
            </Button>
            <Button
              size="sm"
              variant="danger"
              data-testid="git-panel-force-confirm"
              disabled={busy !== null}
              type="button"
              onClick={() => publish(forceTarget.head)}
            >
              <ArrowUpTrayIcon aria-hidden="true" className="h-3.5 w-3.5" />
              {t("publish.forceConfirm", {
                head: forceTarget.head.slice(0, 12),
              })}
            </Button>
          </div>
        </ConfirmDialog>
      ) : null}
    </Section>
  );
}
