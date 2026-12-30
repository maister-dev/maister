import type { ReactElement } from "react";

import { ArrowUpTrayIcon, ShareIcon } from "@heroicons/react/24/outline";
import { useState } from "react";
import { useTranslations } from "next-intl";
import clsx from "clsx";

import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import {
  button,
  danger,
  fieldLabel,
  inputClass,
  neutral,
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
  // The remote and the public name seed from the read this section mounted
  // with; after that the operator's choice stands across refreshes.
  const [remote, setRemote] = useState<string | null>(
    () =>
      state.publishedRemote ??
      (state.remotes.includes("origin")
        ? "origin"
        : (state.remotes[0] ?? null)),
  );
  const [nameValue, setNameValue] = useState(
    () => state.suggestedPublicBranch ?? "",
  );
  // D4: a non-fast-forward refusal's ref and remote head, while the operator
  // decides whether to replace it.
  const [forceTarget, setForceTarget] = useState<{
    ref: string;
    head: string;
  } | null>(null);
  const [publishedRef, setPublishedRef] = useState<string | null>(null);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [continuationDialogOpen, setContinuationDialogOpen] = useState(false);
  const continuation = state.branchContinuation ?? null;
  const addressed = state.workspaceStatus !== undefined;
  const requiresReview =
    addressed &&
    (!continuation?.reviewedSource || (!!continuation.originalPr && !state.targetHead));
  const retryVerification =
    continuation?.receipt?.state === "pushed_unverified_pr" ||
    continuation?.receipt?.state === "indeterminate";
  const nameFixed = state.upstream != null && state.upstream.remote === remote;

  function confirmBranchContinuation(): void {
    if (!continuation || requiresReview) return;
    const strategy = continuation.originalPr ? "pull_request" : "publish_branch";

    void mutate<{ pullRequestUrl?: string | null; commit?: string }>(
      "exportBranch",
      "promote",
      {
        deliveryPolicyOverride: {
          strategy,
          targetBranch: continuation.targetBranch,
        },
        ...(continuation.originalPr && state.targetHead
          ? { reviewedTargetCommit: state.targetHead }
          : {}),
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
        setContinuationDialogOpen(false);
        setPublishedRef(`${continuation.remote}/${continuation.remoteBranch}`);
      },
    ).then((failure) => {
      if (failure) setContinuationDialogOpen(false);
    });
  }

  // `expectedHead`: the remote head the operator confirmed replacing — a force
  // leases exactly it, so newer work that landed since is refused, not lost.
  function publish(expectedHead?: string): void {
    const requested = nameValue.trim();
    const suggested = state.suggestedPublicBranch ?? "";

    void mutate<{ publishedBranch?: string; publishedRef?: string }>(
      "exportBranch",
      "export-branch",
      {
        remote: remote ?? "origin",
        // Sent only when the operator edited the pre-filled name.
        ...(!nameFixed && requested !== "" && requested !== suggested
          ? { branchName: requested }
          : {}),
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
          ? { ref: failure.remoteRef, head: failure.remoteHead }
          : null,
      );
    });
  }

  const continuationPanel = continuation ? (
    <div
      className="flex flex-col gap-2 rounded border border-line bg-paper p-2.5"
      data-testid="git-panel-branch-continuation"
    >
      <p className="m-0 font-mono text-[10px] font-bold uppercase tracking-[0.06em] text-ink">
        {t("continuation.title")}
      </p>
      <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 font-mono text-[10px] text-ink-2">
        <dt>{t("continuation.source")}</dt>
        <dd className="m-0 truncate text-ink">
          {continuation.preparationRef} @{" "}
          {continuation.preparationCommitSha.slice(0, 12)}
        </dd>
        <dt>{t("continuation.destination")}</dt>
        <dd className="m-0 truncate text-ink">
          {continuation.remote}/{continuation.remoteBranch} (
          {t("continuation.expectedHead", {
            head: continuation.expectedPriorHead.slice(0, 12),
          })}
          )
        </dd>
        <dt>{t("continuation.target")}</dt>
        <dd className="m-0 truncate text-ink">
          {continuation.targetBranch}
        </dd>
        {continuation.originalPr ? (
          <>
            <dt>{t("continuation.originalPr")}</dt>
            <dd className="m-0 truncate">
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
        <p className="m-0 text-[11px] text-amber" role="status">
          {t("warnings.addressed", {
            facts: continuation.reviewedSource ? t("warnings.fact.targetHead") : t("warnings.fact.head"),
          })}
        </p>
      ) : null}
      {continuation.hasConflict || retryVerification ? (
        <p
          className="m-0 rounded border border-danger/40 bg-danger/10 px-2 py-1 text-[11px] text-danger"
          data-testid="git-panel-continuation-conflict"
          role="alert"
        >
          {continuation.receipt?.state === "pushed_unverified_pr"
            ? t("continuation.pushedUnverifiedPr", {
                head: (
                  continuation.receipt.observedHead ??
                  continuation.expectedPriorHead
                ).slice(0, 12),
              })
            : t("continuation.conflictBanner", {
                expected: continuation.expectedPriorHead.slice(0, 12),
                observed: (
                  continuation.liveRemoteHead ??
                  continuation.receipt?.observedHead ??
                  "—"
                ).slice(0, 12),
              })}
        </p>
      ) : null}
      {continuation.receipt?.state === "verified" ? (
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
        <div className="flex flex-wrap gap-2">
          <button
            className={clsx(button, primary)}
            data-testid="git-panel-continuation-confirm"
            disabled={
              busy !== null ||
              dirtyCount > 0 ||
              requiresReview ||
              continuation.hasConflict ||
              state.runStatus !== "Review"
            }
            type="button"
            onClick={() => setContinuationDialogOpen(true)}
          >
            <ArrowUpTrayIcon aria-hidden="true" className="h-3.5 w-3.5" />
            {retryVerification
              ? t("continuation.retryVerification")
              : continuation.originalPr
              ? t("continuation.confirmPrAction", {
                  number: continuation.originalPr.number,
                })
              : t("continuation.confirmBranchAction", {
                  branch: continuation.remoteBranch,
                })}
          </button>
        </div>
      )}
      {continuationDialogOpen && !requiresReview ? (
        <ConfirmDialog
          body={retryVerification
            ? t("continuation.retryVerificationBody", {
                ref: `${continuation.remote}/${continuation.remoteBranch}`,
                head: state.head?.slice(0, 12) ?? "—",
              })
            : t("continuation.dialogBody", {
                ref: `${continuation.remote}/${continuation.remoteBranch}`,
                head: continuation.expectedPriorHead.slice(0, 12),
                target: continuation.targetBranch,
              })}
          busy={busy !== null}
          cancelLabel={t("cancel")}
          testId="git-panel-continuation-dialog"
          title={t("continuation.dialogTitle")}
          titleId="git-panel-continuation-title"
          onClose={() => setContinuationDialogOpen(false)}
        >
          <div className="flex justify-end gap-2">
            <button
              className={clsx(button, neutral)}
              data-testid="git-panel-continuation-cancel"
              disabled={busy !== null}
              type="button"
              onClick={() => setContinuationDialogOpen(false)}
            >
              {t("cancel")}
            </button>
            <button
              className={clsx(button, primary)}
              data-testid="git-panel-continuation-submit"
              disabled={busy !== null}
              type="button"
              onClick={confirmBranchContinuation}
            >
              <ArrowUpTrayIcon aria-hidden="true" className="h-3.5 w-3.5" />
              {retryVerification
                ? t("continuation.retryVerification")
                : t("continuation.dialogConfirm")}
            </button>
          </div>
        </ConfirmDialog>
      ) : null}
    </div>
  ) : null;

  if (addressed) {
    return (
      <Section id="publish" title={t("section.publish")}>
        {continuationPanel}
      </Section>
    );
  }

  return (
    <Section id="publish" title={t("section.publish")}>
      {continuationPanel}
      {state.remotes.length > 1 ? (
        <label className="flex flex-col gap-1">
          <span className={fieldLabel}>{t("publish.remote")}</span>
          <select
            className={inputClass}
            value={remote ?? ""}
            onChange={(event) => setRemote(event.target.value)}
          >
            {state.remotes.map((item) => (
              <option key={item} value={item}>
                {item}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {nameFixed ? null : (
        <label className="flex flex-col gap-1">
          <span className={fieldLabel}>{t("publish.name")}</span>
          <input
            className={inputClass}
            data-testid="git-panel-name"
            value={nameValue}
            onChange={(event) => setNameValue(event.target.value)}
          />
        </label>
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
          blockedBy: dirtyCount > 0 ? t("hint.commitOrDiscardFirst") : null,
          icon: <ArrowUpTrayIcon aria-hidden="true" className="h-3.5 w-3.5" />,
          onClick: () => publish(),
        })}
        <button
          aria-expanded={handoffOpen}
          className={clsx(button, neutral)}
          data-testid="git-panel-handoff-open"
          disabled={busy !== null}
          type="button"
          onClick={() => setHandoffOpen((open) => !open)}
        >
          <ShareIcon aria-hidden="true" className="h-3.5 w-3.5" />
          {t("publish.handoff")}
        </button>
      </div>
      {publishedRef ? (
        <p className="m-0 font-mono text-[10px] text-accent-4">
          {t("publish.done", { ref: publishedRef })}
        </p>
      ) : null}
      {handoffOpen ? <HandoffBranchForm runId={runId} /> : null}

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
            <button
              className={clsx(button, neutral)}
              data-testid="git-panel-force-cancel"
              disabled={busy !== null}
              type="button"
              onClick={() => setForceTarget(null)}
            >
              {t("cancel")}
            </button>
            <button
              className={clsx(button, danger)}
              data-testid="git-panel-force-confirm"
              disabled={busy !== null}
              type="button"
              onClick={() => publish(forceTarget.head)}
            >
              <ArrowUpTrayIcon aria-hidden="true" className="h-3.5 w-3.5" />
              {t("publish.forceConfirm", {
                head: forceTarget.head.slice(0, 12),
              })}
            </button>
          </div>
        </ConfirmDialog>
      ) : null}
    </Section>
  );
}
