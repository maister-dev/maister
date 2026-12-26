"use client";

import type { ActiveLibrarianContext } from "@/components/librarian/panel/librarian-panel-helpers";
import type { LibrarianPanelMode } from "@/components/librarian/panel-mode";
import type { Dispatch, RefObject, SetStateAction } from "react";

import clsx from "clsx";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { librarianPanelMode } from "@/components/librarian/panel-mode";
import { useModalA11y } from "@/components/use-modal-a11y";

export function usePanelPresentation({
  librarian,
  active,
  onRestoreScroll,
}: {
  librarian: ActiveLibrarianContext;
  active: boolean;
  onRestoreScroll?: () => void;
}): {
  mode: LibrarianPanelMode;
  modal: boolean;
  expanded: boolean;
  setExpanded: Dispatch<SetStateAction<boolean>>;
  panelClass: string;
  open: boolean;
  closePanel: () => void;
  panelRef: RefObject<HTMLDivElement | null>;
  composerRef: RefObject<HTMLTextAreaElement | null>;
} {
  const pathname = usePathname() ?? "/";
  const {
    open: logicalOpen,
    suspended,
    hostComposerVisible,
    closePanel,
    takeOpener,
  } = librarian;
  const open = logicalOpen && !suspended;
  const panelRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const wasOpenRef = useRef(false);
  const wasPeekSuspended = useRef(false);
  const onRestoreScrollRef = useRef(onRestoreScroll);
  const [viewportWidth, setViewportWidth] = useState<number | null>(null);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    onRestoreScrollRef.current = onRestoreScroll;
  }, [onRestoreScroll]);

  const mode: LibrarianPanelMode =
    viewportWidth === null
      ? "docked"
      : librarianPanelMode({ viewportWidth, pathname, hostComposerVisible });
  const modal = mode !== "docked" || expanded;

  useEffect(() => {
    const measure = () => setViewportWidth(window.innerWidth);

    measure();
    window.addEventListener("resize", measure);

    return () => window.removeEventListener("resize", measure);
  }, []);

  useModalA11y(panelRef, closePanel, active && open && modal);

  // LUI-05: opening focuses the composer (after the modal hook's own initial
  // focus); closing returns focus to whatever opened the panel; peek suspension
  // pauses without returning focus prematurely.
  useEffect(() => {
    if (suspended) {
      wasPeekSuspended.current = true;

      return;
    }
    const resumed = wasPeekSuspended.current;

    wasPeekSuspended.current = false;
    if (resumed && !open) {
      wasOpenRef.current = false;

      return;
    }
    if (open) {
      const opening = !wasOpenRef.current;

      wasOpenRef.current = true;
      if (opening) composerRef.current?.focus();
      onRestoreScrollRef.current?.();

      return;
    }
    if (wasOpenRef.current) {
      wasOpenRef.current = false;
      takeOpener()?.focus();
    }
  }, [open, modal, takeOpener, suspended]);

  const panelClass = clsx(
    "flex-col border-line bg-paper text-ink",
    open ? "flex" : "hidden",
    mode === "fullscreen" && "fixed inset-0 z-[60] h-[100dvh] w-full",
    mode !== "fullscreen" &&
      modal &&
      clsx(
        "fixed inset-y-0 right-0 z-[60] h-[100dvh] border-l shadow-2xl",
        expanded
          ? "w-[min(960px,calc(100vw-32px))]"
          : "w-[min(480px,calc(100vw-64px))]",
      ),
    !modal &&
      "sticky top-[57px] h-[calc(100dvh-57px-36px)] w-[clamp(360px,28vw,440px)] self-start border-l",
  );

  return {
    mode,
    modal,
    expanded,
    setExpanded,
    panelClass,
    open,
    closePanel,
    panelRef,
    composerRef,
  };
}
