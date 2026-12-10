"use client";

import type { FormEvent, ReactElement } from "react";
import type { UnorganizedItem } from "@/lib/brain/knowledge-unorganized";
import type { KnowledgeSourceSelection } from "@/lib/brain/knowledge-workspace-sources";

import { useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";

import { DirectKnowledgeEditor } from "@/components/brain/direct-knowledge-editor";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";

const kinds = ["knowledge", "repository_section", "run"] as const;

type Kind = (typeof kinds)[number];
type Inventory = { items: UnorganizedItem[]; nextOffset: number | null };

function identity(source: KnowledgeSourceSelection): string {
  return [
    source.kind,
    source.id,
    "revision" in source ? source.revision : "",
  ].join("/");
}

function sourceHref(source: KnowledgeSourceSelection): string | undefined {
  const id = encodeURIComponent(source.id);

  switch (source.kind) {
    case "knowledge":
      return `/knowledge/${id}?revision=${source.revision}`;
    case "run":
      return `/runs/${id}`;
    case "run_result":
      return `/knowledge/results/${id}/${source.revision}`;
    case "repository_section":
      return undefined;
  }
}

function topicPath(title: string, folder: string): string {
  const safe = title
    .replace(/[<>:"\\|?*%#\p{Cc}\p{Cs}/]/gu, " ")
    .trim()
    .slice(0, 100)
    .replace(/^[. ]+|[. ]+$/g, "");

  return `${folder}/${safe ? `${folder} · ${safe}` : folder}`;
}

export function UnorganizedKnowledge({
  projects,
  defaultProjectId,
}: {
  projects: readonly { id: string; label: string }[];
  defaultProjectId?: string;
}): ReactElement {
  const t = useTranslations("knowledge");
  const common = useTranslations("common");
  const [project, setProject] = useState(
    defaultProjectId ?? projects[0]?.id ?? "",
  );
  const [kind, setKind] = useState<Kind>("knowledge");
  const [query, setQuery] = useState("");
  const [applied, setApplied] = useState("");
  const [inventory, setInventory] = useState<Inventory>();
  const [selected, setSelected] = useState<Record<string, UnorganizedItem>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [creating, setCreating] = useState(false);
  const selection = Object.values(selected);

  async function load(
    projectId: string,
    nextKind: Kind,
    q: string,
    offset?: number,
  ): Promise<void> {
    if (!projectId || busy) return;
    setBusy(true);
    setError(false);

    try {
      const response = await fetch(
        `/api/knowledge/unorganized?${new URLSearchParams({
          projectId,
          q,
          kind: nextKind,
          ...(offset !== undefined && { offset: String(offset) }),
        })}`,
      );

      if (!response.ok)
        throw new Error("Unorganized knowledge was unavailable");
      const page: Inventory = await response.json();

      setInventory((previous) => ({
        items:
          offset !== undefined && previous
            ? [...previous.items, ...page.items]
            : page.items,
        nextOffset: page.nextOffset,
      }));
      setApplied(q);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  function search(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    void load(project, kind, query);
  }

  if (!projects.length) return <></>;

  return (
    <details
      className="rounded-xl border border-line bg-paper p-4"
      onToggle={(event) => {
        if (event.currentTarget.open && !inventory && !error)
          void load(project, kind, query);
      }}
    >
      <summary className="cursor-pointer text-sm font-semibold">
        {t("workspace.unorganized")}
      </summary>
      {creating && selection.length ? (
        <div className="mt-3">
          <DirectKnowledgeEditor
            fixedOwner={{ kind: "project", projectId: project }}
            initialPath={topicPath(
              selection[0]!.label,
              t("workspace.topicFolder"),
            )}
            initialTitle={selection[0]!.label}
            sourceSelections={selection.map((item) => item.source)}
            onCancel={() => setCreating(false)}
          />
        </div>
      ) : (
        <div className="mt-3 space-y-3">
          <form className="flex flex-wrap items-end gap-2" onSubmit={search}>
            <SelectField
              isDisabled={busy}
              label={t("owner")}
              options={projects.map(({ id, label }) => ({ value: id, label }))}
              value={project}
              onChange={(id) => {
                setProject(id);
                setSelected({});
                setInventory(undefined);
                void load(id, kind, query);
              }}
            />
            <SelectField
              isDisabled={busy}
              label={t("kind")}
              options={kinds.map((value) => ({
                value,
                label: t(`workspace.inventory.${value}`),
              }))}
              value={kind}
              onChange={(value) => {
                const next = kinds.find((entry) => entry === value);

                if (!next) return;
                setKind(next);
                setInventory(undefined);
                void load(project, next, query);
              }}
            />
            <TextField
              isDisabled={busy}
              label={t("search")}
              maxLength={2000}
              name="q"
              value={query}
              onChange={setQuery}
            />
            <Button
              isDisabled={busy}
              size="sm"
              type="submit"
              variant="secondary"
            >
              {t("search")}
            </Button>
          </form>
          {busy && (
            <p className="text-sm text-mute" role="status">
              {t("workspace.loading")}
            </p>
          )}
          {error && (
            <p className="text-sm text-danger" role="alert">
              {t("errorUnknown")}
            </p>
          )}
          {inventory?.items.length ? (
            <ul className="space-y-2">
              {inventory.items.map((item) => {
                const id = identity(item.source);
                const href = sourceHref(item.source);

                return (
                  <li key={id} className="rounded border border-line p-2">
                    <label className="flex items-center gap-2 text-sm">
                      <input
                        checked={!!selected[id]}
                        disabled={!selected[id] && selection.length >= 64}
                        type="checkbox"
                        onChange={() =>
                          setSelected((previous) => {
                            const next = { ...previous };

                            if (next[id]) delete next[id];
                            else next[id] = item;

                            return next;
                          })
                        }
                      />
                      {item.label}
                    </label>
                    <details className="ml-5 mt-1">
                      <summary className="cursor-pointer text-xs">
                        {t("workspace.inspect")}
                      </summary>
                      {item.excerpt && (
                        <p className="my-1 max-h-56 overflow-auto whitespace-pre-wrap break-words text-xs">
                          {item.excerpt}
                        </p>
                      )}
                      {href && (
                        <Link
                          className="text-xs underline"
                          href={href}
                          rel="noopener"
                          target="_blank"
                        >
                          {t("workspace.openSource")}
                        </Link>
                      )}
                    </details>
                  </li>
                );
              })}
            </ul>
          ) : (
            inventory && (
              <p className="text-sm text-mute" role="status">
                {t("empty")}
              </p>
            )
          )}
          {inventory?.nextOffset != null && (
            <Button
              isDisabled={busy}
              size="sm"
              type="button"
              onPress={() =>
                void load(project, kind, applied, inventory.nextOffset!)
              }
            >
              {common("nextPage")}
            </Button>
          )}
          {selection.length > 0 && (
            <div className="space-y-2">
              <ul className="flex flex-wrap gap-2">
                {selection.map((item) => (
                  <li key={identity(item.source)}>
                    <Button
                      aria-label={t("workspace.removeSelection", {
                        title: item.label,
                      })}
                      size="sm"
                      type="button"
                      variant="secondary"
                      onPress={() =>
                        setSelected((previous) => {
                          const next = { ...previous };

                          delete next[identity(item.source)];

                          return next;
                        })
                      }
                    >
                      {item.label} ×
                    </Button>
                  </li>
                ))}
              </ul>
              <Button
                size="sm"
                type="button"
                variant="primary"
                onPress={() => setCreating(true)}
              >
                {t("workspace.createTopic")}
              </Button>
            </div>
          )}
        </div>
      )}
    </details>
  );
}
