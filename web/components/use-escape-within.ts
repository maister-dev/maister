"use client";

import type { RefObject } from "react";

import { useEffect, useRef } from "react";

import { useLatestRef } from "@/lib/use-latest-ref";

/** Let nested controls consume Escape first. Portalled dialogs own their own keyboard scope. */
export function useEscapeWithin<T extends HTMLElement>(
  onEscape: (container: T) => void,
): RefObject<T | null> {
  const container = useRef<T>(null);
  const handler = useLatestRef(onEscape);

  useEffect(() => {
    function escape(event: KeyboardEvent): void {
      const target = container.current;
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        !target ||
        !(event.target instanceof Node) ||
        !target.contains(event.target)
      )
        return;

      event.preventDefault();
      handler.current(target);
    }
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [handler]);

  return container;
}
