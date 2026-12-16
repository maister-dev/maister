import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ScratchAttachmentInput, ScratchUploadedFileInput } from "./types";

import path from "node:path";

import { isSafeWorkspaceRelativeFilePath } from "../../../runtime/repository-path";

import { and, eq, inArray } from "drizzle-orm";

import { scratchAttachments } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { readRuntimeObjectContent } from "@/lib/execution-host/runtime-objects";
import { authorizeRunMediaReader } from "@/lib/services/workspace-media";

type Attachment = typeof scratchAttachments.$inferSelect;

function unavailableAttachment(): MaisterError {
  return new MaisterError(
    "PRECONDITION",
    "The source message attachment is unavailable",
    {
      details: { reason: "scratch_branch_attachment_unavailable" },
    },
  );
}

function branchAttachmentPath(
  value: string,
  roots: readonly (string | null)[],
): string {
  if (isSafeWorkspaceRelativeFilePath(value)) return value;
  if (!path.isAbsolute(value)) throw unavailableAttachment();
  for (const root of roots) {
    if (!root) continue;
    const relative = path.relative(root, value);

    if (
      !path.isAbsolute(relative) &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`)
    )
      return relative || ".";
  }
  throw unavailableAttachment();
}

export async function readScratchBranchAttachments(
  db: Db,
  input: {
    runId: string;
    messageId: string;
    userId: string;
    attachmentIds: readonly string[];
    sourceWorktreePath: string | null;
    repoPath: string;
  },
): Promise<{
  attachments: ScratchAttachmentInput[];
  uploadedFiles: ScratchUploadedFileInput[];
}> {
  const attachments: ScratchAttachmentInput[] = [];
  const uploadedFiles: ScratchUploadedFileInput[] = [];

  if (!input.attachmentIds.length) return { attachments, uploadedFiles };
  const rows = await db
    .select()
    .from(scratchAttachments)
    .where(
      and(
        eq(scratchAttachments.runId, input.runId),
        eq(scratchAttachments.messageId, input.messageId),
        inArray(scratchAttachments.id, [...input.attachmentIds]),
      ),
    );
  const byId = new Map<string, Attachment>(rows.map((row) => [row.id, row]));

  if (byId.size !== input.attachmentIds.length) throw unavailableAttachment();
  if (rows.some((row) => row.kind === "uploaded_file"))
    await db.transaction(authorizeRunMediaReader(input.runId, input.userId));

  for (const id of input.attachmentIds) {
    const row = byId.get(id);

    if (!row) throw unavailableAttachment();
    if (row.kind !== "uploaded_file") {
      attachments.push({
        kind: row.kind,
        label: row.label ?? undefined,
        value:
          row.kind === "file_path"
            ? branchAttachmentPath(row.value, [
                input.sourceWorktreePath,
                input.repoPath,
              ])
            : row.value,
      });
      continue;
    }
    const { object, content } = await readRuntimeObjectContent({
      db,
      runId: input.runId,
      objectId: row.value,
    });

    if (
      !row.fileName ||
      !row.mimeType ||
      object.sha256 !== row.sha256 ||
      content.bytes.byteLength !== row.byteSize
    )
      throw unavailableAttachment();
    uploadedFiles.push({
      fileName: row.fileName,
      mimeType: row.mimeType,
      bytes: content.bytes,
      byteSize: content.bytes.byteLength,
      ...(row.sourceProvenance
        ? { sourceProvenance: row.sourceProvenance }
        : {}),
    });
  }

  return { attachments, uploadedFiles };
}
