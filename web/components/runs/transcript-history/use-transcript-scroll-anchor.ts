"use client";

import type {
  Direction,
  History,
  HistoryNotice,
  ReadError,
  ScrollAnchor,
} from "@/components/runs/transcript-history/transcript-window-model";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";

import { useCallback, useEffect, useLayoutEffect, useRef } from "react";

import {
  BOTTOM_PX,
  NEAR_EDGE_PX,
  rememberProductReadingPosition,
} from "@/components/runs/transcript-history/transcript-window-model";

export function useTranscriptScrollAnchor({
  host: hostRef,
  end: endRef,
  readingKey,
  parentPeekOpen: parentPeekOpenRef,
  controller: controllerRef,
  navigation: navigationRef,
  historyRef,
  errorRef,
  following: followingRef,
  positioned: positionedRef,
  pendingAnchor: pendingAnchorRef,
  pendingBottom: pendingBottomRef,
  activeWindow: activeWindowRef,
  refreshRef,
  navigateRef,
  history,
  error,
  loading,
  readingEarlier,
  notice,
  setReadingEarlier,
  publish,
}: {
  host: MutableRefObject<HTMLDivElement | null>;
  end: MutableRefObject<HTMLDivElement | null>;
  readingKey: string | null;
  parentPeekOpen: MutableRefObject<boolean>;
  controller: MutableRefObject<AbortController | null>;
  navigation: MutableRefObject<AbortController | null>;
  historyRef: MutableRefObject<History>;
  errorRef: MutableRefObject<ReadError | null>;
  following: MutableRefObject<boolean>;
  positioned: MutableRefObject<boolean>;
  pendingAnchor: MutableRefObject<ScrollAnchor | null>;
  pendingBottom: MutableRefObject<"automatic" | "requested" | null>;
  activeWindow: MutableRefObject<string | null>;
  refreshRef: MutableRefObject<() => void>;
  navigateRef: MutableRefObject<(direction: Direction) => void>;
  history: History;
  error: ReadError | null;
  loading: Direction | "latest" | null;
  readingEarlier: boolean;
  notice: HistoryNotice | null;
  setReadingEarlier: Dispatch<SetStateAction<boolean>>;
  publish: (next: History) => void;
}) {
  const scrollPosition = useRef(0);

  // Resize and live refresh can precede the native scroll event.
  const canFollowTail = useCallback(
    (owner: HTMLElement): boolean =>
      !parentPeekOpenRef.current &&
      followingRef.current &&
      (!positionedRef.current ||
        Math.abs(owner.scrollTop - scrollPosition.current) < 1),
    [followingRef, parentPeekOpenRef, positionedRef],
  );

  const scrollOwner = useCallback((): HTMLElement | null => {
    const nested = hostRef.current?.closest<HTMLElement>(
      '[data-testid="run-peek-scroll"]',
    );
    const owner = nested ?? document.scrollingElement;

    return owner instanceof HTMLElement ? owner : null;
  }, [hostRef]);

  const viewport = useCallback((): { top: number; bottom: number } => {
    const nested = hostRef.current?.closest<HTMLElement>(
      '[data-testid="run-peek-scroll"]',
    );
    const bounds = nested?.getBoundingClientRect();

    return {
      top: Math.max(0, bounds?.top ?? 0),
      bottom: Math.min(
        window.innerHeight,
        bounds?.bottom ?? window.innerHeight,
      ),
    };
  }, [hostRef]);

  const maybeLoadEarlier = useCallback((): boolean => {
    if (
      !positionedRef.current ||
      !controllerRef.current ||
      controllerRef.current.signal.aborted ||
      errorRef.current ||
      navigationRef.current ||
      pendingAnchorRef.current ||
      pendingBottomRef.current
    )
      return false;
    const bounds = viewport();
    const tailBounds = endRef.current?.getBoundingClientRect();
    const firstMessage = hostRef.current?.querySelector<HTMLElement>(
      "[data-transcript-message-id]",
    );
    const firstTop = firstMessage?.getBoundingClientRect().top;
    const atEnd =
      tailBounds !== undefined &&
      tailBounds.bottom <= bounds.bottom + BOTTOM_PX &&
      tailBounds.bottom >= bounds.top;

    if (
      atEnd ||
      firstTop === undefined ||
      firstTop < bounds.top - NEAR_EDGE_PX ||
      firstTop > bounds.bottom ||
      !historyRef.current.pages[0]?.hasEarlier
    )
      return false;
    navigateRef.current("earlier");

    return true;
  }, [
    controllerRef,
    endRef,
    errorRef,
    historyRef,
    hostRef,
    navigateRef,
    navigationRef,
    pendingAnchorRef,
    pendingBottomRef,
    positionedRef,
    viewport,
  ]);

  const maybeLoadLater = useCallback((): void => {
    if (
      !positionedRef.current ||
      errorRef.current ||
      navigationRef.current ||
      pendingAnchorRef.current ||
      pendingBottomRef.current ||
      !historyRef.current.pages.at(-1)?.hasLater
    )
      return;
    const bounds = viewport();
    const tail = endRef.current?.getBoundingClientRect().bottom;

    if (
      tail !== undefined &&
      tail >= bounds.top &&
      tail <= bounds.bottom + NEAR_EDGE_PX
    )
      navigateRef.current("later");
  }, [
    endRef,
    errorRef,
    historyRef,
    navigateRef,
    navigationRef,
    pendingAnchorRef,
    pendingBottomRef,
    positionedRef,
    viewport,
  ]);

  const retainScroll = useCallback((): void => {
    const owner = scrollOwner();
    const bounds = viewport();
    const element = [
      ...(hostRef.current?.querySelectorAll<HTMLElement>(
        "[data-transcript-message-id]",
      ) ?? []),
    ].find(
      (item) =>
        item.getBoundingClientRect().bottom > bounds.top &&
        item.getBoundingClientRect().top < bounds.bottom,
    );
    const id = element?.dataset.transcriptMessageId;

    if (owner && element && id) {
      pendingAnchorRef.current = {
        id,
        top: element.getBoundingClientRect().top,
        scroller: owner,
        scrollTop: owner.scrollTop,
      };
    }
  }, [hostRef, pendingAnchorRef, scrollOwner, viewport]);

  useLayoutEffect(() => {
    const owner = scrollOwner();
    let movedTowardLater = false;
    const nested = hostRef.current?.closest<HTMLElement>(
      '[data-testid="run-peek-scroll"]',
    );

    // An unstuck peek can extend below the viewport. Reserve enough trailing
    // space to align its tail within the visible part without scrolling the page.
    if (hostRef.current) {
      hostRef.current.style.paddingBottom = nested
        ? `${Math.max(0, nested.getBoundingClientRect().bottom - window.innerHeight)}px`
        : "";
    }
    // While a child peek is open, its navigation owns the parent scroll.
    if (
      pendingBottomRef.current &&
      (!parentPeekOpenRef.current ||
        pendingBottomRef.current === "requested") &&
      owner &&
      endRef.current &&
      (pendingBottomRef.current === "requested" || canFollowTail(owner))
    ) {
      const bounds = viewport();

      owner.scrollTop +=
        endRef.current.getBoundingClientRect().bottom - bounds.bottom;
      scrollPosition.current = owner.scrollTop;
      positionedRef.current = true;
    } else if (
      pendingAnchorRef.current &&
      owner === pendingAnchorRef.current.scroller
    ) {
      const saved = pendingAnchorRef.current;
      const maximum = Math.max(0, owner.scrollHeight - owner.clientHeight);
      const priorScrollTop = Math.min(
        saved.scrollTop ?? owner.scrollTop,
        maximum,
      );
      const movement = owner.scrollTop - priorScrollTop;
      const element = [
        ...(hostRef.current?.querySelectorAll<HTMLElement>(
          "[data-transcript-message-id]",
        ) ?? []),
      ].find((item) => item.dataset.transcriptMessageId === saved.id);

      movedTowardLater = movement >= 1;
      if (element) {
        // Compensate the layout change while preserving scroll since the capture.
        owner.scrollTop +=
          element.getBoundingClientRect().top - saved.top + movement;
        if (readingKey) positionedRef.current = true;
      }
      scrollPosition.current = owner.scrollTop;
    }
    pendingBottomRef.current = null;
    pendingAnchorRef.current = null;
    // Native scroll events can coalesce with a refresh's anchor restoration.
    queueMicrotask(movedTowardLater ? maybeLoadLater : maybeLoadEarlier);
  }, [
    canFollowTail,
    endRef,
    error,
    history,
    hostRef,
    loading,
    maybeLoadEarlier,
    maybeLoadLater,
    notice,
    parentPeekOpenRef,
    pendingAnchorRef,
    pendingBottomRef,
    positionedRef,
    readingEarlier,
    readingKey,
    scrollOwner,
    viewport,
  ]);

  useEffect(() => {
    const owner = scrollOwner();
    const nested = hostRef.current?.closest('[data-testid="run-peek-scroll"]');
    const target = nested ? owner : window;

    scrollPosition.current = owner?.scrollTop ?? 0;

    if (!owner || !target) return;
    const onScroll = (): void => {
      const top = owner.scrollTop;
      const delta = top - scrollPosition.current;

      scrollPosition.current = top;
      if (
        !positionedRef.current ||
        pendingAnchorRef.current ||
        pendingBottomRef.current ||
        navigationRef.current
      )
        return;
      const bounds = viewport();
      const cached = historyRef.current;
      const last = cached.pages.at(-1);
      const atEnd =
        !!endRef.current &&
        endRef.current.getBoundingClientRect().bottom <=
          bounds.bottom + BOTTOM_PX &&
        endRef.current.getBoundingClientRect().bottom >= bounds.top;
      const hasLater = !!last?.hasLater;
      const atLatest = atEnd && !hasLater;

      if (maybeLoadEarlier()) return;
      // Controlled scrolls synchronize this position in the layout phase.
      // Their delayed native scroll event must not turn off live following.
      if (Math.abs(delta) < 1) return;

      const wasFollowing = followingRef.current;

      followingRef.current = atLatest;
      if (wasFollowing !== atLatest) {
        retainScroll();
        setReadingEarlier(!atLatest);
      }
      if (atLatest && cached.newerAvailable) {
        retainScroll();
        publish({ ...cached, newerAvailable: false, liveUpdate: false });
      }
      const visible = [
        ...(hostRef.current?.querySelectorAll<HTMLElement>(
          "[data-transcript-message-id]",
        ) ?? []),
      ].find((item) => item.getBoundingClientRect().bottom > bounds.top);
      const visibleId = visible?.dataset.transcriptMessageId;

      if (readingKey) {
        if (atLatest) rememberProductReadingPosition(readingKey, null);
        else if (visible && visibleId) {
          const visibleTop = visible.getBoundingClientRect().top;

          if (visibleTop < bounds.bottom) {
            rememberProductReadingPosition(readingKey, {
              id: visibleId,
              top: visibleTop,
            });
          }
        }
      }
      const visiblePage = cached.pages.find((page) =>
        page.messages.some((message) => message.id === visibleId),
      );
      const visibleKey = visiblePage?.window.before ?? null;

      if (visibleKey && visibleKey !== activeWindowRef.current) {
        activeWindowRef.current = visibleKey;
        refreshRef.current();
      }
      if (delta > 0) maybeLoadLater();
    };

    const onViewportChange = (): void => {
      if (nested instanceof HTMLElement && hostRef.current) {
        hostRef.current.style.paddingBottom = `${Math.max(0, nested.getBoundingClientRect().bottom - window.innerHeight)}px`;
      }
      if (positionedRef.current && endRef.current && canFollowTail(owner)) {
        owner.scrollTop +=
          endRef.current.getBoundingClientRect().bottom - viewport().bottom;
        scrollPosition.current = owner.scrollTop;
      }
    };

    target.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onViewportChange);
    if (nested) {
      window.addEventListener("scroll", onViewportChange, { passive: true });
    }

    return () => {
      target.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onViewportChange);
      if (nested) window.removeEventListener("scroll", onViewportChange);
    };
  }, [
    activeWindowRef,
    canFollowTail,
    endRef,
    followingRef,
    historyRef,
    hostRef,
    maybeLoadEarlier,
    maybeLoadLater,
    navigationRef,
    parentPeekOpenRef,
    pendingAnchorRef,
    pendingBottomRef,
    positionedRef,
    publish,
    readingKey,
    refreshRef,
    retainScroll,
    scrollOwner,
    setReadingEarlier,
    viewport,
  ]);

  return { scrollOwner, viewport, retainScroll };
}
