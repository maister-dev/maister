"use client";

import type { ReactElement } from "react";
import type { StructuredAsk } from "@/lib/structured-ask";
import type {
  StructuredAnswerPayload,
  StructuredAskAnswer,
} from "./structured-ask-card";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";

import { StructuredAskCard, StructuredAskSubmissionError } from "./structured-ask-card";
import { useStructuredAskLookup } from "./use-structured-ask-lookup";

import { Button } from "@/components/ui/button";
import { readApiErrorBody } from "@/lib/api-error";
import { isStoredAnswerDeliveryReason } from "@/lib/hitl-response-contract";

export function RunStructuredAskCard({
  userId,
  runId,
  requestId,
  title,
  schema,
  canAct,
  answer,
  pendingDelivery,
  onRespond,
}: Readonly<{
  userId: string;
  runId: string;
  requestId: string;
  title?: string;
  schema: StructuredAsk;
  canAct: boolean;
  answer?: StructuredAskAnswer | null;
  pendingDelivery?: boolean;
  onRespond?: () => void;
}>): ReactElement {
  const t = useTranslations("structuredAsk");
  const router = useRouter();
  const [saved, setSaved] = useState<StructuredAskAnswer | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState(false);
  const base =
    "/api/runs/" +
    encodeURIComponent(runId) +
    "/hitl/" +
    encodeURIComponent(requestId);
  const refresh = () => {
    if (onRespond) onRespond();
    else router.refresh();
  };

  const lookup = useStructuredAskLookup(base + "/lookup");

  const send = async (
    response: unknown,
    additionalNote?: string | null,
  ): Promise<boolean> => {
    const result = await fetch(base + "/respond", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        response,
        ...(additionalNote ? { additionalNote } : {}),
      }),
    });

    if (result.ok) return true;
    const error = await readApiErrorBody(result);

    if (isStoredAnswerDeliveryReason(error?.details?.reason)) return false;
    if (result.status === 409 || result.status === 410 || result.status === 404)
      refresh();
    const reason = error?.details?.reason;

    throw new StructuredAskSubmissionError(
      t(
        reason === "structured_ask_option_unavailable"
          ? "optionUnavailable"
          : "answerFailed",
      ), result.status,
    );
  };

  const submit = async ({
    additionalNote,
    ...response
  }: StructuredAnswerPayload): Promise<void> => {
    if (!(await send(response, additionalNote)))
      setSaved({ response, note: additionalNote });
    refresh();
  };
  const current = answer ?? saved;
  const retry = async (): Promise<void> => {
    if (!current || retrying) return;
    setRetrying(true);
    setRetryError(false);
    try {
      if (await send(current.response, current.note)) setSaved(null);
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
      <StructuredAskCard
        answer={current}
        lookup={lookup}
        requestKey={requestId}
        schema={schema}
        submit={canAct ? submit : undefined}
        title={title}
        userId={userId}
      />
      {(pendingDelivery || saved) && current && canAct ? (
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
