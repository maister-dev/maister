"use client";

import type { ReactElement } from "react";
import type { PackageAnswerDelivery, VersionedStructuredAsk } from "@/lib/structured-ask";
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
import { useRunPageStream } from "@/components/runs/run-stream-provider";
import { readApiErrorBody } from "@/lib/api-error";
import { isStoredAnswerDeliveryReason } from "@/lib/hitl-response-contract";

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
  onRespond?: () => void;
}>): ReactElement {
  const t = useTranslations("structuredAsk");
  const router = useRouter();
  const { eventCount } = useRunPageStream(runId, schema.version === 2 && canAct);
  const [saved, setSaved] = useState<{ answer: StructuredAskAnswer; retryable: boolean } | null>(null);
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
    body:
      { response: unknown; additionalNote?: string } | { retryDelivery: true },
  ): Promise<"accepted" | "retryable" | "delivered"> => {
    const result = await fetch(base + "/respond", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    if (result.ok) return result.status === 202 ? "accepted" : "delivered";
    const error = await readApiErrorBody(result);

    if (isStoredAnswerDeliveryReason(error?.details?.reason)) return "retryable";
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
    const state = await send({ response, additionalNote });
    if (state !== "delivered")
      setSaved({ answer: { response, note: additionalNote }, retryable: state === "retryable" });
    refresh();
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
      {((pendingDelivery && canRetryDelivery) || saved?.retryable) && current && canAct ? (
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
