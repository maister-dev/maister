"use client";

import type { ReactElement } from "react";
import type { TaskLaunchReceipt } from "@/lib/tasks/launch-types";

import { useCallback, useRef, useState } from "react";

import { TaskLaunchIntentStatus } from "@/components/board/task-launch-intent-status";

export function ProductLaunchRequestStatus({
  initial,
}: {
  initial: TaskLaunchReceipt;
}): ReactElement {
  const [receipt, setReceipt] = useState<TaskLaunchReceipt | null>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inflight = useRef(false);
  const read = useCallback(async (): Promise<void> => {
    if (inflight.current) return;
    inflight.current = true;
    setBusy(true);
    try {
      const response = await fetch(
        `/api/task-launch-intents/${encodeURIComponent(initial.intentId)}`,
        { cache: "no-store" },
      );

      if (!response.ok) {
        setReceipt(null);
        setError("launch_status_unavailable");

        return;
      }
      const next: TaskLaunchReceipt = await response.json();

      setReceipt(next);
      setError(null);
    } catch {
      setError("launch_status_unavailable");
    } finally {
      inflight.current = false;
      setBusy(false);
    }
  }, [initial.intentId]);

  return (
    <TaskLaunchIntentStatus
      busy={busy}
      errorReason={error}
      receipt={receipt}
      uncertain={receipt === null}
      onRefresh={read}
      onRetryRequest={read}
    />
  );
}
