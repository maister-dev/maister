"use client";

import type { FormEvent, ReactElement } from "react";
import type { HumanAnswerAttribution } from "@/lib/hitl-response-contract";
import type {
  PackageAnswerDelivery,
  StructuredAskQuestion,
  VersionedStructuredAsk,
  VersionedStructuredAskQuestion,
} from "@/lib/structured-ask";
import type { StructuredAskLookup } from "./structured-ask-fields";

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { z } from "zod";

import { StructuredAskField } from "./structured-ask-fields";
import { StructuredAskUploadField } from "./structured-ask-upload-field";
import { AttachmentMediaCard, RunMediaCard } from "./run-media-card";

import {
  STRUCTURED_ASK_DRAFT_EVENT as DRAFT_EVENT,
  STRUCTURED_ASK_DRAFT_PREFIX as DRAFT_PREFIX,
} from "@/lib/structured-ask-draft";
import { Button } from "@/components/ui/button";
import { TextareaField } from "@/components/ui/text-field";
import {
  projectUnresolvedStructuredAsk,
  structuredAskNoteSchema,
  validateStructuredAskResponse,
} from "@/lib/structured-ask";

export type StructuredAnswerPayload = {
  answers: Record<string, unknown>;
  additionalNote?: string;
};
export type StructuredAskAnswer = {
  response: unknown;
  note?: string | null;
  attribution?: HumanAnswerAttribution | null;
  responderLabel?: string;
  lookupLabels?: Record<string, Record<string, string>>;
};

export class StructuredAskSubmissionError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

type Props = Readonly<{
  schema: VersionedStructuredAsk;
  declarationFingerprint?: string;
  title?: string;
  userId: string;
  requestKey: string;
  runId?: string;
  questionMediaBase?: string;
  answer?: StructuredAskAnswer | null;
  awaitingDelivery?: boolean;
  packageAnswerDelivery?: PackageAnswerDelivery;
  uploadRefresh?: number;
  closed?: boolean;
  submit?: (payload: StructuredAnswerPayload) => Promise<void>;
  lookup?: StructuredAskLookup;
}>;
const draftShape = z.strictObject({
  form: z.string(),
  answers: z.record(z.string(), z.unknown()),
  touched: z.array(z.string()),
  note: z.string(),
});

type Draft = z.infer<typeof draftShape>;

function formKey(schema: VersionedStructuredAsk): string {
  let hash = 2166136261;

  for (const character of JSON.stringify(schema)) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }

  return (hash >>> 0).toString(16);
}

function readDraft(value: string, form: string): Draft {
  if (value) {
    try {
      const parsed = draftShape.safeParse(JSON.parse(value));

      if (parsed.success && parsed.data.form === form) return parsed.data;
      // Earlier drafts used a hash of the live projection. The native request
      // key already binds the immutable declaration across visibility changes.
      if (parsed.success && /^[a-f0-9]{1,8}$/.test(parsed.data.form))
        return { ...parsed.data, form };
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }

  return { form, touched: [], answers: {}, note: "" };
}

function readStorage(key: string): string {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function listenDrafts(notify: () => void): () => void {
  window.addEventListener("storage", notify);
  window.addEventListener(DRAFT_EVENT, notify);

  return () => {
    window.removeEventListener("storage", notify);
    window.removeEventListener(DRAFT_EVENT, notify);
  };
}
const emptyStorage = () => "";

function suggestedAnswer(question: VersionedStructuredAskQuestion): unknown {
  if (question.type === "file" || question.type === "image") return undefined;
  if (question.recommended !== undefined) return question.recommended;
  if (question.type === "single_select" || question.type === "multi_select") {
    const recommended = question.options
      .filter((option) => option.recommended)
      .map(({ value }) => ({ value }));

    if (recommended.length)
      return question.type === "single_select" ? recommended[0] : recommended;
  }

  return question.defaultValue;
}

function answerText(
  field: VersionedStructuredAskQuestion,
  value: unknown,
  labels: { yes: string; no: string; unavailable: string },
  resolved?: Record<string, string>,
): string {
  if (typeof value === "boolean") {
    if (field.type === "boolean")
      return value
        ? (field.trueLabel ?? labels.yes)
        : (field.falseLabel ?? labels.no);

    return String(value);
  }
  if (Array.isArray(value))
    return value
      .map((entry) => answerText(field, entry, labels, resolved))
      .join(", ");
  if (field.type === "lookup" && typeof value === "string")
    return field.source.kind === "static"
      ? (field.source.options.find(({ id }) => id === value)?.label ??
          labels.unavailable)
      : (resolved?.[value] ?? labels.unavailable);
  if (field.type === "ranking" && typeof value === "string")
    return (
      field.items.find(({ id }) => id === value)?.label ?? labels.unavailable
    );
  if (
    value &&
    typeof value === "object" &&
    (field.type === "single_select" || field.type === "multi_select")
  ) {
    if ("custom" in value && typeof value.custom === "string")
      return value.custom;
    if ("value" in value)
      return (
        field.options.find((item) => item.value === value.value)?.label ??
        labels.unavailable
      );
  }

  return typeof value === "number" || typeof value === "string"
    ? String(value)
    : labels.unavailable;
}

function AskContext({
  refs,
  runId,
  requestKey,
  questionMediaBase,
}: {
  refs: VersionedStructuredAsk["contextRefs"];
  runId?: string;
  requestKey: string;
  questionMediaBase?: string;
}): ReactElement | null {
  const t = useTranslations("structuredAsk");

  if (!refs?.length) return null;
  const context = questionMediaBase ? `${questionMediaBase}/context`
    : runId ? `/work/runs/${encodeURIComponent(runId)}/asks/${encodeURIComponent(requestKey)}/context`
    : null;

  return (
    <ul
      aria-label={t("context")}
      className="flex flex-wrap gap-x-3 gap-y-1 text-sm text-mute"
    >
      {refs.map((ref, index) => {
        const label =
          ref.kind === "task"
            ? ref.key
            : ref.kind === "brain_record"
              ? t("brainReference", {
                  id: ref.recordId,
                  revision: ref.revisionId,
                })
              : ref.kind === "hunk"
                ? t("changeReference", {
                    path: ref.path,
                    start: ref.startLine,
                    end: ref.endLine,
                  })
                : ref.path;
        const href =
          ref.kind === "task"
            ? `/work/tasks/by-key/${encodeURIComponent(ref.key)}`
            : ref.kind === "brain_record"
              ? `/knowledge/${encodeURIComponent(ref.recordId)}?revision=${encodeURIComponent(ref.revisionId)}`
              : context
                ? context + "?" +
                  new URLSearchParams({
                    path: ref.path,
                    ...(ref.kind === "hunk"
                      ? {
                          startLine: String(ref.startLine),
                          endLine: String(ref.endLine),
                        }
                      : {}),
                    ...(ref.kind === "workspace_file" ? { representation: "file" } : {}),
                  })
                : null;

        return (
          <li key={index} className="min-w-0 break-all">
            {href ? (
              <Link
                className="text-accent underline underline-offset-2"
                href={href}
                prefetch={false}
              >
                {label}
              </Link>
            ) : (
              label
            )}
          </li>
        );
      })}
    </ul>
  );
}

function FieldContext({ field, requestKey, runId, questionMediaBase }: {
  field: VersionedStructuredAskQuestion;
  requestKey: string;
  runId?: string;
  questionMediaBase?: string;
}): ReactElement | null {
  const t = useTranslations("structuredAsk");
  if (!("contextRefs" in field) && !("attachments" in field)) return null;

  return (
    <>
      {"contextRefs" in field ? <AskContext refs={field.contextRefs} requestKey={requestKey} runId={runId}
        questionMediaBase={questionMediaBase} /> : null}
      {"attachments" in field && (runId || questionMediaBase) ? field.attachments?.map((item) => {
        if (item.kind === "run_attachment")
          return questionMediaBase
            ? <AttachmentMediaCard endpoint={`${questionMediaBase}/attachments/${encodeURIComponent(item.attachmentId)}`} key={item.attachmentId} />
            : <RunMediaCard runId={runId!} attachmentId={item.attachmentId} key={item.attachmentId} />;
        const href = questionMediaBase
          ? `${questionMediaBase}/attachments/${encodeURIComponent(item.revisionId)}/product`
          : `/product/shared/${encodeURIComponent(runId!)}?artifact=${encodeURIComponent(item.revisionId)}`;
        return <Link className="text-sm text-accent underline" key={item.revisionId} href={href}>{t("openMedia")}</Link>;
      }) : null}
    </>
  );
}

const packageDeliveryLabel: Record<
  PackageAnswerDelivery,
  "pendingDelivery" | "deliveryConfirmed" | "deliveryRefused"
> = {
  pending: "pendingDelivery",
  delivered: "deliveryConfirmed",
  refused: "deliveryRefused",
};

export function AnsweredAsk({
  title,
  schema,
  answer,
  awaitingDelivery,
  packageAnswerDelivery,
  runId,
  questionMediaBase,
  requestKey,
}: {
  title: string;
  schema: VersionedStructuredAsk;
  awaitingDelivery?: boolean;
  packageAnswerDelivery?: PackageAnswerDelivery;
  answer: Omit<StructuredAskAnswer, "attribution"> & {
    attribution?: (
      Pick<HumanAnswerAttribution, "answeredVia" | "ownerUserId"> & {
        tokenLabel?: string;
      }
    ) | null;
  };
  runId?: string;
  questionMediaBase?: string;
  requestKey: string;
}): ReactElement {
  const t = useTranslations("structuredAsk");
  const values =
    answer.response &&
    typeof answer.response === "object" &&
    "answers" in answer.response &&
    answer.response.answers &&
    typeof answer.response.answers === "object"
      ? (answer.response.answers as Record<string, unknown>)
      : {};
  const labels = { yes: t("yes"), no: t("no"), unavailable: t("unavailable") };
  const preview = schema.sections
    .flatMap<VersionedStructuredAskQuestion>(({ questions }) => questions)
    .filter(({ id }) => Object.hasOwn(values, id))
    .slice(0, 2)
    .map((field) =>
      answerText(
        field,
        values[field.id],
        labels,
        answer.lookupLabels?.[field.id],
      ),
    )
    .join(" · ");
  const responder = answer.responderLabel ?? answer.attribution?.ownerUserId;

  return (
    <details
      className="rounded-xl border border-line bg-paper p-3"
      data-testid="structured-ask-answered"
    >
      <summary className="cursor-pointer font-medium text-ink">
        {title}
        <span className="ml-2 text-sm text-mute">
          {t(packageAnswerDelivery ? packageDeliveryLabel[packageAnswerDelivery] : awaitingDelivery ? "pendingDelivery" : "answered")}
        </span>
        {answer.attribution?.answeredVia === "personal_token" ? (
          <span
            className="ml-2 inline-block rounded border border-line px-2 text-sm text-ink-2"
            title={answer.attribution.tokenLabel}
          >
            {t("viaToken")}
          </span>
        ) : null}
        {responder ? (
          <span className="ml-2 text-sm text-mute">
            {t("responder", { name: responder })}
          </span>
        ) : null}
        {preview ? (
          <span className="block truncate text-sm text-ink-2">{preview}</span>
        ) : null}
        {answer.note ? (
          <span className="block truncate text-sm text-mute">
            {answer.note}
          </span>
        ) : null}
      </summary>
      <div className="mt-3 grid gap-2">
        <AskContext
          refs={schema.contextRefs}
          requestKey={requestKey}
          runId={runId}
          questionMediaBase={questionMediaBase}
        />
        {schema.sections.map((section, index) => (
          <dl key={index} className="grid gap-2 text-sm">
            {section.questions
              .filter((field) => Object.hasOwn(values, field.id) ||
                ("contextRefs" in field && !!field.contextRefs?.length) ||
                ("attachments" in field && !!field.attachments?.length))
              .map((field) => (
                <div key={field.id}>
                  <dt className="font-medium text-ink">{field.label}</dt>
                  <dd className="grid gap-2 whitespace-pre-wrap text-ink-2">
                    <FieldContext field={field} requestKey={requestKey} runId={runId} questionMediaBase={questionMediaBase} />
                    {Object.hasOwn(values, field.id) ? (
                      <>
                    {(field.type === "file" || field.type === "image") && (runId || questionMediaBase) && attachmentIdOf(values[field.id])
                      ? questionMediaBase
                        ? <AttachmentMediaCard endpoint={`${questionMediaBase}/attachments/${encodeURIComponent(attachmentIdOf(values[field.id])!)}`} />
                        : <RunMediaCard runId={runId!} attachmentId={attachmentIdOf(values[field.id])!} />
                      : answerText(
                      field,
                      values[field.id],
                      labels,
                      answer.lookupLabels?.[field.id],
                    )}
                      </>
                    ) : null}
                  </dd>
                </div>
              ))}
          </dl>
        ))}
        {answer.note ? (
          <p className="whitespace-pre-wrap text-sm text-ink-2">
            {answer.note}
          </p>
        ) : null}
      </div>
    </details>
  );
}

function attachmentIdOf(value: unknown): string | undefined {
  return value && typeof value === "object" && "attachmentId" in value && typeof value.attachmentId === "string"
    ? value.attachmentId : undefined;
}

export function StructuredAskCard({
  schema,
  declarationFingerprint,
  title,
  userId,
  requestKey,
  runId,
  questionMediaBase,
  answer,
  awaitingDelivery,
  packageAnswerDelivery,
  uploadRefresh,
  closed,
  submit,
  lookup,
}: Props): ReactElement {
  const t = useTranslations("structuredAsk");
  const heading = useId();
  const storageKey =
    DRAFT_PREFIX +
    encodeURIComponent(userId) +
    "." +
    encodeURIComponent(requestKey);
  const uploadBase = questionMediaBase ?? (runId
    ? `/api/runs/${encodeURIComponent(runId)}/hitl/${encodeURIComponent(requestKey)}`
    : undefined);
  const fingerprint = schema.version === 1
    ? `v2:${formKey(projectUnresolvedStructuredAsk(schema))}`
    : `media:${declarationFingerprint ?? requestKey}`;
  const snapshot = useSyncExternalStore(
    listenDrafts,
    useCallback(() => readStorage(storageKey), [storageKey]),
    emptyStorage,
  );
  const [local, setLocal] = useState<{ key: string; value: Draft } | null>(
    null,
  );
  const unsaved = useRef<typeof local>(null);
  const [storageFailed, setStorageFailed] = useState(false);
  const [receipt, setReceipt] = useState<{
    key: string;
    answer: StructuredAskAnswer;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [pendingUploads, setPendingUploads] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState("");
  const [unavailableKey, setUnavailableKey] = useState<string | null>(null);
  const isClosed = closed || unavailableKey === storageKey;
  const accepted =
    answer ?? (receipt?.key === storageKey ? receipt.answer : null);
  const draft =
    local?.key === storageKey && local.value.form === fingerprint
      ? local.value
      : readDraft(snapshot, fingerprint);
  const cardTitle = title ?? t("form");

  const discardDraft = useCallback(() => {
    if (unsaved.current?.key === storageKey) unsaved.current = null;
    try {
      if (localStorage.getItem(storageKey) === null) return;
      localStorage.removeItem(storageKey);
      window.dispatchEvent(new Event(DRAFT_EVENT));
    } catch {
      // A sandboxed or disabled storage area cannot retain this draft.
    }
  }, [storageKey]);

  useEffect(() => {
    if (accepted || isClosed) discardDraft();
  }, [accepted, isClosed, discardDraft]);

  const latestDraft = (): Draft => {
    const current = unsaved.current;
    return current?.key === storageKey && current.value.form === fingerprint
      ? current.value
      : readDraft(readStorage(storageKey), fingerprint);
  };

  const update = (edit: (current: Draft) => Draft): void => {
    // Async upload receipts can arrive between renders. Merge against the draft
    // at the time of the update so unrelated edits and other receipts survive.
    const next = edit(latestDraft());
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
      unsaved.current = null;
      setLocal(null);
      setStorageFailed(false);
      window.dispatchEvent(new Event(DRAFT_EVENT));
    } catch {
      const localDraft = { key: storageKey, value: next };
      unsaved.current = localDraft;
      setLocal(localDraft);
      setStorageFailed(true);
    }
  };
  const change = (id: string, value: unknown): void => {
    update((current) => ({
      ...current,
      answers: Object.fromEntries(
        Object.entries({ ...current.answers, [id]: value }).filter(
          ([, answer]) => answer !== undefined,
        ),
      ),
      touched: [...new Set([...current.touched, id])],
    }));
  };
  const recommendations = (): void => {
    update((current) => {
      const values = schema.sections
        .flatMap<VersionedStructuredAskQuestion>((section) => section.questions)
        .filter(({ id }) => !current.touched.includes(id))
        .map((field) => [field.id, suggestedAnswer(field)] as const)
        .filter(([, value]) => value !== undefined);
      return { ...current, answers: { ...current.answers, ...Object.fromEntries(values) } };
    });
  };
  const submitAnswer = async (
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    event.preventDefault();
    if (!submit || busy || pendingUploads.size > 0 || accepted || isClosed) return;
    const current = latestDraft();
    const response = { answers: current.answers };
    const validated = validateStructuredAskResponse(schema, response);
    const note = structuredAskNoteSchema.safeParse(current.note);

    if (!validated.ok || !note.success) {
      setError(t("invalidAnswer"));

      return;
    }
    setError("");
    setBusy(true);
    try {
      await submit({
        ...response,
        ...(note.data === undefined ? {} : { additionalNote: note.data }),
      });
      discardDraft();
      setLocal(null);
      setReceipt({ key: storageKey, answer: { response, note: note.data } });
    } catch (failure) {
      if (
        failure instanceof StructuredAskSubmissionError &&
        [401, 403, 404, 410].includes(failure.status)
      ) {
        discardDraft();
        setLocal(null);
        setUnavailableKey(storageKey);
      }
      setError(
        failure instanceof Error && failure.message
          ? failure.message
          : t("answerFailed"),
      );
    } finally {
      setBusy(false);
    }
  };

  if (accepted)
    return (
      <AnsweredAsk
        answer={accepted}
        awaitingDelivery={awaitingDelivery}
        packageAnswerDelivery={packageAnswerDelivery}
        questionMediaBase={questionMediaBase}
        requestKey={requestKey}
        runId={runId}
        schema={schema}
        title={cardTitle}
      />
    );

  return (
    <form
      noValidate
      aria-labelledby={heading}
      className="grid gap-4 rounded-xl border border-line bg-paper p-3"
      data-testid="structured-ask-card"
      onSubmit={submitAnswer}
    >
      <h3 className="font-medium text-ink" id={heading}>
        {cardTitle}
      </h3>
      <AskContext
        refs={schema.contextRefs}
        requestKey={requestKey}
        runId={runId}
        questionMediaBase={questionMediaBase}
      />
      <fieldset className="grid gap-4" disabled={busy || isClosed || !submit}>
        {schema.sections.map((section, index) => (
          <section key={index} className="grid gap-3">
            <h4 className="text-sm font-semibold text-ink">{section.title}</h4>
            {section.description ? (
              <p className="text-sm text-mute">{section.description}</p>
            ) : null}
            {section.questions.map((question) => (
              <div key={`${storageKey}:${question.id}`} className="grid min-w-0 gap-2">
                <FieldContext field={question} requestKey={requestKey} runId={runId} questionMediaBase={questionMediaBase} />
                {question.type === "file" || question.type === "image" ? (uploadBase ? (
                  <StructuredAskUploadField label={question.label} image={question.type === "image"} required={question.required === true}
                    disabled={busy || isClosed || !submit}
                    url={`${uploadBase}/fields/${encodeURIComponent(question.id)}/uploads`}
                    refreshVersion={uploadRefresh}
                    onAnswer={(value) => change(question.id, value)} onPending={(pending) => setPendingUploads((previous) => {
                      const next = new Set(previous);
                      if (pending) next.add(question.id);
                      else next.delete(question.id);

                      return next;
                    })} />
                ) : null) : (
                  <StructuredAskField disabled={busy || isClosed || !submit} lookup={lookup}
                    question={question as StructuredAskQuestion} value={draft.answers[question.id]} onChange={(value) => change(question.id, value)} />
                )}
              </div>
            ))}
          </section>
        ))}
        <TextareaField
          label={t("note")}
          value={draft.note}
          onChange={(note) => update((current) => ({ ...current, note }))}
        />
        {submit ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              data-testid="structured-ask-recommendations"
              size="sm"
              type="button"
              variant="secondary"
              onClick={recommendations}
            >
              {t("acceptRecommendations")}
            </Button>
            <Button isPending={busy} disabled={pendingUploads.size > 0} size="sm" type="submit" variant="primary">
              {t("submit")}
            </Button>
          </div>
        ) : null}
      </fieldset>
      {isClosed ? (
        <p className="text-sm text-mute" role="status">
          {t("closed")}
        </p>
      ) : null}
      {storageFailed ? (
        <p className="text-sm text-amber" role="status">
          {t("draftUnavailable")}
        </p>
      ) : null}
      {error ? (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}
