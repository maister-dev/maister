import "server-only";
import { requireMcpPackageTrust } from "./mcp-distribution-authority";
import type { Db } from "./db";
import type { ProbeTargetInput } from "@/lib/mcp/probe-service";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  projectMcpProbeDigest,
  readProjectMcpProbe,
} from "../../../runtime/execution-host-project-operation";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { probeRequiresIsolation } from "@/lib/acp-runners/isolation-settings";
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
import { captureOptionalProjectOperationIsolation } from "@/lib/execution-isolation/optional-capture";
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
export async function assertProjectMcpProbeSupported(
  db: Db,
  projectId: string,
  runnerId: string | null,
): Promise<void> {
  if (await probeRequiresIsolation({ projectId, runnerIds: runnerId ? [runnerId] : [] }, db))
    throw new MaisterError(
      "PRECONDITION",
      "Protected project MCP probes are not available",
      { details: { reason: "isolation_unavailable" } },
    );
}

type McpProbeOwner =
  | Readonly<{ kind: "user"; userId: string }>
  | Readonly<{ kind: "service"; serviceOwnerRef: string }>;

export type ReserveMcpProbeOptions = Readonly<{
  requiredTools?: readonly string[];
  runnerId?: string | null;
  serviceOwnerRef?: string;
}>;

async function material(
  db: Db,
  projectId: string,
  owner: McpProbeOwner,
  hostId: string,
  bindingId: string,
  operationId: string,
  deadline: string,
  options?: Readonly<{
    requiredTools?: readonly string[];
    runnerId?: string | null;
  }>,
) {
  if (owner.kind === "user") {
    await assertTaskLaunchUserAuthority(db, projectId, owner.userId, [
      "manageCatalog",
    ]);
  }
  const { project, runnerId: defaultRunnerId } = await projectProbeSettings(
    db,
    projectId,
  );
  const runnerId = options?.runnerId ?? defaultRunnerId;
  await assertProjectMcpProbeSupported(db, projectId, runnerId ?? null);
  if (
    !runnerId ||
    (owner.kind === "user" &&
      !project.executionHostAutoPlacement &&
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
      await requireMcpPackageTrust(db, projectId, record);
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
  const requiredTools = options?.requiredTools?.length
    ? [...new Set(options.requiredTools)].sort()
    : undefined;
  const serialized = requiredTools ? { ...server, requiredTools } : server;
  const bytes = Buffer.from(JSON.stringify(serialized));
  const projection = {
    objectId: operationId,
    byteLength: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  const ownerIdentity =
    owner.kind === "user" ? owner.userId : `service:${owner.serviceOwnerRef}`;
  const authorityDigest = workspaceEvidenceDigest([
    "mcp-authority.v1",
    scope,
    ownerIdentity,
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
    ...(requiredTools ? { requiredTools } : {}),
  };
  const command = readProjectMcpProbe({
    ...payload,
    requestDigest: projectMcpProbeDigest(payload),
  });
  return { command, bytes };
}

export async function activeMcpProbe(db: Db, row: Operation) {
  if (
    row.retiredAt !== null ||
    row.isolationDecision?.required === true ||
    (row.isolationCaptureVersion !== null) !== (row.isolationDecision !== null)
  )
    throw new MaisterError(
      "PRECONDITION",
      "Protected project MCP probes are not available",
      { details: { reason: "isolation_unavailable" } },
    );
  const claim = readProjectMcpProbe(row.requestPayload);
  const owner: McpProbeOwner | null = row.actorUserId
    ? { kind: "user", userId: row.actorUserId }
    : row.serviceOwnerRef
      ? { kind: "service", serviceOwnerRef: row.serviceOwnerRef }
      : null;
  if (
    !owner ||
    !row.projectId ||
    row.purpose !== "mcp_probe" ||
    row.hostStoreId !== claim.storeId ||
    row.id !== claim.operationId
  )
    refused();
  const current = await material(
    db,
    row.projectId,
    owner,
    row.executionHostId,
    claim.bindingId,
    row.id,
    row.deadlineAt.toISOString(),
    {
      requiredTools: claim.requiredTools,
      runnerId: claim.runnerId,
    },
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
  actorId: string | null,
  hostId: string,
  target: ProbeTargetInput,
  options?: ReserveMcpProbeOptions,
): Promise<string> {
  const owner: McpProbeOwner = options?.serviceOwnerRef
    ? { kind: "service", serviceOwnerRef: options.serviceOwnerRef }
    : actorId
      ? { kind: "user", userId: actorId }
      : refused();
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
    owner,
    hostId,
    bindingId,
    id,
    deadline.toISOString(),
    {
      requiredTools: options?.requiredTools,
      runnerId: options?.runnerId,
    },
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
  const isolationCapture = await captureOptionalProjectOperationIsolation(db, {
    projectId,
    purpose: "mcp_probe",
    runnerId: command.runnerId,
    authorityDigest: command.authorityDigest,
  });

  await db.insert(ops).values({
    id,
    projectId,
    actorUserId: owner.kind === "user" ? owner.userId : null,
    serviceOwnerRef:
      owner.kind === "service" ? owner.serviceOwnerRef : null,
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
    ...isolationCapture,
  });
  return id;
}
