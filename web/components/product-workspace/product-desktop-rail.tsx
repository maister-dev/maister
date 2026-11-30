import type { ReactElement } from "react";
import type {
  LeftRailNavSection,
  RailBadges,
} from "@/components/chrome/left-rail-nav";
import type { RailwayProject } from "./project-rail";

import { getTranslations } from "next-intl/server";

import { ProjectRail } from "./project-rail";

import { LeftRailNav } from "@/components/chrome/left-rail-nav";
import { selectProductRailSections } from "@/components/chrome/left-rail-sections";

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
  const priority = selectProductRailSections(sections);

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
    </aside>
  );
}
