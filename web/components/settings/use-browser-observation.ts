import type { BrowserObservation } from "@/lib/execution-host/browser-review-wire";

import { useEffect, useEffectEvent, useState } from "react";

import { browserObservation } from "@/lib/execution-host/browser-review-wire";

type Liveness = "idle" | "live" | "reconnecting" | "disconnected";

type Observer = {
  onLive: () => void;
  onState: (state: BrowserObservation) => boolean;
  onEnd: (reason: unknown) => void;
};

export function useBrowserObservation(
  watchId: string | null,
  observer: Observer,
) {
  const [attempt, setAttempt] = useState(0);
  const [live, setLive] = useState<{ id: string; state: Liveness } | null>(
    null,
  );
  const receive = useEffectEvent((next: BrowserObservation) => {
    if (!observer.onState(next)) return false;
    observer.onLive();

    return true;
  });
  const end = useEffectEvent((reason: unknown) => observer.onEnd(reason));

  useEffect(() => {
    if (!watchId) return;
    const source = new EventSource(
      `/api/me/host-authorization/stream?review=${encodeURIComponent(watchId)}`,
    );
    let active = true;

    function stop(): void {
      active = false;
      source.close();
    }
    source.onerror = () => {
      if (!active) return;
      if (source.readyState === EventSource.CLOSED) {
        stop();
        end(null);
      } else setLive({ id: watchId, state: "reconnecting" });
    };
    source.addEventListener(
      "hostAuthorizationState",
      (event: MessageEvent<string>) => {
        if (!active) return;
        let next: BrowserObservation;

        try {
          next = browserObservation.parse(JSON.parse(event.data));
        } catch {
          stop();
          setLive({ id: watchId, state: "disconnected" });

          return;
        }
        // An open socket alone says nothing about the current review authority.
        if (receive(next)) setLive({ id: watchId, state: "live" });
      },
    );
    source.addEventListener(
      "hostAuthorizationAccessEnded",
      (event: MessageEvent<string>) => {
        if (!active) return;
        stop();
        let reason: unknown;

        try {
          reason = JSON.parse(event.data)?.reason;
        } catch {
          reason = null;
        }
        end(reason);
      },
    );

    return stop;
  }, [watchId, attempt]);

  function reconnect(): void {
    if (!watchId) return;
    setLive({ id: watchId, state: "reconnecting" });
    setAttempt((current) => current + 1);
  }

  return { liveness: live?.id === watchId ? live.state : "idle", reconnect };
}
