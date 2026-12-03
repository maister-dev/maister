import type { ReactElement } from "react";
import type {
  BrainHealthStatus,
  BrainIndexPanelStatus,
  BrainMemorySearchRow,
} from "@/lib/brain/ui-queries";
import type { BrainSourceDto } from "@/lib/brain/sources";
import type { BrainSourceRef } from "@/lib/brain/schema";
import type {
  BrainIndexJobReason,
  BrainIndexJobStatus,
} from "@/types/scheduler";

import Link from "next/link";

import { BrainMemorySearch } from "@/components/brain/brain-memory-search";
import { BrainStatusStrip } from "@/components/brain/brain-status-strip";
import { HighlightedSnippet } from "@/components/brain/knowledge-view";
import {
  BrainEnableAction,
  BrainSourceReindexAction,
  BrainSourceReindexAllAction,
} from "@/components/brain/project-brain-actions";
import { Button } from "@/components/ui/button";
import { StatusChip } from "@/components/ui/status-chip";
import { TextField } from "@/components/ui/text-field";

export interface ProjectBrainPanelLabels {
  title: string;
  memoryTitle: string;
  searchPlaceholder: string;
  searchAction: string;
  emptyMemory: string;
  memorySearchRequired?: string;
  tierOwned: string;
  tierIndexed: string;
  confidence: string;
  indexStatusTitle: string;
  indexLatestSourceIndex: string;
  indexIndexedFiles: string;
  indexIndexedChunks: string;
  indexSources: string;
  indexSourcesHint: string;
  indexFailedSources: string;
  indexQueue: string;
  indexQueueHint: string;
  indexLastCompleted: string;
  indexQueued: string;
  indexRunning: string;
  indexFailed: string;
  indexCompleted: string;
  indexConfigureProfile: string;
  indexActiveJobs: string;
  indexNoActiveJobs: string;
  indexOwnedGeneration: string;
  indexProgress: string;
  indexJobStatus: Record<BrainIndexJobStatus, string>;
  indexJobReason: Record<BrainIndexJobReason, string>;
  sourcesTitle: string;
  sourcePath: string;
  sourceKind: string;
  sourceChunker: string;
  sourceStatus: string;
  sourceLastIndexed: string;
  sourceError: string;
  sourceIndexedFiles: string;
  sourceChunks: string;
  sourceEnabled: string;
  sourceDisabled: string;
  sourceNeverIndexed: string;
  reindex: string;
  reindexAll: string;
  proposalsTitle: string;
  pendingBadge: string;
  proposalEvidence: string;
  proposalDraft: string;
  accept: string;
  reject: string;
  rejectReason: string;
  reviewInInbox?: string;
  emptyProposals: string;
  reviewHistory: string;
  nextSources: string;
  previousSources: string;
  filterSources: string;
  memoryUnavailable: string;
  recentMemoryTitle?: string;
  enableBrainTitle?: string;
  enableBrainBody?: string;
  enableBrainAction?: string;
}

interface ProjectBrainPanelProps {
  slug: string;
  query: string;
  labels: ProjectBrainPanelLabels;
  indexStatus: BrainIndexPanelStatus;
  memory: BrainMemorySearchRow[];
  projectId: string;
  pendingReviews: number;
  sources: BrainSourceDto[];
  canManageSources?: boolean;
  canConfigureEmbeddings?: boolean;
  brainEnabled?: boolean;
  healthStatus?: BrainHealthStatus;
  sourceQuery: string;
  sourcePage: number;
  hasMoreSources: boolean;
  selectedMemory?: BrainMemorySearchRow | null;
  selectedMemoryId?: string;
}

const sectionClass =
  "overflow-hidden rounded-[8px] border border-line bg-paper";
const headingClass = "m-0 text-[14px] font-bold tracking-[-0.01em] text-ink";
const tableHeadClass =
  "border-b border-line bg-ivory px-3 py-2 text-left font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-mute";
const tableCellClass = "border-b border-line px-3 py-3 align-top text-[12px]";

function formatPercent(value: number): string {
  return `${Math.round(Math.max(0, Math.min(value, 1)) * 100)}%`;
}

function formatDate(value: Date | string | null): string {
  if (value === null) return "";

  const date = value instanceof Date ? value : new Date(value);

  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

function errorText(error: Record<string, unknown> | null): string {
  if (error === null) return "—";
  if (typeof error.message === "string") return error.message;

  return JSON.stringify(error);
}

function repoFileHref(slug: string, pointer: BrainSourceRef): string {
  return repoPathHref(slug, pointer.sourcePath, pointer.sourceRange?.startLine);
}

function repoPathHref(slug: string, sourcePath: string, line?: number): string {
  const params = new URLSearchParams({
    tab: "repo",
    file: sourcePath,
  });

  return `/projects/${encodeURIComponent(slug)}?${params.toString()}${
    line ? `#L${line}` : ""
  }`;
}

function pointerLabel(pointer: BrainSourceRef): string {
  const range = pointer.sourceRange;

  if (range?.startLine !== undefined && range.endLine !== undefined) {
    return `${pointer.sourcePath}:${range.startLine}-${range.endLine}`;
  }

  if (range?.startLine !== undefined) {
    return `${pointer.sourcePath}:${range.startLine}`;
  }

  return pointer.sourcePath;
}

function renderPointer(
  slug: string,
  pointer: BrainSourceRef | null,
): ReactElement | null {
  if (pointer === null) return null;

  return (
    <Link
      className="font-mono text-[11px] font-semibold text-accent underline-offset-2 hover:underline"
      href={repoFileHref(slug, pointer)}
    >
      {pointerLabel(pointer)}
    </Link>
  );
}

function IndexMetric({
  label,
  sub,
  value,
}: {
  label: string;
  sub?: string;
  value: string | number;
}): ReactElement {
  return (
    <div className="min-w-0 bg-paper px-4 py-3">
      <div className="font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-mute">
        {label}
      </div>
      <div className="mt-1 truncate font-mono text-[18px] font-semibold tracking-[-0.015em] text-ink">
        {value}
      </div>
      {sub ? (
        <div className="mt-0.5 truncate font-mono text-[10.5px] text-mute">
          {sub}
        </div>
      ) : null}
    </div>
  );
}

function SourceIndexedFilesCell({
  slug,
  source,
}: {
  slug: string;
  source: BrainSourceDto;
}): ReactElement {
  if (source.indexedFileCount === 0) {
    return <span className="font-mono text-[12px] text-mute">0</span>;
  }

  return (
    <details className="group">
      <summary className="font-mono text-[12px] font-semibold text-ink underline-offset-2 hover:underline">
        {source.indexedFileCount}
      </summary>
      <div className="mt-2 max-h-[180px] overflow-auto rounded-md border border-line bg-canvas p-2">
        <div className="grid gap-1">
          {source.indexedFilePaths.map((path) => (
            <Link
              key={path}
              className="truncate font-mono text-[11px] text-accent underline-offset-2 hover:underline"
              href={repoPathHref(slug, path)}
            >
              {path}
            </Link>
          ))}
        </div>
      </div>
    </details>
  );
}

function MemorySection({
  slug,
  query,
  labels,
  memory,
}: Pick<
  ProjectBrainPanelProps,
  "slug" | "query" | "labels" | "memory"
>): ReactElement {
  const hasQuery = query.trim().length > 0;

  return (
    <section className={sectionClass}>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
        <div className="flex items-center gap-2">
          <h2 className={headingClass}>
            {!hasQuery && labels.recentMemoryTitle
              ? labels.recentMemoryTitle
              : labels.memoryTitle}
          </h2>
        </div>
        <BrainMemorySearch
          placeholder={labels.searchPlaceholder}
          query={query}
        />
      </div>
      {memory.length === 0 ? (
        <div className="px-4 py-6 font-mono text-[12px] text-mute">
          {labels.emptyMemory}
        </div>
      ) : (
        <div className="divide-y divide-line">
          {memory.map((item) => {
            const detailParams = new URLSearchParams({
              tab: "brain",
              brainItem: item.id,
            });

            if (hasQuery) detailParams.set("brain_query", query);

            return (
              <article key={item.id} className="grid gap-2 px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <StatusChip tone="neutral">
                    {item.tier === "owned"
                      ? labels.tierOwned
                      : labels.tierIndexed}
                  </StatusChip>
                  <span className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-mute">
                    {item.kind}
                  </span>
                  <span className="font-mono text-[10.5px] text-mute">
                    {labels.confidence} {formatPercent(item.confidence)}
                  </span>
                </div>
                <div className="text-[13px] font-semibold text-ink">
                  {item.tier === "owned" ? (
                    <Link
                      className="underline"
                      href={`/projects/${encodeURIComponent(slug)}?${detailParams.toString()}#brain-item`}
                    >
                      {item.title}
                    </Link>
                  ) : item.pointer ? (
                    <Link
                      className="underline"
                      href={repoFileHref(slug, item.pointer)}
                    >
                      {item.title}
                    </Link>
                  ) : (
                    item.title
                  )}
                </div>
                <HighlightedSnippet
                  className="m-0 text-[12px] leading-[1.45] text-body"
                  fallback={item.preview}
                  tokens={item.snippet}
                />
                {renderPointer(slug, item.pointer)}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

function IndexStatusSection({
  slug,
  labels,
  indexStatus,
}: Pick<
  ProjectBrainPanelProps,
  "slug" | "labels" | "indexStatus"
>): ReactElement {
  const settingsHref = `/projects/${encodeURIComponent(slug)}?tab=settings#project-brain-settings`;

  return (
    <section className={sectionClass}>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
        <h2 className={headingClass}>{labels.indexStatusTitle}</h2>
        <div className="flex flex-wrap gap-2">
          <StatusChip tone="neutral">
            {labels.indexQueued} {indexStatus.queued}
          </StatusChip>
          <StatusChip tone="info">
            {labels.indexRunning} {indexStatus.running}
          </StatusChip>
          <StatusChip tone={indexStatus.failed > 0 ? "danger" : "neutral"}>
            {labels.indexFailed} {indexStatus.failed}
          </StatusChip>
          <StatusChip tone="good">
            {labels.indexCompleted} {indexStatus.completed}
          </StatusChip>
          <StatusChip href={settingsHref} tone="neutral">
            {labels.indexConfigureProfile}
          </StatusChip>
        </div>
      </div>
      <div className="grid gap-3 px-4 py-3">
        <div className="grid gap-px overflow-hidden rounded-[8px] border border-line bg-line sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-6">
          <IndexMetric
            label={labels.indexIndexedFiles}
            value={indexStatus.indexedFileCount}
          />
          <IndexMetric
            label={labels.indexIndexedChunks}
            value={indexStatus.indexedChunkCount}
          />
          <IndexMetric
            label={labels.indexSources}
            sub={labels.indexSourcesHint}
            value={`${indexStatus.enabledSourceCount}/${indexStatus.sourceCount}`}
          />
          <IndexMetric
            label={labels.indexFailedSources}
            value={indexStatus.failedSourceCount}
          />
          <IndexMetric
            label={labels.indexQueue}
            sub={labels.indexQueueHint}
            value={`${indexStatus.queued}/${indexStatus.running}`}
          />
          <IndexMetric
            label={labels.indexLastCompleted}
            value={
              formatDate(indexStatus.latestSourceIndexedAt) ||
              labels.sourceNeverIndexed
            }
          />
        </div>
        <div>
          <div className="mb-2 font-mono text-[10.5px] font-semibold uppercase text-mute">
            {labels.indexActiveJobs}
          </div>
          {indexStatus.activeJobs.length === 0 ? (
            <div className="font-mono text-[12px] text-mute">
              {labels.indexNoActiveJobs}
            </div>
          ) : (
            <div className="divide-y divide-line">
              {indexStatus.activeJobs.map((job) => (
                <div
                  key={job.id}
                  className="grid gap-2 py-2 md:grid-cols-[minmax(0,1fr)_auto]"
                >
                  <div className="min-w-0">
                    <div className="truncate font-mono text-[11.5px] text-ink">
                      {job.sourcePath ?? labels.indexOwnedGeneration}
                    </div>
                    <div className="mt-1 truncate font-mono text-[10px] text-mute">
                      {job.id}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 md:justify-end">
                    <StatusChip tone="neutral">
                      {labels.indexJobStatus[job.status]}
                    </StatusChip>
                    <StatusChip tone="muted">
                      {labels.indexJobReason[job.reason]}
                    </StatusChip>
                    <span className="font-mono text-[10.5px] text-mute">
                      {labels.indexProgress} {job.progress}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

function SourcesSection({
  slug,
  labels,
  sources,
  canManageSources,
}: Pick<
  ProjectBrainPanelProps,
  "slug" | "labels" | "sources" | "canManageSources"
>): ReactElement {
  return (
    <section className={sectionClass}>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
        <h2 className={headingClass}>{labels.sourcesTitle}</h2>
        {canManageSources ? (
          <BrainSourceReindexAllAction
            disabled={sources.length === 0}
            label={labels.reindexAll}
            slug={slug}
          />
        ) : null}
      </div>
      <div className="overflow-x-auto">
        <table className="min-w-full border-separate border-spacing-0">
          <thead>
            <tr>
              <th className={tableHeadClass}>{labels.sourcePath}</th>
              <th className={tableHeadClass}>{labels.sourceKind}</th>
              <th className={tableHeadClass}>{labels.sourceChunker}</th>
              <th className={tableHeadClass}>{labels.sourceStatus}</th>
              <th className={tableHeadClass}>{labels.sourceLastIndexed}</th>
              <th className={tableHeadClass}>{labels.sourceError}</th>
              <th className={tableHeadClass}>{labels.sourceIndexedFiles}</th>
              <th className={tableHeadClass}>{labels.sourceChunks}</th>
              <th className={tableHeadClass} />
            </tr>
          </thead>
          <tbody>
            {sources.map((source) => (
              <tr key={source.id}>
                <td className={`${tableCellClass} font-mono`}>{source.path}</td>
                <td className={tableCellClass}>{source.kind}</td>
                <td className={tableCellClass}>{source.chunkerId}</td>
                <td className={tableCellClass}>
                  {source.enabled
                    ? labels.sourceEnabled
                    : labels.sourceDisabled}
                </td>
                <td className={tableCellClass}>
                  {formatDate(source.lastIndexedAt) ||
                    labels.sourceNeverIndexed}
                </td>
                <td className={tableCellClass}>
                  {errorText(source.lastError)}
                </td>
                <td className={tableCellClass}>
                  <SourceIndexedFilesCell slug={slug} source={source} />
                </td>
                <td className={tableCellClass}>{source.chunkCount}</td>
                <td className={tableCellClass}>
                  {canManageSources ? (
                    <BrainSourceReindexAction
                      label={labels.reindex}
                      slug={slug}
                      sourceId={source.id}
                    />
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function ProjectBrainPanel({
  slug,
  query,
  labels,
  indexStatus,
  memory,
  projectId,
  pendingReviews,
  sources,
  sourceQuery,
  sourcePage,
  hasMoreSources,
  selectedMemory,
  selectedMemoryId,
  canManageSources = true,
  canConfigureEmbeddings = false,
  brainEnabled = true,
  healthStatus,
}: ProjectBrainPanelProps): ReactElement {
  const reviewUrl = new URLSearchParams({ kind: "brain", projectId });
  const historyUrl = new URLSearchParams(reviewUrl);

  historyUrl.set("view", "history");
  const projectUrl = `/projects/${encodeURIComponent(slug)}`;
  const sourcesHref = (page: number) => {
    const params = new URLSearchParams({
      tab: "brain",
      sourcePage: String(page),
    });

    if (sourceQuery) params.set("sourceQuery", sourceQuery);
    if (query) params.set("brain_query", query);

    return `${projectUrl}?${params}#brain-sources`;
  };

  return (
    <section className="grid gap-4">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 className="m-0 font-sans text-base font-bold tracking-[-0.01em] text-ink">
          {labels.title}
        </h2>
      </div>
      {brainEnabled === false ? (
        <section
          className={`${sectionClass} flex flex-wrap items-center justify-between gap-3 p-4`}
          data-testid="brain-enable-cta"
        >
          <div className="space-y-1">
            <h3 className={headingClass}>
              {labels.enableBrainTitle ?? labels.title}
            </h3>
            {labels.enableBrainBody ? (
              <p className="text-sm text-mute">{labels.enableBrainBody}</p>
            ) : null}
          </div>
          {canManageSources ? (
            <BrainEnableAction
              label={labels.enableBrainAction ?? labels.title}
              slug={slug}
            />
          ) : null}
        </section>
      ) : null}
      {healthStatus ? (
        <BrainStatusStrip
          projectSlug={canManageSources ? slug : undefined}
          settingsHref={
            canConfigureEmbeddings ? "/settings#brain-settings" : undefined
          }
          status={healthStatus}
        />
      ) : null}
      <MemorySection
        labels={labels}
        memory={memory}
        query={query}
        slug={slug}
      />
      {selectedMemoryId ? (
        <section className={`${sectionClass} space-y-2 p-4`} id="brain-item">
          {selectedMemory ? (
            <>
              <h3 className={headingClass}>{selectedMemory.title}</h3>
              <HighlightedSnippet
                className="whitespace-pre-wrap break-words text-sm"
                fallback={selectedMemory.preview}
                tokens={selectedMemory.snippet}
              />
              {renderPointer(slug, selectedMemory.pointer)}
            </>
          ) : (
            <p role="status">{labels.memoryUnavailable}</p>
          )}
        </section>
      ) : null}
      <IndexStatusSection
        indexStatus={indexStatus}
        labels={labels}
        slug={slug}
      />
      <section className={`${sectionClass} grid gap-3 p-4`}>
        <h3 className={headingClass}>{labels.proposalsTitle}</h3>
        <StatusChip className="w-fit" tone="neutral">
          {labels.pendingBadge} {pendingReviews}
        </StatusChip>
        <nav className="flex flex-wrap gap-3 text-sm">
          <Link className="underline" href={`/knowledge/reviews?${reviewUrl}`}>
            {labels.reviewInInbox ?? labels.proposalsTitle}
          </Link>
          <Link className="underline" href={`/knowledge/reviews?${historyUrl}`}>
            {labels.reviewHistory}
          </Link>
          <Link className="underline" href="#brain-sources">
            {labels.sourcesTitle}
          </Link>
        </nav>
      </section>
      <div className="space-y-3" id="brain-sources">
        <form
          action={`${projectUrl}#brain-sources`}
          className="flex flex-wrap items-end gap-2"
        >
          <input name="tab" type="hidden" value="brain" />
          {query ? (
            <input name="brain_query" type="hidden" value={query} />
          ) : null}
          <TextField
            defaultValue={sourceQuery}
            label={labels.filterSources}
            maxLength={256}
            name="sourceQuery"
            size="sm"
            type="search"
          />
          <Button size="sm" type="submit" variant="secondary">
            {labels.searchAction}
          </Button>
        </form>
        <SourcesSection
          canManageSources={canManageSources}
          labels={labels}
          slug={slug}
          sources={sources}
        />
        <nav
          aria-label={labels.sourcesTitle}
          className="flex flex-wrap gap-3 text-sm"
        >
          {sourcePage > 1 ? (
            <Link className="underline" href={sourcesHref(sourcePage - 1)}>
              {labels.previousSources}
            </Link>
          ) : null}
          {hasMoreSources ? (
            <Link className="underline" href={sourcesHref(sourcePage + 1)}>
              {labels.nextSources}
            </Link>
          ) : null}
        </nav>
      </div>
    </section>
  );
}
