"use client";

import type { useRunPageStream } from "@/components/runs/run-stream-provider";
import type { TranscriptLabels } from "@/components/scratch/scratch-transcript";
import type { StatusChipTone } from "@/components/ui/status-chip";
import type {
  ScratchDetail,
  ScratchDialogStatus,
} from "@/lib/scratch-runs/dialog";
import type { ScratchFlowActionResultPayload } from "@/lib/scratch-runs/transcript";
import type { ReactElement, RefObject } from "react";

import { ArrowUturnLeftIcon } from "@heroicons/react/24/outline";
import clsx from "clsx";
import { useTranslations } from "next-intl";

import { LessonExtraction } from "@/components/brain/lesson-extraction";
import { RunStreamLiveness } from "@/components/feedback/run-stream-liveness";
import { TranscriptCanvas } from "@/components/run-transcript/transcript-canvas";
import { ScratchTranscript } from "@/components/scratch/scratch-transcript";
import { Button } from "@/components/ui/button";
import { StatusChip } from "@/components/ui/status-chip";
import { isLiveRunStatus } from "@/lib/runs/live-inspector";
import {
  attachmentSummary,
  queuedMessageUnsendable,
} from "@/lib/scratch-runs/dialog";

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

export function ScratchConversationFallback({
  loading,
  failure,
  compact,
  shellClass,
  onRetry,
}: {
  loading: boolean;
  failure: "transient" | "unavailable" | null;
  compact: boolean;
  shellClass: string;
  onRetry: () => void;
}): ReactElement {
  const t = useTranslations("scratch");
  const tHistory = useTranslations("runPeek");

  if (loading) {
    return (
      <div
        className={clsx(
          shellClass,
          "px-4 py-5 font-mono text-[12px] text-mute",
          compact ? "h-full min-h-0" : null,
        )}
      >
        {t("loadingRun")}
      </div>
    );
  }

  return (
    <div className="rounded-lg border border-danger/40 bg-danger-soft px-3 py-2 text-[12px] leading-[1.5] text-danger">
      {failure === "transient" ? t("errorGeneric") : t("runUnavailable")}
      {failure ? (
        <Button size="sm" onPress={onRetry}>
          {tHistory("retry")}
        </Button>
      ) : null}
    </div>
  );
}

export function ScratchConversationTranscriptBody({
  runId,
  detail,
  status,
  startupBlocked,
  compact,
  productPresentation,
  canAct,
  lessonAudience,
  liveness,
  onReconnect,
  page,
  loading,
  historyNavigationRef,
  onNavigateHistory,
  renderMessageAttachments,
  renderFlowActionResult,
  onBranchMessage,
  onRefreshDetail,
}: {
  runId: string;
  detail: ScratchDetail;
  status: ScratchDialogStatus;
  startupBlocked: boolean;
  compact: boolean;
  productPresentation: boolean;
  canAct: boolean;
  lessonAudience?: "project" | "personal";
  liveness: ReturnType<typeof useRunPageStream>["liveness"];
  onReconnect: () => void;
  page: string;
  loading: boolean;
  historyNavigationRef: RefObject<HTMLDivElement | null>;
  onNavigateHistory: (
    target:
      | "latest"
      | `beforeSequence=${number}`
      | `afterSequence=${number}`,
  ) => void;
  renderMessageAttachments: (messageId: string) => ReactElement | null;
  renderFlowActionResult?: (
    payload: ScratchFlowActionResultPayload,
  ) => ReactElement | null;
  onBranchMessage: (message: ScratchDetail["messages"][number]) => void;
  onRefreshDetail: () => void;
}): ReactElement {
  const t = useTranslations("scratch");
  const tRun = useTranslations("run");
  const tHistory = useTranslations("runPeek");

  const globalAttachments = detail.attachments.filter((a) => !a.messageId);
  const showStreamLiveness =
    (detail.run.status === undefined || isLiveRunStatus(detail.run.status)) &&
    liveness !== undefined &&
    liveness !== "closed";
  const earlier = detail.messagePage?.nextBeforeSequence;
  const later = detail.messagePage?.nextAfterSequence;
  const latestClear = detail.messagePage?.latestClearSequence;
  const lastSequence = detail.messages.at(-1)?.sequence;
  const clearedAsk =
    latestClear == null
      ? undefined
      : detail.messages.find(
          (m) =>
            m.sequence <= latestClear &&
            m.structuredAsk &&
            !m.structuredAsk.closed &&
            !m.structuredAsk.answer,
        );
  const activeAsk = detail.messagePage?.activeAsk ?? clearedAsk;
  const messages = clearedAsk
    ? detail.messages.filter((m) => m.id !== clearedAsk.id)
    : detail.messages;
  const branchableMessages = new Map(
    messages.filter((m) => m.canBranch).map((m) => [m.id, m]),
  );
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
        : queuedMessageUnsendable(status, detail.run.status)
          ? t("deliveryNotSentBadge")
          : t("deliveryQueuedBadge"),
  };
  const structuredAskActor = detail.structuredAskViewer
    ? {
        ...detail.structuredAskViewer,
        runId,
        canAct: canAct && detail.structuredAskViewer.canAct,
        refresh: onRefreshDetail,
      }
    : undefined;

  return (
    <>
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
              onReconnect={onReconnect}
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
          ref={historyNavigationRef}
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
              onPress={() => onNavigateHistory(`beforeSequence=${earlier}`)}
            >
              {tHistory("earlierMessages")}
            </Button>
          ) : null}
          {later != null ? (
            <Button
              data-testid="scratch-history-later"
              isDisabled={loading}
              size="sm"
              onPress={() => onNavigateHistory(`afterSequence=${later}`)}
            >
              {tHistory("laterMessages")}
            </Button>
          ) : null}
          {page !== "latest" ? (
            <Button
              data-testid="scratch-history-latest"
              isDisabled={loading}
              size="sm"
              onPress={() => onNavigateHistory("latest")}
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

            return message ? (
              <Button
                aria-haspopup="dialog"
                size="sm"
                variant="ghost"
                onPress={() => onBranchMessage(message)}
              >
                <ArrowUturnLeftIcon aria-hidden="true" className="size-4" />
                {t("branch.action")}
              </Button>
            ) : null;
          }}
          running={
            status === "Running" || (status === "Starting" && !startupBlocked)
          }
          structuredAskActor={structuredAskActor}
          userLabel={detail.run.createdByDisplayName}
        />
      )}

      {activeAsk ? (
        <div className="min-w-0 border-t border-line-soft">
          <ScratchTranscript
            labels={transcriptLabels}
            messages={[activeAsk]}
            structuredAskActor={structuredAskActor}
          />
        </div>
      ) : null}
    </>
  );
}
