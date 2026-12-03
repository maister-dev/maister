"use client";

import type { ReactElement, ReactNode } from "react";

import { usePathname, useSearchParams } from "next/navigation";
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

const RefreshChrome = createContext<(() => Promise<void>) | null>(null);
const RouteContent = createContext<ReactNode>(null);

export function useRefreshAttentionChrome(): (() => Promise<void>) | null {
  return useContext(RefreshChrome);
}

/** The router owns this subtree across independent server renders of the chrome. */
export function AttentionRouteContent(): ReactNode {
  return useContext(RouteContent);
}

export function AttentionChrome({
  children,
  initialShell,
  refreshAction,
}: {
  children?: ReactNode;
  initialShell: ReactElement;
  refreshAction: () => Promise<ReactElement>;
}): ReactElement {
  const pathname = usePathname();
  const search = useSearchParams();
  const generation = useRef(0);
  const [replacement, setReplacement] = useState<{
    baseline: ReactElement;
    shell: ReactElement;
  } | null>(null);

  if (replacement && replacement.baseline !== initialShell)
    setReplacement(null);

  useLayoutEffect(() => {
    // A navigation or full RSC refresh supersedes an outstanding chrome read.
    return () => {
      generation.current += 1;
    };
  }, [initialShell, pathname, search]);

  const refresh = useCallback(async () => {
    const request = ++generation.current;
    const shell = await refreshAction();

    if (request === generation.current)
      setReplacement({ baseline: initialShell, shell });
  }, [initialShell, refreshAction]);

  return (
    <RefreshChrome.Provider value={refresh}>
      <RouteContent.Provider value={children}>
        {replacement?.baseline === initialShell
          ? replacement.shell
          : initialShell}
      </RouteContent.Provider>
    </RefreshChrome.Provider>
  );
}
