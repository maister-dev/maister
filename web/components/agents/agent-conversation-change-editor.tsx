"use client";

import type { AgentDefinitionView } from "@/lib/agents/activity-access";
import type { ReactElement } from "react";
import type { ChangeReceipt } from "@/lib/agent-conversations/change-contract";
import type {
  ChangePreview,
  ChangeSourceContext,
} from "./agent-conversation-change-review";
import type { ChangeForm } from "./conversation-change-intent";
import type { ConversationFailure } from "./conversation-request";

import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { SelectField } from "@/components/ui/select-field";
import { TextareaField, TextField } from "@/components/ui/text-field";
import { useEscapeWithin } from "@/components/use-escape-within";
import { randomClientId } from "@/lib/client-crypto";
import { useLatestRef } from "@/lib/use-latest-ref";

import {
  ChangeReviewPanel,
  DestinationReceipt,
} from "./agent-conversation-change-review";
import { vaultRequest, VaultRequestError } from "./agent-memory-requests";
import { SourceButton } from "./conversation-answer";
import { prepareChange, readyForReview } from "./conversation-change-intent";
import { EvidenceLabel } from "./conversation-evidence-label";
import { conversationCommand } from "./conversation-request";
import { useAgentWorkRead } from "./use-agent-work-read";

type ChangeReview = { value: ChangePreview; key: string };
type ChangeErrorKind = ConversationFailure | "missingNote" | "noOverride";
export type RetainedConfirmation = { review: ChangeReview; form: ChangeForm };
export type AgentConversationChangesProps = {
  base: string;
  context: ChangeSourceContext;
  sources: ChangePreview["transferableSources"];
};

const actions = [
  "vault_create",
  "vault_edit",
  "vault_retire",
  "prompt_replace",
  "prompt_restore",
  "promote",
] as const;
const destinations = ["knowledge_add", "brain"] as const;

function CurrentPrompt({
  base,
  onUnavailable,
}: Pick<AgentConversationChangesProps, "base"> & {
  onUnavailable: () => void;
}): ReactElement {
  const t = useTranslations("agentChange");
  const activity = useTranslations("agentActivity");
  const read = useAgentWorkRead<AgentDefinitionView>(
    `/api${base}/definition`,
    undefined,
    onUnavailable,
    { listenToPageTick: false },
  );

  if (read.kind === "pending")
    return <p role="status">{activity("loading")}</p>;
  if (read.kind === "error")
    return (
      <div>
        <p role="alert">{activity("loadError")}</p>
        <Button size="sm" onClick={read.retry}>
          {activity("refresh")}
        </Button>
      </div>
    );

  return (
    <div>
      <h4>{t("current")}</h4>
      <pre className="max-h-64 overflow-y-auto whitespace-pre-wrap">
        {read.staleValue?.prompt ?? t("origin.unavailable")}
      </pre>
    </div>
  );
}

export function ChangeEditor({
  base,
  context,
  sources,
  retainedConfirm,
  onRetainedConfirmChange,
  onDismiss,
}: AgentConversationChangesProps & {
  retainedConfirm: RetainedConfirmation | null;
  onRetainedConfirmChange: (next: RetainedConfirmation | null) => void;
  onDismiss: () => void;
}): ReactElement {
  const t = useTranslations("agentChange");
  const agentActivity = useTranslations("agentActivity");
  const activity = useTranslations("agentActivity.conversation");
  const exportableSources = sources.filter((source) => source.transferable);
  const initial =
    exportableSources.find((source) => source.kind === "result") ??
    exportableSources.find((source) => source.kind === "memory");
  const [draft, setForm] = useState<ChangeForm>(
    retainedConfirm?.form ?? {
      action: "",
      body: "",
      path: "",
      rationale: "",
      sourceHandles: initial ? [initial.handle] : [],
      destination: "knowledge_add",
    },
  );
  // Refreshes can withdraw a citation without invalidating the whole thread.
  const form: ChangeForm = {
    ...draft,
    sourceHandles: draft.sourceHandles.filter((handle) =>
      exportableSources.some((source) => source.handle === handle),
    ),
  };
  const [review, setReview] = useState<ChangeReview | undefined>(
    retainedConfirm?.review,
  );
  const [receipt, setReceipt] = useState<ChangeReceipt>();
  const [error, setError] = useState<ChangeErrorKind | undefined>(
    retainedConfirm ? "uncertain" : undefined,
  );
  const [pending, setPending] = useState(false);
  const [loadingPrompt, setLoadingPrompt] = useState(false);
  const [showCurrent, setShowCurrent] = useState(false);
  const active = useRef<AbortController | null>(null);
  // A reviewed draft must stay frozen even when the original prompt was prefilled.
  const bodyTouched = useRef(retainedConfirm !== null);
  const onUnavailableRef = useLatestRef(context.onUnavailable);

  useEffect(() => () => active.current?.abort(), []);
  const { action } = form;
  const prompt = action === "prompt_replace" || action === "prompt_restore";

  useEffect(() => {
    if (action !== "prompt_replace" || bodyTouched.current) {
      setLoadingPrompt(false);

      return;
    }
    const controller = new AbortController();

    setLoadingPrompt(true);
    void vaultRequest<AgentDefinitionView>(`/api${base}/definition`, {
      signal: controller.signal,
    })
      .then((definition) => {
        if (controller.signal.aborted || bodyTouched.current) return;
        if (
          typeof definition.prompt === "string" &&
          definition.prompt.length > 0
        ) {
          setForm((previous) =>
            previous.action === "prompt_replace" && !bodyTouched.current
              ? { ...previous, body: definition.prompt ?? "" }
              : previous,
          );
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        if (
          err instanceof VaultRequestError &&
          [401, 403, 404].includes(err.issue.status)
        ) {
          onUnavailableRef.current();
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingPrompt(false);
      });

    return () => controller.abort();
  }, [action, base, onUnavailableRef]);

  function update(fields: Partial<ChangeForm>): void {
    setForm((previous) => ({ ...previous, ...fields }));
    if (fields.action) setShowCurrent(false);
    setError(undefined);
  }

  async function submit(): Promise<void> {
    if (active.current) return;
    const controller = new AbortController();

    active.current = controller;
    const { signal } = controller;

    setPending(true);
    setShowCurrent(false);
    setError(undefined);
    try {
      if (review) {
        const { intent, proof } = review.value;
        const result = await conversationCommand<ChangeReceipt>(
          context.endpoint + "/changes/confirm",
          { intent, proof },
          signal,
          { key: review.key },
        );

        if (signal.aborted) return;
        if (!result.ok) {
          if (result.error === "unavailable") {
            onRetainedConfirmChange(null);

            return context.onUnavailable();
          }
          if (result.error === "stale" && prompt) setShowCurrent(true);
          if (result.error === "uncertain") {
            onRetainedConfirmChange({ review, form: draft });
          } else {
            onRetainedConfirmChange(null);
            setReview(undefined);
          }
          setError(result.error);

          return;
        }
        onRetainedConfirmChange(null);
        setReview(undefined);
        setReceipt(result.value);
      } else {
        const prepared = await prepareChange(base, form, signal);

        if (signal.aborted) return;
        if ("error" in prepared) {
          if (prepared.error === "unavailable") return context.onUnavailable();
          if (prepared.error === "stale" && prompt) setShowCurrent(true);
          setError(prepared.error);

          return;
        }
        const result = await conversationCommand<ChangePreview>(
          context.endpoint + "/changes/preview",
          prepared.intent,
          signal,
        );

        if (signal.aborted) return;
        if (!result.ok) {
          if (result.error === "unavailable") return context.onUnavailable();
          if (result.error === "stale" && prompt) setShowCurrent(true);
          setError(result.error === "uncertain" ? "failed" : result.error);

          return;
        }
        setReview({ value: result.value, key: randomClientId() });
      }
    } finally {
      if (!signal.aborted) {
        active.current = null;
        setPending(false);
      }
    }
  }

  const container = useEscapeWithin<HTMLElement>(() => {
    if (!pending) onDismiss();
  });

  return (
    <section
      aria-busy={pending}
      ref={container}
      className="min-w-0 space-y-3 rounded-xl border border-line bg-paper p-4 text-sm wrap-anywhere"
    >
      {receipt ? (
        <DestinationReceipt base={base} receipt={receipt} />
      ) : review ? (
        <ChangeReviewPanel base={base} context={context} value={review.value} />
      ) : (
        <fieldset className="min-w-0 space-y-3" disabled={pending}>
          <legend className="font-semibold">{t("title")}</legend>
          <p>{t("private")}</p>
          <SelectField
            disabled={pending}
            label={t("type")}
            options={actions.map((value) => ({
              value,
              label: t(`action.${value}`),
            }))}
            placeholder={t("selectAction")}
            testId="conversation-change-action"
            value={action}
            onChange={(selected) => {
              const next = actions.find((item) => item === selected);

              if (!next) return;
              const preserveBody =
                (action === "vault_create" || action === "vault_edit") &&
                (next === "vault_create" || next === "vault_edit");

              if (!preserveBody) bodyTouched.current = false;
              update({ action: next, ...(preserveBody ? {} : { body: "" }) });
            }}
          />
          {action === "promote" ? (
            <SelectField
              disabled={pending}
              label={t("destination")}
              options={destinations.map((value) => ({
                value,
                label: t(`target.${value}`),
              }))}
              testId="conversation-change-destination"
              value={form.destination}
              onChange={(selected) => {
                const next = destinations.find((item) => item === selected);

                if (next) update({ destination: next });
              }}
            />
          ) : null}
          {action && !prompt ? (
            <TextField
              required
              isDisabled={pending}
              autoComplete="off"
              label={t("path")}
              placeholder={t("pathPlaceholder")}
              testId="conversation-change-path"
              value={form.path}
              onChange={(path) => update({ path })}
            />
          ) : null}
          {showCurrent && prompt ? (
            <CurrentPrompt base={base} onUnavailable={context.onUnavailable} />
          ) : null}
          {action === "vault_create" ||
          action === "vault_edit" ||
          action === "prompt_replace" ? (
            <>
              {loadingPrompt ? (
                <p className="text-xs text-mute" role="status">
                  {agentActivity("loading")}
                </p>
              ) : null}
              <TextareaField
                required
                isDisabled={pending}
                label={prompt ? t("prompt") : t("body")}
                rows={5}
                testId="conversation-change-body"
                value={form.body}
                onChange={(body) => {
                  bodyTouched.current = true;
                  update({ body });
                }}
              />
            </>
          ) : null}
          <TextareaField
            required
            isDisabled={pending}
            label={t("rationale")}
            rows={2}
            testId="conversation-change-rationale"
            value={form.rationale}
            onChange={(rationale) => update({ rationale })}
          />
          <p>{t("sources")}</p>
          {exportableSources.length < sources.length ? (
            <p className="text-xs text-mute">{t("excludedSources")}</p>
          ) : null}
          {exportableSources.length ? (
            <ul className="max-h-52 space-y-1 overflow-y-auto">
              {exportableSources.map((source) => (
                <li key={source.handle} className="flex items-center gap-2">
                  <CheckboxField
                    isDisabled={pending}
                    isSelected={form.sourceHandles.includes(source.handle)}
                    testId={"conversation-change-source-" + source.handle}
                    onChange={(selected) =>
                      update({
                        sourceHandles: selected
                          ? [...form.sourceHandles, source.handle]
                          : form.sourceHandles.filter(
                              (handle) => handle !== source.handle,
                            ),
                      })
                    }
                  >
                    {activity(`source.${source.kind}`)} ·{" "}
                    <EvidenceLabel token={source.label} />
                  </CheckboxField>
                  <SourceButton
                    openInNewTab
                    citation={{ handle: source.handle, span: null }}
                    context={context}
                    position="change"
                  />
                </li>
              ))}
            </ul>
          ) : (
            <p
              className="text-xs text-mute"
              data-testid="conversation-change-no-sources"
            >
              {t("noExportableSources")}
            </p>
          )}
        </fieldset>
      )}
      {error ? (
        <p data-testid="conversation-change-error" role="alert">
          {t(`error.${error}`)}
        </p>
      ) : null}
      {!receipt && !review && !readyForReview(form) ? (
        <p className="m-0 text-xs text-mute">{t("completeFieldsHint")}</p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {receipt ? null : review ? (
          <>
            <Button
              data-testid="conversation-change-confirm"
              disabled={pending}
              isPending={pending}
              variant="primary"
              onClick={() => void submit()}
            >
              {error === "uncertain"
                ? t("retry")
                : t(`confirm.${review.value.destination}`)}
            </Button>
            {error !== "uncertain" ? (
              <Button
                disabled={pending}
                onClick={() => {
                  onRetainedConfirmChange(null);
                  setReview(undefined);
                  setError(undefined);
                }}
              >
                {t("edit")}
              </Button>
            ) : null}
          </>
        ) : (
          <Button
            data-testid="conversation-change-preview"
            disabled={pending || !readyForReview(form)}
            isPending={pending}
            variant="primary"
            onClick={() => void submit()}
          >
            {t("preview")}
          </Button>
        )}
        <Button
          data-testid="conversation-change-dismiss"
          disabled={pending}
          onClick={onDismiss}
        >
          {receipt ? t("close") : t("dismiss")}
        </Button>
      </div>
    </section>
  );
}
