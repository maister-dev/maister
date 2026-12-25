import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AgentKind } from "@/lib/agents/kind";
import type { RunResultContract } from "@/lib/run-results/types";

import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import { insertExistingTask } from "./existing-task";

import * as schema from "@/lib/db/schema";
import { isSettledRunStatus } from "@/lib/runs/run-status-sets";

export type WorkbenchRunSeed = {
  parentRepoPath: string;
  worktreePath: string;
  branch: string;
  status?: typeof schema.runs.$inferSelect.status;
  now?: Date;
  agentKind?: AgentKind;
  agentWorkspace?: "none" | "repo_read" | "worktree";
  resultContract?: RunResultContract;
  taskKey?: string;
  // null → a task-less run (no `tasks` row).
  task?: { number: number; title: string } | null;
  publicBranchTemplate?: string;
  targetBranch?: string | null;
  baseBranch?: string | null;
  published?: { branch: string; remote: string; at?: Date } | null;
  prUrl?: string | null;
  prNumber?: number | null;
  prState?: "open" | "merged" | "closed" | null;
  promotionState?: string;
  removedAt?: Date | null;
  archivedBranch?: string | null;
  workspaceMode?: "own" | "shared" | null;
  parentRunId?: string | null;
  // The allocator of a shared writable tree (ADR-102): `shared` + `worktree`,
  // rooted at itself, so siblings join it by `root_run_id = runId`.
  sharedTreeAllocator?: boolean;
} & (
  | { runKind?: "flow" | "agent"; baseCommit?: string | null; scratch?: never }
  | {
      runKind: "scratch";
      baseCommit: string;
      scratch: { createdByUserId: string; targetBranch?: string | null };
    }
);

export type SeededWorkbenchRun = {
  projectId: string;
  taskId: string | null;
  runId: string;
  workspaceId: string;
  taskKey: string;
};

// One project + (optional) task + run + workspace, shaped as the production
// writers leave them. The project's repo path IS the parent clone.
export async function seedWorkbenchRun(
  db: NodePgDatabase,
  seed: WorkbenchRunSeed,
): Promise<SeededWorkbenchRun> {
  if (seed.runKind === "scratch" && (!seed.scratch || !seed.baseCommit))
    throw new Error(
      "seedWorkbenchRun: a scratch run needs seed.scratch and seed.baseCommit for its scratch_runs row",
    );

  const now = seed.now ?? new Date();
  const status = seed.status ?? "Failed";
  const projectId = randomUUID();
  const runId = randomUUID();
  const workspaceId = randomUUID();
  const taskKey =
    seed.taskKey ??
    `W${projectId
      .replace(/[^0-9A-Za-z]/g, "")
      .slice(0, 6)
      .toUpperCase()}`;

  await db.insert(schema.projects).values({
    id: projectId,
    slug: `wg-${projectId.slice(0, 8)}`,
    name: `wg-${projectId.slice(0, 8)}`,
    repoPath: seed.parentRepoPath,
    mainBranch: "main",
    maisterYamlPath: `${seed.parentRepoPath}/maister.yaml`,
    taskKey,
    ...(seed.publicBranchTemplate
      ? { publicBranchTemplate: seed.publicBranchTemplate }
      : {}),
  });

  let taskId: string | null = null;
  const task = seed.task === undefined ? { number: 1, title: "t" } : seed.task;

  if (task !== null) {
    taskId = randomUUID();
    await insertExistingTask(db, {
      attemptNumber: 1,
      id: taskId,
      projectId,
      number: task.number,
      title: task.title,
      prompt: "p",
      status: "InFlight",
    });
  }

  await db.insert(schema.runs).values({
    id: runId,
    projectId,
    taskId,
    flowVersion: "v1.0.0",
    status,
    runKind: seed.runKind ?? "flow",
    agentKind: seed.agentKind ?? null,
    agentWorkspace: seed.agentWorkspace ?? null,
    resultContract: seed.resultContract ?? null,
    workspaceMode: seed.sharedTreeAllocator
      ? "shared"
      : (seed.workspaceMode ?? null),
    ...(seed.sharedTreeAllocator
      ? { agentWorkspace: "worktree", rootRunId: runId }
      : {}),
    parentRunId: seed.parentRunId ?? null,
    startedAt: now,
    endedAt: isSettledRunStatus(status) ? now : null,
    reviewEnteredAt: status === "Review" ? now : null,
  });

  if (seed.runKind === "scratch") {
    await db.insert(schema.scratchRuns).values({
      runId,
      projectId,
      initialPrompt: "p",
      baseBranch: seed.baseBranch ?? "main",
      baseCommit: seed.baseCommit,
      targetBranch: seed.scratch.targetBranch ?? null,
      dialogStatus: "Review",
      createdByUserId: seed.scratch.createdByUserId,
    });
  }

  const published = seed.published ?? null;

  await db.insert(schema.workspaces).values({
    id: workspaceId,
    runId,
    projectId,
    branch: seed.branch,
    worktreePath: seed.worktreePath,
    parentRepoPath: seed.parentRepoPath,
    baseBranch: seed.baseBranch === undefined ? "main" : seed.baseBranch,
    baseCommit: seed.baseCommit ?? null,
    targetBranch: seed.targetBranch === undefined ? "main" : seed.targetBranch,
    prUrl: seed.prUrl ?? null,
    prNumber: seed.prNumber ?? null,
    prState: seed.prState ?? null,
    promotionState: seed.promotionState ?? "none",
    removedAt: seed.removedAt ?? null,
    removalKind: seed.removedAt ? "drop" : null,
    archivedBranch: seed.archivedBranch ?? null,
    archivedAt: seed.archivedBranch ? now : null,
    ...(published
      ? {
          publishedBranch: published.branch,
          publishedRemote: published.remote,
          publishedAt: published.at ?? now,
        }
      : {}),
  });

  return { projectId, taskId, runId, workspaceId, taskKey };
}

export async function workspaceRow(
  db: NodePgDatabase,
  workspaceId: string,
): Promise<typeof schema.workspaces.$inferSelect> {
  const rows = await db
    .select()
    .from(schema.workspaces)
    .where(eq(schema.workspaces.id, workspaceId));

  if (!rows[0]) throw new Error(`Missing fixture workspace: ${workspaceId}`);

  return rows[0];
}

export async function runRow(
  db: NodePgDatabase,
  runId: string,
): Promise<typeof schema.runs.$inferSelect> {
  const rows = await db
    .select()
    .from(schema.runs)
    .where(eq(schema.runs.id, runId));

  if (!rows[0]) throw new Error(`Missing fixture Run: ${runId}`);

  return rows[0];
}

// Every table these suites write, children first.
export const WORKBENCH_GIT_TABLES = [
  "run_sync_attempts",
  "execution_commands",
  "execution_assignments",
  "node_attempts",
  "workspaces",
  "runs",
  "tasks",
  "project_members",
  "projects",
] as const;

export async function clearWorkbenchGitTables(pool: {
  query: (q: string) => Promise<unknown>;
}): Promise<void> {
  for (const table of WORKBENCH_GIT_TABLES) {
    await pool.query(`DELETE FROM "${table}"`);
  }
}
