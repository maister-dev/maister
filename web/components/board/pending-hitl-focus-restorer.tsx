"use client";

import type { ReactElement } from "react";

import { useEffect } from "react";

function focusKey(runId: string): string {
  return `maister:pending-hitl-focus:${runId}`;
}

// "plan-decision" continues a Plan-review decision sequence: after one answer
// the next open decision card takes focus instead of the page jumping back to
// the parent review at the top. Any other answer focuses the first open card.
export type PendingHitlFocusTarget = "first" | "plan-decision";

const FOCUS_SELECTOR: Record<PendingHitlFocusTarget, string> = {
  first: '[data-pending-hitl-card="true"]',
  "plan-decision": '[data-pending-hitl-card="true"][data-plan-decision="true"]',
};

export function requestPendingHitlFocus(
  runId: string,
  target: PendingHitlFocusTarget = "first",
): void {
  window.sessionStorage.setItem(focusKey(runId), target);
}

export function PendingHitlFocusRestorer({
  runId,
  pendingHitlIds,
}: {
  runId: string;
  pendingHitlIds: readonly string[];
}): ReactElement | null {
  const pendingHitlKey = pendingHitlIds.join(",");

  useEffect(() => {
    const stored = window.sessionStorage.getItem(focusKey(runId));
    const target: PendingHitlFocusTarget | null =
      stored === "plan-decision"
        ? "plan-decision"
        : stored === "first" || stored === "pending"
          ? "first"
          : null;

    if (target === null) return;

    window.sessionStorage.removeItem(focusKey(runId));

    window.requestAnimationFrame(() => {
      const nextPendingCard =
        document.querySelector<HTMLElement>(FOCUS_SELECTOR[target]) ??
        document.querySelector<HTMLElement>(FOCUS_SELECTOR.first);

      nextPendingCard?.focus();
    });
  }, [pendingHitlKey, runId]);

  return null;
}
