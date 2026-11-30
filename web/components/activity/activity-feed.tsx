"use client";

import type { ActivityFeedRow } from "@/lib/queries/activity-feed";
import type { ActivityFilters } from "@/lib/activity/activity-view";
import type { ActivityRowLabels } from "@/components/activity/activity-row-list";
import type { ReactElement } from "react";

import { CheckCircleIcon } from "@heroicons/react/24/outline";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { ActivityRowList } from "@/components/activity/activity-row-list";
import { FilterBar } from "@/components/filters/filter-bar";
import { useUrlFilters } from "@/components/filters/use-url-filters";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { SelectField } from "@/components/ui/select-field";

export interface ActivityProjectOption {
  slug: string;
  name: string;
}

/**
 * Option lists arrive already resolved and already translated. The vocabulary
 * lives beside the read model in a `server-only` module, and the house rule is
 * that a client component imports TYPES from those, never values.
 */
export interface ActivityOption {
  value: string;
  label: string;
}

export interface ActivityFeedLabels extends ActivityRowLabels {
  rowCount: string;
  filters: Record<
    | "project"
    | "allProjects"
    | "actor"
    | "allActors"
    | "kind"
    | "allKinds"
    | "mine",
    string
  >;
  caughtUp: string;
  neverLooked: string;
  markRead: string;
  markReadFailed: string;
  empty: Record<"noProjects" | "noRows", string>;
}

export interface ActivityFeedProps {
  unread: ActivityFeedRow[];
  seen: ActivityFeedRow[];
  divider: boolean;
  totalRows: number;
  filters: ActivityFilters;
  projectOptions: ActivityProjectOption[];
  actorOptions: ActivityOption[];
  kindOptions: ActivityOption[];
  hasProjects: boolean;
  hasCursor: boolean;
  newestAt: string | null;
  labels: ActivityFeedLabels;
  locale: string;
  now: Date;
}

const FILTER_DEFAULTS = { project: "", actor: "", kind: "", mine: "" };

export function ActivityFeed({
  unread,
  seen,
  divider,
  totalRows,
  filters,
  projectOptions,
  actorOptions,
  kindOptions,
  hasProjects,
  hasCursor,
  newestAt,
  labels,
  locale,
  now,
}: ActivityFeedProps): ReactElement {
  const router = useRouter();
  const { clearFilters, hasActiveFilters, isPending, setFilter, values } =
    useUrlFilters({
      appliedValues: {
        project: filters.projectSlug ?? "",
        actor: filters.actorType ?? "",
        kind: filters.kind ?? "",
        mine: filters.mine ? "1" : "",
      },
      defaults: FILTER_DEFAULTS,
    });
  const [marking, setMarking] = useState(false);
  const [markFailed, setMarkFailed] = useState(false);
  const numberFormat = new Intl.NumberFormat(locale);

  async function markAllRead(): Promise<void> {
    if (!newestAt) return;
    setMarking(true);
    setMarkFailed(false);
    try {
      const response = await fetch("/api/activity/cursor", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ seenThrough: newestAt }),
      });

      if (!response.ok) {
        setMarkFailed(true);

        return;
      }
      router.refresh();
    } catch {
      setMarkFailed(true);
    } finally {
      setMarking(false);
    }
  }

  return (
    <div className="flex w-full flex-col gap-4">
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
          label={labels.filters.actor}
          name="actor"
          options={[
            { value: "", label: labels.filters.allActors },
            ...actorOptions,
          ]}
          size="sm"
          value={values.actor}
          onChange={(value) => setFilter("actor", value)}
        />
        <SelectField
          label={labels.filters.kind}
          name="kind"
          options={[
            { value: "", label: labels.filters.allKinds },
            ...kindOptions,
          ]}
          size="sm"
          value={values.kind}
          onChange={(value) => setFilter("kind", value)}
        />
        <CheckboxField
          className="self-end pb-2"
          isSelected={values.mine === "1"}
          name="mine"
          value="1"
          onChange={(selected) => setFilter("mine", selected ? "1" : "")}
        >
          {labels.filters.mine}
        </CheckboxField>
      </FilterBar>

      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-[11px] text-mute">
          {labels.rowCount.replace("$count", numberFormat.format(totalRows))}
        </span>
        {!hasCursor && totalRows > 0 ? (
          <span className="font-mono text-[11px] text-mute">
            {labels.neverLooked}
          </span>
        ) : null}
        {unread.length === 0 && hasCursor && totalRows > 0 ? (
          <span
            className="inline-flex items-center gap-1 font-mono text-[11px] text-good"
            data-testid="activity-caught-up"
          >
            <CheckCircleIcon aria-hidden="true" className="h-3.5 w-3.5" />
            {labels.caughtUp}
          </span>
        ) : null}
        {newestAt ? (
          <Button
            className="ml-auto"
            data-testid="activity-mark-read"
            disabled={marking}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => void markAllRead()}
          >
            {labels.markRead}
          </Button>
        ) : null}
      </div>

      {markFailed ? (
        <p className="m-0 text-[12.5px] text-danger" role="alert">
          {labels.markReadFailed}
        </p>
      ) : null}

      {totalRows === 0 ? (
        <p
          className="m-0 rounded-[14px] border border-line bg-paper px-4 py-6 text-center text-[13px] text-mute"
          data-testid="activity-empty"
        >
          {hasProjects ? labels.empty.noRows : labels.empty.noProjects}
        </p>
      ) : (
        <ActivityRowList
          divider={divider}
          labels={labels}
          locale={locale}
          now={now}
          seen={seen}
          unread={unread}
        />
      )}
    </div>
  );
}
