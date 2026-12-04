import "server-only";

import type { Db, ExecutionDbTransaction } from "./db";
import type { WorkspaceAttachmentCapture, WorkspaceAttachmentSeal } from "../../../runtime/workspace-change-preview";
import type { MediaPublication, MediaPublicationSource } from "./media-publication-evidence";
import type { NamedVisualEvidence } from "@/lib/media-review/visual-evidence";
import type {
  WorkspaceDiffQuery,
  WorkspaceInputObject,
  WorkspaceGitReview,
  WorkspaceLogPage,
  WorkspaceLogQuery,
} from "../../../runtime/workspace-prepare";

import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";

import { WORKSPACE_CAPTURE_OBJECT_NAME } from "../../../runtime/workspace-change-preview";
import { GIT_OBJECT_ID } from "../../../runtime/wait-head";
import {
  WORKSPACE_LOG_MAX_BYTES,
  WORKSPACE_GIT_CHECKPOINT_PREFIX,
  WORKSPACE_COMMIT_SET_OBJECT_NAME,
  WORKSPACE_LOG_MAX_PAGE_SIZE,
  WORKSPACE_LOG_OBJECT_NAME,
  WORKSPACE_REVIEW_MAX_BYTES,
  WORKSPACE_REVIEW_OBJECT_NAME,
  workspaceEvidenceDigest,
} from "../../../runtime/workspace-prepare";

import { WorkspaceGitReviewFileSchema } from "./workspace-prepare-schema";
import { getActiveAssignment } from "./assignments";
import { createExecutionHosts } from "./client";
import { runEventWakeBus } from "./events/run-wake";
import { reserveMediaPublicationIntent } from "./media-publication-evidence";
import {
  getRuntimeObjectForRun,
  publishRuntimeObject,
  readRuntimeObjectContent,
} from "./runtime-objects";
import {
  captureAddressedWorkspaceAttachment,
  readAddressedWorkspaceDiff,
  readAddressedWorkspaceLog,
  readAddressedWorkspaceStatus,
} from "./workspace-preparation";

import { workspaces } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { readLocalWorktreeMedia } from "@/lib/worktree";

type WorkspaceReview = Readonly<{
  db: Db;
  workspace: typeof workspaces.$inferSelect;
  signal: AbortSignal;
}>;

type WorktreeMediaSelection = Pick<WorkspaceAttachmentCapture["payload"], "intentKey" | "witness" | "path" | "side"> &
  Readonly<{ displayName: string }>;

/** Reserve locally before dispatch so only the corresponding host event can register the object. */
export async function captureAddressedWorkspaceMedia(
  input: WorkspaceReview & Readonly<{
    producerScope: string;
    selection: WorktreeMediaSelection;
    authorize: (tx: ExecutionDbTransaction) => Promise<void>;
    producer?: { attemptId: string; outputName: string; declaredOutput?: true; visualEvidence?: NamedVisualEvidence };
  }>,
): Promise<{ publication: MediaPublication; replayed: boolean; seal: WorkspaceAttachmentSeal }> {
  const { workspace } = input;
  if (workspace.ownershipKind !== "host_owned" || !workspace.executionHostId || !workspace.workspaceGeneration)
    throw new MaisterError("PRECONDITION", "Workspace capture has no retained source", { details: { reason: "workspace_released" } });

  return captureRunWorkspaceMedia(input);
}

export async function captureRunWorkspaceMedia(
  input: Parameters<typeof captureAddressedWorkspaceMedia>[0],
): ReturnType<typeof captureAddressedWorkspaceMedia> {
  const { db, workspace, selection, producerScope, signal, authorize, producer } = input;
  const { baseCommit, executionHostId, runId } = workspace;
  const hosted = workspace.ownershipKind === "host_owned";
  const workspaceGeneration = workspace.workspaceGeneration ?? 1;
  if (!baseCommit || !GIT_OBJECT_ID.test(baseCommit) || workspace.removedAt || (!hosted && producer))
    throw new MaisterError("PRECONDITION", "Workspace capture has no retained source", { details: { reason: "workspace_released" } });

  signal.throwIfAborted();
  const recheck = async (tx: ExecutionDbTransaction): Promise<void> => {
    await authorize(tx);
    if (hosted) return;
    const [current] = await tx.select().from(workspaces).where(and(
      eq(workspaces.id, workspace.id), eq(workspaces.runId, runId), isNull(workspaces.removedAt),
    )).for("share");
    if (current?.ownershipKind !== "legacy_path" || current.worktreePath !== workspace.worktreePath ||
        current.parentRepoPath !== workspace.parentRepoPath || current.baseCommit !== baseCommit)
      throw new MaisterError("CONFLICT", "Workspace capture source changed", { details: { reason: "stale_witness" } });
  };
  const { publication, assignment, replayed } = await db.transaction(async (tx) => {
    await recheck(tx);
    const active = await getActiveAssignment(tx, runId);
    if (!active || (hosted && (active.id !== workspace.preparationAssignmentId || active.executionHostId !== executionHostId)))
      throw new MaisterError("CONFLICT", "Workspace capture has no current assignment", { details: { reason: "stale_witness" } });
    const witness = {
      workspaceId: workspace.id,
      workspaceGeneration,
      witness: selection.witness,
      path: selection.path,
      side: selection.side,
      displayName: selection.displayName,
      base: baseCommit,
      executionHostId: active.executionHostId,
      assignmentId: active.id,
      assignmentEpoch: active.epoch,
    };
    const requestSource = producer
      ? { ...witness, kind: "named_output" as const, attemptId: producer.attemptId, outputName: producer.outputName,
          ...(producer.declaredOutput && { declaredOutput: producer.declaredOutput }) }
      : { ...witness, kind: "workspace_capture" as const };
    const source: MediaPublicationSource = requestSource.kind === "named_output"
      ? { ...requestSource, ...(producer?.visualEvidence ? { visualEvidence: producer.visualEvidence } : {}) }
      : { ...requestSource, visualEvidence: {
          role: selection.side === "base" ? "before" : "after",
          pair: workspaceEvidenceDigest({ workspaceId: workspace.id, workspaceGeneration, witness: selection.witness, path: selection.path }),
        } };
    const receipt = await reserveMediaPublicationIntent(tx, {
      runId, producerScope, intentKey: selection.intentKey, source,
      requestDigest: workspaceEvidenceDigest(requestSource),
    });

    return { assignment: active, ...receipt };
  });
  signal.throwIfAborted();
  const seal = hosted ? await captureAddressedWorkspaceAttachment(db, workspace, {
    commandId: publication.reservedObjectId,
    runId,
    assignmentId: assignment.id,
    assignmentEpoch: assignment.epoch,
    payload: { intentKey: selection.intentKey, path: selection.path, side: selection.side,
      witness: selection.witness, workspaceGeneration, base: baseCommit,
      ...(producer?.declaredOutput && { declaredOutput: producer.declaredOutput }) },
  }) : await (async (): Promise<WorkspaceAttachmentSeal> => {
    const bytes = await readLocalWorktreeMedia({
      workspaceId: workspace.id,
      worktreePath: workspace.worktreePath ?? "",
      parentRepoPath: workspace.parentRepoPath ?? "",
      base: baseCommit,
      selection: { sourceWitness: selection.witness, path: selection.path, side: selection.side },
      signal,
    }).catch((error: unknown) => {
      if (isMaisterError(error) && error.details?.reason === "stale_source")
        throw new MaisterError("CONFLICT", "Workspace capture witness is stale", { details: { reason: "stale_witness" } });
      throw error;
    });
    await db.transaction(recheck);
    const client = await createExecutionHosts({ db }).forAssignment(assignment);
    const { objectId, metadata } = await publishRuntimeObject({
      client, objectId: publication.reservedObjectId, kind: "diagnostic", logicalName: WORKSPACE_CAPTURE_OBJECT_NAME,
      mimeType: "application/octet-stream", retentionClass: "run", bytes,
    });
    if (metadata.generation !== 1 || !metadata.sha256 || metadata.sizeBytes !== bytes.byteLength)
      throw new MaisterError("ACP_PROTOCOL", "Workspace capture seal differs from the uploaded object");

    return { objectId, generation: metadata.generation, sha256: metadata.sha256, byteSize: metadata.sizeBytes };
  })();
  await db.transaction(recheck);

  return { publication, replayed, seal };
}

const logPage = z
  .object({
    head: z.string().regex(GIT_OBJECT_ID),
    commits: z
      .array(
        z
          .object({
            commit: z.string().regex(GIT_OBJECT_ID),
            committedAt: z.string().datetime({ offset: true }),
            subject: z.string(),
          })
          .strict(),
      )
      .max(WORKSPACE_LOG_MAX_PAGE_SIZE),
    nextCursor: z.string().min(1).max(512).nullable(),
  })
  .strict();

const reviewSnapshot = z.strictObject({
  baseCommit: z.string().regex(GIT_OBJECT_ID),
  worktreeTree: z.string().regex(GIT_OBJECT_ID),
  patch: z.string(),
  files: z.array(WorkspaceGitReviewFileSchema),
});

export function addressedCheckpointId(
  ref: string | null | undefined,
): string | null {
  if (!ref?.startsWith(WORKSPACE_GIT_CHECKPOINT_PREFIX)) return null;
  const id = z
    .uuid()
    .safeParse(ref.slice(WORKSPACE_GIT_CHECKPOINT_PREFIX.length));

  return id.success ? id.data : null;
}

/** Read the exact sealed object after its source event has passed catalogue projection. */
export async function readAddressedWorkspacePatch(
  input: WorkspaceReview &
    Readonly<{ range: Omit<WorkspaceDiffQuery, "generation" | "format"> }>,
): Promise<{
  patch: string;
  baseCommit?: string;
  reference: WorkspaceInputObject;
  sizeBytes: number;
}> {
  input.signal.throwIfAborted();
  const { object: reference, baseCommit } = await readAddressedWorkspaceDiff(
    input.db,
    input.workspace,
    input.range,
  );
  if (input.range.checkpointId && !baseCommit)
    throw new MaisterError(
      "ACP_PROTOCOL",
      "The selected supervisor did not identify the patch's base checkpoint",
    );
  const { text: patch, sizeBytes } = await readWorkspaceReviewText(
    input,
    reference,
    {
      logicalName: "workspace-diff.patch",
      mimeType: "text/x-diff",
      maxBytes: 64 * 1024,
      pendingReason: "workspace_diff_pending",
    },
  );

  return { patch, baseCommit, reference, sizeBytes };
}

export async function readAddressedWorkspaceHistory(
  input: WorkspaceReview &
    Readonly<{ page: Omit<WorkspaceLogQuery, "generation"> }>,
): Promise<WorkspaceLogPage> {
  input.signal.throwIfAborted();
  const { object: reference } = await readAddressedWorkspaceLog(
    input.db,
    input.workspace,
    input.page,
  );
  const { text } = await readWorkspaceReviewText(input, reference, {
    logicalName: WORKSPACE_LOG_OBJECT_NAME,
    mimeType: "application/json",
    maxBytes: WORKSPACE_LOG_MAX_BYTES,
    pendingReason: "workspace_log_pending",
  });
  try {
    return logPage.parse(JSON.parse(text));
  } catch {
    throw new MaisterError(
      "ACP_PROTOCOL",
      "The selected supervisor returned invalid Git history",
    );
  }
}

export async function readAddressedWorkspaceCommitSet(
  input: WorkspaceReview & Readonly<{ base: string; head: string }>,
): Promise<{
  text: string;
  reference: WorkspaceInputObject;
  sizeBytes: number;
}> {
  input.signal.throwIfAborted();
  const {
    object: reference,
    baseCommit,
    headCommit,
  } = await readAddressedWorkspaceLog(input.db, input.workspace, {
    base: input.base,
    head: input.head,
  });
  if (baseCommit !== input.base || headCommit !== input.head)
    throw new MaisterError(
      "ACP_PROTOCOL",
      "The selected supervisor returned a different commit set range",
    );
  const content = await readWorkspaceReviewText(input, reference, {
    logicalName: WORKSPACE_COMMIT_SET_OBJECT_NAME,
    mimeType: "text/plain",
    maxBytes: WORKSPACE_LOG_MAX_BYTES,
    pendingReason: "workspace_log_pending",
  });

  return { ...content, reference };
}

export async function readAddressedHeadCommitSet(
  input: WorkspaceReview & Readonly<{ base: string }>,
): ReturnType<typeof readAddressedWorkspaceCommitSet> {
  const { workspace } = await readAddressedWorkspaceStatus(
    input.db,
    input.workspace,
  );
  if (!workspace.observedCommit)
    throw new MaisterError(
      "PRECONDITION",
      "The selected supervisor has no verified HEAD for the commit set",
    );

  return readAddressedWorkspaceCommitSet({
    ...input,
    head: workspace.observedCommit,
  });
}

export async function readAddressedWorkspaceReviewSnapshot(
  input: WorkspaceReview &
    Readonly<{ range: { base: string } | { checkpointId: string } }>,
): Promise<WorkspaceGitReview & { sha256: string }> {
  input.signal.throwIfAborted();
  const { object: reference, baseCommit } = await readAddressedWorkspaceDiff(
    input.db,
    input.workspace,
    {
      ...input.range,
      format: "review",
    },
  );
  const { text } = await readWorkspaceReviewText(input, reference, {
    logicalName: WORKSPACE_REVIEW_OBJECT_NAME,
    mimeType: "application/json",
    maxBytes: WORKSPACE_REVIEW_MAX_BYTES,
    pendingReason: "workspace_diff_pending",
  });
  try {
    const snapshot = reviewSnapshot.parse(JSON.parse(text));
    if (
      snapshot.baseCommit ===
      ("base" in input.range ? input.range.base : baseCommit)
    )
      return { ...snapshot, sha256: reference.sha256 };
  } catch (cause) {
    throw new MaisterError(
      "ACP_PROTOCOL",
      "The selected supervisor returned an invalid review source",
      { cause },
    );
  }

  throw new MaisterError(
    "ACP_PROTOCOL",
    "The selected supervisor returned a different review base",
  );
}

async function readWorkspaceReviewText(
  input: WorkspaceReview,
  reference: WorkspaceInputObject,
  expected: Readonly<{
    logicalName: string;
    mimeType: string;
    maxBytes: number;
    pendingReason: string;
  }>,
): Promise<{ text: string; sizeBytes: number }> {
  const { db, workspace } = input;
  const runId = workspace.runId;
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(10_000)]);
  while (!signal.aborted) {
    const record = await getRuntimeObjectForRun({
      db,
      runId,
      objectId: reference.objectId,
    });
    if (record && record.object.state !== "pending") {
      const object = record.object;
      if (
        object.executionHostId !== workspace.executionHostId ||
        object.sha256 !== reference.sha256 ||
        object.mimeType !== expected.mimeType ||
        object.logicalName !== expected.logicalName ||
        object.kind !== "diagnostic" ||
        object.sizeBytes === null ||
        object.sizeBytes > expected.maxBytes
      )
        throw new MaisterError(
          "ACP_PROTOCOL",
          "The sealed evidence does not match the addressed workspace reference",
        );
      const { content } = await readRuntimeObjectContent({
        db,
        runId,
        objectId: reference.objectId,
        signal,
      });

      return {
        text: new TextDecoder().decode(content.bytes),
        sizeBytes: Number(object.sizeBytes),
      };
    }
    await runEventWakeBus.wait(runId, 2_000, signal);
  }

  throw new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    "The selected host's evidence has not been applied",
    {
      details: { reason: expected.pendingReason },
    },
  );
}
