import type { McpServerRow } from "@/components/settings/mcp-servers-panel";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Metadata } from "next";
import type { ReactElement } from "react";

import { sql } from "drizzle-orm";
import { getTranslations } from "next-intl/server";

import { PageHeader } from "@/components/ui/page-header";
import { McpServersPanel } from "@/components/settings/mcp-servers-panel";
import { requireGlobalRole } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { platformMcpServers } from "@/lib/db/schema";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("mcps");

  return { title: t("title") };
}

export default async function McpsPage(): Promise<ReactElement> {
  await requireGlobalRole("admin");

  const t = await getTranslations("mcps");
  const db = getDb() as unknown as NodePgDatabase<typeof schema>;
  const servers: McpServerRow[] = await db
    .select({
      id: platformMcpServers.id,
      transport: platformMcpServers.transport,
      command: platformMcpServers.command,
      args: platformMcpServers.args,
      description: platformMcpServers.description,
      env: platformMcpServers.env,
      url: platformMcpServers.url,
      headers: platformMcpServers.headers,
      bearerTokenEnv: platformMcpServers.bearerTokenEnv,
      supportedAgents: platformMcpServers.supportedAgents,
      trustStatus: platformMcpServers.trustStatus,
      readinessStatus: platformMcpServers.readinessStatus,
      // ADR-179 (D19): a presence check whose reason is invisible is not
      // actionable — the panel renders these as the status chip's tooltip.
      readinessReasons: platformMcpServers.readinessReasons,
      enabled: platformMcpServers.enabled,
    })
    .from(platformMcpServers);

  // ADR-129 (W-D): "used by N projects" — distinct projects materializing each
  // platform server (a projected capability_records row).
  const usedByRows = (
    await db.execute(sql`
      SELECT capability_ref_id AS id, count(DISTINCT project_id)::text AS n
      FROM capability_records
      WHERE kind = 'mcp' AND source = 'platform' AND disabled_at IS NULL
      GROUP BY capability_ref_id
    `)
  ).rows as Array<{ id: string; n: string }>;
  const usedBy = new Map(usedByRows.map((r) => [r.id, Number(r.n)]));
  const serversWithUsage = servers.map((s) => ({
    ...s,
    usedByCount: usedBy.get(s.id) ?? 0,
  }));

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
