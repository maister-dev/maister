"use client";

import type { FilterValues } from "@/components/filters/url-filter-state";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
} from "react";

import {
  DEFAULT_RESET_PARAMS,
  buildFilterUrl,
  hasActiveFilters as checkHasActiveFilters,
  mergeFilterPatch,
  parseUrlFilters,
} from "@/components/filters/url-filter-state";
import { useLatestRef } from "@/lib/use-latest-ref";

const EMPTY_PARAMS: readonly string[] = [];

export interface UseUrlFiltersOptions<T extends FilterValues> {
  appliedValues?: T;
  defaults: T;
  debounceMs?: number;
  preserveParams?: readonly string[];
  resetParams?: readonly string[];
}

export interface UseUrlFiltersReturn<T extends FilterValues> {
  values: T;
  isPending: boolean;
  hasActiveFilters: boolean;
  setFilter: <K extends keyof T & string>(key: K, value: T[K]) => void;
  setTextFilter: <K extends keyof T & string>(key: K, value: T[K]) => void;
  setFilters: (patch: Partial<T>) => void;
  clearFilters: () => void;
}

export function useUrlFilters<T extends FilterValues>({
  appliedValues,
  debounceMs = 300,
  defaults,
  preserveParams = EMPTY_PARAMS,
  resetParams = DEFAULT_RESET_PARAMS,
}: UseUrlFiltersOptions<T>): UseUrlFiltersReturn<T> {
  const pathname = usePathname();
  const router = useRouter();
  const searchParams = useSearchParams();
  const searchKey = searchParams.toString();
  const currentUrl = searchKey ? `${pathname}?${searchKey}` : pathname;
  const [isPending, startTransition] = useTransition();

  const serverValues = useMemo(
    () => appliedValues ?? parseUrlFilters(searchParams, defaults),
    // searchKey tracks searchParams identity across Next.js renders.
    [appliedValues, searchKey, defaults],
  );

  const [pending, setPending] = useState<Partial<T>>({});
  const [draft, setDraft] = useState<Partial<T>>({});

  const pendingRef = useRef<Partial<T>>({});
  const draftRef = useRef<Partial<T>>({});
  const expectedUrl = useRef<string | null>(null);
  const requestedUrls = useRef(new Set<string>());
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previousUrl = useRef(currentUrl);

  const cancelTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const resetEdits = useCallback(() => {
    cancelTimer();
    expectedUrl.current = null;
    requestedUrls.current.clear();
    pendingRef.current = {};
    draftRef.current = {};
    setPending({});
    setDraft({});
  }, [cancelTimer]);

  useLayoutEffect(() => {
    if (previousUrl.current === currentUrl) return;
    previousUrl.current = currentUrl;

    if (!requestedUrls.current.has(currentUrl)) {
      resetEdits();

      return;
    }

    if (currentUrl === expectedUrl.current) {
      // Our latest committed navigation landed: clear pending but preserve any
      // text typed while the previous navigation was in flight.
      expectedUrl.current = null;
      requestedUrls.current.clear();
      pendingRef.current = {};
      setPending({});

      return;
    }

    // Intermediate landing while a newer navigation is still in flight:
    // drop keys that already match the landed URL; keep newer pending keys.
    const remaining: Partial<T> = {};

    for (const [key, value] of Object.entries(pendingRef.current)) {
      if (serverValues[key as keyof T] !== value) {
        remaining[key as keyof T] = value as T[keyof T];
      }
    }

    pendingRef.current = remaining;
    setPending(remaining);
  }, [currentUrl, resetEdits, serverValues]);

  useEffect(() => {
    // History can land on the same URL as an in-flight replacement.
    window.addEventListener("popstate", resetEdits);

    return () => {
      window.removeEventListener("popstate", resetEdits);
      cancelTimer();
    };
  }, [cancelTimer, resetEdits]);

  const commitPatch = useCallback(
    (patch: Partial<T>, replacePending = false) => {
      cancelTimer();

      const mergedPatch: Partial<T> = replacePending
        ? patch
        : {
            ...pendingRef.current,
            ...draftRef.current,
            ...patch,
          };

      const nextValues = mergeFilterPatch(serverValues, mergedPatch);
      const nextUrl = buildFilterUrl(pathname, nextValues, {
        currentSearchParams: searchParams,
        defaults,
        preserveParams,
        resetParams,
      });

      if (nextUrl === currentUrl) {
        const supersedesNavigation =
          expectedUrl.current !== null && expectedUrl.current !== currentUrl;

        resetEdits();

        if (supersedesNavigation) {
          startTransition(() => {
            router.replace(nextUrl, { scroll: false });
          });
        }

        return;
      }

      expectedUrl.current = nextUrl;
      requestedUrls.current.add(nextUrl);
      pendingRef.current = mergedPatch;
      draftRef.current = {};
      setPending(mergedPatch);
      setDraft({});

      startTransition(() => {
        router.replace(nextUrl, { scroll: false });
      });
    },
    [
      cancelTimer,
      currentUrl,
      defaults,
      pathname,
      preserveParams,
      resetEdits,
      resetParams,
      router,
      searchParams,
      serverValues,
    ],
  );

  const commitPatchRef = useLatestRef(commitPatch);

  const setFilter = useCallback(
    <K extends keyof T & string>(key: K, value: T[K]) => {
      commitPatchRef.current({ [key]: value } as unknown as Partial<T>);
    },
    [commitPatchRef],
  );

  const setFilters = useCallback(
    (patch: Partial<T>) => {
      commitPatchRef.current(patch);
    },
    [commitPatchRef],
  );

  const setTextFilter = useCallback(
    <K extends keyof T & string>(key: K, value: T[K]) => {
      const nextDraft = {
        ...draftRef.current,
        [key]: value,
      } as Partial<T>;

      draftRef.current = nextDraft;
      setDraft(nextDraft);
      cancelTimer();

      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        commitPatchRef.current({});
      }, debounceMs);
    },
    [cancelTimer, commitPatchRef, debounceMs],
  );

  const clearFilters = useCallback(() => {
    commitPatchRef.current({ ...defaults }, true);
  }, [commitPatchRef, defaults]);

  const values = useMemo(
    () => mergeFilterPatch(mergeFilterPatch(serverValues, pending), draft),
    [draft, pending, serverValues],
  );

  const hasActiveFilters = useMemo(
    () => checkHasActiveFilters(values, defaults),
    [defaults, values],
  );

  return {
    clearFilters,
    hasActiveFilters,
    isPending,
    setFilter,
    setFilters,
    setTextFilter,
    values,
  };
}
