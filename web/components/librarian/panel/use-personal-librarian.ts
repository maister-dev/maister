"use client";

import type { PersonalMemoryForgetTarget } from "@/components/brain/injected-memory-disclosure";
import type {
  ActiveLibrarianContext,
  ClearPreviewData,
  RefusalBody,
  WorkMessages,
} from "@/components/librarian/panel/librarian-panel-helpers";
import type { TranscriptMessage } from "@/components/run-transcript/transcript-view";
import type { ReceiptAttachments } from "@/lib/librarian/action-history";
import type { LibrarianCardView } from "@/lib/librarian/read-models";
import type { LibrarianSubject } from "@/lib/librarian/types";
import type {
  LibrarianMessageDto,
  LibrarianWorkView,
} from "@/lib/librarian/view";

import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useImagePaste } from "@/components/attachments/use-image-paste";
import {
  attachableSubject,
  effectiveLibrarianSubject,
  mergeMessages,
  PAGE_LIMIT,
  readDraft,
  refusalKey,
  sendBlockOf,
  STICK_THRESHOLD_PX,
  systemText,
  writeDraft,
} from "@/components/librarian/panel/librarian-panel-helpers";
import { logPasteDebug } from "@/lib/attachments/clipboard-images";
import { buildMultipartOrJsonInit } from "@/lib/attachments/multipart-client";
import { useIsClient } from "@/lib/use-is-client";

export function usePersonalLibrarian({
  librarian,
  open,
}: {
  librarian: ActiveLibrarianContext;
  open: boolean;
}) {
  const t = useTranslations("librarian");
  const pathname = usePathname() ?? "/";
  const { ownerId, changeTick, accessTick, setIndicator } = librarian;

  const listRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const savedScrollRef = useRef<number | null>(null);
  const pendingClientIdRef = useRef<string | null>(null);
  const refreshIdRef = useRef(0);
  const generation = useRef<number | null>(null);
  const currentSegment = useRef<string | null>(null);
  const accessVersion = useRef(accessTick);
  const oldestLoadedSeq = useRef<string | null>(null);

  const [view, setView] = useState<LibrarianWorkView | null>(null);
  const [messages, setMessages] = useState<LibrarianMessageDto[]>([]);
  const [attachments, setAttachments] = useState<ReceiptAttachments>({});
  const [hasOlder, setHasOlder] = useState(false);
  const [readingOlder, setReadingOlder] = useState(false);
  const [appliedAccess, setAppliedAccess] = useState(-1);
  const [reconcileTick, setReconcileTick] = useState(0);
  const [forgetTarget, setForgetTarget] =
    useState<PersonalMemoryForgetTarget | null>(null);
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
  const [clearPreview, setClearPreview] = useState<ClearPreviewData | null>(
    null,
  );
  const [clearBusy, setClearBusy] = useState(false);
  const [showJump, setShowJump] = useState(false);

  const reconcileCuration = useCallback((): void => {
    refreshIdRef.current++;
    setReconcileTick((tick) => tick + 1);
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

  const restoreSavedScroll = useCallback((): void => {
    const list = listRef.current;

    if (list && savedScrollRef.current !== null) {
      list.scrollTop = savedScrollRef.current;
    }
  }, []);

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

  const activeTurn = view?.activeTurn ?? null;
  const responding = open && activeTurn?.status === "running";
  const pasteDisabled =
    sending ||
    (view !== null && view.conversation.resetState !== "none") ||
    view?.activeTurn?.status === "awaiting_answer";
  const imagePaste = useImagePaste({ disabled: pasteDisabled });

  useEffect(() => {
    pendingClientIdRef.current = null;
  }, [imagePaste.fingerprint]);

  const sendBlock = sendBlockOf(
    view,
    draft,
    sending,
    imagePaste.files.length > 0,
  );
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
    logPasteDebug("LibrarianPanelBody", "debug", "send", {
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
      const response = await fetch(
        "/api/librarian/messages",
        buildMultipartOrJsonInit(payload, stagedFiles),
      );

      if (!response.ok) {
        const nextErrorKey = refusalKey(
          (await response.json().catch(() => null)) as RefusalBody,
        );

        setErrorKey(nextErrorKey);
        logPasteDebug("LibrarianPanelBody", "warn", "sendFailed", {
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
      logPasteDebug("LibrarianPanelBody", "warn", "sendError", {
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

  function requestClearPreview(): void {
    setClearBusy(true);
    void fetch("/api/librarian/history/clear-preview", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error(`preview failed: ${response.status}`);
        setClearPreview(await response.json());
      })
      .catch(() => setErrorKey("errorClear"))
      .finally(() => setClearBusy(false));
  }

  function confirmReset(): void {
    setResetBusy(true);
    void fetch("/api/librarian/reset", { method: "POST" })
      .then(async (response) => {
        if (!response.ok) throw new Error(`reset failed: ${response.status}`);
        setResetConfirmOpen(false);
        await refresh();
      })
      .catch(() => setErrorKey("errorReset"))
      .finally(() => setResetBusy(false));
  }

  function confirmClear(): void {
    if (!clearPreview) return;
    setClearBusy(true);
    void fetch("/api/librarian/history/clear", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ previewDigest: clearPreview.previewDigest }),
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(`clear failed: ${response.status}`);
        setClearPreview(null);
        setMessages([]);
        setAttachments({});
        setView(null);
        await refresh();
      })
      .catch(() => setErrorKey("errorClear"))
      .finally(() => setClearBusy(false));
  }

  return {
    listRef,
    pendingClientIdRef,
    view,
    messages,
    attachments,
    hasOlder,
    readingOlder,
    appliedAccess,
    reconcileTick,
    forgetTarget,
    setForgetTarget,
    reconcileCuration,
    loadFailed,
    draft,
    setDraft,
    subject,
    setSubject,
    includeWorkspaceKnowledge,
    setIncludeWorkspaceKnowledge,
    errorKey,
    setErrorKey,
    busyCardId,
    busyUpdateId,
    memoryOpen,
    setMemoryOpen,
    resetBusy,
    resetConfirmOpen,
    setResetConfirmOpen,
    clearPreview,
    setClearPreview,
    clearBusy,
    showJump,
    transcript,
    questions,
    updatesById,
    activeTurn,
    responding,
    pasteDisabled,
    imagePaste,
    sendBlock,
    attachable,
    availability: view?.availability.state ?? null,
    refresh,
    readOlderMessages,
    onListScroll,
    jumpToLatest,
    restoreSavedScroll,
    send,
    stopResponse,
    withdraw,
    decideCard,
    explainUpdate,
    requestClearPreview,
    confirmReset,
    confirmClear,
  };
}
