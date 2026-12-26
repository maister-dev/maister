import type { Metadata } from "next";
import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";

import { PageHeader } from "@/components/ui/page-header";
import { McpServersPanel } from "@/components/settings/mcp-servers-panel";
import { requireGlobalRole } from "@/lib/authz";
import { listPlatformMcpServersWithUsage } from "@/lib/queries/platform-mcp-servers";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("mcps");

  return { title: t("title") };
}

export default async function McpsPage(): Promise<ReactElement> {
  await requireGlobalRole("admin");

  const [t, serversWithUsage] = await Promise.all([
    getTranslations("mcps"),
    listPlatformMcpServersWithUsage(),
  ]);

  return (
    <div className="w-full">
      <PageHeader
        className="mb-7"
        eyebrow={t("eyebrow")}
        subtitle={t("subtitle")}
        title={t("title")}
      />

      <div className="rounded-[16px] border border-line bg-paper p-7 shadow-[0_1px_0_color-mix(in_oklab,var(--paper)_60%,transparent)_inset,0_12px_32px_-16px_rgba(0,0,0,0.12)]">
        <McpServersPanel servers={serversWithUsage} />
      </div>
    </div>
  );
}
