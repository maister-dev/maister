import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import {
  readScratchEvidence,
  scratchSelectedEvidenceSchema,
} from "@/lib/knowledge-learning/scratch-evidence";
import { authorizeProjectScratchRun } from "@/lib/scratch-runs/visibility";

export async function loadAuthorizedScratchLessonEvidence(
  userId: string,
  runId: string,
  evidenceId: string,
  db: Db = getDb(),
) {
  let auth;

  try {
    auth = await authorizeProjectScratchRun(
      db,
      runId,
      userId,
      "readScratchRun",
    );
  } catch (error: unknown) {
    if (isMaisterError(error)) return null;
    throw error;
  }

  if (!auth.visibility) return null;

  const selected = scratchSelectedEvidenceSchema.safeParse(
    evidenceId.startsWith("message:")
      ? { messageId: evidenceId.slice("message:".length) }
      : /^result:[1-9][0-9]*$/.test(evidenceId)
        ? { resultRevision: Number(evidenceId.slice("result:".length)) }
        : null,
  );

  if (!selected.success) return null;

  try {
    const [evidence] = await db.transaction((tx) =>
      readScratchEvidence(
        tx,
        { runId, userId },
        auth.visibility === "private" ? "personal" : "project",
        selected.data,
      ),
    );

    return evidence ?? null;
  } catch (error: unknown) {
    if (
      isMaisterError(error) &&
      (error.code === "PRECONDITION" || error.code === "UNAUTHORIZED")
    ) {
      return null;
    }
    throw error;
  }
}
