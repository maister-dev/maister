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
  const [existing, setExisting] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [discussion, setDiscussion] = useState(
    Boolean(context.discussion) && !selected,
  );
  const [artifact, setArtifact] = useState(true);
  const [busy, startTransition] = useTransition();
  const [error, setError] = useState(false);
  const intent = useRef<{ key: string; payload: string } | null>(null);
  const canSend =
    Boolean((discussion && context.discussion) || (artifact && selected)) &&
    Boolean(existing || title.trim());

  function submit(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!canSend || busy) return;
    setError(false);
    const data = {
      runId: context.runId,
      ...(discussion && context.discussion
        ? {
            discussion: {
              messageIds: context.discussion.messageIds,
              digest: context.discussion.digest,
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
          setError(true);

          return;
        }
        const result: { number?: number } = await response.json();

        if (!Number.isSafeInteger(result.number)) {
          setError(true);

          return;
        }
        router.push(`/projects/${context.projectSlug}/tasks/${result.number}`);
      } catch {
        setError(true);
      }
    });
  }

  return (
    <details className="mb-2 rounded-md border border-line bg-paper p-2 text-xs">
      <summary className="cursor-pointer font-semibold">
        {t("sendToTask")}
      </summary>
      <form className="mt-2 grid gap-2" onSubmit={submit}>
        <Select
          className="min-w-0"
          selectedKey={existing || "new"}
          variant="secondary"
          onSelectionChange={(key) =>
            setExisting(typeof key === "string" && key !== "new" ? key : "")
          }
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
              {context.tasks.map(({ id, number, title }) => (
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
        {context.discussion ? (
          <Checkbox isSelected={discussion} onChange={setDiscussion}>
            <Checkbox.Control>
              <Checkbox.Indicator />
            </Checkbox.Control>
            <Checkbox.Content>
              {t(
                context.discussion.excerpt
                  ? "discussionExcerpt"
                  : "discussionSelection",
                { count: context.discussion.count },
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
        {error ? <p role="alert">{t("handoffFailed")}</p> : null}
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
