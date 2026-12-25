"use client";

import type { SpaceDiscussionStreamFrame } from "@/lib/spaces/types";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";

import { useEffect, useRef } from "react";

import {
  emitThreadSync,
  SEQ_RE,
  THREAD_SYNC_EVENT,
} from "@/components/spaces/discussion/space-discussion-draft";
import { reconnectDelayMs } from "@/lib/run-stream-controller";
import {
  isDocumentHidden,
  subscribeDocumentVisibility,
} from "@/lib/sse-visibility";

export type SpaceDiscussionStreamState =
  | "idle"
  | "connecting"
  | "live"
  | "reconnecting"
  | "closed";

export function useSpaceDiscussionStream({
  discussionId,
  enabled,
  streamEnabled,
  accessLost,
  accessLostRef,
  lastEventIdRef,
  streamOrigin,
  refresh,
  setAccessLost,
  setStreamState,
  setDetailNull,
  setMessagesEmpty,
  setHasMoreBefore,
  bumpProposalAccessEpoch,
}: {
  discussionId: string | null;
  enabled: boolean;
  streamEnabled: boolean;
  accessLost: boolean;
  accessLostRef: MutableRefObject<boolean>;
  lastEventIdRef: MutableRefObject<string | null>;
  streamOrigin: MutableRefObject<object>;
  refresh: (opts?: { fullReset?: boolean }) => Promise<void>;
  setAccessLost: Dispatch<SetStateAction<boolean>>;
  setStreamState: Dispatch<SetStateAction<SpaceDiscussionStreamState>>;
  setDetailNull: () => void;
  setMessagesEmpty: () => void;
  setHasMoreBefore: Dispatch<SetStateAction<boolean>>;
  bumpProposalAccessEpoch: () => void;
}): void {
  const refreshRef = useRef(refresh);

  useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);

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
          setDetailNull();
          setMessagesEmpty();
          setHasMoreBefore(false);

          return;
        }
        if (custom.detail.reset) {
          setMessagesEmpty();
          setHasMoreBefore(false);
        }
        void refreshRef.current({ fullReset: custom.detail.reset });
      }
    };

    window.addEventListener(THREAD_SYNC_EVENT, handleSync);

    return () => {
      window.removeEventListener(THREAD_SYNC_EVENT, handleSync);
    };
  }, [
    discussionId,
    enabled,
    setAccessLost,
    setDetailNull,
    setHasMoreBefore,
    setMessagesEmpty,
    setStreamState,
    streamOrigin,
  ]);

  // Subscribe-then-catch-up SSE on /api/space-discussions/{discussionId}/stream.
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

    const activeDiscussionId = discussionId;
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

    function scheduleReconnect(): void {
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
    }

    function handleRawMessage(event: MessageEvent): void {
      if (disposed) return;
      let frame: SpaceDiscussionStreamFrame;

      try {
        frame = JSON.parse(String(event.data)) as SpaceDiscussionStreamFrame;
      } catch {
        return;
      }

      if (frame.type === "discussion.heartbeat") return;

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
        emitThreadSync(activeDiscussionId, {
          origin: streamOrigin.current,
          reset: frame.type === "discussion.reset",
        });
      }

      if (frame.type === "discussion.reset") {
        setMessagesEmpty();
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
        `/api/space-discussions/${encodeURIComponent(activeDiscussionId)}/stream`,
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
        if (wasReconnect) void refreshRef.current();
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
        bumpProposalAccessEpoch();
        if (isDocumentHidden()) {
          disconnect();
          retryAttempt = 0;

          return;
        }

        disconnect();

        // Probe access once on stream failure; stop reconnecting if 404/401/403.
        void fetch(
          `/api/space-discussions/${encodeURIComponent(activeDiscussionId)}`,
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
              setDetailNull();
              setMessagesEmpty();
              setHasMoreBefore(false);
              emitThreadSync(activeDiscussionId, {
                origin: streamOrigin.current,
                accessLost: true,
              });

              return;
            }
            scheduleReconnect();
          })
          .catch(() => {
            scheduleReconnect();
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
  }, [
    accessLost,
    accessLostRef,
    bumpProposalAccessEpoch,
    discussionId,
    enabled,
    lastEventIdRef,
    setAccessLost,
    setDetailNull,
    setHasMoreBefore,
    setMessagesEmpty,
    setStreamState,
    streamEnabled,
    streamOrigin,
  ]);
}
