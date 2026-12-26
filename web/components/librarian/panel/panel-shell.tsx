"use client";

import type { LibrarianPanelMode } from "@/components/librarian/panel-mode";
import type { ReactElement, ReactNode, RefObject } from "react";

import { useTranslations } from "next-intl";

export function LibrarianPanelShell({
  open,
  modal,
  mode,
  expanded,
  panelClass,
  panelRef,
  closePanel,
  dataContext,
  dataDiscussionId,
  dataSpaceId,
  children,
}: {
  open: boolean;
  modal: boolean;
  mode: LibrarianPanelMode;
  expanded: boolean;
  panelClass: string;
  panelRef: RefObject<HTMLDivElement | null>;
  closePanel: () => void;
  dataContext?: "space_discussion" | "space_new";
  dataDiscussionId?: string;
  dataSpaceId?: string;
  children: ReactNode;
}): ReactElement {
  const t = useTranslations("librarian");

  return (
    <>
      {open && modal ? (
        <div
          aria-hidden
          className="fixed inset-0 z-[55] bg-black/30"
          data-testid="librarian-backdrop"
          onClick={closePanel}
        />
      ) : null}
      <div
        ref={panelRef}
        aria-label={t("panelLabel")}
        aria-modal={modal ? true : undefined}
        className={panelClass}
        data-context={dataContext}
        data-discussion-id={dataDiscussionId}
        data-mode={expanded && mode !== "fullscreen" ? "expanded" : mode}
        data-space-id={dataSpaceId}
        data-testid="librarian-panel"
        id="librarian-panel"
        role={modal ? "dialog" : "complementary"}
        onKeyDown={(event) => {
          // Docked Escape lives on the panel root, never on `window`, so an
          // Escape meant for another dialog cannot collapse the librarian.
          if (
            !modal &&
            event.key === "Escape" &&
            event.currentTarget.contains(event.target as Node)
          ) {
            event.stopPropagation();
            closePanel();
          }
        }}
      >
        {children}
      </div>
    </>
  );
}
