import type { CommandReceiptRow, HostState } from "./host-state";
import type { RuntimeEventPublisher } from "./runtime-event-publisher";
import type { RuntimeObjectRegistry } from "./runtime-objects";

import { createHash } from "node:crypto";

import { z } from "zod";

import { GIT_OBJECT_ID } from "../../runtime/wait-head";
import {
  isLiteralRepositoryPath,
  isPublicChangePath,
  WORKSPACE_CAPTURE_OBJECT_NAME,
  workspaceCaptureIdentity,
} from "../../runtime/workspace-change-preview";
import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";

import { isSupervisorError, SupervisorError } from "./types";
import { readOwnedWorkspaceFileBytes } from "./workspace-change-preview";
import { sealWorkspaceOutputBytes } from "./workspace-output-object";
import { loadPreparedWorkspace } from "./workspace-status";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const schemaTag = "maister.workspace.attachment-capture.v1";
export const workspaceAttachmentCaptureSchema = z.strictObject({
  receiptOnly: z.literal(true).optional(),
  retained: z.strictObject({
    claimId: z.uuid(), fence: z.int().positive(), storeId: z.uuid(), expiresAt: z.iso.datetime(),
  }).optional(),
  commandId: z.uuid(),
  runId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/),
  assignmentId: z.uuid(),
  assignmentEpoch: z.int().min(1).max(2_147_483_647),
  payload: z.strictObject({
    intentKey: z.string().min(1).max(256),
    workspaceGeneration: z.int().positive(),
    base: z.string().regex(GIT_OBJECT_ID),
    witness: digest,
    path: z.string().refine(isLiteralRepositoryPath).refine(isPublicChangePath),
    side: z.enum(["base", "index", "worktree"]),
    declaredOutput: z.literal(true).optional(),
  }).refine(({ declaredOutput, side }) => !declaredOutput || side === "worktree"),
}).refine(({ retained, payload, receiptOnly }) => retained ? !payload.declaredOutput : !receiptOnly);
const receiptSchema = z.strictObject({
  objectId: z.uuid(),
  generation: z.literal(1),
  sha256: digest,
  byteSize: z.int().nonnegative(),
});
const selectionRefusals = [
  "stale_witness",
  "workspace_released",
  "resource_unavailable",
  "unsupported_representation",
  "stale_assignment_epoch",
  "workspace_writer_active",
  "stale_workspace_claim",
] as const;
const refusedReceipt = z.strictObject({
  reason: z.enum(selectionRefusals),
  message: z.string(),
});
type CaptureInput = z.infer<typeof workspaceAttachmentCaptureSchema>;
type CaptureReceipt = z.infer<typeof receiptSchema>;
type Services = Readonly<{
  state: HostState;
  objects: RuntimeObjectRegistry;
  events: RuntimeEventPublisher;
}>;

function assertAssignment(state: HostState, input: CaptureInput): void {
  const fence = state.getFence(input.runId);
  if (
    fence?.assignmentId !== input.assignmentId ||
    fence.epoch !== input.assignmentEpoch
  )
    throw new SupervisorError(
      "FENCED",
      "Workspace capture lost its assignment",
      {
        details: { reason: "stale_assignment_epoch" },
      },
    );
}

export async function sealWorkspaceAttachmentCapture(
  { state, objects, events }: Services,
  handle: string,
  input: CaptureInput,
): Promise<CaptureReceipt> {
  const { commandId, runId, assignmentId, assignmentEpoch, payload } = input;
  const owner = { runId, assignmentId, assignmentEpoch };
  assertAssignment(state, input);
  if (input.retained && input.retained.storeId !== state.storeId)
    throw new SupervisorError("FENCED", "Retained capture targets another store", {
      details: { reason: "stale_workspace_claim" },
    });
  const requestDigest = workspaceEvidenceDigest({ handle, ...workspaceCaptureIdentity(input) });
  const existing = state.getReceipt(commandId);
  if (
    existing &&
    (existing.requestSchema !== schemaTag ||
      existing.requestDigest !== requestDigest)
  )
    throw new SupervisorError(
      "CONFLICT",
      "Capture command already binds a different request",
      {
        details: { reason: "command_digest_mismatch" },
      },
    );
  if (existing?.phase === "completed")
    return receiptSchema.parse(existing.body);
  if (existing?.phase === "rejected") {
    const { reason, message } = refusedReceipt.parse(existing.body);
    throw new SupervisorError(
      reason.startsWith("stale_") ? "FENCED" : "PRECONDITION",
      message,
      {
        details: { reason },
      },
    );
  }

  const priorObject = state.getRuntimeObject(commandId);
  if (
    priorObject &&
    (!existing ||
      priorObject.runId !== runId ||
      priorObject.assignmentId !== assignmentId ||
      priorObject.assignmentEpoch !== assignmentEpoch ||
      priorObject.generation !== 1)
  )
    throw new SupervisorError(
      "CONFLICT",
      "Capture object has a different owner",
      {
        details: { reason: "command_invariant_conflict" },
      },
    );

  const row: CommandReceiptRow = existing ?? {
    commandId,
    runId,
    assignmentId,
    epoch: assignmentEpoch,
    kind: "workspace.attachment-capture",
    hostSessionId: null,
    requestDigest,
    requestVersion: 1,
    requestSchema: schemaTag,
    hostKey: state.hostKey,
    eventId: null,
    phase: "accepted",
    httpStatus: 202,
    body: { commandId },
    receivedAt: new Date().toISOString(),
    completedAt: null,
  };
  if (!existing) state.putReceipt(row, { kind: "new_work" });

  const metadata = await (async () => {
    try {
      return priorObject?.state === "available"
        ? objects.metadata(commandId)
        : await captureWorkspaceBytes(
            { state, objects, events },
            handle,
            input,
          );
    } catch (error) {
      const rejected =
        isSupervisorError(error) &&
        refusedReceipt.safeParse({
          reason: error.details?.reason,
          message: error.message,
        });
      if (rejected && rejected.success)
        state.putReceipt({
          ...row,
          phase: "rejected",
          body: rejected.data,
          completedAt: new Date().toISOString(),
        });
      throw error;
    }
  })();

  assertAssignment(state, input);
  const receipt = receiptSchema.parse({
    objectId: commandId,
    generation: metadata.generation,
    sha256: metadata.sha256,
    byteSize: metadata.sizeBytes,
  });
  const event = events.runtimeObjectInput({ ...owner, metadata });
  state.putReceiptWithRuntimeEvent(
    {
      ...row,
      phase: "completed",
      httpStatus: 200,
      body: receipt,
      completedAt: new Date().toISOString(),
    },
    {
      ...event,
      terminal: true,
      draft: {
        ...event.draft,
        payload: {
          ...event.draft.payload,
          mediaCaptureCommandId: commandId,
        },
      },
    },
  );

  return receipt;
}

async function captureWorkspaceBytes(
  { state, objects }: Services,
  handle: string,
  input: CaptureInput,
) {
  const {
    payload: { workspaceGeneration, base, witness, path, side, declaredOutput },
    commandId,
  } = input;
  // Reconcile under the same command ID. A prior success or rejection has
  // already replayed above. Fence an absent delivery before any file read.
  if (input.receiptOnly)
    throw new SupervisorError("FENCED", "The retained capture delivery window closed", {
      details: { reason: "stale_workspace_claim" },
    });
  const workspace = loadPreparedWorkspace(state, handle, workspaceGeneration);
  if (!workspace || workspace.workspace.runId !== input.runId)
    throw new SupervisorError(
      "PRECONDITION",
      "Workspace capture source is unavailable",
      {
        details: { reason: "workspace_released" },
      },
    );

  if (input.retained) {
    const expiresAt = Date.parse(input.retained.expiresAt);
    if (expiresAt <= Date.now() || expiresAt > Date.now() + 300_000)
      throw new SupervisorError("FENCED", "Retained capture claim is outside its delivery window", {
        details: { reason: "stale_workspace_claim" },
      });
    if (!state.claimWorkspaceGitOperation({
      commandId, handle, generation: workspaceGeneration, runId: input.runId,
      assignmentId: input.assignmentId, assignmentEpoch: input.assignmentEpoch,
      retainedFence: input.retained.fence, requireExclusiveHandle: true,
      physicalKey: createHash("sha256").update(workspace.workspace.realPath).digest("hex"),
    }))
      throw new SupervisorError("CONFLICT", "The retained capture requires a quiescent workspace", {
        details: { reason: "workspace_writer_active" },
      });
  }
  try {
    const bytes = await readOwnedWorkspaceFileBytes(state, handle, {
      generation: workspaceGeneration,
      base,
      sourceWitness: witness,
      path,
      side,
      declaredOutput,
    });
    if (!bytes)
      throw new SupervisorError(
        "PRECONDITION",
        "Workspace capture source is unavailable",
        {
          details: { reason: "workspace_released" },
        },
      );
    assertAssignment(state, input);

    return sealWorkspaceOutputBytes(objects, input, {
      objectId: commandId,
      logicalName: WORKSPACE_CAPTURE_OBJECT_NAME,
      mimeType: "application/octet-stream",
      bytes,
    });
  } catch (error) {
    if (isSupervisorError(error) && error.details?.reason === "stale_source")
      throw new SupervisorError(
        "FENCED",
        "Workspace capture witness is stale",
        {
          details: { reason: "stale_witness" },
        },
      );
    throw error;
  }
}
