"use client";

import type { ReactElement } from "react";
import type {
  ReturnPreviewResponse,
  TaskReturnActionLabels,
} from "./task-return-helpers";

import { ArrowUturnLeftIcon } from "@heroicons/react/24/outline";
import { useRouter } from "next/navigation";
import {
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  useTransition,
} from "react";

import { Button } from "@/components/ui/button";
import { readApiErrorBody, type ApiErrorBody } from "@/lib/api-error";

import { TaskReturnDialogBody } from "./task-return-dialog-body";
import { createRequestKey, refusalMessage } from "./task-return-helpers";

export type { TaskReturnActionLabels } from "./task-return-helpers";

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

function RunReturnAction({ runId, labels }: TaskReturnProps): ReactElement {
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
        const res = await fetch(
          `/api/runs/${encodeURIComponent(runId)}/return-preview`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
            signal,
          },
        );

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

  const previewStale = previewForKey !== currentInputKey;
  const needsPreview = !preview || previewStale;
  const canSubmit =
    Boolean(preview?.seedReady) &&
    (!continueExistingBranch ||
      Boolean(
        preview?.existingBranchOption?.eligible && preview.branchContinuation,
      )) &&
    !loadingPreview &&
    !invalidInstructions &&
    !previewStale &&
    !submitting &&
    (!preview?.reopenRequired || reopenConfirmed);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          ref={buttonRef}
          aria-controls={open ? panelId : undefined}
          aria-expanded={open}
          data-testid="task-return-action"
          disabled={submitting}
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
            setRequest({
              runId,
              key: JSON.stringify([runId, [], false]),
              body: "{}",
            });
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
          aria-busy={loadingPreview || submitting}
          aria-label={labels.dialogTitle}
          className="flex flex-col gap-3 rounded-lg border border-line bg-paper p-3 text-[12px] text-ink shadow-sm"
          data-testid="task-return-dialog"
          id={panelId}
          role="region"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              closePanel();
            }
          }}
        >
          <TaskReturnDialogBody
            canSubmit={canSubmit}
            continueExistingBranch={continueExistingBranch}
            error={error}
            instructions={instructions}
            invalidInstructions={invalidInstructions}
            labels={labels}
            loadingPreview={loadingPreview}
            needsPreview={needsPreview}
            preview={preview}
            previewStale={previewStale}
            reopenConfirmed={reopenConfirmed}
            runId={runId}
            selectedIds={selectedIds}
            submitting={submitting}
            onClose={closePanel}
            onContinueExistingBranchChange={(checked) => {
              setConfirmedDigest(null);
              setContinueExistingBranch(checked);
              requestPreview(checked);
            }}
            onInstructionsChange={(next) => {
              setError(null);
              setInstructions(next);
            }}
            onRefreshPreview={() => requestPreview(continueExistingBranch)}
            onReopenConfirmChange={(checked) =>
              setConfirmedDigest(
                checked && preview ? preview.previewDigest : null,
              )
            }
            onSubmit={() => void handleSubmit()}
            onToggleComment={toggleComment}
          />
        </div>
      ) : null}
    </div>
  );
}
