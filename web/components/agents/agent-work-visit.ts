"use client";

import type { BrowserPageCursor } from "@/lib/browser-page-cursor";
import type { WorkFilters } from "./agent-work-filters";

import { useCallback, useLayoutEffect, useRef, useState } from "react";

import { useLatestRef } from "@/lib/use-latest-ref";

import { agentNavigationState } from "./agent-history-state";

export type WorkPageSelection = WorkFilters & { cursor: BrowserPageCursor };
export type WorkDetailCursors = {
  assignmentCursor?: string;
  attemptCursor?: string;
  closureCursor?: string;
};
export type WorkSelection = {
  filters: WorkFilters;
  cursor?: string;
  malformed?: boolean;
  expanded?: { taskId: string; cursors: WorkDetailCursors };
};
type WorkReturn = { focus: string; scroll: number };
type Visit = { scope: string; selection: WorkSelection; back?: WorkReturn };
const visitKey = "maisterAgentWork";

// The app router can replace history.state while a refresh overlaps Back.
// Keep only the departing visit in this document. The browser's entry key
// survives replaceState but distinguishes two visits to the very same URL.
type PendingReturn = { key: string; href: string; visit: Visit };
let pendingReturn: PendingReturn | undefined;

function departingVisit(scope: string): Visit | undefined {
  if (
    pendingReturn?.visit.scope === scope &&
    pendingReturn.href === window.location.href &&
    pendingReturn.key === window.navigation?.currentEntry?.key
  )
    return pendingReturn.visit;
}

function publicSearch({ filters, cursor }: WorkSelection): string {
  const params = new URLSearchParams({ tab: "work" });

  if (filters.role) params.set("role", filters.role);
  if (filters.delivery) params.set("delivery", filters.delivery);
  if (filters.outcome) params.set("workOutcome", filters.outcome);
  if (filters.from) params.set("from", filters.from);
  if (filters.to) params.set("to", filters.to);
  if (cursor) params.set("workCursor", cursor);

  return `?${params}`;
}

function remember(visit: Visit): void {
  const state = { ...window.history.state, [visitKey]: visit };

  window.history.replaceState(state, "");
}

function onWorkPage(base: string): boolean {
  const tab = new URLSearchParams(window.location.search).get("tab");
  const path = window.location.pathname.replace(/%3a/gi, ":");

  return (
    path === base.replaceAll("%3A", ":") && (tab === null || tab === "work")
  );
}

/** Only public filters and opaque page cursors travel to the server in navigation URLs.
 * No task rows, projections or evidence are retained in the browser's visit state.
 */
export function useAgentWorkVisit(
  base: string,
  scope: string,
  initial: WorkPageSelection,
) {
  const [selection, setSelection] = useState<WorkSelection | null>(null);
  const selectionRef = useLatestRef(selection);
  const [revoked, setRevoked] = useState(false);
  const back = useRef<WorkReturn | undefined>(undefined);
  const refresh = useRef<
    (WorkReturn & { selection: WorkSelection }) | undefined
  >(undefined);
  const entry = useRef(initial);

  useLayoutEffect(() => {
    function restore(): void {
      if (!onWorkPage(base)) return;
      const original: Visit | undefined = window.history.state?.[visitKey];
      const saved = original ?? departingVisit(scope);

      pendingReturn = undefined;

      if (saved?.scope === scope) {
        if (!original) remember(saved);
        back.current = saved.back;
        setSelection(saved.selection);

        return;
      }
      const { cursor, ...filters } = entry.current;
      const first = {
        filters,
        cursor: cursor.value,
        malformed: cursor.malformed,
      };

      remember({ scope, selection: first });
      setSelection(first);
    }

    restore();
    window.addEventListener("popstate", restore);

    return () => window.removeEventListener("popstate", restore);
  }, [base, scope]);

  // A shell refresh can drop custom history fields. Reattach this visit only on its own page.
  useLayoutEffect(() => {
    if (
      selection &&
      onWorkPage(base) &&
      !window.history.state?.[visitKey] &&
      window.location.search === publicSearch(selection)
    ) {
      remember(
        departingVisit(scope) ?? { scope, selection, back: back.current },
      );
    }
  }, [base, scope, selection]);

  const forget = useCallback((): void => {
    pendingReturn = undefined;
    back.current = undefined;
    refresh.current = undefined;
    entry.current = { cursor: { present: false, malformed: false } };
    if (onWorkPage(base) && window.history.state?.[visitKey]?.scope === scope) {
      remember({ scope, selection: { filters: {} } });
    }
    setSelection(null);
    setRevoked(true);
  }, [base, scope]);

  function navigate(next: WorkSelection): void {
    back.current = undefined;
    window.history.pushState(
      { ...agentNavigationState(), [visitKey]: { scope, selection: next } },
      "",
      publicSearch(next),
    );
    setSelection(next);
  }

  const expand = useCallback(
    (expanded: WorkSelection["expanded"]): void => {
      const current = selectionRef.current;

      if (!current) return;
      const next = { ...current, expanded };

      back.current = undefined;
      remember({ scope, selection: next });
      setSelection(next);
    },
    [scope, selectionRef],
  );

  function beforeLeaving(focus: string): void {
    if (!selection || !onWorkPage(base)) return;
    const visit = { scope, selection, back: { focus, scroll: window.scrollY } };
    const key = window.navigation?.currentEntry?.key;

    pendingReturn = key
      ? { key, href: window.location.href, visit }
      : undefined;
    remember(visit);
  }

  // Capture at list detach. By the time a focused row detaches, removal of
  // earlier rows can already have clamped the browser's scroll position.
  const trackWorkList = useCallback(
    (list: HTMLUListElement | null) => {
      if (!list || !selection) return;

      return () => {
        const active = document.activeElement;

        if (active?.id && list.contains(active) && onWorkPage(base))
          refresh.current = {
            selection,
            focus: active.id,
            scroll: window.scrollY,
          };
      };
    },
    [base, selection],
  );

  const restoreFocus = useCallback((): void => {
    const current = selectionRef.current;

    if (!current || !onWorkPage(base)) return;
    if (
      refresh.current?.selection !== current ||
      document.activeElement !== document.body
    )
      refresh.current = undefined;
    const saved = back.current ?? refresh.current;

    if (!saved) return;
    const target = document.getElementById(saved.focus);

    if (!target) return;
    let disclosure = target.closest("details");

    while (disclosure) {
      disclosure.open = true;
      disclosure = disclosure.parentElement?.closest("details") ?? null;
    }
    target.focus({ preventScroll: true });
    if (document.activeElement !== target) return;
    window.scrollTo(0, saved.scroll);
    refresh.current = undefined;
    if (back.current) {
      back.current = undefined;
      remember({ scope, selection: current });
    }
  }, [base, scope, selectionRef]);

  return {
    selection,
    navigate,
    expand,
    beforeLeaving,
    trackWorkList,
    restoreFocus,
    forget,
    revoked,
  };
}
