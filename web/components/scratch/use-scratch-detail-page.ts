"use client";

import type { ScratchDetail } from "@/lib/scratch-runs/dialog";

import { useCallback, useEffect, useRef, useState } from "react";

type HistoryPage =
  "latest" | `beforeSequence=${number}` | `afterSequence=${number}`;

// The parent keys this hook's component by run. The cursor stays fixed while
// browsing history, including when an SSE wake updates a message in place.
export function useScratchDetailPage(runId: string): {
  detail: ScratchDetail | null;
  page: HistoryPage;
  loading: boolean;
  failure: "transient" | "unavailable" | null;
  refresh: (signal?: AbortSignal) => Promise<void>;
  navigate: (target: HistoryPage) => Promise<void>;
} {
  const [detail, setDetail] = useState<ScratchDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<"transient" | "unavailable" | null>(
    null,
  );
  const [page, setPage] = useState<HistoryPage>("latest");
  const requested = useRef<HistoryPage>("latest");
  const displayed = useRef<HistoryPage>("latest");
  const inflight = useRef<AbortController | null>(null);
  const mounted = useRef(false);

  const refresh = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      if (!mounted.current || signal?.aborted) return;
      const target = requested.current;
      const controller = new AbortController();
      const abort = (): void => controller.abort();

      inflight.current?.abort();
      inflight.current = controller;
      signal?.addEventListener("abort", abort, { once: true });
      const query = target === "latest" ? "" : `&${target}`;

      return fetch(`/api/scratch-runs/${runId}?messageLimit=100${query}`, {
        signal: controller.signal,
      })
        .then(async (response) => {
          if (controller.signal.aborted) return;
          if (!response.ok) {
            // The scratch endpoint uses 409 for a missing or non-scratch Run.
            const unavailable = [401, 403, 404, 409].includes(response.status);

            if (unavailable) {
              displayed.current = "latest";
              setPage("latest");
              setDetail(null);
            }
            requested.current = displayed.current;
            setFailure(unavailable ? "unavailable" : "transient");

            return;
          }
          const value = (await response.json()) as ScratchDetail;

          if (controller.signal.aborted) return;
          displayed.current = target;
          setPage(target);
          setDetail(value);
          setFailure(null);
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          requested.current = displayed.current;
          setFailure("transient");
        })
        .finally(() => {
          signal?.removeEventListener("abort", abort);
          if (inflight.current === controller) {
            inflight.current = null;
            if (mounted.current) setLoading(false);
          }
        });
    },
    [runId],
  );

  const navigate = useCallback(
    (target: HistoryPage): Promise<void> => {
      requested.current = target;
      setLoading(true);

      return refresh();
    },
    [refresh],
  );

  useEffect(() => {
    mounted.current = true;
    void refresh();

    return () => {
      mounted.current = false;
      inflight.current?.abort();
    };
  }, [refresh]);

  return { detail, page, loading, failure, refresh, navigate };
}
