import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { sql } from "drizzle-orm";

import {
  assertScratchRunVisibleForActor,
  unavailableScratchRun,
} from "./visibility";

import {
  authorizeRunsKnowledgeDisclosure,
  isRunKnowledgeUnavailable,
} from "@/lib/brain/knowledge-run-disclosure";
import { MaisterError } from "@/lib/errors";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";

/** Retain the project grant and the source visibility policy through branch admission. */
export async function assertScratchBranchAdmission(
  tx: Db,
  input: { projectId: string; sourceRunId: string; userId: string },
): Promise<void> {
  const { projectId, sourceRunId, userId } = input;

  if (
    !(await lockProjectWriteGrant(tx, projectId, userId, [
      "launchRun",
      "readRepoFiles",
    ]))
  )
    throw new MaisterError(
      "UNAUTHORIZED",
      "Starting a branch requires project launch and repository access",
    );
  const sources = await tx.execute(sql`
    WITH RECURSIVE ancestors(id) AS (
      SELECT ${sourceRunId}::text UNION
      SELECT s.branch_source_run_id FROM scratch_runs s JOIN ancestors ON s.run_id=ancestors.id
        WHERE s.branch_source_run_id IS NOT NULL
    )
    SELECT s.run_id FROM scratch_runs s JOIN ancestors ON s.run_id=ancestors.id
      WHERE s.project_id=${projectId} ORDER BY s.run_id FOR SHARE OF s
  `);

  if (!sources.rows.some((row) => row.run_id === sourceRunId))
    throw unavailableScratchRun();
  await assertScratchRunVisibleForActor(tx, sourceRunId, userId);
  try {
    await authorizeRunsKnowledgeDisclosure(tx, { kind: "user", userId }, [
      sourceRunId,
    ]);
  } catch (error) {
    if (isRunKnowledgeUnavailable(error)) throw unavailableScratchRun();
    throw error;
  }
}
