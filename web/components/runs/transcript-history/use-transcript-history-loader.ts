"use client";

import type {
  ContiguousEarlier,
  Direction,
  History,
  HistoryNotice,
  ReadError,
  ScrollAnchor,
} from "@/components/runs/transcript-history/transcript-window-model";
import type { TranscriptPage } from "@/lib/runs/transcript-page";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { useRunPeek } from "@/components/runs/run-peek-controller";
import { useRunPageStream } from "@/components/runs/run-stream-provider";
import {
  appendPortion,
  fetchTranscriptPage,
  findFirstVisibleTranscriptMessageId,
  findVisibleTranscriptMessageIds,
  getProductReadingPosition,
  MAX_PAGES,
  MAX_RETAINED_BYTES,
  MAX_RETAINED_RECORDS,
  mergeRefreshedWindows,
  rememberProductReadingPosition,
  retainedQuery,
  retainedRecordCount,
  TranscriptReadFailure,
  updateLastPage,
} from "@/components/runs/transcript-history/transcript-window-model";
import { useTranscriptScrollAnchor } from "@/components/runs/transcript-history/use-transcript-scroll-anchor";
import { contextTranscriptRevision } from "@/lib/runs/context-snapshot";
import { useLatestRef } from "@/lib/use-latest-ref";

/** Native message links are scoped to the full Run, never a child peek or a Flow node. */
function linkedMessage(runId: string, nodeId: string | null): string | null {
  if (
    nodeId !== null ||
    window.location.pathname !== "/runs/" + encodeURIComponent(runId)
  )
    return null;
  const id = new URLSearchParams(window.location.hash.slice(1)).get("message");

  return id && id.length <= 256 && !id.includes("\0") ? id : null;
}

export function useTranscriptHistoryLoader({
  runId,
  nodeId,
  live,
  scope,
  readerId,
}: {
  runId: string;
  nodeId: string | null;
  live: boolean;
  scope?: "run";
  readerId?: string;
}) {
  const stream = useRunPageStream(runId, live);
  const readingKey = readerId ? `${readerId}\u0000${runId}` : null;
  const peek = useRunPeek();
  const parentPeekOpen = useLatestRef(
    peek?.anchor === runId && peek.selected !== null,
  );
  const [history, setHistory] = useState<History>({
    pages: [],
    newerAvailable: false,
  });
  const historyRef = useRef(history);
  const [error, setError] = useState<ReadError | null>(null);
  const errorRef = useRef<ReadError | null>(null);
  const [loading, setLoading] = useState<Direction | "latest" | null>(null);
  const [readingEarlier, setReadingEarlier] = useState(false);
  const [retryKey, setRetryKey] = useState(0);
  const [notice, setNotice] = useState<HistoryNotice | null>(null);

  const host = useRef<HTMLDivElement | null>(null);
  const end = useRef<HTMLDivElement | null>(null);
  const controller = useRef<AbortController | null>(null);
  const navigation = useRef<AbortController | null>(null);
  const generation = useRef(0);
  const revision = useRef(0);
  const previousAttempt = useRef<string | null | undefined>(undefined);
  const following = useRef(true);
  const liveCatchup = useRef(false);
  const latestObserved = useRef<TranscriptPage["messages"][number] | undefined>(
    undefined,
  );
  const positioned = useRef(false);
  const pendingAnchor = useRef<ScrollAnchor | null>(null);
  const pendingBottom = useRef<"automatic" | "requested" | null>(null);
  const refreshRef = useRef<() => void>(() => {});
  const navigateRef = useRef<(direction: Direction) => void>(() => {});
  const jumpRef = useRef<() => void>(() => {});
  const seenBoundaries = useRef(new Set<string>());
  const activeWindow = useRef<string | null>(null);

  const publish = useCallback((next: History): void => {
    historyRef.current = next;
    setHistory(next);
  }, []);
  const publishError = useCallback((next: ReadError | null): void => {
    errorRef.current = next;
    setError(next);
  }, []);

  const { scrollOwner, viewport, retainScroll } = useTranscriptScrollAnchor({
    host,
    end,
    readingKey,
    parentPeekOpen,
    controller,
    navigation,
    historyRef,
    errorRef,
    following,
    positioned,
    pendingAnchor,
    pendingBottom,
    activeWindow,
    refreshRef,
    navigateRef,
    history,
    error,
    loading,
    readingEarlier,
    notice,
    setReadingEarlier,
    publish,
  });

  const boundPages = useCallback(
    async (
      pages: TranscriptPage[],
      signal: AbortSignal,
      preceding: ContiguousEarlier | null,
    ): Promise<TranscriptPage[] | null> => {
      if (
        new TextEncoder().encode(JSON.stringify(pages)).byteLength <=
          MAX_RETAINED_BYTES &&
        retainedRecordCount(pages) <= MAX_RETAINED_RECORDS &&
        pages.length <= MAX_PAGES
      )
        return pages;
      const anchor =
        findFirstVisibleTranscriptMessageId(host.current, viewport()) ??
        pages.at(-1)?.messages[0]?.id;

      if (!anchor) return pages;
      const centered = await fetchTranscriptPage(
        runId,
        nodeId,
        new URLSearchParams({ anchor }),
        signal,
        scope,
      );

      if (centered.attemptId !== pages[0]?.attemptId)
        throw new TranscriptReadFailure(409, "transcript_attempt_changed");

      const earlier =
        centered.hasEarlier && centered.beforeCursor
          ? preceding?.boundaryId === centered.messages[0]?.id
            ? preceding.page
            : await fetchTranscriptPage(
                runId,
                nodeId,
                new URLSearchParams({ before: centered.beforeCursor }),
                signal,
                scope,
              )
          : null;

      if (earlier && earlier.attemptId !== centered.attemptId)
        throw new TranscriptReadFailure(409, "transcript_attempt_changed");
      const recentered = [
        ...(earlier?.messages.length ? [earlier] : []),
        centered,
      ];
      const currentAnchor = findFirstVisibleTranscriptMessageId(
        host.current,
        viewport(),
      );

      if (
        currentAnchor &&
        !recentered.some((page) =>
          page.messages.some((message) => message.id === currentAnchor),
        )
      )
        return null;

      return recentered;
    },
    [runId, nodeId, scope, viewport],
  );

  const releaseNavigation = useCallback((): void => {
    navigation.current?.abort();
    navigation.current = null;
    setLoading(null);
  }, []);

  const adoptFailure = useCallback(
    (failure: unknown, direction: ReadError["direction"]): void => {
      const next =
        failure instanceof TranscriptReadFailure
          ? failure
          : new TranscriptReadFailure(503, "transport");

      retainScroll();
      publishError({ failure: next, direction });
      if (next.status === 403 || next.status === 404) {
        controller.current?.abort();
        releaseNavigation();
        generation.current++;
        revision.current++;
        publish({ pages: [], newerAvailable: false });
      }
    },
    [publish, publishError, releaseNavigation, retainScroll],
  );

  useEffect(() => {
    const abort = new AbortController();
    const ownedGeneration = ++generation.current;
    let inflight = false;
    let dirty = false;

    controller.current = abort;
    const valid = (): boolean =>
      !abort.signal.aborted && generation.current === ownedGeneration;

    async function loadInitialOrAttemptReset(
      latest: TranscriptPage,
      attemptChanged: boolean,
      ownedRevision: number,
    ): Promise<void> {
      if (attemptChanged) {
        revision.current++;
        releaseNavigation();
        setNotice("attemptChanged");
      }
      const requested = !attemptChanged ? linkedMessage(runId, nodeId) : null;
      const position = requested
        ? { id: requested, top: viewport().top + 96 }
        : !attemptChanged && readingKey
          ? getProductReadingPosition(readingKey)
          : undefined;
      let firstPage = latest;

      if (position && !latest.messages.some(({ id }) => id === position.id)) {
        try {
          firstPage = await fetchTranscriptPage(
            runId,
            nodeId,
            new URLSearchParams({ anchor: position.id }),
            abort.signal,
            scope,
          );
        } catch (failure) {
          if (!(
            failure instanceof TranscriptReadFailure &&
            failure.reason === "invalid_anchor"
          ))
            throw failure;
          if (requested && valid()) setNotice("messageUnavailable");
          else if (readingKey) rememberProductReadingPosition(readingKey, null);
        }
        if (!valid()) return;
        if (ownedRevision !== revision.current) {
          dirty = true;

          return;
        }
      }
      const scroller = position && scrollOwner();
      const restored =
        position &&
        scroller &&
        firstPage.messages.some(({ id }) => id === position.id)
          ? { ...position, scroller }
          : null;

      seenBoundaries.current.clear();
      following.current = restored === null;
      liveCatchup.current = false;
      setReadingEarlier(restored !== null);
      pendingAnchor.current = restored;
      const empty = firstPage.messages.length === 0;

      if (empty) positioned.current = false;
      pendingBottom.current = restored || empty ? null : "automatic";
      latestObserved.current = latest.messages.at(-1);
      publish({
        pages: [firstPage],
        newerAvailable: Boolean(restored && firstPage.hasLater),
      });
      publishError(null);
    }

    async function catchUpLiveTail(params: {
      pages: TranscriptPage[];
      last: TranscriptPage;
      latest: TranscriptPage;
      latestEnd: string | undefined;
      latestMessage: TranscriptPage["messages"][number] | undefined;
      liveUpdate: boolean;
      ownedRevision: number;
    }): Promise<void> {
      const {
        last,
        latest,
        latestEnd,
        latestMessage,
        liveUpdate,
        ownedRevision,
      } = params;
      let { pages } = params;

      if (!last.afterCursor) return;
      const appended = await fetchTranscriptPage(
        runId,
        nodeId,
        new URLSearchParams({ after: last.afterCursor }),
        abort.signal,
        scope,
      );

      if (!valid()) return;
      if (ownedRevision !== revision.current) {
        dirty = true;

        return;
      }
      if (appended.attemptId !== latest.attemptId) {
        dirty = true;

        return;
      }
      pages = appendPortion(pages, appended);
      if (pages.length > MAX_PAGES) {
        seenBoundaries.current.clear();
        const visibleNow = findVisibleTranscriptMessageIds(
          host.current,
          viewport(),
        );
        const firstVisible =
          pages[0]?.messages.some((message) => visibleNow.has(message.id)) ??
          false;

        if (!following.current && firstVisible) {
          pages.pop();
          liveCatchup.current = false;
          pages = updateLastPage(pages, (tail) => ({
            ...tail,
            hasLater: true,
          }));
        } else pages.shift();
      }
      const stillNewer =
        latestEnd !== undefined &&
        !pages.some((page) =>
          page.messages.some((message) => message.id === latestEnd),
        );
      const bounded = await boundPages(pages, abort.signal, null);

      if (!valid()) return;
      if (!bounded || ownedRevision !== revision.current) {
        dirty = true;

        return;
      }
      if (following.current) {
        pendingAnchor.current = null;
        pendingBottom.current = "automatic";
      } else retainScroll();
      if (bounded !== pages) {
        seenBoundaries.current.clear();
        setNotice("historyBound");
      }
      latestObserved.current = latestMessage;
      const boundedLast = bounded.at(-1);

      publish({
        pages: bounded,
        liveUpdate,
        newerAvailable:
          !following.current || stillNewer || Boolean(boundedLast?.hasLater),
      });
      const appendedEnd = appended.messages.at(-1)?.id;
      const retainedEnd = boundedLast?.messages.at(-1)?.id;

      if (appendedEnd && retainedEnd !== appendedEnd)
        liveCatchup.current = false;
      if (stillNewer && (following.current || liveCatchup.current))
        dirty = true;
      if (!stillNewer) liveCatchup.current = false;
    }

    async function refresh(): Promise<void> {
      if (inflight) {
        dirty = true;

        return;
      }
      if (
        errorRef.current?.direction === "refresh" ||
        errorRef.current?.direction === "latest"
      )
        return;
      inflight = true;
      const ownedRevision = revision.current;

      try {
        const latest = await fetchTranscriptPage(
          runId,
          nodeId,
          new URLSearchParams(),
          abort.signal,
          scope,
        );

        if (!valid()) return;
        if (ownedRevision !== revision.current) {
          dirty = true;

          return;
        }
        const attemptChanged =
          previousAttempt.current !== undefined &&
          previousAttempt.current !== latest.attemptId;

        previousAttempt.current = latest.attemptId;
        const cached = historyRef.current;

        // An empty page has no cursor to refresh and no message to scroll to.
        // The first live message still needs initial positioning.
        if (
          !cached.pages.some((page) => page.messages.length) ||
          attemptChanged
        ) {
          await loadInitialOrAttemptReset(
            latest,
            attemptChanged,
            ownedRevision,
          );

          return;
        }

        const visibleIds = findVisibleTranscriptMessageIds(
          host.current,
          viewport(),
          true,
        );
        const visibleIndex = cached.pages.findIndex((page) =>
          page.messages.some((message) => visibleIds.has(message.id)),
        );
        const selected =
          cached.pages[
            visibleIndex < 0 ? cached.pages.length - 1 : visibleIndex
          ];

        if (!selected) return;
        const visibleAnchor = visibleIds.values().next().value;
        const latestCoversWindow =
          selected.window.before !== null &&
          selected.window.before === latest.window.before &&
          selected.window.after === latest.window.after;
        const query = latestCoversWindow
          ? null
          : visibleAnchor
            ? new URLSearchParams({ anchor: visibleAnchor })
            : retainedQuery(selected);
        const refreshed = query
          ? await fetchTranscriptPage(
              runId,
              nodeId,
              query,
              abort.signal,
              scope,
            ).catch(async (failure: unknown) => {
              if (
                nodeId &&
                failure instanceof TranscriptReadFailure &&
                failure.reason === "invalid_anchor"
              ) {
                const current = await fetchTranscriptPage(
                  runId,
                  nodeId,
                  new URLSearchParams(),
                  abort.signal,
                  scope,
                );

                if (current.attemptId !== latest.attemptId)
                  throw new TranscriptReadFailure(
                    409,
                    "transcript_attempt_changed",
                  );
              }
              throw failure;
            })
          : null;

        if (!valid()) return;
        if (ownedRevision !== revision.current) {
          dirty = true;

          return;
        }
        const latestById = new Map(
          latest.messages.map((message) => [message.id, message]),
        );
        const overlaid = cached.pages.map((page) => ({
          ...page,
          messages: page.messages.map(
            (message) => latestById.get(message.id) ?? message,
          ),
        }));
        const latestSharesTail =
          latest.messages.at(-1)?.id ===
          cached.pages.at(-1)?.messages.at(-1)?.id;
        const withLatestRange =
          latestSharesTail || latestCoversWindow
            ? mergeRefreshedWindows(overlaid, latest)
            : overlaid;
        const pages = refreshed
          ? mergeRefreshedWindows(withLatestRange, refreshed)
          : withLatestRange;
        const last = pages.at(-1);
        const cachedLast = cached.pages.at(-1);

        if (!last || !cachedLast) return;
        const latestEnd = latest.messages.at(-1)?.id;
        const retainedIds = new Set(
          pages.flatMap((page) => page.messages.map((message) => message.id)),
        );
        const hasNewer = latestEnd !== undefined && !retainedIds.has(latestEnd);
        const retainedMessages = new Map(
          cached.pages.flatMap((page) =>
            page.messages.map((message) => [message.id, message] as const),
          ),
        );
        const observedMessages = new Map(
          [...latest.messages, ...(refreshed?.messages ?? [])].map(
            (message) => [message.id, message],
          ),
        );
        const contentChanged = [...observedMessages.values()].some(
          (message) =>
            retainedMessages.get(message.id)?.content !== message.content,
        );
        const lastObserved = latestObserved.current;
        const latestMessage = latest.messages.at(-1);
        const liveUpdate =
          !following.current &&
          (cached.liveUpdate === true ||
            (latestMessage !== undefined &&
              lastObserved !== undefined &&
              (lastObserved.id !== latestMessage.id ||
                lastObserved.content !== latestMessage.content)) ||
            [...observedMessages.values()].some(
              (message) =>
                retainedMessages.has(message.id) &&
                retainedMessages.get(message.id)?.content !== message.content,
            ));
        const unseen =
          !following.current &&
          (cached.newerAvailable || hasNewer || contentChanged);

        if (hasNewer && !cachedLast.hasLater) liveCatchup.current = true;
        if (!hasNewer) liveCatchup.current = false;

        if (
          (following.current || liveCatchup.current) &&
          hasNewer &&
          last.afterCursor
        ) {
          await catchUpLiveTail({
            pages,
            last,
            latest,
            latestEnd,
            latestMessage,
            liveUpdate,
            ownedRevision,
          });
        } else {
          const updated = updateLastPage(pages, (final) => ({
            ...final,
            usage: latest.usage,
            context: latest.context,
            projection: latest.projection,
            hasLater: hasNewer,
          }));
          const bounded = await boundPages(updated, abort.signal, null);

          if (!valid()) return;
          if (!bounded || ownedRevision !== revision.current) {
            dirty = true;

            return;
          }
          if (following.current) {
            pendingAnchor.current = null;
            pendingBottom.current = "automatic";
          } else retainScroll();
          if (bounded !== updated) {
            seenBoundaries.current.clear();
            setNotice("historyBound");
          }
          latestObserved.current = latestMessage;
          publish({
            pages: bounded,
            liveUpdate,
            newerAvailable: unseen || Boolean(bounded.at(-1)?.hasLater),
          });
        }
      } catch (failure) {
        if (!valid()) return;
        if (ownedRevision !== revision.current) {
          dirty = true;

          return;
        }
        if (
          failure instanceof TranscriptReadFailure &&
          failure.reason === "transcript_attempt_changed"
        ) {
          revision.current++;
          releaseNavigation();
          previousAttempt.current = undefined;
          publish({ pages: [], newerAvailable: false });
          setNotice("attemptChanged");
          dirty = true;
        } else adoptFailure(failure, "refresh");
      } finally {
        inflight = false;
        if (dirty && valid() && !errorRef.current) {
          dirty = false;
          void refresh();
        }
      }
    }

    refreshRef.current = () => {
      void refresh();
    };
    void refresh();

    return () => {
      abort.abort();
      controller.current = null;
      releaseNavigation();
    };
  }, [
    runId,
    nodeId,
    scope,
    readingKey,
    scrollOwner,
    adoptFailure,
    publish,
    publishError,
    releaseNavigation,
    retainScroll,
    viewport,
    retryKey,
    boundPages,
  ]);

  const transcriptRevision = contextTranscriptRevision(stream.context);
  const attemptTranscriptRevision = contextTranscriptRevision(
    stream.attemptContext,
  );
  const streamedAttemptId = stream.attemptContext?.nodeAttemptId;

  useEffect(() => {
    if (
      stream.eventCount > 0 ||
      transcriptRevision !== null ||
      attemptTranscriptRevision !== null
    )
      refreshRef.current();
  }, [
    stream.eventCount,
    transcriptRevision,
    attemptTranscriptRevision,
    streamedAttemptId,
  ]);

  const navigate = useCallback(
    async (direction: Direction): Promise<void> => {
      const cached = historyRef.current;
      const boundary =
        direction === "earlier" ? cached.pages[0] : cached.pages.at(-1);
      const cursor =
        direction === "earlier"
          ? boundary?.beforeCursor
          : boundary?.afterCursor;
      const available =
        direction === "earlier" ? boundary?.hasEarlier : boundary?.hasLater;
      const parent = controller.current?.signal;
      const key = `${direction}:${cursor}`;

      if (
        !available ||
        !cursor ||
        !parent ||
        parent.aborted ||
        navigation.current ||
        seenBoundaries.current.has(key)
      )
        return;
      const owned = new AbortController();
      const abortNavigation = (): void => owned.abort();
      const ownedRevision = ++revision.current;

      parent.addEventListener("abort", abortNavigation, { once: true });
      navigation.current = owned;
      retainScroll();
      following.current = false;
      setReadingEarlier(true);
      setLoading(direction);
      publishError(null);
      try {
        const page = await fetchTranscriptPage(
          runId,
          nodeId,
          new URLSearchParams({
            [direction === "earlier" ? "before" : "after"]: cursor,
          }),
          owned.signal,
          scope,
        );

        if (owned.signal.aborted || ownedRevision !== revision.current) return;
        if (page.attemptId !== previousAttempt.current)
          throw new TranscriptReadFailure(409, "transcript_attempt_changed");
        const current = historyRef.current;
        let pages =
          direction === "earlier"
            ? [page, ...current.pages]
            : [...current.pages, page];
        let evicted = false;
        const visibleAnchor = findFirstVisibleTranscriptMessageId(
          host.current,
          viewport(),
        );

        while (
          pages.length > 1 &&
          (pages.length > MAX_PAGES ||
            new TextEncoder().encode(JSON.stringify(pages)).byteLength >
              MAX_RETAINED_BYTES ||
            retainedRecordCount(pages) > MAX_RETAINED_RECORDS)
        ) {
          const candidate = direction === "earlier" ? pages.at(-1) : pages[0];

          if (
            !candidate ||
            (visibleAnchor &&
              candidate.messages.some(
                (message) => message.id === visibleAnchor,
              ))
          )
            break;
          if (direction === "earlier") {
            liveCatchup.current = false;
            pages.pop();
          } else pages.shift();
          evicted = true;
        }
        if (direction === "earlier") {
          pages = updateLastPage(pages, (tail) => ({
            ...tail,
            hasLater: evicted || tail.hasLater,
          }));
        }
        if (direction === "later" && pages[0]) {
          pages = [
            { ...pages[0], hasEarlier: evicted || pages[0].hasEarlier },
            ...pages.slice(1),
          ];
        }
        const bounded = await boundPages(
          pages,
          owned.signal,
          direction === "earlier" && boundary?.messages[0]
            ? { boundaryId: boundary.messages[0].id, page }
            : null,
        );

        if (!bounded) {
          retainScroll();

          return;
        }
        if (owned.signal.aborted || ownedRevision !== revision.current) return;
        retainScroll();
        if (bounded !== pages || evicted) setNotice("historyBound");
        if (bounded !== pages) liveCatchup.current = false;
        seenBoundaries.current.add(key);
        if (evicted || bounded !== pages) seenBoundaries.current.clear();
        revision.current++;
        const boundedHasLater = Boolean(bounded.at(-1)?.hasLater);

        publish({
          pages: bounded,
          liveUpdate: current.liveUpdate,
          newerAvailable:
            direction === "earlier"
              ? current.newerAvailable || evicted || boundedHasLater
              : boundedHasLater,
        });
      } catch (failure) {
        if (!owned.signal.aborted && ownedRevision === revision.current) {
          if (
            failure instanceof TranscriptReadFailure &&
            failure.reason === "transcript_attempt_changed"
          ) {
            setNotice("attemptChanged");
            refreshRef.current();
          } else adoptFailure(failure, direction);
        }
      } finally {
        parent.removeEventListener("abort", abortNavigation);
        if (navigation.current === owned) {
          navigation.current = null;
          setLoading(null);
        }
      }
    },
    [
      runId,
      nodeId,
      scope,
      adoptFailure,
      publish,
      publishError,
      retainScroll,
      boundPages,
      viewport,
    ],
  );

  useLayoutEffect(() => {
    navigateRef.current = (direction) => {
      void navigate(direction);
    };
  }, [navigate]);

  const jumpToLatest = useCallback(async (): Promise<void> => {
    const parent = controller.current?.signal;

    if (!parent || parent.aborted) return;
    releaseNavigation();
    const owned = new AbortController();
    const abortNavigation = (): void => owned.abort();
    const ownedRevision = ++revision.current;

    parent.addEventListener("abort", abortNavigation, { once: true });
    navigation.current = owned;
    retainScroll();
    setLoading("latest");
    publishError(null);
    try {
      const latest = await fetchTranscriptPage(
        runId,
        nodeId,
        new URLSearchParams(),
        owned.signal,
        scope,
      );

      if (owned.signal.aborted || ownedRevision !== revision.current) return;
      previousAttempt.current = latest.attemptId;
      if (readingKey) rememberProductReadingPosition(readingKey, null);
      following.current = true;
      liveCatchup.current = false;
      setReadingEarlier(false);
      seenBoundaries.current.clear();
      pendingAnchor.current = null;
      pendingBottom.current = "requested";
      setNotice(null);
      revision.current++;
      latestObserved.current = latest.messages.at(-1);
      publish({ pages: [latest], newerAvailable: false });
    } catch (failure) {
      if (!owned.signal.aborted && ownedRevision === revision.current)
        adoptFailure(failure, "latest");
    } finally {
      parent.removeEventListener("abort", abortNavigation);
      if (navigation.current === owned) {
        navigation.current = null;
        setLoading(null);
      }
    }
  }, [
    runId,
    nodeId,
    scope,
    readingKey,
    adoptFailure,
    publish,
    publishError,
    releaseNavigation,
    retainScroll,
  ]);

  useLayoutEffect(() => {
    jumpRef.current = () => {
      void jumpToLatest();
    };
  }, [jumpToLatest]);

  const retry = useCallback((): void => {
    const failed = errorRef.current;

    retainScroll();
    publishError(null);
    if (failed?.direction === "earlier" || failed?.direction === "later")
      navigateRef.current(failed.direction);
    else if (failed?.direction === "latest") jumpRef.current();
    else if (controller.current?.signal.aborted)
      setRetryKey((value) => value + 1);
    else refreshRef.current();
  }, [publishError, retainScroll]);

  return {
    host,
    end,
    peek,
    stream,
    history,
    error,
    loading,
    readingEarlier,
    notice,
    retry,
    refresh: () => refreshRef.current(),
    navigateDirection: (direction: Direction) => navigateRef.current(direction),
    jumpToLatest: () => jumpRef.current(),
  };
}
