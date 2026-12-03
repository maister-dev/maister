"use client";

import type { RunStreamLivenessLabels } from "@/components/feedback/run-stream-liveness";
import type { AttentionStreamSince } from "@/lib/use-attention-stream";
import type { ReactElement } from "react";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";

import { useRefreshAttentionChrome } from "@/components/attention/attention-chrome";
import { useAttentionReviewWatch } from "@/components/attention/attention-review-watch";
import { useSharedAttentionStream } from "@/components/attention/attention-stream-provider";
import { RunStreamLiveness } from "@/components/feedback/run-stream-liveness";
import {
  isDocumentHidden,
  subscribeDocumentVisibility,
} from "@/lib/sse-visibility";

/** Route and global chrome reconcile against the same authorized attention stream. */
export function AttentionLiveRefresh({
  labels,
  since,
}: {
  labels: RunStreamLivenessLabels;
  // ADR-171 D7: the render's cursor and counters. Without them the stream
  // opens with a snapshot, and this component refreshes an unchanged page.
  since?: AttentionStreamSince;
}): ReactElement {
  const router = useRouter();
  const watch = useAttentionReviewWatch();
  const invalidateReview = watch?.invalidate;
  const refreshChrome = useRefreshAttentionChrome();
  const {
    shellTick,
    pageTick,
    scopedLocation,
    liveness,
    reconnect,
    reviewResync,
  } = useSharedAttentionStream(since, watch?.selection);
  const seenRef = useRef({ shell: 0, page: 0 });
  const [chromeBusy, setChromeBusy] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const [visibilityRev, setVisibilityRev] = useState(0);
  const seenReviewResync = useRef(0);

  useEffect(
    () =>
      subscribeDocumentVisibility({
        onHide: () => {},
        onShow: () => {
          setVisibilityRev((rev) => rev + 1);
        },
      }),
    [],
  );

  useEffect(() => {
    if (isDocumentHidden() || seenReviewResync.current === reviewResync) {
      return;
    }
    seenReviewResync.current = reviewResync;
    invalidateReview?.();
  }, [invalidateReview, reviewResync, visibilityRev]);

  useEffect(() => {
    if (
      isDocumentHidden() ||
      refreshing ||
      shellTick === 0 ||
      shellTick === seenRef.current.shell
    ) {
      return;
    }
    const full =
      !refreshChrome ||
      pageTick !== seenRef.current.page ||
      scopedLocation !== window.location.pathname + window.location.search;

    if (chromeBusy && !full) return;
    seenRef.current = { shell: shellTick, page: pageTick };
    if (full) {
      startRefresh(() => router.refresh());

      return;
    }

    // An access change can start full revalidation even while the rail read is in flight.
    setChromeBusy(true);
    void refreshChrome()
      .catch(() => {
        if (seenRef.current.page === pageTick)
          startRefresh(() => router.refresh());
      })
      .finally(() => setChromeBusy(false));
  }, [
    refreshing,
    chromeBusy,
    router,
    shellTick,
    pageTick,
    scopedLocation,
    refreshChrome,
    visibilityRev,
  ]);

  return (
    <RunStreamLiveness
      labels={labels}
      liveness={liveness}
      onReconnect={reconnect}
    />
  );
}
