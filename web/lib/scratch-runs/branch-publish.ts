import "server-only";

import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { BoundClient } from "@/lib/execution-host";
import type { LocalScratchLaunch } from "./launch-commit";

import { and, eq } from "drizzle-orm";

import { readStagedBranchUploads } from "./branch-history";
import {
  asExecutionDb,
  storedAttachmentValues,
  storeUploadedFiles,
  uploadedObjectIds,
  type ScratchDb,
} from "./service-types";

import { scratchAttachments } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { assertRuntimeObjectsReferenceable } from "@/lib/execution-host/runtime-object-holds";
import {
  metadataAttachmentRow,
  validateScratchAttachments,
} from "@/lib/scratch-runs/attachments";
import { lockScratchRunRows } from "@/lib/scratch-runs/turn-completion";

/** Branch history is copied per message. The final write rechecks the
 * create lease so a successor never duplicates an earlier committed copy. */
export async function publishScratchBranchHistory(args: {
  db: ScratchDb;
  client: BoundClient;
  runId: string;
  branchContext: NonNullable<LocalScratchLaunch["branchContext"]>;
  worktreePath: string;
  projectRepoPath: string;
  assertOwner?: (tx: ExecutionDb) => Promise<void>;
}): Promise<void> {
  const { client, runId, branchContext, worktreePath, projectRepoPath } = args;
  const db = asExecutionDb(args.db);

  for (const row of branchContext.messagesWithAttachments) {
    const copied = async (tx: ExecutionDb) => {
      const existing = await tx
        .select({ id: scratchAttachments.id })
        .from(scratchAttachments)
        .where(
          and(
            eq(scratchAttachments.runId, runId),
            eq(scratchAttachments.messageId, row.childMessageId),
          ),
        );

      if (!existing.length) return false;
      if (existing.length !== row.attachments.length + row.uploadedFiles.length)
        throw new MaisterError(
          "CONFLICT",
          "Scratch branch history is incomplete",
          {
            details: { reason: "unsafe_to_retry" },
          },
        );

      return true;
    };

    if (await copied(db)) continue;
    await args.assertOwner?.(db);
    const copies = await storeUploadedFiles({
      client,
      runId,
      messageId: row.childMessageId,
      scope: row.childMessageId,
      files: await readStagedBranchUploads(worktreePath, row.uploadedFiles),
    });
    const stored = storedAttachmentValues({
      runId,
      messageId: row.childMessageId,
      uploadedAttachments: copies,
      metadataAttachments: validateScratchAttachments(row.attachments, {
        projectRepoPath,
        worktreePath,
      }).map(metadataAttachmentRow),
    });

    await db.transaction(async (tx) => {
      await lockScratchRunRows(tx, runId);
      await args.assertOwner?.(tx);
      if (await copied(tx)) return;
      await assertRuntimeObjectsReferenceable(tx, uploadedObjectIds(stored));
      await tx.insert(scratchAttachments).values(stored);
    });
  }
}
