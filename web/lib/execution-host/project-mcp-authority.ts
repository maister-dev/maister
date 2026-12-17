import "server-only";
import type { Db } from "./db";
import type { ProbeTargetInput } from "@/lib/mcp/probe-service";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  projectMcpProbeDigest,
  readProjectMcpProbe,
} from "../../../runtime/execution-host-project-operation";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { getAdapterSupportById } from "@/lib/acp-runners/adapter-support";
import {
  connectorCapabilities,
  workloadVariants,
} from "../../../runtime/execution-host-profile";
import {
  platformMcpServers,
  projectHostOperations as ops,
  projectMcpBindings as bindings,
  capabilityRecords,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { applyMcpOverlays } from "@/lib/mcp/materialization-gate";
import { resolveBindTarget } from "@/lib/mcp/binding-service";
import { resolveProbeTarget } from "@/lib/mcp/probe-service";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import {
  currentRunnerProbe,
  requireRunnerApproval,
} from "./project-runner-probes";
import { projectProbeSettings } from "./project-mcp-placement";
import { databaseNow } from "./enrollment/invitations";

type Operation = typeof ops.$inferSelect;
function refused(): never {
  throw new MaisterError(
    "PRECONDITION",
    "MCP probe requires a current authorized binding and compatible runner on the selected host",
    { details: { reason: "project_binding_required" } },
  );
}
async function material(
  db: Db,
  projectId: string,
  actorId: string,
  hostId: string,
  bindingId: string,
  operationId: string,
  deadline: string,
) {
  await assertTaskLaunchUserAuthority(db, projectId, actorId, [
    "manageCatalog",
  ]);
  const { project, runnerId } = await projectProbeSettings(db, projectId);
  if (
    !runnerId ||
    (!project.executionHostAutoPlacement &&
      project.defaultExecutionHostId !== hostId)
  )
    refused();
  const { lease, runner, scope } = await currentRunnerProbe(
    db,
    hostId,
    projectId,
    runnerId,
  );
  await requireRunnerApproval(db, scope);
  if (
    ![
      "probeProjectMcp",
      connectorCapabilities.slots,
      "getProjectOperationReceipt",
      "settleProjectOperation",
      "retireProjectOperation",
      "transferProjectWindow",
      workloadVariants.transferProjectWindow.token,
    ].every((name) => lease.effectiveOperations.includes(name))
  )
    refused();
  const [binding] = await db
    .select()
    .from(bindings)
    .where(
      and(
        eq(bindings.projectId, projectId),
        eq(bindings.id, bindingId),
        eq(bindings.enabled, true),
      ),
    )
    .for("share");
  if (!binding) refused();
  const { refId, targetKind, targetId, configOverlay } = binding;
  if (targetKind === "platform") {
    const [server] = await db
      .select({ agents: platformMcpServers.supportedAgents })
      .from(platformMcpServers)
      .where(eq(platformMcpServers.id, targetId))
      .for("share");
    if (!server?.agents.includes(runner.adapter)) refused();
  } else {
    const [record] = await db
      .select()
      .from(capabilityRecords)
      .where(
        and(
          eq(capabilityRecords.id, targetId),
          eq(capabilityRecords.projectId, projectId),
          eq(capabilityRecords.selectable, true),
          isNull(capabilityRecords.disabledAt),
        ),
      )
      .for("share");
    if (
      !record ||
      !(Array.isArray(record.agents)
        ? record.agents.includes(runner.adapter)
        : record.agents[runner.adapter] !== undefined)
    )
      refused();
    if (targetKind === "package") {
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
  }
  const target = await resolveBindTarget(db, projectId, targetKind, targetId);
  if (!target?.bindableAsExecutable) refused();
  const { request } = await resolveProbeTarget(
    projectId,
    { targetKind, targetId },
    db,
  );
  if (
    !getAdapterSupportById(runner.adapter)?.mcpTransports.includes(
      request.transport,
    )
  )
    refused();
  const [{ name, ...server }] = applyMcpOverlays(
    [{ name: refId, ...request }],
    new Map([[refId, configOverlay]]),
  );
  const bytes = Buffer.from(JSON.stringify(server));
  const projection = {
    objectId: operationId,
    byteLength: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  const authorityDigest = workspaceEvidenceDigest([
    "mcp-authority.v1",
    scope,
    actorId,
    name,
    bindingId,
    targetKind,
    targetId,
    binding.updatedAt.toISOString(),
    project.executionHostPreferenceRevision.toString(),
    projection.sha256,
  ]);
  const payload = {
    ...scope,
    operationId,
    deadline,
    authorityDigest,
    bindingId,
    serverId: targetId,
    transport: request.transport,
    projection,
  };
  const command = readProjectMcpProbe({
    ...payload,
    requestDigest: projectMcpProbeDigest(payload),
  });
  return { command, bytes };
}

export async function activeMcpProbe(db: Db, row: Operation) {
  const claim = readProjectMcpProbe(row.requestPayload);
  if (
    !row.actorUserId ||
    !row.projectId ||
    row.purpose !== "mcp_probe" ||
    row.hostStoreId !== claim.storeId ||
    row.id !== claim.operationId
  )
    refused();
  const current = await material(
    db,
    row.projectId,
    row.actorUserId,
    row.executionHostId,
    claim.bindingId,
    row.id,
    row.deadlineAt.toISOString(),
  );
  if (
    current.command.requestDigest !== row.requestDigest ||
    claim.requestDigest !== row.requestDigest
  )
    refused();
  return current;
}
export async function reserveMcpProbe(
  db: Db,
  projectId: string,
  actorId: string,
  hostId: string,
  target: ProbeTargetInput,
): Promise<string> {
  const matches = await db
    .select({ id: bindings.id })
    .from(bindings)
    .where(
      and(
        eq(bindings.projectId, projectId),
        eq(bindings.enabled, true),
        "refId" in target
          ? eq(bindings.refId, target.refId)
          : and(
              eq(bindings.targetKind, target.targetKind),
              eq(bindings.targetId, target.targetId),
            ),
      ),
    )
    .limit(2)
    .for("share");
  if (matches.length !== 1) refused();
  const [{ id: bindingId }] = matches;
  await db.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${"mcp-probe:" + projectId + ":" + bindingId},0))`,
  );
  const now = await databaseNow(db),
    id = randomUUID(),
    deadline = new Date(now.getTime() + 120000);
  const { command } = await material(
    db,
    projectId,
    actorId,
    hostId,
    bindingId,
    id,
    deadline.toISOString(),
  );
  const [prior] = await db
    .select()
    .from(ops)
    .where(
      and(
        eq(ops.projectId, projectId),
        eq(ops.purpose, "mcp_probe"),
        sql`${ops.requestPayload}->>'bindingId'=${bindingId} AND ${ops.state} NOT IN ('succeeded','failed','cancelled')`,
      ),
    )
    .for("update");
  if (prior) {
    if (prior.requestPayload.authorityDigest !== command.authorityDigest)
      refused();
    return prior.id;
  }
  await db
    .insert(ops)
    .values({
      id,
      projectId,
      actorUserId: actorId,
      purpose: "mcp_probe",
      scopedKey: id,
      executionHostId: hostId,
      hostStoreId: command.storeId,
      sourceRevision: BigInt(command.sourceRevision),
      grantRevision: BigInt(command.grantRevision),
      requestPayload: command,
      requestDigest: command.requestDigest,
      state: "queued",
      maxAttempts: 3,
      nextAttemptAt: now,
      deadlineAt: deadline,
    });
  return id;
}
