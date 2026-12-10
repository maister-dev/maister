import "server-only";

import type { SqlTransaction } from "@/lib/db/sql-types";

import {
  authorizeRunsKnowledgeDisclosure,
  isRunKnowledgeUnavailable,
} from "@/lib/brain/knowledge-run-disclosure";
import { isMaisterError } from "@/lib/errors";

/** Git refs derived from a conversation retain the same source audience as its transcript. */
export async function canReadScratchBranchGit(
  db: SqlTransaction,
  runId: string,
  viewerUserId: string | null,
): Promise<boolean> {
  try {
    await authorizeRunsKnowledgeDisclosure(
      db,
      viewerUserId ? { kind: "user", userId: viewerUserId } : undefined,
      [runId],
    );

    return true;
  } catch (error) {
    if (
      isRunKnowledgeUnavailable(error) ||
      (isMaisterError(error) &&
        (error.code === "UNAUTHORIZED" ||
          error.details?.reason === "native_recipient_required"))
    )
      return false;
    throw error;
  }
}
