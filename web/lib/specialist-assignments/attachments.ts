import "server-only";

import type { BoundClient } from "@/lib/execution-host/client";
import type { Db } from "@/lib/execution-host/db";
import type { RuntimeObjectContentBlock } from "@/lib/attachments/dialogue-attachments";
import type { DialogueAttachmentSummary } from "@/lib/attachments/dialogue-attachments";

import { eq } from "drizzle-orm";
import pino from "pino";

import {
  listDialogueAttachmentsByOwners,
  materializeDialogueAttachmentsToHost,
  toDialogueAttachmentSummaries,
} from "@/lib/attachments/dialogue-attachments";
import { specialistRunLinks } from "@/lib/db/schema";

const log = pino({
  name: "specialist-assignments.attachments",
  level: process.env.LOG_LEVEL ?? "info",
});

export function buildSpecialistAttachmentUrls(
  assignmentId: string,
  attachmentId: string,
): { previewUrl: string; downloadUrl: string } {
  const base = `/api/specialist-assignments/${encodeURIComponent(assignmentId)}/attachments/${encodeURIComponent(attachmentId)}`;
  return {
    previewUrl: base,
    downloadUrl: `${base}?view=original`,
  };
}

export async function listSpecialistInputAttachmentSummaries(
  db: Db,
  assignmentId: string,
  inputRevision: number,
): Promise<DialogueAttachmentSummary[]> {
  const byRev = await listDialogueAttachmentsByOwners(db, {
    ownerKind: "specialist_input",
    specialistAssignmentId: assignmentId,
    specialistInputRevisions: [inputRevision],
  });
  return toDialogueAttachmentSummaries(byRev.get(String(inputRevision)), (id) =>
    buildSpecialistAttachmentUrls(assignmentId, id),
  );
}

/** Materializes specialist input image attachments onto a linked execution host run. */
export async function materializeSpecialistInputAttachments(
  db: Db,
  input: {
    client: BoundClient;
    runId: string;
    scopeKey: string;
    existingBlockCount?: number;
    signal?: AbortSignal;
  },
): Promise<{
  contentBlocks: RuntimeObjectContentBlock[];
  objectIds: string[];
}> {
  const [link] = await db
    .select({
      assignmentId: specialistRunLinks.assignmentId,
      inputRevision: specialistRunLinks.inputRevision,
    })
    .from(specialistRunLinks)
    .where(eq(specialistRunLinks.runId, input.runId))
    .limit(1);

  if (!link) {
    return { contentBlocks: [], objectIds: [] };
  }

  const materialized = await materializeDialogueAttachmentsToHost(db, {
    client: input.client,
    owner: {
      ownerKind: "specialist_input",
      specialistAssignmentId: link.assignmentId,
      specialistInputRevision: link.inputRevision,
    },
    scopeKey: input.scopeKey,
    existingBlockCount: input.existingBlockCount,
    signal: input.signal,
  });

  if (materialized.contentBlocks.length > 0) {
    log.info(
      {
        assignmentId: link.assignmentId,
        inputRevision: link.inputRevision,
        runId: input.runId,
        attachmentCount: materialized.contentBlocks.length,
      },
      "specialist input attachments materialized to execution host",
    );
  }

  return materialized;
}
