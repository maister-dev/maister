"use client";

import type {
  SchedulerCoreJobClockRow,
  SchedulerJobRow,
} from "@/types/scheduler";
import type { ReactElement } from "react";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { SchedulerJobEditModal } from "@/components/admin/scheduler-job-edit-modal";
import { Button } from "@/components/ui/button";

export function SchedulerSingletonEditButton({
  job,
}: {
  job: SchedulerCoreJobClockRow;
}): ReactElement {
  const t = useTranslations("adminScheduler");
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [, startTransition] = useTransition();

  const modalJob: SchedulerJobRow = {
    id: job.id,
    projectId: null,
    jobKind: job.jobKind ?? "system_sweep",
    target: {},
    cadenceIntervalSeconds: job.cadenceIntervalSeconds ?? 60,
    cronExpr: null,
    timezone: null,
    nextRunAt: job.nextRunAt,
    lastFiredAt: job.lastFinishedAt,
    disabledAt: job.disabledAt,
    consecutiveFailures: job.consecutiveFailures ?? 0,
    maxFailures: job.maxFailures ?? 3,
    lastStatus: job.lastStatus,
    lastFinishedAt: job.lastFinishedAt,
    lastErrorCode: job.lastErrorCode,
  };

  return (
    <>
      {/* Keep the opener enabled during router.refresh() so ModalSurface can restore focus on save. */}
      <Button
        aria-label={`${t("edit")} · ${job.id}`}
        size="sm"
        type="button"
        variant="secondary"
        onClick={() => setOpen(true)}
      >
        {t("edit")}
      </Button>
      {open ? (
        <SchedulerJobEditModal
          forceIntervalMode
          job={modalJob}
          onClose={() => setOpen(false)}
          onSaved={() => startTransition(() => router.refresh())}
        />
      ) : null}
    </>
  );
}
