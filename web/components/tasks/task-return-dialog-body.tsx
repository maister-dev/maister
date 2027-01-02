"use client";

import type { ReactElement } from "react";
import type {
  ReturnPreviewResponse,
  TaskReturnActionLabels,
} from "./task-return-helpers";

import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { TextareaField } from "@/components/ui/text-field";

import { deliveryEffect, refusalMessage } from "./task-return-helpers";

export function TaskReturnDialogBody({
  runId,
  labels,
  preview,
  loadingPreview,
  submitting,
  selectedIds,
  instructions,
  invalidInstructions,
  continueExistingBranch,
  reopenConfirmed,
  needsPreview,
  previewStale,
  canSubmit,
  error,
  onToggleComment,
  onInstructionsChange,
  onContinueExistingBranchChange,
  onReopenConfirmChange,
  onClose,
  onRefreshPreview,
  onSubmit,
}: {
  runId: string;
  labels: TaskReturnActionLabels;
  preview: ReturnPreviewResponse | null;
  loadingPreview: boolean;
  submitting: boolean;
  selectedIds: readonly string[];
  instructions: string;
  invalidInstructions: boolean;
  continueExistingBranch: boolean;
  reopenConfirmed: boolean;
  needsPreview: boolean;
  previewStale: boolean;
  canSubmit: boolean;
  error: string | null;
  onToggleComment: (id: string) => void;
  onInstructionsChange: (next: string) => void;
  onContinueExistingBranchChange: (checked: boolean) => void;
  onReopenConfirmChange: (checked: boolean) => void;
  onClose: () => void;
  onRefreshPreview: () => void;
  onSubmit: () => void;
}): ReactElement {
  return (
    <>
      <div className="flex items-center justify-between gap-2">
        <h3 className="m-0 text-[12px] font-semibold uppercase tracking-[0.06em] text-ink">
          {labels.dialogTitle}
        </h3>
        <span className="font-mono text-[10.5px] text-mute">
          {runId.slice(0, 8)}
        </span>
      </div>

      {loadingPreview && !preview ? (
        <p className="m-0 text-mute">{labels.loadingPreview}</p>
      ) : null}

      {preview ? (
        <>
          <div className="flex flex-wrap items-center gap-3 rounded border border-line-soft bg-ivory/60 px-2.5 py-2 text-[11.5px]">
            <span>
              <span className="text-mute">{labels.responsibleAgent}: </span>
              <strong data-testid="task-return-agent">
                {preview.agentName}
              </strong>
            </span>
            {preview.deliveryObligation === "code_delivery" ? (
              <span data-testid="task-return-destination">
                <span className="text-mute">{labels.deliveryLabel}: </span>
                {labels.strategies[preview.destination.strategy]} →{" "}
                {preview.destination.strategy === "publish_branch" ? (
                  <>
                    {preview.branchContinuation
                      ? `${preview.branchContinuation.published.remote}/${preview.branchContinuation.published.branch}`
                      : labels.newBranch}
                    {" · "}
                    <span className="text-mute">
                      {labels.integrationTarget}:{" "}
                    </span>
                    {preview.destination.targetBranch}
                  </>
                ) : (
                  preview.destination.targetBranch
                )}
                {" · "}
                {deliveryEffect(preview.destination, labels)}
              </span>
            ) : null}
            <span>
              <span className="text-mute">{labels.seedLabel}: </span>
              <span className="font-mono" data-testid="task-return-seed">
                {labels.seedKinds[preview.seedKind]}
                {preview.verifiedSeedSha
                  ? ` (${preview.verifiedSeedSha.slice(0, 8)})`
                  : ""}
              </span>
            </span>
          </div>

          {!preview.seedReady ? (
            <p
              className="m-0 rounded border border-attention/40 bg-attention-soft px-2.5 py-2 text-[11.5px] text-attention"
              data-testid="task-return-blocked"
              role="alert"
            >
              {preview.blockers
                .map((reason) =>
                  refusalMessage(
                    { details: { reason } },
                    labels,
                    labels.seedBlocked,
                  ),
                )
                .filter((message, index, all) => all.indexOf(message) === index)
                .join(" ") || labels.seedBlocked}
            </p>
          ) : null}

          <div className="flex flex-col gap-1.5">
            <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-mute">
              {labels.feedbackHeading}
            </span>
            {preview.availableComments.length === 0 ? (
              <p className="m-0 text-[11.5px] text-mute">
                {labels.feedbackEmpty}
              </p>
            ) : (
              <ul className="m-0 flex max-h-60 list-none flex-col gap-1 overflow-y-auto p-0">
                {preview.availableComments.map((comment) => (
                  <li
                    key={comment.id}
                    className="rounded border border-line-soft px-2 py-1.5 hover:bg-ivory/50"
                  >
                    <CheckboxField
                      disabled={
                        submitting ||
                        (selectedIds.length >= 50 &&
                          !selectedIds.includes(comment.id))
                      }
                      isSelected={selectedIds.includes(comment.id)}
                      testId={`task-return-comment-${comment.id}`}
                      onChange={() => onToggleComment(comment.id)}
                    >
                      <span className="flex flex-col gap-0.5">
                        <span className="font-mono text-[10.5px] text-mute">
                          {comment.authorKind
                            ? labels.authorKinds[comment.authorKind]
                            : comment.authorLabel}
                        </span>
                        <span className="text-[12px] text-ink">
                          {comment.excerpt}
                        </span>
                      </span>
                    </CheckboxField>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {selectedIds.length >= 50 ? (
            <p className="m-0 text-[11.5px] text-attention" role="status">
              {labels.commentLimit}
            </p>
          ) : null}

          <TextareaField
            disabled={submitting}
            font="sans"
            id={`task-return-instructions-${runId}`}
            inputClassName="min-h-16 text-[12px]"
            inputTestId="task-return-instructions"
            label={labels.instructionsLabel}
            placeholder={labels.instructionsPlaceholder}
            rows={3}
            size="sm"
            value={instructions}
            onChange={onInstructionsChange}
          />

          {preview.existingBranchOption || continueExistingBranch ? (
            <div
              className="flex flex-col gap-1.5 rounded border border-line-soft bg-ivory/40 px-2.5 py-2 text-[11.5px]"
              data-testid="task-return-existing-branch-section"
            >
              <CheckboxField
                disabled={
                  submitting ||
                  invalidInstructions ||
                  (!continueExistingBranch &&
                    !preview.existingBranchOption?.eligible)
                }
                isSelected={continueExistingBranch}
                testId="task-return-continue-existing-branch"
                onChange={onContinueExistingBranchChange}
              >
                {preview.existingBranchOption
                  ? (labels.continueExistingBranch ?? "{branch}").replace(
                      "{branch}",
                      () =>
                        `${preview.existingBranchOption!.remote}/${preview.existingBranchOption!.remoteBranch}`,
                    )
                  : labels.branchUnavailable}
              </CheckboxField>
              {preview.existingBranchOption?.prNumber ? (
                <span
                  className="font-mono text-[10.5px] text-ink-2"
                  data-testid="task-return-existing-pr"
                >
                  {(
                    labels.continueExistingBranchPr ??
                    "#{number} → {baseBranch}"
                  )
                    .replace("{number}", () =>
                      String(preview.existingBranchOption!.prNumber),
                    )
                    .replace(
                      "{baseBranch}",
                      () =>
                        preview.existingBranchOption!.baseBranch ??
                        preview.destination.targetBranch ??
                        "—",
                    )}
                  {preview.existingBranchOption.priorHeadSha
                    ? ` (${preview.existingBranchOption.priorHeadSha.slice(0, 8)})`
                    : ""}
                </span>
              ) : null}
              {!preview.existingBranchOption?.eligible &&
              preview.existingBranchOption?.unavailableReason ? (
                <span className="font-mono text-[10.5px] text-attention">
                  {(
                    labels.continueExistingBranchUnavailable ?? "{reason}"
                  ).replace("{reason}", () =>
                    Object.hasOwn(
                      labels.branchReasons,
                      preview.existingBranchOption!.unavailableReason!,
                    )
                      ? labels.branchReasons[
                          preview.existingBranchOption!.unavailableReason!
                        ]
                      : labels.branchUnavailable,
                  )}
                </span>
              ) : null}
            </div>
          ) : null}

          {preview.reopenRequired ? (
            <div className="rounded border border-attention/40 bg-attention-soft/50 px-2.5 py-2 text-[11.5px] text-ink">
              <CheckboxField
                disabled={submitting}
                isSelected={reopenConfirmed}
                testId="task-return-reopen-confirm"
                onChange={onReopenConfirmChange}
              >
                {labels.reopenConfirm}
              </CheckboxField>
            </div>
          ) : null}
        </>
      ) : null}

      {preview &&
      !loadingPreview &&
      !error &&
      !invalidInstructions &&
      previewStale ? (
        <p
          className="m-0 text-xs text-attention"
          data-testid="task-return-refresh-required"
          role="status"
        >
          {labels.refreshRequired}
        </p>
      ) : null}
      {error || invalidInstructions ? (
        <p
          className="m-0 font-mono text-[11px] text-danger"
          data-testid="task-return-error"
          role="alert"
        >
          {invalidInstructions ? labels.feedbackTooLong : error}
        </p>
      ) : null}

      <div className="flex items-center justify-end gap-2">
        <Button
          disabled={submitting}
          size="sm"
          type="button"
          variant="ghost"
          onClick={onClose}
        >
          {labels.cancel}
        </Button>
        <Button
          data-testid="task-return-refresh"
          disabled={submitting || loadingPreview || invalidInstructions}
          size="sm"
          type="button"
          variant={needsPreview ? "primary" : "secondary"}
          onClick={onRefreshPreview}
        >
          {loadingPreview ? labels.loadingPreview : labels.refreshPreview}
        </Button>
        <Button
          data-testid="task-return-confirm"
          disabled={!canSubmit}
          size="sm"
          type="button"
          variant={needsPreview ? "secondary" : "primary"}
          onClick={onSubmit}
        >
          {submitting ? labels.submitting : labels.submit}
        </Button>
      </div>
    </>
  );
}
