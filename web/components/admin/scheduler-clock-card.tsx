import type {
  SchedulerClockDriver,
  SchedulerClockStatus,
  SchedulerCoreJobClockRow,
} from "@/types/scheduler";
import type { ReactElement } from "react";

import { getLocale, getTranslations } from "next-intl/server";

import {
  formatDuration,
  formatInstant,
} from "@/components/admin/observability-format";
import { SchedulerSingletonEditButton } from "@/components/admin/scheduler-singleton-edit-button";
import { KNOWN_JOB_STATUSES } from "@/components/schedules/cron-summary-text";
import { StatusChip, type StatusChipTone } from "@/components/ui/status-chip";

const DRIVER_TONE: Record<SchedulerClockDriver, StatusChipTone> = {
  external_tick: "attention",
  fallback_timer: "good",
  missing_tick: "danger",
};

function singletonStatusTone(
  job: SchedulerCoreJobClockRow | undefined,
): StatusChipTone {
  if (!job) return "danger";
  if (job.disabledAt) return "muted";
  if (job.lastStatus === "Failed") return "danger";
  if (job.lastStatus === "Succeeded") return "good";
  if (job.lastStatus === "Running" || job.lastStatus === "Claimed")
    return "attention";

  return "neutral";
}

export async function SchedulerClockCard({
  clock,
  coreJobs,
  coreJobIds,
}: {
  clock: SchedulerClockStatus;
  coreJobs: SchedulerCoreJobClockRow[];
  coreJobIds: readonly string[];
}): Promise<ReactElement> {
  const [t, locale] = await Promise.all([
    getTranslations("adminScheduler.clockCard"),
    getLocale(),
  ]);
  const jobsById = new Map(coreJobs.map((job) => [job.id, job]));

  return (
    <section className="rounded-[14px] border border-line bg-paper shadow-[var(--shadow-sm)]">
      <div className="flex flex-col gap-3 border-b border-line px-5 py-4 md:flex-row md:items-start md:justify-between">
        <div>
          <h2 className="m-0 text-[17px] font-semibold text-ink">
            {t("title")}
          </h2>
          <p className="mt-1 text-[12.5px] leading-[1.5] text-mute">
            {t("subtitle")}
          </p>
        </div>
        <StatusChip tone={DRIVER_TONE[clock.driver]}>
          <span aria-hidden>
            {clock.driver === "missing_tick"
              ? "✗ "
              : clock.driver === "external_tick"
                ? "⚠ "
                : "✓ "}
          </span>
          {t(`driver.${clock.driver}`)}
        </StatusChip>
      </div>

      <dl className="grid gap-4 px-5 py-4 sm:grid-cols-2 xl:grid-cols-4">
        <div>
          <dt className="font-mono text-[10px] uppercase text-mute">
            {t("interval")}
          </dt>
          <dd className="mt-1 text-sm tabular-nums text-ink">
            {clock.tickIntervalSeconds}
            {t("secondsSuffix")}
          </dd>
        </div>
        <div>
          <dt className="font-mono text-[10px] uppercase text-mute">
            {t("cronToken")}
          </dt>
          <dd className="mt-1 text-sm text-ink">
            {clock.cronTokenConfigured ? t("configured") : t("missing")}
          </dd>
        </div>
        <div>
          <dt className="font-mono text-[10px] uppercase text-mute">
            {t("lastStarted")}
          </dt>
          <dd className="mt-1 text-sm tabular-nums text-ink">
            {formatInstant(clock.health.lastStartedAt, t("never"), locale)}
          </dd>
        </div>
        <div>
          <dt className="font-mono text-[10px] uppercase text-mute">
            {t("lastFinished")}
          </dt>
          <dd className="mt-1 text-sm tabular-nums text-ink">
            {formatInstant(clock.health.lastFinishedAt, t("never"), locale)}
          </dd>
        </div>
        <div>
          <dt className="font-mono text-[10px] uppercase text-mute">
            {t("duration")}
          </dt>
          <dd className="mt-1 text-sm tabular-nums text-ink">
            {formatDuration(clock.health.lastDurationMs, t("never"))}
          </dd>
        </div>
        <div>
          <dt className="font-mono text-[10px] uppercase text-mute">
            {t("outcome")}
          </dt>
          <dd className="mt-1 text-sm text-ink">
            {clock.health.lastOutcome
              ? t(`outcomes.${clock.health.lastOutcome}`)
              : t("never")}
          </dd>
        </div>
        <div>
          <dt className="font-mono text-[10px] uppercase text-mute">
            {t("active")}
          </dt>
          <dd className="mt-1 text-sm tabular-nums text-ink">
            {clock.health.activeCount}
          </dd>
        </div>
        <div>
          <dt className="font-mono text-[10px] uppercase text-mute">
            {t("overlap")}
          </dt>
          <dd className="mt-1 text-sm tabular-nums text-ink">
            {t("overlapValue", {
              total: clock.health.skippedOverlapTotal,
              current: clock.health.skippedOverlapCurrentStreak,
              last: clock.health.skippedOverlapLastStreak,
            })}
          </dd>
        </div>
        <div>
          <dt className="font-mono text-[10px] uppercase text-mute">
            {t("process")}
          </dt>
          <dd className="mt-1 font-mono text-xs tabular-nums text-ink">
            {clock.health.processId}
          </dd>
        </div>
      </dl>

      <p className="px-5 pb-4 text-xs text-mute">
        {t(`guidance.${clock.driver}`, {
          path: clock.tickPath,
          seconds: clock.tickIntervalSeconds,
        })}
      </p>

      <div className="overflow-x-auto border-t border-line">
        <table className="w-full min-w-[780px] text-left text-sm">
          <thead className="border-b border-line bg-ivory">
            <tr className="font-mono text-[10px] uppercase tracking-[0.12em] text-mute">
              <th className="px-5 py-3" scope="col">
                {t("job")}
              </th>
              <th className="px-3 py-3 text-right" scope="col">
                {t("cadence")}
              </th>
              <th className="px-3 py-3" scope="col">
                {t("status")}
              </th>
              <th className="px-3 py-3" scope="col">
                {t("lastRun")}
              </th>
              <th className="px-3 py-3 text-right" scope="col">
                {t("duration")}
              </th>
              <th className="px-3 py-3" scope="col">
                {t("errorCode")}
              </th>
              <th className="px-3 py-3" scope="col">
                {t("nextRun")}
              </th>
              <th className="px-5 py-3 text-right" scope="col">
                {t("actions")}
              </th>
            </tr>
          </thead>
          <tbody>
            {coreJobIds.map((id) => {
              const job = jobsById.get(id);
              const durationMs =
                job?.lastStartedAt && job.lastFinishedAt
                  ? new Date(job.lastFinishedAt).getTime() -
                    new Date(job.lastStartedAt).getTime()
                  : null;

              const overdue =
                job !== undefined &&
                job.disabledAt === null &&
                new Date(job.nextRunAt).getTime() <
                  new Date(clock.health.observedAt).getTime();

              const statusLabel = !job
                ? t("missingJob")
                : job.disabledAt
                  ? t("disabled")
                  : job.lastStatus
                    ? KNOWN_JOB_STATUSES.has(job.lastStatus)
                      ? t(`jobStatus.${job.lastStatus}`)
                      : job.lastStatus
                    : t("never");

              return (
                <tr key={id} className="border-t border-line">
                  <td className="px-5 py-3 font-mono text-xs">{id}</td>
                  <td className="px-3 py-3 text-right font-mono text-xs tabular-nums text-mute">
                    {typeof job?.cadenceIntervalSeconds === "number"
                      ? `${job.cadenceIntervalSeconds}${t("secondsSuffix")}`
                      : "—"}
                  </td>
                  <td className="px-3 py-3">
                    <StatusChip tone={singletonStatusTone(job)}>
                      {statusLabel}
                    </StatusChip>
                  </td>
                  <td className="px-3 py-3 font-mono text-xs tabular-nums text-mute">
                    {formatInstant(
                      job?.lastFinishedAt ?? null,
                      t("never"),
                      locale,
                    )}
                  </td>
                  <td className="px-3 py-3 text-right font-mono text-xs tabular-nums text-mute">
                    {formatDuration(durationMs, t("never"))}
                  </td>
                  <td className="px-3 py-3 font-mono text-xs">
                    {job?.lastErrorCode ?? "—"}
                  </td>
                  <td className="px-3 py-3 font-mono text-xs tabular-nums text-mute">
                    <span>
                      {formatInstant(
                        job?.nextRunAt ?? null,
                        t("never"),
                        locale,
                      )}
                    </span>
                    {overdue ? (
                      <StatusChip className="ml-2" tone="danger">
                        {t("overdue")}
                      </StatusChip>
                    ) : null}
                  </td>
                  <td className="px-5 py-3 text-right">
                    {job ? <SchedulerSingletonEditButton job={job} /> : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
