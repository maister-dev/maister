"use client";

import type { SchedulerJobKind } from "@/lib/db/schema";
import type { ReactElement } from "react";

import { useState, useTransition } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import clsx from "clsx";

import { SchedulerJobEditModal } from "@/components/admin/scheduler-job-edit-modal";
import { FILTERABLE_SCHEDULER_JOB_KINDS } from "@/lib/scheduler/job-catalog";
import { summarizeSchedulerTargetForDisplay } from "@/lib/scheduler/job-targets";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { StatusChip } from "@/components/ui/status-chip";

export interface SchedulerJobRow {
  id: string;
  projectId: string | null;
  projectName?: string | null;
  projectSlug?: string | null;
  jobKind: SchedulerJobKind;
  target: Record<string, unknown>;
  cadenceIntervalSeconds: number;
  nextRunAt: string;
  lastFiredAt: string | null;
  disabledAt: string | null;
  consecutiveFailures: number;
  maxFailures: number;
  lastStatus: string | null;
  lastFinishedAt: string | null;
  lastErrorCode: string | null;
}

export interface SchedulerJobsFilters {
  jobKind: SchedulerJobKind | "all";
  state: "all" | "active" | "disabled";
}

export interface SchedulerJobsTableProps {
  filters: SchedulerJobsFilters;
  jobs: SchedulerJobRow[];
}

function formatTime(iso: string | null, fallback: string): string {
  if (!iso) return fallback;

  return new Date(iso).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

export function SchedulerJobsTable({
  filters,
  jobs,
}: SchedulerJobsTableProps): ReactElement {
  const t = useTranslations("adminScheduler");
  const router = useRouter();
  const pathname = usePathname();
  const [pending, startTransition] = useTransition();

  const [jobKind, setJobKind] = useState(filters.jobKind);
  const [state, setState] = useState(filters.state);
  const [editing, setEditing] = useState<SchedulerJobRow | null>(null);
  const [creating, setCreating] = useState(false);

  // Back/forward re-derives the URL filters; re-seed the inputs from them.
  const [seeded, setSeeded] = useState(filters);

  if (seeded.jobKind !== filters.jobKind || seeded.state !== filters.state) {
    setSeeded(filters);
    setJobKind(filters.jobKind);
    setState(filters.state);
  }

  function syncUrl(next: SchedulerJobsFilters): void {
    const params = new URLSearchParams();

    if (next.jobKind !== "all") params.set("jobKind", next.jobKind);
    if (next.state !== "all") params.set("state", next.state);

    const query = params.toString();

    startTransition(() => {
      router.replace(query ? `${pathname}?${query}` : pathname, {
        scroll: false,
      });
    });
  }

  return (
    <section className="rounded-[14px] border border-line bg-paper shadow-[var(--shadow-sm)]">
      <div className="flex flex-col gap-3 border-b border-line px-5 py-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="m-0 text-[17px] font-semibold tracking-[-0.015em] text-ink">
              {t("tableTitle")}
            </h2>
            <p className="mt-1 text-[12.5px] leading-[1.5] text-mute">
              {t("tableSub")}
            </p>
          </div>
          <Button
            className="shrink-0"
            type="button"
            variant="primary"
            onClick={() => setCreating(true)}
          >
            {t("newJob")}
          </Button>
        </div>

        <div className="flex flex-col gap-2 md:flex-row md:flex-wrap md:items-center">
          <SelectField
            aria-label={t("filterKindAll")}
            options={[
              { label: t("filterKindAll"), value: "all" },
              ...FILTERABLE_SCHEDULER_JOB_KINDS.map((kind) => ({
                label: t(`kind.${kind}`),
                value: kind,
              })),
            ]}
            size="sm"
            value={jobKind}
            onChange={(nextValue) => {
              const next = nextValue as SchedulerJobKind | "all";

              setJobKind(next);
              syncUrl({ jobKind: next, state });
            }}
          />
          <SelectField
            aria-label={t("filterStateAll")}
            options={[
              { label: t("filterStateAll"), value: "all" },
              { label: t("state.active"), value: "active" },
              { label: t("state.disabled"), value: "disabled" },
            ]}
            size="sm"
            value={state}
            onChange={(nextValue) => {
              const next = nextValue as SchedulerJobsFilters["state"];

              setState(next);
              syncUrl({ jobKind, state: next });
            }}
          />
        </div>
      </div>

      <div className="overflow-x-auto">
        <table
          aria-busy={pending}
          className={clsx(
            "w-full min-w-[1180px] border-collapse text-left transition-opacity",
            pending && "opacity-60",
          )}
        >
          <thead className="border-b border-line bg-ivory">
            <tr className="font-mono text-[10px] uppercase tracking-[0.12em] text-mute">
              <th className="px-5 py-3">{t("job")}</th>
              <th className="px-4 py-3">{t("projectLabel")}</th>
              <th className="px-4 py-3">{t("kindLabel")}</th>
              <th className="px-4 py-3">{t("targetLabel")}</th>
              <th className="px-4 py-3">{t("cadence")}</th>
              <th className="px-4 py-3">{t("nextRun")}</th>
              <th className="px-4 py-3">{t("stateLabel")}</th>
              <th className="px-4 py-3">{t("failures")}</th>
              <th className="px-5 py-3 text-right">{t("actions")}</th>
            </tr>
          </thead>
          <tbody>
            {jobs.length === 0 ? (
              <tr>
                <td
                  className="px-5 py-8 text-center font-mono text-[11.5px] text-mute"
                  colSpan={9}
                >
                  {t("noResults")}
                </td>
              </tr>
            ) : (
              jobs.map((job) => (
                <JobRow
                  key={job.id}
                  activeLabel={t("state.active")}
                  disabledLabel={t("state.disabled")}
                  editLabel={t("edit")}
                  globalProjectLabel={t("globalProjectLabel")}
                  invalidTargetLabel={t("invalidTarget")}
                  job={job}
                  kindLabel={t(`kind.${job.jobKind}`)}
                  neverLabel={t("never")}
                  secondsSuffix={t("secondsSuffix")}
                  onEdit={() => setEditing(job)}
                />
              ))
            )}
          </tbody>
        </table>
      </div>

      {creating ? (
        <SchedulerJobEditModal
          job={null}
          onClose={() => setCreating(false)}
          onSaved={() => startTransition(() => router.refresh())}
        />
      ) : null}
      {editing ? (
        <SchedulerJobEditModal
          job={editing}
          onClose={() => setEditing(null)}
          onSaved={() => startTransition(() => router.refresh())}
        />
      ) : null}
    </section>
  );
}

function JobRow({
  job,
  kindLabel,
  activeLabel,
  disabledLabel,
  neverLabel,
  secondsSuffix,
  editLabel,
  globalProjectLabel,
  invalidTargetLabel,
  onEdit,
}: {
  activeLabel: string;
  disabledLabel: string;
  editLabel: string;
  globalProjectLabel: string;
  invalidTargetLabel: string;
  job: SchedulerJobRow;
  kindLabel: string;
  neverLabel: string;
  onEdit: () => void;
  secondsSuffix: string;
}): ReactElement {
  const isDisabled = job.disabledAt !== null;
  const targetSummary = summarizeSchedulerTargetForDisplay({
    jobKind: job.jobKind,
    target: job.target,
  });

  return (
    <tr className="border-b border-line align-middle last:border-b-0">
      <td className="px-5 py-3.5">
        <div className="max-w-[280px] truncate font-mono text-[11.5px] font-semibold text-ink">
          {job.id}
        </div>
        {job.lastErrorCode ? (
          <div className="max-w-[280px] truncate font-mono text-[10px] tracking-[0.03em] text-mute">
            {job.lastErrorCode}
          </div>
        ) : null}
      </td>
      <td className="px-4 py-3.5">
        {job.projectSlug ? (
          <Link
            className="block max-w-[180px] truncate text-[12px] font-semibold text-ink-2 underline-offset-2 hover:underline"
            href={`/projects/${job.projectSlug}`}
          >
            {job.projectName ?? job.projectSlug}
          </Link>
        ) : (
          <span className="font-mono text-[11px] text-mute">
            {globalProjectLabel}
          </span>
        )}
      </td>
      <td className="px-4 py-3.5">
        <StatusChip tone="muted">{kindLabel}</StatusChip>
      </td>
      <td className="px-4 py-3.5">
        <div
          className={clsx(
            "max-w-[260px] truncate text-[12px]",
            targetSummary.ok ? "text-ink-2" : "font-mono text-danger",
          )}
          title={
            targetSummary.ok
              ? targetSummary.summary
              : targetSummary.errorMessage
          }
        >
          {targetSummary.ok ? targetSummary.summary : invalidTargetLabel}
        </div>
      </td>
      <td className="px-4 py-3.5 font-mono text-[11px] tabular-nums text-ink-2">
        {job.cadenceIntervalSeconds}
        {secondsSuffix}
      </td>
      <td
        suppressHydrationWarning
        className="px-4 py-3.5 font-mono text-[10.5px] tabular-nums text-mute"
      >
        {formatTime(job.nextRunAt, neverLabel)}
      </td>
      <td className="px-4 py-3.5">
        <StatusChip tone={isDisabled ? "muted" : "good"}>
          {isDisabled ? disabledLabel : activeLabel}
        </StatusChip>
      </td>
      <td className="px-4 py-3.5 font-mono text-[11px] tabular-nums text-ink-2">
        {job.consecutiveFailures}/{job.maxFailures}
      </td>
      <td className="px-5 py-3.5 text-right">
        <Button
          aria-label={`${editLabel} · ${job.id}`}
          size="sm"
          type="button"
          onClick={onEdit}
        >
          {editLabel}
        </Button>
      </td>
    </tr>
  );
}
