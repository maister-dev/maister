import type { ReactElement } from "react";
import type { TaskActivityLogRow } from "@/lib/queries/activity";

import Link from "next/link";

import { ListFilterControls } from "@/components/filters/list-filter-controls";
import { LocalTime } from "@/components/ui/local-time";
import { NumberedPagination } from "@/components/navigation/numbered-pagination";

export interface TaskActivityLogLabels {
  title: string;
  empty: string;
  colWhen: string;
  colTask: string;
  colEvent: string;
  colActor: string;
  colDetails: string;
  filterActor: string;
  filterEvent: string;
  filterTask: string;
  filterAny: string;
  pagePrev: string;
  pageNext: string;
  pageLabel: string;
  paginationLabel: string;
  formerUser: string;
  system: string;
  eventKind: Record<string, string>;
}

const ACTOR_TYPES = ["user", "agent", "system"] as const;
const EVENT_KINDS = [
  "task_created",
  "comment_added",
  "task_mentioned",
  "relation_added",
  "relation_removed",
  "run_launched",
  "task_completed",
] as const;

function detailsOf(row: TaskActivityLogRow): string {
  const payload = row.payload;

  if (typeof payload.toRef === "string") return `→ ${payload.toRef}`;
  if (typeof payload.fromKey === "string") return `← ${payload.fromKey}`;
  if (typeof payload.attemptNumber === "number")
    return `#${payload.attemptNumber}`;

  return "";
}

// Read-only view-table per the admin convention (canonical:
// scheduler-jobs-table): no inline edits; filters + pagination are
// URL-synchronized GET params on the activity tab.
export function TaskActivityLog({
  slug,
  rows,
  total,
  page,
  pageSize,
  filters,
  labels,
}: {
  slug: string;
  rows: TaskActivityLogRow[];
  total: number;
  page: number;
  pageSize: number;
  filters: { actorType?: string; eventKind?: string; task?: string };
  labels: TaskActivityLogLabels;
}): ReactElement {
  const pages = Math.max(Math.ceil(total / pageSize), 1);

  const pageHref = (target: number): string => {
    const params = new URLSearchParams({ tab: "activity" });

    if (filters.actorType) params.set("actor_type", filters.actorType);
    if (filters.eventKind) params.set("event_kind", filters.eventKind);
    if (filters.task) params.set("task", filters.task);
    if (target > 1) params.set("page", String(target));

    return `/projects/${slug}?${params.toString()}`;
  };

  return (
    <section className="mt-6 flex flex-col gap-3">
      <h2 className="font-mono text-[11px] font-bold uppercase tracking-[0.12em] text-mute">
        {labels.title}
      </h2>

      <ListFilterControls
        applied={{
          actor_type: filters.actorType ?? "",
          event_kind: filters.eventKind ?? "",
          task: filters.task ?? "",
        }}
        label={labels.title}
        preserveParams={["tab", "audit_token", "audit_result", "audit_page"]}
        resetParams={["page"]}
        search={{ key: "task", label: labels.filterTask }}
        selects={[
          {
            key: "actor_type",
            label: labels.filterActor,
            options: [
              { value: "", label: labels.filterAny },
              ...ACTOR_TYPES.map((value) => ({ value, label: value })),
            ],
          },
          {
            key: "event_kind",
            label: labels.filterEvent,
            options: [
              { value: "", label: labels.filterAny },
              ...EVENT_KINDS.map((value) => ({
                value,
                label: labels.eventKind[value] ?? value,
              })),
            ],
          },
        ]}
      />

      {rows.length === 0 ? (
        <p className="text-[12px] text-mute">{labels.empty}</p>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-line">
          <table className="w-full min-w-[640px] text-left font-mono text-[11.5px]">
            <thead>
              <tr className="border-b border-line bg-ivory text-[10.5px] uppercase tracking-[0.08em] text-mute">
                <th className="px-3 py-2 font-semibold">{labels.colWhen}</th>
                <th className="px-3 py-2 font-semibold">{labels.colTask}</th>
                <th className="px-3 py-2 font-semibold">{labels.colEvent}</th>
                <th className="px-3 py-2 font-semibold">{labels.colActor}</th>
                <th className="px-3 py-2 font-semibold">{labels.colDetails}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id} className="border-b border-line-soft">
                  <td className="px-3 py-1.5 text-mute">
                    <LocalTime iso={row.createdAt} />
                  </td>
                  <td className="px-3 py-1.5">
                    <Link
                      className="font-semibold text-amber hover:underline"
                      href={`/projects/${slug}/tasks/${row.taskNumber}`}
                      title={row.taskTitle}
                    >
                      {row.keyRef}
                    </Link>
                  </td>
                  <td className="px-3 py-1.5 text-ink-2">
                    {labels.eventKind[row.eventKind] ?? row.eventKind}
                  </td>
                  <td className="px-3 py-1.5 text-ink-2">
                    {row.actor.type === "system"
                      ? labels.system
                      : row.actor.label === "former user"
                        ? labels.formerUser
                        : row.actor.label}
                  </td>
                  <td className="px-3 py-1.5 text-mute">{detailsOf(row)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {pages > 1 ? (
        <NumberedPagination
          currentPage={page}
          hrefForPage={pageHref}
          labels={{
            ariaLabel: labels.paginationLabel,
            next: labels.pageNext,
            page: labels.pageLabel,
            previous: labels.pagePrev,
          }}
          pageCount={pages}
          surface="inline"
        />
      ) : null}
    </section>
  );
}
