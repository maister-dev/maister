import "server-only";
import type { Db } from "./db";
import type { McpPreparationRequest } from "../../../runtime/mcp-distribution";
import type { AgentMcpServer } from "@/lib/capabilities/agent-map";
import type { ExecutionCommand } from "@/lib/db/schema";
import { and, eq, isNull, sql } from "drizzle-orm";
import { canonicalCommandJson } from "../../../runtime/command-json";
import { isMcpPreparationRequest } from "../../../runtime/mcp-distribution";
import { mcpTransportFromMaterial } from "@/lib/capabilities/agent-map";
import {
  capabilityRecords as records,
  projectMcpBindings as bindings,
  executionCommands as commands,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { applyMcpOverlays } from "@/lib/mcp/materialization-gate";

function refused(): never {
  throw new MaisterError(
    "PRECONDITION",
    "The selected host requires the current approved MCP distribution and matching preparation receipt",
    { details: { reason: "mcp_distribution_untrusted" } },
  );
}

export async function requireMcpPackageTrust(
  db: Db,
  projectId: string,
  record: typeof records.$inferSelect,
): Promise<void> {
  const installId = record.material.packageInstallId;
  if (typeof installId !== "string" || !record.revision) refused();
  const proof = await db.execute(sql`SELECT 1 FROM package_installs i
       JOIN project_package_attachments a ON a.package_install_id=i.id AND a.project_id=${projectId}
       JOIN project_dependency_declarations d ON d.project_id=a.project_id AND d.kind='package'
         AND d.effective_attachment_id=a.id AND d.generation=d.effective_generation AND d.effective_revision=i.resolved_revision
       WHERE i.id=${installId} AND i.resolved_revision=${record.revision} AND i.package_status='Installed'
         AND i.trust_status IN ('trusted','trusted_by_policy') FOR SHARE OF i,a,d`);
  if (!proof.rows.length) refused();
}

/** Re-read the selected release and overlay whenever the gateway reconstructs a private command. */
export async function approvedDistribution(
  db: Db,
  projectId: string,
  input: unknown,
): Promise<AgentMcpServer> {
  if (!isMcpPreparationRequest(input)) refused();
  const { refId, ...distribution } = input;
  const [binding] = await db
    .select()
    .from(bindings)
    .where(and(eq(bindings.projectId, projectId), eq(bindings.refId, refId)))
    .for("share");
  if (binding && (!binding.enabled || binding.targetKind !== "package"))
    refused();
  const [record] = await db
    .select()
    .from(records)
    .where(
      and(
        eq(records.projectId, projectId),
        eq(records.kind, "mcp"),
        eq(records.source, "flow-package"),
        binding
          ? eq(records.id, binding.targetId)
          : eq(records.capabilityRefId, refId),
        eq(records.selectable, true),
        isNull(records.disabledAt),
      ),
    )
    .for("share");
  if (!record) refused();
  await requireMcpPackageTrust(db, projectId, record);
  const material = mcpTransportFromMaterial(refId, record.material);
  if (
    !material.distribution ||
    canonicalCommandJson(distribution) !==
      canonicalCommandJson(material.distribution)
  )
    refused();
  const server = { name: refId, ...material };
  return binding
    ? applyMcpOverlays([server], new Map([[refId, binding.configOverlay]]))[0]
    : server;
}

export async function requirePreparedDistributions(
  db: Db,
  projectId: string,
  command: ExecutionCommand,
  hostKey: string,
  servers: readonly AgentMcpServer[],
): Promise<void> {
  for (const server of servers) {
    if (!server.distribution) continue;
    const request: McpPreparationRequest = {
      refId: server.name,
      ...server.distribution,
    };
    const approved = await approvedDistribution(db, projectId, request);
    if (canonicalCommandJson(approved) !== canonicalCommandJson(server))
      refused();
    const [receipt] = await db
      .select({ id: commands.id })
      .from(commands)
      .where(
        and(
          eq(commands.executionAssignmentId, command.executionAssignmentId),
          eq(commands.executionHostId, command.executionHostId),
          eq(commands.runId, command.runId),
          eq(commands.assignmentEpoch, command.assignmentEpoch),
          eq(commands.kind, "mcp.prepare"),
          eq(commands.state, "succeeded"),
          isNull(commands.targetSessionId),
          sql`${commands.payload}->>'refId'=${request.refId} AND ${commands.payload}->>'artifactDigest'=${request.artifactDigest}
     AND ${commands.result}->>'artifactDigest'=${request.artifactDigest} AND ${commands.result}->>'hostId'=${hostKey}`,
        ),
      )
      .limit(1);
    if (!receipt) refused();
  }
}
