import "server-only";

import type { Db, ExecutionDbTransaction } from "./db";
import type { RetainedCaptureClaim, WorkspaceAttachmentCapture } from "../../../runtime/workspace-change-preview";
import type { MediaPublication } from "./media-publication-evidence";

import { randomUUID } from "node:crypto";

import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";

import { WORKSPACE_CAPTURE_OBJECT_NAME, workspaceCaptureIdentity } from "../../../runtime/workspace-change-preview";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { requireAppliedProjectBinding } from "./project-binding-authority";
import { nextRetainedWorkspaceFence } from "./workspace-retained-operation";

import {
  executionAssignments, executionHostEnrollments, executionHostProjectGrants, executionHosts, executionRuntimeObjects,
  mediaPublications, retainedWorkspaceCaptures, runs, workspaces,
} from "@/lib/db/schema";
import { isRunKnowledgeUnavailable } from "@/lib/brain/knowledge-run-disclosure";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { authorizeRunMediaPublisher } from "@/lib/services/workspace-media";

type Capture = typeof retainedWorkspaceCaptures.$inferSelect;

function stale(): never {
  throw new MaisterError("CONFLICT", "Retained workspace capture no longer owns this publication", {
    details: { reason: "stale_witness" },
  });
}

async function lockSource(tx: ExecutionDbTransaction, publication: MediaPublication, userId: string) {
  const { sourceWitness: { visualEvidence: _visualEvidence, ...source }, runId } = publication;
  if (publication.sourceKind !== "workspace_capture" || publication.state !== "pending" ||
      publication.producerScope !== "user:" + userId || workspaceEvidenceDigest(source) !== publication.requestDigest ||
      typeof source.workspaceId !== "string") stale();
  const [row] = await tx.select({
    cancellation: runs.companyCancellationIntent,
    id: workspaces.id, hostId: executionHosts.id, hostKind: executionHosts.kind, projectId: workspaces.projectId,
    assignmentId: executionAssignments.id, epoch: executionAssignments.epoch, generation: workspaces.workspaceGeneration,
    handle: workspaces.executionWorkspaceId, fence: workspaces.retainedFence, base: workspaces.baseCommit,
    storeId: sql<string | null>`case when ${executionHosts.kind} = 'outbound' then ${executionHostEnrollments.storeId}
      else ${executionHosts.capabilities}->'capabilityEvidence'->>'storeId' end`,
  }).from(workspaces)
    .innerJoin(runs, and(eq(runs.id, workspaces.runId), eq(runs.projectId, workspaces.projectId)))
    .innerJoin(executionAssignments, and(
      eq(executionAssignments.id, runs.executionAssignmentId), eq(executionAssignments.runId, runs.id),
      eq(executionAssignments.executionHostId, workspaces.executionHostId),
      eq(executionAssignments.executionWorkspaceId, workspaces.executionWorkspaceId),
    ))
    .innerJoin(executionHosts, eq(executionHosts.id, workspaces.executionHostId))
    .leftJoin(executionHostEnrollments, eq(executionHostEnrollments.hostId, executionHosts.id))
    .where(and(
      eq(runs.id, runId), eq(workspaces.id, source.workspaceId),
      eq(workspaces.ownershipKind, "host_owned"), eq(executionAssignments.state, "released"),
      isNull(workspaces.removedAt), isNull(executionHosts.retiredAt),
      sql`${workspaces.promotionState} <> 'claiming' and ${workspaces.lifecycleOperationState} <> 'claiming'`,
    )).for("update", { of: workspaces });
  if (!row?.storeId || !row.handle || !row.generation || !row.projectId || row.generation !== source.workspaceGeneration ||
      row.base !== source.base || row.epoch !== source.assignmentEpoch || row.assignmentId !== source.assignmentId ||
      row.hostId !== source.executionHostId) stale();
  return { ...row, projectId: row.projectId, handle: row.handle, generation: row.generation, storeId: row.storeId };
}

async function requireLivePublisher(
  tx: ExecutionDbTransaction, owner: Awaited<ReturnType<typeof lockSource>>, runId: string, userId: string,
): Promise<void> {
  await authorizeRunMediaPublisher(tx, runId, userId);
  if (owner.cancellation !== null) stale();
  if (owner.hostKind === "outbound") await requireAppliedProjectBinding(tx, owner.hostId, owner.projectId);
}

/** Verify a fresh effect. An uncertain or expired allocation may only reconcile its original receipt. */
export async function requireRetainedCapture(
  tx: ExecutionDbTransaction, publication: MediaPublication, userId: string,
): Promise<Capture> {
  const claim = await loadRetainedCaptureDelivery(tx, publication, userId);
  if (claim.state !== "claimed") stale();
  return claim;
}

/** A worker can only replay or close the original receipt after dispatch expires. */
export async function loadRetainedCaptureDelivery(
  tx: ExecutionDbTransaction, publication: MediaPublication, userId: string,
): Promise<Capture> {
  const owner = await lockSource(tx, publication, userId);
  const [claim] = await tx.select({ capture: retainedWorkspaceCaptures }).from(retainedWorkspaceCaptures)
    .innerJoin(mediaPublications, eq(mediaPublications.id, retainedWorkspaceCaptures.publicationId))
    .innerJoin(executionRuntimeObjects, eq(executionRuntimeObjects.id, retainedWorkspaceCaptures.objectId))
    .where(and(
      eq(mediaPublications.id, publication.id), eq(mediaPublications.state, "pending"),
      eq(mediaPublications.requestDigest, publication.requestDigest),
      eq(mediaPublications.reservedObjectId, publication.reservedObjectId),
      eq(executionRuntimeObjects.state, "pending"),
      eq(retainedWorkspaceCaptures.commandId, publication.reservedObjectId),
      eq(retainedWorkspaceCaptures.actorUserId, userId),
      eq(retainedWorkspaceCaptures.hostStoreId, owner.storeId), eq(retainedWorkspaceCaptures.workspaceId, owner.id),
      eq(retainedWorkspaceCaptures.workspaceHandle, owner.handle), eq(retainedWorkspaceCaptures.fence, owner.fence),
      eq(retainedWorkspaceCaptures.requestDigest, publication.requestDigest),
      sql`(${retainedWorkspaceCaptures.state} = 'uncertain' OR
        (${retainedWorkspaceCaptures.state} = 'claimed' AND ${retainedWorkspaceCaptures.expiresAt} > clock_timestamp()))`,
    )).for("update", { of: retainedWorkspaceCaptures });
  if (!claim) stale();
  if (claim.capture.state === "claimed") await requireLivePublisher(tx, owner, publication.runId, userId);
  return claim.capture;
}

/** Reserve the object and its exclusive claim atomically with the publication intent. */
export async function reserveRetainedCapture(
  tx: ExecutionDbTransaction, publication: MediaPublication, userId: string,
): Promise<Capture> {
  // Serialize reservation with the same Run lock as assignment replacement.
  await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, publication.runId)).for("update");
  const owner = await lockSource(tx, publication, userId);
  await requireLivePublisher(tx, owner, publication.runId, userId);
  const [held] = await tx.select({ id: retainedWorkspaceCaptures.commandId }).from(retainedWorkspaceCaptures)
    .where(and(eq(retainedWorkspaceCaptures.executionHostId, owner.hostId),
      eq(retainedWorkspaceCaptures.workspaceHandle, owner.handle), isNull(retainedWorkspaceCaptures.settledAt)));
  if (held) stale();
  const fence = await nextRetainedWorkspaceFence(tx, owner.hostId, owner.handle);
  const { reservedObjectId: objectId, runId } = publication;
  await tx.insert(executionRuntimeObjects).values({
    id: objectId, runId, executionHostId: owner.hostId, executionAssignmentId: owner.assignmentId,
    assignmentEpoch: owner.epoch, kind: "diagnostic", logicalName: WORKSPACE_CAPTURE_OBJECT_NAME,
    mimeType: "application/octet-stream", generation: 1, retentionClass: "run", state: "pending",
  });
  const [claim] = await tx.insert(retainedWorkspaceCaptures).values({
    commandId: objectId, claimId: randomUUID(), actorUserId: userId,
    assignmentId: owner.assignmentId, assignmentEpoch: owner.epoch,
    runId, executionHostId: owner.hostId, hostStoreId: owner.storeId,
    workspaceId: owner.id, workspaceHandle: owner.handle, generation: owner.generation, fence,
    objectId, publicationId: publication.id, requestDigest: publication.requestDigest,
    expiresAt: sql`now() + interval '5 minutes'`,
  }).returning();
  return claim;
}

export function captureClaimWire(claim: Capture): RetainedCaptureClaim {
  return { claimId: claim.claimId, fence: claim.fence, storeId: claim.hostStoreId,
    expiresAt: claim.expiresAt.toISOString() };
}

async function lockCaptureOwner(
  tx: ExecutionDbTransaction, publication: MediaPublication, claim: Capture,
) {
  const owner = await lockSource(tx, publication, claim.actorUserId);
  if (owner.id !== claim.workspaceId || owner.fence !== claim.fence ||
      owner.handle !== claim.workspaceHandle || owner.storeId !== claim.hostStoreId ||
      claim.commandId !== publication.reservedObjectId || claim.requestDigest !== publication.requestDigest ||
      claim.assignmentId !== owner.assignmentId || claim.assignmentEpoch !== owner.epoch ||
      claim.generation !== owner.generation || claim.executionHostId !== owner.hostId ||
      claim.publicationId !== publication.id || claim.runId !== publication.runId)
    stale();
  return owner;
}

/** Receipt queries prove the original owner and never authorize file reads or publication. */
export async function confirmCaptureReceiptIdentity(
  tx: ExecutionDbTransaction, publication: MediaPublication, claim: Capture,
): Promise<void> {
  await lockCaptureOwner(tx, publication, claim);
}

/** A canonical seal may arrive before the command response or after its delivery deadline. */
export async function confirmRetainedCaptureOwner(
  tx: ExecutionDbTransaction, publication: MediaPublication, claim: Capture,
): Promise<void> {
  const owner = await lockCaptureOwner(tx, publication, claim);
  await requireLivePublisher(tx, owner, publication.runId, claim.actorUserId);
}

/** Withhold a sealed object if the original publisher has lost access.
 * A missing grant alone never proves that the host has finished the capture. */
export async function retireUndisclosableCapture(
  tx: ExecutionDbTransaction, publication: MediaPublication, claim: Capture,
): Promise<boolean> {
  const owner = await lockCaptureOwner(tx, publication, claim);
  if (owner.cancellation === null) {
    try {
      await authorizeRunMediaPublisher(tx, publication.runId, claim.actorUserId);
      if (owner.hostKind !== "outbound") return false;
      const [grant] = await tx.select({ revision: executionHostProjectGrants.revision })
        .from(executionHostProjectGrants).where(and(
          eq(executionHostProjectGrants.hostId, owner.hostId),
          eq(executionHostProjectGrants.projectId, owner.projectId),
          isNull(executionHostProjectGrants.revokedAt),
        )).for("share");
      if (grant) return false;
    } catch (error) {
      if (!isRunKnowledgeUnavailable(error) && !(isMaisterError(error) &&
          error.code === "PRECONDITION" && error.details?.reason === "resource_unavailable")) throw error;
    }
  }
  const objects = executionRuntimeObjects;
  const [sealed] = await tx.select({ id: objects.id }).from(objects)
    .innerJoin(mediaPublications, eq(mediaPublications.reservedObjectId, objects.id))
    .where(and(
      eq(mediaPublications.id, publication.id), eq(mediaPublications.state, "pending"),
      eq(mediaPublications.requestDigest, claim.requestDigest),
      eq(objects.id, claim.objectId), eq(objects.runId, claim.runId), eq(objects.generation, 1),
      eq(objects.executionAssignmentId, claim.assignmentId), eq(objects.assignmentEpoch, claim.assignmentEpoch),
      eq(objects.executionHostId, claim.executionHostId), eq(objects.logicalName, WORKSPACE_CAPTURE_OBJECT_NAME),
      eq(objects.state, "available"), isNotNull(objects.sourceEventId),
      isNotNull(objects.sha256), isNotNull(objects.sizeBytes),
    )).for("share");
  if (!sealed) return false;
  await tx.update(retainedWorkspaceCaptures).set({ state: "failed", settledAt: sql`clock_timestamp()` })
    .where(and(eq(retainedWorkspaceCaptures.commandId, claim.commandId), isNull(retainedWorkspaceCaptures.settledAt)));
  return true;
}

export async function sealRetainedCapture(tx: ExecutionDbTransaction, publication: MediaPublication): Promise<void> {
  const [claim] = await tx.select().from(retainedWorkspaceCaptures)
    .where(eq(retainedWorkspaceCaptures.publicationId, publication.id)).for("update");
  if (!claim || claim.state === "sealed") return;
  if (claim.state === "failed") stale();
  await confirmRetainedCaptureOwner(tx, publication, claim);
  await tx.update(retainedWorkspaceCaptures).set({ state: "sealed", settledAt: sql`clock_timestamp()` })
    .where(eq(retainedWorkspaceCaptures.commandId, claim.commandId));
}

/** Release the hold only for the owner's durable rejection of this exact request. */
export async function recordCaptureRejection(
  db: Db, handle: string, input: WorkspaceAttachmentCapture, error: unknown,
): Promise<void> {
  const { retained, commandId } = input;
  if (!retained || !isMaisterError(error) || error.details?.rejectedCaptureId !== commandId ||
      error.details.rejectedCaptureDigest !== workspaceEvidenceDigest({ handle, ...workspaceCaptureIdentity(input) })) return;
  await db.transaction(async (tx) => {
    const [claim] = await tx.update(retainedWorkspaceCaptures)
      .set({ state: "failed", settledAt: sql`clock_timestamp()` })
      .where(and(eq(retainedWorkspaceCaptures.commandId, commandId),
        eq(retainedWorkspaceCaptures.claimId, retained.claimId),
        eq(retainedWorkspaceCaptures.workspaceHandle, handle),
        eq(retainedWorkspaceCaptures.hostStoreId, retained.storeId),
        eq(retainedWorkspaceCaptures.fence, retained.fence),
        isNull(retainedWorkspaceCaptures.settledAt)))
      .returning({ objectId: retainedWorkspaceCaptures.objectId });
    if (!claim) return;
    const updated = await tx.update(executionRuntimeObjects)
      .set({ lastError: { reason: "capture_rejected" } })
      .where(and(eq(executionRuntimeObjects.id, claim.objectId), eq(executionRuntimeObjects.state, "pending")))
      .returning({ id: executionRuntimeObjects.id });
    if (!updated.length) stale();
  });
}
