"use client";

import type { ReactElement } from "react";

import { useCallback, useEffect, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";

import { Button } from "@/components/ui/button";
import { buildRunFileHref } from "@/lib/runs/run-query-state";

export type FileTreeEntry = { name: string; type: "file" | "dir" };

export interface FileTreeLabels {
  empty: string;
  loadError: string;
  treeLabel?: string;
  retry?: string;
}

function DirIcon(): ReactElement {
  return (
    <svg
      aria-hidden="true"
      className="shrink-0 text-mute"
      fill="none"
      height="13"
      viewBox="0 0 16 16"
      width="13"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        d="M1.5 4a1 1 0 0 1 1-1h3.2l1.4 1.4h5.4a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1V4Z"
        stroke="currentColor"
        strokeWidth="1.2"
      />
    </svg>
  );
}

function FileIcon(): ReactElement {
  return (
    <svg
      aria-hidden="true"
      className="shrink-0 text-mute"
      fill="none"
      height="13"
      viewBox="0 0 16 16"
      width="13"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        d="M4 1.5h5l3 3V14a.5.5 0 0 1-.5.5h-7A.5.5 0 0 1 4 14V2a.5.5 0 0 1 .5-.5Z"
        stroke="currentColor"
        strokeWidth="1.2"
      />
      <path d="M9 1.5v3.5h3" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  );
}

export interface FileTreeEntryRowProps {
  entry: FileTreeEntry;
  depth?: number;
  expanded?: boolean;
  selected?: boolean;
  onActivate?: () => void;
}

export function FileTreeEntryRow({
  entry,
  depth = 0,
  expanded = false,
  selected = false,
  onActivate,
}: FileTreeEntryRowProps): ReactElement {
  const isDir = entry.type === "dir";

  return (
    <button
      aria-expanded={isDir ? expanded : undefined}
      aria-selected={selected}
      className="flex w-full items-center gap-1.5 rounded-[6px] px-2 py-1 text-left font-mono text-[11px] text-ink-2 hover:bg-ivory"
      data-entry-type={entry.type}
      data-testid="file-tree-entry"
      role="treeitem"
      style={{ paddingLeft: `${8 + depth * 14}px` }}
      type="button"
      onClick={onActivate}
    >
      {isDir ? <DirIcon /> : <FileIcon />}
      <span className="truncate">{entry.name}</span>
    </button>
  );
}

export interface FileTreeListProps {
  entries: FileTreeEntry[];
  depth?: number;
  expandedDirs?: Record<string, boolean>;
  parentPath?: string;
  childrenByDir?: Record<string, FileTreeEntry[] | undefined>;
  dirErrors?: Record<string, boolean>;
  loadingDirs?: Record<string, boolean>;
  loadErrorLabel?: string;
  retryLabel?: string;
  selectedPath?: string | null;
  treeLabel?: string;
  onActivateEntry?: (entry: FileTreeEntry, fullPath: string) => void;
  onRetryDir?: (fullPath: string) => void;
}

export function FileTreeList({
  entries,
  depth = 0,
  expandedDirs = {},
  parentPath = "",
  childrenByDir = {},
  dirErrors = {},
  loadingDirs = {},
  loadErrorLabel,
  retryLabel,
  selectedPath = null,
  treeLabel,
  onActivateEntry,
  onRetryDir,
}: FileTreeListProps): ReactElement {
  return (
    <ul
      aria-label={depth === 0 ? treeLabel : undefined}
      className="m-0 flex list-none flex-col p-0"
      role={depth === 0 ? "tree" : "group"}
    >
      {entries.map((entry) => {
        const fullPath = parentPath
          ? `${parentPath}/${entry.name}`
          : entry.name;
        const isDir = entry.type === "dir";
        const expanded = isDir ? Boolean(expandedDirs[fullPath]) : false;
        const nested = isDir ? childrenByDir[fullPath] : undefined;
        const dirError = isDir ? Boolean(dirErrors[fullPath]) : false;
        const dirLoading = isDir ? Boolean(loadingDirs[fullPath]) : false;

        return (
          <li key={fullPath} role="none">
            <FileTreeEntryRow
              depth={depth}
              entry={entry}
              expanded={expanded}
              selected={!isDir && fullPath === selectedPath}
              onActivate={() => onActivateEntry?.(entry, fullPath)}
            />
            {isDir && dirError ? (
              <div
                className="flex flex-wrap items-center gap-2 py-1 font-mono text-[11px] text-rust"
                data-testid="file-tree-dir-error"
                role="alert"
                style={{ paddingLeft: `${22 + depth * 14}px` }}
              >
                <span>{loadErrorLabel}</span>
                {retryLabel && onRetryDir ? (
                  <Button
                    disabled={dirLoading}
                    size="sm"
                    type="button"
                    variant="secondary"
                    onClick={() => onRetryDir(fullPath)}
                  >
                    {retryLabel}
                  </Button>
                ) : null}
              </div>
            ) : null}
            {isDir && expanded && nested ? (
              <FileTreeList
                childrenByDir={childrenByDir}
                depth={depth + 1}
                dirErrors={dirErrors}
                entries={nested}
                expandedDirs={expandedDirs}
                loadErrorLabel={loadErrorLabel}
                loadingDirs={loadingDirs}
                parentPath={fullPath}
                retryLabel={retryLabel}
                selectedPath={selectedPath}
                onActivateEntry={onActivateEntry}
                onRetryDir={onRetryDir}
              />
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

export interface FileTreeProps {
  filesApiBase: string;
  labels: FileTreeLabels;
  gitRef?: string;
  gitCommit?: string;
}

async function fetchEntries(
  filesApiBase: string,
  dir: string,
  gitRef?: string,
  gitCommit?: string,
  signal?: AbortSignal,
): Promise<FileTreeEntry[] | null> {
  const query = new URLSearchParams({ path: dir });

  if (gitRef) query.set("ref", gitRef);
  if (gitCommit) query.set("commit", gitCommit);

  const res = await fetch(`${filesApiBase}?${query.toString()}`, { signal });

  if (!res.ok) return null;

  const body = (await res.json()) as { entries: FileTreeEntry[] };

  return body.entries;
}

export default function FileTree({
  filesApiBase,
  labels,
  gitRef,
  gitCommit,
}: FileTreeProps): ReactElement {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const selectedPath = searchParams.get("file");

  const [rootEntries, setRootEntries] = useState<FileTreeEntry[] | null>(null);
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [childrenByDir, setChildrenByDir] = useState<
    Record<string, FileTreeEntry[] | undefined>
  >({});
  const [dirErrors, setDirErrors] = useState<Record<string, boolean>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [loadingRoot, setLoadingRoot] = useState(true);
  const [attempt, retry] = useState(0);
  const [rootError, setRootError] = useState(false);
  const generationRef = useRef(0);
  const subdirControllersRef = useRef<Map<string, AbortController>>(new Map());
  const inFlightDirs = useRef<Set<string>>(new Set());

  const abortAllSubdirs = useCallback(() => {
    for (const controller of subdirControllersRef.current.values()) {
      controller.abort();
    }
    subdirControllersRef.current.clear();
    inFlightDirs.current.clear();
  }, []);

  // Reset cached subdirectory state whenever the source identity changes.
  useEffect(() => {
    generationRef.current += 1;
    abortAllSubdirs();
    setRootEntries(null);
    setExpandedDirs({});
    setChildrenByDir({});
    setDirErrors({});
    setLoadingDirs({});
    setRootError(false);

    return () => {
      generationRef.current += 1;
      abortAllSubdirs();
    };
  }, [filesApiBase, gitRef, gitCommit, abortAllSubdirs]);

  useEffect(() => {
    const controller = new AbortController();
    const generation = generationRef.current;

    setLoadingRoot(true);
    async function loadRoot(): Promise<void> {
      const entries = await fetchEntries(
        filesApiBase,
        "",
        gitRef,
        gitCommit,
        controller.signal,
      ).catch(() => null);

      if (controller.signal.aborted || generationRef.current !== generation) {
        return;
      }
      setLoadingRoot(false);
      // A null result is a fetch/auth/precondition failure — surface it as an
      // error, never as an empty repo (which would mask a 403/404/network fault).
      if (entries === null) setRootError(true);
      else {
        setRootEntries(entries);
        setRootError(false);
      }
    }

    void loadRoot();

    return () => {
      controller.abort();
    };
  }, [filesApiBase, gitRef, gitCommit, attempt]);

  const loadSubdir = useCallback(
    (fullPath: string) => {
      if (inFlightDirs.current.has(fullPath)) return;
      const generation = generationRef.current;
      const controller = new AbortController();

      subdirControllersRef.current.set(fullPath, controller);
      inFlightDirs.current.add(fullPath);
      setDirErrors((prev) => {
        if (!prev[fullPath]) return prev;
        const next = { ...prev };
        delete next[fullPath];
        return next;
      });
      setLoadingDirs((prev) => ({ ...prev, [fullPath]: true }));

      void fetchEntries(
        filesApiBase,
        fullPath,
        gitRef,
        gitCommit,
        controller.signal,
      )
        .catch(() => null)
        .then((entries) => {
          if (
            controller.signal.aborted ||
            generationRef.current !== generation
          ) {
            return;
          }
          if (entries === null) {
            setDirErrors((prev) => ({ ...prev, [fullPath]: true }));
            setExpandedDirs((prev) => ({ ...prev, [fullPath]: false }));
            return;
          }
          setChildrenByDir((prev) => ({
            ...prev,
            [fullPath]: entries,
          }));
        })
        .finally(() => {
          subdirControllersRef.current.delete(fullPath);
          inFlightDirs.current.delete(fullPath);
          if (generationRef.current === generation) {
            setLoadingDirs((prev) => {
              if (!prev[fullPath]) return prev;
              const next = { ...prev };
              delete next[fullPath];
              return next;
            });
          }
        });
    },
    [filesApiBase, gitRef, gitCommit],
  );

  const onActivateEntry = useCallback(
    (entry: FileTreeEntry, fullPath: string) => {
      // Selecting a file is a URL navigation (`?wb=files&file=<path>`): the
      // server child re-reads the blob and renders <CodeView>. Dir expansion
      // stays client-side lazy state (NOT in the URL) so it survives the
      // `?file=` soft-nav — the tree keeps stable React identity in the
      // persistent layout.
      if (entry.type === "file") {
        router.push(
          buildRunFileHref(pathname, searchParams.toString(), fullPath),
          { scroll: false },
        );

        return;
      }

      const willExpand = !expandedDirs[fullPath];

      setExpandedDirs((prev) => ({ ...prev, [fullPath]: willExpand }));

      if (willExpand && childrenByDir[fullPath] === undefined) {
        loadSubdir(fullPath);
      }
    },
    [
      expandedDirs,
      childrenByDir,
      loadSubdir,
      router,
      pathname,
      searchParams,
    ],
  );

  const onRetryDir = useCallback(
    (fullPath: string) => {
      setExpandedDirs((prev) => ({ ...prev, [fullPath]: true }));
      loadSubdir(fullPath);
    },
    [loadSubdir],
  );

  const isEmpty = !loadingRoot && rootEntries !== null && rootEntries.length === 0;

  return (
    <div
      aria-busy={loadingRoot}
      className="overflow-auto rounded-[10px] border border-line bg-paper p-1.5"
      data-testid="file-tree"
    >
      {rootError ? (
        <div
          className="flex flex-wrap items-center justify-center gap-2 p-4 text-center font-mono text-[11px] text-rust"
          data-testid="file-tree-error"
          role="alert"
        >
          <span>{labels.loadError}</span>
          {labels.retry && (
            <Button
              disabled={loadingRoot}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => retry((n) => n + 1)}
            >
              {labels.retry}
            </Button>
          )}
        </div>
      ) : loadingRoot && rootEntries === null ? (
        <div
          className="space-y-1.5 p-2"
          data-testid="file-tree-loading"
          role="status"
        >
          <div className="h-4 w-3/4 animate-pulse rounded bg-ivory" />
          <div className="h-4 w-1/2 animate-pulse rounded bg-ivory" />
          <div className="h-4 w-2/3 animate-pulse rounded bg-ivory" />
        </div>
      ) : isEmpty ? (
        <p
          className="p-4 text-center font-mono text-[11px] text-mute"
          data-testid="file-tree-empty"
        >
          {labels.empty}
        </p>
      ) : (
        <FileTreeList
          childrenByDir={childrenByDir}
          dirErrors={dirErrors}
          entries={rootEntries ?? []}
          expandedDirs={expandedDirs}
          loadErrorLabel={labels.loadError}
          loadingDirs={loadingDirs}
          retryLabel={labels.retry}
          selectedPath={selectedPath}
          treeLabel={labels.treeLabel}
          onActivateEntry={onActivateEntry}
          onRetryDir={onRetryDir}
        />
      )}
    </div>
  );
}
