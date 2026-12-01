"use client";

import type {
  ObservatoryCurrent,
  ObservatoryHrefPatch,
} from "@/lib/observatory/href";
import type { ObservatoryDrilldownKey } from "@/lib/observatory/views";
import type { ReactElement, ReactNode } from "react";

import { useRouter } from "next/navigation";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useTransition,
} from "react";

import {
  buildObservatoryHref,
  observatoryResetPatch,
} from "@/lib/observatory/href";
import { OBSERVATORY_DRILLDOWN_KEYS } from "@/lib/observatory/views";
import { useLatestRef } from "@/lib/use-latest-ref";

type Drafts = Partial<Record<ObservatoryDrilldownKey, string>>;
interface ObservatoryFilterStateValue {
  pending: ObservatoryHrefPatch;
  drafts: Drafts;
  isPending: boolean;
  commit: (patch: ObservatoryHrefPatch) => void;
  setDraft: (key: ObservatoryDrilldownKey, value: string) => void;
  clear: () => void;
  prepareView: (href: string) => void;
}

const ObservatoryFilterStateContext =
  createContext<ObservatoryFilterStateValue | null>(null);

export function useObservatoryFilterState(): ObservatoryFilterStateValue {
  const value = useContext(ObservatoryFilterStateContext);

  if (value === null)
    throw new Error(
      "Observatory filter controls must render inside <ObservatoryFilterState>",
    );

  return value;
}

function textPatch(drafts: Drafts): ObservatoryHrefPatch {
  const result: ObservatoryHrefPatch = {};

  for (const key of OBSERVATORY_DRILLDOWN_KEYS) {
    const value = drafts[key];

    if (value !== undefined) result[key] = value.trim() || null;
  }

  return result;
}

export function ObservatoryFilterState({
  children,
  current,
  pathname,
}: {
  children: ReactNode;
  current: ObservatoryCurrent;
  pathname: string;
}): ReactElement {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [pending, setPending] = useState<ObservatoryHrefPatch>({});
  const [drafts, setDrafts] = useState<Drafts>({});
  const pendingRef = useRef<ObservatoryHrefPatch>({});
  const draftRef = useRef<Drafts>({});
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requested = useRef(new Set<string>());
  const target = useRef<string | null>(null);
  const currentHref = buildObservatoryHref(pathname, current);
  const landed = useRef(currentHref);

  const cancelTimer = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  const clearDrafts = useCallback(() => {
    cancelTimer();
    draftRef.current = {};
    setDrafts({});
  }, [cancelTimer]);
  const clearPending = useCallback(() => {
    pendingRef.current = {};
    target.current = null;
    requested.current.clear();
    setPending({});
  }, []);

  useLayoutEffect(() => {
    if (currentHref === landed.current) return;
    landed.current = currentHref;

    if (currentHref === target.current) clearPending();
    else if (!requested.current.has(currentHref)) {
      clearPending();
      clearDrafts();
    }
  }, [clearDrafts, clearPending, currentHref]);

  useEffect(() => {
    const reset = () => {
      clearDrafts();
      clearPending();
    };

    window.addEventListener("popstate", reset);

    return () => {
      window.removeEventListener("popstate", reset);
      cancelTimer();
    };
  }, [cancelTimer, clearDrafts, clearPending]);

  function navigate(patch: ObservatoryHrefPatch): void {
    const href = buildObservatoryHref(pathname, current, patch);
    const superseding = target.current !== null;

    clearDrafts();
    if (href === currentHref && !superseding) {
      clearPending();

      return;
    }

    target.current = href;
    requested.current.add(href);
    pendingRef.current = patch;
    setPending(patch);
    startTransition(() => router.replace(href, { scroll: false }));
  }

  function commit(patch: ObservatoryHrefPatch): void {
    const merged = {
      ...pendingRef.current,
      ...textPatch(draftRef.current),
      ...patch,
    };

    if (patch.windowDays !== undefined) {
      delete merged.from;
      delete merged.to;
    }
    navigate(merged);
  }

  const commitRef = useLatestRef(commit);

  function setDraft(key: ObservatoryDrilldownKey, value: string): void {
    const next = { ...draftRef.current, [key]: value };

    draftRef.current = next;
    setDrafts(next);
    cancelTimer();
    timer.current = setTimeout(() => commitRef.current({}), 300);
  }

  function prepareView(href: string): void {
    clearDrafts();
    target.current = href;
    requested.current.add(href);
  }

  return (
    <ObservatoryFilterStateContext.Provider
      value={{
        pending: { ...pending, ...textPatch(drafts) },
        drafts,
        isPending,
        commit,
        setDraft,
        clear: () => navigate(observatoryResetPatch),
        prepareView,
      }}
    >
      {children}
    </ObservatoryFilterStateContext.Provider>
  );
}
