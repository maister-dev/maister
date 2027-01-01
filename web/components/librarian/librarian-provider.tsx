"use client";

import type { ReactElement, ReactNode } from "react";

import { usePathname } from "next/navigation";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { reconnectDelayMs } from "@/lib/run-stream-controller";
import {
  isDocumentHidden,
  subscribeDocumentVisibility,
} from "@/lib/sse-visibility";

export type LibrarianIndicatorState =
  "none" | "running" | "unread" | "action_required";

export type LibrarianRouteContext =
  | { mode: "personal" }
  | { mode: "space_discussion"; discussionId: string }
  | { mode: "space_new"; spaceId: string };

const ROUTE_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function resolveLibrarianRouteContext(
  pathname: string | null | undefined,
): LibrarianRouteContext {
  if (!pathname) return { mode: "personal" };

  const discussionMatch = /^\/product\/discussions\/([^/]+)$/.exec(pathname);

  if (discussionMatch && ROUTE_UUID_RE.test(discussionMatch[1])) {
    return { mode: "space_discussion", discussionId: discussionMatch[1] };
  }

  const spaceMatch = /^\/product\/spaces\/([^/]+)$/.exec(pathname);

  if (spaceMatch && ROUTE_UUID_RE.test(spaceMatch[1])) {
    return { mode: "space_new", spaceId: spaceMatch[1] };
  }

  return { mode: "personal" };
}

type LibrarianContextValue = {
  ownerId: string;
  open: boolean;
  indicator: LibrarianIndicatorState;
  routeContext: LibrarianRouteContext;
  /** Bumped on conversation or settings changes; the open panel refetches. */
  changeTick: number;
  accessTick: number;
  hostComposerVisible: boolean;
  suspended: boolean;
  suspendForPeek: (onSwitch: () => void) => () => void;
  registerLaunchStream: () => () => void;
  openPanel: (opener: HTMLElement | null) => void;
  closePanel: () => void;
  takeOpener: () => HTMLElement | null;
  setIndicator: (state: LibrarianIndicatorState) => void;
  registerHostComposer: () => () => void;
};

const LibrarianContext = createContext<LibrarianContextValue | null>(null);

export function useLibrarian(): LibrarianContextValue | null {
  return useContext(LibrarianContext);
}

/** ADR-191 D6: an assistant composer (scratch, Studio AI) registers while it
 * is visible, so the librarian opens only as the sheet beside it. Outside the
 * provider (tests, standalone renders) it does nothing. */
export function useLibrarianHostComposer(visible: boolean): void {
  const registerHostComposer =
    useContext(LibrarianContext)?.registerHostComposer;

  useEffect(() => {
    if (!visible || !registerHostComposer) return undefined;

    return registerHostComposer();
  }, [visible, registerHostComposer]);
}

const CHANGE_FRAMES = new Set([
  "librarian.message",
  "librarian.turn",
  "librarian.reset",
  "librarian.settings",
  "librarian.work",
]);

function isIndicator(value: unknown): value is LibrarianIndicatorState {
  return (
    value === "none" ||
    value === "running" ||
    value === "unread" ||
    value === "action_required"
  );
}

/** ADR-191 D2/D3: one provider around the trigger and the panel, so a route
 * change never remounts either. It holds the librarian stream while the tab
 * is visible and resumes it from the last durable id when the tab returns. */
export function LibrarianProvider({
  ownerId,
  initialIndicator,
  children,
}: {
  ownerId: string;
  initialIndicator: LibrarianIndicatorState;
  children: ReactNode;
}): ReactElement {
  const pathname = usePathname();
  const routeContext = useMemo(
    () => resolveLibrarianRouteContext(pathname),
    [pathname],
  );
  const [open, setOpen] = useState(false);
  const [indicator, setIndicator] =
    useState<LibrarianIndicatorState>(initialIndicator);
  const [changeTick, setChangeTick] = useState(0);
  const [accessTick, setAccessTick] = useState(0);
  const [hostComposers, setHostComposers] = useState(0);
  const [peekSuspensions, setPeekSuspensions] = useState(0);
  const [launchStreams, setLaunchStreams] = useState(0);
  // Two visible tabs with attention, launch and Librarian streams exhaust
  // Chromium's HTTP/1.1 pool. Yield the background connection, never the panel.
  const pauseStream = peekSuspensions > 0 || (launchStreams > 0 && !open);
  const registerLaunchStream = useCallback(() => {
    setLaunchStreams((count) => count + 1);

    return () => setLaunchStreams((count) => count - 1);
  }, []);
  const peekSwitchRef = useRef<(() => void) | null>(null);
  const switchingRef = useRef(false);
  const composersRef = useRef(hostComposers);

  useEffect(() => {
    composersRef.current = hostComposers;
  }, [hostComposers]);
  const suspendForPeek = useCallback((onSwitch: () => void): (() => void) => {
    peekSwitchRef.current = onSwitch;
    setPeekSuspensions((count) => count + 1);
    let released = false;

    return () => {
      if (released) return;
      released = true;
      peekSwitchRef.current = null;
      setPeekSuspensions((count) => Math.max(0, count - 1));
      if (
        !switchingRef.current &&
        (window.innerWidth < 1536 || composersRef.current > 0)
      )
        setOpen(false);
      switchingRef.current = false;
    };
  }, []);
  const openerRef = useRef<HTMLElement | null>(null);
  const lastEventIdRef = useRef<string | null>(null);
  const ownerIdRef = useRef(ownerId);

  useEffect(() => {
    if (ownerIdRef.current !== ownerId) {
      ownerIdRef.current = ownerId;
      lastEventIdRef.current = null;
    }
    if (
      pauseStream ||
      typeof window === "undefined" ||
      typeof EventSource === "undefined"
    )
      return undefined;
    let source: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let retryAttempt = 0;
    let disposed = false;

    function clearReconnectTimer(): void {
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    }

    function disconnect(): void {
      clearReconnectTimer();
      const current = source;

      source = null;
      current?.close();
    }

    function connect(): void {
      if (disposed || source || isDocumentHidden()) return;
      clearReconnectTimer();
      const url = new URL("/api/librarian/stream", window.location.origin);

      if (lastEventIdRef.current)
        url.searchParams.set("lastEventId", lastEventIdRef.current);
      const next = new EventSource(url.toString());

      source = next;
      next.onopen = () => {
        if (disposed || source !== next) return;
        retryAttempt = 0;
      };
      next.onmessage = (message) => {
        if (disposed || source !== next) return;
        let frame: { type?: unknown; state?: unknown; reason?: unknown };

        try {
          frame = JSON.parse(message.data) as typeof frame;
        } catch {
          return;
        }
        if (
          frame.type !== "librarian.work" &&
          /^(0|[1-9][0-9]*)$/.test(message.lastEventId)
        )
          lastEventIdRef.current = message.lastEventId;
        if (
          frame.type === "librarian.work" &&
          (frame.reason === "sync" || frame.reason === "access")
        )
          setAccessTick((tick) => tick + 1);
        if (frame.type === "librarian.indicator" && isIndicator(frame.state))
          setIndicator(frame.state);
        if (typeof frame.type === "string" && CHANGE_FRAMES.has(frame.type))
          setChangeTick((tick) => tick + 1);
      };
      next.onerror = () => {
        if (disposed || source !== next) return;
        if (isDocumentHidden()) {
          disconnect();
          retryAttempt = 0;

          return;
        }
        const closedState =
          typeof EventSource.CLOSED === "number" ? EventSource.CLOSED : 2;

        if (next.readyState !== closedState) return;
        disconnect();
        const delay = reconnectDelayMs(retryAttempt++);

        if (delay === null) return;
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          if (!disposed && !isDocumentHidden()) connect();
        }, delay);
      };
    }

    if (!isDocumentHidden()) connect();
    const unsubscribeVisibility = subscribeDocumentVisibility({
      onHide: () => {
        disconnect();
        retryAttempt = 0;
      },
      onShow: () => {
        if (disposed || source) return;
        retryAttempt = 0;
        connect();
      },
    });

    return () => {
      disposed = true;
      unsubscribeVisibility();
      disconnect();
    };
  }, [ownerId, pauseStream]);

  const openPanel = useCallback((opener: HTMLElement | null) => {
    if (peekSwitchRef.current) {
      switchingRef.current = true;
      peekSwitchRef.current();
    }
    openerRef.current = opener;
    setOpen(true);
  }, []);
  const closePanel = useCallback(() => setOpen(false), []);
  const takeOpener = useCallback(() => {
    const opener = openerRef.current;

    openerRef.current = null;

    return opener;
  }, []);
  const registerHostComposer = useCallback(() => {
    setHostComposers((count) => count + 1);

    return () => setHostComposers((count) => Math.max(0, count - 1));
  }, []);

  const value = useMemo<LibrarianContextValue>(
    () => ({
      ownerId,
      open,
      indicator,
      routeContext,
      changeTick,
      accessTick,
      hostComposerVisible: hostComposers > 0,
      suspended: peekSuspensions > 0,
      suspendForPeek,
      registerLaunchStream,
      openPanel,
      closePanel,
      takeOpener,
      setIndicator,
      registerHostComposer,
    }),
    [
      ownerId,
      open,
      indicator,
      routeContext,
      changeTick,
      accessTick,
      hostComposers,
      peekSuspensions,
      suspendForPeek,
      registerLaunchStream,
      openPanel,
      closePanel,
      takeOpener,
      registerHostComposer,
    ],
  );

  return (
    <LibrarianContext.Provider value={value}>
      {children}
    </LibrarianContext.Provider>
  );
}
