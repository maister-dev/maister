import "server-only";

import { assertNoUnqualifiedCompanionEffect } from "@/lib/execution-isolation/preflight";

import type { Db } from "./db";
import type { ProjectSetup } from "../../../runtime/execution-host-project-operation";
import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";
import {
  readProjectSetup,
  setupMaterialKey,
  setupResourceKey,
  setupOperationDigest,
} from "../../../runtime/execution-host-project-operation";
import {
  dependencySetupOperations,
  requiresDependencySetup,
} from "./project-setup-demand";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { WORKSPACE_FLOW_ASSET_DIRECTORY } from "../../../runtime/workspace-input-policy";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import {
  capabilityImports,
  projectHostOperations as ops,
  projectDependencySetupReceipts as receipts,
  runSessions,
  platformAcpRunners,
  runs,
  workspaces,
  workspaceInputCaptures,
  executionAssignments,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { readActiveDeliveryLease } from "./enrollment/session-lease";
import { assertProjectLaunchFirstEffect } from "./project-placement";
import { databaseNow } from "./enrollment/invitations";
import { requireAppliedProjectBinding } from "./project-binding-authority";
import { captureWorkspaceFlowAssets } from "./workspace-input-capture";
import { assertWorkspaceRunAuthority } from "./workspace-input-authority";

const log = pino({ name: "project-setup-authority" });
type Operation = typeof ops.$inferSelect;

function capturedDirectoryContentDigest(
  files: readonly { path: string; bytes: Uint8Array }[],
): string {
  const prefix = WORKSPACE_FLOW_ASSET_DIRECTORY + "/";
  const entries = files
    .map((file) => ({
      relativePath: file.path.slice(prefix.length),
      content: Buffer.from(file.bytes).toString("base64"),
    }))
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  const hash = createHash("sha256");
  for (const entry of entries) {
    hash.update("file");
    hash.update("\0");
    hash.update(entry.relativePath);
    hash.update("\0");
    hash.update(entry.content);
    hash.update("\0");
  }
  return hash.digest("hex");
}

function unavailable(): never {
  throw new MaisterError(
    "PRECONDITION",
    "Host setup does not match the active project dependency",
    { details: { reason: "host_setup_unverified" } },
  );
}

async function setupCandidate(
  db: Db,
  runId: string,
  hostId: string,
  memberId: string,
  operationId: string,
  deadline: string,
) {
  const {
    rows: [owner],
  } = await db.execute<{
    project_id: string;
    member_ref: string;
    install_id: string;
    generation: number;
    revision: string;
    installed_path: string;
    witness: string;
    manifest_digest: string;
    approval_digest: string;
  }>(sql`SELECT c.project_id,c.capability_ref_id AS member_ref,COALESCE(c.package_install_id,c.id) AS install_id,
      c.resolved_revision AS revision,c.installed_path,c.manifest->>'contentWitness' AS witness,c.manifest_digest,
      d.generation,encode(sha256(convert_to(jsonb_build_array(d.id,d.desired,d.effective_revision,c.trust_status,
        c.updated_at,i.trust_status,i.resolved_revision)::text,'UTF8')),'hex') AS approval_digest
    FROM runs r JOIN capability_imports c ON c.project_id=r.project_id
    LEFT JOIN package_installs i ON i.id=c.package_install_id
    LEFT JOIN project_package_attachments a ON a.package_install_id=i.id AND a.project_id=c.project_id
    JOIN project_dependency_declarations d ON d.project_id=c.project_id AND d.generation=d.effective_generation AND
      ((c.package_install_id IS NULL AND d.kind='capability_import' AND d.logical_id=c.capability_ref_id AND d.effective_revision=c.resolved_revision)
       OR (d.kind='package' AND d.effective_attachment_id=a.id AND d.effective_revision=i.resolved_revision
        AND i.trust_status IN ('trusted','trusted_by_policy') AND i.package_status='Installed'))
    WHERE r.id=${runId} AND r.status='Pending' AND c.id=${memberId} AND c.trust_status IN ('trusted','trusted_by_policy')
      AND c.package_status='Installed' AND c.setup_status IN ('pending','done')
    FOR SHARE OF c,d`);
  if (!owner?.witness) unavailable();
  const projectId = owner.project_id;
  const binding = await requireAppliedProjectBinding(db, hostId, projectId);
  const lease = await readActiveDeliveryLease(db, hostId);
  if (
    !lease ||
    !dependencySetupOperations.every((op) =>
      lease.effectiveOperations.includes(op),
    )
  )
    unavailable();
  const runners = await db
    .select({ runner: platformAcpRunners })
    .from(runSessions)
    .innerJoin(
      platformAcpRunners,
      eq(platformAcpRunners.id, runSessions.runnerId),
    )
    .where(eq(runSessions.runId, runId))
    .orderBy(asc(runSessions.sessionName));
  if (runners.some(({ runner }) => !runner.enabled)) unavailable();
  const runnerDigest = workspaceEvidenceDigest(
    runners.map(({ runner }) => [runner.id, projectRunnerRevision(runner)]),
  );
  const files = await captureWorkspaceFlowAssets(owner.installed_path);
  const script = files.find(
    (f) => f.path === WORKSPACE_FLOW_ASSET_DIRECTORY + "/setup.sh",
  );
  if (!script || owner.witness !== capturedDirectoryContentDigest(files))
    unavailable();
  const bytes = Buffer.from(
    JSON.stringify(
      files
        .map((file) => ({
          path: file.path.slice(WORKSPACE_FLOW_ASSET_DIRECTORY.length + 1),
          bytes: Buffer.from(file.bytes).toString("base64"),
          executable: file.executable === true,
        }))
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    ),
  );
  const scope = {
    projectId,
    hostId,
    operationId,
    storeId: lease.storeId,
    deadline,
    grantRevision: binding.revision,
    sourceRevision: binding.sourceRevision,
    authorityDigest: workspaceEvidenceDigest([
      "approved-capability-setup.v1",
      binding.digest,
      owner.revision,
      owner.manifest_digest,
      owner.witness,
      owner.approval_digest,
    ]),
    memberId,
    memberRef: owner.member_ref,
    packageId: owner.install_id,
    runnerDigest,
    installGeneration: owner.generation,
    trustRevision: owner.generation,
    physicalKey: setupResourceKey(projectId, owner.member_ref),
    scriptDigest: createHash("sha256").update(script.bytes).digest("hex"),
    projection: {
      objectId: operationId,
      byteLength: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
  };
  const request = { ...scope, materialKey: setupMaterialKey(scope) };
  const command = readProjectSetup({
    ...request,
    requestDigest: setupOperationDigest(request),
  });
  return { command, bytes };
}

export async function reserveDependencySetups(
  db: Db,
  runId: string,
  hostId: string,
  workspaceId: string,
): Promise<string[]> {
  const members = await db
    .select({ id: capabilityImports.id })
    .from(capabilityImports)
    .innerJoin(runs, eq(runs.projectId, capabilityImports.projectId))
    .where(and(eq(runs.id, runId), requiresDependencySetup()))
    .orderBy(asc(capabilityImports.capabilityRefId));
  const keys: string[] = [];
  if (members.length > 0) await assertNoUnqualifiedCompanionEffect(db, runId, "dependency_setup");
  for (const { id } of members) {
    const now = await databaseNow(db);
    const deadline = new Date(now.getTime() + 300000);
    const { command } = await setupCandidate(
      db,
      runId,
      hostId,
      id,
      randomUUID(),
      deadline.toISOString(),
    );
    const {
      materialKey,
      physicalKey,
      storeId,
      operationId,
      projectId,
      installGeneration,
    } = command;
    const fields = {
      projectId,
      hostId,
      storeId,
      memberId: id,
      installGeneration,
      physicalKey,
      materialKey,
    };
    await db.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${physicalKey},0))`,
    );
    const history = await db
      .select({ receipt: receipts, state: ops.state })
      .from(receipts)
      .innerJoin(ops, eq(ops.id, receipts.hostOperationId))
      .where(
        and(
          eq(receipts.executionHostId, hostId),
          eq(receipts.physicalKey, physicalKey),
        ),
      )
      .for("update", { of: receipts });
    if (
      history.some(
        ({ receipt }) =>
          receipt.hostStoreId !== storeId && receipt.status === "running",
      )
    )
      unavailable();
    keys.push(materialKey);
    const sameMaterial = history.find(
      ({ receipt }) =>
        receipt.hostStoreId === storeId && receipt.materialKey === materialKey,
    );
    if (
      sameMaterial &&
      sameMaterial.receipt.status !== "failed" &&
      !["cancelled", "failed"].includes(sameMaterial.state)
    ) {
      log.info(
        { ...fields, status: sameMaterial.receipt.status },
        "retained dependency setup owner",
      );
      continue;
    }
    const sameStore = history.filter(
      ({ receipt }) => receipt.hostStoreId === storeId,
    );
    if (
      sameStore.some(
        ({ receipt, state }) =>
          receipt.status === "running" ||
          !["succeeded", "failed", "cancelled"].includes(state),
      )
    )
      unavailable();
    for (const prior of sameStore) {
      if (prior.receipt.status === "succeeded") {
        // Keep a succeeded receipt while any unremoved workspace still references
        // it so another Run with a different runnerDigest cannot flip
        // workspace_dependency_setup_pending back to TRUE.
        const [referenced] = await db
          .select({ id: workspaces.id })
          .from(workspaces)
          .innerJoin(
            workspaceInputCaptures,
            eq(workspaceInputCaptures.workspaceId, workspaces.id),
          )
          .where(
            and(
              isNull(workspaces.removedAt),
              sql`${prior.receipt.materialKey}=ANY(${workspaceInputCaptures.dependencySetupKeys})`,
            ),
          )
          .limit(1);
        if (referenced) continue;
      }
      await db
        .delete(receipts)
        .where(eq(receipts.materialKey, prior.receipt.materialKey));
    }
    await db.insert(ops).values({
      id: operationId,
      projectId,
      executionHostId: hostId,
      hostStoreId: storeId,
      scopedKey: operationId,
      purpose: "dependency_setup",
      serviceOwnerRef: workspaceId,
      sourceRevision: BigInt(command.sourceRevision),
      grantRevision: BigInt(command.grantRevision),
      requestDigest: command.requestDigest,
      requestPayload: command,
      state: "queued",
      maxAttempts: 3,
      nextAttemptAt: now,
      deadlineAt: deadline,
    });
    await db.insert(receipts).values({
      materialKey,
      physicalKey,
      executionHostId: hostId,
      hostStoreId: storeId,
      hostOperationId: operationId,
      installGeneration,
      scriptDigest: command.scriptDigest,
      contentWitness: command.projection.sha256,
      status: "running",
      claimToken: operationId,
    });
    log.info(
      { ...fields, operationId },
      "reserved dependency setup on selected host",
    );
  }
  return keys;
}

export async function activeSetup(
  db: Db,
  row: Operation,
): Promise<{ command: ProjectSetup; bytes: Buffer }> {
  const request = readProjectSetup(row.requestPayload);
  if (
    !row.serviceOwnerRef ||
    row.purpose !== "dependency_setup" ||
    request.projectId !== row.projectId ||
    request.storeId !== row.hostStoreId ||
    request.hostId !== row.executionHostId ||
    row.id !== request.operationId ||
    request.requestDigest !== row.requestDigest
  )
    unavailable();
  const owners = await db
    .select({ runId: workspaces.runId, workspaceId: workspaces.id })
    .from(workspaces)
    .innerJoin(runs, eq(runs.id, workspaces.runId))
    .innerJoin(
      workspaceInputCaptures,
      eq(workspaceInputCaptures.workspaceId, workspaces.id),
    )
    .innerJoin(
      executionAssignments,
      eq(executionAssignments.id, workspaces.preparationAssignmentId),
    )
    .innerJoin(receipts, eq(receipts.hostOperationId, row.id))
    .where(
      and(
        eq(workspaces.executionHostId, row.executionHostId),
        eq(runs.projectId, request.projectId),
        eq(runs.status, "Pending"),
        eq(receipts.materialKey, request.materialKey),
        eq(receipts.status, "running"),
        sql`${request.materialKey}=ANY(${workspaceInputCaptures.dependencySetupKeys})`,
        isNull(workspaces.removedAt),
        isNull(executionAssignments.addressedStopRequestedAt),
        eq(executionAssignments.state, "active"),
      ),
    )
    .orderBy(
      sql`${workspaces.id} = ${row.serviceOwnerRef} DESC`,
      asc(workspaces.createdAt),
      asc(workspaces.id),
    );
  if (!owners.length) unavailable();
  for (const owner of owners)
    await assertNoUnqualifiedCompanionEffect(db, owner.runId, "dependency_setup");
  let lastError: unknown;
  for (const owner of owners) {
    try {
      await assertProjectLaunchFirstEffect(db, owner.runId, row.executionHostId);
      await assertWorkspaceRunAuthority(db, owner.runId);
      const candidate = await setupCandidate(
        db,
        owner.runId,
        row.executionHostId,
        request.memberId,
        row.id,
        request.deadline,
      );
      if (candidate.command.requestDigest === row.requestDigest)
        return candidate;
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError) throw lastError;
  unavailable();
}

export async function settleDependencySetup(
  db: Db,
  row: Operation,
  status: "succeeded" | "failed",
  now: Date,
): Promise<void> {
  const command = readProjectSetup(row.requestPayload);
  const [result] = await db
    .update(receipts)
    .set({ status, updatedAt: now })
    .where(
      and(
        eq(receipts.hostOperationId, row.id),
        eq(receipts.materialKey, command.materialKey),
        eq(receipts.status, "running"),
        eq(receipts.executionHostId, row.executionHostId),
        eq(receipts.hostStoreId, row.hostStoreId),
      ),
    )
    .returning({ id: receipts.materialKey });
  if (!result) unavailable();
  log.info(
    {
      projectId: row.projectId,
      operationId: row.id,
      hostId: row.executionHostId,
      status,
    },
    "settled dependency setup",
  );
}
