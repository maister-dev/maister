"use client";

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  useTransition,
} from "react";

const event = "maister:transcript-presentation";

function subscribe(callback: () => void): () => void {
  window.addEventListener("popstate", callback);
  window.addEventListener(event, callback);

  return () => {
    window.removeEventListener("popstate", callback);
    window.removeEventListener(event, callback);
  };
}

function snapshot(): string {
  return window.location.search;
}

function serverSnapshot(): string {
  return "";
}

export function useTranscriptSearch(): string {
  return useSyncExternalStore(subscribe, snapshot, serverSnapshot);
}

export function replaceTranscriptUrl(url: URL): void {
  // This is a presentation change within the current document. Preserve
  // the router's history entry so rapid toggles do not initiate competing
  // route restores and discard the reader's loaded transcript pages.
  window.history.replaceState(window.history.state, "", url);
  window.dispatchEvent(new Event(event));
}

function routeKey(href: string): string {
  const url = new URL(href);

  url.searchParams.delete("transcript-open");
  url.searchParams.delete("transcriptView");
  url.searchParams.delete("peekTranscriptView");

  return url.href;
}

// A server refresh writes the router's canonical URL during commit. Remember
// local presentation edits, including those made while the response is in flight.
// A traversal owns its destination and must never inherit the departing entry.
export function useTranscriptRefresh(refresh: () => void): () => void {
  const [, startTransition] = useTransition();
  const entry = useRef<{
    href: string;
    state: Record<string, unknown> | null;
  } | null>(null);

  function remember(): void {
    entry.current = { href: window.location.href, state: window.history.state };
  }

  useEffect(() => {
    function clear(): void {
      entry.current = null;
    }
    window.addEventListener(event, remember);
    window.addEventListener("popstate", clear);

    return () => {
      window.removeEventListener(event, remember);
      window.removeEventListener("popstate", clear);
    };
  }, []);

  // Other live surfaces can refresh this route independently. Check each
  // commit, including successive commits without a local pending transition.
  useLayoutEffect(() => {
    if (!entry.current) return;
    const { href, state } = entry.current;

    if (href === window.location.href) return;
    if (routeKey(href) !== routeKey(window.location.href)) {
      entry.current = null;

      return;
    }
    window.history.replaceState(
      { ...state, ...window.history.state },
      "",
      href,
    );
    window.dispatchEvent(new Event(event));
  });

  return () => {
    remember();
    startTransition(refresh);
  };
}
