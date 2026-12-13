import type { ReactElement } from "react";
import type {
  LeftRailNavSection,
  RailBadges,
} from "@/components/chrome/left-rail-nav";
import type { SpaceRailGroup } from "@/lib/spaces/overview";
import type { SpaceDiscussionSummary } from "@/lib/spaces/types";
import type { SpaceClientProjectOption } from "@/lib/spaces/ui-helpers";
import type { RailwayProject } from "./project-rail";

import { getTranslations } from "next-intl/server";

import { ProjectRail } from "./project-rail";

import { LeftRailNav } from "@/components/chrome/left-rail-nav";
import { selectProductRailSections } from "@/components/chrome/left-rail-sections";

export async function ProductDesktopRail({
  projects,
  spaces = [],
  unboundDiscussions = [],
  archivedDiscussions = [],
  canCreateSpace = false,
  enrollableProjects = [],
  sections,
  badges,
}: {
  projects: readonly RailwayProject[];
  spaces?: readonly SpaceRailGroup[];
  unboundDiscussions?: readonly SpaceDiscussionSummary[];
  archivedDiscussions?: readonly SpaceDiscussionSummary[];
  canCreateSpace?: boolean;
  enrollableProjects?: readonly SpaceClientProjectOption[];
  sections: readonly LeftRailNavSection[];
  badges: RailBadges;
}): Promise<ReactElement> {
  const t = await getTranslations("nav");
  const priority = selectProductRailSections(sections);

  return (
    <aside className="sticky top-[64px] z-10 hidden h-[calc(100vh-64px-36px)] flex-col gap-3 self-start border-r border-line bg-paper pt-3 md:flex">
      {/* Keep LeftRailNav a direct child of the fixed-height flex column so its
          `max-h-[45%]` resolves against the rail height rather than an
          auto-height wrapper's own content height (which caps the nav at 45% of
          itself and forces a scrollbar for any item count). */}
      <LeftRailNav
        ariaLabel={t("sectionsLabel")}
        badges={badges}
        className="px-1"
        comingSoon={t("comingSoon")}
        sections={priority}
        variant="expanded"
      />
      <ProjectRail
        archivedDiscussions={archivedDiscussions}
        canCreateSpace={canCreateSpace}
        enrollableProjects={enrollableProjects}
        projects={projects}
        spaces={spaces}
        unboundDiscussions={unboundDiscussions}
      />
    </aside>
  );
}
