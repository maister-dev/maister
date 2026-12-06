"use client";

import type { ReactElement } from "react";
import type { TranscriptMessage } from "@/components/run-transcript/transcript-view";
import type { LibrarianPanelMode } from "@/components/librarian/panel-mode";
import type { LibrarianSubject } from "@/lib/librarian/types";
import type { ReceiptAttachments } from "@/lib/librarian/action-history";
import type { LibrarianCardView } from "@/lib/librarian/read-models";
import type {
  LibrarianWorkView,
  LibrarianMessageDto,
  LibrarianUpdateDto,
} from "@/lib/librarian/view";
import type { SpaceDiscussionCreateResult } from "@/lib/spaces/types";

import {
  ArrowDownIcon,
  ArrowsPointingInIcon,
  ArrowsPointingOutIcon,
  ArrowPathIcon,
  ArrowTopRightOnSquareIcon,
  CircleStackIcon,
  DocumentTextIcon,
  LockClosedIcon,
  PaperAirplaneIcon,
  PaperClipIcon,
  StopIcon,
  TrashIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import clsx from "clsx";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
} from "react";

import { LibrarianQuestion } from "./librarian-question";

import {
  PersonalMemoryForgetDialog,
  useConversationMemoryDisclosure,
  type PersonalMemoryForgetTarget,
} from "@/components/brain/injected-memory-disclosure";
import { MessageImageAttachments } from "@/components/attachments/message-image-attachments";
import {
  ImageAttachButton,
  PastedImageStrip,
} from "@/components/attachments/pasted-image-strip";
import { useImagePaste } from "@/components/attachments/use-image-paste";
import { SpaceStructuredAsk } from "@/components/spaces/space-structured-ask";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { fieldRecipe } from "@/components/ui/primitives";
import { useLibrarian } from "@/components/librarian/librarian-provider";
import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import { LibrarianMemoryDialog } from "@/components/librarian/librarian-memory-dialog";
import {
  LibrarianReceipt,
  LibrarianWork,
} from "@/components/librarian/librarian-work";
import { librarianPanelMode } from "@/components/librarian/panel-mode";
import { TranscriptView } from "@/components/run-transcript/transcript-view";
import {
  readStoredSpaceDraft,
  spaceNewDiscussionDraftKey,
  useSpaceDiscussion,
  writeStoredSpaceDraft,
} from "@/components/spaces/use-space-discussion";
import { useModalA11y } from "@/components/use-modal-a11y";
import { logPasteDebug } from "@/lib/attachments/clipboard-images";
import { readSpaceApiErrorKey } from "@/lib/spaces/ui-helpers";
import { useIsClient } from "@/lib/use-is-client";

type WorkMessages = {
  historyGeneration: number | null;
  currentSegmentId: string | null;
  messages: LibrarianMessageDto[];
  hasMore: boolean;
  receiptAttachments: ReceiptAttachments;
};

const STICK_THRESHOLD_PX = 32;
const PAGE_LIMIT = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type SendBlock =
  "disabled" | "no_runner" | "resetting" | "question" | "empty" | "sending";

type RefusalBody = { code?: string; details?: { reason?: string } } | null;

export function draftStorageKey(ownerId: string): string {
  return `maister.librarian.draft.${ownerId}`;
}

function readDraft(ownerId: string): string {
  try {
    return window.localStorage.getItem(draftStorageKey(ownerId)) ?? "";
  } catch {
    return "";
  }
}

function writeDraft(ownerId: string, draft: string): void {
  try {
    if (draft) window.localStorage.setItem(draftStorageKey(ownerId), draft);
    else window.localStorage.removeItem(draftStorageKey(ownerId));
  } catch {
    // Storage may be blocked; the draft then lives only in memory.
  }
}

/** The page the owner may attach explicitly — a run or a project by the id
 * or slug in the URL, never the page's history (ADR-191 D6). */
export function attachableSubject(pathname: string): LibrarianSubject | null {
  const run = /^\/runs\/([^/]+)/.exec(pathname);

  if (run && UUID.test(run[1])) return { runId: run[1] };
  const project = /^\/projects\/([^/]+)/.exec(pathname);

  if (project && project[1] !== "new") return { projectSlug: project[1] };

  return null;
}

export function refusalKey(body: RefusalBody): string {
  const reason = body?.details?.reason;

  switch (body?.code) {
    case "CONFIG":
      return reason === "librarian_disabled" ? "errorDisabled" : "errorSend";
    case "EXECUTOR_UNAVAILABLE":
      return "errorNoRunner";
    case "BUDGET_EXCEEDED":
      return "errorBudget";
    case "CONFLICT":
      if (reason === "reset_in_progress") return "errorResetting";
      if (reason === "question_awaiting_answer") return "sendBlocked_question";

      return "errorSend";
    case "PRECONDITION":
      return reason === "not_found" ? "errorSubjectNotFound" : "errorSend";
    default:
      return "errorSend";
  }
}

function sendBlockOf(
  view: LibrarianWorkView | null,
  draft: string,
  sending: boolean,
  hasFiles = false,
): SendBlock | null {
  if (view && view.conversation.resetState !== "none") return "resetting";
  if (view?.activeTurn?.status === "awaiting_answer") return "question";
  if (view?.availability.state === "disabled") return "disabled";
  if (view && view.availability.state !== "ready") return "no_runner";
  if (sending) return "sending";
  if (!draft.trim() && !hasFiles) return "empty";

  return null;
}

function systemText(
  t: ReturnType<typeof useTranslations>,
  body: string | null,
): string {
  if (body === "private_answer_queued") return t("questionAccepted");
  if (body === "turn_stopped") return t("systemTurnStopped");
  if (body?.startsWith("turn_failed:")) {
    const reason = body.slice("turn_failed:".length);

    return t.has(`systemTurnFailed_${reason}`)
      ? t(`systemTurnFailed_${reason}`)
      : t("systemTurnFailed");
  }

  return body ?? "";
}

function mergeMessages(
  current: LibrarianMessageDto[],
  incoming: LibrarianMessageDto[],
): LibrarianMessageDto[] {
  const byId = new Map(current.map((message) => [message.id, message]));

  for (const message of incoming) byId.set(message.id, message);

  return [...byId.values()].sort((a, b) =>
    BigInt(a.seq) < BigInt(b.seq) ? -1 : BigInt(a.seq) > BigInt(b.seq) ? 1 : 0,
  );
}

function updateTaskPath(update: LibrarianUpdateDto | null): string | null {
  const task = update?.task;
  const number = task?.taskKey?.match(/-(\d+)$/)?.[1];

  return task?.available && task.projectSlug && number
    ? `/projects/${task.projectSlug}/tasks/${number}`
    : null;
}

export function LibrarianPanel(): ReactElement | null {
  const librarian = useLibrarian();

  if (!librarian) return null;

  if (librarian.routeContext.mode === "space_discussion") {
    return (
      <SpaceDiscussionLibrarianPanel
        key={`${librarian.ownerId}:discussion:${librarian.routeContext.discussionId}`}
        discussionId={librarian.routeContext.discussionId}
      />
    );
  }

  if (librarian.routeContext.mode === "space_new") {
    return (
      <SpaceNewLibrarianPanel
        key={`${librarian.ownerId}:space:${librarian.routeContext.spaceId}`}
        spaceId={librarian.routeContext.spaceId}
      />
    );
  }

  return <LibrarianPanelBody key={librarian.ownerId} />;
}

function usePanelPresentation(active: boolean): {
  mode: LibrarianPanelMode;
  modal: boolean;
  expanded: boolean;
  setExpanded: React.Dispatch<React.SetStateAction<boolean>>;
  panelClass: string;
  open: boolean;
  closePanel: () => void;
  panelRef: React.RefObject<HTMLDivElement | null>;
  composerRef: React.RefObject<HTMLTextAreaElement | null>;
} {
  const librarian = useLibrarian()!;
  const pathname = usePathname() ?? "/";
  const {
    open: logicalOpen,
    suspended,
    hostComposerVisible,
    closePanel,
    takeOpener,
  } = librarian;
  const open = logicalOpen && !suspended;
  const panelRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const wasOpenRef = useRef(false);
  const [viewportWidth, setViewportWidth] = useState<number | null>(null);
  const [expanded, setExpanded] = useState(false);

  const mode: LibrarianPanelMode =
    viewportWidth === null
      ? "docked"
      : librarianPanelMode({ viewportWidth, pathname, hostComposerVisible });
  const modal = mode !== "docked" || expanded;

  useEffect(() => {
    const measure = () => setViewportWidth(window.innerWidth);

    measure();
    window.addEventListener("resize", measure);

    return () => window.removeEventListener("resize", measure);
  }, []);

  useModalA11y(panelRef, closePanel, active && open && modal);

  useEffect(() => {
    if (open) {
      const opening = !wasOpenRef.current;

      wasOpenRef.current = true;
      if (opening) composerRef.current?.focus();

      return;
    }
    if (wasOpenRef.current) {
      wasOpenRef.current = false;
      takeOpener()?.focus();
    }
  }, [open, modal, takeOpener]);

  const panelClass = clsx(
    "flex-col border-line bg-paper text-ink",
    open ? "flex" : "hidden",
    mode === "fullscreen" && "fixed inset-0 z-[60] h-[100dvh] w-full",
    mode !== "fullscreen" &&
      modal &&
      clsx(
        "fixed inset-y-0 right-0 z-[60] h-[100dvh] border-l shadow-2xl",
        expanded
          ? "w-[min(960px,calc(100vw-32px))]"
          : "w-[min(480px,calc(100vw-64px))]",
      ),
    !modal &&
      "sticky top-[57px] h-[calc(100dvh-57px-36px)] w-[clamp(360px,28vw,440px)] self-start border-l",
  );

  return {
    mode,
    modal,
    expanded,
    setExpanded,
    panelClass,
    open,
    closePanel,
    panelRef,
    composerRef,
  };
}

function SpaceDiscussionLibrarianPanel({
  discussionId,
}: {
  discussionId: string;
}): ReactElement {
  const librarian = useLibrarian()!;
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
  } = usePanelPresentation(!personalMode);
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

  if (personalMode) {
    return (
      <LibrarianPanelBody
        key={librarian.ownerId}
        onReturnToSpace={() => setPersonalMode(false)}
      />
    );
  }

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

  async function handleSend(): Promise<void> {
    if (pasteDisabled) return;
    const ok = await thread.sendMessage({ files: imagePaste.files });
    if (ok) imagePaste.clearFiles();
  }

  return (
    <>
      {open && modal ? (
        <div
          aria-hidden
          className="fixed inset-0 z-[55] bg-black/30"
          data-testid="librarian-backdrop"
          onClick={closePanel}
        />
      ) : null}
      <div
        ref={panelRef}
        aria-label={t("panelLabel")}
        aria-modal={modal ? true : undefined}
        className={panelClass}
        data-context="space_discussion"
        data-discussion-id={discussionId}
        data-mode={expanded && mode !== "fullscreen" ? "expanded" : mode}
        data-testid="librarian-panel"
        id="librarian-panel"
        role={modal ? "dialog" : "complementary"}
        onKeyDown={(event) => {
          if (!modal && event.key === "Escape") {
            event.stopPropagation();
            closePanel();
          }
        }}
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
                          className={message.body ? "mt-2" : undefined}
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
            onPaste={imagePaste.handlePaste}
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
      </div>
    </>
  );
}

function SpaceNewLibrarianPanel({
  spaceId,
}: {
  spaceId: string;
}): ReactElement {
  const librarian = useLibrarian()!;
  const router = useRouter();
  const t = useTranslations("librarian");
  const tSpaces = useTranslations("spaces");
  const [, startTransition] = useTransition();
  const [personalMode, setPersonalMode] = useState(false);
  const [createdDiscussionId, setCreatedDiscussionId] = useState<string | null>(
    null,
  );
  const draftKey = spaceNewDiscussionDraftKey(librarian.ownerId, spaceId);
  const [draft, setDraftState] = useState("");
  const [sending, setSending] = useState(false);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const pendingKeyRef = useRef<{ signature: string; key: string } | null>(null);
  const imagePaste = useImagePaste({ disabled: sending });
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
  } = usePanelPresentation(!personalMode && !createdDiscussionId);

  useEffect(() => {
    let active = true;

    queueMicrotask(() => {
      if (active) setDraftState(readStoredSpaceDraft(draftKey));
    });

    return () => {
      active = false;
    };
  }, [draftKey]);

  function updateDraft(next: string): void {
    setDraftState(next);
    writeStoredSpaceDraft(draftKey, next);
  }

  if (personalMode) {
    return (
      <LibrarianPanelBody
        key={librarian.ownerId}
        onReturnToSpace={() => setPersonalMode(false)}
      />
    );
  }

  if (createdDiscussionId) {
    return (
      <SpaceDiscussionLibrarianPanel
        key={`${librarian.ownerId}:discussion:${createdDiscussionId}`}
        discussionId={createdDiscussionId}
      />
    );
  }

  async function handleStartDiscussion(): Promise<void> {
    const trimmed = draft.trim();
    const stagedFiles = imagePaste.files;

    if ((!trimmed && stagedFiles.length === 0) || sending) return;
    setSending(true);
    setErrorKey(null);
    const signature = JSON.stringify({
      body: trimmed,
      filesFingerprint: imagePaste.fingerprint,
    });
    const idempotencyKey =
      pendingKeyRef.current?.signature === signature
        ? pendingKeyRef.current.key
        : crypto.randomUUID();

    pendingKeyRef.current = { signature, key: idempotencyKey };

    try {
      const payload = {
        scopeKind: "space" as const,
        spaceId,
        ...(trimmed ? { initialMessage: trimmed } : {}),
      };
      let res: Response;
      if (stagedFiles.length > 0) {
        const formData = new FormData();
        formData.set("payload", JSON.stringify(payload));
        for (const file of stagedFiles) {
          formData.append("files", file);
        }
        res = await fetch("/api/space-discussions", {
          method: "POST",
          headers: {
            "idempotency-key": idempotencyKey,
          },
          body: formData,
        });
      } else {
        res = await fetch("/api/space-discussions", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": idempotencyKey,
          },
          body: JSON.stringify(payload),
        });
      }

      if (!res.ok) {
        const parsed = await readSpaceApiErrorKey(res);

        if (parsed.key === "errors.idempotency_payload_mismatch") {
          pendingKeyRef.current = null;
        }
        setErrorKey(parsed.key);

        return;
      }

      const created = (await res.json()) as SpaceDiscussionCreateResult;

      pendingKeyRef.current = null;
      updateDraft("");
      imagePaste.clearFiles();
      setCreatedDiscussionId(created.discussion.id);
      startTransition(() => {
        router.push(`/product/discussions/${created.discussion.id}`);
        router.refresh();
      });
    } catch {
      setErrorKey("errors.generic");
    } finally {
      setSending(false);
    }
  }

  return (
    <>
      {open && modal ? (
        <div
          aria-hidden
          className="fixed inset-0 z-[55] bg-black/30"
          data-testid="librarian-backdrop"
          onClick={closePanel}
        />
      ) : null}
      <div
        ref={panelRef}
        aria-label={t("panelLabel")}
        aria-modal={modal ? true : undefined}
        className={panelClass}
        data-context="space_new"
        data-mode={expanded && mode !== "fullscreen" ? "expanded" : mode}
        data-space-id={spaceId}
        data-testid="librarian-panel"
        id="librarian-panel"
        role={modal ? "dialog" : "complementary"}
        onKeyDown={(event) => {
          if (!modal && event.key === "Escape") {
            event.stopPropagation();
            closePanel();
          }
        }}
      >
        <header className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3">
          <h2 className="m-0 mr-auto text-[14px] font-semibold">
            {t("title")}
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
              {t("spaceNewBadge")}
            </span>
          </div>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
          <p className="m-0 text-[12.5px] leading-relaxed text-mute">
            {t("spaceNewHint")}
          </p>
        </div>

        <form
          className={clsx(
            "sticky bottom-0 border-t border-line bg-paper px-4 py-3",
            imagePaste.isDragging && "ring-2 ring-inset ring-amber-line",
          )}
          onDragLeave={imagePaste.handleDragLeave}
          onDragOver={imagePaste.handleDragOver}
          onDrop={imagePaste.handleDrop}
          onSubmit={(event) => {
            event.preventDefault();
            void handleStartDiscussion();
          }}
        >
          <PastedImageStrip
            className="mb-2"
            disabled={sending}
            errorReason={imagePaste.errorReason}
            files={imagePaste.files}
            previews={imagePaste.previews}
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
            placeholder={t("composerPlaceholder")}
            value={draft}
            onChange={(event) => {
              setErrorKey(null);
              updateDraft(event.target.value);
            }}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                void handleStartDiscussion();
              }
            }}
            onPaste={imagePaste.handlePaste}
          />
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <ImageAttachButton
              disabled={sending}
              onFiles={(incoming) => void imagePaste.addFiles(incoming, "picker")}
            />
            <Button
              data-testid="librarian-send"
              disabled={
                sending ||
                (draft.trim().length === 0 && imagePaste.files.length === 0)
              }
              size="sm"
              type="submit"
              variant="primary"
            >
              <PaperAirplaneIcon aria-hidden className="h-4 w-4" />
              {t("send")}
            </Button>
          </div>
          {errorKey ? (
            <p
              className="m-0 mt-1.5 text-[12px] leading-[1.45] text-danger"
              data-testid="librarian-error"
              role="alert"
            >
              {tSpaces(errorKey)}
            </p>
          ) : null}
        </form>
      </div>
    </>
  );
}

function LibrarianPanelBody({
  onReturnToSpace,
}: {
  onReturnToSpace?: () => void;
}): ReactElement {
  const librarian = useLibrarian()!;
  const t = useTranslations("librarian");
  const stageT = useTranslations("workStage");
  const runStatusT = useTranslations("run.runStatus");
  const pathname = usePathname() ?? "/";
  const {
    open: logicalOpen,
    suspended,
    ownerId,
    changeTick,
    accessTick,
    hostComposerVisible,
    closePanel,
    takeOpener,
    setIndicator,
  } = librarian;
  const open = logicalOpen && !suspended;
  const wasPeekSuspended = useRef(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const stickRef = useRef(true);
  const savedScrollRef = useRef<number | null>(null);
  const pendingClientIdRef = useRef<string | null>(null);
  const refreshIdRef = useRef(0);
  const wasOpenRef = useRef(false);
  const [viewportWidth, setViewportWidth] = useState<number | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [view, setView] = useState<LibrarianWorkView | null>(null);
  const [messages, setMessages] = useState<LibrarianMessageDto[]>([]);
  const [attachments, setAttachments] = useState<ReceiptAttachments>({});
  const [hasOlder, setHasOlder] = useState(false);
  const [readingOlder, setReadingOlder] = useState(false);
  const [appliedAccess, setAppliedAccess] = useState(-1);
  const [reconcileTick, setReconcileTick] = useState(0);
  const [forgetTarget, setForgetTarget] =
    useState<PersonalMemoryForgetTarget | null>(null);

  function reconcileCuration(): void {
    refreshIdRef.current++;
    setReconcileTick((tick) => tick + 1);
  }
  const renderMemoryDisclosure = useConversationMemoryDisclosure(ownerId, {
    onRequestForget: setForgetTarget,
    onCurated: reconcileCuration,
  });
  const generation = useRef<number | null>(null);
  const currentSegment = useRef<string | null>(null);
  const accessVersion = useRef(accessTick);
  const oldestLoadedSeq = useRef<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [draft, setDraft] = useState("");
  const [subject, setSubject] = useState<LibrarianSubject | null>(null);
  const [includeWorkspaceKnowledge, setIncludeWorkspaceKnowledge] =
    useState(true);
  const [sending, setSending] = useState(false);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [busyCardId, setBusyCardId] = useState<string | null>(null);
  const [busyUpdateId, setBusyUpdateId] = useState<string | null>(null);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [resetBusy, setResetBusy] = useState(false);
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [clearPreview, setClearPreview] = useState<{
    previewDigest: string;
    messages: number;
    summaries: number;
    snapshots: number;
    cards: number;
    linksUnavailable: number;
    operationsKept: number;
  } | null>(null);
  const [clearBusy, setClearBusy] = useState(false);
  const [showJump, setShowJump] = useState(false);

  const mode: LibrarianPanelMode =
    viewportWidth === null
      ? "docked"
      : librarianPanelMode({ viewportWidth, pathname, hostComposerVisible });
  const modal = mode !== "docked" || expanded;

  useEffect(() => {
    const measure = () => setViewportWidth(window.innerWidth);

    measure();
    window.addEventListener("resize", measure);

    return () => window.removeEventListener("resize", measure);
  }, []);

  // The stored draft is read once the client takes over, and again per owner.
  const isClient = useIsClient();
  const [draftOwner, setDraftOwner] = useState<string | null>(null);
  const draftLoaded = draftOwner === ownerId;

  if (isClient && !draftLoaded) {
    setDraftOwner(ownerId);
    setDraft(readDraft(ownerId));
  }

  useEffect(() => {
    if (draftLoaded) writeDraft(ownerId, draft);
  }, [ownerId, draft, draftLoaded]);

  const refresh = useCallback(async (): Promise<void> => {
    const refreshId = ++refreshIdRef.current;
    const accessAtRequest = accessTick;

    try {
      const conversationRes = await fetch(
        "/api/librarian/conversation?view=work",
        { cache: "no-store" },
      );

      if (!conversationRes.ok)
        throw new Error("Librarian conversation read failed");
      const nextView = (await conversationRes.json()) as LibrarianWorkView;
      const nextGeneration = nextView.conversation.historyGeneration;

      if (refreshId !== refreshIdRef.current) return;
      if (nextGeneration === undefined)
        throw new Error("Librarian history generation is unavailable");
      if (generation.current !== null && nextGeneration < generation.current)
        return;
      const resetPage =
        generation.current !== nextGeneration ||
        accessVersion.current !== accessAtRequest;

      if (resetPage) {
        setMessages([]);
        setAttachments({});
        setHasOlder(false);
      } else if (currentSegment.current !== nextView.segment.id) {
        setAttachments({});
      }
      generation.current = nextGeneration;
      currentSegment.current = nextView.segment.id;
      const messagesRes = await fetch(
        `/api/librarian/messages?limit=${PAGE_LIMIT}&view=work`,
        { cache: "no-store" },
      );

      if (!messagesRes.ok) throw new Error("Librarian message read failed");
      const page = (await messagesRes.json()) as WorkMessages;
      const previousIds = new Set(page.messages.map((message) => message.id));

      if (refreshId !== refreshIdRef.current) return;
      if (
        page.historyGeneration !== nextGeneration ||
        page.currentSegmentId !== nextView.segment.id
      ) {
        if (
          page.historyGeneration !== null &&
          page.historyGeneration > nextGeneration
        ) {
          generation.current = page.historyGeneration;
          setMessages([]);
          setHasOlder(false);
        }
        setAttachments({});
        setView(null);
        // A concurrent reset/clear changed the two snapshot reads. Resolve
        // both again through the ordinary invalidation path.
        setReconcileTick((value) => value + 1);

        return;
      }
      setView(nextView);
      accessVersion.current = accessAtRequest;
      setAppliedAccess(accessAtRequest);
      setIndicator(nextView.indicator.state);
      setMessages((current) => mergeMessages(current, page.messages));
      setAttachments((current) => ({
        ...Object.fromEntries(
          Object.entries(current).filter(([id]) => !previousIds.has(id)),
        ),
        ...page.receiptAttachments,
      }));
      const first = page.messages[0];
      const oldest = oldestLoadedSeq.current;

      setHasOlder((current) =>
        resetPage || !first || !oldest || BigInt(first.seq) <= BigInt(oldest)
          ? page.hasMore
          : current,
      );
      if (resetPage || !oldest) {
        oldestLoadedSeq.current = first?.seq ?? null;
      }
      setLoadFailed(false);
    } catch {
      if (refreshId === refreshIdRef.current) setLoadFailed(true);
    }
  }, [accessTick, setIndicator]);

  useEffect(() => {
    if (!open) return;
    let active = true;

    queueMicrotask(() => {
      if (active) void refresh();
    });

    return () => {
      active = false;
      refreshIdRef.current++;
    };
  }, [open, changeTick, reconcileTick, refresh]);

  async function readOlderMessages(): Promise<void> {
    const first = messages[0];
    const request = refreshIdRef.current;

    if (!first || readingOlder) return;
    setReadingOlder(true);
    try {
      const response = await fetch(
        `/api/librarian/messages?limit=${PAGE_LIMIT}&beforeSeq=${first.seq}&view=work`,
        { cache: "no-store" },
      );

      if (!response.ok) throw new Error("Librarian message page read failed");
      const page = (await response.json()) as WorkMessages;

      if (
        request !== refreshIdRef.current ||
        page.historyGeneration !== generation.current ||
        page.currentSegmentId !== currentSegment.current
      )
        return;
      setMessages((current) => mergeMessages(current, page.messages));
      setAttachments((current) => ({ ...current, ...page.receiptAttachments }));
      oldestLoadedSeq.current = page.messages[0]?.seq ?? first.seq;
      setHasOlder(page.hasMore);
    } catch {
      if (request === refreshIdRef.current) setLoadFailed(true);
    } finally {
      setReadingOlder(false);
    }
  }

  const transcript = useMemo<TranscriptMessage[]>(
    () =>
      messages
        .filter(
          (message) =>
            message.deliveryState !== "queued" &&
            message.deliveryState !== "withdrawn" &&
            message.deliveryState !== "withdrawn_by_reset",
        )
        .map((message) => ({
          id: message.id,
          role:
            message.authorKind === "owner"
              ? "user"
              : message.authorKind === "system"
                ? "system"
                : "assistant",
          content: message.masked
            ? t("messageUnavailable")
            : message.turnVariant === "explain"
              ? t("explainRequest")
              : message.authorKind === "system"
                ? systemText(t, message.body)
                : (message.body ?? ""),
          createdAt: message.createdAt,
          injectedMemory:
            !message.masked && message.authorKind === "librarian"
              ? (message.injectedMemory ?? null)
              : null,
        })),
    [messages, t],
  );
  const questions = useMemo(
    () =>
      new Map(
        messages.filter((m) => m.card && !m.masked).map((m) => [m.id, m.card]),
      ),
    [messages],
  );
  const updatesById = useMemo(
    () =>
      new Map(
        messages
          .filter((message) => message.update && !message.masked)
          .map((message) => [message.id, message]),
      ),
    [messages],
  );
  const lastMessageId = transcript[transcript.length - 1]?.id ?? null;

  // LUI-06: a reader who scrolled up stays where they are; the list follows
  // only a reader already at the bottom.
  useEffect(() => {
    const list = listRef.current;

    if (!list || !lastMessageId) return;
    if (stickRef.current) {
      list.scrollTop = list.scrollHeight;
      setShowJump(false);
    } else {
      setShowJump(true);
    }
  }, [lastMessageId]);
  function onListScroll(): void {
    const list = listRef.current;

    if (!list) return;
    savedScrollRef.current = list.scrollTop;
    stickRef.current =
      list.scrollHeight - list.scrollTop - list.clientHeight <
      STICK_THRESHOLD_PX;
    if (stickRef.current) setShowJump(false);
  }
  function jumpToLatest(): void {
    const list = listRef.current;

    if (!list) return;
    list.scrollTop = list.scrollHeight;
    stickRef.current = true;
    setShowJump(false);
  }
  // The read cursor follows what the owner has actually been shown.
  const lastSeq = view?.conversation.lastSeq ?? null;
  const readThrough = view?.conversation.readThroughSeq ?? null;

  useEffect(() => {
    if (!open || lastSeq === null || readThrough === null) return;
    if (BigInt(lastSeq) <= BigInt(readThrough) || !stickRef.current) return;
    void fetch("/api/librarian/read-cursor", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seq: lastSeq }),
    }).catch(() => undefined);
  }, [open, lastSeq, readThrough, showJump]);
  useModalA11y(panelRef, closePanel, open && modal);

  // LUI-05: opening focuses the composer (after the modal hook's own initial
  // focus); closing returns focus to whatever opened the panel.
  useEffect(() => {
    if (suspended) {
      wasPeekSuspended.current = true;

      return;
    }
    const resumed = wasPeekSuspended.current;

    wasPeekSuspended.current = false;
    if (resumed && !open) {
      wasOpenRef.current = false;

      return;
    }
    if (open) {
      const opening = !wasOpenRef.current;

      wasOpenRef.current = true;
      if (opening) composerRef.current?.focus();
      const list = listRef.current;

      if (list && savedScrollRef.current !== null)
        list.scrollTop = savedScrollRef.current;

      return;
    }
    if (wasOpenRef.current) {
      wasOpenRef.current = false;
      takeOpener()?.focus();
    }
  }, [open, modal, takeOpener, suspended]);

  const activeTurn = view?.activeTurn ?? null;
  const responding = open && activeTurn?.status === "running";

  const pasteDisabled =
    sending ||
    (view !== null && view.conversation.resetState !== "none") ||
    view?.activeTurn?.status === "awaiting_answer" ||
    (view !== null && view.availability.state !== "ready");
  const imagePaste = useImagePaste({ disabled: pasteDisabled });

  useEffect(() => {
    pendingClientIdRef.current = null;
  }, [imagePaste.fingerprint]);

  const sendBlock = sendBlockOf(view, draft, sending, imagePaste.files.length > 0);
  const attachable = attachableSubject(pathname);

  async function send(): Promise<void> {
    if (sendBlock) return;
    const body = draft.trim();
    const outboundSubject = effectiveLibrarianSubject(
      subject,
      includeWorkspaceKnowledge,
    );
    const stagedFiles = imagePaste.files;

    pendingClientIdRef.current ??= crypto.randomUUID();
    setSending(true);
    setErrorKey(null);
    logPasteDebug("LibrarianPanelBody", "send", {
      hasBody: body.length > 0,
      fileCount: stagedFiles.length,
      hasSubject: Boolean(outboundSubject),
    });
    try {
      const payload = {
        clientMessageId: pendingClientIdRef.current,
        body,
        ...(outboundSubject ? { subject: outboundSubject } : {}),
      };
      let response: Response;
      if (stagedFiles.length > 0) {
        const formData = new FormData();
        formData.set("payload", JSON.stringify(payload));
        for (const file of stagedFiles) {
          formData.append("files", file);
        }
        response = await fetch("/api/librarian/messages", {
          method: "POST",
          body: formData,
        });
      } else {
        response = await fetch("/api/librarian/messages", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
      }

      if (!response.ok) {
        const nextErrorKey = refusalKey(
          (await response.json().catch(() => null)) as RefusalBody,
        );
        setErrorKey(nextErrorKey);
        logPasteDebug("LibrarianPanelBody", "sendFailed", {
          errorKey: nextErrorKey,
          preservedFiles: stagedFiles.length,
        });

        return;
      }
      pendingClientIdRef.current = null;
      setDraft("");
      imagePaste.clearFiles();
      stickRef.current = true;
      await refresh();
    } catch {
      setErrorKey("errorSend");
      logPasteDebug("LibrarianPanelBody", "sendError", {
        errorKey: "errorSend",
        preservedFiles: stagedFiles.length,
      });
    } finally {
      setSending(false);
    }
  }
  async function stopResponse(): Promise<void> {
    setErrorKey(null);
    const response = await fetch("/api/librarian/turns/current/stop", {
      method: "POST",
    }).catch(() => null);

    if (!response || !response.ok) setErrorKey("errorStop");
    await refresh();
  }
  async function withdraw(messageId: string): Promise<void> {
    setErrorKey(null);
    const response = await fetch(
      `/api/librarian/messages/${encodeURIComponent(messageId)}`,
      { method: "DELETE" },
    ).catch(() => null);

    if (!response || !response.ok) setErrorKey("errorWithdraw");
    await refresh();
  }
  async function decideCard(
    card: LibrarianCardView,
    decision: "accept" | "reject",
  ): Promise<void> {
    setBusyCardId(card.id);
    setErrorKey(null);

    try {
      const response = await fetch(
        `/api/librarian/cards/${encodeURIComponent(card.id)}/decide`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            decision,
            ...(card.action === "statement_accept" &&
            card.targetRevision !== null
              ? { expectedRevision: Number(card.targetRevision) }
              : {}),
          }),
        },
      );

      if (!response.ok) setErrorKey("errorCardDecision");
      await refresh();
      setReconcileTick((tick) => tick + 1);
    } catch {
      setErrorKey("errorCardDecision");
    } finally {
      setBusyCardId(null);
    }
  }
  async function explainUpdate(updateId: string): Promise<void> {
    setBusyUpdateId(updateId);
    setErrorKey(null);
    try {
      const response = await fetch(
        `/api/librarian/updates/${encodeURIComponent(updateId)}/explain`,
        { method: "POST" },
      );

      if (!response.ok) setErrorKey("errorExplain");
      await refresh();
    } catch {
      setErrorKey("errorExplain");
    } finally {
      setBusyUpdateId(null);
    }
  }
  const availability = view?.availability.state ?? null;
  const panelClass = clsx(
    "flex-col border-line bg-paper text-ink",
    open ? "flex" : "hidden",
    mode === "fullscreen" && "fixed inset-0 z-[60] h-[100dvh] w-full",
    mode !== "fullscreen" &&
      modal &&
      clsx(
        "fixed inset-y-0 right-0 z-[60] h-[100dvh] border-l shadow-2xl",
        expanded
          ? "w-[min(960px,calc(100vw-32px))]"
          : "w-[min(480px,calc(100vw-64px))]",
      ),
    !modal &&
      "sticky top-[57px] h-[calc(100dvh-57px-36px)] w-[clamp(360px,28vw,440px)] self-start border-l",
  );

  return (
    <>
      {open && modal ? (
        <div
          aria-hidden
          className="fixed inset-0 z-[55] bg-black/30"
          data-testid="librarian-backdrop"
          onClick={closePanel}
        />
      ) : null}
      <div
        ref={panelRef}
        aria-label={t("panelLabel")}
        aria-modal={modal ? true : undefined}
        className={panelClass}
        data-mode={expanded && mode !== "fullscreen" ? "expanded" : mode}
        data-testid="librarian-panel"
        id="librarian-panel"
        role={modal ? "dialog" : "complementary"}
        onKeyDown={(event) => {
          // Docked Escape lives on the panel root, never on `window`, so an
          // Escape meant for another dialog cannot collapse the librarian.
          if (!modal && event.key === "Escape") {
            event.stopPropagation();
            closePanel();
          }
        }}
      >
        <header className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3">
          <h2 className="m-0 mr-auto text-[14px] font-semibold">
            {t("title")}
          </h2>
          <Button
            data-testid="librarian-memory-open"
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => setMemoryOpen(true)}
          >
            <CircleStackIcon aria-hidden className="h-4 w-4" />
            {t("memoryTitle")}
          </Button>
          <Button
            data-testid="librarian-reset"
            disabled={resetBusy || view?.conversation.resetState !== "none"}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => setResetConfirmOpen(true)}
          >
            <ArrowPathIcon aria-hidden className="h-4 w-4" />
            {resetBusy || view?.conversation.resetState === "resetting"
              ? t("resetting")
              : t("resetContext")}
          </Button>
          <Button
            data-testid="librarian-clear-open"
            disabled={clearBusy || view?.conversation.resetState !== "none"}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => {
              setClearBusy(true);
              void fetch("/api/librarian/history/clear-preview", {
                cache: "no-store",
              })
                .then(async (response) => {
                  if (!response.ok)
                    throw new Error(`preview failed: ${response.status}`);
                  setClearPreview(await response.json());
                })
                .catch(() => setErrorKey("errorClear"))
                .finally(() => setClearBusy(false));
            }}
          >
            <TrashIcon aria-hidden className="h-4 w-4" />
            {t("clearHistory")}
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
          {onReturnToSpace ? (
            <Button
              size="sm"
              type="button"
              variant="ghost"
              onClick={onReturnToSpace}
            >
              {t("switchToSpace")}
            </Button>
          ) : null}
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
              className="inline-flex min-w-0 items-center gap-1 truncate rounded-full border border-line px-2.5 py-1 font-mono text-[11px] text-mute"
              data-testid="librarian-subject"
            >
              {t("subjectLabel")}:{" "}
              <b className="truncate font-semibold text-ink">
                {subject?.runId
                  ? t("subjectRun")
                  : subject?.projectSlug
                    ? t("subjectProject", { slug: subject.projectSlug })
                    : t("subjectGeneral")}
              </b>
              {subject ? (
                <Button
                  aria-label={t("subjectClear")}
                  className="ml-1"
                  size="sm"
                  title={t("subjectClear")}
                  type="button"
                  variant="ghost"
                  onClick={() => setSubject(null)}
                >
                  <XMarkIcon aria-hidden className="h-3 w-3" />
                </Button>
              ) : null}
            </span>
            {attachable && !subject ? (
              <Button
                data-testid="librarian-attach-page"
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => setSubject(attachable)}
              >
                <PaperClipIcon aria-hidden className="h-3 w-3" />
                {t("attachPage")}
              </Button>
            ) : null}
            <WorkspaceKnowledgeToggle
              checked={includeWorkspaceKnowledge}
              label={t("includeWorkspaceKnowledge")}
              onChange={setIncludeWorkspaceKnowledge}
            />
          </div>
        </header>
        {availability && availability !== "ready" ? (
          <p
            className="m-0 border-b border-line bg-amber-soft px-4 py-2 text-[12px] leading-[1.45] text-amber"
            data-testid="librarian-availability"
            role="status"
          >
            {t(`availability_${availability}`)}
          </p>
        ) : null}
        {loadFailed ? (
          <p className="m-0 px-4 py-2 text-[12px] text-red-700" role="alert">
            {t("errorLoad")}
          </p>
        ) : null}
        <div className="relative min-h-0 flex-1">
          <div
            ref={listRef}
            aria-label={t("transcriptLabel")}
            aria-live="polite"
            className="h-full overflow-y-auto px-4 py-3"
            data-testid="librarian-transcript"
            role="log"
            onScroll={onListScroll}
          >
            {hasOlder ? (
              <Button
                className="mb-2"
                disabled={readingOlder}
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => void readOlderMessages()}
              >
                {t("history.olderMessages")}
              </Button>
            ) : null}
            {transcript.length === 0 &&
            !messages.some((message) => message.update) ? (
              <p className="m-0 text-[12.5px] text-mute">{t("empty")}</p>
            ) : (
              <TranscriptView
                assistantLabel={t("title")}
                labels={{
                  thinking: t("transcriptThinking"),
                  rawEvent: t("transcriptRawEvent"),
                  input: t("transcriptInput"),
                  result: t("transcriptResult"),
                  copy: t("transcriptCopy"),
                  copied: t("transcriptCopied"),
                  toolCount: (name, count) => `${name} · ${count}`,
                }}
                messages={transcript}
                renderAttachments={(messageId) => {
                  const msg = messages.find(
                    (message) => message.id === messageId,
                  );
                  const usedIds = msg?.usedMemoryItemIds ?? [];
                  const imageAttachments = msg?.attachments ?? [];
                  const receipts =
                    appliedAccess === accessTick
                      ? (attachments[messageId] ?? [])
                      : [];

                  if (
                    !usedIds.length &&
                    !receipts.length &&
                    !imageAttachments.length
                  )
                    return null;

                  return (
                    <>
                      {imageAttachments.length > 0 ? (
                        <MessageImageAttachments
                          attachments={imageAttachments}
                        />
                      ) : null}
                      {receipts.length > 0 ? (
                        <ul
                          aria-label={t("history.receipts")}
                          className="grid gap-1"
                        >
                          {receipts.map((item) => (
                            <LibrarianReceipt
                              key={`${item.sourceKind}:${item.id}`}
                              item={item}
                            />
                          ))}
                        </ul>
                      ) : null}
                      {usedIds.length > 0 ? (
                        <Button
                          data-testid="librarian-used-memory"
                          size="sm"
                          type="button"
                          variant="secondary"
                          onClick={() => setMemoryOpen(true)}
                        >
                          {t("memoryUsedInReply", { count: usedIds.length })}
                        </Button>
                      ) : null}
                    </>
                  );
                }}
                renderCustomMessage={(messageId) => {
                  const question = questions.get(messageId);

                  if (question)
                    return (
                      <LibrarianQuestion
                        card={question}
                        userId={ownerId}
                        onSubmitted={refresh}
                      />
                    );
                  const update = updatesById.get(messageId)?.update;

                  return update ? (
                    <article
                      className="rounded-lg border border-line bg-canvas px-3 py-2 text-[12px]"
                      data-testid="librarian-update-card"
                    >
                      <p className="m-0 font-semibold">{t("updateTitle")}</p>
                      <p className="mt-1 text-mute">
                        {t(
                          `updateKind_${update.eventKind.replaceAll(".", "_")}`,
                        )}
                        {update.task?.title ? ` · ${update.task.title}` : ""}
                      </p>
                      {update.workStage ? (
                        <p className="mt-1 text-mute">
                          {stageT(update.workStage)}
                        </p>
                      ) : null}
                      {update.promotedKind === "merge" ? (
                        <p className="mt-1 text-mute">
                          {t("updateMergedUnknown")}
                        </p>
                      ) : null}
                      {update.runStatus ? (
                        <p className="mt-1 text-mute">
                          {t("updateRunStatus", {
                            status: runStatusT.has(update.runStatus)
                              ? runStatusT(update.runStatus)
                              : t("linkedUnavailable"),
                          })}
                        </p>
                      ) : null}
                      <div className="mt-2 flex gap-3">
                        {updateTaskPath(update) ? (
                          <a
                            className="underline"
                            href={updateTaskPath(update)!}
                          >
                            {t("updateOpenTask")}
                          </a>
                        ) : null}
                        <Button
                          disabled={busyUpdateId === update.updateId}
                          size="sm"
                          type="button"
                          variant="secondary"
                          onClick={() => void explainUpdate(update.updateId)}
                        >
                          {t("updateExplain")}
                        </Button>
                      </div>
                    </article>
                  ) : null;
                }}
                renderMessageFooter={(message) =>
                  renderMemoryDisclosure(
                    message.injectedMemory,
                    "mt-2 max-w-[88%]",
                  )
                }
                running={responding}
                userLabel={t("you")}
              />
            )}
            {responding ? (
              <p
                className="m-0 mt-2 font-mono text-[11px] text-mute"
                data-testid="librarian-responding"
                role="status"
              >
                {t("responding")}
              </p>
            ) : activeTurn?.status === "admitted" ? (
              <p
                className="m-0 mt-2 font-mono text-[11px] text-mute"
                data-testid="librarian-waiting"
                role="status"
              >
                {activeTurn.queuePosition
                  ? t("waitingForSlot", { position: activeTurn.queuePosition })
                  : t("starting")}
              </p>
            ) : null}
          </div>
          {showJump ? (
            <Button
              data-testid="librarian-jump-latest"
              size="sm"
              type="button"
              variant="secondary"
              onClick={jumpToLatest}
            >
              <ArrowDownIcon aria-hidden className="h-3.5 w-3.5" />
              {t("jumpToLatest")}
            </Button>
          ) : null}
        </div>
        {view && appliedAccess === accessTick ? (
          <LibrarianWork
            key={`${ownerId}:${view.conversation.historyGeneration}:${accessTick}`}
            attention={view.attention}
            busyCardId={busyCardId}
            changeTick={changeTick + reconcileTick}
            currentWork={view.currentWork}
            generation={view.conversation.historyGeneration ?? 0}
            onDecide={(card, decision) => void decideCard(card, decision)}
          />
        ) : null}
        {view && view.queuedMessages.length > 0 ? (
          <ul
            aria-label={t("queuedLabel")}
            className="m-0 flex list-none flex-wrap gap-2 border-t border-line px-4 py-2"
            data-testid="librarian-queued"
          >
            {view.queuedMessages.map((message) => (
              <li
                key={message.id}
                className="inline-flex max-w-full flex-col gap-1.5 rounded-lg border border-line px-2.5 py-1.5 text-[12px]"
              >
                <div className="flex items-center gap-1.5">
                  {message.body ? (
                    <span className="truncate">{message.body}</span>
                  ) : null}
                  <Button
                    aria-label={t("withdraw")}
                    className="shrink-0"
                    size="sm"
                    title={t("withdraw")}
                    type="button"
                    variant="ghost"
                    onClick={() => void withdraw(message.id)}
                  >
                    <XMarkIcon aria-hidden className="h-3.5 w-3.5" />
                    <span className="text-[11px]">{t("withdraw")}</span>
                  </Button>
                </div>
                {message.attachments && message.attachments.length > 0 ? (
                  <MessageImageAttachments attachments={message.attachments} />
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
        <form
          className={clsx(
            "sticky bottom-0 border-t border-line bg-paper px-4 py-3",
            imagePaste.isDragging && "ring-2 ring-inset ring-amber-line",
          )}
          onDragLeave={imagePaste.handleDragLeave}
          onDragOver={imagePaste.handleDragOver}
          onDrop={imagePaste.handleDrop}
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <PastedImageStrip
            className="mb-2"
            disabled={pasteDisabled}
            errorReason={imagePaste.errorReason}
            files={imagePaste.files}
            previews={imagePaste.previews}
            onRemove={imagePaste.removeFile}
          />
          <textarea
            ref={composerRef}
            aria-describedby={sendBlock ? "librarian-send-reason" : undefined}
            aria-label={t("composerLabel")}
            className={fieldRecipe({
              multiline: true,
              font: "sans",
              className: "max-h-40 min-h-[64px] resize-y",
            })}
            data-testid="librarian-composer"
            placeholder={t("composerPlaceholder")}
            value={draft}
            onChange={(event) => {
              pendingClientIdRef.current = null;
              setDraft(event.target.value);
            }}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                void send();
              }
            }}
            onPaste={imagePaste.handlePaste}
          />
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <ImageAttachButton
              disabled={pasteDisabled}
              onFiles={(incoming) => void imagePaste.addFiles(incoming, "picker")}
            />
            <Button
              aria-describedby={sendBlock ? "librarian-send-reason" : undefined}
              data-testid="librarian-send"
              disabled={sendBlock !== null}
              size="sm"
              type="submit"
              variant="primary"
            >
              <PaperAirplaneIcon aria-hidden className="h-4 w-4" />
              {t("send")}
            </Button>
            <Button
              aria-describedby={
                activeTurn ? undefined : "librarian-stop-reason"
              }
              data-testid="librarian-stop-response"
              disabled={!activeTurn}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => void stopResponse()}
            >
              <StopIcon aria-hidden className="h-4 w-4" />
              {t("stopResponse")}
            </Button>
          </div>
          {sendBlock ? (
            <p
              className="m-0 mt-1.5 text-[11.5px] leading-[1.4] text-mute"
              data-testid="librarian-send-reason"
              id="librarian-send-reason"
            >
              {t(`sendBlocked_${sendBlock}`)}
            </p>
          ) : null}
          {activeTurn ? null : (
            <p className="sr-only" id="librarian-stop-reason">
              {t("stopBlocked")}
            </p>
          )}
          {errorKey ? (
            <p
              className="m-0 mt-1.5 text-[12px] leading-[1.45] text-red-700"
              data-testid="librarian-error"
              role="alert"
            >
              {t(errorKey)}
            </p>
          ) : null}
        </form>
      </div>
      {resetConfirmOpen ? (
        <ConfirmDialog
          body={t("resetConfirmBody")}
          busy={resetBusy}
          cancelLabel={t("cancel")}
          testId="librarian-reset-confirm"
          title={t("resetContext")}
          titleId="librarian-reset-confirm-title"
          onClose={() => setResetConfirmOpen(false)}
        >
          <div className="flex justify-end gap-2">
            <Button
              disabled={resetBusy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => setResetConfirmOpen(false)}
            >
              {t("cancel")}
            </Button>
            <Button
              data-testid="librarian-reset-confirm-accept"
              disabled={resetBusy}
              size="sm"
              type="button"
              variant="primary"
              onClick={() => {
                setResetBusy(true);
                void fetch("/api/librarian/reset", { method: "POST" })
                  .then(async (response) => {
                    if (!response.ok)
                      throw new Error(`reset failed: ${response.status}`);
                    setResetConfirmOpen(false);
                    await refresh();
                  })
                  .catch(() => setErrorKey("errorReset"))
                  .finally(() => setResetBusy(false));
              }}
            >
              {resetBusy ? t("resetting") : t("resetContext")}
            </Button>
          </div>
        </ConfirmDialog>
      ) : null}
      {clearPreview ? (
        <ConfirmDialog
          body={`${t("clearPreview", {
            messages: clearPreview.messages,
            summaries: clearPreview.summaries,
            snapshots: clearPreview.snapshots,
            cards: clearPreview.cards,
            links: clearPreview.linksUnavailable,
          })} ${t("clearKeeps", { operations: clearPreview.operationsKept })}`}
          busy={clearBusy}
          cancelLabel={t("cancel")}
          testId="librarian-clear-preview"
          title={t("clearHistory")}
          titleId="librarian-clear-confirm-title"
          onClose={() => setClearPreview(null)}
        >
          <div className="flex justify-end gap-2">
            <Button
              disabled={clearBusy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => setClearPreview(null)}
            >
              {t("cancel")}
            </Button>
            <Button
              data-testid="librarian-clear-confirm"
              disabled={clearBusy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => {
                setClearBusy(true);
                void fetch("/api/librarian/history/clear", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    previewDigest: clearPreview.previewDigest,
                  }),
                })
                  .then(async (response) => {
                    if (!response.ok)
                      throw new Error(`clear failed: ${response.status}`);
                    setClearPreview(null);
                    setMessages([]);
                    setAttachments({});
                    setView(null);
                    await refresh();
                  })
                  .catch(() => setErrorKey("errorClear"))
                  .finally(() => setClearBusy(false));
              }}
            >
              {clearBusy ? t("clearingHistory") : t("clearConfirm")}
            </Button>
          </div>
        </ConfirmDialog>
      ) : null}
      {open && forgetTarget ? (
        <PersonalMemoryForgetDialog
          target={forgetTarget}
          onClose={() => setForgetTarget(null)}
          onCurated={reconcileCuration}
        />
      ) : null}
      <LibrarianMemoryDialog
        open={memoryOpen}
        onClose={() => setMemoryOpen(false)}
      />
    </>
  );
}

function effectiveLibrarianSubject(
  subject: LibrarianSubject | null,
  includeWorkspaceKnowledge: boolean,
): LibrarianSubject | null {
  if (!subject && includeWorkspaceKnowledge) return null;

  return {
    ...(subject ?? {}),
    ...(includeWorkspaceKnowledge ? {} : { includeWorkspaceKnowledge: false }),
  };
}

function WorkspaceKnowledgeToggle({
  checked,
  label,
  onChange,
}: {
  checked: boolean;
  label: string;
  onChange: (next: boolean) => void;
}): ReactElement {
  return (
    <CheckboxField
      isSelected={checked}
      labelClassName="cursor-pointer text-[11px] font-normal text-mute"
      testId="librarian-include-workspace-knowledge"
      onChange={onChange}
    >
      {label}
    </CheckboxField>
  );
}
