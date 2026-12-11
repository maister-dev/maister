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
import { isMaisterError } from "@/lib/errors-core";

type PageChoice = Readonly<{
  id: string;
  label: string;
  revision: number;
}>;
type TargetRequest = Readonly<{ id: string; revision?: number }>;
const targetSchema = z.object({
  itemId: z.string(),
  revision: z.number(),
  title: z.string(),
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
  const [refreshTarget, setRefreshTarget] = useState<TargetRequest>();
  const [target, setTarget] = useState<
    | { request: TargetRequest; page: z.infer<typeof targetSchema> }
    | { request: TargetRequest; error: true }
  >();
  const [staleTarget, setStaleTarget] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<z.infer<typeof responseSchema> | null>(
    null,
  );
  const selected = pages.find((page) => page.id === selection);
  const request = refreshTarget?.id === selection ? refreshTarget : selected;
  const base =
    target?.request === request && target && "page" in target
      ? target.page
      : undefined;
  const loadingTarget = request !== undefined && target?.request !== request;
  const targetUnavailable =
    request !== undefined && !loadingTarget && base === undefined;

  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();

    async function load(choice: TargetRequest): Promise<void> {
      try {
        const response = await fetch(
          `/api/librarian/memory/${encodeURIComponent(choice.id)}${choice.revision === undefined ? "" : `?revision=${choice.revision}`}`,
          { signal: controller.signal },
        );

        if (!response.ok)
          throw new Error("Personal memory revision unavailable");
        const page = targetSchema.parse(await response.json());

        if (
          page.itemId !== choice.id ||
          (choice.revision !== undefined && page.revision !== choice.revision)
        )
          throw new Error("Personal memory revision changed");
        if (!controller.signal.aborted) {
          setTarget({ request: choice, page });
          if (choice.revision === undefined) setStaleTarget(false);
        }
      } catch {
        if (!controller.signal.aborted)
          setTarget({ request: choice, error: true });
      }
    }

    void load(request);

    return () => controller.abort();
  }, [request]);

  const diff = createTwoFilesPatch(
    base?.title ?? "",
    title,
    base?.content ?? "",
    content,
  );

  async function decide(decision: "accept" | "reject"): Promise<void> {
    if (
      busy ||
      (decision === "accept" && selection !== "new" && (!base || staleTarget))
    )
      return;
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
            ...(decision === "accept" && {
              title,
              content,
              target: base
                ? { kind: "personal", id: base.itemId, revision: base.revision }
                : null,
            }),
          },
        },
        responseSchema,
      );

      setResult(reply);
      router.refresh();
    } catch (failure) {
      if (
        decision === "accept" &&
        selected &&
        isMaisterError(failure) &&
        failure.details?.reason === "stale_lesson_preview"
      ) {
        setStaleTarget(true);
        setError(t("workspace.personalLessonTargetChanged"));
      } else {
        setError(t(knowledgeClientErrorKey(failure)));
      }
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
            onChange={(id) => {
              setSelection(id);
              setRefreshTarget(undefined);
              setStaleTarget(false);
              setError(null);
            }}
          />
          {selected && (
            <div className="flex flex-wrap items-center gap-2">
              {base && (
                <p className="text-xs text-mute">
                  {t("workspace.personalLessonBaseRevision", {
                    revision: base.revision,
                  })}
                </p>
              )}
              <Button
                isDisabled={busy || loadingTarget}
                size="sm"
                onPress={() => {
                  setError(null);
                  setRefreshTarget({ id: selected.id });
                }}
              >
                {t("workspace.reloadPersonalLessonTarget")}
              </Button>
            </div>
          )}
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
                staleTarget ||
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
