import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { eq } from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import { runs } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { loadCompanyAssignmentInputForUser } from "@/lib/orchestrator/native-input-read";
import {
  loadRetainedResultForUser,
  retainedResultRevision,
} from "@/lib/run-results/retained-result";
import {
  authorizeProjectScratchRun,
  isRunUnavailableError,
} from "@/lib/scratch-runs/visibility";

export async function loadRetainedResultPageView(
  userId: string,
  runId: string,
  revision: string,
  db: Db = getDb(),
) {
  const [runRow] = await db
    .select({ runKind: runs.runKind })
    .from(runs)
    .where(eq(runs.id, runId));

  if (runRow?.runKind === "scratch") {
    try {
      await authorizeProjectScratchRun(db, runId, userId, "readBoard", {
        authMode: "session",
      });
    } catch (err) {
      if (
        isRunUnavailableError(err) ||
        (isMaisterError(err) && err.code === "UNAUTHORIZED")
      ) {
        return null;
      }
      throw err;
    }
  }

  const input = await loadCompanyAssignmentInputForUser(db, userId, runId);
  // Final result admission rechecks company input/source authority after
  // assembling both views.
  const result = await loadRetainedResultForUser(db, userId, {
    runId,
    revision: retainedResultRevision(revision),
  });

  return result ? { result, input } : null;
}
