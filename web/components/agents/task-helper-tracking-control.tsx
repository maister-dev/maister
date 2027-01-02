"use client";

import type { ReactElement } from "react";
import type { TaskHelperTracking } from "@/lib/tasks/launch-options";

import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";

import { LaunchTrackingView } from "@/components/board/launch/launch-status-and-footer";
import { LaunchOwnershipStatus } from "@/components/board/launch-ownership-status";
import { useTaskLaunchIntent } from "@/components/board/use-task-launch-intent";
import { Button } from "@/components/ui/button";
import { ModalSurface } from "@/components/ui/modal";
import { TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE } from "@/lib/tasks/launch-v2-receipt";

/** An existing helper can outlive its manual trigger or project attachment. */
export function TaskHelperTrackingControl({ taskId }: { taskId: string }): ReactElement {
  const t = useTranslations("launch");
  const intent = useTaskLaunchIntent(taskId, "auxiliary");
  const { beginDiscovery } = intent;
  const [view, setView] = useState<"closed" | "loading" | "ready" | "unavailable">("closed");

  useEffect(() => {
    if (view !== "loading" || intent.pendingOwnership) return;
    const controller = new AbortController();
    const reconcile = beginDiscovery();
    const query = new URLSearchParams({ taskId, helper: "1" });

    void fetch(`/api/task-launch-intents/options?${query}`, {
      cache: "no-store",
      signal: controller.signal,
      headers: { Accept: `${TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE}, application/json` },
    }).then(async (response) => {
      if (!response.ok) throw new Error("Helper tracking unavailable");
      const snapshot = await response.json() as TaskHelperTracking;

      if (controller.signal.aborted) return;
      if (!snapshot.trackingOnly || snapshot.taskId !== taskId) throw new Error("Invalid helper tracking response");
      reconcile(snapshot);
      setView(snapshot.activeLaunch || snapshot.activeVersionedLaunch ? "ready" : "unavailable");
    }).catch(() => {
      if (!controller.signal.aborted) setView("unavailable");
    });

    return () => controller.abort();
  }, [beginDiscovery, intent.pendingOwnership, taskId, view]);

  return (
    <>
      <Button size="sm" type="button" variant="secondary" onClick={() => setView("loading")}>
        {t("admission.inspectHelperLaunch")}
      </Button>
      <ModalSurface
        autoFocusClose
        busy={intent.busy}
        closeLabel={t("close")}
        isOpen={view !== "closed"}
        testId="helper-launch-tracking"
        title={t("admission.inspectHelperLaunch")}
        onClose={() => setView("closed")}
      >
        {intent.pendingOwnership ? (
          <LaunchOwnershipStatus intent={intent} />
        ) : intent.uncertain || (view === "ready" && (intent.receipt || intent.versionedReceipt)) ? (
          <LaunchTrackingView busy={intent.busy} intent={intent} open={view !== "closed"} />
        ) : view === "loading" ? (
          <p role="status">{t("loading")}</p>
        ) : (
          <div role="alert">
            <p>{t("admission.reason.statusUnavailable")}</p>
            <Button size="sm" type="button" variant="secondary" onClick={() => setView("loading")}>
              {t("retryOptions")}
            </Button>
          </div>
        )}
      </ModalSurface>
    </>
  );
}
