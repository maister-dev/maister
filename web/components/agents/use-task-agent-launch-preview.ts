"use client";

import type { NodeEnforcementRefusal } from "@/lib/flows/enforcement-refusal";
import type { StoredDeliveryPolicy } from "@/lib/runs/delivery-policy";
import type {
  TaskHelperTracking,
  TaskLaunchOptionsSnapshot,
} from "@/lib/tasks/launch-options";
import type { TaskLaunchPlacementPolicy } from "@/lib/tasks/launch-schema";
import type { TaskLaunchV2Receipt } from "@/lib/tasks/launch-v2-receipt";

import { useEffect, useEffectEvent, useRef, useState } from "react";

import { nodeEnforcementRefusalSchema } from "@/lib/flows/enforcement-refusal";
import {
  isIsolationLaunchReason,
  taskLaunchPublicReason,
} from "@/lib/tasks/launch-reason";
import { taskLaunchPlacementSchema } from "@/lib/tasks/launch-schema";
import { TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE } from "@/lib/tasks/launch-v2-receipt";

export type ParsedAgentLaunchPreviewError =
  | Readonly<{ kind: "enforcement"; refusal: NodeEnforcementRefusal }>
  | Readonly<{ kind: "refusal"; reason: string }>;

export function parseAgentLaunchPreviewError(
  payload: unknown,
): ParsedAgentLaunchPreviewError | null {
  const code =
    payload &&
    typeof payload === "object" &&
    "code" in payload &&
    typeof payload.code === "string"
      ? payload.code
      : undefined;
  const details =
    payload && typeof payload === "object" && "details" in payload
      ? payload.details
      : null;
  const refusal = nodeEnforcementRefusalSchema.safeParse(details);
  const reason =
    details && typeof details === "object" && "reason" in details
      ? details.reason
      : null;

  if (refusal.success) {
    return { kind: "enforcement", refusal: refusal.data };
  }
  if (
    typeof reason === "string" &&
    (isIsolationLaunchReason(reason) || reason === "host_ineligible")
  ) {
    return {
      kind: "refusal",
      reason:
        reason === "host_ineligible"
          ? "launch_execution_host_unavailable"
          : taskLaunchPublicReason(code, reason),
    };
  }

  return null;
}

export function isValidAgentLaunchPreviewSnapshot(
  snapshot: TaskLaunchOptionsSnapshot,
  expected: {
    taskId: string;
    agentId: string;
    targetKind: "agent" | "flow";
    workspace: "none" | "repo_read" | "worktree";
  },
): boolean {
  return (
    snapshot.taskId === expected.taskId &&
    Boolean(snapshot.target) &&
    snapshot.target!.agentId === expected.agentId &&
    snapshot.target!.kind === expected.targetKind &&
    (expected.targetKind !== "agent" ||
      snapshot.target!.workspace === expected.workspace) &&
    Array.isArray(snapshot.target!.sessions) &&
    snapshot.target!.sessions.every(
      (slot) => slot && typeof slot.model === "string",
    ) &&
    Array.isArray(snapshot.target!.runners) &&
    snapshot.target!.runners.every(
      (runner) =>
        runner &&
        typeof runner.id === "string" &&
        typeof runner.model === "string",
    ) &&
    Number.isSafeInteger(snapshot.taskRevision) &&
    snapshot.taskRevision >= 0 &&
    typeof snapshot.settingsToken === "string" &&
    snapshot.settingsToken.length > 0 &&
    (snapshot.placementV2 === undefined ||
      (taskLaunchPlacementSchema.safeParse(snapshot.placementV2).success &&
        snapshot.isolation?.version === 1 &&
        Array.isArray(snapshot.isolation.slots) &&
        !snapshot.isolation.slots.some(
          (slot) => !slot || typeof slot.eligible !== "boolean",
        )))
  );
}

export function useTaskAgentLaunchPreview({
  open,
  tracking,
  versionedReceipt,
  selection,
  previewKey,
  taskId,
  agentId,
  workspace,
  targetKind,
  executionHostChoice,
  hostChoiceTouched,
  reload,
  replacementVersioned,
  replacementPlacement,
  intentPendingOwnership,
  intentHasAttempt,
  intentBusy,
  beginDiscovery,
  onTrackingOnly,
  onPreviewUnauthorized,
  onPreviewSuccess,
}: {
  open: boolean;
  tracking: boolean;
  versionedReceipt: TaskLaunchV2Receipt | null | undefined;
  selection: {
    taskId: string;
    agentId: string;
    workspace?: "none" | "repo_read" | "worktree";
    runnerId?: string;
    deliveryPolicy?: StoredDeliveryPolicy;
  };
  previewKey: string;
  taskId: string;
  agentId: string;
  workspace: "none" | "repo_read" | "worktree";
  targetKind: "agent" | "flow";
  executionHostChoice: string;
  hostChoiceTouched: boolean;
  reload: number;
  replacementVersioned: boolean;
  replacementPlacement: TaskLaunchPlacementPolicy | undefined;
  intentPendingOwnership: boolean;
  intentHasAttempt: boolean;
  intentBusy: boolean;
  beginDiscovery: () => (
    snapshot: TaskLaunchOptionsSnapshot | TaskHelperTracking,
  ) => void;
  onTrackingOnly: () => void;
  onPreviewUnauthorized: () => void;
  onPreviewSuccess: () => void;
}) {
  const previewRequestRef = useRef<AbortController | null>(null);
  const [preview, setPreview] = useState<{
    key: string;
    snapshot: TaskLaunchOptionsSnapshot;
  } | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [trackingOnly, setTrackingOnly] = useState(false);
  const [previewEnforcement, setPreviewEnforcement] = useState<Readonly<{
    key: string;
    refusal: NodeEnforcementRefusal;
  }> | null>(null);
  const [previewRefusal, setPreviewRefusal] = useState<Readonly<{
    key: string;
    reason: string;
  }> | null>(null);

  const currentPreview = preview?.key === previewKey ? preview.snapshot : null;
  const latestSnapshot = currentPreview ?? preview?.snapshot ?? null;
  const trackedPlacement =
    versionedReceipt && "placement" in versionedReceipt
      ? versionedReceipt.placement
      : versionedReceipt?.kind === "held" &&
          versionedReceipt.requestId ===
            latestSnapshot?.activeVersionedLaunch?.receipt.requestId
        ? latestSnapshot?.activeLaunchPlacement
        : undefined;
  const missingPlacement =
    versionedReceipt?.kind === "held" && !trackedPlacement;
  const trackingReady =
    tracking && Boolean(currentPreview) && !missingPlacement;
  // A legacy Flow helper accepts direct hosts only. Its versioned preview
  // explicitly negotiates enrollment and the same placement as an agent.
  const allowEnrolledHosts =
    targetKind === "agent" ||
    Boolean(latestSnapshot?.placementV2) ||
    replacementVersioned;
  const useVersionedHostChoice = hostChoiceTouched && allowEnrolledHosts;

  const handleTrackingOnly = useEffectEvent(onTrackingOnly);
  const handlePreviewUnauthorized = useEffectEvent(onPreviewUnauthorized);
  const handlePreviewSuccess = useEffectEvent(onPreviewSuccess);

  useEffect(() => {
    if (!open || intentPendingOwnership || intentHasAttempt || intentBusy)
      return;
    if (trackingReady) return;
    const controller = new AbortController();
    const reconcile = beginDiscovery();

    previewRequestRef.current = controller;
    const { deliveryPolicy, ...params } = selection;
    const query = new URLSearchParams(params);

    // Auxiliary helper widget MUST always preview with helper=1 so assigned tasks
    // keep their primary ownership and never fail with assignment drift (F10).
    query.set("helper", "1");
    if (deliveryPolicy)
      query.set("deliveryPolicy", JSON.stringify(deliveryPolicy));
    if (hostChoiceTouched && !tracking) {
      if (executionHostChoice === "anyEligible") {
        if (useVersionedHostChoice) query.set("placement", "anyEligible");
      } else if (executionHostChoice) {
        if (useVersionedHostChoice) query.set("placement", "pinned");
        query.set("executionHostId", executionHostChoice);
      }
    } else if (replacementPlacement) {
      query.set("placement", replacementPlacement.kind);
      if (replacementPlacement.kind === "pinned")
        query.set("executionHostId", replacementPlacement.executionHostId);
    }

    void fetch(`/api/task-launch-intents/options?${query}`, {
      cache: "no-store",
      signal: controller.signal,
      headers: {
        Accept: `${TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE}, application/json`,
      },
    })
      .then(async (response) => {
        if (!response.ok) {
          if (
            [401, 403, 404].includes(response.status) &&
            !controller.signal.aborted
          ) {
            setPreview(null);
            handlePreviewUnauthorized();
          }
          const payload: unknown = await response.json().catch(() => null);
          const parsedError = parseAgentLaunchPreviewError(payload);

          if (parsedError && !controller.signal.aborted) {
            if (parsedError.kind === "enforcement") {
              setPreviewEnforcement({
                key: previewKey,
                refusal: parsedError.refusal,
              });
              setPreviewRefusal(null);
            } else {
              setPreviewEnforcement(null);
              setPreviewRefusal({
                key: previewKey,
                reason: parsedError.reason,
              });
            }
            setPreviewFailed(true);

            return;
          }
          throw new Error("Agent launch preview unavailable");
        }
        const snapshot = (await response.json()) as
          | TaskLaunchOptionsSnapshot
          | TaskHelperTracking;

        if (controller.signal.aborted) return;
        if ("trackingOnly" in snapshot) {
          if (
            !snapshot.trackingOnly ||
            snapshot.taskId !== taskId ||
            !(snapshot.activeLaunch || snapshot.activeVersionedLaunch)
          )
            throw new Error("Helper tracking invalid");
          reconcile(snapshot);
          setTrackingOnly(true);
          handleTrackingOnly();
          setPreview(null);

          return;
        }

        if (
          !isValidAgentLaunchPreviewSnapshot(snapshot, {
            taskId,
            agentId,
            targetKind,
            workspace,
          })
        )
          throw new Error("Agent launch preview invalid");
        if (!controller.signal.aborted) {
          reconcile(snapshot);
          setTrackingOnly(false);
          setPreview({ key: previewKey, snapshot });
          setPreviewFailed(false);
          setPreviewEnforcement(null);
          setPreviewRefusal(null);
          handlePreviewSuccess();
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setPreviewEnforcement(null);
          setPreviewRefusal(null);
          setPreviewFailed(true);
        }
      });

    return () => {
      controller.abort();
      if (previewRequestRef.current === controller)
        previewRequestRef.current = null;
    };
  }, [
    open,
    tracking,
    trackingReady,
    selection,
    previewKey,
    taskId,
    agentId,
    workspace,
    targetKind,
    executionHostChoice,
    hostChoiceTouched,
    useVersionedHostChoice,
    reload,
    replacementPlacement,
    intentPendingOwnership,
    intentHasAttempt,
    intentBusy,
    beginDiscovery,
  ]);

  function abortPreview(): void {
    previewRequestRef.current?.abort();
    previewRequestRef.current = null;
  }

  function clearPreview(): void {
    setPreview(null);
    setTrackingOnly(false);
  }

  function markPreviewUnauthorized(): void {
    previewRequestRef.current?.abort();
    setPreview(null);
    setPreviewEnforcement(null);
    setPreviewRefusal(null);
    setPreviewFailed(true);
  }

  function clearPreviewFailure(): void {
    setPreviewFailed(false);
  }

  return {
    preview,
    currentPreview,
    latestSnapshot,
    trackedPlacement,
    missingPlacement,
    allowEnrolledHosts,
    previewFailed,
    trackingOnly,
    enforcementRefusal:
      previewEnforcement?.key === previewKey
        ? previewEnforcement.refusal
        : null,
    currentPreviewRefusal:
      previewRefusal?.key === previewKey ? previewRefusal.reason : null,
    abortPreview,
    clearPreview,
    markPreviewUnauthorized,
    clearPreviewFailure,
  };
}
