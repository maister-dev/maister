"use client";

import type { ReactElement } from "react";

import { usePathname } from "next/navigation";

import { railSectionForPathname } from "@/components/chrome/left-rail-route";
import { Tabs } from "@/components/navigation/tabs";

/**
 * The Desk | Projects switch (ADR-172 D3, `screens/chrome/top-nav.md`).
 *
 * `/` carried two meanings before this milestone — "home" and "the portfolio".
 * The switch is the visible answer to which one a reader wants, and it reuses
 * `railSectionForPathname` rather than re-deriving "am I on the portfolio":
 * a second classifier is how the rail and the header start disagreeing.
 */
export interface HomeSwitchProps {
  label: string;
  deskLabel: string;
  projectsLabel: string;
}

export function HomeSwitch({
  deskLabel,
  label,
  projectsLabel,
}: HomeSwitchProps): ReactElement {
  const section = railSectionForPathname(usePathname());
  const activeKey =
    section === "home" ? "desk" : section === "projects" ? "projects" : "";

  return (
    // Hidden below `md`, where the mobile rail drawer already carries Home and
    // Projects: keeping it would push the header past the viewport and make the
    // PAGE scroll sideways, which `EDGE-NAV-02` forbids.
    <Tabs
      activeKey={activeKey}
      ariaLabel={label}
      className="hidden md:inline-flex"
      items={[
        {
          href: "/",
          key: "desk",
          label: deskLabel,
          prefetch: false,
          testId: "home-switch-desk",
        },
        {
          href: "/projects",
          key: "projects",
          label: projectsLabel,
          prefetch: false,
          testId: "home-switch-projects",
        },
      ]}
      mode="nav"
      size="md"
      testId="home-switch"
      tone="sans"
    />
  );
}
