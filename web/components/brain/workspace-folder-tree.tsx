"use client";

import type { ReactElement } from "react";
import type { WorkspaceReference } from "./workspace-note-body";
import type { FileTreeEntry } from "@/components/workbench/file-tree";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { WorkspaceSnapshot } from "./workspace-snapshot";

import { FileTreeList } from "@/components/workbench/file-tree";
import { Button } from "@/components/ui/button";

export type WorkspaceFolderPage = Readonly<{
  folders: readonly { path: string; label: string }[];
  items: readonly WorkspaceReference[];
  nextCursor: string | null;
}>;

type LoadedFolder = WorkspaceFolderPage &
  Readonly<{ loading?: boolean; error?: boolean }>;
const emptyFolder = { folders: [], items: [], nextCursor: null };

function treeRows(
  folder: LoadedFolder,
  parent: string,
  links: Map<string, WorkspaceReference>,
): FileTreeEntry[] {
  const counts = new Map<string, number>(
    folder.folders.map((child) => [child.label, 1]),
  );
  const directories: FileTreeEntry[] = folder.folders.map((child) => ({
    name: child.label,
    type: "dir",
  }));
  const pages = folder.items.map((page): FileTreeEntry => {
    const label = page.label.replaceAll("/", "∕");
    const ordinal = counts.get(label) ?? 0;
    let name = ordinal > 0 ? `${label} (${ordinal + 1})` : label;

    while (counts.has(name) && name !== label) name += "·";
    counts.set(label, ordinal + 1);
    counts.set(name, counts.get(name) ?? 1);
    links.set(parent ? `${parent}/${name}` : name, page);

    return { name, type: "file" };
  });

  return [...directories, ...pages];
}

export function WorkspaceFolderTree({
  endpoint,
  root,
  noteRoot,
  snapshotProject,
}: {
  endpoint: string;
  root: WorkspaceFolderPage;
  noteRoot: string;
  snapshotProject?: { id: string; canImport: boolean };
}): ReactElement {
  const t = useTranslations("knowledge");
  const common = useTranslations("common");
  const router = useRouter();
  const [pages, setPages] = useState<Record<string, LoadedFolder>>({
    "": root,
  });
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const links = new Map<string, WorkspaceReference>();
  const entries = Object.fromEntries(
    Object.entries(pages).map(([path, folder]) => [
      path,
      treeRows(folder, path, links),
    ]),
  );

  async function loadFolder(path: string, cursor?: string): Promise<void> {
    if (pages[path]?.loading) return;
    setPages((previous) => ({
      ...previous,
      [path]: {
        ...(previous[path] ?? emptyFolder),
        loading: true,
        error: false,
      },
    }));
    try {
      const url = new URL(endpoint, window.location.origin);

      if (path) url.searchParams.set("path", path);
      if (cursor) url.searchParams.set("cursor", cursor);
      const response = await fetch(url);

      if (!response.ok) throw new Error("Folder query was refused");
      const incoming = (await response.json()) as WorkspaceFolderPage;

      setPages((previous) => ({
        ...previous,
        [path]:
          cursor && previous[path]
            ? {
                folders: [...previous[path].folders, ...incoming.folders],
                items: [...previous[path].items, ...incoming.items],
                nextCursor: incoming.nextCursor,
              }
            : incoming,
      }));
    } catch {
      setPages((previous) => ({
        ...previous,
        [path]: { ...previous[path]!, loading: false, error: true },
      }));
    }
  }

  function activate(entry: FileTreeEntry, path: string): void {
    if (entry.type === "dir") {
      setExpanded((previous) => ({ ...previous, [path]: !previous[path] }));
      if (!pages[path]) void loadFolder(path);

      return;
    }
    const reference = links.get(path);

    if (reference)
      router.push(`${noteRoot}/${encodeURIComponent(reference.id)}`);
  }

  return (
    <div className="rounded-xl border border-line bg-paper p-3">
      <h2 className="mb-2 px-2 text-sm font-semibold">
        {t("workspace.folders")}
      </h2>
      {entries[""]!.length ? (
        <FileTreeList
          childrenByDir={entries}
          entries={entries[""]!}
          expandedDirs={expanded}
          treeLabel={t("workspace.folders")}
          onActivateEntry={activate}
        />
      ) : (
        <p className="px-2 text-sm text-mute">{t("empty")}</p>
      )}
      {Object.entries(pages).map(
        ([path, page]) =>
          (!path || expanded[path]) && (
            <div key={path}>
              {page.loading && (
                <p className="px-2 text-xs text-mute" role="status">
                  {t("workspace.loading")}
                </p>
              )}
              {page.error && (
                <p className="px-2 text-xs" role="status">
                  {t("errorUnknown")}
                </p>
              )}
              {(page.nextCursor || page.error) && (
                <Button
                  isDisabled={page.loading}
                  size="sm"
                  variant="secondary"
                  onPress={() =>
                    void loadFolder(path, page.nextCursor ?? undefined)
                  }
                >
                  {page.error ? common("retry") : common("nextPage")}
                  {path && ` · ${path}`}
                </Button>
              )}
            </div>
          ),
      )}
      {snapshotProject && (
        <WorkspaceSnapshot
          canImport={snapshotProject.canImport}
          folders={Object.values(pages).flatMap((page) => page.folders)}
          items={Object.values(pages).flatMap((page) => page.items)}
          projectId={snapshotProject.id}
        />
      )}
    </div>
  );
}
