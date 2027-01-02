"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { useSharedAttentionStream } from "@/components/attention/attention-stream-provider";

import { useLatestRef } from "@/lib/use-latest-ref";

type WorkRead<T> =
  | { kind: "pending" | "expired" | "unavailable" | "error" }
  | { kind: "ready"; value: T };

async function readWork<T>(
  url: string,
  body: string | undefined,
  signal: AbortSignal,
): Promise<WorkRead<T>> {
  const response = await fetch(url, {
    ...(body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
        }),
    cache: "no-store",
    signal,
  });

  if ([401, 403, 404].includes(response.status)) return { kind: "unavailable" };
  if (response.status === 400) {
    const failure: { details?: { reason?: string } } = await response.json();

    if (failure.details?.reason === "invalid_cursor")
      return { kind: "expired" };
  }
  if (!response.ok) return { kind: "error" };

  return { kind: "ready", value: await response.json() };
}

/** Consume the shell's project-filtered invalidations. Never reuse old rows after a refusal. */
export function useAgentWorkRead<T>(
  url: string | null,
  body?: string,
  onUnavailable?: () => void,
  options?: { listenToPageTick?: boolean },
) {
  const { pageTick: sharedPageTick } = useSharedAttentionStream();
  const pageTick = options?.listenToPageTick === false ? 0 : sharedPageTick;
  const unavailable = useLatestRef(onUnavailable);
  const active = useRef<AbortController | null>(null);
  const [revision, setRevision] = useState(0);
  const [reply, setReply] = useState<{
    url: string;
    body?: string;
    kind: WorkRead<T>["kind"];
    lastAuthorized: T | null;
    revision: number;
    pageTick: number;
  } | null>(null);
  // A changed search, cursor or identity starts empty, even on Back.
  if (reply && (reply.url !== url || reply.body !== body)) setReply(null);

  const retry = useCallback(() => setRevision((previous) => previous + 1), []);
  const revoke = useCallback(() => {
    if (!url) return;
    active.current?.abort();
    setReply({
      url,
      body,
      kind: "unavailable",
      lastAuthorized: null,
      revision,
      pageTick,
    });
    unavailable.current?.();
  }, [url, body, revision, pageTick, unavailable]);

  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    active.current = controller;
    const publish = (result: WorkRead<T>): void => {
      if (controller.signal.aborted) return;
      if (result.kind === "unavailable") return revoke();
      setReply((previous) => ({
        url,
        body,
        revision,
        pageTick,
        kind: result.kind,
        lastAuthorized:
          result.kind === "ready"
            ? result.value
            : result.kind === "error" &&
                previous?.url === url &&
                previous.body === body
              ? previous.lastAuthorized
              : null,
      }));
    };

    void readWork<T>(url, body, controller.signal).then(publish, () =>
      publish({ kind: "error" }),
    );

    return () => controller.abort();
  }, [url, body, pageTick, revision, revoke]);

  const current = reply?.url === url && reply.body === body ? reply : null;
  const staleValue = current?.lastAuthorized ?? null;
  const kind =
    current?.revision === revision && current.pageTick === pageTick
      ? current.kind
      : "pending";

  return {
    kind,
    staleValue,
    refreshing: kind === "pending" && staleValue !== null,
    retry,
    revoke,
  };
}
