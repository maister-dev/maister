"use client";

import type { ContextSnapshot } from "@/lib/runs/context-snapshot";
import type {
  ScratchDetail,
  ScratchDialogStatus,
} from "@/lib/scratch-runs/dialog";
import type { ScratchFlowActionResultPayload } from "@/lib/scratch-runs/transcript";
import type { ReactElement } from "react";

import clsx from "clsx";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useRunPageStream } from "@/components/runs/run-stream-provider";
import {
  ScratchConversationFallback,
  ScratchConversationTranscriptBody,
} from "@/components/scratch/conversation/scratch-conversation-body";
import {
  groupAttachmentsByMessage,
  ScratchMessageAttachmentsList,
} from "@/components/scratch/conversation/scratch-message-attachments";
import { ScratchStatusBanners } from "@/components/scratch/conversation/scratch-status-banners";
import { useScratchComposerCatalog } from "@/components/scratch/conversation/use-scratch-composer-catalog";
import { useScratchHitlResponder } from "@/components/scratch/conversation/use-scratch-hitl-responder";
import { useScratchSessionActions } from "@/components/scratch/conversation/use-scratch-session-actions";
import { ScratchBranchDialog } from "@/components/scratch/scratch-branch-dialog";
import { ScratchComposer } from "@/components/scratch/scratch-composer";
import { ScratchPermissionPanel } from "@/components/scratch/scratch-permission-panel";
import { useScratchDetailPage } from "@/components/scratch/use-scratch-detail-page";
import {
  contextTranscriptRevision,
  latestContextSnapshot,
} from "@/lib/runs/context-snapshot";
import { useCoalescedRefresh } from "@/lib/runs/use-coalesced-refresh";
import { canCompose, pendingStartupStage } from "@/lib/scratch-runs/dialog";
import { PRODUCT_PROJECT_CONVERSATIONS_CHANGED } from "@/lib/scratch-runs/visibility-contract";

const DETAIL_REFRESH_COALESCE_MS = 250;
const shell =
  "rounded-lg border border-line-soft bg-[color-mix(in_oklab,var(--ivory)_35%,var(--paper))]";

export type ScratchHeaderInfo = {
  status: ScratchDialogStatus;
  statusLabel: string;
  context: ContextSnapshot | null;
};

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
  const router = useRouter();
  const { detail, page, loading, failure, refresh, navigate } =
    useScratchDetailPage(runId);
  const historyNavigation = useRef<HTMLDivElement>(null);
  const restoreNavigationFocus = useRef(false);
  const [branchDraft, setBranchDraft] = useState<{
    message: ScratchDetail["messages"][number];
    attachments: ScratchDetail["attachments"];
  } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (loading || !restoreNavigationFocus.current) return;
    restoreNavigationFocus.current = false;
    if (document.activeElement === document.body) {
      historyNavigation.current?.focus({ preventScroll: true });
    }
  }, [loading, page]);

  const {
    eventCount,
    context: streamedContext,
    liveness,
    reconnect,
  } = useRunPageStream(runId, true);
  const transcriptRevision = contextTranscriptRevision(streamedContext);
  const loadDetail = useCallback((): Promise<void> => {
    setError(null);

    return refresh();
  }, [refresh]);

  const { composerAgent, commandCatalog } = useScratchComposerCatalog({
    runId,
    detail,
    onError: setError,
  });
  const triggerDetailRefresh = useCoalescedRefresh(
    refresh,
    DETAIL_REFRESH_COALESCE_MS,
    runId,
  );

  useEffect(() => {
    if (eventCount === 0 && transcriptRevision === null) return;
    triggerDetailRefresh();
  }, [eventCount, transcriptRevision, triggerDetailRefresh]);

  const status = detail?.scratch.dialogStatus ?? "Starting";
  const reportedStatus = detail?.scratch.dialogStatus;
  const context = latestContextSnapshot(
    detail?.context ?? null,
    streamedContext ?? null,
  );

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

  const navigateLatest = useCallback(() => navigate("latest"), [navigate]);
  const actions = useScratchSessionActions({
    runId,
    status,
    messageEndpoint,
    messageBodyExtras,
    recoverEndpoint,
    interruptEndpoint,
    onBeforeSend,
    onMessageSettled,
    navigateLatest,
    setError,
  });
  const hitl = useScratchHitlResponder({ runId, canAct, detail, loadDetail });

  const attachmentsByMessage = useMemo(
    () => groupAttachmentsByMessage(detail?.attachments),
    [detail?.attachments],
  );
  const renderMessageAttachments = useCallback(
    (messageId: string) => {
      const list = attachmentsByMessage.get(messageId) ?? [];

      return list.length === 0 ? null : (
        <ScratchMessageAttachmentsList attachments={list} runId={runId} />
      );
    },
    [attachmentsByMessage, runId],
  );
  const navigateHistory = (target: Parameters<typeof navigate>[0]): void => {
    restoreNavigationFocus.current =
      historyNavigation.current?.contains(document.activeElement) === true;
    void navigate(target);
  };

  if (!detail) {
    return (
      <ScratchConversationFallback
        compact={compact}
        failure={failure}
        loading={loading}
        shellClass={shell}
        onRetry={() => void navigate("latest")}
      />
    );
  }

  const startupBlocked =
    pendingStartupStage({
      runStatus: detail.run.status,
      dialogStatus: status,
      preCreateStage: detail.scratch.preCreateStage ?? null,
      errorCode: detail.scratch.errorCode,
    }) === "blocked";

  return (
    <section
      className={clsx(
        shell,
        "flex min-w-0 max-w-full flex-col overflow-hidden",
        compact ? "h-full min-h-0" : "min-h-[620px]",
      )}
      data-testid="scratch-conversation"
    >
      <ScratchConversationTranscriptBody
        canAct={canAct}
        compact={compact}
        detail={detail}
        historyNavigationRef={historyNavigation}
        lessonAudience={lessonAudience}
        liveness={liveness}
        loading={loading}
        page={page}
        productPresentation={productPresentation}
        renderFlowActionResult={renderFlowActionResult}
        renderMessageAttachments={renderMessageAttachments}
        runId={runId}
        startupBlocked={startupBlocked}
        status={status}
        onBranchMessage={(message) =>
          setBranchDraft({
            message,
            attachments: attachmentsByMessage.get(message.id) ?? [],
          })
        }
        onNavigateHistory={navigateHistory}
        onReconnect={reconnect}
        onRefreshDetail={() => void loadDetail()}
      />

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

      {hitl.visiblePendingHitl ? (
        <div className="min-w-0 border-t border-line-soft px-4 py-3">
          <ScratchPermissionPanel
            canAct={canAct}
            pending={hitl.pendingHitlKey === hitl.currentHitlRequestKey}
            pendingHitl={hitl.visiblePendingHitl}
            retryBlocked={
              hitl.visibleHitlError !== null &&
              "reason" in hitl.visibleHitlError &&
              hitl.visibleHitlError.reason === "session_ended"
            }
            onAnswer={(payload) => void hitl.answerHitl(payload)}
            onRefresh={() => void loadDetail()}
          />
        </div>
      ) : null}

      <ScratchStatusBanners
        compact={compact}
        context={context}
        detail={detail}
        error={error}
        failure={failure}
        runnerLabel={runnerLabel}
        startupBlocked={startupBlocked}
        status={status}
        visibleHitlError={hitl.visibleHitlError}
      />

      <ScratchComposer
        agent={composerAgent}
        attachmentsEnabled={attachmentsEnabled}
        catalog={commandCatalog}
        compact={compact}
        deliveryNotice={actions.deliveryNotice}
        disabledReason={
          sendDisabledReason ??
          (detail.scratch.errorMetadata?.reason === "context_exhausted"
            ? t("contextExhaustedCompose")
            : null)
        }
        fileAttachmentsEnabled={fileAttachmentsEnabled}
        pending={actions.pendingAction === "send"}
        preCreateStage={detail.scratch.preCreateStage ?? null}
        quickReplies={
          canCompose(status, detail.run.status)
            ? (detail.messagePage?.quickReplies ?? [])
            : []
        }
        recoverEnabled={actions.recoverEnabled}
        runId={runId}
        runStatus={detail.run.status}
        sendWhileBusy={messageEndpoint === undefined}
        showLivePreview={messageEndpoint === undefined}
        startupBlocked={startupBlocked}
        status={status}
        onInterrupt={actions.interrupt}
        onRecover={actions.recover}
        onSend={actions.sendMessage}
      />
    </section>
  );
}
