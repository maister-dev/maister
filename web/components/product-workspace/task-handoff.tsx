"use client";

import type { ReactElement } from "react";
import type { ProductArtifactLink } from "@/lib/product-workspace/artifact-read";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

export interface HandoffContext {
  projectSlug: string;
  runId: string;
  discussion: { messageIds: string[]; digest: string; count: number } | null;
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
        : { kind: "create", title: title.trim() },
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
        <label className="grid gap-1">
          {t("destination")}
          <select
            className="min-w-0 rounded border border-line bg-paper px-2 py-1"
            value={existing}
            onChange={(event) => setExisting(event.target.value)}
          >
            <option value="">{t("newTask")}</option>
            {context.tasks.map((task) => (
              <option key={task.id} value={task.id}>
                #{task.number} · {task.title}
              </option>
            ))}
          </select>
        </label>
        {!existing ? (
          <label className="grid gap-1">
            {t("taskTitle")}
            <input
              required
              maxLength={200}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              className="rounded border border-line bg-paper px-2 py-1"
            />
          </label>
        ) : null}
        {context.discussion ? (
          <label className="flex gap-1">
            <input
              type="checkbox"
              checked={discussion}
              onChange={(event) => setDiscussion(event.target.checked)}
            />
            {t("discussionSelection", { count: context.discussion.count })}
          </label>
        ) : null}
        {selected ? (
          <label className="flex gap-1">
            <input
              type="checkbox"
              checked={artifact}
              onChange={(event) => setArtifact(event.target.checked)}
            />
            {selected.title} · v{selected.number}
          </label>
        ) : null}
        {error ? <p role="alert">{t("handoffFailed")}</p> : null}
        <button
          type="submit"
          disabled={!canSend || busy}
          className="w-fit rounded bg-ivory px-2 py-1 font-semibold disabled:opacity-50"
        >
          {t(busy ? "sendingMaterial" : "sendToTask")}
        </button>
      </form>
    </details>
  );
}
