"use client";

import type { ReactElement } from "react";
import type { DeliveryPolicyStrategy } from "@/lib/runs/delivery-policy";

import { ArrowUturnLeftIcon } from "@heroicons/react/24/outline";
import { useRouter } from "next/navigation";
import { useEffect, useEffectEvent, useId, useRef, useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { TextareaField } from "@/components/ui/text-field";
import { readApiErrorBody, type ApiErrorBody } from "@/lib/api-error";

export type TaskReturnActionLabels = {
  refreshPreview: string;
  refreshRequired: string;
  prAutomaticPush: string;
  prManualPush: string;
  branchManualPush: string;
  newBranch: string;
  integrationTarget: string;
  pushOnSuccess: string;
  pushNever: string;
  branchReasons: Record<string, string>;
  feedbackTooLong: string;
  refusalReasons: Record<string, string>;
  authorKinds: Record<"former_user" | "agent" | "system", string>;
  commentLimit: string;
  deliveryLabel: string;
  automatic: string;
  manual: string;
  strategies: Record<DeliveryPolicyStrategy, string>;
  branchUnavailable: string;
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
  deliveryObligation: "non_code_report" | "code_delivery";
  destination: {
    strategy: DeliveryPolicyStrategy;
    trigger: "auto_on_ready" | "manual";
    push: "never" | "on_success";
    targetBranch: string;
  };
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
    authorKind?: keyof TaskReturnActionLabels["authorKinds"];
  }>;
  previewDigest: string;
};

function createRequestKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }

  return `ret-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function deliveryEffect(
  destination: ReturnPreviewResponse["destination"],
  labels: TaskReturnActionLabels,
): string {
  if (destination.strategy === "pull_request")
    return destination.trigger === "auto_on_ready" ? labels.prAutomaticPush : labels.prManualPush;
  if (destination.strategy === "publish_branch")
    return destination.trigger === "auto_on_ready" ? labels.automatic : labels.branchManualPush;

  return `${labels.manual} · ${destination.push === "on_success" ? labels.pushOnSuccess : labels.pushNever}`;
}

function refusalMessage(
  failure: ApiErrorBody,
  labels: TaskReturnActionLabels,
  generic: string,
): string {
  const reason = failure?.details?.reason;

  if (reason === "feedback_too_large") return labels.feedbackTooLong;
  if (reason && Object.hasOwn(labels.refusalReasons, reason)) return labels.refusalReasons[reason];
  if (failure?.code === "EXECUTOR_UNAVAILABLE") return labels.refusalReasons.EXECUTOR_UNAVAILABLE;

  return generic;
}

type TaskReturnProps = {
  runId: string;
  labels: TaskReturnActionLabels;
};

/**
 * ADR-255 (P8 / DAC-10): session-only "Return for corrections" preview and
 * confirmation control mounted beside Task Result and Run Review surfaces.
 */
export function TaskReturnAction(props: TaskReturnProps): ReactElement {
  return <RunReturnAction key={props.runId} {...props} />;
}

function RunReturnAction({
  runId,
  labels,
}: TaskReturnProps): ReactElement {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const panelId = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [request, setRequest] = useState<{
    runId: string;
    key: string;
    body: string;
  } | null>(null);
  const open = request?.runId === runId;
  const [preview, setPreview] = useState<ReturnPreviewResponse | null>(null);
  const [previewForKey, setPreviewForKey] = useState<string | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [instructions, setInstructions] = useState("");
  const [confirmedDigest, setConfirmedDigest] = useState<string | null>(null);
  const reopenConfirmed = confirmedDigest === preview?.previewDigest;
  const [continueExistingBranch, setContinueExistingBranch] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submittedNote, setSubmittedNote] = useState<string | null>(null);
  const requestKeyRef = useRef<string>(createRequestKey());
  const submitInFlight = useRef(false);

  function keyFor(continueBranch: boolean): string {
    return JSON.stringify([runId, selectedIds, continueBranch]);
  }

  const currentInputKey = keyFor(continueExistingBranch);
  const invalidInstructions = instructions.length > 10_000;

  function requestPreview(continueBranch: boolean): void {
    setError(null);
    setPreviewForKey(null);
    setLoadingPreview(true);
    setRequest({
      runId,
      key: keyFor(continueBranch),
      body: JSON.stringify({
        ...(selectedIds.length > 0 ? { feedbackCommentIds: selectedIds } : {}),
        ...(instructions.trim().length > 0 ? { instructions } : {}),
        ...(continueBranch ? { continueExistingBranch: true } : {}),
      }),
    });
  }

  function closePanel(): void {
    if (submitInFlight.current) return;
    setRequest(null);
    setPreview(null);
    setPreviewForKey(null);
    setError(null);
    setContinueExistingBranch(false);
    setConfirmedDigest(null);
    buttonRef.current?.focus();
  }

  const showPreviewError = useEffectEvent((failure: ApiErrorBody) => {
    setError(refusalMessage(failure, labels, labels.errorPreview));
  });

  // Typing and comment selection are local. A full preview reads Git and
  // verifies the owning supervisor, so only open, branch change or refresh it.
  useEffect(() => {
    if (!request || request.runId !== runId) return;
    const controller = new AbortController();
    const { signal } = controller;

    async function loadPreview(body: string, key: string): Promise<void> {
      try {
        const res = await fetch(`/api/runs/${encodeURIComponent(runId)}/return-preview`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          signal,
        });

        if (!res.ok) {
          const failure = await readApiErrorBody(res);

          if (signal.aborted) return;
          if (res.status === 401 || res.status === 403) setPreview(null);
          showPreviewError(failure);

          return;
        }
        const data = (await res.json()) as ReturnPreviewResponse;

        if (signal.aborted) return;
        setPreview(data);
        setPreviewForKey(key);
        requestKeyRef.current = createRequestKey();
      } catch {
        if (!signal.aborted) showPreviewError(null);
      } finally {
        if (!signal.aborted) setLoadingPreview(false);
      }
    }

    void loadPreview(request.body, request.key);

    return () => controller.abort();
  }, [request, runId]);

  function toggleComment(id: string): void {
    setError(null);
    setConfirmedDigest(null);
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }

  async function handleSubmit(): Promise<void> {
    if (!preview || !canSubmit || submitInFlight.current) return;
    submitInFlight.current = true;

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
        const failure = await readApiErrorBody(res);

        setError(refusalMessage(failure, labels, labels.errorSubmit));
        if (res.status === 409 || res.status === 422) {
          setPreviewForKey(null);
          setConfirmedDigest(null);
        }
        if (res.status === 401 || res.status === 403) setPreview(null);

        return;
      }

      setSubmittedNote(labels.submittedQueued);
      setRequest(null);
      setPreview(null);
      setInstructions("");
      setSelectedIds([]);
      setContinueExistingBranch(false);
      startTransition(() => router.refresh());
    } catch {
      setError(labels.errorSubmit);
    } finally {
      submitInFlight.current = false;
      setSubmitting(false);
    }
  }

  const needsPreview = !preview || previewForKey !== currentInputKey;
  const canSubmit =
    Boolean(preview?.seedReady) &&
    (!continueExistingBranch || Boolean(preview?.existingBranchOption?.eligible && preview.branchContinuation)) &&
    !loadingPreview &&
    !invalidInstructions &&
    previewForKey === currentInputKey &&
    !submitting &&
    (!preview?.reopenRequired || reopenConfirmed);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          ref={buttonRef}
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          disabled={submitting}
          data-testid="task-return-action"
          size="sm"
          type="button"
          variant="secondary"
          onClick={() => {
            setSubmittedNote(null);
            if (open) {
              closePanel();
              return;
            }
            setSelectedIds([]);
            setInstructions("");
            setContinueExistingBranch(false);
            setError(null);
            setConfirmedDigest(null);
            setLoadingPreview(true);
            setRequest({ runId, key: JSON.stringify([runId, [], false]), body: "{}" });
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
        // eslint-disable-next-line jsx-a11y-x/no-noninteractive-element-interactions -- Keep Escape from dismissing the enclosing drawer.
        <div
          className="flex flex-col gap-3 rounded-lg border border-line bg-paper p-3 text-[12px] text-ink shadow-sm"
          id={panelId}
          aria-busy={loadingPreview || submitting}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              closePanel();
            }
          }}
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
                {preview.deliveryObligation === "code_delivery" ? (
                  <span data-testid="task-return-destination">
                    <span className="text-mute">{labels.deliveryLabel}: </span>
                    {labels.strategies[preview.destination.strategy]} → {preview.destination.strategy === "publish_branch" ? (
                      <>
                        {preview.branchContinuation
                          ? `${preview.branchContinuation.published.remote}/${preview.branchContinuation.published.branch}`
                          : labels.newBranch}
                        {" · "}
                        <span className="text-mute">{labels.integrationTarget}: </span>
                        {preview.destination.targetBranch}
                      </>
                    ) : preview.destination.targetBranch}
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
                  {preview.blockers.map((reason) => refusalMessage({ details: { reason } }, labels, labels.seedBlocked))
                    .filter((message, index, all) => all.indexOf(message) === index).join(" ") || labels.seedBlocked}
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
                          disabled={submitting || (selectedIds.length >= 50 && !selectedIds.includes(comment.id))}
                          isSelected={selectedIds.includes(comment.id)}
                          testId={`task-return-comment-${comment.id}`}
                          onChange={() => toggleComment(comment.id)}
                        >
                          <span className="flex flex-col gap-0.5">
                            <span className="font-mono text-[10.5px] text-mute">
                              {comment.authorKind ? labels.authorKinds[comment.authorKind] : comment.authorLabel}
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
                <p className="m-0 text-[11.5px] text-attention" role="status">{labels.commentLimit}</p>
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
                onChange={(next) => {
                  setError(null);
                  setInstructions(next);
                }}
              />

              {preview.existingBranchOption || continueExistingBranch ? (
                <div
                  className="flex flex-col gap-1.5 rounded border border-line-soft bg-ivory/40 px-2.5 py-2 text-[11.5px]"
                  data-testid="task-return-existing-branch-section"
                >
                  <CheckboxField
                    disabled={
                      submitting || invalidInstructions ||
                      (!continueExistingBranch && !preview.existingBranchOption?.eligible)
                    }
                    isSelected={continueExistingBranch}
                    testId="task-return-continue-existing-branch"
                    onChange={(checked) => {
                      setConfirmedDigest(null);
                      setContinueExistingBranch(checked);
                      requestPreview(checked);
                    }}
                  >
                    {preview.existingBranchOption ? (labels.continueExistingBranch ?? "{branch}").replace(
                      "{branch}",
                      () => `${preview.existingBranchOption!.remote}/${preview.existingBranchOption!.remoteBranch}`,
                    ) : labels.branchUnavailable}
                  </CheckboxField>
                  {preview.existingBranchOption?.prNumber ? (
                    <span
                      className="font-mono text-[10.5px] text-ink-2"
                      data-testid="task-return-existing-pr"
                    >
                      {(labels.continueExistingBranchPr ?? "#{number} → {baseBranch}")
                        .replace(
                          "{number}",
                          () => String(preview.existingBranchOption!.prNumber),
                        )
                        .replace(
                          "{baseBranch}",
                          () => preview.existingBranchOption!.baseBranch ?? "main",
                        )}
                      {preview.existingBranchOption.priorHeadSha
                        ? ` (${preview.existingBranchOption.priorHeadSha.slice(0, 8)})`
                        : ""}
                    </span>
                  ) : null}
                  {!preview.existingBranchOption?.eligible &&
                  preview.existingBranchOption?.unavailableReason ? (
                    <span className="font-mono text-[10.5px] text-attention">
                      {(labels.continueExistingBranchUnavailable ?? "{reason}").replace(
                        "{reason}",
                        () =>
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
                    onChange={(checked) => setConfirmedDigest(checked ? preview.previewDigest : null)}
                  >
                    {labels.reopenConfirm}
                  </CheckboxField>
                </div>
              ) : null}
            </>
          ) : null}

          {preview && !loadingPreview && !error && !invalidInstructions && previewForKey !== currentInputKey ? (
            <p className="m-0 text-xs text-attention" role="status" data-testid="task-return-refresh-required">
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
              onClick={closePanel}
            >
              {labels.cancel}
            </Button>
            <Button
              data-testid="task-return-refresh"
              disabled={submitting || loadingPreview || invalidInstructions}
              size="sm"
              type="button"
              variant={needsPreview ? "primary" : "secondary"}
              onClick={() => requestPreview(continueExistingBranch)}
            >
              {loadingPreview ? labels.loadingPreview : labels.refreshPreview}
            </Button>
            <Button
              data-testid="task-return-confirm"
              disabled={!canSubmit}
              size="sm"
              type="button"
              variant={needsPreview ? "secondary" : "primary"}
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
