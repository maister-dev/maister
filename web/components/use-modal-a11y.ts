"use client";

import type { RefObject } from "react";

import { useEffect } from "react";

import { useLatestRef } from "@/lib/use-latest-ref";

export const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

// Module-level modal stack so nested dialogs (e.g. an image lightbox opened
// inside the Librarian drawer) coordinate Escape (topmost wins) and ref-counted
// body scroll locking without leaking `overflow: hidden` on close.
const activeModalStack: symbol[] = [];
let savedBodyOverflow: string | null = null;

/**
 * The modal interaction `web/CLAUDE.md` requires: initial focus, focus
 * containment, Escape-to-close, body scroll lock, and focus restoration.
 *
 * `aria-modal="true"` alone implements NONE of it — it only tells assistive
 * tech the intent. A dialog carrying just that attribute leaves every
 * background control in the tab order, so a keyboard user tabbing out of an
 * edit dialog can reach and activate the row's destructive Revoke button.
 *
 * Extracted so a surface with its own visual design gets the behaviour without
 * adopting another surface's markup.
 */
export function useModalA11y(
  dialogRef: RefObject<HTMLElement | null>,
  onClose: () => void,
  active = true,
): void {
  const onCloseRef = useLatestRef(onClose);

  useEffect(() => {
    if (!active) return;

    const modalToken = Symbol("modal");
    const restoreFocusTo = document.activeElement as HTMLElement | null;
    const focusable = (): HTMLElement[] =>
      dialogRef.current
        ? Array.from(dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE))
        : [];

    if (activeModalStack.length === 0) {
      savedBodyOverflow = document.body.style.overflow;
      document.body.style.overflow = "hidden";
    }
    activeModalStack.push(modalToken);

    if (!dialogRef.current?.contains(document.activeElement))
      focusable()[0]?.focus();

    function onKeyDown(event: KeyboardEvent): void {
      if (event.defaultPrevented) return;
      if (activeModalStack[activeModalStack.length - 1] !== modalToken) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        onCloseRef.current();

        return;
      }

      if (event.key !== "Tab") return;

      const items = focusable();

      if (items.length === 0) {
        event.preventDefault();

        return;
      }

      const first = items[0];
      const last = items[items.length - 1];

      if (!items.includes(document.activeElement as HTMLElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();

        return;
      }

      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener("keydown", onKeyDown);

    return () => {
      document.removeEventListener("keydown", onKeyDown);
      const idx = activeModalStack.lastIndexOf(modalToken);

      if (idx !== -1) activeModalStack.splice(idx, 1);
      if (activeModalStack.length === 0) {
        document.body.style.overflow = savedBodyOverflow ?? "";
        savedBodyOverflow = null;
      }
      restoreFocusTo?.focus();
    };
  }, [dialogRef, active]);
}

export function useInertSiblings(
  panel: RefObject<HTMLElement | null>,
  active: boolean,
): void {
  useEffect(() => {
    if (!active || !panel.current?.getClientRects().length) return;
    const retained: { element: HTMLElement; inert: boolean }[] = [];
    let branch: HTMLElement = panel.current;

    while (branch.parentElement) {
      for (const sibling of branch.parentElement.children) {
        if (
          sibling === branch ||
          !(sibling instanceof HTMLElement) ||
          sibling.hasAttribute("data-peek-backdrop")
        )
          continue;
        retained.push({ element: sibling, inert: sibling.inert });
        sibling.setAttribute("inert", "");
      }
      if (branch.parentElement === document.body) break;
      branch = branch.parentElement;
    }

    return () => {
      for (const item of retained) {
        if (item.inert) item.element.setAttribute("inert", "");
        else item.element.removeAttribute("inert");
      }
    };
  }, [active, panel]);
}
