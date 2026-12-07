"use client";

import type { ReactElement } from "react";
import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { AuthoredFlowPackageFile } from "@/lib/catalog/authored-types";
import type { ScratchFlowActionResultPayload } from "@/lib/scratch-runs/transcript";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { TrashIcon } from "@heroicons/react/24/outline";
import clsx from "clsx";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import {
  ImageAttachButton,
  PastedImageStrip,
} from "@/components/attachments/pasted-image-strip";
import { useImagePaste } from "@/components/attachments/use-image-paste";
import { CapabilityComposer } from "@/components/capabilities/capability-composer";
import {
  ScratchConversation,
  type ScratchHeaderInfo,
} from "@/components/scratch/scratch-conversation";
import { SCRATCH_FILE_LIMITS } from "@/lib/attachments/clipboard-images";
import {
  FlowAssistantActionResult,
  type FlowAssistantActionResultLabels,
} from "@/components/studio/flow-assistant-action-result";
import { apiErrorText, readApiError } from "@/lib/api-error";
import { buildMultipartOrJsonInit } from "@/lib/attachments/multipart-client";
import { buildPackageCapabilityCatalog } from "@/lib/capabilities/package-catalog";
import { type LaunchStage, readLaunchStream } from "@/lib/runs/launch-progress";
import { useRunStream } from "@/lib/use-run-stream";
import { RunStreamValueProvider } from "@/components/runs/run-stream-provider";

export type StudioAiTabLabels = {
  intro: string;
  promptPlaceholder: string;
  launch: string;
  launching: string;
  drop: string;
  lockRequired: string;
  runner: string;
  loadingRunners: string;
  noRunners: string;
  saveCurrentChanges: string;
  actionResult: FlowAssistantActionResultLabels;
};

type RunnerOption = {
  id: string;
  label: string;
  adapter: string;
  model: string | null;
  isDefault: boolean;
};

// M36 Phase 5 (ADR-097) T5.7: the bottom AI authoring assistant panel. ONE ACP
// run per editor tab — the run id is held in this component's state for the
// editor mount's lifetime, so editor refreshes never relaunch it. A 2nd browser
// tab generates a fresh lock session that does NOT hold the working-dir lock, so
// its launch is refused server-side (assertHoldsLock) — no 2nd assistant for the
// same holder. Reuses
// ScratchConversation for the transcript + inline HITL + SSE, and the run's
// live stream to drive: (a) the editor "AI working" read-only while a turn is in
// flight, and (b) the diff/canvas refresh after assistant writes.
export function StudioAiTab({
  packageId,
  sessionId,
  canManage,
  labels,
  focusPath,
  files,
  onBeforeSend,
  onBusyChange,
  onActivity,
  onHeaderInfo,
}: {
  packageId: string;
  sessionId: string;
  canManage: boolean;
  labels: StudioAiTabLabels;
  focusPath?: string | null;
  // The live package files — the source for the first-prompt `/`-autosuggest
  // capability catalog (skills derived client-side; the editor is project-less).
  files: AuthoredFlowPackageFile[];
  // Resolved before launch posts: the host flushes unsaved editor buffer edits to
  // disk so the assistant reads the latest flow; returning false aborts the send.
  onBeforeSend?: () => Promise<boolean>;
  // Lift "assistant turn in flight" so the editor goes read-only ("AI working").
  onBusyChange: (busy: boolean) => void;
  // Bumped on every assistant stream event so the editor re-reads the working
  // dir (canvas + the git-diff drawer's changed-count) — reuses diffRefresh.
  onActivity: () => void;
  // Lifts the run status + token-budget meter to the host's collapsible panel
  // header (null when no run is active).
  onHeaderInfo?: (info: ScratchHeaderInfo | null) => void;
}): ReactElement {
  const t = useTranslations("apiErrors");
  const tScratch = useTranslations("scratch");
  const [runId, setRunId] = useState<string | null>(null);
  const [prompt, setPrompt] = useState("");
  const [launching, setLaunching] = useState(false);
  const composerContainerRef = useRef<HTMLDivElement>(null);
  const [launchStage, setLaunchStage] = useState<LaunchStage | null>(null);
  const [dropping, setDropping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [runners, setRunners] = useState<RunnerOption[]>([]);
  const [selectedRunnerId, setSelectedRunnerId] = useState<string>("");
  const [loadingRunners, setLoadingRunners] = useState(true);

  // Share the run's activity stream with the conversation and editor.
  const stream = useRunStream(runId, { retain: false });
  const { eventCount } = stream;
  const adapter = useMemo<AdapterId>(
    () =>
      (runners.find((runner) => runner.id === selectedRunnerId)?.adapter ??
        "claude") as AdapterId,
    [runners, selectedRunnerId],
  );
  const promptCatalog = useMemo(
    () => buildPackageCapabilityCatalog(files, adapter),
    [files, adapter],
  );
  // Unsaved buffer edits no longer block the assistant — `onBeforeSend` flushes
  // them to disk first (see launch + ScratchConversation). Only the lock gates.
  const sendDisabledReason = !canManage ? labels.lockRequired : null;
  const focus = useMemo(
    () => (focusPath ? { path: focusPath } : {}),
    [focusPath],
  );
  const messageBodyExtras = useMemo(
    () => ({
      sessionId,
      intent: "auto",
      focus,
    }),
    [focus, sessionId],
  );

  const ensureLockHeld = useCallback(async (): Promise<boolean> => {
    const res = await fetch(
      `/api/studio/local-packages/${packageId}/lock-refresh`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId, mode: "acquire" }),
      },
    );

    if (!res.ok) {
      setError(await readApiError(res, t));

      return false;
    }

    const lock = (await res.json()) as { heldByMe?: boolean };

    if (lock.heldByMe !== true) {
      setError(labels.lockRequired);

      return false;
    }

    return true;
  }, [labels.lockRequired, packageId, sessionId, t]);

  useEffect(() => {
    let cancelled = false;

    async function loadRunners(): Promise<void> {
      setLoadingRunners(true);

      try {
        const res = await fetch(
          `/api/studio/local-packages/${packageId}/assistant/runners`,
        );

        if (!res.ok) {
          setError(await readApiError(res, t));

          return;
        }

        const body = (await res.json()) as {
          runners: RunnerOption[];
          defaultRunnerId: string | null;
        };

        if (cancelled) return;
        setRunners(body.runners);
        setSelectedRunnerId(
          body.defaultRunnerId &&
            body.runners.some((runner) => runner.id === body.defaultRunnerId)
            ? body.defaultRunnerId
            : (body.runners[0]?.id ?? ""),
        );
      } catch {
        if (!cancelled) setError(t("requestFailed"));
      } finally {
        if (!cancelled) setLoadingRunners(false);
      }
    }

    void loadRunners();

    return () => {
      cancelled = true;
    };
  }, [packageId, t]);

  const reportHeader = useCallback(
    (info: ScratchHeaderInfo | null): void => {
      onBusyChange(info?.status === "Running" || info?.status === "Starting");
      onHeaderInfo?.(info);
    },
    [onBusyChange, onHeaderInfo],
  );

  // The conversation publishes the busy state from its own detail snapshot.
  // Stream ticks also invalidate the working directory shown in the editor.
  const lastTickRef = useRef(0);

  useEffect(() => {
    if (!runId) return;
    if (eventCount === lastTickRef.current) return;
    lastTickRef.current = eventCount;
    onActivity();
  }, [eventCount, runId, onActivity]);

  // Turn end (run gone / tab closed) must not strand the editor read-only.
  useEffect(() => {
    if (!runId) onBusyChange(false);
  }, [runId, onBusyChange]);

  // No run → clear the host panel-header status/usage summary.
  useEffect(() => {
    if (!runId) onHeaderInfo?.(null);
  }, [runId, onHeaderInfo]);

  const filePaste = useImagePaste({
    limits: SCRATCH_FILE_LIMITS,
    disabled: !canManage || launching,
  });

  const launch = useCallback(async (): Promise<void> => {
    const trimmed = prompt.trim();

    if (
      trimmed.length === 0 ||
      launching ||
      sendDisabledReason !== null ||
      selectedRunnerId.length === 0
    ) {
      return;
    }
    setLaunching(true);
    setLaunchStage(null);
    setError(null);

    try {
      if (!(await ensureLockHeld())) return;
      if (onBeforeSend && !(await onBeforeSend())) return;

      const payload = {
        sessionId,
        prompt: trimmed,
        runnerId: selectedRunnerId,
        intent: "auto" as const,
        focus,
      };
      const init = buildMultipartOrJsonInit(payload, filePaste.files);
      const res = await fetch(
        `/api/studio/local-packages/${packageId}/assistant`,
        init,
      );

      // A pre-stream gate failure short-circuits to a JSON error with its HTTP
      // status; only the staged launch is `text/event-stream` (ADR-110 addendum).
      if (
        !(res.headers.get("content-type") ?? "").includes("text/event-stream")
      ) {
        setError(await readApiError(res, t));

        return;
      }

      // Clear optimistically once the stream is accepted, but snapshot the
      // draft and files so any pre-session failure or truncated stream restores them.
      const savedPrompt = trimmed;
      const savedFiles = filePaste.clearFiles();
      let sessionReady = false;
      const restoreOptimistic = () => {
        if (sessionReady) return;
        setPrompt((current) => (current.length > 0 ? current : savedPrompt));
        filePaste.restoreFiles(savedFiles);
      };

      setPrompt("");

      try {
        // `session_ready` surfaces `runId` BEFORE the first turn streams — set it
        // immediately so the conversation view (live SSE + working badge) mounts
        // while turn 1 is still running, instead of after the whole turn.
        const streamed = await readLaunchStream<{ runId: string }>(
          res,
          (stage, event) => {
            setLaunchStage(stage);
            if (stage !== "session_ready" || !event.runId) return;
            sessionReady = true;
            setRunId(event.runId);
            // The first turn is already running against the working dir at
            // session_ready; mark the editor read-only NOW so user edits cannot
            // race turn 1, instead of waiting for the first run-SSE refresh tick.
            onBusyChange(true);
            onActivity();
          },
        );

        if (streamed.error) {
          restoreOptimistic();
          setError(apiErrorText(streamed.error, t));

          return;
        }
        if (streamed.result?.runId) {
          setRunId(streamed.result.runId);
          onActivity();
        } else if (!sessionReady) {
          restoreOptimistic();
          setError(t("requestFailed"));
        }
      } catch {
        restoreOptimistic();
        setError(t("requestFailed"));
      }
    } catch {
      setError(t("requestFailed"));
    } finally {
      setLaunching(false);
      setLaunchStage(null);
    }
  }, [
    prompt,
    launching,
    sendDisabledReason,
    selectedRunnerId,
    packageId,
    sessionId,
    focus,
    t,
    onActivity,
    onBusyChange,
    onBeforeSend,
    ensureLockHeld,
    filePaste,
  ]);

  // Drop the assistant run: terminate its (possibly idle/dead) supervisor
  // session and mark it Abandoned, freeing its assistant-pool slot. Clears the
  // run id so the panel returns to the launch state. Authorized server-side by
  // created_by_user_id (no editor lock required).
  const dropRun = useCallback(async (): Promise<void> => {
    if (!runId || dropping) return;
    setDropping(true);
    setError(null);

    try {
      const res = await fetch(`/api/scratch-runs/${runId}/discard`, {
        method: "POST",
      });

      if (!res.ok) {
        setError(await readApiError(res, t));

        return;
      }

      setRunId(null);
      onBusyChange(false);
      onActivity();
    } catch {
      setError(t("requestFailed"));
    } finally {
      setDropping(false);
    }
  }, [runId, dropping, t, onBusyChange, onActivity]);

  const renderFlowActionResult = useCallback(
    (payload: ScratchFlowActionResultPayload): ReactElement => (
      <FlowAssistantActionResult
        labels={labels.actionResult}
        payload={payload}
      />
    ),
    [labels.actionResult],
  );
  const launchDisabled =
    sendDisabledReason !== null ||
    launching ||
    loadingRunners ||
    selectedRunnerId.length === 0 ||
    prompt.trim().length === 0;

  if (runId) {
    return (
      <div className="flex h-full min-h-0 flex-col" data-testid="studio-ai-tab">
        <div className="flex items-center justify-end border-b border-line px-2 py-1">
          <Button
            aria-label={labels.drop}
            data-testid="studio-ai-drop"
            disabled={dropping}
            size="sm"
            title={labels.drop}
            type="button"
            variant="danger-soft"
            onClick={() => void dropRun()}
          >
            <TrashIcon className="size-4" />
          </Button>
        </div>
        <div className="min-h-0 flex-1">
          <RunStreamValueProvider runId={runId} stream={stream}>
            <ScratchConversation
              canAct
              compact
              attachmentsEnabled={false}
              fileAttachmentsEnabled
              interruptEndpoint={`/api/studio/local-packages/${packageId}/assistant/${runId}/interrupt`}
              messageBodyExtras={messageBodyExtras}
              messageEndpoint={`/api/studio/local-packages/${packageId}/assistant/${runId}/messages`}
              recoverEndpoint={null}
              renderFlowActionResult={renderFlowActionResult}
              runId={runId}
              sendDisabledReason={sendDisabledReason}
              onBeforeSend={onBeforeSend}
              onHeaderInfo={reportHeader}
              onMessageSettled={onActivity}
            />
          </RunStreamValueProvider>
        </div>
        {error ? (
          <p
            className="border-t border-danger-line bg-danger-soft px-3 py-2 font-mono text-[11px] text-danger"
            data-testid="studio-ai-error"
            role="alert"
          >
            {error}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className="flex h-full min-h-0 flex-col gap-3 p-4"
      data-testid="studio-ai-tab"
    >
      <p className="text-[13px] leading-[1.55] text-ink-2">{labels.intro}</p>
      {!canManage ? (
        <p
          className="rounded-lg border border-amber-line bg-amber-soft px-3 py-2 font-mono text-[11px] text-amber"
          data-testid="studio-ai-lock-required"
          role="status"
        >
          {labels.lockRequired}
        </p>
      ) : null}
      <SelectField
        disabled={
          !canManage || launching || loadingRunners || runners.length === 0
        }
        label={labels.runner}
        options={[
          ...runners.map((runner) => ({
            value: String(runner.id),
            label: runner.label,
          })),
        ]}
        size="sm"
        testId="studio-ai-runner"
        value={selectedRunnerId}
        onChange={(nextValue) => setSelectedRunnerId(nextValue)}
      />
      {loadingRunners || runners.length === 0 ? (
        <p
          className="font-mono text-[11px] text-mute"
          data-testid="studio-ai-runner-status"
        >
          {loadingRunners ? labels.loadingRunners : labels.noRunners}
        </p>
      ) : null}
      <PastedImageStrip
        disabled={!canManage || launching}
        errorReason={filePaste.errorReason}
        files={filePaste.files}
        limits={{ maxFiles: 10, maxFileMiB: 25, maxTotalMiB: 100 }}
        previews={filePaste.previews}
        returnFocusContainerRef={composerContainerRef}
        onDismissError={filePaste.clearError}
        onRemove={filePaste.removeFile}
      />
      <div
        ref={composerContainerRef}
        className={clsx(
          "relative flex min-h-0 flex-1 flex-col gap-2",
          filePaste.isDragging && "rounded-lg ring-2 ring-inset ring-amber-line",
        )}
        onDragLeave={filePaste.handleDragLeave}
        onDragOver={filePaste.handleDragOver}
        onDrop={filePaste.handleDrop}
        onPaste={filePaste.handlePaste}
      >
        <CapabilityComposer
          agent={adapter}
          ariaLabel={labels.promptPlaceholder}
          catalog={promptCatalog}
          className="min-h-0 flex-1 w-full overflow-y-auto rounded-lg border border-line bg-paper px-3.5 py-3 font-mono text-[13px] leading-[1.35] text-ink outline-none transition focus:border-amber focus:shadow-[0_0_0_3px_var(--amber-soft)] placeholder:text-mute disabled:opacity-50"
          disabled={!canManage || launching}
          labels={{
            placeholder: labels.promptPlaceholder,
            unsupportedBadge: tScratch("composerUnsupported"),
          }}
          testId="studio-ai-prompt"
          value={prompt}
          onChange={(nextValue) => {
            filePaste.clearError();
            setPrompt(nextValue);
          }}
          onDropFiles={(dropped) => void filePaste.addFiles(dropped, "drop")}
          onPasteFiles={(pasted) => void filePaste.addFiles(pasted, "paste")}
          onSubmitShortcut={() => {
            if (!launchDisabled) void launch();
          }}
        />
        <div className="flex shrink-0 items-center justify-between gap-2">
          <ImageAttachButton
            accept="*/*"
            disabled={!canManage || launching}
            variant="file"
            onFiles={(picked) => void filePaste.addFiles(picked, "picker")}
          />
          <Button
            data-testid="studio-ai-launch"
            disabled={launchDisabled}
            size="sm"
            type="button"
            variant="primary"
            onClick={() => void launch()}
          >
            {launching
              ? launchStage
                ? tScratch(`launchStage.${launchStage}`)
                : labels.launching
              : labels.launch}
          </Button>
        </div>
      </div>
      {error ? (
        <p
          className="rounded-lg border border-danger-line bg-danger-soft px-3 py-2 font-mono text-[11px] text-danger"
          data-testid="studio-ai-error"
          role="alert"
        >
          {error}
        </p>
      ) : null}
    </div>
  );
}
