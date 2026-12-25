"use client";

import type { ReactElement } from "react";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";

import {
  RunStreamLiveness,
  type RunStreamLivenessLabels,
} from "@/components/feedback/run-stream-liveness";
import { useTranscriptRefresh } from "@/components/run-transcript/transcript-url";
import { useWorkbenchStream } from "@/components/runs/run-workbench-stream-provider";
import { useRunPageStream } from "@/components/runs/run-stream-provider";
import { isLiveRunStatus } from "@/lib/runs/live-inspector";
import { runViewKey, shouldRefreshRunView } from "@/lib/runs/live-refresh";
import { useCoalescedRefresh } from "@/lib/runs/use-coalesced-refresh";

// Coalesce chunks without waiting for an active stream to become quiet.
const REFRESH_COALESCE_MS = 800;

// The workbench stream identifies header changes and signals a catch-up on
// connection. Only the standalone stream needs a status snapshot to classify a tick.
export function RunLiveRefresh({
  runId,
  runStatus,
  currentStepId,
  preparationStage = null,
  outputRepairKey,
  livenessLabels,
}: {
  runId: string;
  runStatus: string;
  currentStepId: string | null;
  preparationStage?: string | null;
  outputRepairKey?: string | null;
  livenessLabels: RunStreamLivenessLabels;
}): ReactElement | null {
  const router = useRouter();
  const refresh = useTranscriptRefresh(() => router.refresh());
  const workbench = useWorkbenchStream();
  const hasWorkbench = Boolean(workbench);
  const live = isLiveRunStatus(runStatus);
  const { eventCount, liveness, reconnect } = useRunPageStream(runId, live);
  const seenRef = useRef<string | null>(
    runViewKey({ runStatus, currentStepId, preparationStage, outputRepairKey }),
  );
  const summaryTick = workbench?.mainSummaryTick ?? 0;
  const executionTick = workbench?.mainExecutionTick ?? 0;
  const lastTicks = useRef({ runId, summaryTick: 0, executionTick: 0 });

  // A completed server re-render delivers fresh props — adopt them as the new
  // baseline so the next transition (not this one) triggers the following
  // refresh.
  useEffect(() => {
    seenRef.current = runViewKey({
      runStatus,
      currentStepId,
      preparationStage,
      outputRepairKey,
    });
  }, [runId, runStatus, currentStepId, preparationStage, outputRepairKey]);

  const triggerRefresh = useCoalescedRefresh(
    async (signal) => {
      if (hasWorkbench) {
        refresh();

        return;
      }
      try {
        const res = await fetch(`/api/runs/${runId}/graph-status`, {
          signal,
        });

        if (!res.ok) return;
        const snap = (await res.json()) as {
          runStatus?: string | null;
          currentStepId?: string | null;
          preparationStage?: string | null;
          outputRepairKey?: string | null;
        };

        if (signal.aborted) return;
        if (
          seenRef.current === null ||
          shouldRefreshRunView(seenRef.current, snap)
        ) {
          seenRef.current = runViewKey(snap);
          refresh();
        }
      } catch {
        /* a transient status refetch failure retries on the next tick */
      }
    },
    REFRESH_COALESCE_MS,
    live || hasWorkbench
      ? `${runId}:${live ? 1 : 0}:${hasWorkbench ? 1 : 0}`
      : null,
  );

  useEffect(() => {
    if (liveness === "live" && !hasWorkbench) seenRef.current = null;
  }, [liveness, runId, hasWorkbench]);

  useEffect(() => {
    const prev = lastTicks.current.runId === runId ? lastTicks.current : null;

    // Record execution ticks while live so receiving terminal props alone
    // doesn't replay earlier execution changes. A later execution tick matters.
    lastTicks.current = { runId, summaryTick, executionTick };
    if (
      summaryTick > (prev?.summaryTick ?? 0) ||
      (!live && executionTick > (prev?.executionTick ?? 0))
    ) {
      triggerRefresh();
    }
  }, [runId, summaryTick, executionTick, live, triggerRefresh]);

  useEffect(() => {
    if (!hasWorkbench && live && (eventCount > 0 || liveness === "live")) {
      triggerRefresh();
    }
  }, [eventCount, live, liveness, runId, hasWorkbench, triggerRefresh]);

  if (!live && !hasWorkbench) return null;

  return (
    <RunStreamLiveness
      labels={livenessLabels}
      liveness={liveness}
      onReconnect={reconnect}
    />
  );
}
