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

export type ConversationDraft = {
  question: string;
  exceptionTaskId?: string;
  pendingSend?: {
    endpoint: string;
    body: ReturnType<typeof sendBody>;
    requestKey: string;
  };
};

export type ScopeDisplayLabels = {
  taskRef?: string;
  runLabel?: string;
  pairs?: Readonly<Record<string, { taskRef: string; runLabel?: string }>>;
};

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

export function compactId(value: string): string {
  return isUuid(value) ? value.slice(0, 8) : value;
}

function CompactId({ id }: { id: string }): ReactElement {
  return (
    <code
      className={
        isUuid(id)
          ? "inline-block max-w-[9ch] truncate align-bottom font-mono text-[11px] text-mute"
          : "font-mono text-[11px] text-mute"
      }
      title={id}
    >
      {id}
    </code>
  );
}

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
  labels,
}: {
  scope: ConversationScope;
  labels?: ScopeDisplayLabels;
}): ReactElement {
  const t = useTranslations("agentActivity.conversation");

  if (scope.kind === "comparison")
    return (
      <section className="space-y-1 text-sm wrap-anywhere">
        <h3 className="font-semibold">{t("scope.comparison")}</h3>
        <p className="text-xs text-mute">
          {t("compare.periodFrom")} <LocalTime iso={scope.from} />{" "}
          {t("compare.periodTo")} <LocalTime iso={scope.to} /> (
          {t("compare.periodExclusive")})
        </p>
        <ol className="space-y-0.5">
          {scope.pairs.map(({ taskId, runId }) => {
            const pairLabel = labels?.pairs?.[runId];

            return (
              <li
                key={runId}
                className="flex flex-wrap items-baseline gap-1.5"
                title={`${taskId} · ${runId}`}
              >
                {pairLabel ? (
                  <>
                    <span className="font-medium text-ink">
                      {pairLabel.taskRef}
                      {pairLabel.runLabel ? ` · ${pairLabel.runLabel}` : ""}
                    </span>
                    <CompactId id={runId} />
                  </>
                ) : (
                  <>
                    <span>
                      {t("compare.pair", {
                        task: compactId(taskId),
                        run: compactId(runId),
                      })}
                    </span>
                    {isUuid(runId) ? <CompactId id={runId} /> : null}
                  </>
                )}
              </li>
            );
          })}
        </ol>
      </section>
    );

  return (
    <p className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-sm wrap-anywhere">
      <span>{t(`scope.${scope.kind}`)}</span>
      {labels?.taskRef ? (
        <span className="font-mono font-semibold text-ink">
          · {labels.taskRef}
        </span>
      ) : null}
      {labels?.runLabel ? (
        <span className="text-ink">· {labels.runLabel}</span>
      ) : null}
      {"taskId" in scope ? (
        <>
          <span aria-hidden="true" className="text-mute">
            ·
          </span>
          <CompactId id={scope.taskId} />
        </>
      ) : null}
      {"runId" in scope ? (
        <>
          <span aria-hidden="true" className="text-mute">
            ·
          </span>
          <CompactId id={scope.runId} />
        </>
      ) : null}
      {scope.kind === "memory" ? (
        <>
          <span aria-hidden="true" className="text-mute">
            ·
          </span>
          <CompactId id={scope.noteId} />
          <span aria-hidden="true" className="text-mute">
            ·
          </span>
          <CompactId id={scope.revisionId} />
        </>
      ) : null}
    </p>
  );
}

function ReviewedContext({
  preview,
  scopeLabels,
}: {
  preview: Preview;
  scopeLabels?: ScopeDisplayLabels;
}): ReactElement {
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
      {preview.profileComparisons.length ? (
        <section className="space-y-1">
          <h4 className="font-semibold">{t("profileComparison.title")}</h4>
          {preview.profileComparisons.map((comparison) => (
            <div key={comparison.runId} data-testid="conversation-profile-comparison">
              <CompactId id={comparison.runId} />
              <dl className="grid grid-cols-2 gap-x-3">
                {(["definition", "persona", "runner", "model"] as const).map((field) => (
                  <div key={field} className="flex flex-wrap justify-between gap-x-1">
                    <dt>{t(`profileComparison.${field}`)}</dt>
                    <dd className="font-medium">{t(`profileComparison.${comparison[field]}`)}</dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </section>
      ) : null}
      <p>{t("restrictions")}</p>
      <h4>{t("sources")}</h4>
      {preview.sources.length ? (
        <ul className="space-y-1">
          {preview.sources.map((source) => (
            <li key={source.handle}>
              <strong>{source.handle}</strong> · {t(`source.${source.kind}`)} ·{" "}
              <EvidenceLabel token={source.label} />
              {preview.selectionDigest && source.taskId && source.runId ? (
                <p
                  className="text-xs text-mute"
                  title={`${source.taskId} · ${source.runId}`}
                >
                  {t("compare.pair", {
                    task:
                      scopeLabels?.pairs?.[source.runId]?.taskRef ??
                      compactId(source.taskId),
                    run:
                      scopeLabels?.pairs?.[source.runId]?.runLabel ??
                      compactId(source.runId),
                  })}
                </p>
              ) : null}
              {source.revision ? (
                <code title={source.revision}>
                  {" "}
                  · {compactId(source.revision)}
                </code>
              ) : null}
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
    if (pendingSend && reason !== "uncertain") setDraft({ question, exceptionTaskId });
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
      const request = pendingSend ?? (review && {
        endpoint: position
          ? `${endpoint}/${encodeURIComponent(position.conversationId)}/turns`
          : endpoint,
        body: sendBody(review),
        requestKey: review.requestKey,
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
        if (sent.error === "uncertain") setDraft({ ...activeDraft, pendingSend: request });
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
      {review ? (
        <ReviewedContext preview={review.preview} scopeLabels={scopeLabels} />
      ) : null}
      {error ? <p role="alert">{t(`error.${error}`)}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button
          data-testid={review || uncertain ? "conversation-send" : "conversation-preview"}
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
