"use client";

import type { ComponentProps, ReactElement } from "react";
import type { ChangeReceipt } from "@/lib/agent-conversations/change-contract";
import type { previewProjectAgentChange } from "@/lib/agent-conversations/changes";
import type { ChangeForm } from "./conversation-change-intent";
import type { ConversationFailure } from "./conversation-request";

import { useTranslations } from "next-intl";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { LocalTime } from "@/components/ui/local-time";
import { SelectField } from "@/components/ui/select-field";
import { TextareaField, TextField } from "@/components/ui/text-field";
import { RawDiff } from "@/components/runs/raw-diff";

import { SourceButton } from "./conversation-answer";
import { EvidenceLabel } from "./conversation-evidence-label";
import { prepareChange, readyForReview } from "./conversation-change-intent";
import { conversationCommand } from "./conversation-request";
import { boundedTextDiff } from "./agent-change-diff";

type Preview = Awaited<ReturnType<typeof previewProjectAgentChange>>;
type Review = { value: Preview; key: string };
type Context = ComponentProps<typeof SourceButton>["context"];
type Props = {
  base: string;
  context: Context;
  sources: Preview["transferableSources"];
};
type ErrorKind = ConversationFailure | "missingNote" | "noOverride";
const actions = [
  "vault_create",
  "vault_edit",
  "vault_retire",
  "prompt_replace",
  "prompt_restore",
  "promote",
] as const;
const destinations = ["knowledge_add", "brain"] as const;

function ReviewPanel({
  value,
  base,
  context,
}: {
  value: Preview;
  base: string;
  context: Context;
}): ReactElement {
  const t = useTranslations("agentChange");
  const { intent, instructions, before, after } = value;
  const diff = boundedTextDiff(before ?? "", after ?? "");
  const destination =
    intent.action === "promote" ? intent.destination : value.destination;

  return (
    <div className="space-y-3" data-testid="conversation-change-review">
      <h4 className="font-semibold">{t(`action.${intent.action}`)}</h4>
      <p>{t(`audience.${destination}`)}</p>
      <p>
        {t("rationale")} · {intent.rationale}
      </p>
      {"path" in intent ? (
        <p className="font-mono text-xs">{intent.path}</p>
      ) : null}
      {intent.base && "revisionId" in intent.base ? (
        <p>
          {t("base")} ·{" "}
          <code>
            {intent.base.revisionId} · {intent.base.contentSha256}
          </code>
        </p>
      ) : null}
      {instructions ? (
        <>
          <details>
            <summary className="cursor-pointer">
              {t("historical")} · {t(`origin.${instructions.historicalOrigin}`)}
            </summary>
            {instructions.historical !== null ? (
              <>
                <code>{instructions.historicalSha256}</code>
                <pre className="whitespace-pre-wrap">
                  {instructions.historical}
                </pre>
              </>
            ) : (
              <p>{t("noHistory")}</p>
            )}
          </details>
          <details>
            <summary className="cursor-pointer">{t("inherited")}</summary>
            <pre className="whitespace-pre-wrap">{instructions.inherited}</pre>
          </details>
          <details>
            <summary className="cursor-pointer">
              {t("current")} · {t(`origin.${instructions.currentOrigin}`)}
            </summary>
            <code>{instructions.currentSha256}</code>
            <pre className="whitespace-pre-wrap">{before}</pre>
          </details>
          <p>{t("projectOnly")}</p>
        </>
      ) : null}
      <div data-testid="conversation-change-diff">
        <h5 className="font-semibold">{t("diff")}</h5>
        {diff ? <RawDiff diff={diff} /> : <p>{t("same")}</p>}
      </div>
      {destination === "vault" && value.limitations.length ? (
        <div>
          <p>{t("related")}</p>
          <ul>
            {value.limitations.map((path) => (
              <li key={path}>
                <Link
                  className="underline"
                  href={
                    base +
                    "?" +
                    new URLSearchParams({ tab: "memory", memoryPath: path })
                  }
                  prefetch={false}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  {path}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <p>
        {t("sources")} ·{" "}
        {value.transferableSources.map((source) => (
          <SourceButton
            key={source.handle}
            citation={{ handle: source.handle, span: null }}
            context={context}
            position="review-change"
          />
        ))}
      </p>
      <p className="text-xs text-mute">
        {t("expires")} <LocalTime iso={value.expiresAt} />
      </p>
    </div>
  );
}

function DestinationReceipt({
  base,
  receipt,
}: {
  base: string;
  receipt: ChangeReceipt;
}): ReactElement {
  const t = useTranslations("agentChange");
  const prompt = receipt.destination === "project_instructions";
  const target = prompt
    ? base + "?tab=definition"
    : "/knowledge/reviews?" +
      new URLSearchParams({
        proposalKind:
          receipt.destination === "knowledge_add"
            ? "knowledge"
            : receipt.destination,
        proposalId: receipt.id,
      });

  return (
    <div data-testid="conversation-change-receipt" role="status">
      <strong>
        {receipt.destination === "knowledge_add" && receipt.state === "applied"
          ? t("published")
          : t(`state.${receipt.state}`)}
      </strong>
      <p>
        {t(`receipt.${receipt.destination}`)}{" "}
        {receipt.revision ? <code>{receipt.revision}</code> : null}
      </p>
      <Link className="underline" href={target} prefetch={false}>
        {prompt ? t("definition") : t("openReview")}
      </Link>
    </div>
  );
}

function Editor({
  base,
  context,
  sources,
  onDismiss,
}: Props & { onDismiss: () => void }): ReactElement {
  const t = useTranslations("agentChange");
  const activity = useTranslations("agentActivity.conversation");
  const initial =
    sources.find((source) => source.kind === "result") ??
    sources.find((source) => source.kind === "memory");
  const [form, setForm] = useState<ChangeForm>({
    action: "vault_create",
    body: "",
    path: "",
    rationale: "",
    sourceHandles: initial ? [initial.handle] : [],
    destination: "knowledge_add",
  });
  const [review, setReview] = useState<Review>();
  const [receipt, setReceipt] = useState<ChangeReceipt>();
  const [error, setError] = useState<ErrorKind>();
  const [pending, setPending] = useState(false);
  const active = useRef<AbortController | null>(null);

  useEffect(() => () => active.current?.abort(), []);
  const { action } = form;
  const prompt = action === "prompt_replace" || action === "prompt_restore";

  function update(fields: Partial<ChangeForm>): void {
    setForm((previous) => ({ ...previous, ...fields }));
    setError(undefined);
  }
  async function submit(): Promise<void> {
    if (active.current) return;
    const controller = new AbortController();

    active.current = controller;
    const { signal } = controller;

    setPending(true);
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
          if (result.error === "unavailable") return context.onUnavailable();
          if (result.error !== "uncertain") setReview(undefined);
          setError(result.error);

          return;
        }
        setReview(undefined);
        setReceipt(result.value);
      } else {
        const prepared = await prepareChange(base, form, signal);

        if (signal.aborted) return;
        if ("error" in prepared) {
          if (prepared.error === "unavailable") return context.onUnavailable();
          setError(prepared.error);

          return;
        }
        const result = await conversationCommand<Preview>(
          context.endpoint + "/changes/preview",
          prepared.intent,
          signal,
        );

        if (signal.aborted) return;
        if (!result.ok) {
          if (result.error === "unavailable") return context.onUnavailable();
          setError(result.error === "uncertain" ? "failed" : result.error);

          return;
        }
        setReview({ value: result.value, key: crypto.randomUUID() });
      }
    } finally {
      if (!signal.aborted) {
        active.current = null;
        setPending(false);
      }
    }
  }

  return (
    <section
      aria-busy={pending}
      className="min-w-0 space-y-3 rounded-xl border border-line bg-paper p-4 text-sm wrap-anywhere"
    >
      {receipt ? (
        <DestinationReceipt base={base} receipt={receipt} />
      ) : review ? (
        <ReviewPanel base={base} context={context} value={review.value} />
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
            testId="conversation-change-action"
            value={action}
            onChange={(selected) => {
              const next = actions.find((item) => item === selected);

              if (next) update({ action: next, body: "" });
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
          {!prompt ? (
            <TextField
              required
              autoComplete="off"
              label={t("path")}
              placeholder="deployment.md"
              testId="conversation-change-path"
              value={form.path}
              onChange={(path) => update({ path })}
            />
          ) : null}
          {action === "vault_create" ||
          action === "vault_edit" ||
          action === "prompt_replace" ? (
            <TextareaField
              required
              label={prompt ? t("prompt") : t("body")}
              rows={5}
              testId="conversation-change-body"
              value={form.body}
              onChange={(body) => update({ body })}
            />
          ) : null}
          <TextareaField
            required
            label={t("rationale")}
            rows={2}
            testId="conversation-change-rationale"
            value={form.rationale}
            onChange={(rationale) => update({ rationale })}
          />
          <p>{t("sources")}</p>
          <ul className="max-h-52 space-y-1 overflow-y-auto">
            {sources
              .filter(
                (source) =>
                  !["human_answer", "transcript", "tool_activity"].includes(
                    source.kind,
                  ),
              )
              .map((source) => (
                <li key={source.handle} className="flex items-center gap-2">
                  <CheckboxField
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
                    citation={{ handle: source.handle, span: null }}
                    context={context}
                    position="change"
                  />
                </li>
              ))}
          </ul>
        </fieldset>
      )}
      {error ? (
        <p data-testid="conversation-change-error" role="alert">
          {t(`error.${error}`)}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {receipt ? null : review ? (
          <>
            <Button
              data-testid="conversation-change-confirm"
              disabled={pending}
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

/** No draft survives an authority reset or a new conversation version. */
export function AgentConversationChanges(props: Props): ReactElement {
  const t = useTranslations("agentChange");
  const [open, setOpen] = useState(false);

  return open ? (
    <Editor {...props} onDismiss={() => setOpen(false)} />
  ) : (
    <Button
      data-testid="conversation-change-open"
      size="sm"
      onClick={() => setOpen(true)}
    >
      {t("open")}
    </Button>
  );
}
