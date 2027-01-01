"use client";

import type {
  AssignedQuestionChosenDisposition,
  AssignedQuestionContinuationView,
  AssignedQuestionDisposition,
} from "@/lib/hitl-assigned-question-view";
import type {
  HitlStoredResponse,
  HumanAnswerAttribution,
} from "@/lib/hitl-response-contract";
import type { ReactElement } from "react";

import {
  ArrowPathIcon,
  ArrowTopRightOnSquareIcon,
  ExclamationTriangleIcon,
  PlayIcon,
  StopIcon,
} from "@heroicons/react/24/outline";
import { Radio, RadioGroup } from "@heroui/react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useId, useRef, useState, useTransition } from "react";

import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import { Button } from "@/components/ui/button";
import { buttonRecipe } from "@/components/ui/primitives";
import { runChangesHref } from "@/lib/runs/run-query-state";
import {
  isStaleViewErrorCode,
  resolveHitlErrorMessage,
} from "@/lib/ui-error-message";

export function AssignedQuestionDispositionPicker({
  view,
  value,
  disabled,
  onChange,
}: Readonly<{
  view: AssignedQuestionDisposition;
  value: AssignedQuestionChosenDisposition | null;
  disabled: boolean;
  onChange: (next: AssignedQuestionChosenDisposition) => void;
}>): ReactElement {
  const t = useTranslations("run");
  const titleId = useId();

  return (
    <div
      className="grid gap-2 rounded-lg border border-line bg-ivory/60 p-3"
      data-testid="assigned-question-disposition-picker"
    >
      <span
        className="px-1 font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-mute"
        id={titleId}
      >
        {t("assignedQuestion.dispositionTitle")}
      </span>
      {view.blockerReason === "writable_adapter_resume_unsupported" ||
      view.blockerReason === "writable_resume_snapshot_limit" ? (
        <p
          className="rounded-md border border-attention/40 bg-attention/10 px-2.5 py-1.5 text-xs text-attention"
          data-testid="assigned-question-adapter-notice"
          role="status"
        >
          {t(`assignedQuestion.blockers.${view.blockerReason}`)}
        </p>
      ) : null}
      <RadioGroup
        aria-labelledby={titleId}
        className="grid gap-1.5"
        isDisabled={disabled}
        value={value ?? ""}
        onChange={(nextValue) =>
          onChange(nextValue as AssignedQuestionChosenDisposition)
        }
      >
        {view.feasibleDispositions.map((option) => {
          const optionLabel = t(
            `assignedQuestion.dispositions.${option}.label`,
          );

          return (
            <Radio
              key={option}
              className="group flex cursor-pointer items-start gap-2 rounded-md border border-line bg-paper px-2.5 py-2 text-xs text-ink data-[disabled=true]:cursor-not-allowed data-[disabled=true]:opacity-50 data-[selected=true]:border-amber data-[selected=true]:bg-amber-soft/30"
              data-disposition={option}
              value={option}
            >
              <Radio.Control className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border-[1.5px] border-line bg-paper group-data-[focus-visible=true]:ring-2 group-data-[focus-visible=true]:ring-amber group-data-[selected=true]:border-amber group-data-[selected=true]:bg-amber">
                <Radio.Indicator className="h-2 w-2 rounded-full bg-on-amber" />
              </Radio.Control>
              <Radio.Content className="min-w-0">
                <span className="block font-semibold text-ink">
                  {optionLabel}
                </span>
                <span className="block text-[11px] text-mute">
                  {t(`assignedQuestion.dispositions.${option}.description`)}
                </span>
              </Radio.Content>
            </Radio>
          );
        })}
      </RadioGroup>
    </div>
  );
}

function formatAnswerValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean")
    return String(value);
  if (Array.isArray(value))
    return value.map((item) => formatAnswerValue(item)).join(", ");
  if (value === null || value === undefined) return "—";

  return JSON.stringify(value);
}

function formatSavedResponse(
  storedResponse: HitlStoredResponse | null,
  displayedAskResponse?: { answers: Record<string, unknown> },
): string | null {
  if (
    displayedAskResponse &&
    Object.keys(displayedAskResponse.answers).length
  ) {
    return Object.entries(displayedAskResponse.answers)
      .map(([key, value]) => `${key}: ${formatAnswerValue(value)}`)
      .join("\n");
  }
  if (!storedResponse) return null;
  if ("response" in storedResponse) {
    return typeof storedResponse.response === "string"
      ? storedResponse.response
      : JSON.stringify(storedResponse.response, null, 2);
  }

  return JSON.stringify(storedResponse, null, 2);
}

export function AssignedQuestionCheckpointPanel({
  runId,
  hitlRequestId,
  view,
  storedResponse,
  displayedAskResponse,
  answerAttribution,
  additionalNote,
  canAct,
  onActionComplete,
}: Readonly<{
  runId: string;
  hitlRequestId: string;
  view: AssignedQuestionContinuationView;
  storedResponse: HitlStoredResponse | null;
  displayedAskResponse?: { answers: Record<string, unknown> };
  answerAttribution?: HumanAnswerAttribution | null;
  additionalNote?: string;
  canAct: boolean;
  onActionComplete?: () => void;
}>): ReactElement {
  const t = useTranslations("run");
  const tAsk = useTranslations("structuredAsk");
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [busyAction, setBusyAction] = useState<
    "resume" | "new_attempt" | "end" | null
  >(null);
  const [confirmingEnd, setConfirmingEnd] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const primaryActionRef = useRef<HTMLButtonElement | null>(null);
  const [seedRefusal, setSeedRefusal] = useState<string | null>(null);
  const preservationReason = seedRefusal ?? view.blockerReason;
  const missingWorktree = preservationReason === "resumed_worktree_missing" ||
    preservationReason === "seed_unavailable";
  const inspectChanges = preservationReason === "writable_resume_snapshot_limit" ||
    preservationReason === "resumed_worktree_dirty_bytes_changed" ||
    preservationReason === "resumed_worktree_commit_changed" ||
    preservationReason === "unpreserved_workspace_changes" ||
    preservationReason === "seed_preservation_unavailable";

  const isRefused = view.continuationOutcome === "refused";
  const savedText = formatSavedResponse(storedResponse, displayedAskResponse);
  const isBusy = busyAction !== null || pending;

  function refresh(): void {
    startTransition(() => {
      if (onActionComplete) onActionComplete();
      else router.refresh();
    });
  }

  async function invokeAction(
    action: "resume" | "new_attempt" | "end",
  ): Promise<void> {
    if (isBusy) return;
    setBusyAction(action);
    setSeedRefusal(null);
    setError(null);

    try {
      const res = await fetch(
        `/api/runs/${encodeURIComponent(runId)}/hitl/${encodeURIComponent(hitlRequestId)}/assigned-action`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action }),
        },
      );

      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          code?: unknown;
          details?: { reason?: unknown; causeCode?: unknown } | null;
        } | null;
        const descriptor = resolveHitlErrorMessage({
          code: body?.code,
          details: body?.details,
          answerState: "answer_stored",
        });

        if (action === "new_attempt" && typeof body?.details?.reason === "string")
          setSeedRefusal(body.details.reason);
        setError(t(descriptor.key, descriptor.values));
        if (res.status === 409 || isStaleViewErrorCode(body?.code)) refresh();
        primaryActionRef.current?.focus();

        return;
      }

      refresh();
    } catch {
      setError(t("error.generic"));
      primaryActionRef.current?.focus();
    } finally {
      if (action === "end") setConfirmingEnd(false);
      setBusyAction(null);
    }
  }

  return (
    <div
      aria-busy={isBusy}
      className="grid gap-2.5 rounded-lg border border-line bg-ivory p-3"
      data-blocker-reason={view.blockerReason ?? "none"}
      data-testid="assigned-question-checkpoint"
    >
      <div
        className={
          isRefused
            ? "flex items-start gap-2 rounded-md border border-danger/40 bg-danger-soft px-2.5 py-2 text-xs text-danger"
            : "flex items-start gap-2 rounded-md border border-attention/40 bg-attention-soft px-2.5 py-2 text-xs text-attention"
        }
        data-testid="assigned-question-blocker"
        role={isRefused ? "alert" : "status"}
      >
        <ExclamationTriangleIcon
          aria-hidden="true"
          className="mt-0.5 h-4 w-4 flex-none"
        />
        <div className="min-w-0">
          <p className="font-semibold">
            {isRefused
              ? t("assignedQuestion.blockedHeading")
              : t("assignedQuestion.pausedHeading")}
          </p>
          <p className="mt-0.5 text-ink-2">
            {view.blockerReason
              ? t(`assignedQuestion.blockers.${view.blockerReason}`)
              : t("assignedQuestion.blockers.record_only_parked")}
          </p>
        </div>
      </div>

      {missingWorktree || inspectChanges ? (
        <details data-testid="assigned-question-preserve" className="text-xs text-ink-2">
          <summary className="cursor-pointer font-semibold">
            {t("assignedQuestion.preserveTitle")}
          </summary>
          <p className="mt-1">
            {missingWorktree ? t("assignedQuestion.preserveMissing") : t("assignedQuestion.preserveChanges")}
          </p>
          {inspectChanges ? (
            <Link className="font-semibold underline" href={runChangesHref(`/runs/${runId}`)}>
              {t("assignedQuestion.inspectChanges")}
            </Link>
          ) : null}
        </details>
      ) : null}

      {savedText ? (
        <div data-testid="hitl-answer-stored">
          <p className="mb-1 text-xs font-semibold text-ink-2">
            {t("savedResponse")}
          </p>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-line bg-paper p-2 text-xs text-ink-2">
            {savedText}
          </pre>
        </div>
      ) : null}

      {answerAttribution?.answeredVia === "personal_token" ? (
        <p className="text-xs text-mute" title={answerAttribution.tokenLabel}>
          {tAsk("viaToken")}
        </p>
      ) : null}

      {additionalNote ? (
        <p className="whitespace-pre-wrap text-xs text-ink-2">
          {additionalNote}
        </p>
      ) : null}

      {error ? (
        <p
          className="rounded-md border border-danger/40 bg-danger-soft px-2.5 py-1.5 text-xs text-danger"
          data-testid="assigned-question-action-error"
          role="alert"
        >
          {error}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        {canAct && view.canResume ? (
          <Button
            ref={primaryActionRef}
            data-testid="assigned-question-resume-btn"
            isDisabled={isBusy}
            isPending={busyAction === "resume"}
            size="sm"
            type="button"
            variant="primary"
            onClick={() => void invokeAction("resume")}
          >
            <ArrowPathIcon aria-hidden="true" className="size-3.5" />
            {isRefused
              ? t("assignedQuestion.actions.retryResume")
              : t("assignedQuestion.actions.resumeSession")}
          </Button>
        ) : null}
        {canAct && view.canStartNewAttempt ? (
          <Button
            ref={view.canResume ? undefined : primaryActionRef}
            data-testid="assigned-question-new-attempt-btn"
            isDisabled={isBusy}
            isPending={busyAction === "new_attempt"}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => void invokeAction("new_attempt")}
          >
            <PlayIcon aria-hidden="true" className="size-3.5" />
            {t("assignedQuestion.actions.startNewAttempt")}
          </Button>
        ) : null}
        {canAct && view.canEnd ? (
          <Button
            ref={view.canResume || view.canStartNewAttempt ? undefined : primaryActionRef}
            data-testid="assigned-question-end-btn"
            isDisabled={isBusy}
            isPending={busyAction === "end"}
            size="sm"
            type="button"
            variant="danger"
            onClick={() => setConfirmingEnd(true)}
          >
            <StopIcon aria-hidden="true" className="size-3.5" />
            {t("assignedQuestion.actions.endAttempt")}
          </Button>
        ) : null}
        <Link
          className={buttonRecipe({ variant: "ghost", size: "sm" })}
          data-testid="assigned-question-inspect-link"
          href={`/runs/${runId}`}
        >
          {t("assignedQuestion.actions.inspectRun")}
          <ArrowTopRightOnSquareIcon aria-hidden="true" className="size-3.5" />
        </Link>
      </div>

      {confirmingEnd ? (
        <ConfirmDialog
          body={t("assignedQuestion.actions.endConfirmBody")}
          busy={busyAction === "end"}
          cancelLabel={t("cancel")}
          testId="assigned-question-end-confirm"
          title={t("assignedQuestion.actions.endConfirmTitle")}
          titleId={`assigned-question-end-title-${hitlRequestId}`}
          onClose={() => {
            if (busyAction !== "end") setConfirmingEnd(false);
          }}
        >
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              disabled={busyAction === "end"}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => setConfirmingEnd(false)}
            >
              {t("cancel")}
            </Button>
            <Button
              data-testid="assigned-question-end-confirm-btn"
              disabled={busyAction === "end"}
              isPending={busyAction === "end"}
              size="sm"
              type="button"
              variant="danger"
              onClick={() => void invokeAction("end")}
            >
              {t("assignedQuestion.actions.endAttempt")}
            </Button>
          </div>
        </ConfirmDialog>
      ) : null}
    </div>
  );
}
