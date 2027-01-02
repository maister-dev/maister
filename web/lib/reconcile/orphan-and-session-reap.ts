import "server-only";

import type { SQL } from "drizzle-orm";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type {
  ExecutionHosts,
  SupervisorSessionRecord,
} from "@/lib/execution-host";
import type { WorktreeInfo } from "@/lib/worktree";
import type { ReconcileDbInput } from "./classify";

import { randomUUID } from "node:crypto";

import {
  and,
  asc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  sql,
} from "drizzle-orm";
import pino from "pino";

import {
  sharedAgentWorktreeBranchName,
  sharedAgentWorktreePath,
} from "@/lib/agents/workspace-paths";
import { systemCloseActiveAssignmentsForRun } from "@/lib/assignments/service";
import { getDb } from "@/lib/db/client";
import {
  assignments,
  executionAssignments,
  executionHosts,
  hitlRequests,
  projects,
  runs,
  runSessionIncarnations,
  tasks,
  workspaces,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { readAddressedWorkspaceStatus } from "@/lib/execution-host/workspace-preparation";
import { listGraphOnlyCutoverRunIds } from "@/lib/queries/run-cutover";
import { reconcileClosedFlowNodeQuestions } from "@/lib/runs/flow-question-lifecycle";
import { findSharedTreeWorkspace } from "@/lib/runs/shared-tree";
import { clearC2Claim } from "@/lib/scheduler/c2-eligibility";
import { listWorktrees } from "@/lib/worktree";

import {
  PER_PASS_CONCURRENCY,
  PER_TICK_LIMIT,
  runWithConcurrency,
} from "./candidates";

const log = pino({
  name: "reconcile",
  level: process.env.LOG_LEVEL ?? "info",
});

const STALE_QUEUE_CLAIM_GRACE_MS = 10 * 60 * 1000;
const TERMINAL_ASSIGNMENT_CLEANUP_STATUSES = [
  "Done",
  "Failed",
  "Abandoned",
  "Crashed",
] as const;

export async function checkWorkspaceHandles(args: {
  db: ExecutionDb;
  hosts: ExecutionHosts;
  assignmentScope?: SQL<boolean>;
}): Promise<number> {
  let lost = 0;

  try {
    const rows = await args.db
      .select({
        id: executionAssignments.id,
        runId: executionAssignments.runId,
        executionWorkspaceId: executionAssignments.executionWorkspaceId,
      })
      .from(executionAssignments)
      .innerJoin(runs, eq(runs.id, executionAssignments.runId))
      .where(
        and(
          isNull(runs.agentConversationId),
          eq(executionAssignments.state, "active"),
          isNotNull(executionAssignments.executionWorkspaceId),
          args.assignmentScope,
        ),
      )
      .limit(500);

    await runWithConcurrency(rows, PER_PASS_CONCURRENCY, async (row) => {
      if (!row.executionWorkspaceId) return;
      try {
        const { admin, client } = await args.hosts.executionFor(row.runId, {
          assignmentId: row.id,
        });

        if (client.host.kind === "outbound") {
          const [workspace] = await args.db
            .select()
            .from(workspaces)
            .where(
              and(
                eq(workspaces.executionHostId, client.host.id),
                eq(workspaces.executionWorkspaceId, row.executionWorkspaceId),
                isNull(workspaces.removedAt),
              ),
            )
            .limit(1);

          if (!workspace)
            throw new MaisterError(
              "PRECONDITION",
              "The bound workspace has no retained address",
              {
                details: { reason: "workspace_preparation_pending" },
              },
            );
          await readAddressedWorkspaceStatus(args.db, workspace);

          return;
        }
        const record = await admin.getWorkspace(row.executionWorkspaceId);

        if (record !== null) return;
        lost += 1;
        log.warn(
          {
            runId: row.runId,
            assignmentId: row.id,
            executionWorkspaceId: row.executionWorkspaceId,
          },
          "workspace-handle-lost",
        );
      } catch (error) {
        if (
          isMaisterError(error) &&
          error.details?.httpStatus === 404 &&
          error.details.reason === "resource_not_found"
        ) {
          lost += 1;
          log.warn(
            {
              runId: row.runId,
              assignmentId: row.id,
              executionWorkspaceId: row.executionWorkspaceId,
            },
            "workspace-handle-lost",
          );

          return;
        }
        log.warn(
          {
            runId: row.runId,
            assignmentId: row.id,
            errorType: error instanceof Error ? error.name : typeof error,
          },
          "reconcile: owning host workspace inventory unavailable",
        );
      }
    });
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "reconcile sweep: workspace handle check skipped",
    );
  }

  return lost;
}

export async function stopGraphOnlyCutoverSessions(args: {
  db: ExecutionDb;
  records: readonly SupervisorSessionRecord[];
  hosts: ExecutionHosts;
}): Promise<number> {
  let cutoverRunIds: Set<string>;

  try {
    cutoverRunIds = await listGraphOnlyCutoverRunIds(args.db);
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "[FIX:M43] reconcile could not load D2 cut-over runs — leaving supervisor sessions untouched",
    );

    return 0;
  }

  const candidates = args.records.filter(
    (record) => record.status === "live" && cutoverRunIds.has(record.runId),
  );
  let stopped = 0;

  await runWithConcurrency(candidates, PER_PASS_CONCURRENCY, async (record) => {
    try {
      await (
        await args.hosts.forRun(record.runId, { teardown: true })
      ).deleteSession(record.sessionId);
      stopped += 1;
      log.warn(
        { runId: record.runId, sessionId: record.sessionId },
        "[FIX:M43] stopped stale supervisor session for D2 cut-over run",
      );
    } catch (err) {
      log.warn(
        {
          runId: record.runId,
          sessionId: record.sessionId,
          err: err instanceof Error ? err.message : String(err),
        },
        "[FIX:M43] failed to stop stale supervisor session for D2 cut-over run",
      );
    }
  });

  return stopped;
}

export async function reapAbandonedRunSessions(args: {
  db: ExecutionDb;
  records: readonly SupervisorSessionRecord[];
  stopSession: (record: SupervisorSessionRecord) => Promise<void>;
}): Promise<number> {
  const live = args.records.filter((record) => record.status === "live");
  const liveRunIds = [...new Set(live.map((record) => record.runId))];

  if (liveRunIds.length === 0) return 0;

  let abandonedRunIds: Set<string>;

  try {
    const rows = await args.db
      .select({ id: runs.id })
      .from(runs)
      .where(and(inArray(runs.id, liveRunIds), isNull(runs.agentConversationId), eq(runs.status, "Abandoned")));

    abandonedRunIds = new Set(rows.map((row) => row.id));
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "[reconcile.reap] could not load Abandoned runs — leaving live sessions untouched",
    );

    return 0;
  }

  const candidates = live.filter((record) => abandonedRunIds.has(record.runId));
  let reaped = 0;

  await runWithConcurrency(candidates, PER_PASS_CONCURRENCY, async (record) => {
    try {
      await args.stopSession(record);
      reaped += 1;
      log.warn(
        { runId: record.runId, sessionId: record.sessionId },
        "[reconcile.reap] stopped a live session under an Abandoned run",
      );
    } catch (err) {
      log.warn(
        {
          runId: record.runId,
          sessionId: record.sessionId,
          err: err instanceof Error ? err.message : String(err),
        },
        "[reconcile.reap] failed to stop a live session under an Abandoned run — next tick",
      );
    }
  });

  return reaped;
}

export async function remoteAbandonedRunSessions(
  db: ExecutionDb,
  hosts: ExecutionHosts,
): Promise<SupervisorSessionRecord[]> {
  const candidates = await db
    .select({ runId: runs.id, assignmentId: executionAssignments.id })
    .from(runs)
    .innerJoin(
      executionAssignments,
      eq(runs.executionAssignmentId, executionAssignments.id),
    )
    .innerJoin(
      executionHosts,
      eq(executionAssignments.executionHostId, executionHosts.id),
    )
    .where(
      and(
        isNull(runs.agentConversationId),
        eq(runs.status, "Abandoned"),
        sql`${executionHosts.transport}->>'role' = 'secondary'`,
        inArray(executionAssignments.state, ["active", "released"]),
        exists(
          db
            .select({ id: runSessionIncarnations.id })
            .from(runSessionIncarnations)
            .where(
              and(
                eq(runSessionIncarnations.runId, runs.id),
                eq(
                  runSessionIncarnations.executionAssignmentId,
                  executionAssignments.id,
                ),
                inArray(runSessionIncarnations.state, ["created", "active"]),
              ),
            ),
        ),
      ),
    )
    .orderBy(asc(runs.endedAt), asc(runs.id))
    .limit(PER_TICK_LIMIT);
  const records: SupervisorSessionRecord[] = [];

  await runWithConcurrency(
    candidates,
    PER_PASS_CONCURRENCY,
    async (candidate) => {
      try {
        const client = await hosts.forAssignment({
          id: candidate.assignmentId,
        });

        records.push(...(await client.sessionsForRun()));
      } catch (error) {
        log.warn(
          {
            ...candidate,
            code: isMaisterError(error) ? error.code : undefined,
          },
          "reconcile: remote orphan inventory unavailable; left for retry",
        );
      }
    },
  );

  return records;
}

export async function closeTerminalRunAssignments(
  db: ExecutionDb,
): Promise<number> {
  await reconcileClosedFlowNodeQuestions(db);
  const rows = await db
    .select({ runId: assignments.runId })
    .from(assignments)
    .innerJoin(runs, eq(runs.id, assignments.runId))
    .leftJoin(hitlRequests, eq(hitlRequests.id, assignments.hitlRequestId))
    .where(
      and(
        inArray(assignments.status, ["open", "claimed"]),
        isNull(runs.agentConversationId),
        inArray(runs.status, [...TERMINAL_ASSIGNMENT_CLEANUP_STATUSES]),
        or(
          ne(assignments.actionKind, "agent_question"),
          isNull(hitlRequests.id),
          ne(hitlRequests.activationState, "active"),
          isNotNull(hitlRequests.respondedAt),
          isNotNull(hitlRequests.supersededAt),
        ),
      ),
    )
    .limit(PER_TICK_LIMIT);
  const runIds = [...new Set(rows.map((row) => row.runId))];

  for (const runId of runIds) {
    await systemCloseActiveAssignmentsForRun({
      db,
      runId,
      reason: "terminal run reconciliation",
    });
  }

  if (runIds.length > 0) {
    log.info(
      { runCount: runIds.length },
      "[FIX:M13] terminal run assignments closed by reconcile",
    );
  }

  return runIds.length;
}

export async function sweepStaleQueueClaims(
  db: ExecutionDb,
  now: Date,
  opts?: { beforeClearCandidate?: (taskId: string) => Promise<void> },
): Promise<number> {
  const cutoff = new Date(now.getTime() - STALE_QUEUE_CLAIM_GRACE_MS);
  const staleRows = await db
    .select({
      id: tasks.id,
      queueClaimGeneration: tasks.queueClaimGeneration,
      queueClaimedAt: tasks.queueClaimedAt,
      launchArmedAt: tasks.launchArmedAt,
      targetRevision: tasks.targetRevision,
      flowId: tasks.flowId,
      assignedAgentLinkId: tasks.assignedAgentLinkId,
    })
    .from(tasks)
    .where(
      and(isNotNull(tasks.queueClaimedAt), lt(tasks.queueClaimedAt, cutoff)),
    );

  let clearedCount = 0;

  for (const row of staleRows) {
    if (!row.queueClaimedAt) continue;
    await opts?.beforeClearCandidate?.(row.id);
    const cleared = await clearC2Claim(db, row.id, {
      generation: row.queueClaimGeneration,
      claimedAt: row.queueClaimedAt,
      launchArmedAt: row.launchArmedAt,
      targetRevision: row.targetRevision,
      flowId: row.flowId,
      assignedAgentLinkId: row.assignedAgentLinkId,
    });

    if (cleared) clearedCount += 1;
  }

  if (clearedCount > 0) {
    log.warn(
      { count: clearedCount },
      "reconcile: cleared stale C2 admission claims (claimer crashed before launch)",
    );
  }

  return clearedCount;
}

export async function recoverOrphanSharedTrees(
  opts: {
    db?: ReconcileDbInput;
    listWorktrees?: (repoPath: string) => Promise<WorktreeInfo[]>;
  } = {},
): Promise<number> {
  const db = (opts.db ?? getDb()) as ExecutionDb;
  const worktreesFor = opts.listWorktrees ?? listWorktrees;

  const projectRows = await db
    .select({
      id: projects.id,
      repoPath: projects.repoPath,
      slug: projects.slug,
      branchPrefix: projects.branchPrefix,
      mainBranch: projects.mainBranch,
    })
    .from(projects);

  let recovered = 0;

  for (const project of projectRows) {
    if (project.repoPath === null) continue;
    const rootRows = await db
      .selectDistinct({ rootRunId: runs.rootRunId })
      .from(runs)
      .where(
        and(
          eq(runs.projectId, project.id),
          isNull(runs.agentConversationId),
          eq(runs.workspaceMode, "shared"),
          eq(runs.agentWorkspace, "worktree"),
          isNotNull(runs.rootRunId),
        ),
      );

    if (rootRows.length === 0) continue;

    const onDisk = new Set(
      (await worktreesFor(project.repoPath)).map((w) => w.path),
    );

    for (const { rootRunId } of rootRows) {
      if (!rootRunId) continue;
      if (await findSharedTreeWorkspace(db, rootRunId)) continue;

      const worktreePath = sharedAgentWorktreePath(project.slug, rootRunId);

      if (!onDisk.has(worktreePath)) continue;

      const earliestRows = await db
        .select({ id: runs.id })
        .from(runs)
        .where(
          and(
            eq(runs.rootRunId, rootRunId),
            isNull(runs.agentConversationId),
            eq(runs.workspaceMode, "shared"),
            eq(runs.agentWorkspace, "worktree"),
          ),
        )
        .orderBy(asc(runs.startedAt))
        .limit(1);
      const earliest = earliestRows[0];

      if (!earliest) continue;

      await db
        .insert(workspaces)
        .values({
          id: randomUUID(),
          runId: earliest.id,
          projectId: project.id,
          branch: sharedAgentWorktreeBranchName({
            prefix: project.branchPrefix,
            rootRunId,
          }),
          worktreePath,
          parentRepoPath: project.repoPath,
          baseBranch: project.mainBranch,
          baseCommit: null,
          targetBranch: project.mainBranch,
        })
        .onConflictDoNothing({ target: workspaces.worktreePath });

      recovered += 1;
      log.warn(
        { rootRunId, worktreePath, ownerRunId: earliest.id },
        "reconcile: orphan shared tree recovered — synthetic workspaces row created",
      );
    }
  }

  if (recovered > 0) {
    log.info({ recovered }, "reconcile: orphan shared trees recovered");
  }

  return recovered;
}
