import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";

import {
  isOperationalDiagnosisLogicalName,
  OPERATIONAL_DIAGNOSIS_BUDGETS,
} from "../../../../runtime/operational-workspace";
import { workspaceArtifactName } from "../../../../runtime/workspace-prepare";
import { MAX_LOGICAL_OBJECT_BYTES, MAX_OBJECT_RESPONSE_BYTES, STRUCTURED_ASK_UPLOAD_OBJECT_NAME } from "../../../../runtime/object-integrity";
import {
  WORKSPACE_CAPTURE_OBJECT_NAME,
  WORKSPACE_MEDIA_OBJECT_NAME,
} from "../../../../runtime/workspace-change-preview";

import {
  SessionContentReferenceSchema,
  StdoutSegmentMetadataSchema,
} from "../runtime-events";
import {
  reduceRuntimeObjectEvidence,
  RuntimeObjectEvidenceError,
  type RuntimeObjectSeal,
  type RuntimeObjectBinding,
} from "../runtime-object-evidence";
import { hasNativeOutputCommand } from "../runtime-object-intent";
import { carriesWorkspaceGitEvidence, hasRetainedWorkspaceGitOwner, validWorkspacePreviewLifetime, workspaceGitEvidence } from "../workspace-git-evidence";

import { CANONICAL_PROJECTION_CONSUMERS } from "./projection-consumers";
import { runEventWakeBus } from "./run-wake";
import {
  ExecutionEventProjectionError,
  projectExecutionEvents,
  type ExecutionEventProjectorSummary,
  type ExecutionEventProjector,
} from "./projector";

import {
  executionCommands,
  executionAssignments,
  executionRuntimeObjects,
  mediaPublications,
  runs,
  type ExecutionEvent,
} from "@/lib/db/schema";
import {
  RUNTIME_OBJECT_KINDS,
  RUNTIME_OBJECT_RETENTION_CLASSES,
  RUNTIME_OBJECT_STATES,
} from "@/lib/execution-host/types";

export const canonicalRuntimeObjectProjector: ExecutionEventProjector = {
  consumerName: CANONICAL_PROJECTION_CONSUMERS.runtimeObject,
  project: projectRuntimeObject,
  afterCommit(events) {
    for (const event of events)
      if (
        carriesWorkspaceGitEvidence(event.payload ?? {}) ||
        event.payload?.workspaceDeclaredOutput !== undefined ||
        event.payload?.baseOutputObjectId !== undefined ||
        event.payload?.workspaceWorkloadCommandId !== undefined ||
        event.payload?.workspacePreserveCommandId !== undefined ||
        (event.eventType === "runtime_object.available" && event.payload?.logicalName === STRUCTURED_ASK_UPLOAD_OBJECT_NAME) ||
        event.payload?.mediaCaptureCommandId !== undefined
      )
        runEventWakeBus.wake(event.runId);
  },
};
const kinds = new Set<string>(RUNTIME_OBJECT_KINDS);
const retentionClasses = new Set<string>(RUNTIME_OBJECT_RETENTION_CLASSES);
const states = new Set<string>(RUNTIME_OBJECT_STATES);
const sha256 = /^[a-f0-9]{64}$/;

function permanent(message: string): ExecutionEventProjectionError {
  return new ExecutionEventProjectionError(message, true);
}

function stringField(
  payload: Record<string, unknown> | null,
  name: string,
): string {
  const value = payload?.[name];

  if (typeof value !== "string" || value.length === 0) {
    throw permanent(`runtime object event is missing ${name}`);
  }

  return value;
}

function numberField(
  payload: Record<string, unknown> | null,
  name: string,
): number {
  const value = payload?.[name];

  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw permanent(`runtime object event has invalid ${name}`);
  }

  return value;
}

function timestampField(
  payload: Record<string, unknown> | null,
  name: string,
): Date {
  const value = stringField(payload, name);
  const parsed = new Date(value);

  if (Number.isNaN(parsed.getTime())) {
    throw permanent(`runtime object event has invalid ${name}`);
  }

  return parsed;
}

function bindingForEvent(
  event: ExecutionEvent,
  objectId: string,
  generation: number,
): RuntimeObjectBinding {
  if (
    event.source !== "host" ||
    event.ingestDisposition !== "accepted" ||
    !event.executionHostId ||
    !event.executionAssignmentId ||
    event.assignmentEpoch === null
  ) {
    throw permanent(
      "runtime object evidence requires its accepted host assignment fence",
    );
  }

  return {
    objectId,
    generation,
    runId: event.runId,
    executionHostId: event.executionHostId,
    executionAssignmentId: event.executionAssignmentId,
    assignmentEpoch: event.assignmentEpoch,
  };
}

function sealForEvent(event: ExecutionEvent): RuntimeObjectSeal {
  const objectId = stringField(event.payload, "objectId");
  const kind = stringField(event.payload, "kind");
  const logicalName = stringField(event.payload, "logicalName");
  const mimeType = stringField(event.payload, "mimeType");
  const checksum = stringField(event.payload, "sha256");
  const retentionClass = stringField(event.payload, "retentionClass");
  const state = stringField(event.payload, "state");
  const generation = numberField(event.payload, "generation");
  const sizeBytes = numberField(event.payload, "sizeBytes");
  const sealedAt =
    typeof event.payload?.sealedAt === "string"
      ? timestampField(event.payload, "sealedAt")
      : event.occurredAt;

  if (
    !kinds.has(kind) ||
    !retentionClasses.has(retentionClass) ||
    state !== "available" ||
    !sha256.test(checksum) ||
    generation < 1 ||
    sizeBytes < 0 ||
    /[\\/]/.test(logicalName)
  ) {
    throw permanent("runtime object available event has invalid metadata");
  }
  const expiresRaw = event.payload?.expiresAt;
  const expiresAt =
    expiresRaw === null || expiresRaw === undefined
      ? null
      : new Date(String(expiresRaw));

  if (expiresAt && Number.isNaN(expiresAt.getTime())) {
    throw permanent("runtime object available event has invalid expiresAt");
  }
  if ((retentionClass === "ephemeral") !== Boolean(expiresAt)) {
    throw permanent("runtime object retention and expiry disagree");
  }

  return {
    objectId,
    kind: kind as RuntimeObjectSeal["kind"],
    logicalName,
    mimeType,
    sizeBytes,
    sha256: checksum,
    generation,
    retentionClass: retentionClass as RuntimeObjectSeal["retentionClass"],
    state: "available",
    sealedAt: sealedAt.toISOString(),
    expiresAt: expiresAt?.toISOString() ?? null,
  };
}

async function projectAvailable(tx: Db, event: ExecutionEvent): Promise<void> {
  const metadata = sealForEvent(event);

  await reduceRuntimeObjectEvidence(
    tx,
    bindingForEvent(event, metadata.objectId, metadata.generation),
    {
      kind: "seal",
      source: "event",
      eventId: event.id,
      metadata,
    },
  );
}

// Bounded session output is allocated by the exact source command, rather
// than a separate reserve call. Its accepted reference carries the allocation.
async function catalogueContentIntent(
  tx: Db,
  event: ExecutionEvent,
): Promise<void> {
  const metadata = sealForEvent(event);
  const binding = bindingForEvent(
    event,
    metadata.objectId,
    metadata.generation,
  );

  await tx
    .insert(executionRuntimeObjects)
    .values({
      id: binding.objectId,
      runId: binding.runId,
      executionHostId: binding.executionHostId,
      executionAssignmentId: binding.executionAssignmentId,
      assignmentEpoch: binding.assignmentEpoch,
      kind: metadata.kind as (typeof RUNTIME_OBJECT_KINDS)[number],
      logicalName: metadata.logicalName,
      mimeType: metadata.mimeType,
      generation: metadata.generation,
      retentionClass:
        metadata.retentionClass as (typeof RUNTIME_OBJECT_RETENTION_CLASSES)[number],
      state: "pending",
      createdAt: event.occurredAt,
      expiresAt: metadata.expiresAt ? new Date(metadata.expiresAt) : null,
    })
    // Concurrent readers can race on both id and (run_id, id, generation).
    // Arbitrate both indexes, then projectAvailable locks and validates the winner.
    .onConflictDoNothing();
}

async function assertContentCommandFence(
  tx: Db,
  event: ExecutionEvent,
  commandId: string,
): Promise<void> {
  if (
    event.source !== "host" ||
    event.ingestDisposition !== "accepted" ||
    !event.executionHostId ||
    !event.executionAssignmentId ||
    event.assignmentEpoch === null
  ) {
    throw permanent("session content requires accepted host evidence");
  }
  if (
    !event.hostSessionId ||
    !(await hasNativeOutputCommand(tx, {
      runId: event.runId,
      executionHostId: event.executionHostId,
      executionAssignmentId: event.executionAssignmentId,
      assignmentEpoch: event.assignmentEpoch,
      commandId,
      hostSessionId: event.hostSessionId,
    }))
  ) {
    throw permanent(
      "session content has no matching source command and assignment",
    );
  }
}

async function projectState(tx: Db, event: ExecutionEvent): Promise<void> {
  if (
    !event.executionHostId ||
    !event.executionAssignmentId ||
    event.assignmentEpoch === null
  ) {
    throw permanent("runtime object state event is missing its fence");
  }
  const objectId = stringField(event.payload, "objectId");
  const generation = numberField(event.payload, "generation");
  const state = stringField(event.payload, "state");

  if (!states.has(state) || generation < 1) {
    throw permanent("runtime object state event is invalid");
  }
  const deletedAt =
    event.payload?.deletedAt === null || event.payload?.deletedAt === undefined
      ? null
      : timestampField(event.payload, "deletedAt");

  await reduceRuntimeObjectEvidence(
    tx,
    bindingForEvent(event, objectId, generation),
    {
      kind: "state",
      source: "event",
      eventId: event.id,
      state: state as (typeof RUNTIME_OBJECT_STATES)[number],
      deletedAt,
    },
  );
}

async function applyRuntimeObjectEvent(
  tx: Db,
  event: ExecutionEvent,
): Promise<void> {
  if (event.payload?.contentRef !== undefined) {
    const reference = SessionContentReferenceSchema.safeParse(
      event.payload.contentRef,
    );

    if (
      !reference.success ||
      reference.data.hostSessionId !== event.hostSessionId
    ) {
      throw permanent(
        "session content reference has invalid object or session identity",
      );
    }
    // Historical catalogue evidence does not acquire current domain authority.
    // Accepted output remains reconstructible after its assignment is released.
    await assertContentCommandFence(tx, event, reference.data.commandId);
    const contentEvent = { ...event, payload: reference.data };

    await catalogueContentIntent(tx, contentEvent);
    await projectAvailable(tx, contentEvent);

    return;
  }
  if (
    event.eventType !== "runtime_object.available" &&
    event.eventType !== "runtime_object.state"
  ) {
    return;
  }
  if (event.eventType === "runtime_object.available") {
    if (event.payload?.mediaCaptureCommandId !== undefined) {
      const metadata = sealForEvent(event);
      const binding = bindingForEvent(event, metadata.objectId, metadata.generation);
      if (
        event.payload.mediaCaptureCommandId !== metadata.objectId ||
        !z.uuid().safeParse(metadata.objectId).success ||
        event.hostSessionId || metadata.kind !== "diagnostic" ||
        metadata.retentionClass !== "run" || metadata.generation !== 1 ||
        metadata.logicalName !== WORKSPACE_CAPTURE_OBJECT_NAME ||
        metadata.mimeType !== "application/octet-stream" ||
        metadata.sizeBytes === null || metadata.sizeBytes > MAX_OBJECT_RESPONSE_BYTES ||
        carriesWorkspaceGitEvidence(event.payload) ||
        event.payload.workspaceWorkloadCommandId !== undefined ||
        event.payload.workspacePreserveCommandId !== undefined ||
        event.payload.stdoutSegment !== undefined
      ) throw permanent("Workspace capture has invalid seal evidence");
      const [publication] = await tx.select({ source: mediaPublications.sourceWitness })
        .from(mediaPublications)
        .where(and(eq(mediaPublications.reservedObjectId, binding.objectId),
          eq(mediaPublications.runId, binding.runId), inArray(mediaPublications.sourceKind, ["workspace_capture", "named_output"])));
      const source = publication?.source;
      if (!source || source.assignmentId !== binding.executionAssignmentId ||
          source.assignmentEpoch !== binding.assignmentEpoch || source.executionHostId !== binding.executionHostId)
        throw permanent("Workspace capture has no matching reserved publication and assignment");
      await catalogueContentIntent(tx, event);
    }
    if (carriesWorkspaceGitEvidence(event.payload ?? {})) {
      const evidence = workspaceGitEvidence(event.payload ?? {});
      const binding = sealForEvent(event);
      if (
        !evidence || !validWorkspacePreviewLifetime(binding) || event.hostSessionId ||
        !event.executionHostId ||
        !event.executionAssignmentId ||
        event.assignmentEpoch === null ||
        binding.kind !== "diagnostic" ||
        binding.logicalName !== evidence.logicalName ||
        binding.mimeType !== evidence.mimeType ||
        binding.sizeBytes === null ||
        binding.sizeBytes > evidence.maxBytes ||
        event.payload?.workspaceWorkloadCommandId !== undefined ||
        event.payload?.workspacePreserveCommandId !== undefined
      )
        throw permanent("Workspace Git evidence has invalid identity");
      const owned = await hasRetainedWorkspaceGitOwner(tx, {
        runId: event.runId,
        executionHostId: event.executionHostId,
        assignmentId: event.executionAssignmentId,
        assignmentEpoch: event.assignmentEpoch,
        handle: evidence.handle,
        generation: evidence.generation,
      });
      if (!owned)
        throw permanent(
          "Workspace Git evidence has no matching workspace and assignment",
        );
      await catalogueContentIntent(tx, event);
    }
    if (event.payload?.workspaceDeclaredOutput !== undefined) {
      const decl = z
        .strictObject({
          handle: z.string().regex(/^ws_[a-f0-9]{32}$/),
          generation: z.number().int().positive(),
          attemptId: z.string().min(1).max(192),
          promptOrdinal: z.number().int().nonnegative(),
          artifactId: z.string().min(1).max(128),
        })
        .safeParse(event.payload.workspaceDeclaredOutput);
      const binding = sealForEvent(event);
      if (
        !decl.success ||
        event.hostSessionId ||
        !event.executionHostId ||
        !event.executionAssignmentId ||
        event.assignmentEpoch === null ||
        binding.kind !== "diagnostic" ||
        binding.retentionClass !== "run" ||
        binding.generation !== 1 ||
        binding.sizeBytes === null ||
        binding.sizeBytes > MAX_LOGICAL_OBJECT_BYTES ||
        binding.logicalName === WORKSPACE_MEDIA_OBJECT_NAME ||
        binding.logicalName === WORKSPACE_CAPTURE_OBJECT_NAME ||
        binding.logicalName === STRUCTURED_ASK_UPLOAD_OBJECT_NAME ||
        binding.logicalName.startsWith("scratch-upload-") ||
        carriesWorkspaceGitEvidence(event.payload ?? {}) ||
        event.payload.workspaceWorkloadCommandId !== undefined ||
        event.payload.baseOutputObjectId !== undefined ||
        event.payload.mediaCaptureCommandId !== undefined ||
        event.payload.stdoutSegment !== undefined
      ) {
        throw permanent("Workspace declared output has invalid identity");
      }
      const owned = await hasRetainedWorkspaceGitOwner(tx, {
        runId: event.runId,
        executionHostId: event.executionHostId,
        assignmentId: event.executionAssignmentId,
        assignmentEpoch: event.assignmentEpoch,
        handle: decl.data.handle,
        generation: decl.data.generation,
      });
      if (!owned) {
        throw permanent(
          "Workspace declared output has no matching workspace and assignment",
        );
      }
      await catalogueContentIntent(tx, event);
    }
    if (event.payload?.baseOutputObjectId !== undefined) {
      const baseId = z.string().uuid().safeParse(event.payload.baseOutputObjectId);
      const binding = sealForEvent(event);
      if (
        !baseId.success ||
        !event.executionHostId ||
        !event.executionAssignmentId ||
        event.assignmentEpoch === null ||
        binding.generation !== 1 ||
        binding.sizeBytes === null ||
        binding.sizeBytes > MAX_LOGICAL_OBJECT_BYTES ||
        carriesWorkspaceGitEvidence(event.payload ?? {}) ||
        event.payload.workspaceDeclaredOutput !== undefined ||
        event.payload.workspaceWorkloadCommandId !== undefined ||
        event.payload.mediaCaptureCommandId !== undefined ||
        event.payload.stdoutSegment !== undefined
      ) {
        throw permanent("Output revision has invalid identity");
      }
      const [baseObj] = await tx
        .select({ kind: executionRuntimeObjects.kind, logicalName: executionRuntimeObjects.logicalName })
        .from(executionRuntimeObjects)
        .where(
          and(
            eq(executionRuntimeObjects.id, baseId.data),
            eq(executionRuntimeObjects.runId, event.runId),
            eq(executionRuntimeObjects.executionHostId, event.executionHostId),
            eq(executionRuntimeObjects.executionAssignmentId, event.executionAssignmentId),
            eq(executionRuntimeObjects.assignmentEpoch, event.assignmentEpoch),
          ),
        )
        .limit(1);
      if (!baseObj || baseObj.kind !== binding.kind || baseObj.logicalName !== binding.logicalName) {
        throw permanent("Output revision has no matching base declaration");
      }
      await catalogueContentIntent(tx, event);
    }
    if (event.payload?.workspaceWorkloadCommandId !== undefined) {
      const commandId = z
        .string()
        .uuid()
        .safeParse(event.payload.workspaceWorkloadCommandId);
      if (!commandId.success || event.hostSessionId || !event.executionHostId ||
          !event.executionAssignmentId || event.assignmentEpoch === null || event.payload.kind !== "diagnostic" ||
          event.payload.workspacePreserveCommandId !== undefined)
        throw permanent("Workspace workload output has invalid identity");
      const [source] = await tx
        .select({ payload: executionCommands.payload })
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.id, commandId.data),
            eq(executionCommands.kind, "workspace.run"),
            eq(executionCommands.runId, event.runId),
            eq(executionCommands.executionHostId, event.executionHostId),
            eq(
              executionCommands.executionAssignmentId,
              event.executionAssignmentId,
            ),
            eq(executionCommands.assignmentEpoch, event.assignmentEpoch),
          ),
        );
      if (!source)
        throw permanent(
          "Workspace workload output has no matching command and assignment",
        );
      const seal = sealForEvent(event);
      const keys = source.payload.artifactKeys;
      const declared = Array.isArray(keys) && keys.some((key) =>
        typeof key === "string" && workspaceArtifactName(commandId.data, key) === seal.logicalName);
      const standard = seal.logicalName === "workload-result.json"
        ? seal.mimeType === "application/json"
        : ["workload-stdout.txt", "workload-stderr.txt"].includes(seal.logicalName) && seal.mimeType === "text/plain";
      if (!standard && (!declared || seal.generation !== 1 || seal.retentionClass !== "run" ||
          seal.sizeBytes === null || seal.sizeBytes > MAX_LOGICAL_OBJECT_BYTES ||
          !["application/json", "text/plain", "application/octet-stream"].includes(seal.mimeType)))
        throw permanent("Workspace workload output has no matching file declaration");
      await catalogueContentIntent(tx, event);
    }
    if (event.payload?.workspacePreserveCommandId !== undefined) {
      const commandId = z
        .string()
        .uuid()
        .safeParse(event.payload.workspacePreserveCommandId);
      const seal = sealForEvent(event);
      if (
        !commandId.success ||
        event.hostSessionId ||
        !event.executionHostId ||
        !event.executionAssignmentId ||
        event.assignmentEpoch === null ||
        seal.kind !== "diagnostic" ||
        seal.retentionClass !== "run" ||
        seal.generation !== 1 ||
        seal.mimeType !== "application/x-ndjson" ||
        !isOperationalDiagnosisLogicalName(seal.logicalName) ||
        seal.sizeBytes === null ||
        seal.sizeBytes > OPERATIONAL_DIAGNOSIS_BUDGETS.maxPartBytes ||
        event.payload.mediaCaptureCommandId !== undefined ||
        carriesWorkspaceGitEvidence(event.payload) ||
        event.payload.workspaceWorkloadCommandId !== undefined ||
        event.payload.stdoutSegment !== undefined
      ) {
        throw permanent(
          "Operational diagnostic archive object has invalid seal evidence",
        );
      }
      // Hole 4: Intentionally do NOT require workspaces.removed_at IS NULL so
      // lagging projection arriving after stageCRelease completes cleanly.
      const [source] = await tx
        .select({ payload: executionCommands.payload })
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.id, commandId.data),
            eq(executionCommands.kind, "workspace.preserve"),
            eq(executionCommands.runId, event.runId),
            eq(executionCommands.executionHostId, event.executionHostId),
            eq(
              executionCommands.executionAssignmentId,
              event.executionAssignmentId,
            ),
            eq(executionCommands.assignmentEpoch, event.assignmentEpoch),
          ),
        );
      if (!source || source.payload.disposition !== "diagnostic_archive") {
        throw permanent(
          "Operational diagnostic archive object has no matching workspace.preserve command and assignment",
        );
      }
      await catalogueContentIntent(tx, event);
    }
    if (event.payload?.stdoutSegment !== undefined) {
      const segment = StdoutSegmentMetadataSchema.safeParse(
        event.payload.stdoutSegment,
      );

      if (
        !segment.success ||
        !event.hostSessionId ||
        event.payload.kind !== "raw_transcript" ||
        event.payload.logicalName !== "stdout-overflow.ndjson" ||
        event.payload.mimeType !== "application/x-ndjson" ||
        segment.data.capturedBytes !== event.payload.sizeBytes
      )
        throw permanent("stdout segment allocation is invalid");
      await assertContentCommandFence(tx, event, segment.data.commandId);
      await catalogueContentIntent(tx, event);
    }
    await projectAvailable(tx, event);
  } else {
    await projectState(tx, event);
  }
}

export async function projectRuntimeObject(
  tx: Db,
  event: ExecutionEvent,
): Promise<void> {
  try {
    await applyRuntimeObjectEvent(tx, event);
  } catch (error) {
    if (error instanceof RuntimeObjectEvidenceError)
      throw permanent(
        error.reason === "identity_conflict" ||
          error.reason === "declaration_conflict" ||
          error.reason === "seal_conflict"
          ? "runtime object available event conflicts with immutable metadata"
          : `runtime object evidence refused: ${error.reason}`,
      );
    throw error;
  }
}

export async function projectCanonicalRuntimeObjects(input: {
  db: Db;
  runId: string;
  now?: Date;
  batchSize?: number;
}): Promise<ExecutionEventProjectorSummary> {
  return projectExecutionEvents({
    db: input.db,
    runId: input.runId,
    now: input.now,
    batchSize: input.batchSize,
    projector: canonicalRuntimeObjectProjector,
  });
}

export async function projectPendingCanonicalRuntimeObjects(input: {
  db: Db;
  batchSize?: number;
}): Promise<number> {
  const canonicalRuns = await input.db.select({ id: runs.id }).from(runs);
  let projected = 0;

  for (const run of canonicalRuns) {
    const summary = await projectCanonicalRuntimeObjects({
      db: input.db,
      runId: run.id,
      batchSize: input.batchSize,
    });

    projected += summary.projected;
  }

  return projected;
}
