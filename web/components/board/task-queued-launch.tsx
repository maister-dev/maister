"use client";

import { useEffect } from "react";
import { useTranslations } from "next-intl";

import type { TaskLaunchLifecycle } from "@/lib/tasks/launch-v2-receipt";
import { taskLaunchReasonKey } from "@/lib/tasks/launch-reason";
import { LaunchPopover } from "./launch-popover";
import { useTaskLaunchIntent } from "./use-task-launch-intent";

export function TaskQueuedLaunch({
  taskId,
  initial,
  lane = "ordinary",
}: {
  taskId: string;
  initial: TaskLaunchLifecycle | null;
  lane?: "ordinary" | "concurrent";
}) {
  const t = useTranslations("launch");
  const { observeLifecycle, versionedReceipt, versionedLifecycle } = useTaskLaunchIntent(taskId, lane);
  useEffect(() => {
    if (initial) observeLifecycle(initial);
  }, [initial, observeLifecycle]);

  const receipt = versionedReceipt ?? initial?.receipt;
  if (versionedLifecycle?.receipt.requestId === receipt?.requestId && versionedLifecycle?.settlement)
    return null;

  if (!receipt || !["accepted", "bound", "held", "pendingSource"].includes(receipt.kind))
    return null;
  if ("runId" in receipt && receipt.runId) return null;

  const label = t(lane === "concurrent" ? "admission.inspectConcurrentLaunch" : "admission.inspectExistingLaunch");
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-line bg-amber-soft p-3">
      <div role="status" className="text-sm text-ink">
        <p className="font-semibold">{t(`stageDStatus.${receipt.kind}`)}</p>
        {"queueReason" in receipt && receipt.queueReason ? (
          <p>{t(`stageDWait.${receipt.queueReason}`)}</p>
        ) : receipt.kind === "held" ? (
          <p>{t(taskLaunchReasonKey(receipt.reason))}</p>
        ) : null}
      </div>
      <LaunchPopover taskId={taskId} label={label} disabledLabel={label} forceRelaunch={lane === "concurrent"} />
    </div>
  );
}
