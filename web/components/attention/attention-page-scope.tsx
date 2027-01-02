"use client";

import { createContext, useContext, useLayoutEffect } from "react";

export type AttentionPageDependencies = {
  pathname: string;
  surface: "board" | "run" | "agent" | "task";
  projectIds: readonly string[];
};

function normalizePathname(value: string): string {
  return value
    .split("/")
    .map((segment) => {
      try {
        return encodeURIComponent(decodeURIComponent(segment));
      } catch {
        return segment;
      }
    })
    .join("/");
}

export const AttentionPageScopes =
  createContext<Set<AttentionPageDependencies> | null>(null);

/** Register only the committed page. Overlapping or absent scopes require full revalidation. */
export function AttentionPageScope({
  pathname,
  surface,
  projectIds,
}: AttentionPageDependencies): null {
  const scopes = useContext(AttentionPageScopes);

  useLayoutEffect(() => {
    if (!scopes) return;
    const page = { pathname, projectIds, surface };

    scopes.add(page);

    return () => {
      scopes.delete(page);
    };
  }, [scopes, pathname, projectIds, surface]);

  return null;
}

export function isForeignProjectUpdate(
  scopes: ReadonlySet<AttentionPageDependencies>,
  changed: readonly string[],
): boolean {
  if (scopes.size !== 1 || !changed.length) return false;
  const [page] = scopes;

  const { pathname, search } = window.location;

  if (
    normalizePathname(page.pathname) !== normalizePathname(pathname) ||
    !page.projectIds.length
  )
    return false;

  const params = new URLSearchParams(search);

  if (page.surface === "board") {
    const tabs = params.getAll("tab");

    if (tabs.length && (tabs.length !== 1 || tabs[0] !== "board")) return false;
  } else if (
    page.surface === "run" &&
    ["peek", "peekNode", "peekView"].some((key) => params.has(key))
  ) {
    return false;
  }

  return changed.every(
    (id) =>
      typeof id === "string" && id.length > 0 && !page.projectIds.includes(id),
  );
}
