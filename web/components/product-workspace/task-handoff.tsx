"use client";

import type { ReactElement } from "react";
import type { ProductArtifactLink } from "@/lib/product-workspace/artifact-read";

import {
  Button,
  Checkbox,
  Input,
  Label,
  ListBox,
  Select,
  TextArea,
} from "@heroui/react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

import {
  refreshHandoffDiscussion,
  searchHandoffTasks,
} from "@/app/(app)/product/task-handoff-actions";

export interface HandoffContext {
  projectSlug: string;
  runId: string;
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
            body: JSON.stringify({ ...data, intentKey }),
          },
        );

        if (!response.ok) {
          const failure: { reason?: unknown } = await response.json();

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
        <label className="grid gap-1">
          {t("findDestination")}
          <Input
            maxLength={200}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              if (!searching) search();
            }}
          />
        </label>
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
        <Select
          className="min-w-0"
          selectedKey={existing || "new"}
          variant="secondary"
          onSelectionChange={(key) => {
            setSelectedTask(destinations.find(({ id }) => id === key));
          }}
        >
          <Label>{t("destination")}</Label>
          <Select.Trigger className="min-w-0">
            <Select.Value />
            <Select.Indicator />
          </Select.Trigger>
          <Select.Popover>
            <ListBox>
              <ListBox.Item id="new" textValue={t("newTask")}>
                {t("newTask")}
              </ListBox.Item>
              {destinations.map(({ id, number, title }) => (
                <ListBox.Item
                  key={id}
                  id={id}
                  textValue={`#${number} · ${title}`}
                >
                  #{number} · {title}
                </ListBox.Item>
              ))}
            </ListBox>
          </Select.Popover>
        </Select>
        {!existing ? (
          <>
            <label className="grid gap-1">
              {t("taskTitle")}
              <Input
                required
                maxLength={200}
                value={title}
                onChange={(event) => setTitle(event.target.value)}
              />
            </label>
            <label className="grid gap-1">
              {t("taskDescription")}
              <TextArea
                maxLength={10_000}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
            </label>
          </>
        ) : null}
        {selection ? (
          <Checkbox
            isSelected={discussion}
            onChange={(value) => {
              setDiscussion(value);
              if (!value && error === "changed") setError(null);
            }}
          >
            <Checkbox.Control>
              <Checkbox.Indicator />
            </Checkbox.Control>
            <Checkbox.Content>
              {t(
                selection.excerpt ? "discussionExcerpt" : "discussionSelection",
                { count: selection.count },
              )}
            </Checkbox.Content>
          </Checkbox>
        ) : null}
        {selected ? (
          <Checkbox isSelected={artifact} onChange={setArtifact}>
            <Checkbox.Control>
              <Checkbox.Indicator />
            </Checkbox.Control>
            <Checkbox.Content>
              {selected.title} · v{selected.number}
            </Checkbox.Content>
          </Checkbox>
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
          {t(busy ? "sendingMaterial" : "sendToTask")}
        </Button>
      </form>
    </details>
  );
}
