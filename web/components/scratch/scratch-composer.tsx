"use client";

import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { ProjectCapabilityCatalogEntry } from "@/lib/capabilities/project-catalog";
import type {
  AttachmentKind,
  ComposerAttachment,
  ScratchDialogStatus,
} from "@/lib/scratch-runs/dialog";
import type { QuickReply } from "@/lib/scratch-runs/transcript";
import type { ReactElement } from "react";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import clsx from "clsx";

import { TextField } from "@/components/ui/text-field";
import { SelectField } from "@/components/ui/select-field";
import { Button } from "@/components/ui/button";
import { CapabilityComposer } from "@/components/capabilities/capability-composer";
import { useLibrarianHostComposer } from "@/components/librarian/librarian-provider";
import { LIVE_PREVIEW_DRAFT_EVENT, type LivePreviewDraft } from "@/lib/product-workspace/live-preview-draft";
import {
  canCompose,
  canRecover,
  canSend,
  canSendWhileBusy,
} from "@/lib/scratch-runs/dialog";

const inputBase =
  "min-w-0 max-w-full w-full rounded-lg border border-line bg-paper px-3.5 py-3 font-mono text-[13px] leading-[1.35] text-ink outline-none transition focus:border-amber focus:shadow-[0_0_0_3px_var(--amber-soft)] placeholder:text-mute";

type ComposerDraft = {
  content: string;
  attachments: ComposerAttachment[];
  files: File[];
};

export interface ScratchComposerProps {
  runId?: string;
  status: ScratchDialogStatus;
  // `runs.status`: Recover also requires the RUN to be `Crashed` (a budget-
  // `Failed` run keeps a `Crashed` dialog and is not recoverable).
  runStatus: string | null | undefined;
  pending: boolean;
  quickReplies: QuickReply[];
  agent?: AdapterId;
  catalog?: ProjectCapabilityCatalogEntry[];
  attachmentsEnabled?: boolean;
  recoverEnabled?: boolean;
  // Dock/compact placement (Flow Studio assistant): Send is overlaid bottom-right
  // over the input, with the attachment/busy chips overlaid bottom-left, so the
  // short docked panel keeps maximum room for the transcript.
  compact?: boolean;
  disabledReason?: string | null;
  // ADR-182: while the agent is busy Send stays the primary action (the server
  // steers the message into the running turn or queues it) and Stop is
  // secondary. Off for surfaces whose runs accept input only when idle.
  sendWhileBusy?: boolean;
  // How the last message sent while busy reached the agent.
  deliveryNotice?: "steered" | "queued" | null;
  // Returns true when the message landed (the composer clears its draft);
  // false keeps the draft so the user can retry without retyping.
  onSend: (payload: {
    content: string;
    attachments: ComposerAttachment[];
    files: File[];
  }) => Promise<boolean>;
  onRecover: (prompt: string) => Promise<boolean>;
  // Interrupt the agent's in-flight turn (session/cancel). Returns true when the
  // cancel was accepted. The session stays open.
  onInterrupt?: () => Promise<boolean>;
}

// The scratch message composer (M35 T3.2): capability-aware prompt editor +
// structured attachments + file upload + quick replies, with Send routed to
// /recover for a Crashed run.
// Owns its own draft state and clears only on a successful submit.
export function ScratchComposer({
  runId,
  status,
  runStatus,
  pending,
  quickReplies,
  agent = "claude",
  catalog = [],
  attachmentsEnabled = true,
  recoverEnabled = true,
  compact = false,
  disabledReason = null,
  sendWhileBusy = false,
  deliveryNotice = null,
  onSend,
  onRecover,
  onInterrupt,
}: ScratchComposerProps): ReactElement {
  const t = useTranslations("scratch");

  // ADR-191 D6: while this composer is on screen the librarian opens as a sheet.
  useLibrarianHostComposer(true);
  const [content, setContent] = useState("");
  const [composerAttachments, setComposerAttachments] = useState<
    ComposerAttachment[]
  >([]);
  const [composerFiles, setComposerFiles] = useState<File[]>([]);
  const [interrupting, setInterrupting] = useState(false);
  const draftRef = useRef<ComposerDraft>({
    content: "",
    attachments: [],
    files: [],
  });
  const composerFileBytes = useMemo(
    () => composerFiles.reduce((sum, file) => sum + file.size, 0),
    [composerFiles],
  );

  useLayoutEffect(() => {
    draftRef.current = {
      content,
      attachments: composerAttachments,
      files: composerFiles,
    };
  });

  const clearDraft = useCallback((): ComposerDraft => {
    const draft = draftRef.current;

    draftRef.current = { content: "", attachments: [], files: [] };
    setContent("");
    setComposerAttachments([]);
    setComposerFiles([]);

    return draft;
  }, []);

  const restoreDraftIfUntouched = useCallback((draft: ComposerDraft): void => {
    const current = draftRef.current;

    if (
      current.content.length > 0 ||
      current.attachments.length > 0 ||
      current.files.length > 0
    ) {
      return;
    }

    draftRef.current = draft;
    setContent(draft.content);
    setComposerAttachments(draft.attachments);
    setComposerFiles(draft.files);
  }, []);

  const agentBusy = status === "Running" || status === "Starting";
  const sendsWhileBusy =
    canSendWhileBusy(status) && sendWhileBusy && disabledReason === null;
  const canUseComposer =
    canCompose(status, runStatus) &&
    disabledReason === null &&
    (recoverEnabled || !canRecover(status, runStatus));
  // The editor stays editable while the agent is busy so the user can write
  // the next message instead of waiting for the turn.
  const composerEditable =
    disabledReason === null && (canUseComposer || agentBusy);
  useEffect(() => {
    if (!runId || !attachmentsEnabled || !composerEditable) return;
    const receive = (raw: Event) => {
      const event = raw as CustomEvent<LivePreviewDraft>;
      if (event.defaultPrevented || event.detail?.runId !== runId || event.detail.file.type !== "image/png") return;
      event.preventDefault();
      setComposerFiles((files) => [...files, event.detail.file]);
    };
    window.addEventListener(LIVE_PREVIEW_DRAFT_EVENT, receive);
    return () => window.removeEventListener(LIVE_PREVIEW_DRAFT_EVENT, receive);
  }, [runId, attachmentsEnabled, composerEditable]);
  const showStop = agentBusy && !!onInterrupt;
  const canSubmitMessage =
    !!content.trim() && (canUseComposer || sendsWhileBusy);
  // A busy-arm send answers at acceptance; the turn-long request of the
  // message that started the running turn must not hold Send disabled.
  const sendPending = pending && !sendsWhileBusy;
  const placeholder = disabledReason
    ? disabledReason
    : canSend(status)
      ? t("messagePlaceholder")
      : sendsWhileBusy
        ? t("draftWhileBusy")
        : agentBusy
          ? t("agentBusy")
          : canRecover(status, runStatus) && recoverEnabled
            ? t("recoverPlaceholder")
            : t("messageDisabled");

  async function handleStop(): Promise<void> {
    if (!onInterrupt || interrupting) return;
    setInterrupting(true);

    try {
      await onInterrupt();
    } finally {
      setInterrupting(false);
    }
  }

  function updateComposerAttachment(
    index: number,
    patch: Partial<ComposerAttachment>,
  ): void {
    setComposerAttachments((current) =>
      current.map((attachment, itemIndex) =>
        itemIndex === index ? { ...attachment, ...patch } : attachment,
      ),
    );
  }

  function applyQuickReply(value: string): void {
    setContent(value);
  }

  async function submit(): Promise<void> {
    const trimmed = content.trim();

    if (!trimmed) return;
    if (!canSubmitMessage) return;

    if (canRecover(status, runStatus)) {
      const draft = clearDraft();

      if (!(await onRecover(trimmed))) restoreDraftIfUntouched(draft);

      return;
    }

    // Attachment normalization (trim, label-coalesce, drop empties) lives once
    // in the conversation's sendMessage; the composer passes its raw draft.
    const draft = clearDraft();
    const sent = await onSend({
      content: trimmed,
      attachments: draft.attachments,
      files: draft.files,
    });

    if (!sent) restoreDraftIfUntouched(draft);
  }

  const hasClusterContent =
    (attachmentsEnabled && canSend(status)) || agentBusy;
  const attachmentCluster = (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      {attachmentsEnabled && canSend(status) ? (
        <Button
          size="sm"
          type="button"
          variant="secondary"
          onClick={() =>
            setComposerAttachments((current) => [
              ...current,
              { kind: "text_note", label: "", value: "" },
            ])
          }
        >
          + {t("attachment")}
        </Button>
      ) : null}
      {agentBusy ? (
        <div
          className="flex min-w-0 items-center gap-2 rounded-full border border-amber-line bg-amber-soft px-3 py-1.5 font-mono text-[11px] text-ink-2"
          data-testid="scratch-agent-busy"
        >
          <span
            aria-hidden="true"
            className="h-3 w-3 rounded-full border-2 border-amber/30 border-t-amber motion-safe:animate-spin"
          />
          <span className="truncate">{t("agentBusy")}</span>
        </div>
      ) : null}
    </div>
  );
  const sendButton = (
    <Button
      data-testid="scratch-composer-send"
      disabled={!canSubmitMessage || sendPending}
      size="sm"
      type="submit"
      variant="primary"
    >
      {sendPending
        ? t("sending")
        : canRecover(status, runStatus)
          ? t("recover")
          : t("send")}
    </Button>
  );
  const stopButton = (
    <Button
      data-testid="scratch-composer-stop"
      disabled={interrupting}
      size="sm"
      title={t("interruptTitle")}
      type="button"
      variant="danger-soft"
      onClick={() => void handleStop()}
    >
      <span
        aria-hidden="true"
        className="h-2.5 w-2.5 rounded-[2px] bg-current"
      />
      {interrupting ? t("interrupting") : t("interrupt")}
    </Button>
  );
  // Busy: Send stays primary where the run accepts it, Stop beside it.
  const primaryButton = !showStop ? (
    sendButton
  ) : sendsWhileBusy ? (
    <div className="flex items-center gap-2">
      {stopButton}
      {sendButton}
    </div>
  ) : (
    stopButton
  );
  const composer = (
    <CapabilityComposer
      agent={agent}
      ariaLabel={t("composerMessageAria")}
      catalog={catalog}
      className={clsx(
        inputBase,
        compact ? "min-h-[84px] pb-12" : "min-h-[110px]",
      )}
      disabled={!composerEditable}
      labels={{
        placeholder,
        unsupportedBadge: t("composerUnsupported"),
      }}
      testId="scratch-message-composer"
      value={content}
      onChange={setContent}
      onSubmitShortcut={() => {
        if (canSubmitMessage && !sendPending) void submit();
      }}
    />
  );

  return (
    <form
      className={clsx(
        "min-w-0 max-w-full border-t border-line-soft px-4",
        compact ? "py-2" : "py-3",
      )}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {quickReplies.length > 0 ? (
        <div className="mb-2 flex min-w-0 flex-wrap gap-1.5">
          {quickReplies.map((reply, index) => (
            <Button
              key={`${index}-${reply.value}`}
              className="h-auto justify-start whitespace-normal text-left w-full"
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => applyQuickReply(reply.value)}
            >
              {reply.label}
            </Button>
          ))}
        </div>
      ) : null}
      {compact ? (
        <div className="relative min-w-0">
          {composer}
          {hasClusterContent ? (
            <div className="absolute bottom-2.5 left-2.5 z-10 flex min-w-0 max-w-[60%]">
              {attachmentCluster}
            </div>
          ) : null}
          <div className="absolute bottom-2.5 right-2.5 z-10">
            {primaryButton}
          </div>
        </div>
      ) : (
        composer
      )}
      {attachmentsEnabled && composerAttachments.length > 0 ? (
        <div className="mt-2 flex min-w-0 flex-col gap-2">
          {composerAttachments.map((attachment, index) => (
            <div
              key={`${attachment.kind}-${index}`}
              className="grid min-w-0 gap-2 md:grid-cols-[minmax(0,120px)_minmax(0,1fr)_minmax(0,1.5fr)_auto]"
            >
              <SelectField
                aria-label={t("composerKindAria")}
                options={[
                  { value: "issue_url", label: t("attachmentKind.issue_url") },
                  { value: "file_path", label: t("attachmentKind.file_path") },
                  { value: "text_note", label: t("attachmentKind.text_note") },
                ]}
                size="sm"
                value={attachment.kind}
                onChange={(nextValue) =>
                  updateComposerAttachment(index, {
                    kind: nextValue as AttachmentKind,
                  })
                }
              />
              <TextField
                aria-label={t("attachmentLabel")}
                placeholder={t("attachmentLabel")}
                size="sm"
                value={attachment.label}
                onChange={(nextValue) =>
                  updateComposerAttachment(index, {
                    label: nextValue,
                  })
                }
              />
              <TextField
                aria-label={t("attachmentValue")}
                placeholder={t("attachmentValue")}
                size="sm"
                value={attachment.value}
                onChange={(nextValue) =>
                  updateComposerAttachment(index, {
                    value: nextValue,
                  })
                }
              />
              <Button
                size="sm"
                type="button"
                variant="secondary"
                onClick={() =>
                  setComposerAttachments((current) =>
                    current.filter((_, itemIndex) => itemIndex !== index),
                  )
                }
              >
                {t("remove")}
              </Button>
            </div>
          ))}
        </div>
      ) : null}
      {attachmentsEnabled ? (
        <div className="mt-2 min-w-0">
          <input
            multiple
            aria-label={t("composerFilesAria")}
            className={inputBase}
            disabled={!canSend(status)}
            type="file"
            onChange={(event) =>
              setComposerFiles(Array.from(event.currentTarget.files ?? []))
            }
          />
          {composerFiles.length > 0 ? (
            <div className="mt-1 font-mono text-[10.5px] text-mute">
              {t("fileSummary", {
                count: composerFiles.length,
                bytes: composerFileBytes,
              })}
            </div>
          ) : null}
        </div>
      ) : null}
      {!compact ? (
        <div className="mt-2 flex min-w-0 flex-wrap items-center justify-between gap-2">
          {attachmentCluster}
          {primaryButton}
        </div>
      ) : null}
      {deliveryNotice ? (
        <p
          className="mt-2 font-mono text-[11px] text-mute"
          data-delivery={deliveryNotice}
          data-testid="scratch-delivery-notice"
          role="status"
        >
          {deliveryNotice === "steered"
            ? t("deliverySteeredNotice")
            : t("deliveryQueuedNotice")}
        </p>
      ) : null}
    </form>
  );
}
