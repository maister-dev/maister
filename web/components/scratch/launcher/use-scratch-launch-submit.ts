"use client";

import type { ApiErrorBody } from "@/lib/api-error";
import type { LaunchStage } from "@/lib/runs/launch-progress";
import type { ScratchVisibility } from "@/lib/scratch-runs/visibility-contract";
import type { TaskLaunchPlacementPolicy } from "@/lib/tasks/launch-schema";
import type {
  AttachmentInput,
  ReasoningEffort,
  ScratchLaunchResponse,
  WorkMode,
} from "@/components/scratch/launcher/scratch-launcher-types";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { readApiErrorBody } from "@/lib/api-error";
import { buildMultipartOrJsonInit } from "@/lib/attachments/multipart-client";
import { readLaunchStream } from "@/lib/runs/launch-progress";
import {
  requestUuid,
  stableScratchFilesFingerprint,
} from "@/lib/scratch-runs/dialog";
import { PRODUCT_PROJECT_CONVERSATIONS_CHANGED } from "@/lib/scratch-runs/visibility-contract";
import { useLatestRef } from "@/lib/use-latest-ref";

export function useScratchLaunchSubmit({
  pending,
  setPending,
  canSubmit,
  projectId,
  baseBranch,
  branchName,
  workspaceName,
  runnerId,
  workMode,
  reasoningEffort,
  linkedTaskId,
  visibility,
  linkedIssueUrl,
  prompt,
  placementSelection,
  productSource,
  attachments,
  files,
  mcpIds,
  ruleIds,
  agentDefinitionIds,
  restrictionIds,
  projectConversation,
  onBusyChange,
  onLaunched,
  formatLauncherError,
  messages,
  setError,
  onResetPinnedPlacement,
}: {
  pending: boolean;
  setPending: (next: boolean) => void;
  canSubmit: boolean;
  projectId: string;
  baseBranch: string;
  branchName: string;
  workspaceName: string;
  runnerId: string;
  workMode: WorkMode;
  reasoningEffort: ReasoningEffort;
  linkedTaskId?: string;
  visibility: ScratchVisibility;
  linkedIssueUrl: string;
  prompt: string;
  placementSelection: string;
  productSource?: { revisionId: string; targetId: string };
  attachments: AttachmentInput[];
  files: File[];
  mcpIds: string[];
  ruleIds: string[];
  agentDefinitionIds: string[];
  restrictionIds: string[];
  projectConversation: boolean;
  onBusyChange?: (busy: boolean) => void;
  onLaunched?: (response: ScratchLaunchResponse) => void;
  formatLauncherError: (body: ApiErrorBody) => string;
  messages: {
    errorGeneric: string;
    machinePinReset: string;
    launchInterrupted: string;
  };
  setError: (next: string | null) => void;
  onResetPinnedPlacement: () => void;
}) {
  const router = useRouter();
  const [launchStage, setLaunchStage] = useState<LaunchStage | null>(null);
  const [acceptedRun, setAcceptedRun] = useState<ScratchLaunchResponse | null>(
    null,
  );
  const [stoppingAccepted, setStoppingAccepted] = useState(false);
  const launchIntent = useRef<{
    kind: "launchKey" | "requestId";
    key: string;
    fingerprint: string;
  } | null>(null);
  const launchAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  const openedRunIdRef = useRef<string | null>(null);
  const onBusyChangeRef = useLatestRef(onBusyChange);
  const busy = pending || stoppingAccepted;

  useEffect(() => {
    mountedRef.current = true;

    return () => {
      mountedRef.current = false;
      launchAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    onBusyChangeRef.current?.(busy);

    return () => {
      if (busy) onBusyChangeRef.current?.(false);
    };
  }, [busy, onBusyChangeRef]);

  function openRun(result: ScratchLaunchResponse): void {
    if (!mountedRef.current || openedRunIdRef.current === result.runId) return;
    openedRunIdRef.current = result.runId;
    launchIntent.current = null;
    setAcceptedRun(null);
    if (onLaunched) {
      onLaunched(result);
    } else {
      router.push(result.dialogUrl ?? `/scratch-runs/${result.runId}`);
    }
    window.dispatchEvent(new Event(PRODUCT_PROJECT_CONVERSATIONS_CHANGED));
    router.refresh();
  }

  async function stopAcceptedLaunch(): Promise<void> {
    if (!acceptedRun || stoppingAccepted) return;
    const target = acceptedRun;

    setStoppingAccepted(true);
    setError(null);
    try {
      const response = await fetch(
        `/api/scratch-runs/${encodeURIComponent(target.runId)}/stop`,
        { method: "POST" },
      );

      if (!mountedRef.current) return;
      if (!response.ok) {
        setError(formatLauncherError(await readApiErrorBody(response)));
      } else {
        launchIntent.current = null;
        openRun(target);
      }
    } catch {
      if (mountedRef.current) setError(messages.errorGeneric);
    } finally {
      if (mountedRef.current) setStoppingAccepted(false);
    }
  }

  async function handleSubmit(
    event: React.FormEvent<HTMLFormElement>,
  ): Promise<void> {
    event.preventDefault();
    if (submittingRef.current || !canSubmit) return;
    submittingRef.current = true;
    openedRunIdRef.current = null;
    setPending(true);
    setError(null);
    setAcceptedRun(null);

    const cleanedAttachments = attachments
      .map((attachment) => ({
        kind: attachment.kind,
        label: attachment.label.trim() || undefined,
        value: attachment.value.trim(),
      }))
      .filter((attachment) => attachment.value.length > 0);

    const explicitPlacement: TaskLaunchPlacementPolicy | undefined =
      placementSelection === "anyEligible"
        ? { kind: "anyEligible" }
        : placementSelection.startsWith("pinned:")
          ? {
              kind: "pinned",
              executionHostId: placementSelection.slice("pinned:".length),
            }
          : undefined;

    try {
      const input = {
        projectId,
        baseBranch,
        branchName:
          visibility === "project" ? branchName.trim() || undefined : undefined,
        name: workspaceName.trim() || undefined,
        runnerId,
        workMode,
        reasoningEffort,
        linkedTaskId,
        visibility,
        linkedIssueUrl: linkedIssueUrl.trim() || undefined,
        prompt: prompt.trim(),
        ...(explicitPlacement ? { placement: explicitPlacement } : {}),
        ...(productSource ? { productSource } : {}),
        attachments: cleanedAttachments,
        capabilities: {
          // skillIds omitted: scratch materializes ALL project skills (broad,
          // FR-C3); a submitted selection is ignored, so we do not send one.
          mcpIds,
          ruleIds,
          agentDefinitionIds,
          restrictionIds,
        },
      };
      const draftFingerprint = `${JSON.stringify(input)}::${stableScratchFilesFingerprint(files)}`;
      const intentKind: "launchKey" | "requestId" = projectConversation
        ? "launchKey"
        : "requestId";

      if (
        launchIntent.current?.kind !== intentKind ||
        launchIntent.current.fingerprint !== draftFingerprint
      ) {
        launchIntent.current = {
          kind: intentKind,
          key: requestUuid(),
          fingerprint: draftFingerprint,
        };
      }
      const launchPayload =
        intentKind === "launchKey"
          ? { ...input, launchKey: launchIntent.current.key }
          : { ...input, requestId: launchIntent.current.key };
      const requestInit = buildMultipartOrJsonInit(launchPayload, files);
      const controller = new AbortController();

      launchAbortRef.current = controller;
      setLaunchStage("precondition");

      const response = await fetch("/api/scratch-runs", {
        ...requestInit,
        signal: controller.signal,
      });

      // A pre-stream precondition failure short-circuits to a JSON error with
      // its HTTP status; only the staged launch is `text/event-stream`.
      if (!mountedRef.current) return;
      if (
        !(response.headers.get("content-type") ?? "").includes(
          "text/event-stream",
        )
      ) {
        const body = await readApiErrorBody(response);

        if (!mountedRef.current) return;
        const reason = body?.details?.reason ?? body?.reason;

        if (
          response.status === 409 &&
          reason === "host_ineligible" &&
          placementSelection.startsWith("pinned:")
        ) {
          setError(messages.machinePinReset);
          onResetPinnedPlacement();
        } else {
          setError(formatLauncherError(body));
        }

        return;
      }

      const streamed = await readLaunchStream<ScratchLaunchResponse>(
        response,
        (stage, event) => {
          if (!mountedRef.current) return;
          setLaunchStage(stage);
          if (event.runId) {
            const committed: ScratchLaunchResponse = {
              runId: event.runId,
              dialogUrl: event.dialogUrl ?? `/scratch-runs/${event.runId}`,
            };

            setAcceptedRun(committed);
            if (stage === "session_ready") {
              openRun(committed);
            }
          }
        },
      );

      if (!mountedRef.current || openedRunIdRef.current !== null) return;
      if (streamed.error) {
        setError(formatLauncherError(streamed.error));

        return;
      }
      if (!streamed.result) {
        setError(messages.launchInterrupted);

        return;
      }

      openRun(streamed.result);
    } catch {
      // A pre-commit user cancel (abort) GCs server-side; surface nothing.
      if (mountedRef.current && !launchAbortRef.current?.signal.aborted) {
        setError(messages.errorGeneric);
      }
    } finally {
      submittingRef.current = false;
      launchAbortRef.current = null;
      if (mountedRef.current) {
        setLaunchStage(null);
        setPending(false);
      }
    }
  }

  return {
    pending,
    launchStage,
    acceptedRun,
    setAcceptedRun,
    stoppingAccepted,
    openRun,
    stopAcceptedLaunch,
    handleSubmit,
    abortLaunch: () => launchAbortRef.current?.abort(),
  };
}
