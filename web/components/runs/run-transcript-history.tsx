"use client";

import type {
  TranscriptLabels,
  TranscriptMode,
} from "@/components/run-transcript/transcript-view";
import type { ReactNode } from "react";

import { useTranslations } from "next-intl";

import { TranscriptCanvas } from "@/components/run-transcript/transcript-canvas";
import { ContextUsageMeter } from "@/components/runs/context-usage-meter";
import { dedupeTranscriptMessages } from "@/components/runs/transcript-history/transcript-window-model";
import { useTranscriptHistoryLoader } from "@/components/runs/transcript-history/use-transcript-history-loader";
import { Button } from "@/components/ui/button";
import { latestContextSnapshot } from "@/lib/runs/context-snapshot";

export function RunTranscriptHistory({
  runId,
  nodeId,
  live = true,
  defaultMode = "detailed",
  scope,
  readerId,
  canAnswerStructuredAsk = false,
  labels: suppliedLabels,
}: {
  runId: string;
  nodeId: string | null;
  live?: boolean;
  defaultMode?: TranscriptMode;
  scope?: "run";
  readerId?: string;
  canAnswerStructuredAsk?: boolean;
  labels?: TranscriptLabels;
}): ReactNode {
  const t = useTranslations("runPeek");
  const runT = useTranslations("run");
  const { host, end, ...loader } = useTranscriptHistoryLoader({
    runId,
    nodeId,
    live,
    scope,
    readerId,
  });

  const { pages } = loader.history;
  const first = pages[0];
  const last = pages.at(-1);
  const messages = dedupeTranscriptMessages(pages);
  const labels: TranscriptLabels = {
    ...(suppliedLabels ?? {
      thinking: runT("chatThinking"),
      rawEvent: runT("chatRawEvent"),
      input: runT("chatToolInput"),
      result: runT("chatToolResult"),
      copy: runT("chatCopy"),
      copied: runT("chatCopied"),
      toolCount: (name, count) => runT("chatToolCount", { name, count }),
    }),
    outputRepairTurnBadge: (turn) => {
      const modeKey =
        turn.sessionMode === "live_reuse"
          ? "outputRepairModeLiveReuse"
          : turn.sessionMode === "session_resume"
            ? "outputRepairModeSessionResume"
            : "outputRepairModeFreshFallback";

      return `${runT("outputRepairProgress", {
        current: turn.round,
        max: turn.maxTurns,
      })} · ${runT(modeKey)}`;
    },
    limitedPreview: (bytes) =>
      `${t("preview")} · ${t("previewBytes", { bytes })}`,
    fullContent: t("fullContent"),
  };

  const updateLabel = loader.history.liveUpdate
    ? t("newerMessages")
    : loader.history.newerAvailable
      ? t("laterAvailable")
      : null;

  return (
    <div
      ref={host}
      className="min-w-0 space-y-3 [overflow-anchor:none]"
      data-testid="run-transcript-history"
    >
      {loader.error ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="m-0" role="status">
            {t(
              loader.error.failure.reason === "transcript_projection_poisoned"
                ? "projectionPoisoned"
                : loader.error.failure.status === 403
                  ? "forbidden"
                  : loader.error.failure.status === 404
                    ? "unavailable"
                    : "error",
            )}
          </p>
          <Button size="sm" variant="secondary" onPress={loader.retry}>
            {t(
              loader.error.direction === "earlier"
                ? "retryEarlier"
                : loader.error.direction === "later"
                  ? "retryLater"
                  : "retry",
            )}
          </Button>
        </div>
      ) : null}
      {loader.notice ? (
        <p
          data-testid={
            loader.notice === "messageUnavailable"
              ? "transcript-message-unavailable"
              : undefined
          }
          role="status"
        >
          {t(loader.notice)}
        </p>
      ) : null}
      {!pages.length && !loader.error ? (
        <p role="status">{t("loadingTranscript")}</p>
      ) : null}
      <div className="grid min-w-0 grid-cols-1">
        <div className="col-start-1 row-start-1 min-w-0 space-y-3">
          {first?.hasEarlier || last ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              {first?.hasEarlier ? (
                <Button
                  data-testid="transcript-earlier"
                  isDisabled={loader.loading !== null}
                  size="sm"
                  variant="secondary"
                  onPress={() => loader.navigateDirection("earlier")}
                >
                  {t("earlierMessages")}
                </Button>
              ) : null}
              {last ? (
                <ContextUsageMeter
                  snapshot={latestContextSnapshot(
                    last.context ?? null,
                    (last.context?.nodeAttemptId ?? last.attemptId) != null
                      ? loader.stream.attemptContext?.nodeAttemptId ===
                        (last.context?.nodeAttemptId ?? last.attemptId)
                        ? (loader.stream.attemptContext ?? null)
                        : null
                      : (loader.stream.context ?? null),
                  )}
                />
              ) : null}
            </div>
          ) : null}
          {loader.loading ? (
            <p data-testid="transcript-history-loading" role="status">
              {t(
                loader.loading === "earlier"
                  ? "loadingEarlier"
                  : loader.loading === "later"
                    ? "loadingLater"
                    : "loadingTranscript",
              )}
            </p>
          ) : null}
          {last?.projection.state === "pending" ? (
            <p role="status">{t("projectionPending")}</p>
          ) : null}
          {last?.projection.state === "caught_up" && messages.length === 0 ? (
            <p>{t("emptyTranscript")}</p>
          ) : null}
          <TranscriptCanvas
            defaultMode={defaultMode}
            labels={labels}
            messages={messages}
            running={live && loader.stream.liveness === "live"}
            structuredAskActor={
              readerId
                ? {
                    userId: readerId,
                    runId,
                    canAct: canAnswerStructuredAsk,
                    refresh: loader.refresh,
                  }
                : undefined
            }
            viewParameter={
              loader.peek?.selected === runId
                ? "peekTranscriptView"
                : "transcriptView"
            }
          />
        </div>
        {loader.readingEarlier || updateLabel ? (
          <div className="pointer-events-none sticky bottom-12 z-10 col-start-1 row-start-1 flex min-w-0 justify-end self-end">
            <div
              className="pointer-events-auto flex items-center gap-2 rounded-md bg-paper p-1"
              title={updateLabel ?? undefined}
            >
              {updateLabel ? (
                <span className="sr-only" role="status">
                  {updateLabel}
                </span>
              ) : null}
              <Button
                data-new-messages={
                  loader.history.liveUpdate ? "true" : undefined
                }
                data-testid="transcript-jump-latest"
                isDisabled={loader.loading === "latest"}
                size="sm"
                variant="secondary"
                onPress={loader.jumpToLatest}
              >
                {t("latestMessages")}
                {loader.history.liveUpdate ? (
                  <span
                    aria-hidden="true"
                    className="inline-block h-2 w-2 rounded-full bg-amber"
                  />
                ) : null}
              </Button>
            </div>
          </div>
        ) : null}
      </div>
      <div ref={end} data-testid="transcript-tail" />
      {last?.hasLater ? (
        <Button
          data-testid="transcript-later"
          isDisabled={loader.loading !== null}
          size="sm"
          variant="secondary"
          onPress={() => loader.navigateDirection("later")}
        >
          {t("laterMessages")}
        </Button>
      ) : null}
    </div>
  );
}
