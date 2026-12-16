import "server-only";

import type { ExecutionDbTransaction } from "./db";
import type { MediaPublication } from "./media-publication-evidence";

import { randomUUID } from "node:crypto";

import { and, eq, isNull, sql } from "drizzle-orm";

import { WORKSPACE_CAPTURE_OBJECT_NAME } from "../../../runtime/workspace-change-preview";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { requireAppliedProjectBinding } from "./project-binding-authority";
import { nextRetainedWorkspaceFence } from "./workspace-retained-operation";

import {
  executionAssignments, executionHostEnrollments, executionHosts, executionRuntimeObjects,
  mediaPublications, retainedWorkspaceCaptures, runs, workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { authorizeRunMediaPublisher } from "@/lib/services/workspace-media";

type Capture = typeof retainedWorkspaceCaptures.$inferSelect;

function stale(): never {
  throw new MaisterError("CONFLICT", "Retained workspace capture no longer owns this publication", {
    details: { reason: "stale_witness" },
  });
}

async function lockSource(tx: ExecutionDbTransaction, publication: MediaPublication, userId: string) {
  const { sourceWitness: source, runId } = publication;
  if (publication.sourceKind !== "workspace_capture" || publication.state !== "pending" ||
      publication.producerScope !== "user:" + userId || workspaceEvidenceDigest(source) !== publication.requestDigest ||
      typeof source.workspaceId !== "string") stale();
  await authorizeRunMediaPublisher(tx, runId, userId);
  const [row] = await tx.select({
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
  if (!row?.storeId || !row.handle || !row.generation || row.generation !== source.workspaceGeneration ||
      row.base !== source.base || row.epoch !== source.assignmentEpoch || row.assignmentId !== source.assignmentId ||
      row.hostId !== source.executionHostId) stale();
  if (row.hostKind === "outbound") await requireAppliedProjectBinding(tx, row.hostId, row.projectId);
  return { ...row, handle: row.handle, generation: row.generation, storeId: row.storeId };
}

/** Verify a fresh effect. An uncertain or expired allocation may only reconcile its original receipt. */
export async function requireRetainedCapture(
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
      eq(retainedWorkspaceCaptures.state, "claimed"), eq(retainedWorkspaceCaptures.actorUserId, userId),
      eq(retainedWorkspaceCaptures.hostStoreId, owner.storeId), eq(retainedWorkspaceCaptures.workspaceId, owner.id),
      eq(retainedWorkspaceCaptures.workspaceHandle, owner.handle), eq(retainedWorkspaceCaptures.fence, owner.fence),
      eq(retainedWorkspaceCaptures.requestDigest, publication.requestDigest),
      sql`${retainedWorkspaceCaptures.expiresAt} > clock_timestamp()`,
    )).for("update", { of: retainedWorkspaceCaptures });
  if (!claim) stale();
  return claim.capture;
}

/** Reserve the object and its exclusive claim atomically with the publication intent. */
export async function reserveRetainedCapture(
  tx: ExecutionDbTransaction, publication: MediaPublication, userId: string,
): Promise<Capture> {
  const owner = await lockSource(tx, publication, userId);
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
