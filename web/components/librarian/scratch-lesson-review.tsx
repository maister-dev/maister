"use client";

import type { ReactElement } from "react";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { createTwoFilesPatch } from "diff";
import { z } from "zod";

import {
  knowledgeClientErrorKey,
  sendKnowledgeRequest,
} from "@/components/brain/knowledge-client";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { TextField, TextareaField } from "@/components/ui/text-field";

type PageChoice = Readonly<{
  id: string;
  label: string;
  revision: number;
}>;
const targetSchema = z.object({
  itemId: z.string(),
  revision: z.number(),
  content: z.string(),
});
const responseSchema = z.object({
  memoryItemId: z.string().optional(),
  status: z.enum(["accepted", "rejected"]),
});
const prefix = "/knowledge/memory/personal";

export function ScratchLessonReview({
  id,
  memory,
  version,
  targetId,
  pages,
}: {
  id: string;
  memory: { title: string; content: string };
  version: number;
  targetId: string | null;
  pages: readonly PageChoice[];
}): ReactElement {
  const t = useTranslations("knowledge");
  const router = useRouter();
  const [title, setTitle] = useState(memory.title);
  const [content, setContent] = useState(memory.content);
  const [selection, setSelection] = useState(targetId ?? "new");
  const [target, setTarget] = useState<
    { key: string; content: string } | { key: string; error: true }
  >();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<z.infer<typeof responseSchema> | null>(
    null,
  );
  const selected = pages.find((page) => page.id === selection);
  const selectedKey = selected && targetKey(selected);
  const base =
    target?.key === selectedKey && target && "content" in target
      ? target.content
      : undefined;
  const loadingTarget =
    selectedKey !== undefined && target?.key !== selectedKey;
  const targetUnavailable =
    selectedKey !== undefined && !loadingTarget && base === undefined;

  useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    const key = targetKey(selected);

    async function load(choice: PageChoice): Promise<void> {
      try {
        const response = await fetch(
          `/api/librarian/memory/${encodeURIComponent(choice.id)}?revision=${choice.revision}`,
          { signal: controller.signal },
        );

        if (!response.ok)
          throw new Error("Personal memory revision unavailable");
        const page = targetSchema.parse(await response.json());

        if (page.itemId !== choice.id || page.revision !== choice.revision)
          throw new Error("Personal memory revision changed");
        if (!controller.signal.aborted)
          setTarget({ key, content: page.content });
      } catch {
        if (!controller.signal.aborted) setTarget({ key, error: true });
      }
    }

    void load(selected);

    return () => controller.abort();
  }, [selected]);

  const diff = createTwoFilesPatch(
    selected?.label ?? "",
    title,
    base ?? "",
    content,
  );

  async function decide(decision: "accept" | "reject"): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const reply = await sendKnowledgeRequest(
        `/api/librarian/cards/${encodeURIComponent(id)}/decide`,
        "POST",
        {
          decision,
          edits: {
            candidateVersion: version,
            title,
            content,
            target: selected
              ? {
                  kind: "personal",
                  id: selected.id,
                  revision: selected.revision,
                }
              : null,
          },
        },
        responseSchema,
      );

      setResult(reply);
      router.refresh();
    } catch (failure) {
      setError(t(knowledgeClientErrorKey(failure)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="grid min-w-0 gap-3">
      {error && (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      )}
      {result ? (
        result.memoryItemId ? (
          <Link
            className="text-sm text-amber underline"
            href={`${prefix}/${encodeURIComponent(result.memoryItemId)}`}
          >
            {t("workspace.openPersonalLesson")}
          </Link>
        ) : (
          <p role="status">{t("workspace.lessonDismissed")}</p>
        )
      ) : (
        <>
          <TextField
            label={t("directEditor.titleLabel")}
            value={title}
            onChange={setTitle}
          />
          <TextareaField
            label={t("directEditor.contentLabel")}
            rows={6}
            value={content}
            onChange={setContent}
          />
          <SelectField
            label={t("workspace.lessonTarget")}
            options={[
              { value: "new", label: t("workspace.addPersonal") },
              ...pages.map((page) => ({ value: page.id, label: page.label })),
            ]}
            value={selection}
            onChange={setSelection}
          />
          {loadingTarget ? (
            <p role="status">{t("workspace.loading")}</p>
          ) : targetUnavailable ? (
            <p className="text-sm text-danger" role="alert">
              {t("errorAccess")}
            </p>
          ) : (
            <pre className="whitespace-pre-wrap break-words border border-line bg-paper p-3 text-xs">
              {diff}
            </pre>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              isDisabled={
                busy ||
                !title.trim() ||
                !content.trim() ||
                (selection !== "new" && (!selected || base === undefined))
              }
              onPress={() => void decide("accept")}
            >
              {t("workspace.publishPersonalLesson")}
            </Button>
            <Button isDisabled={busy} onPress={() => void decide("reject")}>
              {t("workspace.dismissLesson")}
            </Button>
          </div>
        </>
      )}
    </section>
  );
}

function targetKey(page: PageChoice): string {
  return `${page.id}/${page.revision}`;
}
