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

export interface UseUrlFiltersOptions<T extends FilterValues> {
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
  debounceMs = 300,
  defaults,
  preserveParams = [],
  resetParams = DEFAULT_RESET_PARAMS,
}: UseUrlFiltersOptions<T>): UseUrlFiltersReturn<T> {
  const pathname = usePathname();
  const router = useRouter();
  const searchParams = useSearchParams();
  const searchKey = searchParams.toString();
  const [isPending, startTransition] = useTransition();

  const serverValues = useMemo(
    () => parseUrlFilters(searchParams, defaults),

    [searchKey, defaults],
  );

  const [pending, setPending] = useState<Partial<T>>({});
  const [draft, setDraft] = useState<Partial<T>>({});
  const [landedKey, setLandedKey] = useState(searchKey);

  const pendingRef = useRef<Partial<T>>({});
  const draftRef = useRef<Partial<T>>({});
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  if (landedKey !== searchKey) {
    setLandedKey(searchKey);
    if (Object.keys(pending).length > 0) setPending({});
    if (Object.keys(draft).length > 0) setDraft({});
  }

  useLayoutEffect(() => {
    pendingRef.current = {};
    draftRef.current = {};
  }, [searchKey]);

  const cancelTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => cancelTimer, [cancelTimer]);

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

      pendingRef.current = mergedPatch;
      draftRef.current = {};
      setPending(mergedPatch);
      setDraft({});

      const nextValues = mergeFilterPatch(serverValues, mergedPatch);
      const nextUrl = buildFilterUrl(pathname, nextValues, {
        currentSearchParams: searchParams,
        defaults,
        preserveParams,
        resetParams,
      });

      startTransition(() => {
        router.replace(nextUrl, { scroll: false });
      });
    },
    [
      cancelTimer,
      defaults,
      pathname,
      preserveParams,
      resetParams,
      router,
      searchParams,
      serverValues,
    ],
  );

  const setFilter = useCallback(
    <K extends keyof T & string>(key: K, value: T[K]) => {
      commitPatch({ [key]: value } as unknown as Partial<T>);
    },
    [commitPatch],
  );

  const setFilters = useCallback(
    (patch: Partial<T>) => {
      commitPatch(patch);
    },
    [commitPatch],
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
        commitPatch({});
      }, debounceMs);
    },
    [cancelTimer, commitPatch, debounceMs],
  );

  const clearFilters = useCallback(() => {
    commitPatch({ ...defaults }, true);
  }, [commitPatch, defaults]);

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
