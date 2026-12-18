import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { isDeepStrictEqual } from "node:util";

import { and, asc, eq, isNull } from "drizzle-orm";

import {
  executionRuntimeObjects,
  scratchAttachments,
  scratchTurnInputCaptures,
  scratchTurnInputItems,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { computeScratchTurnManifestDigest } from "@/lib/scratch-runs/canonical-input";

type Item = typeof scratchTurnInputItems.$inferSelect;

function mismatch(field: string): never {
  throw new MaisterError(
    "CONFLICT",
    "Scratch inputs no longer match the accepted manifest",
    {
      details: {
        reason: "unsafe_to_retry",
        mismatch: "turn_input_manifest_mismatch",
        field,
      },
    },
  );
}

/** Hash persisted metadata using the same representation as the original request. */
export function assertScratchManifestItems(
  items: readonly Item[],
  expectedDigest: string,
): void {
  if (!items.length) mismatch("empty");
  const digest = computeScratchTurnManifestDigest(
    items.map((item, ordinal) => {
      if (ordinal !== item.ordinal) mismatch("ordinal");
      const {
        kind,
        label,
        value,
        fileName,
        mimeType,
        byteSize,
        sha256,
        sourceProvenance,
      } = item;

      if (kind !== "uploaded_file") return { ordinal, kind, label, value };
      if (!fileName || !label || !mimeType || byteSize === null || !sha256)
        mismatch("metadata");

      return {
        ordinal,
        kind,
        fileName,
        originalFileName: label,
        mimeType,
        byteSize,
        sha256,
        sourceProvenance,
      };
    }),
  );

  if (digest !== expectedDigest) mismatch("digest");
}

export type ScratchLaunchManifestBinding = Readonly<{
  assignment: Readonly<{
    id: string;
    epoch: number;
    executionHostId: string;
  }>;
  workspace: Readonly<{
    id: string;
    workspaceGeneration: number | null;
  }> | null;
  actorUserId: string;
}>;

/** The create owner must verify what it will consume, including missing and extra ordinals. */
export async function verifyScratchLaunchManifest(
  db: Db,
  runId: string,
  messageId: string | null,
  expectedDigest: string,
  binding: ScratchLaunchManifestBinding,
): Promise<(typeof scratchAttachments.$inferSelect)[]> {
  const [capture] = await db
    .select()
    .from(scratchTurnInputCaptures)
    .where(
      and(
        eq(scratchTurnInputCaptures.runId, runId),
        eq(scratchTurnInputCaptures.turnScopeKey, "launch"),
      ),
    )
    .for("share");

  if (
    !capture ||
    capture.state !== "published" ||
    capture.messageId !== messageId ||
    capture.manifestDigest !== expectedDigest
  )
    mismatch("capture");
  if (
    capture.executionAssignmentId !== binding.assignment.id ||
    capture.assignmentEpoch !== binding.assignment.epoch
  )
    mismatch("assignment");
  if (capture.actorUserId !== binding.actorUserId) mismatch("actor");
  if (binding.workspace === null) {
    if (capture.workspaceId !== null || capture.workspaceGeneration !== null)
      mismatch("workspace");
  } else if (
    capture.workspaceId !== binding.workspace.id ||
    capture.workspaceGeneration !== binding.workspace.workspaceGeneration
  ) {
    mismatch("workspace");
  }

  const items = await db
    .select()
    .from(scratchTurnInputItems)
    .where(eq(scratchTurnInputItems.captureId, capture.id))
    .orderBy(asc(scratchTurnInputItems.ordinal))
    .for("share");

  assertScratchManifestItems(items, expectedDigest);
  const history = await db
    .select({
      attachment: scratchAttachments,
      object: executionRuntimeObjects,
    })
    .from(scratchAttachments)
    .leftJoin(
      executionRuntimeObjects,
      eq(executionRuntimeObjects.id, scratchAttachments.runtimeObjectId),
    )
    .where(
      and(
        eq(scratchAttachments.runId, runId),
        messageId === null
          ? isNull(scratchAttachments.messageId)
          : eq(scratchAttachments.messageId, messageId),
      ),
    )
    .orderBy(asc(scratchAttachments.ordinal))
    .for("share", { of: scratchAttachments });

  if (history.length !== items.length) mismatch("count");
  for (const item of items) {
    const row = history[item.ordinal];

    if (!row || item.publicationState !== "verified") mismatch("publication");
    const { attachment, object } = row;

    if (
      attachment.ordinal !== item.ordinal ||
      attachment.kind !== item.kind ||
      attachment.value !== item.value ||
      attachment.label !== item.label ||
      attachment.runtimeObjectId !== item.runtimeObjectId ||
      attachment.fileName !== item.fileName ||
      attachment.mimeType !== item.mimeType ||
      attachment.byteSize !== item.byteSize ||
      attachment.sha256 !== item.sha256 ||
      !isDeepStrictEqual(attachment.sourceProvenance, item.sourceProvenance)
    )
      mismatch("attachment");
    if (item.kind !== "uploaded_file") continue;
    // The upload ACK seals a pending object. Only its projected event makes it readable.
    if (
      !object ||
      !object.sealedAt ||
      (object.state !== "pending" && object.state !== "available")
    )
      mismatch("availability");
    if (object.kind !== "attachment") mismatch("kind");
    if (
      object.runId !== runId ||
      object.id !== item.value ||
      object.generation !== item.runtimeObjectGeneration
    )
      mismatch("identity");
    if (
      object.executionAssignmentId !== binding.assignment.id ||
      object.assignmentEpoch !== binding.assignment.epoch ||
      object.executionHostId !== binding.assignment.executionHostId
    )
      mismatch("assignment");
    if (object.sha256 !== item.sha256) mismatch("sha256");
    if (item.byteSize === null || object.sizeBytes !== BigInt(item.byteSize))
      mismatch("size");
  }

  return history.map(({ attachment }) => attachment);
}
