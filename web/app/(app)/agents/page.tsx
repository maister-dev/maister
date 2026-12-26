import type { Metadata } from "next";
import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";

import { PageHeader } from "@/components/ui/page-header";
import { AgentsPanel } from "@/components/settings/agents-panel";
import { getSessionUser } from "@/lib/authz";
import { loadPlatformAgentsCatalogView } from "@/lib/queries/platform-agents";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("agents");

  return { title: t("title") };
}

export default async function AgentsPage(): Promise<ReactElement> {
  const t = await getTranslations("agents");
  const user = await getSessionUser();
  const isAdmin = user?.role === "admin";
  const view = isAdmin ? await loadPlatformAgentsCatalogView() : null;

  return (
    <div className="w-full">
      <PageHeader className="mb-7" subtitle={t("sub")} title={t("title")} />

      <div className="rounded-[16px] border border-line bg-paper p-7 shadow-[0_1px_0_color-mix(in_oklab,var(--paper)_60%,transparent)_inset,0_12px_32px_-16px_rgba(0,0,0,0.12)]">
        {isAdmin && view ? (
          <AgentsPanel agents={view.agents} projects={view.projects} />
        ) : (
          <p className="text-[13.5px] leading-[1.55] text-mute">
            {t("forbidden")}
          </p>
        )}
      </div>
    </div>
  );
}
