import type { Metadata } from "next";
import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";

import { PageHeader } from "@/components/ui/page-header";
import { OverviewCards } from "@/components/studio/overview-cards";
import { requireSession } from "@/lib/authz";
import { loadStudioOverview } from "@/lib/studio/load";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("studio");

  return { title: t("title") };
}

export default async function StudioOverviewPage(): Promise<ReactElement> {
  const user = await requireSession();
  const t = await getTranslations("studio");
  const isAdmin = user.role === "admin";
  const overview = await loadStudioOverview(user.id, user.role);

  return (
    <div className="w-full">
      <PageHeader
        className="mb-7"
        eyebrow={
          <div className="mb-2.5 inline-flex items-center gap-2 font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-mute before:h-px before:w-[18px] before:bg-amber before:content-['']">
            {t("eyebrow")}
          </div>
        }
        subtitle={t("subtitle")}
        title={t("title")}
      />

      <OverviewCards
        groups={overview.groups}
        isAdmin={isAdmin}
        localSummary={overview.localSummary}
        recentLocalPackages={overview.recentLocalPackages}
        sourceSummary={overview.sourceSummary}
      />
    </div>
  );
}
