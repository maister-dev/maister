"use client";

import type { ReactElement, KeyboardEvent } from "react";
import type { MemoryAuthoringGuide } from "@/lib/memory-authoring/settings";

import { useState } from "react";
import { useTranslations } from "next-intl";

import { MarkdownBody } from "@/components/social/markdown-body";
import { Button } from "@/components/ui/button";
import { TextField, TextareaField } from "@/components/ui/text-field";
import {
  parseKnowledgeMarkdown,
  updateKnowledgeMetadata,
} from "@/lib/knowledge-markdown/codec";

const properties = ["depends_on", "related_to"] as const;

type WorkspaceRelations = Record<(typeof properties)[number], string>;
export type WorkspacePageMetadata = Readonly<{
  path: string;
  tags: string;
  relations: WorkspaceRelations;
}>;

export function workspaceTagValues(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(",")
        .map((tag) => tag.trim().replace(/^#/, ""))
        .filter(Boolean),
    ),
  ];
}

export function workspacePageMetadata(page?: {
  path?: string | null;
  tags?: readonly string[];
  frontmatter?: string;
}): WorkspacePageMetadata {
  const relations: WorkspaceRelations = { depends_on: "", related_to: "" };

  if (page?.frontmatter) {
    const parsed = parseKnowledgeMarkdown(`---\n${page.frontmatter}\n---\n`);

    for (const property of properties) {
      relations[property] = parsed.relations
        .filter((relation) => relation.property === property)
        .map(
          (relation) =>
            relation.target + (relation.label ? `|${relation.label}` : ""),
        )
        .join("\n");
    }
  }

  return {
    path: page?.path ?? "",
    tags: page?.tags?.join(", ") ?? "",
    relations,
  };
}

export function workspaceMetadataPatch(
  initial: WorkspacePageMetadata,
  edited: WorkspacePageMetadata,
  frontmatter?: string,
) {
  const relationPatch = Object.fromEntries(
    properties
      .filter(
        (property) =>
          initial.relations[property] !== edited.relations[property],
      )
      .map((property) => [
        property,
        edited.relations[property]
          .split("\n")
          .map((target) => target.trim())
          .filter(Boolean)
          .map((target) => `[[${target}]]`),
      ]),
  );
  const updated =
    Object.keys(relationPatch).length > 0
      ? parseKnowledgeMarkdown(
          updateKnowledgeMetadata(
            frontmatter ? `---\n${frontmatter}\n---\n` : "",
            relationPatch,
          ),
        ).frontmatter
      : undefined;

  return {
    ...(initial.path !== edited.path && { path: edited.path.trim() || null }),
    ...(initial.tags !== edited.tags && {
      tags: workspaceTagValues(edited.tags),
    }),
    ...(updated !== undefined && { frontmatter: updated }),
  };
}

type AuthoringWorkspace = Readonly<{ projectId: string }> | "personal";

function AuthoringGuide({
  workspace,
}: {
  workspace?: AuthoringWorkspace;
}): ReactElement {
  const t = useTranslations("knowledge");
  const [guide, setGuide] = useState<MemoryAuthoringGuide>();
  const [language, setLanguage] = useState<"en" | "ru">();
  const [state, setState] = useState<"loading" | "error">();

  async function load(): Promise<void> {
    setState("loading");
    try {
      const scope = workspace === "personal" ? { workspace } : workspace;
      const query = new URLSearchParams(scope);
      const response = await fetch(`/api/knowledge/authoring-guide?${query}`);

      if (!response.ok) throw new Error("Authoring guide was unavailable");
      setGuide((await response.json()) as MemoryAuthoringGuide);
      const current = response.headers.get("x-maister-knowledge-language");

      if (current === "en" || current === "ru") setLanguage(current);
      setState(undefined);
    } catch {
      setState("error");
    }
  }

  return (
    <details
      onToggle={(event) => {
        if (event.currentTarget.open && state !== "loading") void load();
      }}
    >
      <summary className="cursor-pointer text-sm font-medium text-ink">
        {t("workspace.authoringGuide")}
      </summary>
      {state === "loading" ? (
        <div role="status">{t("workspace.loading")}</div>
      ) : state === "error" ? (
        <div role="status">
          <Button type="button" onPress={() => void load()}>
            {t("workspace.reloadGuide")}
          </Button>
        </div>
      ) : guide ? (
        <div className="mt-2 rounded-lg border border-line p-3">
          {language && (
            <p className="text-sm" data-testid="knowledge-authoring-language">
              {t("workspace.authoringLanguage", {
                language: t(`workspace.language.${language}`),
              })}
            </p>
          )}
          <code className="break-all text-xs">{guide.revision}</code>
          <MarkdownBody
            text={
              guide.source === "builtin"
                ? parseKnowledgeMarkdown(guide.text).body
                : guide.text
            }
          />
        </div>
      ) : null}
    </details>
  );
}

export function WorkspacePageFields({
  value,
  disabled,
  onChange,
  workspace,
}: {
  value: WorkspacePageMetadata;
  disabled: boolean;
  onChange: (value: WorkspacePageMetadata) => void;
  workspace?: AuthoringWorkspace;
}): ReactElement {
  const t = useTranslations("knowledge");
  const tags = workspaceTagValues(value.tags);

  function normalizeTags(event: KeyboardEvent<HTMLElement>): void {
    if (event.key !== "Enter") return;
    event.preventDefault();
    onChange({ ...value, tags: tags.join(", ") });
  }

  return (
    <>
      <TextField
        isDisabled={disabled}
        label={t("workspace.path")}
        maxLength={512}
        name="path"
        placeholder={t("workspace.pathHint")}
        value={value.path}
        onChange={(path) => onChange({ ...value, path })}
      />
      <div className="space-y-2">
        <TextField
          font="mono"
          isDisabled={disabled}
          label={t("directEditor.tagsLabel")}
          name="tags"
          placeholder={t("directEditor.tagsPlaceholder")}
          value={value.tags}
          onChange={(raw) => onChange({ ...value, tags: raw })}
          onKeyDown={normalizeTags}
        />
        {tags.length > 0 && (
          <ul className="flex flex-wrap gap-1.5">
            {tags.map((tag) => (
              <li key={tag}>
                <Button
                  aria-label={t("workspace.removeTag", { tag })}
                  isDisabled={disabled}
                  size="sm"
                  type="button"
                  variant="secondary"
                  onPress={() =>
                    onChange({
                      ...value,
                      tags: tags.filter((item) => item !== tag).join(", "),
                    })
                  }
                >
                  #{tag} ×
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <details>
        <summary className="cursor-pointer text-sm font-medium text-ink">
          {t("workspace.relations")}
        </summary>
        <div className="mt-2 grid gap-3 sm:grid-cols-2">
          {properties.map((property) => (
            <TextareaField
              key={property}
              disabled={disabled}
              label={t(`workspace.relation.${property}`)}
              name={property}
              placeholder={t("workspace.pathHint")}
              rows={2}
              value={value.relations[property]}
              onChange={(next) =>
                onChange({
                  ...value,
                  relations: { ...value.relations, [property]: next },
                })
              }
            />
          ))}
        </div>
      </details>
      <AuthoringGuide
        key={typeof workspace === "object" ? workspace.projectId : workspace}
        workspace={workspace}
      />
    </>
  );
}
