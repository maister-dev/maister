"use client";

import type {
  SpaceDiscussionBindPreviewDTO,
  SpaceDiscussionBindReceiptDTO,
  SpaceDiscussionDetail,
  SpaceDiscussionMessageDTO,
  SpaceDiscussionMessagePage,
  SpaceDiscussionStreamFrame,
  SpaceDiscussionTargetScopeKind,
  SpaceDiscussionTurnDTO,
  SpaceDiscussionTurnResult,
  SpaceDiscussionViewerStateDTO,
} from "@/lib/spaces/types";

import { useCallback, useEffect, useRef, useState } from "react";

import { reconnectDelayMs } from "@/lib/run-stream-controller";
import { filesFingerprint } from "@/lib/attachments/clipboard-images";
import { readSpaceApiErrorKey } from "@/lib/spaces/ui-helpers";
import {
  isDocumentHidden,
  subscribeDocumentVisibility,
} from "@/lib/sse-visibility";

const DRAFT_SYNC_EVENT = "maister:space-discussion-draft";
const THREAD_SYNC_EVENT = "maister:space-discussion-sync";
const PAGE_LIMIT = 50;
const SEQ_RE = /^(0|[1-9][0-9]{0,18})$/;

export type SpaceDiscussionStreamState =
  "idle" | "connecting" | "live" | "reconnecting" | "closed";

export function spaceDiscussionDraftKey(
  viewerId: string,
  discussionId: string,
): string {
  return `maister.space-discussion.draft.${viewerId}.${discussionId}`;
}

export function spaceNewDiscussionDraftKey(
  viewerId: string,
  spaceId: string,
): string {
  return `maister.space-discussion.draft.${viewerId}.space:${spaceId}`;
}

export function readStoredSpaceDraft(key: string): string {
  if (typeof window === "undefined") return "";
  try {
    return window.localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

export function writeStoredSpaceDraft(key: string, value: string): void {
  if (typeof window === "undefined") return;
  try {
    if (value) window.localStorage.setItem(key, value);
    else window.localStorage.removeItem(key);
    window.dispatchEvent(
      new CustomEvent(DRAFT_SYNC_EVENT, { detail: { key, value } }),
    );
  } catch {
    // Storage may be blocked; keep draft in memory.
  }
}

function emitThreadSync(discussionId: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(THREAD_SYNC_EVENT, { detail: { discussionId } }),
  );
}

function mergeDiscussionMessages(
  current: readonly SpaceDiscussionMessageDTO[],
  incoming: readonly SpaceDiscussionMessageDTO[],
): SpaceDiscussionMessageDTO[] {
  const byId = new Map(current.map((message) => [message.id, message]));

  for (const message of incoming) {
    byId.set(message.id, message);
  }

  return [...byId.values()].sort((a, b) => {
    const aSeq = BigInt(a.seq);
    const bSeq = BigInt(b.seq);

    return aSeq < bSeq ? -1 : aSeq > bSeq ? 1 : 0;
  });
}

function isRetryableTurnStatus(
  status: SpaceDiscussionTurnDTO["status"],
): boolean {
  return (
    status === "failed" ||
    status === "cancelled" ||
    status === "timed_out" ||
    status === "stale_scope"
  );
}

export interface UseSpaceDiscussionOptions {
  discussionId: string | null;
  viewerId: string;
  enabled?: boolean;
  streamEnabled?: boolean;
  initialDetail?: SpaceDiscussionDetail | null;
  initialMessages?: SpaceDiscussionMessageDTO[];
  initialHasMoreBefore?: boolean;
  initialViewerRevision?: number;
  anchorMessageId?: string | null;
}

export interface UseSpaceDiscussionResult {
  detail: SpaceDiscussionDetail | null;
  messages: SpaceDiscussionMessageDTO[];
  hasMoreBefore: boolean;
  loadingOlder: boolean;
  viewerRevision: number;
  loading: boolean;
  accessLost: boolean;
  proposalAccessEpoch: number;
  errorKey: string | null;
  sending: boolean;
  turnBusy: boolean;
  archiveBusy: boolean;
  draft: string;
  setDraft: (next: string) => void;
  selectedProjectIds: string[];
  setSelectedProjectIds: (next: string[]) => void;
  toggleProjectSelection: (projectId: string) => void;
  streamState: SpaceDiscussionStreamState;
  retryableTurn: SpaceDiscussionTurnDTO | null;
  refresh: (opts?: { fullReset?: boolean }) => Promise<void>;
  loadOlder: () => Promise<void>;
  sendMessage: (opts?: {
    body?: string;
    selectedProjectIds?: string[];
    invokeLibrarian?: boolean;
    files?: readonly File[];
  }) => Promise<boolean>;
  cancelTurn: (turn: SpaceDiscussionTurnDTO) => Promise<boolean>;
  retryTurn: (turn: SpaceDiscussionTurnDTO) => Promise<boolean>;
  toggleArchive: (archived: boolean) => Promise<boolean>;
  markReadThrough: (seq: string) => Promise<void>;
  previewBind: (
    targetScopeKind: SpaceDiscussionTargetScopeKind,
    targetScopeId: string,
  ) => Promise<{
    preview: SpaceDiscussionBindPreviewDTO | null;
    errorKey: string | null;
  }>;
  confirmBind: (
    previewToken: string,
    expectedScopeGeneration: number,
  ) => Promise<{
    receipt: SpaceDiscussionBindReceiptDTO | null;
    errorKey: string | null;
  }>;
  clearError: () => void;
}

export function useSpaceDiscussion({
  discussionId,
  viewerId,
  enabled = true,
  streamEnabled = true,
  initialDetail = null,
  initialMessages = [],
  initialHasMoreBefore = false,
  initialViewerRevision = 1,
  anchorMessageId = null,
}: UseSpaceDiscussionOptions): UseSpaceDiscussionResult {
  const [detail, setDetail] = useState<SpaceDiscussionDetail | null>(
    initialDetail,
  );
  const [messages, setMessages] =
    useState<SpaceDiscussionMessageDTO[]>(initialMessages);
  const [hasMoreBefore, setHasMoreBefore] =
    useState<boolean>(initialHasMoreBefore);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [viewerRevision, setViewerRevision] = useState<number>(
    initialViewerRevision,
  );
  const [loading, setLoading] = useState<boolean>(
    Boolean(discussionId && enabled && !initialDetail),
  );
  const [accessLost, setAccessLost] = useState(false);
  const [proposalAccessEpoch, setProposalAccessEpoch] = useState(0);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [turnBusy, setTurnBusy] = useState(false);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [draft, setDraftState] = useState<string>("");
  const [selectedProjectIds, setSelectedProjectIds] = useState<string[]>([]);
  const [streamState, setStreamState] = useState<SpaceDiscussionStreamState>(
    discussionId && enabled ? "connecting" : "idle",
  );
  const [lastSettledTurn, setLastSettledTurn] =
    useState<SpaceDiscussionTurnDTO | null>(null);

  const detailRef = useRef<SpaceDiscussionDetail | null>(detail);
  const viewerRevisionRef = useRef<number>(viewerRevision);
  const refreshSeqRef = useRef(0);
  const lastEventIdRef = useRef<string | null>(
    initialDetail?.discussion.lastEventSeq &&
      initialDetail.discussion.lastEventSeq !== "0"
      ? initialDetail.discussion.lastEventSeq
      : null,
  );
  const pendingIdempotencyKeyRef = useRef<{
    signature: string;
    key: string;
  } | null>(null);
  const bindIdempotencyKeyRef = useRef<{
    token: string;
    key: string;
  } | null>(null);
  const lastMarkedReadRef = useRef<string>(
    initialDetail?.discussion.readThroughSeq ?? "0",
  );
  const activeKeyRef = useRef<string | null>(
    discussionId ? spaceDiscussionDraftKey(viewerId, discussionId) : null,
  );
  const streamOrigin = useRef<object>({});
  const accessLostRef = useRef(false);

  useEffect(() => {
    detailRef.current = detail;
  }, [detail]);

  useEffect(() => {
    viewerRevisionRef.current = viewerRevision;
  }, [viewerRevision]);

  useEffect(() => {
    accessLostRef.current = accessLost;
  }, [accessLost]);

  // Synchronize draft with localStorage and sibling instances (e.g. main page <-> Librarian panel).
  useEffect(() => {
    if (!discussionId) {
      activeKeyRef.current = null;
      queueMicrotask(() => {
        if (activeKeyRef.current === null) setDraftState("");
      });

      return undefined;
    }
    const key = spaceDiscussionDraftKey(viewerId, discussionId);

    activeKeyRef.current = key;
    queueMicrotask(() => {
      if (activeKeyRef.current === key)
        setDraftState(readStoredSpaceDraft(key));
    });

    const handleStorage = (event: StorageEvent): void => {
      if (event.key === key) {
        setDraftState(event.newValue ?? "");
      }
    };
    const handleDraftSync = (event: Event): void => {
      const custom = event as CustomEvent<{ key: string; value: string }>;

      if (custom.detail?.key === key) {
        setDraftState(custom.detail.value);
      }
    };

    window.addEventListener("storage", handleStorage);
    window.addEventListener(DRAFT_SYNC_EVENT, handleDraftSync);

    return () => {
      window.removeEventListener("storage", handleStorage);
      window.removeEventListener(DRAFT_SYNC_EVENT, handleDraftSync);
    };
  }, [viewerId, discussionId]);

  const setDraft = useCallback((next: string) => {
    setDraftState(next);
    const key = activeKeyRef.current;

    if (key) writeStoredSpaceDraft(key, next);
  }, []);

  const toggleProjectSelection = useCallback((projectId: string) => {
    setSelectedProjectIds((current) =>
      current.includes(projectId)
        ? current.filter((id) => id !== projectId)
        : [...current, projectId],
    );
  }, []);

  const refresh = useCallback(
    async (opts?: { fullReset?: boolean }): Promise<void> => {
      if (!discussionId) return;
      if (opts?.fullReset) setProposalAccessEpoch((epoch) => epoch + 1);
      const reqId = ++refreshSeqRef.current;
      const encodedId = encodeURIComponent(discussionId);

      try {
        const messagesUrl = new URL(
          `/api/space-discussions/${encodedId}/messages`,
          window.location.origin,
        );

        messagesUrl.searchParams.set("limit", String(PAGE_LIMIT));
        if (anchorMessageId && !opts?.fullReset && messages.length === 0) {
          messagesUrl.searchParams.set("anchorMessageId", anchorMessageId);
        }

        const [detailRes, messagesRes] = await Promise.all([
          fetch(`/api/space-discussions/${encodedId}`, { cache: "no-store" }),
          fetch(messagesUrl.toString(), { cache: "no-store" }),
        ]);

        if (reqId !== refreshSeqRef.current) return;

        if (
          detailRes.status === 404 ||
          detailRes.status === 401 ||
          detailRes.status === 403 ||
          messagesRes.status === 404 ||
          messagesRes.status === 401 ||
          messagesRes.status === 403
        ) {
          setAccessLost(true);
          setStreamState("closed");
          const parsed = await readSpaceApiErrorKey(
            !detailRes.ok ? detailRes : messagesRes,
          );

          setErrorKey(parsed.key);
          setLoading(false);

          return;
        }

        if (!detailRes.ok || !messagesRes.ok) {
          const parsed = await readSpaceApiErrorKey(
            !detailRes.ok ? detailRes : messagesRes,
          );

          setErrorKey(parsed.key);
          setLoading(false);

          return;
        }

        const nextDetail = (await detailRes.json()) as SpaceDiscussionDetail;
        const page = (await messagesRes.json()) as SpaceDiscussionMessagePage;

        if (reqId !== refreshSeqRef.current) return;

        const prevScopeGen = detailRef.current?.discussion.scopeGeneration;
        const shouldReplace =
          Boolean(opts?.fullReset) ||
          (prevScopeGen !== undefined &&
            prevScopeGen !== nextDetail.discussion.scopeGeneration);

        setDetail(nextDetail);
        setAccessLost(false);
        setMessages((current) =>
          shouldReplace
            ? mergeDiscussionMessages([], page.items)
            : mergeDiscussionMessages(current, page.items),
        );
        setHasMoreBefore((current) =>
          shouldReplace || current === false ? page.hasMoreBefore : current,
        );
        if (
          page.streamWatermarkSeq &&
          SEQ_RE.test(page.streamWatermarkSeq) &&
          (!lastEventIdRef.current ||
            BigInt(page.streamWatermarkSeq) > BigInt(lastEventIdRef.current))
        ) {
          lastEventIdRef.current = page.streamWatermarkSeq;
        }
        if (nextDetail.activeTurn) {
          if (isRetryableTurnStatus(nextDetail.activeTurn.status)) {
            setLastSettledTurn(nextDetail.activeTurn);
          } else {
            setLastSettledTurn(null);
          }
        } else if (
          lastSettledTurn &&
          page.items.some(
            (msg) =>
              msg.role === "assistant" && msg.turnId === lastSettledTurn.turnId,
          )
        ) {
          setLastSettledTurn(null);
        }
        setLoading(false);
      } catch {
        if (reqId === refreshSeqRef.current) {
          setErrorKey("errors.generic");
          setLoading(false);
        }
      }
    },
    [anchorMessageId, discussionId, lastSettledTurn, messages.length],
  );

  // Initial load when mounted without SSR detail (e.g. inside LibrarianPanel).
  const initialLoadedIdRef = useRef<string | null>(
    initialDetail?.discussion.id ?? null,
  );

  useEffect(() => {
    if (!discussionId || !enabled) return;
    if (initialLoadedIdRef.current === discussionId) return;
    initialLoadedIdRef.current = discussionId;
    let active = true;

    queueMicrotask(() => {
      if (active) {
        setLoading(true);
        void refresh({ fullReset: true });
      }
    });

    return () => {
      active = false;
    };
  }, [discussionId, enabled, refresh]);

  // Listen for sibling thread sync events (same browser tab).
  useEffect(() => {
    if (!discussionId || !enabled) return undefined;

    const handleSync = (event: Event): void => {
      const custom = event as CustomEvent<{
        discussionId: string;
        origin?: object;
        reset?: boolean;
        accessLost?: boolean;
      }>;

      if (
        custom.detail?.discussionId === discussionId &&
        custom.detail.origin !== streamOrigin.current
      ) {
        if (custom.detail.accessLost) {
          setAccessLost(true);
          setStreamState("closed");
          setDetail(null);
          setMessages([]);
          setHasMoreBefore(false);

          return;
        }
        if (custom.detail.reset) {
          setMessages([]);
          setHasMoreBefore(false);
        }
        void refresh({ fullReset: custom.detail.reset });
      }
    };

    window.addEventListener(THREAD_SYNC_EVENT, handleSync);

    return () => {
      window.removeEventListener(THREAD_SYNC_EVENT, handleSync);
    };
  }, [discussionId, enabled, refresh]);

  // Subscribe-then-catch-up SSE on /api/space-discussions/{discussionId}/stream.
  const refreshRef = useRef(refresh);

  useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);

  useEffect(() => {
    if (
      !discussionId ||
      !enabled ||
      !streamEnabled ||
      accessLost ||
      typeof window === "undefined" ||
      typeof EventSource === "undefined"
    ) {
      return undefined;
    }

    let source: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let retryAttempt = 0;
    let disposed = false;

    function clearTimer(): void {
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    }

    function disconnect(): void {
      clearTimer();
      const current = source;

      source = null;
      current?.close();
    }

    function handleRawMessage(event: MessageEvent): void {
      if (disposed) return;
      let frame: SpaceDiscussionStreamFrame;

      try {
        frame = JSON.parse(String(event.data)) as SpaceDiscussionStreamFrame;
      } catch {
        return;
      }

      if (frame.type === "discussion.heartbeat") {
        return;
      }

      const candidateId =
        event.lastEventId && SEQ_RE.test(event.lastEventId)
          ? event.lastEventId
          : frame.id && SEQ_RE.test(frame.id)
            ? frame.id
            : null;

      if (candidateId) {
        lastEventIdRef.current = candidateId;
      }

      if (
        frame.type === "discussion.reset" ||
        frame.type === "discussion.changed"
      ) {
        window.dispatchEvent(
          new CustomEvent(THREAD_SYNC_EVENT, {
            detail: {
              discussionId,
              origin: streamOrigin.current,
              reset: frame.type === "discussion.reset",
            },
          }),
        );
      }

      if (frame.type === "discussion.reset") {
        setMessages([]);
        setHasMoreBefore(false);
        void refreshRef.current({ fullReset: true });

        return;
      }

      if (frame.type === "discussion.changed") {
        void refreshRef.current();
      }
    }

    function connect(): void {
      if (disposed || source || accessLostRef.current || isDocumentHidden()) {
        return;
      }
      clearTimer();
      setStreamState(retryAttempt === 0 ? "connecting" : "reconnecting");

      const url = new URL(
        `/api/space-discussions/${encodeURIComponent(discussionId!)}/stream`,
        window.location.origin,
      );

      if (lastEventIdRef.current) {
        url.searchParams.set("lastEventId", lastEventIdRef.current);
      }

      const next = new EventSource(url.toString());

      source = next;

      next.onopen = () => {
        if (disposed || source !== next) return;
        const wasReconnect = retryAttempt > 0;

        retryAttempt = 0;
        setStreamState("live");
        if (wasReconnect) {
          void refreshRef.current();
        }
      };

      if (typeof next.addEventListener === "function") {
        next.addEventListener("discussion.changed", (ev) =>
          handleRawMessage(ev as MessageEvent),
        );
        next.addEventListener("discussion.reset", (ev) =>
          handleRawMessage(ev as MessageEvent),
        );
        next.addEventListener("discussion.heartbeat", (ev) =>
          handleRawMessage(ev as MessageEvent),
        );
      }
      next.onmessage = (ev) => handleRawMessage(ev);

      next.onerror = () => {
        if (disposed || source !== next) return;
        setProposalAccessEpoch((epoch) => epoch + 1);
        if (isDocumentHidden()) {
          disconnect();
          retryAttempt = 0;

          return;
        }

        disconnect();

        // Probe access once on stream failure; stop reconnecting if 404/401/403.
        void fetch(
          `/api/space-discussions/${encodeURIComponent(discussionId!)}`,
          { cache: "no-store" },
        )
          .then((probeRes) => {
            if (disposed) return;
            if (
              probeRes.status === 404 ||
              probeRes.status === 401 ||
              probeRes.status === 403
            ) {
              setAccessLost(true);
              setStreamState("closed");
              setDetail(null);
              setMessages([]);
              setHasMoreBefore(false);
              window.dispatchEvent(
                new CustomEvent(THREAD_SYNC_EVENT, {
                  detail: {
                    discussionId,
                    origin: streamOrigin.current,
                    accessLost: true,
                  },
                }),
              );

              return;
            }
            const delay = reconnectDelayMs(retryAttempt++);

            if (delay === null) {
              setStreamState("closed");

              return;
            }
            setStreamState("reconnecting");
            reconnectTimer = setTimeout(() => {
              reconnectTimer = null;
              if (!disposed && !accessLostRef.current && !isDocumentHidden()) {
                connect();
              }
            }, delay);
          })
          .catch(() => {
            if (disposed) return;
            const delay = reconnectDelayMs(retryAttempt++);

            if (delay === null) {
              setStreamState("closed");

              return;
            }
            setStreamState("reconnecting");
            reconnectTimer = setTimeout(() => {
              reconnectTimer = null;
              if (!disposed && !accessLostRef.current && !isDocumentHidden()) {
                connect();
              }
            }, delay);
          });
      };
    }

    if (!isDocumentHidden()) connect();
    const unsubscribeVisibility = subscribeDocumentVisibility({
      onHide: () => {
        disconnect();
        retryAttempt = 0;
      },
      onShow: () => {
        if (disposed || source || accessLostRef.current) return;
        retryAttempt = 0;
        connect();
        void refreshRef.current();
      },
    });

    return () => {
      disposed = true;
      unsubscribeVisibility();
      disconnect();
    };
  }, [discussionId, enabled, streamEnabled, accessLost]);

  const loadOlder = useCallback(async (): Promise<void> => {
    const oldest = messages[0];
    const scope = detailRef.current?.discussion;
    const readEpoch = refreshSeqRef.current;

    if (!discussionId || !scope || !oldest || loadingOlder || !hasMoreBefore)
      return;
    const stillCurrent = () => {
      const next = detailRef.current?.discussion;

      return (
        !accessLostRef.current &&
        readEpoch === refreshSeqRef.current &&
        next?.id === discussionId &&
        next.scopeGeneration === scope.scopeGeneration &&
        next.contextEpoch === scope.contextEpoch
      );
    };

    setLoadingOlder(true);

    try {
      const res = await fetch(
        `/api/space-discussions/${encodeURIComponent(discussionId)}/messages?beforeSeq=${encodeURIComponent(oldest.seq)}&limit=${PAGE_LIMIT}`,
        { cache: "no-store" },
      );

      if (!stillCurrent()) return;
      if (!res.ok) {
        const parsed = await readSpaceApiErrorKey(res);

        if (stillCurrent()) setErrorKey(parsed.key);

        return;
      }

      const page = (await res.json()) as SpaceDiscussionMessagePage;

      if (!stillCurrent()) return;
      setMessages((current) => mergeDiscussionMessages(current, page.items));
      setHasMoreBefore(page.hasMoreBefore);
    } catch {
      if (stillCurrent()) setErrorKey("errors.generic");
    } finally {
      setLoadingOlder(false);
    }
  }, [discussionId, hasMoreBefore, loadingOlder, messages]);

  const sendMessage = useCallback(
    async (opts?: {
      body?: string;
      selectedProjectIds?: string[];
      invokeLibrarian?: boolean;
      files?: readonly File[];
    }): Promise<boolean> => {
      const scope = detailRef.current?.discussion;

      if (!discussionId || !scope || sending) return false;
      const draftKey = activeKeyRef.current;
      const originalDraft = draft;
      const trimmed = (opts?.body ?? draft).trim();
      const stagedFiles = opts?.files ?? [];

      if (!trimmed && stagedFiles.length === 0) return false;

      const effectiveProjectIds = [
        ...(opts?.selectedProjectIds ?? selectedProjectIds),
      ].sort();
      const invokeLibrarian = opts?.invokeLibrarian ?? true;
      const signature = JSON.stringify({
        discussionId,
        body: trimmed,
        selectedProjectIds: effectiveProjectIds,
        invokeLibrarian,
        filesFingerprint: filesFingerprint(stagedFiles),
      });

      const idempotencyKey =
        pendingIdempotencyKeyRef.current?.signature === signature
          ? pendingIdempotencyKeyRef.current.key
          : crypto.randomUUID();

      pendingIdempotencyKeyRef.current = { signature, key: idempotencyKey };
      setSending(true);
      setErrorKey(null);

      try {
        const payload = {
          expectedScopeGeneration: scope.scopeGeneration,
          body: trimmed,
          clientMessageId: idempotencyKey,
          selectedProjectIds: effectiveProjectIds,
          invokeLibrarian,
        };
        const url = `/api/space-discussions/${encodeURIComponent(discussionId)}/messages`;
        let res: Response;
        if (stagedFiles.length > 0) {
          const formData = new FormData();
          formData.set("payload", JSON.stringify(payload));
          for (const file of stagedFiles) {
            formData.append("files", file);
          }
          res = await fetch(url, {
            method: "POST",
            headers: {
              "idempotency-key": idempotencyKey,
            },
            body: formData,
          });
        } else {
          res = await fetch(url, {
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

          if (activeKeyRef.current !== draftKey) return false;
          if (parsed.key === "errors.idempotency_payload_mismatch") {
            pendingIdempotencyKeyRef.current = null;
          }
          if (res.status === 404) {
            setAccessLost(true);
            setStreamState("closed");
          }
          setErrorKey(parsed.key);
          if (res.status === 409) {
            void refresh();
          }

          return false;
        }

        const result = (await res.json()) as SpaceDiscussionTurnResult;

        if (
          draftKey &&
          (opts?.body === undefined || opts.body === originalDraft)
        ) {
          const stored = readStoredSpaceDraft(draftKey);

          if (stored === originalDraft) writeStoredSpaceDraft(draftKey, "");
          if (
            (stored === "" || stored === originalDraft) &&
            activeKeyRef.current === draftKey
          )
            setDraftState((current) =>
              current === originalDraft ? "" : current,
            );
        }
        if (activeKeyRef.current !== draftKey || accessLostRef.current)
          return true;
        pendingIdempotencyKeyRef.current = null;
        const next = detailRef.current?.discussion;

        if (
          next?.scopeGeneration !== scope.scopeGeneration ||
          next.contextEpoch !== scope.contextEpoch
        ) {
          void refresh({ fullReset: true });

          return true;
        }
        setLastSettledTurn(null);
        setMessages((current) =>
          mergeDiscussionMessages(current, [result.message]),
        );
        setDetail((current) =>
          current
            ? {
                ...current,
                activeTurn: result.turn ?? current.activeTurn,
              }
            : current,
        );
        emitThreadSync(discussionId);

        return true;
      } catch {
        setErrorKey("errors.generic");

        return false;
      } finally {
        setSending(false);
      }
    },
    [discussionId, draft, refresh, selectedProjectIds, sending],
  );

  const actOnTurn = useCallback(
    async (
      turn: SpaceDiscussionTurnDTO,
      action: "cancel" | "retry",
    ): Promise<boolean> => {
      if (!discussionId || turnBusy) return false;
      setTurnBusy(true);
      setErrorKey(null);

      try {
        const body: {
          action: "cancel" | "retry";
          expectedAttemptId: string;
          expectedStatus?:
            | "queued"
            | "running"
            | "failed"
            | "cancelled"
            | "timed_out"
            | "stale_scope";
        } = {
          action,
          expectedAttemptId: turn.turnId,
          ...(turn.status !== "completed"
            ? { expectedStatus: turn.status }
            : {}),
        };

        const res = await fetch(
          `/api/space-discussions/${encodeURIComponent(discussionId)}/turns/${encodeURIComponent(turn.turnId)}/actions`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "idempotency-key": crypto.randomUUID(),
            },
            body: JSON.stringify(body),
          },
        );

        if (!res.ok) {
          const parsed = await readSpaceApiErrorKey(res);

          setErrorKey(parsed.key);
          if (res.status === 409) void refresh();

          return false;
        }

        const updatedTurn = (await res.json()) as SpaceDiscussionTurnDTO;

        if (
          updatedTurn.status === "queued" ||
          updatedTurn.status === "running"
        ) {
          setLastSettledTurn(null);
          setDetail((current) =>
            current ? { ...current, activeTurn: updatedTurn } : current,
          );
        } else {
          setLastSettledTurn(
            isRetryableTurnStatus(updatedTurn.status) ? updatedTurn : null,
          );
          setDetail((current) =>
            current ? { ...current, activeTurn: null } : current,
          );
        }

        emitThreadSync(discussionId);
        void refresh();

        return true;
      } catch {
        setErrorKey("errors.generic");

        return false;
      } finally {
        setTurnBusy(false);
      }
    },
    [discussionId, refresh, turnBusy],
  );

  const cancelTurn = useCallback(
    (turn: SpaceDiscussionTurnDTO) => actOnTurn(turn, "cancel"),
    [actOnTurn],
  );

  const retryTurn = useCallback(
    (turn: SpaceDiscussionTurnDTO) => actOnTurn(turn, "retry"),
    [actOnTurn],
  );

  const putViewerState = useCallback(
    async function saveViewerState(
      patch: { archived?: boolean; readThroughSeq?: string },
      retryOnConflict = true,
    ): Promise<SpaceDiscussionViewerStateDTO | null> {
      if (!discussionId) return null;

      const res = await fetch(
        `/api/space-discussions/${encodeURIComponent(discussionId)}/viewer-state`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            expectedRevision: viewerRevisionRef.current,
            ...patch,
          }),
        },
      );

      if (!res.ok) {
        const parsed = await readSpaceApiErrorKey(res);

        if (
          res.status === 409 &&
          retryOnConflict &&
          typeof parsed.currentRevision === "number" &&
          parsed.currentRevision >= 1
        ) {
          viewerRevisionRef.current = parsed.currentRevision;
          setViewerRevision(parsed.currentRevision);

          return saveViewerState(patch, false);
        }
        setErrorKey(parsed.key);

        return null;
      }

      const dto = (await res.json()) as SpaceDiscussionViewerStateDTO;

      viewerRevisionRef.current = dto.revision;
      setViewerRevision(dto.revision);
      setDetail((current) =>
        current
          ? {
              ...current,
              discussion: {
                ...current.discussion,
                archived: dto.archived,
                readThroughSeq: dto.readThroughSeq,
              },
            }
          : current,
      );

      return dto;
    },
    [discussionId],
  );

  const toggleArchive = useCallback(
    async (archived: boolean): Promise<boolean> => {
      if (!discussionId || archiveBusy) return false;
      setArchiveBusy(true);
      setErrorKey(null);
      try {
        const dto = await putViewerState({ archived });

        if (!dto) return false;
        emitThreadSync(discussionId);

        return true;
      } catch {
        setErrorKey("errors.generic");

        return false;
      } finally {
        setArchiveBusy(false);
      }
    },
    [archiveBusy, discussionId, putViewerState],
  );

  const markReadThrough = useCallback(
    async (seq: string): Promise<void> => {
      if (!discussionId || !SEQ_RE.test(seq)) return;
      if (BigInt(seq) <= BigInt(lastMarkedReadRef.current)) return;
      const currentRead = detailRef.current?.discussion.readThroughSeq ?? "0";

      if (BigInt(seq) <= BigInt(currentRead)) {
        lastMarkedReadRef.current = currentRead;

        return;
      }
      try {
        const result = await putViewerState({ readThroughSeq: seq });

        if (
          result &&
          BigInt(result.readThroughSeq) > BigInt(lastMarkedReadRef.current)
        )
          lastMarkedReadRef.current = result.readThroughSeq;
      } catch {
        // Non-fatal read cursor update.
      }
    },
    [discussionId, putViewerState],
  );

  const previewBind = useCallback(
    async (
      targetScopeKind: SpaceDiscussionTargetScopeKind,
      targetScopeId: string,
    ): Promise<{
      preview: SpaceDiscussionBindPreviewDTO | null;
      errorKey: string | null;
    }> => {
      if (!discussionId) {
        return { preview: null, errorKey: "errors.notFound" };
      }
      try {
        const res = await fetch(
          `/api/space-discussions/${encodeURIComponent(discussionId)}/binding/preview`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ targetScopeKind, targetScopeId }),
          },
        );

        if (!res.ok) {
          const parsed = await readSpaceApiErrorKey(res);

          return { preview: null, errorKey: parsed.key };
        }

        const preview = (await res.json()) as SpaceDiscussionBindPreviewDTO;

        return { preview, errorKey: null };
      } catch {
        return { preview: null, errorKey: "errors.generic" };
      }
    },
    [discussionId],
  );

  const confirmBind = useCallback(
    async (
      previewToken: string,
      expectedScopeGeneration: number,
    ): Promise<{
      receipt: SpaceDiscussionBindReceiptDTO | null;
      errorKey: string | null;
    }> => {
      if (!discussionId) {
        return { receipt: null, errorKey: "errors.notFound" };
      }
      const idempotencyKey =
        bindIdempotencyKeyRef.current?.token === previewToken
          ? bindIdempotencyKeyRef.current.key
          : crypto.randomUUID();

      bindIdempotencyKeyRef.current = {
        token: previewToken,
        key: idempotencyKey,
      };

      try {
        const res = await fetch(
          `/api/space-discussions/${encodeURIComponent(discussionId)}/binding/confirm`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "idempotency-key": idempotencyKey,
            },
            body: JSON.stringify({ previewToken, expectedScopeGeneration }),
          },
        );

        if (!res.ok) {
          const parsed = await readSpaceApiErrorKey(res);

          if (parsed.key === "errors.idempotency_payload_mismatch") {
            bindIdempotencyKeyRef.current = null;
          }

          return { receipt: null, errorKey: parsed.key };
        }

        const receipt = (await res.json()) as SpaceDiscussionBindReceiptDTO;

        bindIdempotencyKeyRef.current = null;
        await refresh({ fullReset: true });
        emitThreadSync(discussionId);

        return { receipt, errorKey: null };
      } catch {
        return { receipt: null, errorKey: "errors.generic" };
      }
    },
    [discussionId, refresh],
  );

  const clearError = useCallback(() => setErrorKey(null), []);

  const retryableTurn =
    detail?.activeTurn && isRetryableTurnStatus(detail.activeTurn.status)
      ? detail.activeTurn
      : lastSettledTurn && isRetryableTurnStatus(lastSettledTurn.status)
        ? lastSettledTurn
        : null;

  return {
    detail,
    messages,
    hasMoreBefore,
    loadingOlder,
    viewerRevision,
    loading,
    accessLost,
    proposalAccessEpoch,
    errorKey,
    sending,
    turnBusy,
    archiveBusy,
    draft,
    setDraft,
    selectedProjectIds,
    setSelectedProjectIds,
    toggleProjectSelection,
    streamState,
    retryableTurn,
    refresh,
    loadOlder,
    sendMessage,
    cancelTurn,
    retryTurn,
    toggleArchive,
    markReadThrough,
    previewBind,
    confirmBind,
    clearError,
  };
}
