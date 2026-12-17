import "server-only";

import type { BoundClient, ExecutionHosts } from "@/lib/execution-host/client";
import type { Db } from "@/lib/execution-host/db";
import type { RuntimeObjectTransportResolver } from "@/lib/execution-host/runtime-objects";
import type { StoredScratchAttachment } from "@/lib/scratch-runs/types";

import { randomUUID } from "node:crypto";

import { and, asc, eq, inArray, sql } from "drizzle-orm";
import pino from "pino";

import {
  executionAssignments,
  executionCommands,
  executionRuntimeObjects,
  hitlMediaUses,
  hitlRequests,
  mediaPublications,
  runMessages,
  runSessionIncarnations,
  runs,
  scratchAttachments,
  scratchRuns,
  scratchTurnInputCaptures,
  scratchTurnInputItems,
  workspaces,
} from "@/lib/db/schema";
import { authorizeRunsKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { authorizeProjectScratchRun } from "./visibility";
import { assertLocalPackageAssistantActor } from "./authorization";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { assertRuntimeObjectsReferenceable } from "@/lib/execution-host/runtime-object-holds";
import {
  assertSameSource,
  getRuntimeObjectForRun,
  deterministicRuntimeObjectId,
  readRuntimeObjectContent,
} from "@/lib/execution-host/runtime-objects";
import { abandonScratchTurnInputCapture, assertCaptureLeaseCurrent, SCRATCH_INPUT_PUBLICATION_LEASE_MS, type ScratchPublicationLease } from "@/lib/scratch-runs/input-publication";
import {
  parseScratchPreCreateIntent,
  SCRATCH_PRE_CREATE_DEADLINE_MS,
} from "@/lib/scratch-runs/launch-commit";
import { scratchAskRebindObjectId } from "@/lib/scratch-runs/question-media-delivery";
import { lockScratchRunRows } from "@/lib/scratch-runs/turn-completion";

const log = pino({
  name: "scratch-epoch-rebind",
  level: process.env.LOG_LEVEL ?? "info",
});

export type RebindScratchTurnUploadsArgs = Readonly<{
  db: Db;
  runId: string;
  messageId: string;
  client: BoundClient;
  expectedWorkspaceInputDigest?: string | null;
  executionHosts?: ExecutionHosts;
  transportForHost?: RuntimeObjectTransportResolver;
  signal?: AbortSignal;
  /** Only permission resume may carry forward an interrupted, acknowledged prompt. */
  permissionResumeAssignmentId?: string;
  /** Deterministic test barrier invoked after upload, before atomic attachment rebind commit. */
  onBeforeRebindCommit?: (targetObjectId: string) => Promise<void>;
}>;

export type RebindScratchTurnUploadsResult = Readonly<{
  attachments: StoredScratchAttachment[];
  reboundObjectIds: readonly string[];
}>;

function commandTargetsMessage(
  cmd: {
    kind: string;
    ownerKind: string | null;
    ownerRef: unknown;
    logicalOperationKey: string | null;
    createIntent: unknown;
  },
  messageId: string,
): boolean {
  if (cmd.kind === "session.prompt" && cmd.ownerKind === "scratch_message") {
    const ref = cmd.ownerRef as Record<string, unknown> | null;

    if (
      ref?.messageId === messageId ||
      ref?.sourceMessageId === messageId ||
      ref?.turnId === messageId
    ) {
      return true;
    }
    if (
      cmd.logicalOperationKey &&
      (cmd.logicalOperationKey === `scratch_message:message:${messageId}` ||
        cmd.logicalOperationKey.endsWith(`:${messageId}`))
    ) {
      return true;
    }
  }
  if (cmd.kind === "session.create") {
    const intent = cmd.createIntent as {
      continuation?: { sourceMessageId?: unknown };
    } | null;

    if (intent?.continuation?.sourceMessageId === messageId) {
      return true;
    }
  }

  return false;
}

/**
 * Verify workspace evidence has not changed since the workspace was prepared
 * on the assigned host. Refuses automatic epoch rebind cleanly when evidence
 * mismatches or the workspace moved/was removed.
 */
async function assertWorkspaceEvidenceUnchanged(
  db: Db,
  args: {
    runId: string;
    messageId: string;
    client: BoundClient;
    expectedWorkspaceInputDigest?: string | null;
  },
): Promise<{ workspaceId: string | null; actorUserId: string }> {
  const [sender] = await db
    .select({ id: runMessages.senderUserId, projectId: runs.projectId, localPackageId: runs.localPackageId,
      createdByUserId: runs.createdByUserId })
    .from(runMessages)
    .innerJoin(runs, eq(runs.id, runMessages.runId))
    .innerJoin(executionAssignments, eq(executionAssignments.id, runs.executionAssignmentId))
    .where(and(eq(runMessages.id, args.messageId), eq(runs.id, args.runId),
      eq(executionAssignments.id, args.client.assignment.id),
      eq(executionAssignments.epoch, args.client.assignment.epoch),
      eq(executionAssignments.state, "active"), sql`${executionAssignments.addressedStopRequestedAt} IS NULL`));
  if (!sender?.id)
    throw new MaisterError("UNAUTHORIZED", "The original Scratch sender or assignment is unavailable",
      { details: { reason: "sender_grant_revoked" } });
  if (sender.projectId) {
    await authorizeProjectScratchRun(db, args.runId, sender.id, "operateScratchRun");
    await authorizeRunsKnowledgeDisclosure(db, { kind: "user", userId: sender.id }, [args.runId]);
  } else {
    await assertLocalPackageAssistantActor(sender, sender.id, { requireLock: true }, db);
  }
  const [workspace] = await db
    .select({
      id: workspaces.id,
      ownershipKind: workspaces.ownershipKind,
      executionHostId: workspaces.executionHostId,
      workspaceInputDigest: workspaces.workspaceInputDigest,
      removedAt: workspaces.removedAt,
    })
    .from(workspaces)
    .where(eq(workspaces.runId, args.runId))
    .limit(1);

  const [scratch] = await db
    .select({
      createdByUserId: scratchRuns.createdByUserId,
      preCreateIntent: scratchRuns.preCreateIntent,
    })
    .from(scratchRuns)
    .where(eq(scratchRuns.runId, args.runId))
    .limit(1);

  if (!scratch) {
    throw new MaisterError("PRECONDITION", "Scratch run metadata not found", {
      details: { reason: "run_unavailable" },
    });
  }

  if (sender.projectId && (!workspace || workspace.removedAt))
    throw new MaisterError("CONFLICT", "Missing original Scratch workspace",
      { details: { reason: "workspace_input_changed" } });
  if (workspace?.ownershipKind === "host_owned") {
    if (
      workspace.removedAt !== null ||
      workspace.executionHostId !== args.client.host.id
    ) {
      throw new MaisterError(
        "CONFLICT",
        "Workspace ownership changed; refusing automatic epoch rebind",
        { details: { reason: "workspace_input_changed" } },
      );
    }

    if (workspace.workspaceInputDigest === null) {
      throw new MaisterError(
        "CONFLICT",
        "Workspace input evidence missing; refusing automatic epoch rebind",
        { details: { reason: "workspace_input_changed" } },
      );
    }

    const parsedIntent = scratch.preCreateIntent
      ? parseScratchPreCreateIntent(scratch.preCreateIntent)
      : null;

    if (scratch.preCreateIntent !== null && !parsedIntent) {
      throw new MaisterError(
        "CONFLICT",
        "Scratch pre-create intent is malformed; refusing automatic epoch rebind",
        { details: { reason: "unsafe_to_retry" } },
      );
    }

    if (
      parsedIntent &&
      workspace.workspaceInputDigest !== parsedIntent.workspaceInputDigest
    ) {
      throw new MaisterError(
        "CONFLICT",
        "Workspace input evidence changed; refusing automatic epoch rebind",
        { details: { reason: "workspace_input_changed" } },
      );
    }

    if (
      args.expectedWorkspaceInputDigest !== undefined &&
      args.expectedWorkspaceInputDigest !== null &&
      workspace.workspaceInputDigest !== args.expectedWorkspaceInputDigest
    ) {
      throw new MaisterError(
        "CONFLICT",
        "Workspace input evidence changed; refusing automatic epoch rebind",
        { details: { reason: "workspace_input_changed" } },
      );
    }

    if (
      !parsedIntent &&
      (args.expectedWorkspaceInputDigest === undefined ||
        args.expectedWorkspaceInputDigest === null)
    ) {
      throw new MaisterError(
        "CONFLICT",
        "Scratch workspace input evidence cannot be verified; refusing automatic epoch rebind",
        { details: { reason: "unsafe_to_retry" } },
      );
    }
  }

  return {
    workspaceId: workspace?.id ?? null,
    actorUserId: sender.id,
  };
}

// A host may acknowledge the prompt just as the permission cap checkpoints
// its session. Only that parked incarnation can resume its unapplied turn.
async function hasCheckpointedPermission(db: Db, runId: string, commandId: string, successorId: string): Promise<boolean> {
  const [held] = await db.select({ id: hitlRequests.id })
    .from(executionCommands)
    .innerJoin(executionAssignments, eq(executionAssignments.id, executionCommands.executionAssignmentId))
    .innerJoin(runSessionIncarnations, and(
      eq(runSessionIncarnations.executionAssignmentId, executionAssignments.id),
      eq(runSessionIncarnations.assignmentEpoch, executionCommands.assignmentEpoch),
      eq(runSessionIncarnations.hostSessionId, executionCommands.targetSessionId),
      sql`${runSessionIncarnations.id} = ${executionCommands.ownerRef}->>'incarnationId'`,
    ))
    .innerJoin(runs, eq(runs.id, executionCommands.runId))
    .innerJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
    .innerJoin(hitlRequests, eq(hitlRequests.runId, runs.id))
    .where(and(
      eq(executionCommands.id, commandId), eq(runs.id, runId),
      eq(executionCommands.ownerKind, "scratch_message"),
      eq(executionCommands.kind, "session.prompt"),
      sql`((${executionCommands.state} = 'accepted'
            AND ${executionCommands.applicationState} IN ('pending','superseded')
            AND ${executionCommands.acceptedAt} IS NOT NULL)
        OR (${executionCommands.state} = 'succeeded'
            AND ${executionCommands.applicationState} = 'superseded'))`,
      eq(executionCommands.transportState, "acknowledged"),
      eq(executionAssignments.state, "released"), eq(executionAssignments.releasedReason, "checkpointed"),
      eq(runSessionIncarnations.state, "checkpointed"), eq(scratchRuns.dialogStatus, "NeedsInput"),
      eq(runs.status, "Running"), eq(runs.executionAssignmentId, successorId), sql`${runs.checkpointAt} IS NOT NULL`,
      eq(hitlRequests.kind, "permission"),
      sql`${hitlRequests.schema}->>'supervisorSessionId' = ${executionCommands.targetSessionId}
        AND ${hitlRequests.response} IS NOT NULL AND ${hitlRequests.respondedAt} IS NULL
        AND ${hitlRequests.supersededAt} IS NULL`,
      sql`EXISTS (SELECT 1 FROM execution_assignments successor
        WHERE successor.id = ${runs.executionAssignmentId} AND successor.run_id = ${runs.id}
          AND successor.state = 'active' AND successor.placement_reason = 'resume'
          AND successor.execution_host_id = ${executionAssignments.executionHostId}
          AND successor.epoch > ${executionAssignments.epoch} AND successor.addressed_stop_requested_at IS NULL)`,
    )).limit(1);

  return !!held;
}

/** Refuse completed and uncertain turns. A checkpoint can interrupt a prompt before application. */
export async function assertScratchTurnProvenUnsent(
  db: Db,
  runId: string,
  messageId: string,
  opts: Readonly<{ permissionResumeAssignmentId?: string }> = {},
): Promise<void> {
  const [msgRow] = await db
    .select({
      steerCommandId: runMessages.steerCommandId,
      delivery: runMessages.delivery,
      role: runMessages.role,
    })
    .from(runMessages)
    .where(and(eq(runMessages.id, messageId), eq(runMessages.runId, runId)))
    .limit(1);

  const [scratchRow] = await db
    .select({
      preCreateIntent: scratchRuns.preCreateIntent,
    })
    .from(scratchRuns)
    .where(eq(scratchRuns.runId, runId))
    .limit(1);

  const parsedPreCreate = scratchRow?.preCreateIntent
    ? parseScratchPreCreateIntent(scratchRow.preCreateIntent)
    : null;
  const isInitialLaunchMessage = parsedPreCreate?.messageId === messageId;

  const commands = await db
    .select({
      id: executionCommands.id,
      kind: executionCommands.kind,
      state: executionCommands.state,
      transportState: executionCommands.transportState,
      executionAssignmentId: executionCommands.executionAssignmentId,
      ownerKind: executionCommands.ownerKind,
      ownerRef: executionCommands.ownerRef,
      logicalOperationKey: executionCommands.logicalOperationKey,
      createIntent: executionCommands.createIntent,
    })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, runId),
        inArray(executionCommands.kind, [
          "session.prompt",
          "session.create",
          "session.steer",
        ]),
      ),
    );

  // Resolve `session.create` continuations whose `sourceMessageId` equals
  // `messageId`. Real `initial` / `recovery` / `package_initial` / `package_recovery`
  // prompt commands key `ownerRef.turnId` by `assignmentId` rather than `messageId`.
  const linkedCreateAssignments = new Map<string, Set<string>>();

  for (const cmd of commands) {
    if (cmd.kind !== "session.create") continue;
    const intent = cmd.createIntent as {
      continuation?: { sourceMessageId?: unknown; kind?: unknown };
    } | null;

    if (intent?.continuation?.sourceMessageId !== messageId) continue;
    const kinds =
      linkedCreateAssignments.get(cmd.executionAssignmentId) ??
      new Set<string>();

    if (typeof intent.continuation.kind === "string") {
      kinds.add(intent.continuation.kind);
    } else {
      kinds.add("initial");
      kinds.add("recovery");
      kinds.add("package_initial");
      kinds.add("package_recovery");
    }
    linkedCreateAssignments.set(cmd.executionAssignmentId, kinds);
  }

  for (const cmd of commands) {
    let targeted = commandTargetsMessage(cmd, messageId);

    if (
      !targeted &&
      cmd.kind === "session.steer" &&
      msgRow?.steerCommandId &&
      cmd.id === msgRow.steerCommandId
    ) {
      targeted = true;
    }

    if (
      !targeted &&
      cmd.kind === "session.prompt" &&
      cmd.ownerKind === "scratch_message"
    ) {
      const ref = cmd.ownerRef as {
        variant?: unknown;
        turnId?: unknown;
        assignmentId?: unknown;
      } | null;
      const variant = typeof ref?.variant === "string" ? ref.variant : null;

      if (
        variant === "initial" ||
        variant === "recovery" ||
        variant === "package_initial" ||
        variant === "package_recovery"
      ) {
        const assignmentKinds = linkedCreateAssignments.get(
          cmd.executionAssignmentId,
        );

        if (assignmentKinds?.has(variant)) {
          targeted = true;
        } else if (
          isInitialLaunchMessage &&
          (variant === "initial" || variant === "package_initial")
        ) {
          targeted = true;
        }
      }
    }

    if (!targeted) continue;

    if (
      opts.permissionResumeAssignmentId &&
      cmd.kind === "session.prompt" &&
      (cmd.state === "accepted" || cmd.state === "succeeded") &&
      cmd.transportState === "acknowledged" &&
      msgRow?.role === "user" &&
      (msgRow.delivery === null || msgRow.delivery === "prompted") &&
      await hasCheckpointedPermission(db, runId, cmd.id, opts.permissionResumeAssignmentId)
    ) continue;

    if (
      (cmd.kind === "session.prompt" || cmd.kind === "session.steer") &&
      cmd.state === "succeeded"
    ) {
      throw new MaisterError(
        "CONFLICT",
        "Scratch turn already completed; refusing epoch rebind",
        { details: { reason: "unsafe_to_retry" } },
      );
    }

    const uncertain =
      cmd.state === "delivering" ||
      cmd.state === "accepted" ||
      cmd.transportState === "unknown" ||
      cmd.transportState === "reconciliation_required";

    if (uncertain) {
      throw new MaisterError(
        "CONFLICT",
        "Scratch turn delivery state is uncertain; refusing epoch rebind",
        { details: { reason: "unsafe_to_retry" } },
      );
    }
  }
}

async function readOrderedScratchAttachments(
  db: Db,
  messageId: string,
): Promise<(typeof scratchAttachments.$inferSelect)[]> {
  return db
    .select()
    .from(scratchAttachments)
    .where(eq(scratchAttachments.messageId, messageId))
    .orderBy(
      sql`${scratchAttachments.ordinal} ASC NULLS LAST`,
      asc(scratchAttachments.createdAt),
      asc(scratchAttachments.id),
    );
}

function toStoredAttachment(
  row: typeof scratchAttachments.$inferSelect,
): StoredScratchAttachment {
  return {
    kind: row.kind,
    label: row.label,
    value: row.value,
    ordinal: row.ordinal,
    runtimeObjectId: row.runtimeObjectId,
    fileName: row.fileName,
    mimeType: row.mimeType,
    byteSize: row.byteSize,
    sha256: row.sha256,
    storagePath: row.storagePath,
    sourceProvenance: row.sourceProvenance,
  };
}

async function republishObjectToCurrentEpoch(args: {
  db: Db;
  permissionResumeAssignmentId?: string;
  runId: string;
  messageId: string;
  workspaceId: string | null;
  expectedWorkspaceInputDigest?: string | null;
  actorUserId: string;
  client: BoundClient;
  sourceObject: typeof executionRuntimeObjects.$inferSelect;
  targetObjectId: string;
  turnScopeKey: string;
  ordinal: number;
  fileName: string;
  label: string | null;
  executionHosts?: ExecutionHosts;
  transportForHost?: RuntimeObjectTransportResolver;
  signal?: AbortSignal;
}): Promise<{ provisionalCaptureId: string; generation: number; lease: ScratchPublicationLease;
  recheck: (tx: Db) => Promise<void> }> {
  const {
    db,
    runId,
    client,
    sourceObject,
    targetObjectId,
    turnScopeKey,
    ordinal,
    fileName,
    label,
  } = args;

  if (!sourceObject.sha256 || sourceObject.sizeBytes === null) {
    throw new MaisterError(
      "PRECONDITION",
      "Source runtime object lacks verified digest metadata",
      { details: { reason: "runtime_object_integrity_mismatch" } },
    );
  }

  const sha256 = sourceObject.sha256;
  const sizeBytes = Number(sourceObject.sizeBytes);
  const now = new Date();
  const pinned = await getRuntimeObjectForRun({ db, runId, objectId: sourceObject.id });
  if (!pinned) throw new MaisterError("CONFLICT", "The original attachment no longer exists");
  assertSameSource({ ...pinned, object: sourceObject }, pinned);
  const lease = { leaseToken: randomUUID(), assignmentId: client.assignment.id, assignmentEpoch: client.assignment.epoch };
  const lifetime = {
    leaseToken: lease.leaseToken,
    leaseExpiresAt: new Date(now.getTime() + SCRATCH_INPUT_PUBLICATION_LEASE_MS),
    deadlineAt: new Date(now.getTime() + SCRATCH_PRE_CREATE_DEADLINE_MS),
  };
  const captureId = randomUUID();
  const itemId = randomUUID();

  // Register a temporary provisional capture/item holding targetObjectId so
  // retention GC (`evaluateRuntimeObjectHold`) never collects the rebound
  // recipient object between reserve/upload and atomic rebind commit.
  const provisionalCaptureId = await db.transaction(async (tx) => {
    await lockScratchRunRows(tx, runId);
    await assertWorkspaceEvidenceUnchanged(tx, args);
    // If an abandoned/prior rebind row exists for this deterministic scope, replace it cleanly.
    const [existingCap] = await tx
      .select()
      .from(scratchTurnInputCaptures)
      .where(
        and(
          eq(scratchTurnInputCaptures.runId, runId),
          eq(scratchTurnInputCaptures.turnScopeKey, turnScopeKey),
        ),
      )
      .for("update")
      .limit(1);

    if (existingCap) {
      if (existingCap.state === "published" || (existingCap.leaseExpiresAt && existingCap.leaseExpiresAt > now))
        throw new MaisterError("CONFLICT", "This Scratch turn is already bound or being rebound", {
          details: { reason: "pending_recovery" },
        });
      await tx
        .update(scratchTurnInputCaptures)
        .set({
          ...lifetime,
          state: "publishing",
          executionAssignmentId: client.assignment.id,
          assignmentEpoch: client.assignment.epoch,
          updatedAt: now,
        })
        .where(eq(scratchTurnInputCaptures.id, existingCap.id));
      const [existingItem] = await tx
        .select({ id: scratchTurnInputItems.id })
        .from(scratchTurnInputItems)
        .where(eq(scratchTurnInputItems.captureId, existingCap.id))
        .limit(1);

      if (existingItem) {
        await tx
          .update(scratchTurnInputItems)
          .set({
            runtimeObjectId: null,
            publicationState: "pending",
            updatedAt: now,
          })
          .where(eq(scratchTurnInputItems.id, existingItem.id));
      }
      return existingCap.id;
    }

    await tx.insert(scratchTurnInputCaptures).values({
      id: captureId,
      runId,
      messageId: null,
      turnScopeKey,
      requestId: null,
      requestDigest: null,
      actorUserId: args.actorUserId,
      executionAssignmentId: client.assignment.id,
      assignmentEpoch: client.assignment.epoch,
      workspaceId: args.workspaceId,
      manifestDigest: contentDigest({
        scope: "rebind",
        runId,
        targetObjectId,
        sha256,
        sizeBytes,
      }),
      state: "publishing",
      nextAttemptAt: now,
      ...lifetime,
      createdAt: now,
      updatedAt: now,
    });
    await tx.insert(scratchTurnInputItems).values({
      id: itemId,
      captureId,
      runId,
      ordinal,
      kind: "uploaded_file",
      label,
      value: targetObjectId,
      fileName,
      mimeType: sourceObject.mimeType,
      byteSize: sizeBytes,
      sha256,
      runtimeObjectId: null,
      runtimeObjectGeneration: null,
      publicationState: "pending",
      createdAt: now,
      updatedAt: now,
    });
    return captureId;
  });

  const recheck = async (tx: Db) => {
    const owner = await assertWorkspaceEvidenceUnchanged(tx, args);
    if (owner.workspaceId !== args.workspaceId || owner.actorUserId !== args.actorUserId ||
        !await assertCaptureLeaseCurrent(tx, provisionalCaptureId, lease.leaseToken, lease.assignmentId, lease.assignmentEpoch))
      throw new MaisterError("CONFLICT", "The Scratch rebind owner changed", {
        details: { reason: "pending_recovery" },
      });
    await assertScratchTurnProvenUnsent(tx, runId, args.messageId, {
      permissionResumeAssignmentId: args.permissionResumeAssignmentId,
    });
    assertSameSource(pinned, await getRuntimeObjectForRun({ db: tx, runId, objectId: sourceObject.id }));
  };

  async function recordTarget(
    generation: number,
    publicationState: "reserved" | "uploaded",
  ): Promise<void> {
    await db.transaction(async (tx) => {
      await lockScratchRunRows(tx, runId);
      await recheck(tx);
      const updated = await tx
        .update(scratchTurnInputItems)
        .set({
          runtimeObjectId: targetObjectId,
          runtimeObjectGeneration: generation,
          publicationState,
          updatedAt: new Date(),
        })
        .where(and(
          eq(scratchTurnInputItems.captureId, provisionalCaptureId),
          eq(scratchTurnInputItems.ordinal, ordinal),
          eq(scratchTurnInputItems.value, targetObjectId),
        ))
        .returning({ id: scratchTurnInputItems.id });
      if (updated.length !== 1)
        throw new MaisterError("CONFLICT", "The Scratch rebind target changed", {
          details: { reason: "unsafe_to_retry" },
        });
    });
  }

  try {
    await recheck(db);
    // Idempotent check: target object already available on this exact epoch
    const [existingTarget] = await db
      .select()
      .from(executionRuntimeObjects)
      .where(eq(executionRuntimeObjects.id, targetObjectId))
      .limit(1);

    if (
      existingTarget &&
      existingTarget.state === "available" &&
      existingTarget.executionAssignmentId === client.assignment.id &&
      existingTarget.assignmentEpoch === client.assignment.epoch &&
      existingTarget.sha256 === sha256 &&
      Number(existingTarget.sizeBytes) === sizeBytes
    ) {
      await recordTarget(existingTarget.generation, "uploaded");
      return {
        provisionalCaptureId,
        lease, recheck,
        generation: existingTarget.generation,
      };
    }

    const reserved = await client.reserveRuntimeObject({
      objectId: targetObjectId,
      kind: "attachment",
      logicalName: sourceObject.logicalName,
      mimeType: sourceObject.mimeType,
      sizeBytes,
      sha256,
      generation: 1,
      retentionClass: "run",
    });

    await recordTarget(reserved.generation, reserved.state === "available" ? "uploaded" : "reserved");

    let generation = reserved.generation;

    if (reserved.state === "available") {
      if (reserved.sha256 !== sha256 || reserved.sizeBytes !== sizeBytes) {
        throw new MaisterError(
          "CONFLICT",
          "Rebound runtime object exists with mismatched digest",
          { details: { reason: "unsafe_to_retry" } },
        );
      }
    } else {
      const transportForHost: RuntimeObjectTransportResolver | undefined =
        args.transportForHost ??
        (args.executionHosts?.transport
          ? async () => args.executionHosts!.transport
          : undefined);

      // Re-read source bytes strictly through Phase 2 verified range reads
      // (`<= 8 MiB` windows verifying Content-Range, Content-Digest, Repr-Digest, ETag)
      // and stream sequentially onto the new assignment epoch.
      const uploaded = await client.uploadRuntimeObject({
        objectId: targetObjectId,
        generation: reserved.generation,
        sha256,
        sizeBytes,
        readWindow: async (offset, length) => {
          args.signal?.throwIfAborted();
          await recheck(db);
          if (length === 0) return new Uint8Array(0);
          const read = await readRuntimeObjectContent({
            expected: pinned,
            authorizeWindow: () => recheck(db),
            db,
            runId,
            objectId: sourceObject.id,
            range: { start: offset, end: offset + length - 1 },
            signal: args.signal,
            transportForHost,
          });

          if (read.object.sha256 !== sha256) {
            throw new MaisterError(
              "PRECONDITION",
              "Source runtime object digest changed during epoch rebind",
              { details: { reason: "runtime_object_integrity_mismatch" } },
            );
          }

          return read.content.bytes;
        },
      });

      if (
        uploaded.state !== "available" ||
        uploaded.sha256 !== sha256 ||
        uploaded.sizeBytes !== sizeBytes
      ) {
        throw new MaisterError(
          "CONFLICT",
          "Rebound runtime object failed integrity verification",
          { details: { reason: "transfer_interrupted" } },
        );
      }
      generation = uploaded.generation;

      await recordTarget(generation, "uploaded");
    }

    await recheck(db);
    return { provisionalCaptureId, generation, lease, recheck };
  } catch (err) {
    await abandonScratchTurnInputCapture(
      db,
      provisionalCaptureId,
      "abandoned",
      "rebind_failed",
      { client, executionHosts: args.executionHosts, lease },
    );
    throw err;
  }
}

/**
 * Rebind eligible proven-unsent `uploaded_file` attachments of `messageId`
 * from a prior assignment epoch onto `client.assignment` on the same host
 * using Phase 2 verified range reads, deterministic recipient object IDs,
 * and temporary provisional GC holds.
 *
 * Preserves original `run_messages` history, `scratch_attachments` ordinals,
 * filenames, MIME types, byte sizes, SHA-256 digests, and provenance.
 */
export async function rebindScratchTurnUploadsForEpoch(
  args: RebindScratchTurnUploadsArgs,
): Promise<RebindScratchTurnUploadsResult> {
  const { db, runId, messageId, client } = args;
  const rows = await readOrderedScratchAttachments(db, messageId);
  const uploadedRows = rows.filter((row) => row.kind === "uploaded_file");

  if (uploadedRows.length === 0) {
    return {
      attachments: rows.map(toStoredAttachment),
      reboundObjectIds: [],
    };
  }

  const objectIds = [
    ...new Set(
      uploadedRows
        .map((row) => row.runtimeObjectId ?? row.value)
        .filter(Boolean),
    ),
  ];
  const objectRows = await db
    .select()
    .from(executionRuntimeObjects)
    .where(inArray(executionRuntimeObjects.id, objectIds));
  const objectById = new Map(objectRows.map((row) => [row.id, row]));

  const needsRebind = uploadedRows.filter((row) => {
    const objId = row.runtimeObjectId ?? row.value;
    const obj = objectById.get(objId);

    return !(
      obj &&
      obj.state === "available" &&
      obj.executionAssignmentId === client.assignment.id &&
      obj.assignmentEpoch === client.assignment.epoch
    );
  });

  if (needsRebind.length === 0) {
    return {
      attachments: rows.map(toStoredAttachment),
      reboundObjectIds: [],
    };
  }

  // Enforce workspace evidence & proven-unsent invariants BEFORE reading/copying any bytes.
  await assertScratchTurnProvenUnsent(db, runId, messageId, {
    permissionResumeAssignmentId: args.permissionResumeAssignmentId,
  });
  const { workspaceId, actorUserId } = await assertWorkspaceEvidenceUnchanged(db, args);

  const reboundObjectIds: string[] = [];

  for (const row of needsRebind) {
    args.signal?.throwIfAborted();
    const sourceId = row.runtimeObjectId ?? row.value;
    const source = objectById.get(sourceId);

    if (
      !source ||
      source.runId !== runId ||
      source.executionHostId !== client.host.id ||
      source.state !== "available" ||
      !source.sha256 ||
      source.sizeBytes === null ||
      (row.sha256 && source.sha256 !== row.sha256) ||
      (row.byteSize !== null && Number(source.sizeBytes) !== row.byteSize)
    ) {
      throw new MaisterError(
        "PRECONDITION",
        "Prior-epoch Scratch attachment is unavailable for epoch rebind",
        { details: { reason: "runtime_object_missing" } },
      );
    }

    const targetObjectId = deterministicRuntimeObjectId({
      runId,
      sourceKey: `scratch-rebind:${client.assignment.id}:${client.assignment.epoch}:${messageId}:${row.id}`,
      sha256: source.sha256,
    });
    const turnScopeKey = `rebind:${client.assignment.id}:${messageId}:${row.id}`;
    const { provisionalCaptureId, lease, recheck } = await republishObjectToCurrentEpoch({
      db,
      runId,
      messageId,
      permissionResumeAssignmentId: args.permissionResumeAssignmentId,
      workspaceId,
      expectedWorkspaceInputDigest: args.expectedWorkspaceInputDigest,
      actorUserId,
      client,
      sourceObject: source,
      targetObjectId,
      turnScopeKey,
      ordinal: row.ordinal ?? 0,
      fileName: row.fileName ?? source.logicalName,
      label: row.label,
      executionHosts: args.executionHosts,
      transportForHost: args.transportForHost,
      signal: args.signal,
    });

    try {
      if (args.onBeforeRebindCommit) {
        await args.onBeforeRebindCommit(targetObjectId);
      }

      await db.transaction(async (tx) => {
        await lockScratchRunRows(tx, runId);
        const [lockedRun] = await tx
          .select({ executionAssignmentId: runs.executionAssignmentId })
          .from(runs)
          .where(eq(runs.id, runId));

        if (lockedRun?.executionAssignmentId !== client.assignment.id) {
          throw new MaisterError(
            "CONFLICT",
            "Scratch execution assignment changed during epoch rebind",
            { details: { reason: "pending_recovery" } },
          );
        }

        await recheck(tx);
        await assertRuntimeObjectsReferenceable(tx, [targetObjectId]);

        const [updatedAttachment] = await tx
          .update(scratchAttachments)
          .set({
            value: targetObjectId,
            runtimeObjectId: targetObjectId,
          })
          .where(and(eq(scratchAttachments.id, row.id), eq(scratchAttachments.runId, runId),
            eq(scratchAttachments.messageId, messageId), eq(scratchAttachments.value, row.value)))
          .returning({ id: scratchAttachments.id });
        if (!updatedAttachment) throw new MaisterError("CONFLICT", "Scratch attachment changed during rebind");

        const doneAt = new Date();

        await tx
          .update(scratchTurnInputItems)
          .set({ publicationState: "verified", updatedAt: doneAt })
          .where(eq(scratchTurnInputItems.captureId, provisionalCaptureId));
        await tx
          .update(scratchTurnInputCaptures)
          .set({
            state: "published", leaseToken: null, leaseExpiresAt: null,
            updatedAt: doneAt,
          })
          .where(eq(scratchTurnInputCaptures.id, provisionalCaptureId));
      });

      reboundObjectIds.push(targetObjectId);
      log.info(
        {
          runId,
          messageId,
          assignmentId: client.assignment.id,
          assignmentEpoch: client.assignment.epoch,
          sourceObjectId: source.id,
          targetObjectId,
        },
        "scratch-attachment-epoch-rebound",
      );
    } catch (err) {
      await abandonScratchTurnInputCapture(
        db,
        provisionalCaptureId,
        "abandoned",
        "rebind_commit_failed",
        { client, executionHosts: args.executionHosts, lease },
      );
      throw err;
    }
  }

  const updated = await readOrderedScratchAttachments(db, messageId);

  return {
    attachments: updated.map(toStoredAttachment),
    reboundObjectIds,
  };
}

/**
 * Rebind any prior-epoch Structured Ask answer files (`scratch-ask:<requestId>`)
 * onto the current assignment epoch before dequeueing the queued answer turn.
 * Returns a map from original `media_publications.object_id` -> rebound objectId
 * on the current assignment epoch.
 */
export async function rebindScratchQuestionMediaForEpoch(args: {
  db: Db;
  runId: string;
  messageId: string;
  operationId: string | null;
  client: BoundClient;
  expectedWorkspaceInputDigest?: string | null;
  executionHosts?: ExecutionHosts;
  transportForHost?: RuntimeObjectTransportResolver;
  signal?: AbortSignal;
}): Promise<
  Readonly<{
    overrides: ReadonlyMap<string, string>;
    captureIds: readonly string[];
    rechecks: readonly ((tx: Db) => Promise<void>)[];
    leases: ReadonlyMap<string, ScratchPublicationLease>;
  }>
> {
  const { db, runId, messageId, operationId, client } = args;
  const overrides = new Map<string, string>();
  const captureIds: string[] = [];
  const rechecks: ((tx: Db) => Promise<void>)[] = [];
  const leases = new Map<string, ScratchPublicationLease>();

  if (!operationId?.startsWith("scratch-ask:")) {
    return { overrides, captureIds, rechecks, leases };
  }
  const hitlRequestId = operationId.slice("scratch-ask:".length);

  const rows = await db
    .select({
      use: hitlMediaUses,
      publication: mediaPublications,
      object: executionRuntimeObjects,
    })
    .from(hitlMediaUses)
    .innerJoin(hitlRequests, eq(hitlRequests.id, hitlMediaUses.requestId))
    .innerJoin(
      mediaPublications,
      and(
        eq(mediaPublications.id, hitlMediaUses.publicationId),
        eq(mediaPublications.runId, runId),
      ),
    )
    .innerJoin(
      executionRuntimeObjects,
      and(
        eq(executionRuntimeObjects.id, mediaPublications.objectId),
        eq(executionRuntimeObjects.generation, mediaPublications.generation),
        eq(executionRuntimeObjects.runId, runId),
      ),
    )
    .where(
      and(
        eq(hitlRequests.runId, runId),
        eq(hitlRequests.id, hitlRequestId),
        eq(hitlMediaUses.role, "answer"),
      ),
    )
    .orderBy(asc(hitlMediaUses.fieldId));

  const stale = rows.filter(
    ({ object }) =>
      object.executionAssignmentId !== client.assignment.id ||
      object.assignmentEpoch !== client.assignment.epoch,
  );

  if (stale.length === 0) return { overrides, captureIds, rechecks, leases };

  await assertScratchTurnProvenUnsent(db, runId, messageId);
  const { workspaceId, actorUserId } = await assertWorkspaceEvidenceUnchanged(db, args);

  for (const [idx, { publication, object }] of stale.entries()) {
    if (
      object.state !== "available" ||
      object.executionHostId !== client.host.id ||
      !object.sha256
    ) {
      throw new MaisterError(
        "PRECONDITION",
        "The accepted answer file is unavailable to this Scratch turn",
        { details: { reason: "answer_media_delivery_unavailable" } },
      );
    }

    const targetObjectId = scratchAskRebindObjectId({
      runId,
      assignmentId: client.assignment.id,
      assignmentEpoch: client.assignment.epoch,
      hitlRequestId,
      publicationId: publication.id,
      sha256: object.sha256,
    });
    const turnScopeKey = `rebind-ask:${client.assignment.id}:${hitlRequestId}:${publication.id}`;
    const name =
      typeof publication.sourceWitness.name === "string"
        ? publication.sourceWitness.name
        : object.logicalName;

    const { provisionalCaptureId, recheck, lease } = await republishObjectToCurrentEpoch({
      db,
      runId,
      messageId,
      workspaceId,
      expectedWorkspaceInputDigest: args.expectedWorkspaceInputDigest,
      actorUserId,
      client,
      sourceObject: object,
      targetObjectId,
      turnScopeKey,
      ordinal: idx,
      fileName: name,
      label: name,
      executionHosts: args.executionHosts,
      transportForHost: args.transportForHost,
      signal: args.signal,
    });

    captureIds.push(provisionalCaptureId);
    leases.set(provisionalCaptureId, lease);
    rechecks.push(recheck);
    overrides.set(object.id, targetObjectId);
  }

  return { overrides, captureIds, rechecks, leases };
}
