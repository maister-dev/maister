import type { Metadata } from "next";
import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";
import Link from "next/link";

import { PageHeader } from "@/components/ui/page-header";
import { PackagesList } from "@/components/studio/packages-list";
import { requireActiveSession } from "@/lib/authz";
import { loadStudioPackages } from "@/lib/studio/load";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("studio");

  return { title: t("packagesTitle") };
}

export default async function StudioPackagesPage(): Promise<ReactElement> {
  const user = await requireActiveSession();
  const t = await getTranslations("studio");
  const groups = await loadStudioPackages(user.id, user.role);

  return (
    <div className="w-full">
      <PageHeader
        className="mb-7"
        eyebrow={
          <Link
            className="mb-4 inline-flex font-mono text-[11px] font-semibold uppercase tracking-[0.08em] text-mute hover:text-ink"
            href="/studio"
          >
            {t("backToStudio")}
          </Link>
        }
        subtitle={t("packagesSub")}
        title={t("packagesTitle")}
      />

      <PackagesList canManage={user.role !== "viewer"} groups={groups} />
    </div>
  );
}
