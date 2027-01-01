"use client";

import type {
  AssignedQuestionChosenDisposition,
  AssignedQuestionDisposition,
} from "@/lib/hitl-assigned-question-view";
import type { ReactElement } from "react";
import type {
  PackageAnswerDelivery,
  VersionedStructuredAsk,
} from "@/lib/structured-ask";
import type {
  StructuredAnswerPayload,
  StructuredAskAnswer,
} from "./structured-ask-card";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";

import {
  StructuredAskCard,
  StructuredAskSubmissionError,
} from "./structured-ask-card";
import { useStructuredAskLookup } from "./use-structured-ask-lookup";

import { AssignedQuestionDispositionPicker } from "@/components/board/hitl/assigned-question-controls";
import { Button } from "@/components/ui/button";
import { useRunPageStream } from "@/components/runs/run-stream-provider";
import { readApiErrorBody } from "@/lib/api-error";
import { resolveHitlErrorMessage } from "@/lib/ui-error-message";
import { isStoredAnswerDeliveryReason } from "@/lib/hitl-response-contract";

function defaultChosenDisposition(
  assignedContinuation:
    | (AssignedQuestionDisposition & { recoverableCheckpoint?: boolean })
    | null
    | undefined,
): AssignedQuestionChosenDisposition | null {
  if (!assignedContinuation) return null;
  if (assignedContinuation.requestedDisposition === "human_choice") {
    return null;
  }
  if (
    assignedContinuation.feasibleDispositions.includes(
      assignedContinuation.requestedDisposition,
    )
  ) {
    return assignedContinuation.requestedDisposition;
  }

  return assignedContinuation.feasibleDispositions[0] ?? null;
}

export function RunStructuredAskCard({
  userId,
  runId,
  requestId,
  title,
  schema,
  declarationFingerprint,
  canAct,
  answer,
  pendingDelivery,
  packageAnswerDelivery,
  canRetryDelivery,
  assignedContinuation,
  onRespond,
}: Readonly<{
  userId: string;
  runId: string;
  requestId: string;
  title?: string;
  schema: VersionedStructuredAsk;
  declarationFingerprint?: string;
  canAct: boolean;
  answer?: StructuredAskAnswer | null;
  pendingDelivery?: boolean;
  packageAnswerDelivery?: PackageAnswerDelivery;
  canRetryDelivery?: boolean;
  assignedContinuation?: AssignedQuestionDisposition & { recoverableCheckpoint?: boolean } | null;
  onRespond?: () => void;
}>): ReactElement {
  const t = useTranslations("structuredAsk");
  const tRun = useTranslations("run");
  const router = useRouter();
  const { eventCount } = useRunPageStream(
    runId,
    schema.version === 2 && canAct,
  );
  const [saved, setSaved] = useState<{
    answer: StructuredAskAnswer;
    retryable: boolean;
  } | null>(null);
  const requestKey = `${runId}:${requestId}`;
  const [chosenDispositionState, setChosenDispositionState] = useState<{
    requestKey: string;
    disposition: AssignedQuestionChosenDisposition | null;
  } | null>(null);
  const chosenDisposition: AssignedQuestionChosenDisposition | null =
    !assignedContinuation
      ? null
      : chosenDispositionState?.requestKey === requestKey &&
          chosenDispositionState.disposition !== null &&
          assignedContinuation.feasibleDispositions.includes(
            chosenDispositionState.disposition,
          )
        ? chosenDispositionState.disposition
        : defaultChosenDisposition(assignedContinuation);
  const setChosenDisposition = (
    next: AssignedQuestionChosenDisposition | null,
  ): void => {
    setChosenDispositionState({ requestKey, disposition: next });
  };
  const [submitting, setSubmitting] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState(false);
  const base =
    "/api/runs/" +
    encodeURIComponent(runId) +
    "/hitl/" +
    encodeURIComponent(requestId);
  const refresh = () => {
    if (onRespond) onRespond();
    // A recorded disposition can open follow-up actions in the inspector.
    if (!onRespond || assignedContinuation) router.refresh();
  };

  const lookup = useStructuredAskLookup(base + "/lookup");

  const send = async (
    body:
      | {
          response: unknown;
          additionalNote?: string;
          chosenDisposition?: AssignedQuestionChosenDisposition;
        }
      | { retryDelivery: true },
  ): Promise<"accepted" | "retryable" | "delivered"> => {
    const result = await fetch(base + "/respond", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    if (result.ok) return result.status === 202 ? "accepted" : "delivered";
    const error = await readApiErrorBody(result);

    if (isStoredAnswerDeliveryReason(error?.details?.reason))
      return "retryable";
    if (result.status === 409 || result.status === 410 || result.status === 404)
      refresh();
    const reason = error?.details?.reason;

    if (
      assignedContinuation &&
      reason !== "structured_ask_option_unavailable"
    ) {
      const message = resolveHitlErrorMessage({
        code: error?.code,
        details: error?.details,
        answerState: "retryDelivery" in body ? "answer_stored" : "open",
      });

      throw new StructuredAskSubmissionError(
        tRun(message.key, message.values),
        result.status,
      );
    }

    throw new StructuredAskSubmissionError(
      t(
        reason === "structured_ask_option_unavailable"
          ? "optionUnavailable"
          : "answerFailed",
      ),
      result.status,
    );
  };

  const submit = async ({
    additionalNote,
    ...response
  }: StructuredAnswerPayload): Promise<void> => {
    if (assignedContinuation && !chosenDisposition) {
      throw new StructuredAskSubmissionError(
        tRun("assignedQuestion.chooseDispositionRequired"),
        400,
      );
    }
    setSubmitting(true);
    try {
      const state = await send({
        response,
        additionalNote,
        ...(chosenDisposition ? { chosenDisposition } : {}),
      });
      if (state !== "delivered")
        setSaved({
          answer: { response, note: additionalNote },
          retryable: state === "retryable",
        });
      refresh();
    } finally {
      setSubmitting(false);
    }
  };
  const current = answer ?? saved?.answer;
  const retry = async (): Promise<void> => {
    if (!current || retrying) return;
    setRetrying(true);
    setRetryError(false);
    try {
      if ((await send({ retryDelivery: true })) !== "retryable") setSaved(null);
      else setRetryError(true);
      refresh();
    } catch {
      setRetryError(true);
    } finally {
      setRetrying(false);
    }
  };

  return (
    <div className="grid w-full gap-2">
      {assignedContinuation &&
      !assignedContinuation.recoverableCheckpoint &&
      !current ? (
        <AssignedQuestionDispositionPicker
          disabled={!canAct || submitting}
          value={chosenDisposition}
          view={assignedContinuation}
          onChange={setChosenDisposition}
        />
      ) : null}
      <StructuredAskCard
        answer={current}
        awaitingDelivery={pendingDelivery || (!answer && saved !== null)}
        packageAnswerDelivery={packageAnswerDelivery}
        declarationFingerprint={declarationFingerprint}
        lookup={lookup}
        requestKey={requestId}
        runId={runId}
        schema={schema}
        uploadRefresh={eventCount}
        submit={canAct ? submit : undefined}
        title={title}
        userId={userId}
      />
      {((pendingDelivery && canRetryDelivery) || saved?.retryable) &&
      current &&
      canAct ? (
        <Button
          className="justify-self-start"
          isPending={retrying}
          size="sm"
          type="button"
          variant="secondary"
          onClick={retry}
        >
          {t("retryDelivery")}
        </Button>
      ) : null}
      {retryError ? (
        <p className="text-sm text-danger" role="alert">
          {t("pendingDelivery")}
        </p>
      ) : null}
    </div>
  );
}
