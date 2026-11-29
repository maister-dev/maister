"use client";

import type {
  LeftRailNavSection,
  RailBadges,
} from "@/components/chrome/left-rail-nav";
import type { ProductWorkspaceMode } from "@/lib/product-workspace/preferences";
import type { ReactElement, ReactNode } from "react";

import { Bars3Icon } from "@heroicons/react/24/outline";
import { useTranslations } from "next-intl";
import { usePathname } from "next/navigation";
import { useId, useState } from "react";

import { LeftRailNav } from "@/components/chrome/left-rail-nav";
import { Button } from "@/components/ui/button";
import { ModalSurface } from "@/components/ui/modal";
import { workspacePresentation } from "@/lib/product-workspace/navigation";

export function MobileRailDrawer({
  activity,
  ariaLabel,
  badges,
  closeLabel,
  comingSoon,
  openLabel,
  projectNavigation,
  sections,
  workspaceMode,
  workspacePreference,
}: {
  activity?: ReactNode;
  ariaLabel: string;
  badges?: RailBadges;
  closeLabel: string;
  comingSoon: string;
  openLabel: string;
  projectNavigation?: ReactNode;
  sections: readonly LeftRailNavSection[];
  workspaceMode?: ReactNode;
  workspacePreference?: ProductWorkspaceMode;
}): ReactElement {
  const t = useTranslations("productWorkspace");
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const titleId = useId();
  const showProjects =
    workspacePreference &&
    workspacePresentation(pathname, workspacePreference) === "product" &&
    projectNavigation;

  // A navigation closes the drawer.
  const [openedAt, setOpenedAt] = useState(pathname);

  if (openedAt !== pathname) {
    setOpenedAt(pathname);
    setOpen(false);
  }

  return (
    <div className="md:hidden">
      <Button
        isIconOnly
        aria-expanded={open}
        aria-label={open ? closeLabel : openLabel}
        className="text-mute hover:text-ink"
        data-testid="mobile-rail-toggle"
        size="md"
        title={open ? closeLabel : openLabel}
        variant="secondary"
        onClick={() => setOpen((value) => !value)}
      >
        <Bars3Icon aria-hidden="true" className="h-5 w-5" />
      </Button>
      {open ? (
        <ModalSurface
          isOpen
          backdropClassName="z-[150]"
          bodyClassName="flex min-h-0 flex-1 flex-col px-4 py-4"
          closeLabel={closeLabel}
          dialogClassName="w-[min(320px,88vw)]"
          headerClassName="px-4 py-3"
          placement="left-drawer"
          testId="mobile-rail-drawer"
          title={
            <span className="font-mono text-[11px] font-semibold uppercase tracking-[0.08em] text-mute">
              {ariaLabel}
            </span>
          }
          titleId={titleId}
          onClose={() => setOpen(false)}
        >
          {workspaceMode}
          <LeftRailNav
            ariaLabel={ariaLabel}
            badges={badges}
            comingSoon={comingSoon}
            sections={
              showProjects
                ? sections.filter(
                    ({ id }) => id === "inbox" || id === "activity",
                  )
                : sections
            }
            variant="expanded"
          />
          <div className="mt-4 min-h-0 flex-1 overflow-y-auto border-t border-line pt-4">
            {showProjects}
            {showProjects ? (
              <LeftRailNav
                ariaLabel={t("otherSections")}
                badges={badges}
                comingSoon={comingSoon}
                sections={sections.filter(
                  ({ id }) => id !== "inbox" && id !== "activity",
                )}
                variant="expanded"
              />
            ) : null}
            {activity}
          </div>
        </ModalSurface>
      ) : null}
    </div>
  );
}
