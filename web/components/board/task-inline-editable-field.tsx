"use client";

import type {
  FormEvent,
  KeyboardEvent as ReactKeyboardEvent,
  ReactElement,
  RefObject,
} from "react";
import type { TaskInlineEditableFieldProps } from "./task-card-editing-helpers";

import {
  CheckIcon,
  PencilSquareIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import clsx from "clsx";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";

import { MarkdownBody } from "@/components/social/markdown-body";
import {
  markdownEditorLabels,
  TaskMarkdownEditor,
} from "@/components/social/task-markdown-editor";
import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/text-field";
import { apiErrorText, readApiErrorBody } from "@/lib/api-error";

import { taskApiPath } from "./task-card-editing-helpers";

export function TaskInlineEditableField({
  slug,
  taskNumber,
  expectedRevision,
  field,
  value,
  canEdit,
  className,
  href,
  multiline = false,
  renderView,
}: TaskInlineEditableFieldProps): ReactElement {
  const tBoard = useTranslations("board");
  const tApiErrors = useTranslations("apiErrors");
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [editRevision, setEditRevision] = useState<number | null>(null);
  const editing = editRevision !== null;
  const [draft, setDraft] = useState(value);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const shouldRestoreFocus = useRef(false);

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();

      return;
    }
    if (shouldRestoreFocus.current) {
      shouldRestoreFocus.current = false;
      triggerRef.current?.focus();
    }
  }, [editing]);

  function cancel(): void {
    setDraft(value);
    setError(null);
    shouldRestoreFocus.current = true;
    setEditRevision(null);
  }

  async function save(): Promise<void> {
    if (editRevision === null) return;
    const trimmed = draft.trim();

    if (trimmed.length === 0) {
      setError(tBoard("editValidationRequired"));

      return;
    }

    setError(null);
    setBusy(true);

    const body = {
      ...(field === "title" ? { title: trimmed } : { prompt: trimmed }),
      expectedRevision: editRevision,
    };

    try {
      const res = await fetch(taskApiPath(slug, taskNumber), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const failure = await readApiErrorBody(res);

        if (res.status === 409 && failure?.details?.reason === "stale_revision") {
          setError(tBoard("editInlineStale"));
          startTransition(() => router.refresh());
        } else {
          setError(apiErrorText(failure, tApiErrors));
        }

        return;
      }

      shouldRestoreFocus.current = true;
      setEditRevision(null);
      startTransition(() => router.refresh());
    } catch {
      setError(tBoard("editErrorGeneric"));
    } finally {
      setBusy(false);
    }
  }

  function onSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    void save();
  }

  function onKeyDown(
    event: ReactKeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
  ): void {
    if (event.key === "Escape") {
      event.preventDefault();
      cancel();

      return;
    }

    if (
      multiline &&
      event.key === "Enter" &&
      (event.metaKey || event.ctrlKey)
    ) {
      event.preventDefault();
      void save();
    }
  }

  if (editing) {
    return (
      <form
        className={clsx("flex w-full min-w-0 flex-col gap-1", className)}
        onSubmit={onSubmit}
      >
        {multiline ? (
          <TaskMarkdownEditor
            autoFocusOnMount
            disabled={busy || pending}
            labels={markdownEditorLabels(tBoard)}
            textareaClassName="min-h-[96px] text-[11px] leading-[1.45]"
            value={draft}
            onCancelShortcut={cancel}
            onChange={setDraft}
            onSubmitShortcut={save}
          />
        ) : (
          <TextField
            aria-label={tBoard("editTitleLabel")}
            disabled={busy || pending}
            font="sans"
            inputRef={inputRef as RefObject<HTMLInputElement>}
            size="sm"
            value={draft}
            onChange={setDraft}
            onKeyDown={onKeyDown}
          />
        )}
        <div className="flex items-center gap-1.5">
          <Button
            isIconOnly
            aria-label={tBoard("editSave")}
            disabled={busy || pending}
            size="sm"
            type="submit"
            variant="secondary"
          >
            <CheckIcon className="h-3.5 w-3.5" />
          </Button>
          <Button
            isIconOnly
            aria-label={tBoard("editCancel")}
            disabled={busy || pending}
            size="sm"
            type="button"
            variant="danger-soft"
            onClick={cancel}
          >
            <XMarkIcon className="h-3.5 w-3.5" />
          </Button>
          {error ? (
            <span className="text-[11px] font-medium text-danger" role="alert">
              {error}
            </span>
          ) : null}
        </div>
      </form>
    );
  }

  const editLabel =
    field === "title" ? tBoard("editTitle") : tBoard("editDescription");
  const content = renderView ? (
    renderView(value)
  ) : multiline && field === "prompt" ? (
    <MarkdownBody text={value} variant="compact" />
  ) : href ? (
    <Link
      className="min-w-0 break-words align-middle hover:text-amber hover:underline"
      href={href}
    >
      {value}
    </Link>
  ) : (
    <span className="min-w-0 whitespace-pre-wrap break-words">{value}</span>
  );

  return (
    <div
      className={clsx("group/edit flex min-w-0 items-start gap-1.5", className)}
    >
      <div className="min-w-0 flex-1">{content}</div>
      {canEdit ? (
        <Button
          ref={triggerRef}
          isIconOnly
          aria-label={editLabel}
          className="mt-px flex-none [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/edit:opacity-100 focus:opacity-100"
          size="sm"
          type="button"
          variant="secondary"
          onClick={() => {
            setDraft(value);
            setEditRevision(expectedRevision);
          }}
        >
          <PencilSquareIcon className="h-3.5 w-3.5" />
        </Button>
      ) : null}
    </div>
  );
}
