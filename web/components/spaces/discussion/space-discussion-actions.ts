"use client";

import type { SpaceDiscussionStreamState } from "@/components/spaces/discussion/use-space-discussion-stream";
import type {
  SpaceDiscussionBindPreviewDTO,
  SpaceDiscussionBindReceiptDTO,
  SpaceDiscussionDetail,
  SpaceDiscussionMessageDTO,
  SpaceDiscussionMessagePage,
  SpaceDiscussionTargetScopeKind,
  SpaceDiscussionTurnDTO,
  SpaceDiscussionTurnResult,
  SpaceDiscussionViewerStateDTO,
} from "@/lib/spaces/types";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";

import { useCallback, useRef, useState } from "react";

import {
  emitThreadSync,
  PAGE_LIMIT,
  readStoredSpaceDraft,
  SEQ_RE,
  writeStoredSpaceDraft,
} from "@/components/spaces/discussion/space-discussion-draft";
import {
  isRetryableTurnStatus,
  mergeDiscussionMessages,
} from "@/components/spaces/discussion/space-discussion-messages";
import { filesFingerprint } from "@/lib/attachments/clipboard-images";
import { buildMultipartOrJsonInit } from "@/lib/attachments/multipart-client";
import { readSpaceApiErrorKey } from "@/lib/spaces/ui-helpers";

export function useSpaceDiscussionActions({
  discussionId,
  anchorMessageId,
  messages,
  hasMoreBefore,
  draft,
  selectedProjectIds,
  lastSettledTurn,
  detailRef,
  viewerRevisionRef,
  refreshSeqRef,
  lastEventIdRef,
  activeKeyRef,
  accessLostRef,
  initialReadThroughSeq,
  setDetail,
  setMessages,
  setHasMoreBefore,
  setViewerRevision,
  setLoading,
  setAccessLost,
  setProposalAccessEpoch,
  setErrorKey,
  setDraftState,
  setStreamState,
  setLastSettledTurn,
}: {
  discussionId: string | null;
  anchorMessageId: string | null;
  messages: SpaceDiscussionMessageDTO[];
  hasMoreBefore: boolean;
  draft: string;
  selectedProjectIds: string[];
  lastSettledTurn: SpaceDiscussionTurnDTO | null;
  detailRef: MutableRefObject<SpaceDiscussionDetail | null>;
  viewerRevisionRef: MutableRefObject<number>;
  refreshSeqRef: MutableRefObject<number>;
  lastEventIdRef: MutableRefObject<string | null>;
  activeKeyRef: MutableRefObject<string | null>;
  accessLostRef: MutableRefObject<boolean>;
  initialReadThroughSeq: string;
  setDetail: Dispatch<SetStateAction<SpaceDiscussionDetail | null>>;
  setMessages: Dispatch<SetStateAction<SpaceDiscussionMessageDTO[]>>;
  setHasMoreBefore: Dispatch<SetStateAction<boolean>>;
  setViewerRevision: Dispatch<SetStateAction<number>>;
  setLoading: Dispatch<SetStateAction<boolean>>;
  setAccessLost: Dispatch<SetStateAction<boolean>>;
  setProposalAccessEpoch: Dispatch<SetStateAction<number>>;
  setErrorKey: Dispatch<SetStateAction<string | null>>;
  setDraftState: Dispatch<SetStateAction<string>>;
  setStreamState: Dispatch<SetStateAction<SpaceDiscussionStreamState>>;
  setLastSettledTurn: Dispatch<SetStateAction<SpaceDiscussionTurnDTO | null>>;
}) {
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [sending, setSending] = useState(false);
  const [turnBusy, setTurnBusy] = useState(false);
  const [archiveBusy, setArchiveBusy] = useState(false);

  const pendingIdempotencyKeyRef = useRef<{
    signature: string;
    key: string;
  } | null>(null);
  const bindIdempotencyKeyRef = useRef<{
    token: string;
    key: string;
  } | null>(null);
  const lastMarkedReadRef = useRef<string>(initialReadThroughSeq);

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
    [
      anchorMessageId,
      detailRef,
      discussionId,
      lastEventIdRef,
      lastSettledTurn,
      messages.length,
      refreshSeqRef,
      setAccessLost,
      setDetail,
      setErrorKey,
      setHasMoreBefore,
      setLastSettledTurn,
      setLoading,
      setMessages,
      setProposalAccessEpoch,
      setStreamState,
    ],
  );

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
  }, [
    accessLostRef,
    detailRef,
    discussionId,
    hasMoreBefore,
    loadingOlder,
    messages,
    refreshSeqRef,
    setErrorKey,
    setHasMoreBefore,
    setMessages,
  ]);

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
        const res = await fetch(
          url,
          buildMultipartOrJsonInit(payload, stagedFiles, {
            "idempotency-key": idempotencyKey,
          }),
        );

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
          if (res.status === 409) void refresh();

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
          ) {
            setDraftState((current) =>
              current === originalDraft ? "" : current,
            );
          }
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
    [
      accessLostRef,
      activeKeyRef,
      detailRef,
      discussionId,
      draft,
      refresh,
      selectedProjectIds,
      sending,
      setAccessLost,
      setDetail,
      setDraftState,
      setErrorKey,
      setLastSettledTurn,
      setMessages,
      setStreamState,
    ],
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
    [
      discussionId,
      refresh,
      setDetail,
      setErrorKey,
      setLastSettledTurn,
      turnBusy,
    ],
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
    [discussionId, setDetail, setErrorKey, setViewerRevision, viewerRevisionRef],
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
    [archiveBusy, discussionId, putViewerState, setErrorKey],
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
        ) {
          lastMarkedReadRef.current = result.readThroughSeq;
        }
      } catch {
        // Non-fatal read cursor update.
      }
    },
    [detailRef, discussionId, putViewerState],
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

  return {
    loadingOlder,
    sending,
    turnBusy,
    archiveBusy,
    refresh,
    loadOlder,
    sendMessage,
    cancelTurn,
    retryTurn,
    toggleArchive,
    markReadThrough,
    previewBind,
    confirmBind,
  };
}
