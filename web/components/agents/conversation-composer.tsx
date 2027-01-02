"use client";

import type { ReactElement } from "react";
import type { ConversationScope } from "@/lib/agent-conversations/inputs";
import type { ConversationPreviewRequest } from "@/lib/agent-conversations/requests";
import type { ConversationFailure, Preview } from "./conversation-request";
import type { ScopeDisplayLabels } from "./conversation-scope-label";

import { useTranslations } from "next-intl";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { TextareaField } from "@/components/ui/text-field";
import { randomClientId } from "@/lib/client-crypto";

import { conversationCommand } from "./conversation-request";
import { ReviewedContext, ScopeLabel } from "./conversation-scope-label";

export {
  compactId,
  isUuid,
  ScopeLabel,
  type ScopeDisplayLabels,
} from "./conversation-scope-label";

type Review = {
  intent: ConversationPreviewRequest;
  preview: Preview;
  requestKey: string;
};

export type ConversationDraft = {
  question: string;
  exceptionTaskId?: string;
  pendingSend?: {
    endpoint: string;
    body: ReturnType<typeof sendBody>;
    requestKey: string;
  };
};

function sendBody({ intent, preview }: Review) {
  if (intent.kind === "new") return { intent, proof: preview.proof };
  const { conversationId: _address, ...fields } = intent;

  return { intent: fields, proof: preview.proof };
}

/** A follow-up reuses the selection, never the previous question's exception. */
function newQuestionScope(
  scope: ConversationScope,
  exceptionTaskId: string | undefined,
): ConversationScope {
  if (!("taskId" in scope)) return scope;
  const { taskException: _prior, ...work } = scope;

  return work.taskId === exceptionTaskId
    ? { ...work, taskException: true }
    : work;
}

export function ConversationComposer({
  base,
  scope,
  scopeLabels,
  draft,
  onDraftChange,
  onSent,
  onUnavailable,
  onBusy,
  position,
}: {
  base: string;
  scope: ConversationScope;
  scopeLabels?: ScopeDisplayLabels;
  draft?: ConversationDraft;
  onDraftChange?: (next: ConversationDraft) => void;
  position?: {
    conversationId: string;
    expectedVersion: string;
    retryOfTurnId?: string;
  };
  onSent: (id: string) => void;
  onUnavailable?: () => void;
  onBusy?: (busy: boolean) => void;
}): ReactElement {
  const t = useTranslations("agentActivity.conversation");
  const [localDraft, setLocalDraft] = useState<ConversationDraft>({
    question: "",
  });
  const activeDraft = draft ?? localDraft;
  const question = activeDraft.question;
  const exceptionTaskId = activeDraft.exceptionTaskId;
  const setDraft = (next: ConversationDraft): void => {
    if (onDraftChange) onDraftChange(next);
    else setLocalDraft(next);
  };
  const hintId = useId();
  const [review, setReview] = useState<Review | null>(null);
  const activeReview =
    review &&
    (review.intent.kind === "new"
      ? !position
      : Boolean(
          position &&
            review.intent.conversationId === position.conversationId &&
            review.intent.expectedVersion === position.expectedVersion &&
            (review.intent.kind === "retry"
              ? review.intent.retryOfTurnId === position.retryOfTurnId
              : !position.retryOfTurnId),
        ))
      ? review
      : null;
  const { pendingSend } = activeDraft;
  const [error, setError] = useState<ConversationFailure | null>(
    pendingSend ? "uncertain" : null,
  );
  const [pending, setPending] = useState(false);
  const active = useRef<AbortController | null>(null);
  const endpoint = `/api${base}/conversations`;
  const retry = position?.retryOfTurnId;
  const selected = retry ? scope : newQuestionScope(scope, exceptionTaskId);
  const taskException = "taskId" in selected && selected.taskException === true;
  const length = [...question].length;
  const valid = Boolean(
    retry || (question.trim() && length <= 4000 && !question.includes("\0")),
  );
  const uncertain = Boolean(pendingSend);

  useEffect(
    () => () => {
      active.current?.abort();
      onBusy?.(false);
    },
    [onBusy],
  );

  function refuse(reason: ConversationFailure): void {
    setReview(null);
    if (pendingSend && reason !== "uncertain")
      setDraft({ question, exceptionTaskId });
    if (reason === "unavailable") {
      setDraft({ question: "", exceptionTaskId: undefined });
      onUnavailable?.();
    }
    setError(reason);
  }

  async function submit(): Promise<void> {
    if (active.current || !valid) return;
    const controller = new AbortController();

    active.current = controller;
    setPending(true);
    onBusy?.(true);
    try {
      // Keep only the exact replay envelope across a modal close, never the source preview.
      const request =
        pendingSend ??
        (activeReview && {
          endpoint: position
            ? `${endpoint}/${encodeURIComponent(position.conversationId)}/turns`
            : endpoint,
          body: sendBody(activeReview),
          requestKey: activeReview.requestKey,
        });

      if (!request) {
        const fields = { question, scope: selected, references: [] };
        const intent: ConversationPreviewRequest = position
          ? retry
            ? { kind: "retry", ...position, retryOfTurnId: retry }
            : {
                kind: "append",
                conversationId: position.conversationId,
                expectedVersion: position.expectedVersion,
                ...fields,
              }
          : { kind: "new", ...fields };
        const result = await conversationCommand<Preview>(
          endpoint + "/preview",
          intent,
          controller.signal,
        );

        if (controller.signal.aborted) return;
        if (!result.ok)
          return refuse(result.error === "uncertain" ? "failed" : result.error);
        if ((result.value.taskException === true) !== taskException)
          return refuse("stale");
        setReview({
          intent,
          preview: result.value,
          requestKey: randomClientId(),
        });
        setError(null);

        return;
      }
      const sent = await conversationCommand<{ conversationId: string }>(
        request.endpoint,
        request.body,
        controller.signal,
        { key: request.requestKey },
      );

      if (controller.signal.aborted) return;
      if (!sent.ok) {
        if (sent.error === "uncertain")
          setDraft({ ...activeDraft, pendingSend: request });

        return refuse(sent.error);
      }
      setDraft({ question: "", exceptionTaskId: undefined });
      setReview(null);
      setError(null);
      onSent(sent.value.conversationId);
    } finally {
      active.current = null;
      if (!controller.signal.aborted) {
        setPending(false);
        onBusy?.(false);
      }
    }
  }

  return (
    <section className="space-y-3 text-sm" data-testid="conversation-composer">
      <ScopeLabel labels={scopeLabels} scope={scope} />
      {retry ? (
        <p>{t("retryHint")}</p>
      ) : (
        <TextareaField
          autoComplete="off"
          disabled={pending || uncertain}
          label={position ? t("followUp") : t("question")}
          rows={4}
          spellCheck={false}
          testId="conversation-question"
          value={question}
          onChange={(value) => {
            setDraft({ ...activeDraft, question: value });
            setReview(null);
            setError(null);
          }}
        />
      )}
      {length > 4000 ? <p role="alert">{t("long")}</p> : null}
      {!retry && "taskId" in scope ? (
        <div>
          <CheckboxField
            aria-describedby={hintId}
            isDisabled={pending || uncertain || error === "unavailable"}
            isSelected={taskException}
            testId="conversation-task-exception"
            onChange={(checked) => {
              setDraft({
                ...activeDraft,
                exceptionTaskId: checked ? scope.taskId : undefined,
              });
              setReview(null);
              setError(null);
            }}
          >
            {t("taskException")}
          </CheckboxField>
          <p className="text-xs text-mute" id={hintId}>
            {t("taskExceptionHint")}
          </p>
        </div>
      ) : null}
      {activeReview ? (
        <ReviewedContext
          preview={activeReview.preview}
          scopeLabels={scopeLabels}
        />
      ) : null}
      {error ? <p role="alert">{t(`error.${error}`)}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button
          data-testid={
            activeReview || uncertain
              ? "conversation-send"
              : "conversation-preview"
          }
          disabled={!valid || pending || error === "unavailable"}
          isPending={pending}
          variant="primary"
          onClick={() => void submit()}
        >
          {uncertain
            ? t("recover")
            : activeReview
              ? t("send")
              : t("preview")}
        </Button>
        {uncertain ? (
          <Button
            data-testid="conversation-cancel-uncertain"
            disabled={pending}
            variant="secondary"
            onClick={() => {
              setDraft({ question, exceptionTaskId });
              setReview(null);
              setError(null);
            }}
          >
            {t("cancelUncertain")}
          </Button>
        ) : null}
      </div>
    </section>
  );
}
