import type { ProjectBindingSettings } from "@/lib/execution-host/project-bindings";

import { useEffect, useRef, useState } from "react";

type PendingRead = {
  controller: AbortController;
  notifiedRevision?: string;
};

export function useProjectExecutionHostSettings(slug: string) {
  const url = `/api/projects/${encodeURIComponent(slug)}/settings/execution-host/v2`;
  const pendingRead = useRef<PendingRead | null>(null);
  const [connectionAttempt, setConnectionAttempt] = useState(0);
  const [snapshot, setSnapshot] = useState<{
    streamUrl: string;
    body: ProjectBindingSettings;
    etag: string;
  } | null>(null);
  const [error, setError] = useState<
    "requestFailed" | "refreshRequired" | null
  >(null);
  const [busy, setBusy] = useState(false);
  const [selection, setSelection] = useState<string | null>(null);
  const [runnerId, setRunnerId] = useState<string | null>(null);
  const [consent, setConsent] = useState<string | null>(null);
  const [checking, setChecking] = useState<string | null>(null);
  const [checkMessage, setCheckMessage] = useState<{
    scope: string;
    hostId: string;
    checkedAt: string | null;
    key:
      "checkSubmitted" | "checkNeedsSetup" | "checkUnsupported" | "checkFailed";
  } | null>(null);
  const runnerQuery = runnerId
    ? `?runnerId=${encodeURIComponent(runnerId)}`
    : "";
  const [refresh, setRefresh] = useState(0);
  const [pages, setPages] = useState<string[]>([]);
  const [liveProblem, setLiveProblem] = useState(false);
  const view = useRef<string | undefined>(undefined);
  const streamUrl = url + "/stream" + runnerQuery;
  const streamReady = snapshot?.streamUrl === streamUrl;
  const cursor = pages.at(-1);

  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams(runnerQuery);

    const read: PendingRead = { controller };

    pendingRead.current = read;

    if (cursor) query.set("cursor", cursor);
    const pageUrl = `${url}?${query}`;

    void fetch(pageUrl, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (
          !controller.signal.aborted &&
          [401, 403].includes(response.status)
        ) {
          view.current = undefined;
          setConsent(null);
          setCheckMessage(null);
          setSnapshot(null);
          setSelection(null);
        }
        const etag = response.headers.get("etag");

        if (!response.ok || !etag)
          throw new Error("Project host settings unavailable");
        const body: ProjectBindingSettings = await response.json();

        if (!controller.signal.aborted) {
          view.current = body.viewRevision;
          setSnapshot({ body, etag, streamUrl });
          setCheckMessage((message) => {
            if (!message) return null;
            const runner = body.bindings.find(
              (binding) => binding.hostId === message.hostId,
            )?.selectedRunnerReadiness;

            // Claiming a check expires the previous probe before fresh evidence arrives.
            return runner &&
              !runner.checkInProgress &&
              (!runner.checkedAt || runner.checkedAt === message.checkedAt)
              ? message
              : null;
          });
          setError((current) => (current === "requestFailed" ? null : current));
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setError("requestFailed");
      })
      .finally(() => {
        if (pendingRead.current !== read) return;
        pendingRead.current = null;
        if (
          !controller.signal.aborted &&
          read.notifiedRevision &&
          view.current &&
          read.notifiedRevision !== view.current
        )
          setRefresh((value) => value + 1);
      });

    return () => controller.abort();
  }, [cursor, refresh, runnerQuery, streamUrl, url]);

  useEffect(() => {
    // Subscribe after the first snapshot. The initial pointer catches intervening writes.
    if (!streamReady) return;
    const source = new EventSource(streamUrl);
    let grace: ReturnType<typeof setTimeout> | undefined;

    const disconnected = () => {
      setLiveProblem(true);
      // EventSource hides HTTP errors. Recheck authority once if reconnection fails.
      setRefresh((value) => value + 1);
    };

    source.onopen = () => {
      clearTimeout(grace);
      grace = undefined;
      setLiveProblem(false);
    };
    source.onerror = () => {
      // The server rotates streams every minute. Allow normal EventSource reconnects.
      if (source.readyState === EventSource.CLOSED) {
        clearTimeout(grace);
        disconnected();
      } else grace ??= setTimeout(disconnected, 5_000);
    };
    source.onmessage = (event: MessageEvent<string>) => {
      const pointer = JSON.parse(event.data) as {
        type: string;
        viewRevision?: string;
      };

      if (pointer.type === "projectHostSettingsAccessEnded") {
        pendingRead.current?.controller.abort();
        setConsent(null);
        setCheckMessage(null);
        setSnapshot(null);
        setSelection(null);
        setError("requestFailed");
        source.close();
      } else if (pointer.type === "projectHostSettingsChanged") {
        // The post-mutation GET can already include this SSE revision. Let it
        // finish and reconcile the latest pointer before requesting another.
        if (pendingRead.current && pointer.viewRevision)
          pendingRead.current.notifiedRevision = pointer.viewRevision;
        else if (pointer.viewRevision !== view.current)
          setRefresh((value) => value + 1);
      }
    };

    return () => {
      source.close();
      clearTimeout(grace);
    };
  }, [streamReady, streamUrl, connectionAttempt]);

  async function mutate(body: object): Promise<void> {
    if (!snapshot) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(url, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "If-Match": snapshot.etag,
        },
        body: JSON.stringify(body),
      });

      if (response.status === 409) setError("refreshRequired");
      else if (!response.ok) {
        if ([401, 403].includes(response.status)) setSnapshot(null);
        setError("requestFailed");
      } else setSelection(null);
      setRefresh((value) => value + 1);
    } catch {
      setError("requestFailed");
    } finally {
      setBusy(false);
    }
  }

  async function checkRunner(
    hostId: string,
    selectedId: string,
    runnerRevision: string,
    scope: string,
  ): Promise<void> {
    if (!snapshot || consent !== scope || checking || error || liveProblem)
      return;
    const checkedAt =
      snapshot.body.bindings.find((binding) => binding.hostId === hostId)
        ?.selectedRunnerReadiness?.checkedAt ?? null;
    const feedback = { scope, hostId, checkedAt };

    setChecking(hostId);
    setCheckMessage(null);
    try {
      const response = await fetch(`${url}/runner-checks`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "If-Match": snapshot.etag,
        },
        body: JSON.stringify({
          hostId,
          runnerId: selectedId,
          runnerRevision,
          acknowledgeProviderCheck: true,
        }),
      });

      if (response.status === 200) {
        const evidence = (await response.json()) as { readiness: string };

        setCheckMessage({
          ...feedback,
          key:
            evidence.readiness === "ready"
              ? "checkSubmitted"
              : "checkNeedsSetup",
        });
      } else if (response.status === 202 || response.status === 429) {
        // The refresh below owns in-progress and cooldown feedback, including expiry.
        return;
      } else if (response.status === 426)
        setCheckMessage({ ...feedback, key: "checkUnsupported" });
      else if (response.status === 409) setError("refreshRequired");
      else {
        if ([401, 403].includes(response.status)) setSnapshot(null);
        setCheckMessage({ ...feedback, key: "checkFailed" });
      }
    } catch {
      setCheckMessage({ ...feedback, key: "checkFailed" });
    } finally {
      setConsent(null);
      setChecking(null);
      setRefresh((value) => value + 1);
    }
  }

  function reload(): void {
    setError(null);
    setConsent(null);
    setConnectionAttempt((value) => value + 1);
    setRefresh((value) => value + 1);
  }

  return {
    snapshot,
    error,
    busy,
    selection,
    setSelection,
    runnerId,
    setRunnerId,
    consent,
    setConsent,
    checking,
    checkMessage,
    setCheckMessage,
    setPages,
    cursor,
    liveProblem,
    mutate,
    checkRunner,
    reload,
  };
}
