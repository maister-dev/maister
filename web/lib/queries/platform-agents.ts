import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { isNull } from "drizzle-orm";

import { agentDefinitionArtifactPath } from "@/lib/agents/definition";
import { getDb } from "@/lib/db/client";
import { agents, projects } from "@/lib/db/schema";

export type PlatformAgentSummaryDto = {
  id: string;
  packageName: string;
  versionLabel: string;
  origin: "git" | "authored";
  name: string;
  description: string;
  runnerId: string | null;
  workspace: string;
  mode: string;
  triggers: string[];
  riskTier: string;
  definitionPath: string;
  enabled: boolean;
  quarantinedAt: string | null;
  quarantineReason: string | null;
};

export type ActiveProjectSummaryDto = {
  id: string;
  slug: string;
  name: string;
};

export type PlatformAgentsCatalogView = {
  agents: PlatformAgentSummaryDto[];
  projects: ActiveProjectSummaryDto[];
};

export async function loadPlatformAgentsCatalogView(
  db: Db = getDb(),
): Promise<PlatformAgentsCatalogView> {
  const [agentRows, projectRows] = await Promise.all([
    db
      .select({
        id: agents.id,
        packageName: agents.packageName,
        versionLabel: agents.versionLabel,
        origin: agents.origin,
        name: agents.name,
        description: agents.description,
        runnerId: agents.runnerId,
        workspace: agents.workspace,
        mode: agents.mode,
        triggers: agents.triggers,
        riskTier: agents.riskTier,
        enabled: agents.enabled,
        quarantinedAt: agents.quarantinedAt,
        quarantineReason: agents.quarantineReason,
      })
      .from(agents),
    db
      .select({
        id: projects.id,
        slug: projects.slug,
        name: projects.name,
      })
      .from(projects)
      .where(isNull(projects.archivedAt)),
  ]);

  return {
    // M34: explicit DTO projection — serialized dates, no raw rows.
    agents: agentRows.map((row) => ({
      id: row.id,
      packageName: row.packageName,
      versionLabel: row.versionLabel,
      origin: row.origin,
      name: row.name,
      description: row.description,
      runnerId: row.runnerId ?? null,
      workspace: row.workspace,
      mode: row.mode,
      triggers: row.triggers,
      riskTier: row.riskTier,
      definitionPath: agentDefinitionArtifactPath(row.id),
      enabled: row.enabled,
      quarantinedAt: row.quarantinedAt
        ? new Date(row.quarantinedAt).toISOString()
        : null,
      quarantineReason: row.quarantineReason ?? null,
    })),
    projects: projectRows,
  };
}
