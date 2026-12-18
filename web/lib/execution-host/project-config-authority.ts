import "server-only";
import type { Db } from "./db";
import type {
  ManagedConfigSnapshot,
  ManagedPushSnapshot,
} from "@/lib/project-config-persistence/types";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  projectHostOperations as ops,
  projectConfigPersistOperations as commits,
  projectConfigPushIntents as pushes,
  projects,
} from "@/lib/db/schema";
import { contentDigest, sha256 } from "@/lib/evaluations/digest";
import { assertAddressedScratchBaseVisible } from "@/lib/scratch-runs/project-git-visibility";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import {
  configDestinationDigest,
  readConfigCommit,
  readConfigPush,
} from "../../../runtime/execution-host-project-operation";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { GIT_OBJECT_ID } from "../../../runtime/wait-head";
import { conflict } from "./project-operation-authority";
import { requireAppliedProjectBinding } from "./project-binding-authority";
import { readActiveDeliveryLease } from "./enrollment/session-lease";

type Operation = typeof ops.$inferSelect;
type Snapshot = ManagedConfigSnapshot | ManagedPushSnapshot;
export function configAuthority(
  projectId: string,
  actorId: string,
  reviewId: string,
  snapshot: Snapshot,
) {
  return workspaceEvidenceDigest([
    "project-config.v1",
    projectId,
    actorId,
    reviewId,
    contentDigest(snapshot),
  ]);
}

async function configOwner(db: Db, row: Operation) {
  const {
    projectId,
    actorUserId: actorId,
    executionHostId: hostId,
    hostStoreId: storeId,
  } = row;
  if (
    !projectId ||
    !actorId ||
    !["config_commit", "config_push"].includes(row.purpose)
  )
    conflict();
  const command =
    row.purpose === "config_commit"
      ? readConfigCommit(row.requestPayload)
      : readConfigPush(row.requestPayload);
  if (
    command.hostId !== hostId ||
    command.storeId !== storeId ||
    command.operationId !== row.id ||
    command.projectId !== projectId ||
    command.checkoutGeneration !== row.checkoutGeneration ||
    command.requestDigest !== row.requestDigest ||
    command.deadline !== row.deadlineAt.toISOString() ||
    row.sourceRevision !== BigInt(command.sourceRevision) ||
    row.grantRevision !== BigInt(command.grantRevision)
  )
    conflict();
  if ("projection" in command) {
    const [owner] = await db
      .select()
      .from(commits)
      .where(
        and(eq(commits.hostOperationId, row.id), eq(commits.id, row.scopedKey)),
      )
      .for("share");
    const snapshot = owner?.snapshot;
    if (
      !owner ||
      snapshot?.version !== 3 ||
      owner.actorUserId !== actorId ||
      owner.projectId !== projectId ||
      owner.snapshotDigest !== contentDigest(snapshot) ||
      command.authorityDigest !==
        configAuthority(projectId, actorId, owner.id, snapshot) ||
      snapshot.hostId !== hostId ||
      snapshot.storeId !== storeId ||
      snapshot.grantRevision !== command.grantRevision ||
      snapshot.sourceRevision !== command.sourceRevision ||
      (snapshot.checkoutGeneration || 1) !== command.checkoutGeneration ||
      (snapshot.repository.indexDigest !== null &&
        snapshot.repository.indexDigest !== command.indexDigest) ||
      snapshot.repository.head !== command.expectedHead ||
      owner.state !== "preparing" ||
      command.projection.sha256 !== snapshot.proposedDigest ||
      command.projection.byteLength !== Buffer.byteLength(snapshot.proposed) ||
      sha256(snapshot.proposed) !== snapshot.proposedDigest ||
      command.configRevision !== Number(snapshot.exportRevision) + 1
    )
      conflict();
    return { command, snapshot };
  }
  const [owner] = await db
    .select()
    .from(pushes)
    .where(
      and(eq(pushes.hostOperationId, row.id), eq(pushes.id, row.scopedKey)),
    )
    .for("share");
  const snapshot = owner?.snapshot;
  if (
    !owner ||
    snapshot?.version !== 2 ||
    owner.actorUserId !== actorId ||
    owner.projectId !== projectId ||
    owner.snapshotDigest !== contentDigest(snapshot) ||
    snapshot.hostId !== hostId ||
    snapshot.storeId !== storeId ||
    snapshot.grantRevision !== command.grantRevision ||
    snapshot.sourceRevision !== command.sourceRevision ||
    snapshot.checkoutGeneration !== command.checkoutGeneration ||
    snapshot.operationId !== owner.operationId ||
    command.decisionId !== owner.id ||
    command.authorityDigest !==
      configAuthority(projectId, actorId, owner.id, snapshot) ||
    command.destinationDigest !== snapshot.destinationFingerprint ||
    command.ref !== snapshot.destination ||
    !["pending", "unknown"].includes(owner.state) ||
    command.commit !== snapshot.commitSha ||
    command.expectedRemote !== snapshot.remoteBase
  )
    conflict();
  return { command, snapshot };
}

/** Only the result of a completed effect can settle after its original actor loses access. */
export async function configSettlement(db: Db, row: Operation) {
  if (
    !row.completedAt ||
    row.appliedAt ||
    !row.receiptDigest ||
    !row.acceptedAt
  )
    conflict();
  const { command } = await configOwner(db, row);
  return command;
}

export async function activeConfig(db: Db, row: Operation) {
  const {
    projectId,
    actorUserId: actorId,
    executionHostId: hostId,
    hostStoreId: storeId,
  } = row;
  if (!projectId || !actorId) conflict();
  await assertTaskLaunchUserAuthority(db, projectId, actorId, [
    "editSettings",
    "readRepoFiles",
  ]);
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId))
    .for("share");
  const binding = await requireAppliedProjectBinding(db, hostId, projectId);
  await assertAddressedScratchBaseVisible({
    db,
    projectId,
    viewerUserId: null,
    baseBranch: binding.ref,
  });
  const lease = await readActiveDeliveryLease(db, hostId);
  const { command, snapshot } = await configOwner(db, row);
  if (
    !project ||
    project.archivedAt ||
    project.sourceKind !== "remote" ||
    !lease ||
    lease.storeId !== storeId ||
    command.grantRevision !== binding.revision ||
    command.sourceRevision !== binding.sourceRevision ||
    command.checkoutGeneration !== project.managedCheckoutGeneration
  )
    conflict();
  if (snapshot.version === 3) {
    if (
      "refs/heads/" + snapshot.repository.branch !== binding.ref ||
      (!row.acceptedAt &&
        row.state === "delivering" &&
        project.configExportRevision.toString() !== snapshot.exportRevision)
    )
      conflict();
    return { command, bytes: Buffer.from(snapshot.proposed) };
  }
  if (
    snapshot.destination !== binding.ref ||
    snapshot.destinationFingerprint !==
      configDestinationDigest(binding.locator, binding.ref)
  )
    conflict();
  return { command };
}

export async function verifyConfigResult(
  db: Db,
  row: Operation,
  bytes: Buffer,
  now: Date,
) {
  const request =
    row.purpose === "config_commit"
      ? readConfigCommit(row.requestPayload)
      : readConfigPush(row.requestPayload);
  const result = JSON.parse(
    new TextDecoder("utf8", { fatal: true }).decode(bytes),
  );
  const common = {
    operationId: z.literal(row.id),
    projectId: z.literal(request.projectId),
    checkoutGeneration: z.literal(request.checkoutGeneration),
    fence: z.literal(request.fence),
  };
  if ("projection" in request) {
    const [owner] = await db
      .select()
      .from(commits)
      .where(eq(commits.hostOperationId, row.id))
      .for("update");
    if (!owner || owner.snapshot.version !== 3 || owner.state !== "preparing")
      conflict();
    const parsed = z
      .strictObject({
        ...common,
        branch: z.literal("refs/heads/" + owner.snapshot.repository.branch),
        base: z.literal(request.expectedHead),
        configRevision: z.literal(request.configRevision),
        projectionDigest: z.literal(request.projection.sha256),
        indexDigest: z.string().regex(/^[a-f0-9]{64}$/u),
        commit: z.string().regex(GIT_OBJECT_ID),
      })
      .parse(result);
    if (parsed.commit === request.expectedHead) conflict();
    await db
      .update(commits)
      .set({ state: "prepared", preparedSha: parsed.commit, updatedAt: now })
      .where(eq(commits.id, owner.id));
    await db
      .update(commits)
      .set({ state: "publishing", updatedAt: now })
      .where(eq(commits.id, owner.id));
    await db
      .update(commits)
      .set({
        state: "committed",
        committedSha: parsed.commit,
        completedAt: now,
        updatedAt: now,
      })
      .where(eq(commits.id, owner.id));
  } else {
    z.strictObject({
      ...common,
      commit: z.literal(request.commit),
      branch: z.literal(request.ref),
      decisionId: z.literal(request.decisionId),
      observed: z.literal(request.commit),
    }).parse(result);
    const done = await db
      .update(pushes)
      .set({
        state: "succeeded",
        errorReason: null,
        completedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(pushes.hostOperationId, row.id),
          sql`${pushes.state} IN ('pending','unknown')`,
        ),
      )
      .returning({ id: pushes.id });
    if (done.length !== 1) conflict();
  }
}

export async function rejectConfig(db: Db, row: Operation, now: Date) {
  const cancelledCleanup =
    row.state === "cancelled"
      ? { cleanupState: "complete" as const, cleanupCheckedAt: now }
      : {};
  if (row.purpose === "config_commit")
    await db
      .update(commits)
      .set({
        state: "failed",
        completedAt: now,
        errorReason: "commit_failed",
        updatedAt: now,
        ...cancelledCleanup,
      })
      .where(eq(commits.hostOperationId, row.id));
  if (row.purpose === "config_push")
    await db
      .update(pushes)
      .set({
        state: "failed",
        completedAt: now,
        errorReason: "push_failed",
        updatedAt: now,
        ...cancelledCleanup,
      })
      .where(eq(pushes.hostOperationId, row.id));
}

export async function retireConfig(db: Db, row: Operation, now: Date) {
  const cleanup = {
    cleanupState: "complete" as const,
    cleanupCheckedAt: now,
    updatedAt: now,
  };
  if (row.purpose === "config_commit")
    await db
      .update(commits)
      .set(cleanup)
      .where(eq(commits.hostOperationId, row.id));
  if (row.purpose === "config_push")
    await db
      .update(pushes)
      .set(cleanup)
      .where(eq(pushes.hostOperationId, row.id));
}

/** Detach only expired, fully acknowledged or expired cancelled effects. The DB guard recomputes the digest. */
export async function compactConfigReceipts(db: Db): Promise<void> {
  for (const owner of [commits, pushes]) {
    await db.execute(sql`WITH settled AS (
      SELECT c.id, task_launch_admission_digest(jsonb_build_object(
        'operationId',op.id,'projectId',op.project_id,'hostId',op.execution_host_id,
        'storeId',op.host_store_id,'purpose',op.purpose,'generation',op.checkout_generation,
        'request',op.request_digest,'outcome',CASE WHEN op.state='cancelled' THEN 'cancelled' ELSE op.receipt_digest END)) AS digest
      FROM ${owner} c JOIN ${ops} op ON op.id=c.host_operation_id
      WHERE c.state IN ('committed','succeeded','failed','stale')
        AND c.expires_at<=statement_timestamp()
        AND (
          (c.cleanup_state='complete' AND op.applied_at IS NOT NULL AND op.retired_at IS NOT NULL AND op.receipt_digest IS NOT NULL)
          OR (op.state='cancelled' AND op.deadline_at<=statement_timestamp())
        )
      ORDER BY c.expires_at,c.id LIMIT 50 FOR UPDATE OF c SKIP LOCKED
    ) UPDATE ${owner} c SET host_operation_id=NULL, settled_operation_digest=s.digest,
        cleanup_state='complete', cleanup_checked_at=coalesce(c.cleanup_checked_at, statement_timestamp())
      FROM settled s WHERE c.id=s.id`);
  }
}
