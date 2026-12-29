"use client";

import { useEffect, useState } from "react";

import { useSharedAttentionStream } from "@/components/attention/attention-stream-provider";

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
): WorkRead<T> & { retry: () => void } {
  const { pageTick } = useSharedAttentionStream();
  const [revision, setRevision] = useState(0);
  const [reply, setReply] = useState<{
    url: string;
    body?: string;
    result: WorkRead<T>;
    revision: number;
    pageTick: number;
  } | null>(null);

  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    const publish = (result: WorkRead<T>): void => {
      if (controller.signal.aborted) return;
      if (result.kind === "unavailable" && onUnavailable) {
        setReply(null);
        onUnavailable();
        return;
      }
      setReply({ url, body, result, revision, pageTick });
    };

    void readWork<T>(url, body, controller.signal)
      .then(publish)
      .catch(() => publish({ kind: "error" }));

    return () => controller.abort();
  }, [url, body, pageTick, revision, onUnavailable]);

  const retry = (): void => setRevision((previous) => previous + 1);
  const current =
    reply?.url === url &&
    reply.body === body &&
    reply.revision === revision &&
    reply.pageTick === pageTick;

  return current ? { ...reply.result, retry } : { kind: "pending", retry };
}
