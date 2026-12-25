import type { RunRecords } from "./run-fixtures";

import { randomUUID } from "node:crypto";

import { withE2EDb, withE2ETransaction } from "./db";

/** Coordinate the browser callers of the global sweep in this invocation's DB. */
export async function withSystemSweep<T>(
  operation: () => Promise<T>,
): Promise<T> {
  return withE2ETransaction(async (lock) => {
    await lock.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('e2e-system-sweep', 0))",
    );

    return operation();
  });
}

/** A real sweep may tombstone a due workspace. Publish both rows only for this read. */
export async function withRemovalDeadlines(
  history: RunRecords["m19"],
  inspect: () => Promise<void>,
): Promise<void> {
  await withSystemSweep(() =>
    withE2EDb(async (pool) => {
      const warning = randomUUID();
      const due = randomUUID();

      await pool.query(
        `INSERT INTO workspaces
         (id, run_id, project_id, branch, worktree_path, parent_repo_path, scheduled_removal_at)
         VALUES ($1, $2, $3, $4, $5, $6, now() + interval '1 day'),
                ($7, $8, $3, $9, $10, $6, now() - interval '1 day')`,
        [
          warning,
          history.warningRunId,
          history.projectId,
          history.warningBranch,
          `${history.repoPath}/.worktrees/${warning}`,
          history.repoPath,
          due,
          history.dueRunId,
          history.dueBranch,
          `${history.repoPath}/.worktrees/${due}`,
        ],
      );
      try {
        await inspect();
      } finally {
        await pool.query("DELETE FROM workspaces WHERE id IN ($1, $2)", [
          warning,
          due,
        ]);
      }
    }),
  );
}
