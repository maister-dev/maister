"use client";

import type { WorkRowsLabels } from "@/components/work/work-rows-table";
import type {
  WorkTableFilters,
  WorkTableGroup,
} from "@/lib/work/work-table-view";
import type { ReactElement } from "react";
import type { NumberedPaginationLabels } from "@/components/navigation/numbered-pagination";

import { BookmarkIcon, TrashIcon } from "@heroicons/react/24/outline";
import { useMemo, useState } from "react";
import Link from "next/link";

import { FilterBar } from "@/components/filters/filter-bar";
import { useUrlFilters } from "@/components/filters/use-url-filters";
import { NumberedPagination } from "@/components/navigation/numbered-pagination";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";
import { WorkRowsTable } from "@/components/work/work-rows-table";
import { useIsClient } from "@/lib/use-is-client";
import { WORK_STAGES } from "@/lib/work/stage";
import {
  WORK_GROUP_BYS,
  workTableFiltersToQuery,
} from "@/lib/work/work-table-view";

export interface WorkTableProjectOption {
  slug: string;
  name: string;
}

/** The full `/work` surface: the shared row labels plus this page's chrome. */
export interface WorkTableLabels extends WorkRowsLabels {
  rowCount: string;
  filters: Record<
    "project" | "allProjects" | "stage" | "allStages" | "group",
    string
  >;
  empty: Record<"noProjects" | "noRows", string>;
  savedViews: Record<
    "label" | "save" | "namePlaceholder" | "remove" | "empty",
    string
  >;
}

export interface WorkTableProps {
  groups: WorkTableGroup[];
  totalRows: number;
  filters: WorkTableFilters;
  projectOptions: WorkTableProjectOption[];
  hasProjects: boolean;
  labels: WorkTableLabels;
  locale: string;
  now: Date;
  pagination: {
    currentPage: number;
    pageCount: number;
    labels: NumberedPaginationLabels;
  };
}

interface SavedView {
  label: string;
  query: string;
}

const SAVED_VIEWS_KEY = "maister.work.savedViews";
const FILTER_DEFAULTS = { project: "", stage: "", group: "none" };

function readSavedViews(): SavedView[] {
  try {
    const raw = window.localStorage.getItem(SAVED_VIEWS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];

    if (!Array.isArray(parsed)) return [];

    return parsed.flatMap((entry) =>
      entry &&
      typeof entry === "object" &&
      typeof (entry as SavedView).label === "string" &&
      typeof (entry as SavedView).query === "string"
        ? [
            {
              label: (entry as SavedView).label,
              query: (entry as SavedView).query,
            },
          ]
        : [],
    );
  } catch {
    return [];
  }
}

export function WorkTable({
  groups,
  totalRows,
  filters,
  projectOptions,
  hasProjects,
  labels,
  locale,
  now,
  pagination,
}: WorkTableProps): ReactElement {
  const { clearFilters, hasActiveFilters, isPending, setFilter, values } =
    useUrlFilters({
      appliedValues: {
        project: filters.projectSlug ?? "",
        stage: filters.stage ?? "",
        group: filters.groupBy,
      },
      defaults: FILTER_DEFAULTS,
    });
  const isClient = useIsClient();
  // localStorage is read once the client takes over so the server and the first
  // client render agree; saved views are a per-browser convenience, never filter
  // state. Edits made in this session replace the stored list.
  const [editedViews, setEditedViews] = useState<SavedView[] | null>(null);
  const storedViews = useMemo(
    () => (isClient ? readSavedViews() : []),
    [isClient],
  );
  const savedViews = editedViews ?? storedViews;
  const [draftName, setDraftName] = useState("");
  const numberFormat = new Intl.NumberFormat(locale);

  function persist(next: SavedView[]): void {
    setEditedViews(next);
    try {
      window.localStorage.setItem(SAVED_VIEWS_KEY, JSON.stringify(next));
    } catch {
      // A browser refusing site data still gets a working table.
    }
  }

  function saveCurrentView(): void {
    const label = draftName.trim();

    if (label === "") return;

    persist([
      ...savedViews.filter((view) => view.label !== label),
      { label, query: workTableFiltersToQuery(filters) },
    ]);
    setDraftName("");
  }

  return (
    // A container, not a viewport breakpoint: from `md` the rail takes 260px,
    // so this box is 436px wide at a 768px viewport — narrower than at 767.
    <div className="@container flex w-full flex-col gap-4">
      <FilterBar
        hasActiveFilters={hasActiveFilters}
        isPending={isPending}
        onClear={clearFilters}
      >
        <SelectField
          label={labels.filters.project}
          name="project"
          options={[
            { value: "", label: labels.filters.allProjects },
            ...(values.project &&
            !projectOptions.some(({ slug }) => slug === values.project)
              ? [{ value: values.project, label: labels.empty.noRows }]
              : []),
            ...projectOptions.map((project) => ({
              value: project.slug,
              label: project.name,
            })),
          ]}
          size="sm"
          value={values.project}
          onChange={(value) => setFilter("project", value)}
        />
        <SelectField
          label={labels.filters.stage}
          name="stage"
          options={[
            { value: "", label: labels.filters.allStages },
            ...WORK_STAGES.map((stage) => ({
              value: stage,
              label: labels.stage[stage],
            })),
          ]}
          size="sm"
          value={values.stage}
          onChange={(value) => setFilter("stage", value)}
        />
        <SelectField
          label={labels.filters.group}
          name="group"
          options={WORK_GROUP_BYS.map((groupBy) => ({
            value: groupBy,
            label: labels.group[groupBy],
          }))}
          size="sm"
          value={values.group}
          onChange={(value) => setFilter("group", value)}
        />
      </FilterBar>

      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-[11px] text-mute">
          {labels.rowCount.replace("$count", numberFormat.format(totalRows))}
        </span>
        <span className="ml-auto flex flex-wrap items-center gap-2">
          <span className="font-mono text-[11px] uppercase tracking-[0.12em] text-mute">
            {labels.savedViews.label}
          </span>
          {savedViews.length === 0 ? (
            <span className="text-[12px] text-mute">
              {labels.savedViews.empty}
            </span>
          ) : (
            savedViews.map((view) => (
              <span
                key={view.label}
                className="inline-flex items-center gap-1 rounded-full border border-line bg-ivory px-2 py-0.5"
              >
                <Link
                  className="text-[12px] text-ink no-underline"
                  href={view.query ? `/work?${view.query}` : "/work"}
                >
                  {view.label}
                </Link>
                <Button
                  isIconOnly
                  aria-label={labels.savedViews.remove}
                  size="sm"
                  title={labels.savedViews.remove}
                  type="button"
                  variant="ghost"
                  onClick={() =>
                    persist(savedViews.filter((v) => v.label !== view.label))
                  }
                >
                  <TrashIcon aria-hidden="true" className="h-3.5 w-3.5" />
                </Button>
              </span>
            ))
          )}
          <TextField
            aria-label={labels.savedViews.namePlaceholder}
            className="w-40"
            font="sans"
            placeholder={labels.savedViews.namePlaceholder}
            size="sm"
            value={draftName}
            onChange={setDraftName}
          />
          <Button
            isIconOnly
            aria-label={labels.savedViews.save}
            disabled={draftName.trim() === ""}
            size="sm"
            title={labels.savedViews.save}
            type="button"
            variant="secondary"
            onClick={saveCurrentView}
          >
            <BookmarkIcon aria-hidden="true" className="h-4 w-4" />
          </Button>
        </span>
      </div>

      {totalRows === 0 ? (
        <p
          className="rounded-[14px] border border-line bg-paper px-4 py-6 text-[13px] text-mute"
          data-testid="work-empty"
        >
          {hasProjects ? labels.empty.noRows : labels.empty.noProjects}
        </p>
      ) : (
        <WorkRowsTable
          groupBy={filters.groupBy}
          groups={groups}
          labels={labels}
          locale={locale}
          now={now}
        />
      )}
      <NumberedPagination
        {...pagination}
        hrefForPage={(page) => {
          const query = new URLSearchParams(workTableFiltersToQuery(filters));

          if (page > 1) query.set("page", String(page));

          return query.size ? `/work?${query.toString()}` : "/work";
        }}
        surface="inline"
      />
    </div>
  );
}
