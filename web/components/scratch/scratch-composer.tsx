"use client";

import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { ProjectCapabilityCatalogEntry } from "@/lib/capabilities/project-catalog";
import type {
  AttachmentKind,
  ComposerAttachment,
  ScratchDialogStatus,
  ScratchPreCreateStage,
} from "@/lib/scratch-runs/dialog";
import type { QuickReply } from "@/lib/scratch-runs/transcript";
import type { ReactElement } from "react";

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import clsx from "clsx";

import {
  ImageAttachButton,
  PastedImageStrip,
} from "@/components/attachments/pasted-image-strip";
import { useImagePaste } from "@/components/attachments/use-image-paste";
import { TextField } from "@/components/ui/text-field";
import { SelectField } from "@/components/ui/select-field";
import { Button } from "@/components/ui/button";
import { CapabilityComposer } from "@/components/capabilities/capability-composer";
import { useLibrarianHostComposer } from "@/components/librarian/librarian-provider";
import { LivePreviewPanel } from "@/components/workbench/live-preview-panel";
import { SCRATCH_FILE_LIMITS } from "@/lib/attachments/clipboard-images";
import { rememberLivePreviewDraftReceipt } from "@/lib/product-workspace/live-preview-draft";
import {
  canCompose,
  canRecover,
  canSend,
  canSendWhileBusy,
  hasScratchFileReference,
  pendingStartupStage,
  requestUuid,
  stableScratchFilesFingerprint,
} from "@/lib/scratch-runs/dialog";

const SCRATCH_STRIP_LIMITS = {
  maxFiles: SCRATCH_FILE_LIMITS.maxFiles,
  maxFileMiB: SCRATCH_FILE_LIMITS.maxFileBytes / (1024 * 1024),
  maxTotalMiB: SCRATCH_FILE_LIMITS.maxTotalBytes / (1024 * 1024),
} as const;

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
  preCreateStage?: ScratchPreCreateStage | null;
  startupBlocked?: boolean;
  pending: boolean;
  quickReplies: QuickReply[];
  agent?: AdapterId;
  catalog?: ProjectCapabilityCatalogEntry[];
  attachmentsEnabled?: boolean;
  /** Independent toggle for binary file/image uploads & clipboard paste (defaults to attachmentsEnabled). */
  fileAttachmentsEnabled?: boolean;
  showLivePreview?: boolean;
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
    requestId?: string;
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
  preCreateStage = null,
  startupBlocked = false,
  pending,
  quickReplies,
  agent = "claude",
  catalog = [],
  attachmentsEnabled = true,
  fileAttachmentsEnabled,
  showLivePreview = false,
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
  const filesEnabled = fileAttachmentsEnabled ?? attachmentsEnabled;
  const [content, setContent] = useState("");
  const [composerAttachments, setComposerAttachments] = useState<
    ComposerAttachment[]
  >([]);
  const [interrupting, setInterrupting] = useState(false);

  const startupStage = pendingStartupStage({
    runStatus,
    dialogStatus: status,
    preCreateStage,
    errorCode: startupBlocked ? "blocked" : null,
  });
  const preSessionPending = startupStage !== null;
  const agentBusy = status === "Running" && !preSessionPending;
  const sendsWhileBusy =
    !preSessionPending &&
    canSendWhileBusy(status) &&
    sendWhileBusy &&
    disabledReason === null;
  const canUseComposer =
    !preSessionPending &&
    canCompose(status, runStatus) &&
    disabledReason === null &&
    (recoverEnabled || !canRecover(status, runStatus));
  const recovering = canRecover(status, runStatus);
  // A busy-arm send answers at acceptance; the turn-long request of the
  // message that started the running turn must not hold Send disabled.
  const sendPending = pending && !sendsWhileBusy;
  const canAttachFiles =
    filesEnabled &&
    disabledReason === null &&
    !recovering &&
    !sendPending &&
    (canSend(status) || sendsWhileBusy);
  const canAttachMetadata =
    attachmentsEnabled &&
    disabledReason === null &&
    !recovering &&
    !sendPending &&
    (canSend(status) || sendsWhileBusy);

  const filePaste = useImagePaste({
    limits: SCRATCH_FILE_LIMITS,
    disabled: !canAttachFiles,
  });
  const composerFiles = filePaste.files;
  const draftRef = useRef<ComposerDraft>({
    content: "",
    attachments: [],
    files: [],
  });
  // ADR-245 T29: track per-fingerprint retry requestId UUIDs so unchanged
  // retries reuse the exact same key without clobbering overlapping busy sends.
  const retryRequestsRef = useRef<Map<string, string>>(new Map());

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
    filePaste.clearFiles();

    return draft;
  }, [filePaste]);

  const restoreDraftIfUntouched = useCallback(
    (draft: ComposerDraft): void => {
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
      filePaste.restoreFiles(draft.files);
    },
    [filePaste],
  );

  // The editor stays editable while the agent is busy or starting up (except
  // when startup is blocked and can only be stopped or discarded).
  const composerEditable =
    disabledReason === null &&
    (canUseComposer ||
      agentBusy ||
      (startupStage !== null && startupStage !== "blocked"));

  async function attachCapture(file: File, receipt: string): Promise<void> {
    if (!canAttachFiles) return;
    const accepted = await filePaste.addFiles([file], "picker");
    const staged = accepted[0];

    if (staged) {
      rememberLivePreviewDraftReceipt(staged, receipt);
    }
  }
  const showStop = agentBusy && !!onInterrupt;
  const hasMessagePayload = recovering
    ? !!content.trim()
    : !!content.trim() ||
      composerFiles.length > 0 ||
      hasScratchFileReference(composerAttachments);
  const canSubmitMessage =
    hasMessagePayload && (canUseComposer || sendsWhileBusy);
  const placeholder = disabledReason
    ? disabledReason
    : startupStage !== null
      ? t(`startupStage.${startupStage}`)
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
    if (sendPending) return;
    const currentDraft = draftRef.current;
    const trimmed = currentDraft.content.trim();
    const hasPayload = recovering
      ? !!trimmed
      : !!trimmed ||
        currentDraft.files.length > 0 ||
        hasScratchFileReference(currentDraft.attachments);

    if (!hasPayload || !(canUseComposer || sendsWhileBusy)) return;

    if (recovering) {
      if (!trimmed) return;
      const draft = clearDraft();

      if (!(await onRecover(trimmed))) restoreDraftIfUntouched(draft);

      return;
    }

    // Attachment normalization (trim, label-coalesce, drop empties) lives once
    // in the conversation's sendMessage; the composer passes its raw draft.
    const draft = clearDraft();
    const normalizedAttachments = draft.attachments
      .map((item) => ({
        kind: item.kind,
        label: item.label.trim(),
        value: item.value.trim(),
      }))
      .filter((item) => item.value.length > 0);
    const fingerprint = JSON.stringify({
      content: trimmed,
      attachments: normalizedAttachments,
      files: stableScratchFilesFingerprint(draft.files),
    });
    const existingRequestId = retryRequestsRef.current.get(fingerprint);
    const requestId = existingRequestId ?? requestUuid();

    if (!existingRequestId) {
      if (retryRequestsRef.current.size >= 32) {
        const oldest = retryRequestsRef.current.keys().next().value;
        if (oldest !== undefined) retryRequestsRef.current.delete(oldest);
      }
      retryRequestsRef.current.set(fingerprint, requestId);
    }
    const sent = await onSend({
      content: trimmed,
      attachments: draft.attachments,
      files: draft.files,
      requestId,
    });

    if (sent) {
      if (retryRequestsRef.current.get(fingerprint) === requestId) {
        retryRequestsRef.current.delete(fingerprint);
      }
    } else {
      restoreDraftIfUntouched(draft);
    }
  }

  const hasClusterContent =
    canAttachMetadata || filesEnabled || agentBusy || startupStage !== null;
  const attachmentCluster = (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      {filesEnabled ? (
        <ImageAttachButton
          accept="*/*"
          disabled={!canAttachFiles}
          variant="file"
          onFiles={(picked) => void filePaste.addFiles(picked, "picker")}
        />
      ) : null}
      {canAttachMetadata ? (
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
      {startupStage !== null ? (
        <div
          className={
            startupStage === "blocked"
              ? "flex min-w-0 items-center gap-2 rounded-full border border-danger/40 bg-danger-soft px-3 py-1.5 font-mono text-[11px] text-danger"
              : "flex min-w-0 items-center gap-2 rounded-full border border-amber-line bg-amber-soft px-3 py-1.5 font-mono text-[11px] text-ink-2"
          }
          data-testid="scratch-startup-stage"
          role={startupStage === "blocked" ? "alert" : "status"}
        >
          {startupStage !== "blocked" ? (
            <span
              aria-hidden="true"
              className="h-3 w-3 rounded-full border-2 border-amber/30 border-t-amber motion-safe:animate-spin"
            />
          ) : (
            <span aria-hidden="true" className="font-bold">
              !
            </span>
          )}
          <span className="truncate">{t(`startupStage.${startupStage}`)}</span>
        </div>
      ) : agentBusy ? (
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
  // Pre-session Pending: hide both Send and in-turn Stop until a session exists.
  const primaryButton = preSessionPending ? null : !showStop ? (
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
      onChange={(nextValue) => {
        filePaste.clearError();
        setContent(nextValue);
      }}
      onDropFiles={
        canAttachFiles
          ? (dropped) => void filePaste.addFiles(dropped, "drop")
          : undefined
      }
      onPasteFiles={
        canAttachFiles
          ? (pasted) => void filePaste.addFiles(pasted, "paste")
          : undefined
      }
      onSubmitShortcut={() => {
        if (canSubmitMessage && !sendPending) void submit();
      }}
    />
  );

  const form = (
    <form
      className={clsx(
        "min-w-0 max-w-full border-t border-line-soft px-4",
        compact ? "py-2" : "py-3",
        filePaste.isDragging && "bg-amber-soft/30",
      )}
      onDragLeave={filePaste.handleDragLeave}
      onDragOver={filePaste.handleDragOver}
      onDrop={filePaste.handleDrop}
      onPaste={canAttachFiles ? filePaste.handlePaste : undefined}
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
              disabled={sendPending}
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
      {filesEnabled ? (
        <PastedImageStrip
          className="mt-2"
          disabled={!canAttachFiles}
          errorReason={filePaste.errorReason}
          files={composerFiles}
          limits={SCRATCH_STRIP_LIMITS}
          previews={filePaste.previews}
          onDismissError={filePaste.clearError}
          onRemove={filePaste.removeFile}
        />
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

  return (
    <>
      {showLivePreview && runId && !compact && attachmentsEnabled ? (
        <LivePreviewPanel
          runId={runId}
          onAttachCapture={
            canAttachFiles
              ? (file, receipt) => {
                  void attachCapture(file, receipt);
                }
              : undefined
          }
        />
      ) : null}
      {form}
    </>
  );
}
