"use client";

import type { ReactElement } from "react";
import type { ConversationScope } from "@/lib/agent-conversations/inputs";
import type { ConversationPreviewRequest } from "@/lib/agent-conversations/requests";
import type { ConversationFailure, Preview } from "./conversation-request";

import { useTranslations } from "next-intl";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { LocalTime } from "@/components/ui/local-time";
import { TextareaField } from "@/components/ui/text-field";
import { randomClientId } from "@/lib/client-crypto";

import { conversationCommand } from "./conversation-request";
import { EvidenceLabel } from "./conversation-evidence-label";

type Review = {
  intent: ConversationPreviewRequest;
  preview: Preview;
  requestKey: string;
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

export function ScopeLabel({
  scope,
}: {
  scope: ConversationScope;
}): ReactElement {
  const t = useTranslations("agentActivity.conversation");

  if (scope.kind === "comparison")
    return (
      <section className="space-y-1 text-sm wrap-anywhere">
        <h3 className="font-semibold">{t("scope.comparison")}</h3>
        <p>{t("compare.period", { from: scope.from, to: scope.to })}</p>
        <ol>
          {scope.pairs.map(({ taskId, runId }) => (
            <li key={runId}>
              {t("compare.pair", { task: taskId, run: runId })}
            </li>
          ))}
        </ol>
      </section>
    );

  return (
    <p className="text-sm wrap-anywhere">
      {t(`scope.${scope.kind}`)}
      {"taskId" in scope ? <code> · {scope.taskId}</code> : null}
      {"runId" in scope ? <code> · {scope.runId}</code> : null}
      {scope.kind === "memory" ? (
        <code>
          {" "}
          · {scope.noteId} · {scope.revisionId}
        </code>
      ) : null}
    </p>
  );
}

function ReviewedContext({ preview }: { preview: Preview }): ReactElement {
  const t = useTranslations("agentActivity.conversation");
  const { profile } = preview;

  return (
    <section
      className="space-y-2 rounded-lg border border-line bg-ivory p-3 text-sm wrap-anywhere"
      data-testid="conversation-review"
    >
      <h3 className="font-semibold">{t("review")}</h3>
      {preview.taskException ? (
        <p className="font-semibold">{t("taskException")}</p>
      ) : null}
      <p>
        {profile.agentId} · {profile.definitionRevision} · {profile.runnerId} ·{" "}
        {profile.model}
      </p>
      <p>{t("restrictions")}</p>
      <h4>{t("sources")}</h4>
      {preview.sources.length ? (
        <ul className="space-y-1">
          {preview.sources.map((source) => (
            <li key={source.handle}>
              <strong>{source.handle}</strong> · {t(`source.${source.kind}`)} ·{" "}
              <EvidenceLabel token={source.label} />
              {preview.selectionDigest && source.taskId && source.runId ? (
                <p>
                  {t("compare.pair", {
                    task: source.taskId,
                    run: source.runId,
                  })}
                </p>
              ) : null}
              {source.revision ? <code> · {source.revision}</code> : null}
              {source.truncated ? " · " + t("truncated") : null}
            </li>
          ))}
        </ul>
      ) : (
        <p>{t("none")}</p>
      )}
      {preview.limitations.map((limit) => (
        <p key={limit}>
          <EvidenceLabel token={limit} />
        </p>
      ))}
      <p className="text-xs text-mute">
        {t("validUntil")} <LocalTime iso={preview.expiresAt} />
      </p>
    </section>
  );
}

export function ConversationComposer({
  base,
  scope,
  onSent,
  onUnavailable,
  onBusy,
  position,
}: {
  base: string;
  scope: ConversationScope;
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
  const [question, setQuestion] = useState("");
  const [exceptionTaskId, setExceptionTaskId] = useState<string>();
  const hintId = useId();
  const [review, setReview] = useState<Review | null>(null);
  const [error, setError] = useState<ConversationFailure | null>(null);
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
  const uncertain = error === "uncertain" && !!review;

  useEffect(
    () => () => {
      active.current?.abort();
      onBusy?.(false);
    },
    [onBusy],
  );

  function refuse(reason: ConversationFailure): void {
    if (reason !== "uncertain") setReview(null);
    if (reason === "unavailable") {
      setQuestion("");
      setExceptionTaskId(undefined);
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
      if (!review) {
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
      const target = position
        ? `${endpoint}/${encodeURIComponent(position.conversationId)}/turns`
        : endpoint;
      const sent = await conversationCommand<{ conversationId: string }>(
        target,
        sendBody(review),
        controller.signal,
        { key: review.requestKey },
      );

      if (controller.signal.aborted) return;
      if (!sent.ok) return refuse(sent.error);
      setQuestion("");
      setExceptionTaskId(undefined);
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
      <ScopeLabel scope={scope} />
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
            setQuestion(value);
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
              setExceptionTaskId(checked ? scope.taskId : undefined);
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
      {review ? <ReviewedContext preview={review.preview} /> : null}
      {error ? <p role="alert">{t(`error.${error}`)}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button
          data-testid={review ? "conversation-send" : "conversation-preview"}
          disabled={!valid || pending || error === "unavailable"}
          isPending={pending}
          variant="primary"
          onClick={() => void submit()}
        >
          {uncertain ? t("recover") : review ? t("send") : t("preview")}
        </Button>
        {uncertain ? (
          <Button
            data-testid="conversation-cancel-uncertain"
            disabled={pending}
            variant="secondary"
            onClick={() => {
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
