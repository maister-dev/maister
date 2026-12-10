"use client";

import { useSyncExternalStore } from "react";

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
  const customState: Record<string, unknown> = { ...window.history.state };

  // Next reinjects its own state and updates its canonical URL for external writes.
  delete customState.__NA;
  delete customState._N;
  delete customState.__PRIVATE_NEXTJS_INTERNALS_TREE;
  window.history.replaceState(customState, "", url);
  window.dispatchEvent(new Event(event));
}
