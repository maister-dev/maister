import type { BoundClient } from "@/lib/execution-host/client";
import type { PublishedTurnInputItem } from "@/lib/scratch-runs/input-publication";

import { deterministicRuntimeObjectId } from "@/lib/execution-host/runtime-objects";
import {
  safeUploadFileName,
  scratchUploadLogicalName,
} from "@/lib/scratch-runs/attachments";

/** Multipart route fixtures keep the real upload calls and use their in-memory staging rows. */
export async function publishRouteUploads(
  client: BoundClient,
  captureId: string,
  items: readonly Record<string, unknown>[],
  staged: ReadonlyMap<string, Buffer>,
  turnScopeKey = "launch",
) {
  const { id: assignmentId, epoch: assignmentEpoch, runId } = client.assignment;
  const uploaded: PublishedTurnInputItem[] = [];
  for (const item of items) {
    if (item.captureId !== captureId || item.kind !== "uploaded_file") continue;
    const itemId = String(item.id);
    const bytes = staged.get(itemId);
    if (!bytes) throw new Error("Missing staged multipart bytes");
    const sha256 = String(item.sha256);
    const fileName = String(item.fileName);
    const safeName = safeUploadFileName(fileName);
    const ordinal = Number(item.ordinal);
    const objectId = deterministicRuntimeObjectId({
      runId,
      sourceKey: `scratch-upload:${assignmentId}:e${assignmentEpoch}:${turnScopeKey}:${ordinal}:${safeName}`,
      sha256,
    });
    const mimeType = String(item.mimeType);
    const byteSize = Number(item.byteSize);
    await client.reserveRuntimeObject({
      objectId,
      kind: "attachment",
      logicalName: scratchUploadLogicalName({
        scope: `${turnScopeKey}-${ordinal}`,
        fileName: safeName,
      }),
      mimeType,
      generation: 1,
      retentionClass: "run",
      sizeBytes: byteSize,
      sha256,
    });
    await client.uploadRuntimeObject({
      objectId,
      generation: 1,
      sha256,
      sizeBytes: byteSize,
      bytes,
    });
    uploaded.push({
      itemId,
      ordinal,
      objectId,
      generation: 1,
      fileName: safeName,
      label: typeof item.label === "string" ? item.label : null,
      mimeType,
      byteSize,
      sha256,
      sourceProvenance: null,
    });
  }
  return {
    outcome: "published" as const, captureId, runId, uploaded,
    lease: { leaseToken: captureId, assignmentId, assignmentEpoch },
  };
}
