import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { McpAgent, McpTransport } from "@/lib/mcp/mcp-form";

import { sql } from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import { platformMcpServers } from "@/lib/db/schema";

export interface PlatformMcpServerWithUsage {
  id: string;
  description: string | null;
  transport: McpTransport;
  command: string | null;
  args: string[];
  env: Record<string, string>;
  url: string | null;
  headers: Record<string, string>;
  bearerTokenEnv: string | null;
  supportedAgents: McpAgent[];
  trustStatus: string;
  readinessStatus: string;
  readinessReasons: string[];
  enabled: boolean;
  usedByCount: number;
}

export async function listPlatformMcpServersWithUsage(
  db: Db = getDb(),
): Promise<PlatformMcpServerWithUsage[]> {
  const [servers, usageResult] = await Promise.all([
    db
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
      .from(platformMcpServers),
    // ADR-129 (W-D): "used by N projects" — distinct projects materializing
    // each platform server (a projected capability_records row).
    db.execute<{ id: string; n: string }>(sql`
      SELECT capability_ref_id AS id, count(DISTINCT project_id)::text AS n
      FROM capability_records
      WHERE kind = 'mcp' AND source = 'platform' AND disabled_at IS NULL
      GROUP BY capability_ref_id
    `),
  ]);

  const usedBy = new Map(usageResult.rows.map((r) => [r.id, Number(r.n)]));

  return servers.map((server) => ({
    ...server,
    usedByCount: usedBy.get(server.id) ?? 0,
  }));
}
