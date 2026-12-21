import "server-only";

import type { Db, ExecutionDbTransaction } from "./db";
import type { WorkspaceCaptureControl, WorkspaceCaptureRelay } from "../../../runtime/execution-host-control";

import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";

import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { isPublicChangePath } from "../../../runtime/workspace-change-preview";
import { assertFlowDriverClaim } from "@/lib/flows/graph/driver-claim";
import { recheckPublicationOwner, RUN_ATTACHMENT_PUBLISH_SCOPE } from "@/lib/product-workspace/artifact-publisher";
import { assertWorkspaceRunAuthority } from "./workspace-input-authority";
import { executionAssignments, mediaPublications, nodeAttempts, runs, workspaces } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { authorizeRunMediaPublisher } from "@/lib/services/workspace-media";
import { captureClaimWire, loadRetainedCaptureDelivery } from "./workspace-retained-capture";
import { requireAppliedProjectBinding } from "./project-binding-authority";

const witnessSchema = z.object({
  kind: z.enum(["workspace_capture", "named_output"]),
  path: z.string().refine(isPublicChangePath),
  side: z.enum(["base", "index", "worktree"]),
  witness: z.string().regex(/^[a-f0-9]{64}$/u),
  declaredOutput: z.literal(true).optional(),
  attemptId: z.string().min(1).optional(),
  producerAuthority: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("token"), tokenId: z.string().min(1),
      projectId: z.string().min(1), ownerId: z.string().min(1).nullable(),
    }),
    z.strictObject({
      kind: z.literal("driver"), tokenDigest: z.string().regex(/^[a-f0-9]{64}$/u),
      specialistOwnerEpoch: z.int().positive().optional(),
    }),
  ]).optional(),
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
  return db.transaction((tx) => rehydrateCapture(tx, hostId, request));
}

async function rehydrateCapture(
  db: ExecutionDbTransaction, hostId: string, request: WorkspaceCaptureRelay,
): Promise<WorkspaceCaptureControl> {
  const [commandId] = request.arguments;
  const [owner] = await db.select({
    stoppedAt: executionAssignments.addressedStopRequestedAt,
    state: executionAssignments.state, publication: mediaPublications, assignmentId: executionAssignments.id, epoch: executionAssignments.epoch,
    id: workspaces.id, handle: workspaces.executionWorkspaceId, generation: workspaces.workspaceGeneration,
    projectId: workspaces.projectId, base: workspaces.baseCommit, driverToken: runs.flowDriverToken,
  }).from(mediaPublications)
    .innerJoin(runs, eq(runs.id, mediaPublications.runId))
    .innerJoin(workspaces, and(eq(workspaces.runId, runs.id), eq(workspaces.projectId, runs.projectId)))
    .innerJoin(executionAssignments, and(eq(executionAssignments.id, runs.executionAssignmentId),
      eq(executionAssignments.runId, runs.id), eq(executionAssignments.executionHostId, hostId),
      eq(executionAssignments.executionWorkspaceId, workspaces.executionWorkspaceId)))
    .where(and(
      eq(mediaPublications.reservedObjectId, commandId), eq(mediaPublications.state, "pending"),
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
  const { producerScope, runId } = publication;
  const authority = selected.producerAuthority;
  let retained;
  let receiptOnly = false;
  if (owner.state === "released" && selected.kind === "workspace_capture" && !authority &&
      producerScope.startsWith("user:")) {
    const claim = await loadRetainedCaptureDelivery(db, publication, producerScope.slice("user:".length));
    retained = captureClaimWire(claim);
    receiptOnly = claim.state === "uncertain";
  } else if (owner.state !== "active" || owner.stoppedAt !== null) staleCapture();
  else if (producerScope.startsWith("user:") && !authority && selected.kind === "workspace_capture") {
    await authorizeRunMediaPublisher(db, runId, producerScope.slice("user:".length));
  } else if (producerScope.startsWith("turn:") && authority?.kind === "token") {
    const turnId = producerScope.slice("turn:".length);
    if (authority.projectId !== owner.projectId ||
        (selected.kind === "named_output" && selected.attemptId !== turnId)) staleCapture();
    await recheckPublicationOwner(db, authority, {
      runId, turnId, assignmentId, assignmentEpoch,
    }, RUN_ATTACHMENT_PUBLISH_SCOPE);
  } else if (authority?.kind === "driver" && selected.kind === "named_output" &&
      selected.attemptId && producerScope === `flow-visual-output:${selected.attemptId}`) {
    if (!owner.driverToken || workspaceEvidenceDigest(owner.driverToken) !== authority.tokenDigest) staleCapture();
    await assertFlowDriverClaim(db, { scope: "assignment", runId, assignmentId, assignmentEpoch,
      token: owner.driverToken, specialistOwnerEpoch: authority.specialistOwnerEpoch });
    const [attempt] = await db.select({ id: nodeAttempts.id }).from(nodeAttempts)
      .where(and(eq(nodeAttempts.runId, runId), eq(nodeAttempts.id, selected.attemptId),
        eq(nodeAttempts.status, "Running"))).for("share");
    if (!attempt) staleCapture();
    await assertWorkspaceRunAuthority(db, runId);
  } else staleCapture();
  // Retained owner validation checks the binding on outbound hosts and
  // checks store identity on both outbound and direct transports.
  if (!retained) {
    if (!owner.projectId) staleCapture();
    await requireAppliedProjectBinding(db, hostId, owner.projectId);
  }
  return { operation: request.operation, arguments: [owner.handle, {
    ...(retained && { retained }), ...(receiptOnly && { receiptOnly: true as const }),
    commandId, runId: publication.runId, assignmentId, assignmentEpoch,
    payload: { intentKey: publication.intentKey, workspaceGeneration: owner.generation, base: selected.base,
      witness: selected.witness, path: selected.path, side: selected.side,
      ...(selected.declaredOutput ? { declaredOutput: true } : {}) },
  }] };
}
