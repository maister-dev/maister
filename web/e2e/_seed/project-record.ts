import type { Pool, PoolClient } from "pg";

import path from "node:path";

import { resolveTestWorktreesRoot } from "@/test-support/worktree-test-root";

// For persisted read models. A scenario exercising Git must provision a real worktree.
export async function insertProjectRecord(
  pool: Pool | PoolClient,
  project: Readonly<{
    id: string;
    slug: string;
    name: string;
    taskKey: string;
    nextTaskNumber: number;
  }>,
): Promise<string> {
  const repoPath = path.join(
    resolveTestWorktreesRoot("e2e", process.env),
    "fixtures",
    project.id,
  );

  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, maister_yaml_path, task_key, next_task_number)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      project.id,
      project.slug,
      project.name,
      repoPath,
      path.join(repoPath, "maister.yaml"),
      project.taskKey,
      project.nextTaskNumber,
    ],
  );

  return repoPath;
}
