"use client";

import type { ReactElement } from "react";
import type { useTaskLaunchIntent } from "./use-task-launch-intent";

import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";

/** Recovery is read-only until the server identifies the original operation's owner. */
export function LaunchOwnershipStatus({
  intent: { pendingOwnership, resolveOwnership },
}: {
  intent: ReturnType<typeof useTaskLaunchIntent>;
}): ReactElement {
  const t = useTranslations("launch");
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (failed || !pendingOwnership) return;
    const controller = new AbortController();

    void resolveOwnership(controller.signal).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });

    return () => controller.abort();
  }, [failed, pendingOwnership, resolveOwnership]);

  return failed ? (
    <div role="alert">
      <p>{t("admission.reason.statusUnavailable")}</p>
      <Button size="sm" type="button" variant="secondary" onClick={() => setFailed(false)}>
        {t("stageDRefresh")}
      </Button>
    </div>
  ) : <p role="status">{t("loading")}</p>;
}
