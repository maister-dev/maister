"use client";

import type { ReactElement } from "react";
import type { ProductArtifactLink } from "@/lib/product-workspace/artifact-read";
import type { ScratchVisibility } from "@/lib/scratch-runs/visibility-contract";

import { LockClosedIcon } from "@heroicons/react/24/outline";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { SelectField } from "@/components/ui/select-field";
import { TextareaField, TextField } from "@/components/ui/text-field";
import {
  refreshHandoffDiscussion,
  searchHandoffTasks,
} from "@/app/(app)/product/task-handoff-actions";
import {
  PRODUCT_PROJECT_CONVERSATIONS_CHANGED,
  SCRATCH_SHARE_CONFIRMATION_REQUIRED,
} from "@/lib/scratch-runs/visibility-contract";

export interface HandoffContext {
  projectSlug: string;
  runId: string;
  scratchVisibility?: ScratchVisibility;
  discussion: {
    messageIds: string[];
    digest: string;
    count: number;
    excerpt: boolean;
  } | null;
  tasks: readonly { id: string; number: number; title: string }[];
}

export function TaskHandoff({
  context,
  selected,
}: {
  context: HandoffContext;
  selected?: ProductArtifactLink;
}): ReactElement {
  const t = useTranslations("productWorkspace");
  const router = useRouter();
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [selection, setSelection] = useState(context.discussion);
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState(context.tasks);
  const [selectedTask, setSelectedTask] =
    useState<HandoffContext["tasks"][number]>();
  const existing = selectedTask?.id ?? "";
  const [discussion, setDiscussion] = useState(
    Boolean(context.discussion) && !selected,
  );
  const [artifact, setArtifact] = useState(true);
  const [busy, startTransition] = useTransition();
  const [searching, startSearch] = useTransition();
  const [searchError, setSearchError] = useState(false);
  const [confirmationRequired, setConfirmationRequired] = useState(false);
  const sharing =
    context.scratchVisibility === "private" || confirmationRequired;
  const [error, setError] = useState<"failed" | "busy" | "changed" | null>(
    null,
  );
  const intent = useRef<{ key: string; payload: string } | null>(null);
  const canSend =
    error !== "changed" &&
    Boolean((discussion && selection) || (artifact && selected)) &&
    Boolean(existing || title.trim());
  const destinations =
    selectedTask && !matches.some(({ id }) => id === selectedTask.id)
      ? [selectedTask, ...matches]
      : matches;

  function search(): void {
    startSearch(async () => {
      setSearchError(false);
      try {
        const result = await searchHandoffTasks(context.projectSlug, query);

        if (result.ok) setMatches(result.tasks);
        else setSearchError(true);
      } catch {
        setSearchError(true);
      }
    });
  }

  function refreshDiscussion(): void {
    startTransition(async () => {
      try {
        const result = await refreshHandoffDiscussion(context.runId);

        if (!result.ok) return;
        setSelection(result.discussion);
        setDiscussion(Boolean(result.discussion));
        setError(null);
      } catch {
        setError("changed");
      }
    });
  }

  function submit(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!canSend || busy) return;
    setError(null);
    const data = {
      runId: context.runId,
      ...(discussion && selection
        ? {
            discussion: {
              messageIds: selection.messageIds,
              digest: selection.digest,
            },
          }
        : {}),
      ...(artifact && selected ? { revisionId: selected.revisionId } : {}),
      destination: existing
        ? { kind: "attach", taskId: existing }
        : {
            kind: "create",
            title: title.trim(),
            ...(description.trim() ? { description: description.trim() } : {}),
          },
    };
    const payload = JSON.stringify(data);

    if (intent.current?.payload !== payload)
      intent.current = { key: crypto.randomUUID(), payload };
    const intentKey = intent.current.key;

    startTransition(async () => {
      try {
        const response = await fetch(
          `/api/projects/${encodeURIComponent(context.projectSlug)}/task-material`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ...data,
              intentKey,
              ...(sharing ? { confirmShare: true } : {}),
            }),
          },
        );

        if (!response.ok) {
          const failure: { reason?: unknown } = await response.json();

          if (
            response.status === 409 &&
            failure.reason === SCRATCH_SHARE_CONFIRMATION_REQUIRED
          ) {
            setConfirmationRequired(true);

            return;
          }
          setError(
            failure.reason === "discussion_selection_changed"
              ? "changed"
              : failure.reason === "run_write_busy"
                ? "busy"
                : "failed",
          );

          return;
        }
        const result: { number?: number } = await response.json();

        if (!Number.isSafeInteger(result.number)) {
          setError("failed");

          return;
        }
        if (context.scratchVisibility) {
          window.dispatchEvent(
            new Event(PRODUCT_PROJECT_CONVERSATIONS_CHANGED),
          );
        }
        router.push(`/projects/${context.projectSlug}/tasks/${result.number}`);
      } catch {
        setError("failed");
      }
    });
  }

  return (
    <details className="mb-2 rounded-md border border-line bg-paper p-2 text-xs">
      <summary className="cursor-pointer font-semibold">
        {t("sendToTask")}
      </summary>
      <form className="mt-2 grid gap-2" onSubmit={submit}>
        {sharing ? (
          <p
            className="flex gap-2 rounded-md bg-amber-soft p-2 text-ink"
            role={confirmationRequired ? "alert" : undefined}
          >
            <LockClosedIcon aria-hidden="true" className="size-4 shrink-0" />
            {t("handoffPrivatePromoteNotice")}
          </p>
        ) : null}
        <TextField
          label={t("findDestination")}
          maxLength={200}
          size="sm"
          value={query}
          onChange={setQuery}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            if (!searching) search();
          }}
        />
        <Button
          isDisabled={searching}
          size="sm"
          type="button"
          variant="ghost"
          onClick={search}
        >
          {t(searching ? "findingDestinations" : "findTasks")}
        </Button>
        {searchError ? <p role="alert">{t("taskSearchFailed")}</p> : null}
        {!searchError && !searching && matches.length === 0 ? (
          <p role="status">{t("noMatchingTasks")}</p>
        ) : null}
        <SelectField
          label={t("destination")}
          options={[
            { value: "new", label: t("newTask") },
            ...destinations.map(({ id, number, title }) => ({
              value: id,
              label: `#${number} · ${title}`,
            })),
          ]}
          size="sm"
          value={existing || "new"}
          onChange={(key) =>
            setSelectedTask(destinations.find(({ id }) => id === key))
          }
        />
        {!existing ? (
          <>
            <TextField
              required
              label={t("taskTitle")}
              maxLength={200}
              size="sm"
              value={title}
              onChange={setTitle}
            />
            <TextareaField
              label={t("taskDescription")}
              maxLength={10_000}
              size="sm"
              value={description}
              onChange={setDescription}
            />
          </>
        ) : null}
        {selection ? (
          <CheckboxField
            isSelected={discussion}
            onChange={(value) => {
              setDiscussion(value);
              if (!value && error === "changed") setError(null);
            }}
          >
            {t(
              selection.excerpt ? "discussionExcerpt" : "discussionSelection",
              { count: selection.count },
            )}
          </CheckboxField>
        ) : null}
        {selected ? (
          <CheckboxField isSelected={artifact} onChange={setArtifact}>
            {selected.title} · v{selected.number}
          </CheckboxField>
        ) : null}
        {error ? (
          <p role="alert">
            {t(
              error === "changed"
                ? "discussionChanged"
                : error === "busy"
                  ? "handoffBusy"
                  : "handoffFailed",
            )}
          </p>
        ) : null}
        {error === "changed" ? (
          <Button
            isDisabled={busy}
            size="sm"
            type="button"
            variant="ghost"
            onClick={refreshDiscussion}
          >
            {t("refreshDiscussion")}
          </Button>
        ) : null}
        <Button
          className="w-fit rounded bg-ivory px-2 py-1 font-semibold disabled:opacity-50"
          isDisabled={!canSend || busy}
          size="sm"
          type="submit"
          variant="ghost"
        >
          {t(
            busy
              ? "sendingMaterial"
              : sharing
                ? "shareAndSendToTask"
                : "sendToTask",
          )}
        </Button>
      </form>
    </details>
  );
}
