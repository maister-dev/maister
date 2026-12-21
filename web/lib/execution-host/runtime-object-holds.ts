import "server-only";

import type { Db } from "./db";
import type { RuntimeObjectHoldReason } from "./types";
import type { ExecutionRuntimeObject } from "@/lib/db/schema";

import { and, asc, eq, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";

import {
  artifactInstances,
  executionCommands,
  executionCommandRequests,
  executionRuntimeObjects,
  hitlMediaUploads,
  hitlMediaUses,
  mediaPublications,
  retainedWorkspaceCaptures,
  runResults,
  runSessionIncarnations,
  runs,
  scratchAttachments,
  scratchTurnInputCaptures,
  scratchTurnInputItems,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

const REFERENCEABLE_STATES = new Set<ExecutionRuntimeObject["state"]>([
  "pending",
  "available",
]);
const OPEN_COMMAND_STATES = ["queued", "delivering", "accepted"] as const;

/** Only the exact failed Scratch reservation may be reclaimed without a seal. */
export function abandonedScratchAttachment() {
  const object = executionRuntimeObjects;
  const item = scratchTurnInputItems;
  const capture = scratchTurnInputCaptures;

  return sql<boolean>`(
    ${object.kind} = 'attachment' AND ${object.retentionClass} = 'run'
    AND EXISTS (
      SELECT 1 FROM ${item}
      JOIN ${capture} ON ${capture.id} = ${item.captureId} AND ${capture.runId} = ${item.runId}
      WHERE ${item.runId} = ${object.runId}
        AND ${item.runtimeObjectId} = ${object.id}
        AND ${item.runtimeObjectGeneration} = ${object.generation}
        AND ${item.kind} = 'uploaded_file'
        AND ${item.sha256} = ${object.declaredSha256}
        AND ${item.byteSize} = ${object.declaredSizeBytes}
        AND ${capture.executionAssignmentId} = ${object.executionAssignmentId}
        AND ${capture.assignmentEpoch} = ${object.assignmentEpoch}
        AND ${capture.state} IN ('abandoned', 'blocked')
    )
  )`;
}

export async function isAbandonedScratchAttachment(
  tx: Db,
  objectId: string,
): Promise<boolean> {
  const [object] = await tx
    .select({ id: executionRuntimeObjects.id })
    .from(executionRuntimeObjects)
    .where(
      and(
        eq(executionRuntimeObjects.id, objectId),
        abandonedScratchAttachment(),
      ),
    );

  return Boolean(object);
}

/** Caller holds the object lock. Abandoned, unpublished inputs were never
 * delivered to a session, but other references and live commands still win. */
export async function assertAbandonedAttachmentUnreferenced(
  tx: Db,
  object: ExecutionRuntimeObject,
): Promise<void> {
  const hold = await referenceHold(tx, object);

  if (hold) throw new RuntimeObjectHeldError(hold);
  if (await hasOpenRuntimeObjectCommand(tx, object.id))
    throw new RuntimeObjectHeldError("open_command");
}

export async function assertRuntimeObjectHasNoMediaHold(
  tx: Db,
  object: ExecutionRuntimeObject,
): Promise<void> {
  const [publication] = await tx
    .select({
      id: mediaPublications.id,
      kind: mediaPublications.sourceKind,
      state: mediaPublications.state,
      capture: retainedWorkspaceCaptures.commandId,
    })
    .from(mediaPublications)
    .leftJoin(retainedWorkspaceCaptures, and(
      eq(retainedWorkspaceCaptures.publicationId, mediaPublications.id),
      isNull(retainedWorkspaceCaptures.settledAt),
    ))
    .where(
      and(
        eq(mediaPublications.runId, object.runId),
        eq(mediaPublications.reservedObjectId, object.id),
      ),
    )
    .limit(1);

  if (!publication) return;
  if (publication.kind !== "responder_upload") {
    if (publication.state === "available" || publication.capture)
      throw new RuntimeObjectHeldError("referenced_attachment");

    return;
  }

  const [use] = await tx
    .select({ requestId: hitlMediaUses.requestId })
    .from(hitlMediaUses)
    .where(eq(hitlMediaUses.publicationId, publication.id))
    .limit(1);

  if (use) throw new RuntimeObjectHeldError("referenced_attachment");
  const [staged] = await tx
    .select({ id: hitlMediaUploads.id })
    .from(hitlMediaUploads)
    .where(
      and(
        eq(hitlMediaUploads.publicationId, publication.id),
        inArray(hitlMediaUploads.state, ["reserved", "uploading", "sealed"]),
        gt(hitlMediaUploads.expiresAt, sql`now()`),
      ),
    )
    .limit(1);

  if (staged) throw new RuntimeObjectHeldError("referenced_attachment");
}

export class RuntimeObjectHeldError extends MaisterError {
  constructor(readonly hold: RuntimeObjectHoldReason) {
    super("PRECONDITION", "runtime object is retained", {
      details: { reason: "runtime_object_retained", hold },
    });
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Lock every object a new reference names so a reference and a deletion
 * claim cannot interleave (D5); a tombstoned or lost object refuses. */
export async function assertRuntimeObjectsReferenceable(
  tx: Db,
  objectIds: readonly string[],
): Promise<void> {
  // ADR-245: Sort deduplicated IDs before FOR UPDATE to guarantee deterministic lock order.
  const ids = [...new Set(objectIds)].sort();

  if (ids.length === 0) return;
  const rows = await tx
    .select({
      id: executionRuntimeObjects.id,
      state: executionRuntimeObjects.state,
    })
    .from(executionRuntimeObjects)
    .where(inArray(executionRuntimeObjects.id, ids))
    .orderBy(asc(executionRuntimeObjects.id))
    .for("update");
  const referenceable = new Set(
    rows.filter((row) => REFERENCEABLE_STATES.has(row.state)).map((r) => r.id),
  );
  const refused = ids.filter((id) => !referenceable.has(id));

  if (refused.length > 0)
    throw new MaisterError(
      "PRECONDITION",
      "runtime object is no longer available for a new reference",
      { details: { reason: "runtime_object_missing", objectIds: refused } },
    );
}

async function referenceHold(
  tx: Db,
  object: ExecutionRuntimeObject,
): Promise<RuntimeObjectHoldReason | null> {
  const artifacts = await tx
    .select({
      required: sql<boolean>`jsonb_array_length(coalesce(${artifactInstances.requiredFor}, '[]'::jsonb)) > 0`,
    })
    .from(artifactInstances)
    .where(
      and(
        eq(artifactInstances.runId, object.runId),
        sql`${artifactInstances.locator}->>'kind' = 'execution-object'`,
        sql`${artifactInstances.locator}->>'objectId' = ${object.id}`,
      ),
    );

  if (artifacts.some((artifact) => artifact.required))
    return "required_evidence";
  if (artifacts.length > 0) return "referenced_artifact";
  if (object.kind === "diagnostic") {
    const [opRun] = await tx
      .select({
        cleanup: runs.operationalCleanup,
        terminal: runs.operationalTerminal,
      })
      .from(runs)
      .where(eq(runs.id, object.runId))
      .limit(1);
    const cleanupIds = opRun?.cleanup?.evidenceIds ?? [];
    const terminalIds = opRun?.terminal?.evidenceIds ?? [];
    if (cleanupIds.includes(object.id) || terminalIds.includes(object.id)) {
      if (opRun?.cleanup && opRun.cleanup.state !== "released")
        return "required_evidence";
      const [activeWorkspace] = await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(
          and(
            eq(workspaces.runId, object.runId),
            isNull(workspaces.removedAt),
          ),
        )
        .limit(1);
      if (activeWorkspace) return "required_evidence";
      const [openDisposal] = await tx
        .select({ id: executionCommands.id })
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, object.runId),
            inArray(executionCommands.kind, [
              "workspace.preserve",
              "workspace.release",
            ]),
            inArray(executionCommands.state, [...OPEN_COMMAND_STATES]),
          ),
        )
        .limit(1);
      if (openDisposal) return "required_evidence";
    }
  }
  const [continuation] = await tx
    .select({ id: executionCommands.id })
    .from(executionCommands)
    .innerJoin(runs, eq(runs.id, executionCommands.runId))
    .where(
      and(
        eq(executionCommands.runId, object.runId),
        eq(executionCommands.kind, "session.create"),
        eq(executionCommands.executionAssignmentId, runs.executionAssignmentId),
        inArray(executionCommands.state, [
          "queued",
          "delivering",
          "accepted",
          "succeeded",
        ]),
        inArray(runs.status, [
          "Running",
          "NeedsInput",
          "NeedsInputIdle",
          "WaitingOnChildren",
          "Waiting",
        ]),
        sql`(${executionCommands.createIntent}->'continuation'->'payload'->'contentBlocks') @> ${JSON.stringify([{ type: "runtime_object", objectId: object.id }])}::jsonb`,
      ),
    )
    .limit(1);

  if (continuation) return "open_command";
  const [injection] = await tx
    .select({ id: executionCommands.id })
    .from(executionCommands)
    .innerJoin(executionCommandRequests, eq(executionCommandRequests.commandId, executionCommands.id))
    .where(and(
      eq(executionCommands.runId, object.runId),
      eq(executionCommands.kind, "session.steer"),
      inArray(executionCommands.state, [...OPEN_COMMAND_STATES]),
      sql`(${executionCommandRequests.payload}->'contentBlocks') @> ${JSON.stringify([{ type: "runtime_object", objectId: object.id }])}::jsonb`,
    )).limit(1);
  if (injection) return "open_command";
  const [attachment] = await tx
    .select({ id: scratchAttachments.id })
    .from(scratchAttachments)
    .where(
      and(
        eq(scratchAttachments.runId, object.runId),
        eq(scratchAttachments.kind, "uploaded_file"),
        or(
          eq(scratchAttachments.value, object.id),
          eq(scratchAttachments.runtimeObjectId, object.id),
        ),
      ),
    )
    .limit(1);

  if (attachment) return "referenced_attachment";

  // ADR-245 (T23/T27): Hold provisional Scratch turn input objects against
  // retention GC while staged/publishing, and hold published cross-epoch
  // Structured Ask rebind deliveries (`rebind-ask:%`) as referenced attachments.
  const [provisionalTurnInput] = await tx
    .select({ id: scratchTurnInputItems.id })
    .from(scratchTurnInputItems)
    .innerJoin(
      scratchTurnInputCaptures,
      eq(scratchTurnInputCaptures.id, scratchTurnInputItems.captureId),
    )
    .where(
      and(
        eq(scratchTurnInputItems.runId, object.runId),
        eq(scratchTurnInputItems.runtimeObjectId, object.id),
        or(
          inArray(scratchTurnInputCaptures.state, ["staged", "publishing"]),
          and(
            eq(scratchTurnInputCaptures.state, "published"),
            sql`${scratchTurnInputCaptures.turnScopeKey} LIKE 'rebind-ask:%'`,
          ),
        ),
      ),
    )
    .limit(1);

  return provisionalTurnInput ? "referenced_attachment" : null;
}

export async function hasOpenRuntimeObjectCommand(
  tx: Db,
  objectId: string,
): Promise<boolean> {
  const [row] = await tx
    .select({ id: executionCommands.id })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.targetSessionId, objectId),
        sql`${executionCommands.kind} LIKE 'runtime_object.%'`,
        inArray(executionCommands.state, [...OPEN_COMMAND_STATES]),
      ),
    )
    .limit(1);

  return Boolean(row);
}

async function deliveryConfirmed(tx: Db, runId: string): Promise<boolean> {
  const [run] = await tx
    .select({ mergeCommitSha: runs.mergeCommitSha })
    .from(runs)
    .where(eq(runs.id, runId))
    .limit(1);

  if (run?.mergeCommitSha) return true;
  const [merged] = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(
      and(
        eq(workspaces.runId, runId),
        eq(workspaces.prState, "merged"),
        isNotNull(workspaces.prMergedAt),
      ),
    )
    .limit(1);

  if (merged) return true;
  const [collected] = await tx
    .select({ id: runResults.id })
    .from(runResults)
    .where(
      and(eq(runResults.runId, runId), isNotNull(runResults.firstCollectedAt)),
    )
    .limit(1);

  return Boolean(collected);
}

/** D5 retention holds, evaluated under the object row lock inside the
 * deletion claim: references and required evidence, live sessions, open
 * commands and unconfirmed delivery keep bytes regardless of their age. */
export async function evaluateRuntimeObjectHold(
  tx: Db,
  object: ExecutionRuntimeObject,
): Promise<RuntimeObjectHoldReason | null> {
  const reference = await referenceHold(tx, object);

  if (reference) return reference;
  const [live] = await tx
    .select({ id: runSessionIncarnations.id })
    .from(runSessionIncarnations)
    .where(
      and(
        eq(runSessionIncarnations.runId, object.runId),
        inArray(runSessionIncarnations.state, [
          "created",
          "active",
          "checkpointed",
        ]),
      ),
    )
    .limit(1);

  if (live) return "live_session";
  if (await hasOpenRuntimeObjectCommand(tx, object.id))
    return object.state === "deleting" ? "delete_pending" : "open_command";
  if (
    object.retentionClass === "delivery" &&
    !(await deliveryConfirmed(tx, object.runId))
  )
    return "delivery_unconfirmed";

  return null;
}
