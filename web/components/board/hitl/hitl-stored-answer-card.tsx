"use client";

import type { HitlDecisionControlsLabels } from "@/components/board/hitl-decision-controls";
import type {
  LocalAnswerState,
  RefusalState,
} from "@/components/board/hitl/use-hitl-response-controller";
import type {
  HitlAnswerState,
  HitlStoredResponse,
  HumanAnswerAttribution,
} from "@/lib/hitl-response-contract";
import type { HitlOption } from "@/lib/queries/hitl";
import type { ReactElement, ReactNode, RefObject } from "react";

import { ArrowPathIcon } from "@heroicons/react/24/outline";
import { useTranslations } from "next-intl";

import { permissionOptionLabel } from "@/components/board/hitl-decision-controls";
import { Button } from "@/components/ui/button";
import { isStoredAnswerDeliveryReason } from "@/lib/hitl-response-contract";

export function HitlResponseStatus({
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
      data-testid="hitl-response-in-progress"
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

export function HitlStoredAnswerCard({
  kind,
  requestKey,
  options,
  answerState,
  nodeQuestionAgent,
  currentAnswer,
  retryPayload,
  refusal,
  answerAttribution,
  additionalNote,
  labels,
  error,
  diagnostic,
  specialized,
  decisionControls,
  operationStatus,
  responseInProgress,
  canAct,
  busy,
  pending,
  sessionEnded,
  storedActionRef,
  onRetryDelivery,
  onRefreshAnswer,
}: {
  kind: string;
  requestKey: string;
  options: HitlOption[];
  answerState: HitlAnswerState;
  nodeQuestionAgent: string | null;
  currentAnswer: LocalAnswerState | null;
  retryPayload: HitlStoredResponse | null;
  refusal: RefusalState | null;
  answerAttribution?: HumanAnswerAttribution | null;
  additionalNote?: string;
  labels: HitlDecisionControlsLabels;
  error: string | null;
  diagnostic: string | null;
  specialized: boolean;
  decisionControls: ReactNode;
  operationStatus: ReactNode;
  responseInProgress: boolean;
  canAct: boolean;
  busy: boolean;
  pending: boolean;
  sessionEnded: boolean;
  storedActionRef: RefObject<HTMLButtonElement | null>;
  onRetryDelivery: (payload: Record<string, unknown>) => void;
  onRefreshAnswer: () => void;
}): ReactElement {
  const t = useTranslations("run");
  const tAsk = useTranslations("structuredAsk");

  const answerStatus = nodeQuestionAgent
    ? "flowNodeAnswerAccepted"
    : currentAnswer?.completed
      ? "answerRecorded"
      : "answerSaved";
  const savedOption =
    retryPayload && "optionId" in retryPayload
      ? options.find((option) => option.optionId === retryPayload.optionId)
      : undefined;
  const validPayload =
    retryPayload !== null &&
    (kind !== "permission" || savedOption !== undefined);
  const reconciling =
    currentAnswer?.reconciling && answerState !== "answer_stored";

  return (
    <>
      <span aria-live="polite" className="sr-only">
        {t(answerStatus)}
      </span>
      {operationStatus}
      <div
        aria-busy={responseInProgress}
        className="grid gap-2 rounded-lg border border-line bg-ivory p-3"
        data-testid={
          currentAnswer?.completed
            ? "hitl-answer-recorded"
            : "hitl-answer-stored"
        }
      >
        {refusal?.requestKey === requestKey &&
        isStoredAnswerDeliveryReason(refusal.reason) ? null : (
          <p className="text-sm text-ink-2">{t(answerStatus)}</p>
        )}
        {answerAttribution?.answeredVia === "personal_token" ? (
          <p className="text-sm text-mute" title={answerAttribution.tokenLabel}>
            {tAsk("viaToken")}
          </p>
        ) : null}
        {additionalNote ? (
          <p className="whitespace-pre-wrap text-sm text-ink-2">
            {additionalNote}
          </p>
        ) : null}
        {savedOption ? (
          <p className="font-semibold text-ink">
            {permissionOptionLabel(savedOption, labels)}
          </p>
        ) : null}
        {retryPayload && "response" in retryPayload ? (
          <div>
            <p className="mb-1 text-xs font-semibold text-ink-2">
              {t("savedResponse")}
            </p>
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-line bg-paper p-2 text-xs text-ink-2">
              {typeof retryPayload.response === "string"
                ? retryPayload.response
                : JSON.stringify(retryPayload.response, null, 2)}
            </pre>
          </div>
        ) : null}
        {!validPayload && !reconciling ? (
          <p className="text-xs text-mute" role="status">
            {retryPayload && "optionId" in retryPayload
              ? t("savedInvalidOption")
              : t("savedNoReplay")}
          </p>
        ) : null}
        {error ? (
          <p className="text-sm text-danger" role="alert">
            {error}
          </p>
        ) : null}
        {diagnostic ? (
          <p className="text-xs text-mute">
            {t("errorDiagnostic")}: <code>{diagnostic}</code>
          </p>
        ) : null}
        {specialized ? decisionControls : null}
        <div className="flex gap-2">
          {canAct &&
          validPayload &&
          !nodeQuestionAgent &&
          !reconciling &&
          !sessionEnded ? (
            <Button
              ref={storedActionRef}
              isDisabled={busy || pending}
              size="sm"
              type="button"
              variant="primary"
              onClick={() =>
                onRetryDelivery(retryPayload as Record<string, unknown>)
              }
            >
              <ArrowPathIcon aria-hidden="true" className="size-4" />
              {t("retryDelivery")}
            </Button>
          ) : null}
          {reconciling ? (
            <Button
              ref={storedActionRef}
              size="sm"
              type="button"
              variant="secondary"
              onClick={onRefreshAnswer}
            >
              <ArrowPathIcon aria-hidden="true" className="size-4" />
              {t("refreshAnswer")}
            </Button>
          ) : null}
        </div>
      </div>
    </>
  );
}
