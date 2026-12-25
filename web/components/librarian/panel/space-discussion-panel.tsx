"use client";

import type { ActiveLibrarianContext } from "@/components/librarian/panel/librarian-panel-helpers";
import type { ReactElement } from "react";

import {
  ArrowPathIcon,
  ArrowsPointingInIcon,
  ArrowsPointingOutIcon,
  ArrowTopRightOnSquareIcon,
  DocumentTextIcon,
  LockClosedIcon,
  PaperAirplaneIcon,
  StopIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import clsx from "clsx";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";

import { MessageImageAttachments } from "@/components/attachments/message-image-attachments";
import {
  ImageAttachButton,
  PastedImageStrip,
} from "@/components/attachments/pasted-image-strip";
import { useImagePaste } from "@/components/attachments/use-image-paste";
import { useConversationMemoryDisclosure } from "@/components/brain/injected-memory-disclosure";
import { LibrarianPanelShell } from "@/components/librarian/panel/panel-shell";
import { PersonalLibrarianPanel } from "@/components/librarian/panel/personal-librarian-panel";
import { usePanelPresentation } from "@/components/librarian/panel/use-panel-presentation";
import { SpaceStructuredAsk } from "@/components/spaces/space-structured-ask";
import { useSpaceDiscussion } from "@/components/spaces/use-space-discussion";
import { Button } from "@/components/ui/button";
import { fieldRecipe } from "@/components/ui/primitives";

export function SpaceDiscussionLibrarianPanel({
  librarian,
  discussionId,
}: {
  librarian: ActiveLibrarianContext;
  discussionId: string;
}): ReactElement {
  const pathname = usePathname();
  const t = useTranslations("librarian");
  const tSpaces = useTranslations("spaces");
  const [personalMode, setPersonalMode] = useState(false);
  const renderMemoryDisclosure = useConversationMemoryDisclosure(
    librarian.ownerId,
  );
  const {
    mode,
    modal,
    expanded,
    setExpanded,
    panelClass,
    open,
    closePanel,
    panelRef,
    composerRef,
  } = usePanelPresentation({ librarian, active: !personalMode });
  const thread = useSpaceDiscussion({
    discussionId,
    viewerId: librarian.ownerId,
    enabled: open && !personalMode,
    streamEnabled: pathname !== `/product/discussions/${discussionId}`,
  });
  const listRef = useRef<HTMLDivElement>(null);
  const lastMsgId = thread.messages.at(-1)?.id ?? null;

  useEffect(() => {
    const list = listRef.current;

    if (!list || !lastMsgId) return;
    list.scrollTop = list.scrollHeight;
  }, [lastMsgId]);

  const detail = thread.detail;
  const activeTurn =
    detail?.activeTurn &&
    (detail.activeTurn.status === "queued" ||
      detail.activeTurn.status === "running")
      ? detail.activeTurn
      : null;
  const retryableTurn = thread.retryableTurn;
  const pasteDisabled = !detail?.canSend || thread.accessLost || thread.sending;
  const imagePaste = useImagePaste({ disabled: pasteDisabled });

  if (personalMode) {
    return (
      <PersonalLibrarianPanel
        key={librarian.ownerId}
        librarian={librarian}
        onReturnToSpace={() => {
          imagePaste.clearError();
          setPersonalMode(false);
        }}
      />
    );
  }

  async function handleSend(): Promise<void> {
    if (pasteDisabled) return;
    const ok = await thread.sendMessage({ files: imagePaste.files });

    if (ok) imagePaste.clearFiles();
  }

  return (
    <LibrarianPanelShell
      closePanel={closePanel}
      dataContext="space_discussion"
      dataDiscussionId={discussionId}
      expanded={expanded}
      modal={modal}
      mode={mode}
      open={open}
      panelClass={panelClass}
      panelRef={panelRef}
    >
      <header className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3">
        <h2 className="m-0 mr-auto truncate text-[14px] font-semibold">
          {detail?.discussion.title ?? t("title")}
        </h2>
        <Button
          data-testid="librarian-switch-personal"
          size="sm"
          type="button"
          variant="ghost"
          onClick={() => setPersonalMode(true)}
        >
          {t("switchToPersonal")}
        </Button>
        {mode === "fullscreen" ? null : (
          <Button
            aria-label={expanded ? t("collapseReading") : t("expandReading")}
            aria-pressed={expanded}
            data-testid="librarian-expand"
            size="sm"
            title={expanded ? t("collapseReading") : t("expandReading")}
            type="button"
            variant="ghost"
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? (
              <ArrowsPointingInIcon aria-hidden className="h-4 w-4" />
            ) : (
              <ArrowsPointingOutIcon aria-hidden className="h-4 w-4" />
            )}
          </Button>
        )}
        <Button
          aria-label={t("close")}
          data-testid="librarian-close"
          size="sm"
          title={t("close")}
          type="button"
          variant="ghost"
          onClick={closePanel}
        >
          <XMarkIcon aria-hidden className="h-4 w-4" />
        </Button>
        <div className="flex w-full min-w-0 flex-wrap items-center gap-2">
          <span
            className="inline-flex min-w-0 items-center gap-1 truncate rounded-full border border-amber-line bg-amber-soft px-2.5 py-0.5 font-mono text-[11px] text-amber"
            data-testid="librarian-space-context-badge"
          >
            {t("spaceDiscussionBadge")}
          </span>
          <Link
            className="inline-flex items-center gap-1 text-[11px] text-mute hover:text-ink hover:underline"
            href={`/product/discussions/${discussionId}`}
            prefetch={false}
          >
            <ArrowTopRightOnSquareIcon aria-hidden className="h-3.5 w-3.5" />
            {t("openDiscussionPage")}
          </Link>
        </div>
      </header>

      <div className="relative min-h-0 flex-1">
        <div
          ref={listRef}
          aria-label={t("transcriptLabel")}
          aria-live="polite"
          className="grid h-full content-start gap-2.5 overflow-y-auto px-4 py-3"
          data-testid="librarian-transcript"
          role="log"
        >
          {thread.hasMoreBefore ? (
            <Button
              className="justify-self-start"
              disabled={thread.loadingOlder}
              size="sm"
              type="button"
              variant="ghost"
              onClick={() => void thread.loadOlder()}
            >
              {thread.loadingOlder
                ? tSpaces("discussions.loadingOlder")
                : tSpaces("discussions.loadOlder")}
            </Button>
          ) : null}

          {thread.loading && thread.messages.length === 0 ? (
            <p className="m-0 text-xs text-mute" role="status">
              {tSpaces("discussions.loading")}
            </p>
          ) : thread.messages.length === 0 ? (
            <p className="m-0 text-[12.5px] text-mute">
              {tSpaces("discussions.emptyMessages")}
            </p>
          ) : (
            thread.messages.map((message) => (
              <article
                key={message.id}
                className={clsx(
                  "min-w-0 rounded-lg border px-3 py-2 text-[12.5px]",
                  message.role === "user"
                    ? "border-line bg-ivory/60"
                    : "border-line bg-paper",
                )}
                data-seq={message.seq}
                data-testid="librarian-space-message"
              >
                <div className="mb-1 flex items-center justify-between gap-2 font-mono text-[10px] text-mute">
                  <span className="uppercase">
                    {message.role === "user"
                      ? tSpaces("discussions.roleUser")
                      : message.role === "assistant"
                        ? tSpaces("discussions.roleAssistant")
                        : tSpaces("discussions.roleSystem")}
                  </span>
                  <span>#{message.seq}</span>
                </div>
                {message.restricted ? (
                  <p className="m-0 inline-flex items-center gap-1 text-xs italic text-mute">
                    <LockClosedIcon aria-hidden className="h-3.5 w-3.5" />
                    {tSpaces("discussions.messageRestricted")}
                  </p>
                ) : (
                  <>
                    {message.askResponseToId || message.body ? (
                      <p className="m-0 whitespace-pre-wrap break-words text-ink">
                        {message.askResponseToId
                          ? tSpaces("discussions.structuredAnswerSent")
                          : message.body}
                      </p>
                    ) : null}
                    {message.attachments && message.attachments.length > 0 ? (
                      <MessageImageAttachments
                        attachments={message.attachments}
                        className={message.body ? "mt-2" : ""}
                      />
                    ) : null}
                  </>
                )}
                <SpaceStructuredAsk
                  canSend={Boolean(detail?.canSend) && !thread.accessLost}
                  message={message}
                  refresh={thread.refresh}
                  viewerId={librarian.ownerId}
                />
                {!message.restricted && message.citations.length > 0 ? (
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {message.citations.map((citation, idx) => (
                      <span
                        key={`${citation.sourceKind}-${citation.sourceId}-${idx}`}
                        className="inline-flex items-center gap-1 rounded-full border border-line bg-ivory px-2 py-0.5 font-mono text-[10px] text-mute"
                      >
                        <DocumentTextIcon aria-hidden className="h-3 w-3" />
                        {citation.sourceKind}
                        {citation.sourceRevision
                          ? ` · ${citation.sourceRevision}`
                          : ""}
                      </span>
                    ))}
                  </div>
                ) : null}
                {!message.restricted && message.role === "assistant"
                  ? renderMemoryDisclosure(message.injectedMemory, "mt-2")
                  : null}
              </article>
            ))
          )}
          {activeTurn ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-line bg-amber-soft/70 px-3 py-2 text-xs text-ink"
              role="status"
            >
              <span>
                {activeTurn.status === "queued"
                  ? tSpaces("discussions.turnQueued")
                  : tSpaces("discussions.turnRunning")}
              </span>
            </div>
          ) : null}

          {!activeTurn && retryableTurn ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-ivory px-3 py-2 text-xs text-ink"
              role="alert"
            >
              <span>
                {retryableTurn.status === "cancelled"
                  ? tSpaces("discussions.turnCancelled")
                  : tSpaces("discussions.turnFailed")}
              </span>
              <Button
                disabled={thread.turnBusy}
                size="sm"
                type="button"
                variant="ghost"
                onClick={() => void thread.retryTurn(retryableTurn)}
              >
                <ArrowPathIcon aria-hidden className="h-3.5 w-3.5" />
                {tSpaces("discussions.turnRetry")}
              </Button>
            </div>
          ) : null}
        </div>
      </div>

      <form
        className={clsx(
          "sticky bottom-0 border-t border-line bg-paper px-4 py-3",
          imagePaste.isDragging && "ring-2 ring-inset ring-amber-line",
        )}
        onDragLeave={imagePaste.handleDragLeave}
        onDragOver={imagePaste.handleDragOver}
        onDrop={imagePaste.handleDrop}
        onPaste={imagePaste.handlePaste}
        onSubmit={(event) => {
          event.preventDefault();
          void handleSend();
        }}
      >
        <PastedImageStrip
          className="mb-2"
          disabled={pasteDisabled}
          errorReason={imagePaste.errorReason}
          files={imagePaste.files}
          previews={imagePaste.previews}
          onDismissError={imagePaste.clearError}
          onRemove={imagePaste.removeFile}
        />
        <textarea
          ref={composerRef}
          aria-label={t("composerLabel")}
          className={fieldRecipe({
            className: "max-h-40 resize-y",
            multiline: true,
          })}
          data-testid="librarian-composer"
          disabled={!detail?.canSend || thread.accessLost}
          placeholder={t("composerPlaceholder")}
          value={thread.draft}
          onChange={(event) => {
            thread.clearError();
            imagePaste.clearError();
            thread.setDraft(event.target.value);
          }}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              void handleSend();
            }
          }}
        />
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <ImageAttachButton
            disabled={pasteDisabled}
            onFiles={(incoming) => void imagePaste.addFiles(incoming, "picker")}
          />
          <Button
            data-testid="librarian-send"
            disabled={
              !detail?.canSend ||
              thread.accessLost ||
              thread.sending ||
              (thread.draft.trim().length === 0 &&
                imagePaste.files.length === 0)
            }
            size="sm"
            type="submit"
            variant="primary"
          >
            <PaperAirplaneIcon aria-hidden className="h-4 w-4" />
            {t("send")}
          </Button>
          <Button
            data-testid="librarian-stop-response"
            disabled={!activeTurn || thread.turnBusy}
            size="sm"
            type="button"
            variant="ghost"
            onClick={() => {
              if (activeTurn) void thread.cancelTurn(activeTurn);
            }}
          >
            <StopIcon aria-hidden className="h-4 w-4" />
            {t("stopResponse")}
          </Button>
        </div>
        {thread.errorKey ? (
          <p
            className="m-0 mt-1.5 text-[12px] leading-[1.45] text-danger"
            data-testid="librarian-error"
            role="alert"
          >
            {tSpaces(thread.errorKey)}
          </p>
        ) : null}
      </form>
    </LibrarianPanelShell>
  );
}
