"use client";

import type { TaskLaunchPlacementPolicy } from "@/lib/tasks/launch-schema";
import type { useTaskLaunchIntent } from "./use-task-launch-intent";

import { useEffect, useState } from "react";

type Replacement = Readonly<{
  intentId: string;
  stateVersion: number;
  versioned?: true;
  placement?: TaskLaunchPlacementPolicy;
}>;

/** A conflict invalidates confirmation, but edits still belong to the same predecessor. */
export function useLaunchReplacement(intent: ReturnType<typeof useTaskLaunchIntent>) {
  const [draft, setReplacement] = useState<Replacement | null>(null);
  const { errorReason, refresh, versionedReceipt, receipt } = intent;
  const sameRequest = draft !== null && draft.intentId ===
    (draft.versioned ? versionedReceipt?.requestId : receipt?.intentId);
  const stale = errorReason === "launch_input_changed" || errorReason === "launch_state_changed";
  const version = draft?.versioned ? versionedReceipt?.stateVersion : receipt?.stateVersion;
  const [reviewId, setReviewId] = useState<string | null>(null);
  const requestId = versionedReceipt?.requestId ?? receipt?.intentId;

  if (draft && (!sameRequest || stale || version !== draft.stateVersion)) {
    setReplacement(null);
    setReviewId(sameRequest ? draft.intentId : null);
  }
  if (reviewId && requestId !== reviewId) setReviewId(null);

  useEffect(() => {
    if (reviewId && stale) void refresh();
  }, [refresh, reviewId, stale]);

  return {
    replacement: draft,
    preserveEdits: reviewId !== null,
    awaitingRefresh: reviewId !== null && errorReason !== null,
    setReplacement: (next: Replacement | null): void => {
      setReviewId(null);
      setReplacement(next);
    },
  };
}
