"use client";

import type {
  ComposerAttachment,
  ScratchDetail,
  ScratchDialogStatus,
} from "@/lib/scratch-runs/dialog";
import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { ProjectCapabilityCatalogEntry } from "@/lib/capabilities/project-catalog";
import type { RunningLiveCommand } from "@/lib/capabilities/running-catalog";
import type { ReactElement } from "react";
import type { HitlErrorMessage } from "@/lib/ui-error-message";
import type { ScratchFlowActionResultPayload } from "@/lib/scratch-runs/transcript";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUturnLeftIcon,
  ExclamationTriangleIcon,
} from "@heroicons/react/24/outline";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import clsx from "clsx";

import { isAcpContextFailureReason } from "../../../runtime/acp-context-failure";

import { StatusChip, type StatusChipTone } from "@/components/ui/status-chip";
import { Button } from "@/components/ui/button";
import { RunStreamLiveness } from "@/components/feedback/run-stream-liveness";
import {
  ScratchTranscript,
  type TranscriptLabels,
} from "@/components/scratch/scratch-transcript";
import {
  MessageImageAttachments,
  type DialogueAttachmentSummary,
} from "@/components/attachments/message-image-attachments";
import { LessonExtraction } from "@/components/brain/lesson-extraction";
import { TranscriptCanvas } from "@/components/run-transcript/transcript-canvas";
import { ScratchComposer } from "@/components/scratch/scratch-composer";
import { ScratchBranchDialog } from "@/components/scratch/scratch-branch-dialog";
import { useScratchDetailPage } from "@/components/scratch/use-scratch-detail-page";
import { livePreviewDraftReceipt } from "@/lib/product-workspace/live-preview-draft";
import { ScratchPermissionPanel } from "@/components/scratch/scratch-permission-panel";
import { ContextLimitMessage } from "@/components/runs/context-limit-message";
import {
  TerminalCauseNotice,
  type TerminalCauseLabels,
} from "@/components/runs/terminal-cause-notice";
import {
  attachmentSummary,
  canCompose,
  canSendWhileBusy,
  errorText,
  pendingStartupStage,
  recoverErrorText,
  hitlErrorText,
  queuedMessageUnsendable,
} from "@/lib/scratch-runs/dialog";
import { buildRunningCommandCatalog } from "@/lib/capabilities/running-catalog";
import { getAdapterSupportById } from "@/lib/acp-runners/adapter-support";
import { useRunPageStream } from "@/components/runs/run-stream-provider";
import { ContextUsageMeter } from "@/components/runs/context-usage-meter";
import {
  contextTranscriptRevision,
  latestContextSnapshot,
  type ContextSnapshot,
} from "@/lib/runs/context-snapshot";
import { isLiveRunStatus } from "@/lib/runs/live-inspector";
import { useCoalescedRefresh } from "@/lib/runs/use-coalesced-refresh";
import { apiErrorText, readApiErrorBody } from "@/lib/api-error";
import { isStaleViewErrorCode } from "@/lib/ui-error-message";
import { PRODUCT_PROJECT_CONVERSATIONS_CHANGED } from "@/lib/scratch-runs/visibility-contract";
import {
  canReplayHitlAnswer,
  isPendingHitlDeliveryState,
  isStoredAnswerDeliveryReason,
} from "@/lib/hitl-response-contract";

const DETAIL_REFRESH_COALESCE_MS = 250;
// Matches runtime/object-integrity.ts MAX_OBJECT_RESPONSE_BYTES without pulling
// Buffer-using helpers into the client bundle.
const MAX_INLINE_IMAGE_PREVIEW_BYTES = 8 * 1024 * 1024;

const shell =
  "rounded-lg border border-line-soft bg-[color-mix(in_oklab,var(--ivory)_35%,var(--paper))]";

// Lifted so a compact/docked host (Flow Studio) can render the run status +
// token-budget meter on its own collapsible panel header (visible even when the
// conversation body is collapsed), instead of the in-body header below.
export type ScratchHeaderInfo = {
  status: ScratchDialogStatus;
  statusLabel: string;
  context: ContextSnapshot | null;
};

function scratchStatusTone(status: ScratchDialogStatus): StatusChipTone {
  switch (status) {
    case "WaitingForUser":
    case "Review":
      return "info";
    case "Running":
    case "Starting":
    case "NeedsInput":
      return "attention";
    case "Done":
      return "good";
    case "Crashed":
      return "danger";
    case "Abandoned":
      return "muted";
  }
}

// The live conversation center for a scratch run (M35 T3.2/T3.4): owns the
// SSE-triggered detail refresh and the send / recover / HITL handlers, and
// composes the transcript, permission panel, and composer. The former sidebar
// (context, capabilities, diff, promote, lifecycle actions) now lives in the
// shared run inspector + workbench rendered by the scratch layout.
type ScratchConversationProps = {
  runId: string;
  canAct: boolean;
  lessonAudience?: "project" | "personal";
  compact?: boolean;
  productPresentation?: boolean;
  runnerLabel?: string;
  messageEndpoint?: string;
  messageBodyExtras?: Record<string, unknown>;
  attachmentsEnabled?: boolean;
  fileAttachmentsEnabled?: boolean;
  recoverEndpoint?: string | null;
  interruptEndpoint?: string;
  sendDisabledReason?: string | null;
  renderFlowActionResult?: (
    payload: ScratchFlowActionResultPayload,
  ) => ReactElement | null;
  // Resolved before each turn is posted; returning false aborts the send (e.g.
  // the studio editor flushes unsaved buffer edits to disk and bails on failure).
  onBeforeSend?: () => Promise<boolean>;
  onMessageSettled?: () => void;
  onHeaderInfo?: (info: ScratchHeaderInfo | null) => void;
};

export function ScratchConversation(
  props: ScratchConversationProps,
): ReactElement {
  return <ScratchConversationView key={props.runId} {...props} />;
}

function ScratchConversationView({
  runId,
  canAct,
  lessonAudience,
  compact = false,
  productPresentation = false,
  runnerLabel,
  messageEndpoint,
  messageBodyExtras,
  attachmentsEnabled = true,
  fileAttachmentsEnabled,
  recoverEndpoint,
  interruptEndpoint,
  sendDisabledReason = null,
  renderFlowActionResult,
  onBeforeSend,
  onMessageSettled,
  onHeaderInfo,
}: ScratchConversationProps): ReactElement {
  const t = useTranslations("scratch");
  const tApiErrors = useTranslations("apiErrors");
  const tRun = useTranslations("run");
  const tHistory = useTranslations("runPeek");
  const tPreview = useTranslations("livePreview");
  const router = useRouter();
  const { detail, page, loading, failure, refresh, navigate } =
    useScratchDetailPage(runId);
  const historyNavigation = useRef<HTMLDivElement>(null);
  const restoreNavigationFocus = useRef(false);
  const navigateHistory = (target: Parameters<typeof navigate>[0]): void => {
    restoreNavigationFocus.current =
      historyNavigation.current?.contains(document.activeElement) === true;
    void navigate(target);
  };

  useEffect(() => {
    if (loading || !restoreNavigationFocus.current) return;
    restoreNavigationFocus.current = false;
    if (document.activeElement === document.body)
      historyNavigation.current?.focus({ preventScroll: true });
  }, [loading, page]);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [branchDraft, setBranchDraft] = useState<{
    message: ScratchDetail["messages"][number];
    attachments: ScratchDetail["attachments"];
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hitlError, setHitlError] = useState<
    | {
        requestKey: string;
        terminal: boolean;
        descriptor: HitlErrorMessage;
        // The response's `details.reason`: the UI branches on the contract,
        // never on the copy key it resolved to.
        reason: string | null;
      }
    | {
        requestKey: string;
        terminal: false;
        key: "deliveryUnconfirmed";
      }
    | null
  >(null);
  const [pendingHitlKey, setPendingHitlKey] = useState<string | null>(null);
  // ADR-182: how the last message sent while the agent was busy reached it.
  const [deliveryNotice, setDeliveryNotice] = useState<
    "steered" | "queued" | null
  >(null);
  const activeRunId = useRef(runId);

  const currentHitlRequestKey =
    detail?.run.id === runId && detail.pendingHitl
      ? `${runId}:${detail.pendingHitl.hitlRequestId}`
      : null;
  const activeHitlRequestKey = useRef(currentHitlRequestKey);
  const latestHitlRequestKey = useRef(currentHitlRequestKey);
  const [lastHitlRequestKey, setLastHitlRequestKey] = useState(
    currentHitlRequestKey,
  );

  if (
    currentHitlRequestKey !== null &&
    currentHitlRequestKey !== lastHitlRequestKey
  ) {
    setLastHitlRequestKey(currentHitlRequestKey);
  }

  useEffect(() => {
    activeRunId.current = runId;
    activeHitlRequestKey.current = currentHitlRequestKey;
    if (currentHitlRequestKey !== null)
      latestHitlRequestKey.current = currentHitlRequestKey;
  }, [runId, currentHitlRequestKey]);
  const [localAnswer, setLocalAnswer] = useState<{
    requestKey: string;
    payload: NonNullable<ScratchDetail["pendingHitl"]>["storedResponse"];
  } | null>(null);
  const [projectCatalogState, setProjectCatalogState] = useState<{
    key: string;
    capabilities: ProjectCapabilityCatalogEntry[];
  }>({ key: "", capabilities: [] });
  const [liveCommandsState, setLiveCommandsState] = useState<{
    runId: string;
    commands: RunningLiveCommand[];
  }>({ runId: "", commands: [] });
  const {
    eventCount,
    context: streamedContext,
    liveness,
    reconnect,
  } = useRunPageStream(runId, true);
  const transcriptRevision = contextTranscriptRevision(streamedContext);
  const resolvedMessageEndpoint =
    messageEndpoint ?? `/api/scratch-runs/${runId}/messages`;
  const resolvedRecoverEndpoint =
    recoverEndpoint === undefined
      ? `/api/scratch-runs/${runId}/recover`
      : recoverEndpoint;
  const resolvedInterruptEndpoint =
    interruptEndpoint ?? `/api/scratch-runs/${runId}/interrupt`;

  const loadDetail = useCallback((): Promise<void> => {
    setError(null);

    return refresh();
  }, [refresh]);

  const composerAgent: AdapterId = useMemo(() => {
    const rawAgent =
      detail?.run.capabilityAgent ??
      detail?.run.runnerSnapshot?.capabilityAgent ??
      "claude";

    return getAdapterSupportById(rawAgent)?.id ?? "claude";
  }, [
    detail?.run.capabilityAgent,
    detail?.run.runnerSnapshot?.capabilityAgent,
  ]);
  const projectSlug = detail?.run.projectSlug ?? null;
  const detailDialogStatus = detail?.scratch.dialogStatus ?? null;
  const catalogKey = projectSlug ? `${projectSlug}:${composerAgent}` : "";

  useEffect(() => {
    if (!projectSlug) return;

    const encodedProjectSlug = encodeURIComponent(projectSlug);
    const controller = new AbortController();

    async function loadProjectCapabilities(): Promise<void> {
      const catalogResponse = await fetch(
        `/api/projects/${encodedProjectSlug}/capability-catalog?agent=${encodeURIComponent(composerAgent)}`,
        { signal: controller.signal },
      );

      if (controller.signal.aborted) return;
      const catalogPayload = catalogResponse.ok
        ? ((await catalogResponse.json()) as {
            capabilities?: ProjectCapabilityCatalogEntry[];
          })
        : { capabilities: [] };

      if (controller.signal.aborted) return;
      setProjectCatalogState({
        key: `${projectSlug}:${composerAgent}`,
        capabilities: catalogPayload.capabilities ?? [],
      });
    }

    void loadProjectCapabilities().catch(() => {
      if (controller.signal.aborted) return;
      setProjectCatalogState({
        key: `${projectSlug}:${composerAgent}`,
        capabilities: [],
      });
      setError(t("errorGeneric"));
    });

    return () => controller.abort();
  }, [projectSlug, composerAgent]);

  useEffect(() => {
    if (!projectSlug) return;

    const controller = new AbortController();

    async function loadLiveCommands(): Promise<void> {
      const commandsResponse = await fetch(
        `/api/scratch-runs/${runId}/commands`,
        {
          signal: controller.signal,
        },
      );

      if (controller.signal.aborted) return;
      const commandsPayload = commandsResponse.ok
        ? ((await commandsResponse.json()) as {
            commands?: RunningLiveCommand[];
          })
        : { commands: [] };

      if (controller.signal.aborted) return;
      setLiveCommandsState({
        runId,
        commands: commandsPayload.commands ?? [],
      });
    }

    void loadLiveCommands().catch(() => {
      if (controller.signal.aborted) return;
      setLiveCommandsState({ runId, commands: [] });
      setError(t("errorGeneric"));
    });

    return () => controller.abort();
  }, [projectSlug, runId, detailDialogStatus]);

  const commandCatalog = useMemo(() => {
    if (!projectSlug) return [];
    const capabilities =
      projectCatalogState.key === catalogKey
        ? projectCatalogState.capabilities
        : [];
    const commands =
      liveCommandsState.runId === runId ? liveCommandsState.commands : [];

    return buildRunningCommandCatalog(commands, capabilities, composerAgent);
  }, [
    catalogKey,
    composerAgent,
    liveCommandsState,
    projectCatalogState,
    projectSlug,
    runId,
  ]);

  const triggerDetailRefresh = useCoalescedRefresh(
    refresh,
    DETAIL_REFRESH_COALESCE_MS,
    runId,
  );

  useEffect(() => {
    if (eventCount === 0 && transcriptRevision === null) return;

    triggerDetailRefresh();
  }, [eventCount, transcriptRevision, triggerDetailRefresh]);

  const attachmentsByMessage = useMemo(() => {
    const result = new Map<string, ScratchDetail["attachments"]>();

    for (const attachment of detail?.attachments ?? []) {
      if (!attachment.messageId) continue;
      const list = result.get(attachment.messageId) ?? [];

      list.push(attachment);
      result.set(attachment.messageId, list);
    }

    return result;
  }, [detail?.attachments]);
  const globalAttachments =
    detail?.attachments.filter((attachment) => !attachment.messageId) ?? [];
  const status = detail?.scratch.dialogStatus ?? "Starting";
  const reportedStatus = detail?.scratch.dialogStatus;
  const context = latestContextSnapshot(
    detail?.context ?? null,
    streamedContext ?? null,
  );

  // A notice describes the turn that was running when its message was sent;
  // the next turn (a dispatched queued message) must not inherit it.
  const [noticeStatus, setNoticeStatus] = useState(status);

  if (noticeStatus !== status) {
    setNoticeStatus(status);
    if (!canSendWhileBusy(status)) setDeliveryNotice(null);
  }

  useEffect(() => {
    if (!reportedStatus) {
      if (failure === "unavailable") onHeaderInfo?.(null);

      return;
    }
    onHeaderInfo?.({
      status: reportedStatus,
      statusLabel: t(`status.${reportedStatus}`),
      context,
    });
  }, [reportedStatus, context, failure, onHeaderInfo, t]);
  const transcriptLabels: TranscriptLabels = {
    thinking: t("thinking"),
    rawEvent: t("rawEvent"),
    input: t("toolInput"),
    result: t("toolResult"),
    copy: t("copy"),
    copied: t("copied"),
    toolCount: (name, count) => t("toolCount", { name, count }),
    clearedHistory: (count) => t("clearedHistory", { count }),
    hookTrip: ({ rule, disposition }) =>
      t("hookTripNotice", { rule, disposition }),
    deliveryBadge: (delivery) =>
      delivery === "steered"
        ? t("deliverySteeredBadge")
        : queuedMessageUnsendable(status, detail?.run.status)
          ? t("deliveryNotSentBadge")
          : t("deliveryQueuedBadge"),
  };
  const quickReplies = canCompose(status, detail?.run.status)
    ? (detail?.messagePage?.quickReplies ?? [])
    : [];
  const renderMessageAttachments = useCallback(
    (messageId: string) => {
      const list = attachmentsByMessage.get(messageId) ?? [];

      if (list.length === 0) return null;

      const imageAttachments: DialogueAttachmentSummary[] = [];
      const otherAttachments: typeof list = [];

      for (const attachment of list) {
        if (
          attachment.kind === "uploaded_file" &&
          !attachment.livePreviewCapture &&
          (attachment.mimeType === "image/png" ||
            attachment.mimeType === "image/jpeg") &&
          (attachment.byteSize === null ||
            attachment.byteSize <= MAX_INLINE_IMAGE_PREVIEW_BYTES)
        ) {
          imageAttachments.push({
            id: attachment.id,
            fileName: attachment.fileName ?? attachment.label ?? "image",
            mimeType: attachment.mimeType,
            byteSize: attachment.byteSize ?? 0,
            previewUrl: `/api/scratch-runs/${encodeURIComponent(runId)}/attachments/${encodeURIComponent(attachment.id)}/preview`,
          });
        } else {
          otherAttachments.push(attachment);
        }
      }

      return (
        <>
          {imageAttachments.length > 0 ? (
            <MessageImageAttachments attachments={imageAttachments} />
          ) : null}
          {otherAttachments.length > 0 ? (
            <ul className="mt-2 flex list-none flex-col gap-1 p-0">
              {otherAttachments.map((attachment) => (
                <li
                  key={attachment.id}
                  className="rounded-md border border-line bg-paper/70 px-2 py-1 font-mono text-[10.5px] text-mute"
                >
                  {attachment.livePreviewCapture ? (
                    <a
                      className="underline focus-visible:ring-2"
                      href={`/api/scratch-runs/${encodeURIComponent(runId)}/captures/${encodeURIComponent(attachment.id)}`}
                      rel="noopener noreferrer"
                      target="_blank"
                    >
                      {tPreview(
                        "openCapture",
                        attachment.livePreviewCapture.viewport,
                      )}
                    </a>
                  ) : attachment.kind === "uploaded_file" ? (
                    <a
                      className="underline focus-visible:ring-2"
                      download={attachment.fileName ?? undefined}
                      href={`/api/scratch-runs/${encodeURIComponent(runId)}/attachments/${encodeURIComponent(attachment.id)}/preview?view=original`}
                    >
                      {attachmentSummary(attachment)}
                    </a>
                  ) : (
                    <>
                      {attachment.kind}: {attachmentSummary(attachment)}
                    </>
                  )}
                </li>
              ))}
            </ul>
          ) : null}
        </>
      );
    },
    [attachmentsByMessage, runId, tPreview],
  );

  const sendMessage = useCallback(
    async (payload: {
      content: string;
      attachments: ComposerAttachment[];
      files: File[];
      requestId?: string;
    }): Promise<boolean> => {
      if (onBeforeSend && !(await onBeforeSend())) return false;
      setPendingAction("send");
      setError(null);

      const attachments = payload.attachments
        .map((attachment) => ({
          kind: attachment.kind,
          label: attachment.label.trim() || undefined,
          value: attachment.value.trim(),
        }))
        .filter((attachment) => attachment.value.length > 0);

      try {
        const body = {
          content: payload.content,
          ...(attachments.length > 0 ? { attachments } : {}),
          ...(messageEndpoint === undefined && payload.requestId
            ? { requestId: payload.requestId }
            : {}),
          ...(messageBodyExtras ?? {}),
        };
        const requestInit: RequestInit =
          payload.files.length > 0
            ? (() => {
                const formData = new FormData();

                formData.set("payload", JSON.stringify(body));
                for (const [index, file] of payload.files.entries()) {
                  formData.append("files", file);
                  const receipt = livePreviewDraftReceipt(file);

                  if (receipt)
                    formData.set(`livePreviewCapture.${index}`, receipt);
                }

                return { method: "POST", body: formData };
              })()
            : {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
              };
        const response = await fetch(resolvedMessageEndpoint, requestInit);

        if (!response.ok) {
          const errBody = await readApiErrorBody(response);
          const scratchKey = errorText(errBody);

          if (scratchKey !== "errorGeneric") {
            setError(t(scratchKey));
          } else if (response.status === 413) {
            setError(
              apiErrorText(
                errBody ?? {
                  code: "CONFIG",
                  details: { reason: "payload_too_large" },
                },
                tApiErrors,
              ),
            );
          } else {
            setError(apiErrorText(errBody, tApiErrors));
          }

          return false;
        }
        const accepted = (await response.json().catch(() => null)) as {
          delivery?: string;
        } | null;

        setDeliveryNotice(
          accepted?.delivery === "steered" || accepted?.delivery === "queued"
            ? accepted.delivery
            : null,
        );
        await navigate("latest");
        onMessageSettled?.();

        return true;
      } catch {
        setError(t("errorGeneric"));

        return false;
      } finally {
        setPendingAction(null);
      }
    },
    [
      navigate,
      messageBodyExtras,
      messageEndpoint,
      onBeforeSend,
      onMessageSettled,
      resolvedMessageEndpoint,
      t,
      tApiErrors,
    ],
  );

  const recover = useCallback(
    async (prompt: string): Promise<boolean> => {
      setPendingAction("send");
      setError(null);

      try {
        if (resolvedRecoverEndpoint === null) return false;

        const response = await fetch(resolvedRecoverEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt }),
        });

        if (!response.ok) {
          const errBody = await readApiErrorBody(response);
          const recoverKey = recoverErrorText(errBody);

          setError(
            recoverKey !== "errorGeneric"
              ? t(recoverKey)
              : apiErrorText(errBody, tApiErrors),
          );

          return false;
        }

        await navigate("latest");
        router.refresh();
        onMessageSettled?.();

        return true;
      } catch {
        setError(t("errorGeneric"));

        return false;
      } finally {
        setPendingAction(null);
      }
    },
    [
      navigate,
      onMessageSettled,
      resolvedRecoverEndpoint,
      router,
      t,
      tApiErrors,
    ],
  );

  const interrupt = useCallback(async (): Promise<boolean> => {
    setError(null);

    try {
      const response = await fetch(resolvedInterruptEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Studio's assistant interrupt is lock-gated and needs the editor
        // sessionId — carried in messageBodyExtras (ignored by the scratch
        // route, which takes an empty body).
        body: JSON.stringify(messageBodyExtras ?? {}),
      });

      if (!response.ok) {
        const errBody = await readApiErrorBody(response);
        const interruptKey = errorText(errBody);

        setError(
          interruptKey !== "errorGeneric"
            ? t(interruptKey)
            : apiErrorText(errBody, tApiErrors),
        );

        return false;
      }

      // The in-flight turn settles to WaitingForUser on its own; the SSE tick
      // refreshes the detail. No loadDetail here to avoid racing that turn.
      return true;
    } catch {
      setError(t("errorGeneric"));

      return false;
    }
  }, [messageBodyExtras, resolvedInterruptEndpoint, t, tApiErrors]);

  const pendingHitl = detail?.pendingHitl;

  const answerHitl = useCallback(
    async (payload: Record<string, unknown>): Promise<void> => {
      if (!pendingHitl || !canAct) return;
      const requestKey = `${runId}:${pendingHitl.hitlRequestId}`;
      const requestIsCurrent = (): boolean =>
        activeRunId.current === runId &&
        activeHitlRequestKey.current === requestKey;

      setPendingHitlKey(requestKey);
      setHitlError(null);

      try {
        const response = await fetch(
          `/api/runs/${runId}/hitl/${pendingHitl.hitlRequestId}/respond`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          },
        );

        if (!response.ok) {
          const body = await response.json().catch(() => null);

          const terminal = response.status === 410;

          if (
            !requestIsCurrent() &&
            !(
              terminal &&
              activeRunId.current === runId &&
              activeHitlRequestKey.current === null &&
              latestHitlRequestKey.current === requestKey
            )
          ) {
            return;
          }
          const descriptor = hitlErrorText(body, pendingHitl.answerState);

          setHitlError({
            requestKey,
            terminal,
            descriptor,
            reason:
              typeof body?.details?.reason === "string"
                ? body.details.reason
                : null,
          });
          if (isStoredAnswerDeliveryReason(body?.details?.reason)) {
            setLocalAnswer({
              requestKey,
              payload: canReplayHitlAnswer(pendingHitl.kind, pendingHitl.schema)
                ? (payload as NonNullable<
                    ScratchDetail["pendingHitl"]
                  >["storedResponse"])
                : null,
            });
          }
          if (isStaleViewErrorCode(body?.code)) {
            setLocalAnswer({ requestKey, payload: null });
            await loadDetail();
          }

          return;
        }

        const accepted = await response.json().catch(() => null);

        if (!requestIsCurrent()) return;

        if (
          response.status === 202 &&
          isPendingHitlDeliveryState(accepted?.state)
        ) {
          setLocalAnswer({
            requestKey,
            payload: canReplayHitlAnswer(pendingHitl.kind, pendingHitl.schema)
              ? (payload as NonNullable<
                  ScratchDetail["pendingHitl"]
                >["storedResponse"])
              : null,
          });
        }
        await loadDetail();
      } catch {
        if (requestIsCurrent())
          setHitlError({
            requestKey,
            terminal: false,
            key: "deliveryUnconfirmed",
          });
      } finally {
        if (activeRunId.current === runId)
          setPendingHitlKey((current) =>
            current === requestKey ? null : current,
          );
      }
    },
    [canAct, pendingHitl, loadDetail, runId],
  );

  const visiblePendingHitl =
    detail?.run.id === runId && detail.pendingHitl
      ? localAnswer?.requestKey ===
        `${runId}:${detail.pendingHitl.hitlRequestId}`
        ? {
            ...detail.pendingHitl,
            answerState: "answer_stored" as const,
            storedResponse:
              detail.pendingHitl.answerState === "answer_stored"
                ? detail.pendingHitl.storedResponse
                : localAnswer.payload,
          }
        : detail.pendingHitl
      : null;
  const visibleHitlError =
    hitlError &&
    (hitlError.requestKey === currentHitlRequestKey ||
      (hitlError.terminal &&
        currentHitlRequestKey === null &&
        hitlError.requestKey.startsWith(`${runId}:`) &&
        lastHitlRequestKey === hitlError.requestKey))
      ? hitlError
      : null;

  if (loading && !detail) {
    return (
      <div
        className={clsx(
          shell,
          "px-4 py-5 font-mono text-[12px] text-mute",
          compact ? "h-full min-h-0" : null,
        )}
      >
        {t("loadingRun")}
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="rounded-lg border border-danger/40 bg-danger-soft px-3 py-2 text-[12px] leading-[1.5] text-danger">
        {failure === "transient" ? t("errorGeneric") : t("runUnavailable")}
        {failure ? (
          <Button size="sm" onPress={() => navigate("latest")}>
            {tHistory("retry")}
          </Button>
        ) : null}
      </div>
    );
  }

  const startupStage = pendingStartupStage({
    runStatus: detail.run.status,
    dialogStatus: status,
    preCreateStage: detail.scratch.preCreateStage ?? null,
    errorCode: detail.scratch.errorCode,
  });
  const startupBlocked = startupStage === "blocked";
  const blockedMetadataReason = detail.scratch.errorMetadata?.reason;
  const blockedReasonKey =
    blockedMetadataReason === "pre_create_deadline_exceeded"
      ? "errors.pre_create_deadline_exceeded"
      : blockedMetadataReason || detail.scratch.errorCode
        ? errorText({
            code: detail.scratch.errorCode ?? undefined,
            reason: blockedMetadataReason ?? detail.scratch.errorCode ?? undefined,
          })
        : "errorGeneric";
  const blockedDetail =
    blockedReasonKey !== "errorGeneric"
      ? t(blockedReasonKey)
      : blockedMetadataReason || detail.scratch.errorCode
        ? apiErrorText(
            {
              code: detail.scratch.errorCode ?? undefined,
              reason: blockedMetadataReason,
            },
            tApiErrors,
          )
        : null;
  const showStreamLiveness =
    (detail.run.status === undefined || isLiveRunStatus(detail.run.status)) &&
    liveness !== undefined &&
    liveness !== "closed";
  const earlier = detail.messagePage?.nextBeforeSequence;
  const later = detail.messagePage?.nextAfterSequence;
  const latestClear = detail.messagePage?.latestClearSequence;
  const lastSequence = detail.messages.at(-1)?.sequence;
  // A later /clear can hide an unanswered question even on the current page.
  const clearedAsk =
    latestClear == null
      ? undefined
      : detail.messages.find(
          (message) =>
            message.sequence <= latestClear &&
            message.structuredAsk &&
            !message.structuredAsk.closed &&
            !message.structuredAsk.answer,
        );
  const activeAsk = detail.messagePage?.activeAsk ?? clearedAsk;
  const messages = clearedAsk
    ? detail.messages.filter((message) => message.id !== clearedAsk.id)
    : detail.messages;
  const branchableMessages = new Map(
    messages
      .filter((message) => message.canBranch)
      .map((message) => [message.id, message]),
  );
  const structuredAskActor = detail.structuredAskViewer
    ? {
        ...detail.structuredAskViewer,
        runId,
        canAct: canAct && detail.structuredAskViewer.canAct,
        refresh: () => {
          void loadDetail();
        },
      }
    : undefined;

  return (
    <section
      className={clsx(
        shell,
        "flex min-w-0 max-w-full flex-col overflow-hidden",
        compact ? "h-full min-h-0" : "min-h-[620px]",
      )}
      data-testid="scratch-conversation"
    >
      {!compact ? (
        <header className="flex min-w-0 flex-wrap items-center justify-between gap-3 border-b border-line-soft px-4 py-3">
          <StatusChip
            casing="normal"
            data-testid="scratch-conversation-status"
            tone={scratchStatusTone(status)}
          >
            {t(`status.${status}`)}
          </StatusChip>
          {showStreamLiveness ? (
            <RunStreamLiveness
              labels={{
                disconnected: tRun("streamDisconnected"),
                live: tRun("streamLive"),
                reconnect: tRun("streamReconnect"),
                reconnecting: tRun("streamReconnecting"),
              }}
              liveness={liveness}
              onReconnect={reconnect}
            />
          ) : null}
        </header>
      ) : null}

      {globalAttachments.length > 0 ? (
        <ul className="flex min-w-0 list-none flex-wrap gap-1 border-b border-line-soft px-4 py-2 p-0">
          {globalAttachments.map((attachment) => (
            <li
              key={attachment.id}
              className="min-w-0 max-w-full overflow-hidden text-ellipsis whitespace-nowrap rounded-md border border-line bg-paper px-2 py-1 font-mono text-[10.5px] text-mute"
            >
              {attachment.kind}: {attachmentSummary(attachment)}
            </li>
          ))}
        </ul>
      ) : null}

      {earlier != null || later != null || page !== "latest" ? (
        <div
          ref={historyNavigation}
          aria-busy={loading}
          aria-label={t("historyNavigation")}
          className="flex flex-wrap gap-2 px-4 py-2"
          role="group"
          tabIndex={-1}
        >
          {earlier != null ? (
            <Button
              data-testid="scratch-history-earlier"
              isDisabled={loading}
              size="sm"
              onPress={() => navigateHistory(`beforeSequence=${earlier}`)}
            >
              {tHistory("earlierMessages")}
            </Button>
          ) : null}
          {later != null ? (
            <Button
              data-testid="scratch-history-later"
              isDisabled={loading}
              size="sm"
              onPress={() => navigateHistory(`afterSequence=${later}`)}
            >
              {tHistory("laterMessages")}
            </Button>
          ) : null}
          {page !== "latest" ? (
            <Button
              data-testid="scratch-history-latest"
              isDisabled={loading}
              size="sm"
              onPress={() => navigateHistory("latest")}
            >
              {tHistory("latestMessages")}
            </Button>
          ) : null}
          {loading ? (
            <span role="status">{tHistory("loadingTranscript")}</span>
          ) : null}
        </div>
      ) : null}
      {detail.messages.length === 0 ? (
        <div className="flex min-w-0 flex-1 flex-col gap-3 overflow-y-auto overflow-x-hidden px-4 py-4">
          <p className="text-[13px] text-mute">{t("noMessages")}</p>
        </div>
      ) : (
        <TranscriptCanvas
          key={page}
          defaultMode={productPresentation ? "compact" : "detailed"}
          entirePageCleared={
            latestClear != null &&
            lastSequence != null &&
            lastSequence <= latestClear
          }
          labels={transcriptLabels}
          messages={messages}
          renderAttachments={renderMessageAttachments}
          renderFlowActionResult={renderFlowActionResult}
          renderMessageActions={
            lessonAudience && canAct
              ? (message) =>
                  message.role === "assistant" ||
                  (message.role === "user" && message.delivery !== "queued") ? (
                    <LessonExtraction
                      runId={runId}
                      scratch={{
                        audience: lessonAudience,
                        selection: { messageId: message.id },
                      }}
                    />
                  ) : null
              : undefined
          }
          renderUserMessageAction={(messageId) => {
            const message = branchableMessages.get(messageId);

            if (!message) return null;

            return (
              <Button
                aria-haspopup="dialog"
                size="sm"
                variant="ghost"
                onPress={() =>
                  setBranchDraft({
                    message,
                    attachments: attachmentsByMessage.get(messageId) ?? [],
                  })
                }
              >
                <ArrowUturnLeftIcon aria-hidden="true" className="size-4" />
                {t("branch.action")}
              </Button>
            );
          }}
          running={
            status === "Running" || (status === "Starting" && !startupBlocked)
          }
          structuredAskActor={structuredAskActor}
          userLabel={detail.run.createdByDisplayName}
        />
      )}
      {branchDraft ? (
        <ScratchBranchDialog
          key={branchDraft.message.id}
          attachments={branchDraft.attachments}
          message={branchDraft.message}
          onClose={() => setBranchDraft(null)}
          onCreated={(newRunId) => {
            setBranchDraft(null);
            router.push(`/scratch-runs/${encodeURIComponent(newRunId)}`);
            window.dispatchEvent(
              new Event(PRODUCT_PROJECT_CONVERSATIONS_CHANGED),
            );
          }}
        />
      ) : null}
      {activeAsk ? (
        <div className="min-w-0 border-t border-line-soft">
          <ScratchTranscript
            labels={transcriptLabels}
            messages={[activeAsk]}
            structuredAskActor={structuredAskActor}
          />
        </div>
      ) : null}

      {visiblePendingHitl ? (
        <div className="min-w-0 border-t border-line-soft px-4 py-3">
          <ScratchPermissionPanel
            canAct={canAct}
            pending={pendingHitlKey === currentHitlRequestKey}
            pendingHitl={visiblePendingHitl}
            retryBlocked={
              visibleHitlError !== null &&
              "reason" in visibleHitlError &&
              visibleHitlError.reason === "session_ended"
            }
            onAnswer={(payload) => void answerHitl(payload)}
            onRefresh={() => void loadDetail()}
          />
        </div>
      ) : null}

      {status === "Crashed" ? (
        <div className="min-w-0 border-t border-line-soft px-4 py-2 text-[12px] leading-[1.5] text-ink-2">
          {/* A budget kill leaves the dialog Crashed over a Failed run, which
          Recover refuses: the hint says so instead of offering a resume. */}
          {detail?.run.status === "Failed"
            ? t("recoverRefused.Failed")
            : t("recoverHint")}
          <TerminalCauseNotice
            cause={detail?.terminalCause ?? null}
            labels={{
              ...(tRun.raw("terminalCause") as Omit<
                TerminalCauseLabels,
                "codes"
              >),
              codes: (tRun.raw("failure") as Pick<TerminalCauseLabels, "codes">)
                .codes,
            }}
            showTitle={false}
            status={detail?.run.status ?? ""}
          />
        </div>
      ) : null}

      {visibleHitlError || error || failure ? (
        <div
          className="mx-4 mt-3 min-w-0 rounded-lg border border-danger/40 bg-danger-soft px-3 py-2 text-[12px] leading-[1.5] text-danger"
          role="alert"
        >
          {visibleHitlError
            ? "descriptor" in visibleHitlError
              ? tRun(
                  visibleHitlError.descriptor.key,
                  visibleHitlError.descriptor.values,
                )
              : tRun(visibleHitlError.key)
            : (error ?? t("errorGeneric"))}
          {visibleHitlError &&
          "descriptor" in visibleHitlError &&
          visibleHitlError.descriptor.causeCode ? (
            <p className="mt-1 text-mute">
              {tRun("errorDiagnostic")}:{" "}
              <code>{visibleHitlError.descriptor.causeCode}</code>
            </p>
          ) : null}
        </div>
      ) : null}

      {status === "Starting" && startupBlocked ? (
        <div
          className="mx-4 mt-3 flex min-w-0 items-start gap-2 rounded-lg border border-danger/40 bg-danger-soft px-3 py-2 text-[12px] leading-[1.5] text-danger"
          data-testid="scratch-startup-blocked"
          role="alert"
        >
          <ExclamationTriangleIcon
            aria-hidden="true"
            className="mt-0.5 h-4 w-4 shrink-0"
          />
          <div className="min-w-0">
            <p className="font-medium">{t("startupBlockedNotice")}</p>
            {blockedDetail ? (
              <p className="mt-1 text-ink-2">{blockedDetail}</p>
            ) : null}
          </div>
        </div>
      ) : null}

      {status === "WaitingForUser" &&
      detail?.scratch.errorMetadata?.cause === "host_pressure" ? (
        <p
          className="mx-4 mt-3 rounded-[8px] border border-amber-line bg-amber-soft px-3 py-2 text-[12.5px] text-amber"
          data-testid="scratch-host-paused"
          role="status"
        >
          {t("hostPaused")}
        </p>
      ) : null}

      {/* ADR-184 amendment 2026-09-28: the last turn's prompt was quarantined
          — it failed rather than finishing, and no result will arrive. */}
      {status === "WaitingForUser" &&
      detail?.scratch.errorMetadata?.reason === "prompt_terminal_conflict" ? (
        <div
          className="mx-4 mt-3 rounded-lg border border-danger/40 bg-danger-soft px-3 py-2 text-[12px] leading-[1.5] text-danger"
          data-testid="scratch-turn-quarantined"
          role="alert"
        >
          {t("turnQuarantined")}
          {detail.scratch.errorMetadata.causeCode ? (
            <p className="mt-1 text-mute">
              {tRun("errorDiagnostic")}:{" "}
              <code>{detail.scratch.errorMetadata.causeCode}</code>
            </p>
          ) : null}
        </div>
      ) : null}

      {status === "Running" &&
      detail?.scratch.errorMetadata?.reason === "scratch_dispatch_unknown" ? (
        <p
          className="mx-4 mt-3 rounded-[8px] border border-amber-line bg-amber-soft px-3 py-2 text-[12.5px] text-amber"
          data-testid="scratch-dispatch-unknown"
          role="alert"
        >
          {t("dispatchUnknown")}
        </p>
      ) : null}

      {isAcpContextFailureReason(detail?.scratch.errorMetadata?.reason) ? (
        <p
          className="mx-4 mt-3 text-sm text-danger"
          data-testid="scratch-context-limit"
          role="status"
        >
          <ContextLimitMessage reason={detail.scratch.errorMetadata.reason} />
        </p>
      ) : null}
      {!compact ? (
        <div className="border-t border-line-soft px-4 pt-2">
          {runnerLabel ? (
            <p className="text-xs text-mute">{runnerLabel}</p>
          ) : null}
          <ContextUsageMeter snapshot={context} />
        </div>
      ) : null}
      <ScratchComposer
        agent={composerAgent}
        attachmentsEnabled={attachmentsEnabled}
        catalog={commandCatalog}
        compact={compact}
        deliveryNotice={canSendWhileBusy(status) ? deliveryNotice : null}
        disabledReason={
          sendDisabledReason ??
          (detail?.scratch.errorMetadata?.reason === "context_exhausted"
            ? t("contextExhaustedCompose")
            : null)
        }
        fileAttachmentsEnabled={fileAttachmentsEnabled}
        pending={pendingAction === "send"}
        preCreateStage={detail?.scratch.preCreateStage ?? null}
        quickReplies={quickReplies}
        recoverEnabled={resolvedRecoverEndpoint !== null}
        runId={runId}
        runStatus={detail?.run.status}
        // ADR-182 D-D5: only project scratch runs accept a message while busy;
        // the local-package assistant (its own endpoint) keeps the idle gate.
        sendWhileBusy={messageEndpoint === undefined}
        showLivePreview={messageEndpoint === undefined}
        startupBlocked={startupBlocked}
        status={status}
        onInterrupt={interrupt}
        onRecover={recover}
        onSend={sendMessage}
      />
    </section>
  );
}
