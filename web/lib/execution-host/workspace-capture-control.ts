import "server-only";

import type { Db } from "./db";
import type { WorkspaceCaptureControl, WorkspaceCaptureRelay } from "../../../runtime/execution-host-control";

import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";

import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { isPublicChangePath } from "../../../runtime/workspace-change-preview";
import { executionAssignments, mediaPublications, runs, workspaces } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { authorizeRunMediaPublisher } from "@/lib/services/workspace-media";
import { requireAppliedProjectBinding } from "./project-binding-authority";

const witnessSchema = z.object({
  kind: z.enum(["workspace_capture", "named_output"]),
  path: z.string().refine(isPublicChangePath),
  side: z.enum(["base", "index", "worktree"]),
  witness: z.string().regex(/^[a-f0-9]{64}$/u),
  declaredOutput: z.literal(true).optional(),
  workspaceId: z.string(),
  workspaceGeneration: z.int().positive(),
  executionHostId: z.string(),
  assignmentId: z.uuid(),
  assignmentEpoch: z.int().positive(),
  base: z.string(),
});

function staleCapture(): never {
  throw new MaisterError("CONFLICT", "The capture no longer has a matching publication and active assignment", {
    details: { reason: "stale_witness" },
  });
}

/** Only the reserved object ID crosses replicas. Load the original request at dispatch. */
export async function workspaceCaptureControl(
  db: Db, hostId: string, request: WorkspaceCaptureRelay,
): Promise<WorkspaceCaptureControl> {
  const [commandId] = request.arguments;
  const [owner] = await db.select({
    publication: mediaPublications, assignmentId: executionAssignments.id, epoch: executionAssignments.epoch,
    id: workspaces.id, handle: workspaces.executionWorkspaceId, generation: workspaces.workspaceGeneration,
    projectId: workspaces.projectId, base: workspaces.baseCommit,
  }).from(mediaPublications)
    .innerJoin(runs, eq(runs.id, mediaPublications.runId))
    .innerJoin(workspaces, and(eq(workspaces.runId, runs.id), eq(workspaces.projectId, runs.projectId)))
    .innerJoin(executionAssignments, and(eq(executionAssignments.id, runs.executionAssignmentId),
      eq(executionAssignments.runId, runs.id), eq(executionAssignments.executionHostId, hostId),
      eq(executionAssignments.executionWorkspaceId, workspaces.executionWorkspaceId)))
    .where(and(
      eq(mediaPublications.reservedObjectId, commandId), eq(mediaPublications.state, "pending"),
      eq(executionAssignments.state, "active"), isNull(executionAssignments.addressedStopRequestedAt),
      isNull(runs.companyCancellationIntent), eq(workspaces.executionHostId, hostId),
      eq(workspaces.ownershipKind, "host_owned"), isNull(workspaces.removedAt),
    )).limit(1);
  if (!owner?.handle || !owner.generation) staleCapture();
  const { publication, assignmentId, epoch: assignmentEpoch } = owner;
  const { visualEvidence: _visualEvidence, ...source } = publication.sourceWitness;
  const parsed = witnessSchema.safeParse(source);
  if (!parsed.success || workspaceEvidenceDigest(source) !== publication.requestDigest) staleCapture();
  const selected = parsed.data;
  if (selected.kind !== publication.sourceKind || selected.workspaceId !== owner.id ||
      selected.workspaceGeneration !== owner.generation || selected.executionHostId !== hostId ||
      selected.assignmentId !== assignmentId || selected.assignmentEpoch !== assignmentEpoch ||
      selected.base !== owner.base || (selected.declaredOutput && (selected.kind !== "named_output" ||
        selected.side !== "worktree"))) staleCapture();
  if (publication.producerScope.startsWith("user:"))
    await authorizeRunMediaPublisher(db, publication.runId, publication.producerScope.slice("user:".length));
  await requireAppliedProjectBinding(db, hostId, owner.projectId);
  return { operation: request.operation, arguments: [owner.handle, {
    commandId, runId: publication.runId, assignmentId, assignmentEpoch,
    payload: { intentKey: publication.intentKey, workspaceGeneration: owner.generation, base: selected.base,
      witness: selected.witness, path: selected.path, side: selected.side,
      ...(selected.declaredOutput ? { declaredOutput: true } : {}) },
  }] };
}
