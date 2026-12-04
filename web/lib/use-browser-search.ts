"use client";

import { useSearchParams } from "next/navigation";
import { useSyncExternalStore } from "react";

const browserSearchEvent = "maister:browser-search";

function subscribe(notify: () => void): () => void {
  window.addEventListener("popstate", notify);
  window.addEventListener(browserSearchEvent, notify);

  return () => {
    window.removeEventListener("popstate", notify);
    window.removeEventListener(browserSearchEvent, notify);
  };
}

export function notifyBrowserSearchChange(): void {
  window.dispatchEvent(new Event(browserSearchEvent));
}

/** Read native history writes even while the router reconciles a server refresh. */
export function useBrowserSearch(): string {
  const routerSearch = useSearchParams();

  return useSyncExternalStore(
    subscribe,
    () => window.location.search,
    () => routerSearch.toString(),
  );
}
