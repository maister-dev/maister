"use client";

import type { Dispatch, ReactElement, ReactNode, SetStateAction } from "react";
import type { UnorganizedItem } from "@/lib/brain/knowledge-unorganized";
import type { KnowledgeSourceSelection } from "@/lib/brain/knowledge-workspace-sources";

import { useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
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

export type WorkspaceSourceSelection = Readonly<
  Record<string, UnorganizedItem>
>;

export function WorkspaceSourcePicker({
  title,
  projectId,
  projects = [],
  onProjectChange,
  selected,
  onSelectionChange,
  recordId,
  isDisabled = false,
  alternateContent,
  selectionAction,
}: {
  title: string;
  projectId: string;
  projects?: readonly { id: string; label: string }[];
  onProjectChange?: (id: string) => void;
  selected: WorkspaceSourceSelection;
  onSelectionChange: Dispatch<SetStateAction<WorkspaceSourceSelection>>;
  recordId?: string;
  isDisabled?: boolean;
  alternateContent?: ReactNode;
  selectionAction?: ReactNode;
}): ReactElement {
  const t = useTranslations("knowledge");
  const common = useTranslations("common");
  const [kind, setKind] = useState<Kind>("knowledge");
  const [query, setQuery] = useState("");
  const [applied, setApplied] = useState("");
  const [inventory, setInventory] = useState<Inventory>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const selection = Object.values(selected);
  const visibleItems = (inventory?.items ?? []).filter(
    ({ source }) => source.kind !== "knowledge" || source.id !== recordId,
  );

  async function load(
    projectId: string,
    nextKind: Kind,
    q: string,
    offset?: number,
  ): Promise<void> {
    if (!projectId || isDisabled || busy) return;
    setBusy(true);
    setError(false);

    try {
      const response = await fetch(
        `/api/knowledge/unorganized?${new URLSearchParams({
          projectId,
          q,
          kind: nextKind,
          ...(recordId && { includeOrganized: "true" }),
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

  return (
    <details
      className="rounded-xl border border-line bg-paper p-4"
      onToggle={(event) => {
        if (event.currentTarget.open && !inventory && !error)
          void load(projectId, kind, query);
      }}
    >
      <summary className="cursor-pointer text-sm font-semibold">
        {title}
      </summary>
      {alternateContent ?? (
        <div className="mt-3 space-y-3">
          <div
            aria-label={title}
            className="flex flex-wrap items-end gap-2"
            role="search"
          >
            {onProjectChange && (
              <SelectField
                isDisabled={isDisabled || busy}
                label={t("owner")}
                options={projects.map(({ id, label }) => ({
                  value: id,
                  label,
                }))}
                value={projectId}
                onChange={(id) => {
                  onProjectChange?.(id);
                  onSelectionChange({});
                  setInventory(undefined);
                  void load(id, kind, query);
                }}
              />
            )}
            <SelectField
              isDisabled={isDisabled || busy}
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
                void load(projectId, next, query);
              }}
            />
            <TextField
              isDisabled={isDisabled || busy}
              label={t("search")}
              maxLength={2000}
              name="q"
              value={query}
              onChange={setQuery}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing)
                  return;
                event.preventDefault();
                void load(projectId, kind, query);
              }}
            />
            <Button
              isDisabled={isDisabled || busy}
              size="sm"
              type="button"
              variant="secondary"
              onPress={() => void load(projectId, kind, query)}
            >
              {t("search")}
            </Button>
          </div>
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
          {visibleItems.length ? (
            <ul className="space-y-2">
              {visibleItems.map((item) => {
                const id = identity(item.source);
                const href = sourceHref(item.source);
                const currentSelection = selected[id]?.source;
                const isSelected =
                  currentSelection !== undefined &&
                  (item.source.kind !== "repository_section" ||
                    (currentSelection.kind === "repository_section" &&
                      currentSelection.snapshotDigest ===
                        item.source.snapshotDigest));

                return (
                  <li key={id} className="rounded border border-line p-2">
                    <CheckboxField
                      isDisabled={
                        isDisabled ||
                        busy ||
                        (!selected[id] && selection.length >= 64)
                      }
                      isSelected={isSelected}
                      onChange={(checked) =>
                        onSelectionChange((previous) => {
                          const next = { ...previous };

                          if (checked) next[id] = item;
                          else delete next[id];

                          return next;
                        })
                      }
                    >
                      {item.label}
                    </CheckboxField>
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
              isDisabled={isDisabled || busy}
              size="sm"
              type="button"
              onPress={() =>
                void load(projectId, kind, applied, inventory.nextOffset!)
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
                      isDisabled={isDisabled}
                      size="sm"
                      type="button"
                      variant="secondary"
                      onPress={() =>
                        onSelectionChange((previous) => {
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
              {selectionAction}
            </div>
          )}
        </div>
      )}
    </details>
  );
}
