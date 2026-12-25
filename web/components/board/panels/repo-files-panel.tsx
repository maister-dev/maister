import type { FileTreeLabels } from "@/components/workbench/file-tree";
import type { ReactElement } from "react";

import { RepoFetchButton } from "@/components/board/panels/repo-fetch-button";
import { BranchSelect } from "@/components/workbench/branch-select";
import {
  CodeView,
  type CodeViewLabels,
} from "@/components/workbench/code-view";
import FileTree from "@/components/workbench/file-tree";
import { readAuthorizedProjectRepoFile } from "@/lib/runs/file-pane-read";

import { RepositoryRetry } from "./repository-retry";

export interface RepoFilesLabels extends FileTreeLabels, CodeViewLabels {
  title: string;
  forbidden: string;
  selectPrompt: string;
  branchLabel: string;
  fetchOrigin: string;
  fetching: string;
  fetchFailed: string;
}

export interface RepoFilesPanelProps {
  slug: string;
  projectId: string;
  repoPath: string | null;
  mainBranch: string;
  currentRef: string;
  branches: string[];
  file: string | null;
  canReadRepoFiles: boolean;
  canFetch: boolean;
  labels: RepoFilesLabels;
}

const STATE_CLASS =
  "rounded-[8px] border border-dashed border-line bg-paper p-6 text-center font-mono text-[12px] text-mute";

// The project-board repo tab mirrors the run-detail workbench `?file=` read
// (ADR-066): the client file tree navigates `?file=<path>` and this server pane
// re-reads the selected branch's blob. Read order is fixed inside
// readAuthorizedProjectRepoFile — auth (readRepoFiles, server-derived projectId)
// BEFORE the read, repoRelPathSchema BEFORE readBlob — and a rejected path
// surfaces the not-found state, never the path. Pin both panes to one commit so
// refreshed content and tree agree.
export async function RepoFilesPanel({
  slug,
  projectId,
  repoPath,
  mainBranch,
  currentRef,
  branches,
  file,
  canReadRepoFiles,
  canFetch,
  labels,
}: RepoFilesPanelProps): Promise<ReactElement> {
  if (!canReadRepoFiles) {
    return (
      <div
        className="rounded-xl border border-dashed border-line bg-paper px-4 py-6 text-center font-mono text-[12px] text-mute"
        data-testid="repo-files-forbidden"
      >
        {labels.forbidden}
      </div>
    );
  }

  const { remote, revision, fileState } = await readAuthorizedProjectRepoFile({
    slug,
    projectId,
    repoPath,
    currentRef,
    file,
  });

  const loadError = (
    <div className={STATE_CLASS} role="alert">
      {labels.loadError}
      {labels.retry && <RepositoryRetry label={labels.retry} />}
    </div>
  );

  let pane: ReactElement;

  switch (fileState.kind) {
    case "none":
      pane = (
        <div className={STATE_CLASS} data-testid="file-select-prompt">
          {labels.selectPrompt}
        </div>
      );
      break;
    case "load_error":
      pane = loadError;
      break;
    case "invalid_path":
      pane = (
        <div className={STATE_CLASS} data-testid="file-not-found" role="alert">
          {labels.notFound}
        </div>
      );
      break;
    case "blob":
      pane = await CodeView({
        blob: fileState.blob,
        labels,
        path: file ?? "",
      });
      break;
  }

  return (
    <section>
      <header className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-sans text-[14px] font-bold tracking-[-0.01em] text-ink">
          {labels.title}
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          {canFetch ? (
            <RepoFetchButton
              branch={currentRef}
              failedLabel={labels.fetchFailed}
              label={labels.fetchOrigin}
              pendingLabel={labels.fetching}
              slug={slug}
            />
          ) : null}
          {branches.length > 0 ? (
            <BranchSelect
              key={currentRef}
              branches={branches}
              current={currentRef}
              defaultBranch={mainBranch}
              label={labels.branchLabel}
            />
          ) : null}
        </div>
      </header>
      {/* No fixed height/scroll: align-items:stretch makes both columns share
          the row height, so the file pane grows to match an expanding tree
          (the page scrolls, not the panes). min-h floors short repos; the
          viewer fills the stretched column via !h-full (overriding CodeView's
          own max-h cap). */}
      {!revision ? (
        <div className="min-h-[240px]" data-testid="repo-files-unavailable">
          {loadError}
        </div>
      ) : (
        <div className="grid grid-cols-1 items-stretch gap-3 md:grid-cols-[minmax(220px,300px)_1fr]">
          <div className="min-h-[560px] [&>[data-testid=file-tree]]:h-full">
            <FileTree
              key={revision}
              filesApiBase={`/api/projects/${slug}/files`}
              gitRef={remote ? currentRef : revision}
              gitCommit={remote?.commit}
              labels={labels}
            />
          </div>
          <div className="min-h-[560px] [&_.markdown-rich-view]:!h-full [&_.markdown-rich-view]:!max-h-full [&_[data-testid=code-view]]:!h-full [&_[data-testid=code-view]]:!max-h-full">
            {pane}
          </div>
        </div>
      )}
    </section>
  );
}
