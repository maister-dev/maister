import type { ReactElement } from "react";
import type {
  LeftRailNavSection,
  RailBadges,
} from "@/components/chrome/left-rail-nav";
import type { RailwayProject } from "./project-rail";

import { getTranslations } from "next-intl/server";

import { ProjectRail } from "./project-rail";

import { LeftRailNav } from "@/components/chrome/left-rail-nav";

export async function ProductDesktopRail({
  projects,
  sections,
  badges,
}: {
  projects: readonly RailwayProject[];
  sections: readonly LeftRailNavSection[];
  badges: RailBadges;
}): Promise<ReactElement> {
  const t = await getTranslations("nav");
  const product = await getTranslations("productWorkspace");
  const priority = sections.filter(
    ({ id }) => id === "inbox" || id === "activity",
  );
  const other = sections.filter(
    ({ id }) => id !== "inbox" && id !== "activity",
  );

  return (
    <aside className="hidden border-r border-line bg-paper pt-3 md:block">
      <LeftRailNav
        ariaLabel={t("sectionsLabel")}
        badges={badges}
        comingSoon={t("comingSoon")}
        sections={priority}
        variant="expanded"
      />
      <ProjectRail projects={projects} />
      <LeftRailNav
        ariaLabel={product("otherSections")}
        badges={badges}
        comingSoon={t("comingSoon")}
        sections={other}
        variant="expanded"
      />
    </aside>
  );
}
