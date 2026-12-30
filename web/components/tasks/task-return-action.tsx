"use client";

import type { ReactElement } from "react";

import { ArrowUturnLeftIcon } from "@heroicons/react/24/outline";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { readApiError } from "@/lib/api-error";

export type TaskReturnActionLabels = {
  button: string;
  dialogTitle: string;
  loadingPreview: string;
  responsibleAgent: string;
  seedLabel: string;
  seedKinds: {
    retained_result: string;
    delivered_base: string;
    verified_head: string;
    preserved_snapshot: string;
  };
  seedBlocked: string;
  feedbackHeading: string;
  feedbackEmpty: string;
  instructionsLabel: string;
  instructionsPlaceholder: string;
  reopenConfirm: string;
  continueExistingBranch?: string;
  continueExistingBranchPr?: string;
  continueExistingBranchUnavailable?: string;
  cancel: string;
  submit: string;
  submitting: string;
  submittedQueued: string;
  errorPreview: string;
  errorSubmit: string;
};

type ReturnPreviewResponse = {
  runId: string;
  taskId: string;
  taskRevision: number;
  targetRevision: number;
  attachmentId: string;
  agentId: string;
  agentName: string;
  seedKind:
    | "retained_result"
    | "delivered_base"
    | "verified_head"
    | "preserved_snapshot";
  seedReady: boolean;
  verifiedSeedSha: string | null;
  blockers: string[];
  availableActions: Array<"preserve" | "inspect" | "return">;
  reopenRequired: boolean;
  existingBranchOption?: {
    eligible: boolean;
    remote: string;
    remoteBranch: string;
    prNumber: number | null;
    prUrl: string | null;
    baseBranch: string | null;
    priorHeadSha: string | null;
    unavailableReason?: string | null;
  } | null;
  branchContinuation?: {
    witnessDigest: string;
    preparation: { commitSha: string; remote: string; ref: string };
    published: { remote: string; branch: string; expectedPriorHead: string };
    target: { branch: string; ref: string };
    predecessor: {
      pr: { number: number; url: string; baseBranch: string } | null;
    };
  } | null;
  availableComments: Array<{
    id: string;
    kind: "review_comment" | "task_comment";
    excerpt: string;
    authorLabel: string;
  }>;
  previewDigest: string;
};

function createRequestKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }

  return `ret-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * ADR-255 (P8 / DAC-10): session-only "Return for corrections" preview and
 * confirmation control mounted beside Task Result and Run Review surfaces.
 */
export function TaskReturnAction({
  runId,
  labels,
}: {
  runId: string;
  labels: TaskReturnActionLabels;
}): ReactElement {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<ReturnPreviewResponse | null>(null);
  const [previewForKey, setPreviewForKey] = useState<string | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [instructions, setInstructions] = useState("");
  const [reopenConfirmed, setReopenConfirmed] = useState(false);
  const [continueExistingBranch, setContinueExistingBranch] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submittedNote, setSubmittedNote] = useState<string | null>(null);
  const requestKeyRef = useRef<string>(createRequestKey());
  const previewSeqRef = useRef(0);
  const currentInputKey = JSON.stringify([
    selectedIds,
    instructions,
    continueExistingBranch,
  ]);

  const fetchPreview = useCallback(
    async (
      commentIds: string[],
      note: string,
      continueBranch: boolean,
      inputKey: string,
    ) => {
      const seq = ++previewSeqRef.current;

      setLoadingPreview(true);
      setError(null);

      try {
        const res = await fetch(
          `/api/runs/${encodeURIComponent(runId)}/return-preview`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              ...(commentIds.length > 0
                ? { feedbackCommentIds: commentIds }
                : {}),
              ...(note.trim().length > 0 ? { instructions: note } : {}),
              ...(continueBranch ? { continueExistingBranch: true } : {}),
            }),
          },
        );

        if (seq !== previewSeqRef.current) return;

        if (!res.ok) {
          setError(await readApiError(res, () => labels.errorPreview));
          setPreview(null);
          setPreviewForKey(null);

          return;
        }

        const data = (await res.json()) as ReturnPreviewResponse;

        setPreview(data);
        setPreviewForKey(inputKey);
        requestKeyRef.current = createRequestKey();
      } catch {
        if (seq !== previewSeqRef.current) return;
        setError(labels.errorPreview);
        setPreview(null);
        setPreviewForKey(null);
      } finally {
        if (seq === previewSeqRef.current) {
          setLoadingPreview(false);
        }
      }
    },
    [labels.errorPreview, runId],
  );

  useEffect(() => {
    if (!open) return;

    const timer = window.setTimeout(() => {
      void fetchPreview(
        selectedIds,
        instructions,
        continueExistingBranch,
        currentInputKey,
      );
    }, 150);

    return () => window.clearTimeout(timer);
  }, [
    continueExistingBranch,
    currentInputKey,
    fetchPreview,
    instructions,
    open,
    selectedIds,
  ]);

  function toggleComment(id: string): void {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }

  async function handleSubmit(): Promise<void> {
    if (!preview || !preview.seedReady) return;
    if (preview.reopenRequired && !reopenConfirmed) return;

    setSubmitting(true);
    setError(null);

    try {
      const res = await fetch(`/api/runs/${encodeURIComponent(runId)}/return`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": requestKeyRef.current,
        },
        body: JSON.stringify({
          expectedPreviewDigest: preview.previewDigest,
          expectedTaskRevision: preview.taskRevision,
          expectedTargetRevision: preview.targetRevision,
          ...(selectedIds.length > 0
            ? { feedbackCommentIds: selectedIds }
            : {}),
          ...(instructions.trim().length > 0 ? { instructions } : {}),
          ...(preview.reopenRequired ? { reopenCompletedTask: true } : {}),
          ...(continueExistingBranch ? { continueExistingBranch: true } : {}),
        }),
      });

      if (!res.ok) {
        setError(await readApiError(res, () => labels.errorSubmit));

        return;
      }

      setSubmittedNote(labels.submittedQueued);
      setOpen(false);
      startTransition(() => router.refresh());
    } catch {
      setError(labels.errorSubmit);
    } finally {
      setSubmitting(false);
    }
  }

  const canSubmit =
    Boolean(preview?.seedReady) &&
    !loadingPreview &&
    previewForKey === currentInputKey &&
    !submitting &&
    (!preview?.reopenRequired || reopenConfirmed);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          data-testid="task-return-action"
          size="sm"
          type="button"
          variant="secondary"
          onClick={() => {
            setSubmittedNote(null);
            setError(null);
            setReopenConfirmed(false);
            setContinueExistingBranch(false);
            setOpen((prev) => !prev);
          }}
        >
          <ArrowUturnLeftIcon aria-hidden="true" className="h-3.5 w-3.5" />
          {labels.button}
        </Button>
        {submittedNote ? (
          <span
            className="font-mono text-[11px] text-good"
            data-testid="task-return-submitted"
            role="status"
          >
            {submittedNote}
          </span>
        ) : null}
      </div>

      {open ? (
        <div
          className="flex flex-col gap-3 rounded-lg border border-line bg-paper p-3 text-[12px] text-ink shadow-sm"
          data-testid="task-return-dialog"
          role="region"
          aria-label={labels.dialogTitle}
        >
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
                  className="m-0 rounded border border-amber-line bg-amber-soft px-2.5 py-2 text-[11.5px] text-amber"
                  data-testid="task-return-blocked"
                  role="alert"
                >
                  {labels.seedBlocked} ({preview.blockers.join(", ")})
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
                  <ul className="m-0 flex list-none flex-col gap-1 p-0">
                    {preview.availableComments.map((comment) => {
                      const checkboxId = `task-return-comment-${runId}-${comment.id}`;

                      return (
                        <li
                          key={comment.id}
                          className="flex items-start gap-2 rounded border border-line-soft px-2 py-1.5 hover:bg-ivory/50"
                        >
                          <input
                            checked={selectedIds.includes(comment.id)}
                            className="mt-0.5"
                            data-testid={`task-return-comment-${comment.id}`}
                            id={checkboxId}
                            type="checkbox"
                            onChange={() => toggleComment(comment.id)}
                          />
                          <label
                            className="flex cursor-pointer flex-col gap-0.5"
                            htmlFor={checkboxId}
                          >
                            <span className="font-mono text-[10.5px] text-mute">
                              {comment.authorLabel}
                            </span>
                            <span className="text-[12px] text-ink">
                              {comment.excerpt}
                            </span>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>

              <label
                className="flex flex-col gap-1"
                htmlFor={`task-return-instructions-${runId}`}
              >
                <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-mute">
                  {labels.instructionsLabel}
                </span>
                <textarea
                  className="min-h-16 rounded border border-line bg-paper px-2.5 py-1.5 text-[12px] text-ink"
                  data-testid="task-return-instructions"
                  id={`task-return-instructions-${runId}`}
                  placeholder={labels.instructionsPlaceholder}
                  value={instructions}
                  onChange={(e) => setInstructions(e.target.value)}
                />
              </label>

              {preview.existingBranchOption ? (
                <div
                  className="flex flex-col gap-1.5 rounded border border-line-soft bg-ivory/40 px-2.5 py-2 text-[11.5px]"
                  data-testid="task-return-existing-branch-section"
                >
                  <CheckboxField
                    disabled={
                      submitting || !preview.existingBranchOption.eligible
                    }
                    isSelected={
                      continueExistingBranch &&
                      preview.existingBranchOption.eligible
                    }
                    testId="task-return-continue-existing-branch"
                    onChange={(checked) => setContinueExistingBranch(checked)}
                  >
                    {(
                      labels.continueExistingBranch ??
                      "Continue existing branch ({branch}) instead of opening a new branch"
                    ).replace(
                      "{branch}",
                      `${preview.existingBranchOption.remote}/${preview.existingBranchOption.remoteBranch}`,
                    )}
                  </CheckboxField>
                  {preview.existingBranchOption.prNumber ? (
                    <span
                      className="font-mono text-[10.5px] text-ink-2"
                      data-testid="task-return-existing-pr"
                    >
                      {(
                        labels.continueExistingBranchPr ??
                        "Updates existing PR #{number} → {baseBranch}"
                      )
                        .replace(
                          "{number}",
                          String(preview.existingBranchOption.prNumber),
                        )
                        .replace(
                          "{baseBranch}",
                          preview.existingBranchOption.baseBranch ?? "main",
                        )}
                      {preview.existingBranchOption.priorHeadSha
                        ? ` (${preview.existingBranchOption.priorHeadSha.slice(0, 8)})`
                        : ""}
                    </span>
                  ) : null}
                  {!preview.existingBranchOption.eligible &&
                  preview.existingBranchOption.unavailableReason ? (
                    <span className="font-mono text-[10.5px] text-amber">
                      {(
                        labels.continueExistingBranchUnavailable ??
                        "Existing branch continuation unavailable ({reason})"
                      ).replace(
                        "{reason}",
                        preview.existingBranchOption.unavailableReason,
                      )}
                    </span>
                  ) : null}
                </div>
              ) : null}

              {preview.reopenRequired ? (
                <label
                  className="flex cursor-pointer items-center gap-2 rounded border border-amber-line bg-amber-soft/50 px-2.5 py-2 text-[11.5px] text-ink"
                  htmlFor={`task-return-reopen-${runId}`}
                >
                  <input
                    checked={reopenConfirmed}
                    data-testid="task-return-reopen-confirm"
                    id={`task-return-reopen-${runId}`}
                    type="checkbox"
                    onChange={(e) => setReopenConfirmed(e.target.checked)}
                  />
                  <span>{labels.reopenConfirm}</span>
                </label>
              ) : null}
            </>
          ) : null}

          {error ? (
            <p
              className="m-0 font-mono text-[11px] text-danger"
              data-testid="task-return-error"
              role="alert"
            >
              {error}
            </p>
          ) : null}

          <div className="flex items-center justify-end gap-2">
            <Button
              disabled={submitting}
              size="sm"
              type="button"
              variant="ghost"
              onClick={() => setOpen(false)}
            >
              {labels.cancel}
            </Button>
            <Button
              data-testid="task-return-confirm"
              disabled={!canSubmit}
              size="sm"
              type="button"
              variant="primary"
              onClick={() => void handleSubmit()}
            >
              {submitting ? labels.submitting : labels.submit}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
