"use client";

import { useCallback, useRef, useState } from "react";

export type ConflictReloadState = Readonly<{
  stale: boolean;
  reloading: boolean;
  markStale: () => void;
  clearStale: () => void;
  reload: (load: () => Promise<void>) => Promise<void>;
}>;

/**
 * Coordinates 409 conflict recovery with duplicate-click protection.
 */
export function useConflictReload(): ConflictReloadState {
  const [stale, setStale] = useState(false);
  const [reloading, setReloading] = useState(false);
  const inFlight = useRef(false);

  const markStale = useCallback(() => {
    setStale(true);
  }, []);

  const clearStale = useCallback(() => {
    setStale(false);
  }, []);

  const reload = useCallback(async (load: () => Promise<void>): Promise<void> => {
    if (inFlight.current) return;
    inFlight.current = true;
    setReloading(true);
    try {
      await load();
      setStale(false);
    } finally {
      inFlight.current = false;
      setReloading(false);
    }
  }, []);

  return {
    stale,
    reloading,
    markStale,
    clearStale,
    reload,
  };
}
