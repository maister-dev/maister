"use client";

import type { ReactElement } from "react";
import type { SpaceDiscussionMessageDTO } from "@/lib/spaces/types";

import { useTranslations } from "next-intl";

import { StructuredAskCard, StructuredAskSubmissionError } from "@/components/hitl/structured-ask-card";
import { useStructuredAskLookup } from "@/components/hitl/use-structured-ask-lookup";

export function SpaceStructuredAsk({
  message,
  viewerId,
  canSend,
  refresh,
}: Readonly<{
  message: SpaceDiscussionMessageDTO;
  viewerId: string;
  canSend: boolean;
  refresh: () => Promise<void>;
}>): ReactElement | null {
  const t = useTranslations("structuredAsk");
  const base =
    "/api/space-discussions/" +
    encodeURIComponent(message.discussionId) +
    "/messages/" +
    encodeURIComponent(message.id) +
    "/question";
  const lookup = useStructuredAskLookup(base + "/lookup");
  const ask = message.structuredAsk;

  if (!ask || message.restricted) return null;

  return (
    <StructuredAskCard
      answer={
        ask.answer
          ? {
              response: ask.answer.response,
              note: ask.answer.additionalNote,
              lookupLabels: ask.answer.lookupLabels,
              attribution: {
                version: 1,
                answeredVia: "session",
                ownerUserId: ask.answer.userId,
              },
            }
          : undefined
      }
      closed={!ask.canAnswer}
      lookup={lookup}
      questionMediaBase={base}
      requestKey={"space:" + message.id}
      schema={ask.schema}
      submit={
        ask.canAnswer && canSend
          ? async ({ additionalNote, ...response }) => {
              const result = await fetch(base + "/answer", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  expectedScopeGeneration: message.scopeGeneration,
                  expectedContextEpoch: message.contextEpoch,
                  additionalNote,
                  response,
                }),
              });

              if (!result.ok) {
                if ([403, 404, 409].includes(result.status)) await refresh();
                throw new StructuredAskSubmissionError(t("answerFailed"), result.status);
              }
              await refresh();
            }
          : undefined
      }
      title={ask.question}
      userId={viewerId}
    />
  );
}
