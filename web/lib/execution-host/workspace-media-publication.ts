import "server-only";

import type { WorkspaceAttachmentSeal } from "../../../runtime/workspace-change-preview";
import type { Db, ExecutionDbTransaction } from "./db";
import type { MediaPublication } from "./media-publication-evidence";

import { WORKSPACE_CAPTURE_OBJECT_NAME } from "../../../runtime/workspace-change-preview";
import { InvalidRecording, recordingMediaTypeForPath, validateRecording } from "../../../runtime/recording-media";

import { sealRetainedCapture } from "./workspace-retained-capture";
import { bindMediaPublicationSeal } from "./media-publication-evidence";
import {
  retainedPassiveMediaType,
} from "./media-representation";
import {
  getRuntimeObjectForRun,
  readRuntimeObjectContent,
} from "./runtime-objects";

import { MaisterError } from "@/lib/errors";

/** A canonical capture becomes available only once Web verifies its original media bytes. */
export async function settleWorkspaceMedia(
  input: Readonly<{
    db: Db;
    publication: MediaPublication;
    authorize: (tx: ExecutionDbTransaction) => Promise<void>;
    signal: AbortSignal;
    hostSeal?: WorkspaceAttachmentSeal;
  }>,
): Promise<MediaPublication> {
  const { db, publication, authorize, signal, hostSeal } = input;
  const { runId, reservedObjectId: objectId, sourceWitness } = publication;
  const path = sourceWitness.path;
  if (
    (publication.sourceKind !== "workspace_capture" &&
      publication.sourceKind !== "named_output") ||
    typeof path !== "string"
  )
    throw new MaisterError("PRECONDITION", "Attachment source is unavailable", {
      details: { reason: "resource_unavailable" },
    });
  await db.transaction(authorize);
  if (publication.state === "available") return publication;

  const entry = await getRuntimeObjectForRun({ db, runId, objectId });
  const object = entry?.object;
  if (object?.state === "pending" && object.lastError?.reason === "capture_rejected")
    throw new MaisterError("CONFLICT", "The owner rejected this workspace capture", {
      details: { reason: "stale_witness" },
    });
  if (!entry || object?.state !== "available" || !object.sourceEventId)
    return publication;
  if (
    object.logicalName !== WORKSPACE_CAPTURE_OBJECT_NAME ||
    object.retentionClass !== "run" || object.expiresAt !== null ||
    !object.sha256 ||
    object.sizeBytes === null ||
    object.executionHostId !== sourceWitness.executionHostId ||
    object.executionAssignmentId !== sourceWitness.assignmentId ||
    object.assignmentEpoch !== sourceWitness.assignmentEpoch ||
    (hostSeal &&
      (hostSeal.objectId !== objectId ||
        hostSeal.generation !== object.generation ||
        hostSeal.sha256 !== object.sha256 ||
        BigInt(hostSeal.byteSize) !== object.sizeBytes))
  )
    throw new MaisterError(
      "CONFLICT",
      "Capture receipt conflicts with its canonical object",
      { details: { reason: "seal_conflict" } },
    );

  const { content } = await readRuntimeObjectContent({
    db,
    runId,
    objectId,
    signal,
    expected: entry,
    authorizeWindow: () => db.transaction(authorize),
  });
  const bytes = Buffer.from(content.bytes);
  let verifiedMediaType: string = await retainedPassiveMediaType(path, bytes);
  const recordingType = recordingMediaTypeForPath(path);
  const recordingRequired = sourceWitness.visualEvidence &&
    typeof sourceWitness.visualEvidence === "object" &&
    "role" in sourceWitness.visualEvidence && sourceWitness.visualEvidence.role === "recording";
  if (recordingRequired && !recordingType)
    throw new MaisterError("CONFIG", "The named recording output requires WebM or MP4", {
      details: { reason: "invalid_media" },
    });
  if (recordingType) {
    try {
      validateRecording(bytes, recordingType);
      verifiedMediaType = recordingType;
    } catch (error) {
      if (!(error instanceof InvalidRecording)) throw error;
      if (recordingRequired) throw new MaisterError("PRECONDITION", error.message, {
        details: { reason: "invalid_media" },
      });
    }
  }
  const { generation, sha256, sizeBytes } = object;

  return db.transaction(async (tx) => {
    await authorize(tx);

    const result = await bindMediaPublicationSeal(tx, publication, {
      generation,
      sha256,
      sizeBytes,
      verifiedMediaType,
    });
    if (result.state === "available" && publication.sourceKind === "workspace_capture")
      await sealRetainedCapture(tx, publication);
    return result;
  });
}
