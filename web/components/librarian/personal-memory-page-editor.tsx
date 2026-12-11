"use client";

import type { FormEvent, ReactElement } from "react";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { pageAuthoringFrontmatter } from "@/lib/knowledge-markdown/page-fields";
import { KnowledgeBodyField } from "@/components/brain/knowledge-body-field";
import {
  WorkspacePageFields,
  workspaceMetadataPatch,
  workspacePageMetadata,
} from "@/components/brain/workspace-page-fields";
import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";

type EditablePersonalPage = Readonly<{
  itemId: string;
  revision: number;
  title: string;
  content: string;
  path: string | null;
  tags: readonly string[];
  frontmatter?: string;
}>;
const kinds = ["preference", "goal", "commitment", "fact"] as const;

export function PersonalMemoryPageEditor({
  page,
  projects = [],
}: {
  page?: EditablePersonalPage;
  projects?: readonly { slug: string; name: string }[];
}): ReactElement {
  const t = useTranslations("knowledge");
  const memory = useTranslations("librarian");
  const router = useRouter();
  const [title, setTitle] = useState(page?.title ?? "");
  const [content, setContent] = useState(page?.content ?? "");
  const [projectSlug, setProjectSlug] = useState("");
  const [kind, setKind] = useState<string>("fact");
  const initial = workspacePageMetadata(
    page && {
      ...page,
      frontmatter: pageAuthoringFrontmatter(page.frontmatter, page.content),
    },
  );
  const [metadata, setMetadata] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [forgetOpen, setForgetOpen] = useState(false);
  const [forgetError, setForgetError] = useState(false);
  const path = page
    ? `/api/librarian/memory/${encodeURIComponent(page.itemId)}`
    : "/api/librarian/memory";
  const root = "/knowledge/memory/personal";

  const changed =
    !page ||
    title.trim() !== page.title ||
    content !== page.content ||
    initial.path !== metadata.path ||
    initial.tags !== metadata.tags ||
    initial.relations.depends_on !== metadata.relations.depends_on ||
    initial.relations.related_to !== metadata.relations.related_to;
  const canSave = !busy && Boolean(title.trim() && content.trim()) && changed;

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!canSave) return;
    setBusy(true);
    setError(false);

    try {
      const fields = {
        ...((!page || title.trim() !== page.title) && { title: title.trim() }),
        ...workspaceMetadataPatch(
          initial,
          metadata,
          pageAuthoringFrontmatter(page?.frontmatter, page?.content, content),
        ),
      };
      const payload = page
        ? {
            ...fields,
            expectedRevision: page.revision,
            ...(content !== page.content && { content }),
          }
        : {
            ...fields,
            content,
            kind,
            scope: projectSlug ? "project" : "general",
            ...(projectSlug && { projectSlug }),
          };
      const response = await fetch(path, {
        method: page ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      if (!response.ok) throw new Error("Personal memory write was refused");
      const result: { itemId?: string } = await response.json();

      if (!result.itemId)
        throw new Error("Personal memory write did not identify a page");
      router.push(`${root}/${encodeURIComponent(result.itemId)}`);
      router.refresh();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  async function forget(): Promise<void> {
    if (!page || busy) return;
    setBusy(true);
    setForgetError(false);

    try {
      const response = await fetch(path, { method: "DELETE" });

      if (!response.ok) throw new Error("Forget was refused");
      setForgetOpen(false);
      router.push(root);
      router.refresh();
    } catch {
      setForgetError(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="rounded-xl border border-line bg-paper p-4">
      <summary className="cursor-pointer text-sm font-semibold">
        {page ? memory("memoryEdit") : t("workspace.addPersonal")}
      </summary>
      <form className="mt-3 space-y-3" onSubmit={(event) => void save(event)}>
        <TextField
          isRequired
          isDisabled={busy}
          label={t("directEditor.titleLabel")}
          maxLength={256}
          name="title"
          value={title}
          onChange={setTitle}
        />
        <KnowledgeBodyField
          isRequired
          isDisabled={busy}
          label={t("directEditor.contentLabel")}
          maxLength={32000}
          name="content"
          pageId={page?.itemId}
          rows={7}
          scope="personal"
          value={content}
          onChange={setContent}
        />
        {!page && (
          <div className="grid gap-3 sm:grid-cols-2">
            <SelectField
              isDisabled={busy}
              label={memory("memoryKind")}
              options={kinds.map((value) => ({
                value,
                label: memory(`memoryKind_${value}`),
              }))}
              value={kind}
              onChange={setKind}
            />
            <SelectField
              isDisabled={busy}
              label={memory("memoryScope")}
              options={[
                { value: "", label: memory("memoryGeneral") },
                ...projects.map((project) => ({
                  value: project.slug,
                  label: project.name,
                })),
              ]}
              value={projectSlug}
              onChange={setProjectSlug}
            />
          </div>
        )}
        <WorkspacePageFields
          disabled={busy}
          value={metadata}
          workspace="personal"
          onChange={setMetadata}
        />
        <div className="flex flex-wrap gap-2">
          <Button isDisabled={!canSave} type="submit" variant="primary">
            {memory("memorySave")}
          </Button>
          {page && (
            <Button
              isDisabled={busy}
              type="button"
              variant="danger"
              onPress={() => {
                setForgetError(false);
                setForgetOpen(true);
              }}
            >
              {memory("memoryForget")}
            </Button>
          )}
        </div>
        {error && (
          <p className="text-sm text-danger" role="alert">
            {t("workspace.saveError")}
          </p>
        )}
      </form>
      {forgetOpen && (
        <ConfirmDialog
          body={memory("memoryForgetConfirmBody")}
          busy={busy}
          cancelLabel={memory("cancel")}
          testId="personal-memory-page-forget"
          title={memory("memoryForget")}
          titleId="personal-memory-page-forget-title"
          onClose={() => setForgetOpen(false)}
        >
          {forgetError && (
            <p className="text-sm text-danger" role="alert">
              {memory("memoryError")}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button
              isDisabled={busy}
              type="button"
              onPress={() => setForgetOpen(false)}
            >
              {memory("cancel")}
            </Button>
            <Button
              isDisabled={busy}
              type="button"
              variant="danger"
              onPress={() => void forget()}
            >
              {memory("memoryForget")}
            </Button>
          </div>
        </ConfirmDialog>
      )}
    </details>
  );
}
