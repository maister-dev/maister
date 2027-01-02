import "server-only";

import type { SQL } from "drizzle-orm";
import type { RunKind, Workspace } from "@/lib/db/schema";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { StateTransitionResult } from "@/lib/runs/state-transitions";

import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import pino from "pino";

import {
  executionAssignments,
  executionCommands,
  librarianConversations,
  librarianTurns,
  nodeAttempts,
  projects,
  runMessages,
  runs,
  RUN_SYNC_TERMINAL_PHASES,
  runSyncAttempts,
  spaceDiscussionTurns,
  workspaces,
} from "@/lib/db/schema";
import { hasPendingTakeoverResume } from "@/lib/flows/graph/ledger";
import {
  childObligationCounts,
  hasUnobservedChildOutcome,
} from "@/lib/orchestrator/child-obligations";
import { loadActiveRunSessionsByRunId } from "@/lib/runs/active-run-session";
import { TERMINAL_RUN_STATUSES } from "@/lib/runs/run-status-sets";
import { crashRunningRun } from "@/lib/runs/state-transitions";

import { mostRecentMs } from "./classify";

const log = pino({
  name: "reconcile",
  level: process.env.LOG_LEVEL ?? "info",
});

export const PER_TICK_LIMIT = 100;
export const PER_PASS_CONCURRENCY = 4;

export function runStepKey(runId: string, stepId: string | null): string {
  return `${runId}\u0000${stepId ?? ""}`;
}

export type CandidateRow = {
  runId: string;
  runKind: RunKind;
  status: string;
  retainedSpecialistWait?: boolean;
  companyId?: string | null;
  assignmentId: string | null;
  acpSessionId: string | null;
  currentStepId: string | null;
  resumeStartedAt: Date | null;
  runStartedAt: Date | null;
  flowId: string | null;
  flowRevisionId: string | null;
  parentRunId: string | null;
  taskId: string | null;
  worktreePath: string | null;
  workspaceOwnership: Workspace["ownershipKind"] | null;
  workspaceRemovedAt: Date | null;
  projectId: string | null;
  repoPath: string | null;
  activeSyncAttempt: boolean;
};

export async function runWithConcurrency<T>(
  items: ReadonlyArray<T>,
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const workers: Promise<void>[] = [];

  async function worker(): Promise<void> {
    while (true) {
      const idx = cursor++;

      if (idx >= items.length) return;
      await fn(items[idx]);
    }
  }

  for (let i = 0; i < Math.min(limit, items.length); i++) {
    workers.push(worker());
  }
  await Promise.all(workers);
}

async function latestAttemptStartedAt(
  db: ExecutionDb,
  runId: string,
): Promise<Date | null> {
  const rows = await db
    .select({ startedAt: nodeAttempts.startedAt })
    .from(nodeAttempts)
    .where(eq(nodeAttempts.runId, runId))
    .orderBy(desc(nodeAttempts.startedAt))
    .limit(1);

  return rows[0]?.startedAt ?? null;
}

async function latestScratchMessageAt(
  db: ExecutionDb,
  runId: string,
): Promise<Date | null> {
  const rows = await db
    .select({ createdAt: runMessages.createdAt })
    .from(runMessages)
    .where(and(eq(runMessages.runId, runId), eq(runMessages.role, "user")))
    .orderBy(desc(runMessages.createdAt))
    .limit(1);

  return rows[0]?.createdAt ?? null;
}

async function activeLibrarianTurnStartedAt(
  db: ExecutionDb,
  runId: string,
): Promise<Date | null> {
  const rows = await db
    .select({
      startedAt: librarianTurns.startedAt,
      admittedAt: librarianTurns.admittedAt,
    })
    .from(librarianTurns)
    .innerJoin(
      librarianConversations,
      eq(librarianConversations.id, librarianTurns.conversationId),
    )
    .where(
      and(
        eq(librarianConversations.runId, runId),
        inArray(librarianTurns.status, ["admitted", "running"]),
      ),
    )
    .limit(1);

  return rows[0]?.startedAt ?? rows[0]?.admittedAt ?? null;
}

export type GraceAnchor = {
  at: Date | null;
  source: "started_at" | "run_messages" | "node_attempts" | "librarian_turn";
};

export async function resolveGraceAnchor(
  db: ExecutionDb,
  cand: { runId: string; runKind: string; runStartedAt: Date | null },
): Promise<GraceAnchor> {
  if (cand.runKind === "agent") {
    return { at: cand.runStartedAt, source: "started_at" };
  }
  if (cand.runKind === "librarian") {
    return {
      at: await activeLibrarianTurnStartedAt(db, cand.runId),
      source: "librarian_turn",
    };
  }
  if (cand.runKind === "space_librarian") {
    const rows = await db
      .select({
        startedAt: spaceDiscussionTurns.startedAt,
        createdAt: spaceDiscussionTurns.createdAt,
      })
      .from(spaceDiscussionTurns)
      .where(
        and(
          eq(spaceDiscussionTurns.runId, cand.runId),
          inArray(spaceDiscussionTurns.status, ["queued", "running"]),
        ),
      )
      .limit(1);

    return {
      at: rows[0]?.startedAt ?? rows[0]?.createdAt ?? cand.runStartedAt,
      source: "librarian_turn",
    };
  }
  if (cand.runKind === "scratch") {
    const at = await latestScratchMessageAt(db, cand.runId);

    return at
      ? { at, source: "run_messages" }
      : { at: cand.runStartedAt, source: "started_at" };
  }

  return {
    at: await latestAttemptStartedAt(db, cand.runId),
    source: "node_attempts",
  };
}

export async function parentStatusOf(
  db: ExecutionDb,
  parentRunId: string,
): Promise<string | null> {
  const rows = await db
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, parentRunId))
    .limit(1);

  return rows[0]?.status ?? null;
}

export async function hasPendingChildren(
  db: ExecutionDb,
  parentRunId: string,
): Promise<boolean> {
  return (
    (await childObligationCounts(db, parentRunId)).pending > 0 ||
    (await hasUnobservedChildOutcome(db, parentRunId))
  );
}

async function isTakeoverReturnCandidate(
  db: ExecutionDb,
  runId: string,
): Promise<boolean> {
  if (await hasPendingTakeoverResume(runId, "", db)) {
    return true;
  }

  const [runRow] = await db
    .select({ currentStepId: runs.currentStepId })
    .from(runs)
    .where(eq(runs.id, runId))
    .limit(1);

  if (!runRow?.currentStepId) return false;

  const openHumanRework = await db
    .select({ id: nodeAttempts.id })
    .from(nodeAttempts)
    .where(
      and(
        eq(nodeAttempts.runId, runId),
        eq(nodeAttempts.nodeId, runRow.currentStepId),
        isNull(nodeAttempts.ownerUserId),
        eq(nodeAttempts.status, "Running"),
        isNull(nodeAttempts.endedAt),
        sql`${nodeAttempts.actionCompletion}->>'source' = 'human_rework'`,
      ),
    )
    .limit(1);

  return openHumanRework.length > 0;
}

export type CliDriverObservation = {
  status: string;
  currentStepId: string | null;
  assignmentId: string | null;
  token: string | null;
  active: boolean;
  addressedWorkloadOwned: boolean;
  resumeStartedAt: Date | null;
  startedAt: Date | null;
};

export async function observeCliDriver(
  db: ExecutionDb,
  runId: string,
): Promise<CliDriverObservation | null> {
  const [driver] = await db
    .select({
      status: runs.status,
      currentStepId: runs.currentStepId,
      assignmentId: runs.executionAssignmentId,
      token: runs.flowDriverToken,
      active: sql<boolean>`coalesce(${runs.flowDriverToken} IS NOT NULL
      AND ${runs.flowDriverLeaseExpiresAt} > clock_timestamp()
      AND ${executionAssignments.state} = 'active', false)`,
      addressedWorkloadOwned: sql<boolean>`coalesce(${executionAssignments.state} = 'active'
      AND (
        EXISTS (
          SELECT 1 FROM ${executionCommands}
          WHERE ${executionCommands.runId} = ${runs.id}
            AND ${executionCommands.executionAssignmentId} = ${runs.executionAssignmentId}
            AND ${executionCommands.kind} = 'workspace.run'
            AND ${executionCommands.state} IN ('queued', 'delivering', 'accepted', 'succeeded', 'failed')
        )
        OR EXISTS (
          SELECT 1 FROM ${nodeAttempts}
          WHERE ${nodeAttempts.runId} = ${runs.id}
            AND ${nodeAttempts.nodeId} = ${runs.currentStepId}
            AND ${nodeAttempts.executionAssignmentId} = ${runs.executionAssignmentId}
            AND ${nodeAttempts.status} = 'Running'
            AND ${nodeAttempts.endedAt} IS NULL
            AND ${nodeAttempts.actionCompletion} IS NOT NULL
        )
      ), false)`,
      resumeStartedAt: runs.resumeStartedAt,
      startedAt: runs.startedAt,
    })
    .from(runs)
    .leftJoin(
      executionAssignments,
      and(
        eq(executionAssignments.id, runs.executionAssignmentId),
        eq(executionAssignments.runId, runs.id),
      ),
    )
    .where(eq(runs.id, runId))
    .limit(1);

  return driver ?? null;
}

export async function crashUnownedCli(
  db: ExecutionDb,
  cand: CandidateRow,
  observed: CliDriverObservation | null,
  graceSeconds: number,
  now: () => Date,
): Promise<StateTransitionResult> {
  return db.transaction(async (tx) => {
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, cand.runId))
      .for("update");
    const current = await observeCliDriver(tx, cand.runId);
    const lost = { ok: false, reason: "status-guard-mismatch" } as const;

    if (
      !current ||
      !observed ||
      current.status !== cand.status ||
      current.currentStepId !== cand.currentStepId ||
      current.assignmentId !== observed.assignmentId ||
      current.active ||
      current.addressedWorkloadOwned
    ) {
      log.info(
        {
          runId: cand.runId,
          assignmentId: current?.assignmentId,
          token: current?.token,
          active: current?.active,
        },
        "reconcile-cli-driver-preserved",
      );

      return lost;
    }
    const anchor = await resolveGraceAnchor(tx, {
      ...cand,
      runStartedAt: current.startedAt,
    });
    const anchorMs = mostRecentMs(current.resumeStartedAt, anchor.at);

    if (anchorMs !== null && (now().getTime() - anchorMs) / 1000 < graceSeconds)
      return lost;

    return crashRunningRun(cand.runId, "cli-not-retry-safe", {
      db: tx,
      fromStatuses: [cand.status],
    });
  });
}

async function loadActiveSyncAttemptRunIds(
  db: ExecutionDb,
  runIds: string[],
): Promise<Set<string>> {
  if (runIds.length === 0) return new Set();
  const rows = await db
    .selectDistinct({ runId: runSyncAttempts.runId })
    .from(runSyncAttempts)
    .where(
      and(
        inArray(runSyncAttempts.runId, runIds),
        notInArray(runSyncAttempts.phase, [...RUN_SYNC_TERMINAL_PHASES]),
      ),
    );

  return new Set(rows.map((r) => r.runId));
}

export async function loadCandidates(
  db: ExecutionDb,
  runScope?: SQL<boolean>,
): Promise<CandidateRow[]> {
  const retainedSpecialistWait = sql<boolean>`(${runs.status}='NeedsInput' AND ${runs.runKind}='agent'
    AND ${runs.executionAssignmentId} IS NOT NULL
    AND EXISTS(SELECT 1 FROM specialist_run_links link WHERE link.run_id=${runs.id}
      AND (link.work_witness IS NOT NULL OR (link.work_id IS NULL AND link.role IN ('specialist','continuation'))))
    AND EXISTS(SELECT 1 FROM run_session_incarnations incarnation WHERE incarnation.run_id=${runs.id}
      AND incarnation.execution_assignment_id=${runs.executionAssignmentId} AND incarnation.state IN ('created','active')))`;
  const orphanedParent = sql<boolean>`(${runs.parentRunId} IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM runs AS parent
    WHERE parent.id=${runs.parentRunId}
      AND parent.status NOT IN (${sql.join(
        TERMINAL_RUN_STATUSES.map((status) => sql`${status}`),
        sql`, `,
      )})
  ))`;
  const projectRows = await db
    .select({ id: projects.id, repoPath: projects.repoPath })
    .from(projects);

  const all: CandidateRow[] = [];

  for (const project of projectRows) {
    const rows = await db
      .select({
        runId: runs.id,
        runKind: runs.runKind,
        status: runs.status,
        retainedSpecialistWait,
        assignmentId: runs.executionAssignmentId,
        currentStepId: runs.currentStepId,
        resumeStartedAt: runs.resumeStartedAt,
        runStartedAt: runs.startedAt,
        flowId: runs.flowId,
        flowRevisionId: runs.flowRevisionId,
        parentRunId: runs.parentRunId,
        taskId: runs.taskId,
        worktreePath: workspaces.worktreePath,
        workspaceOwnership: workspaces.ownershipKind,
        workspaceRemovedAt: workspaces.removedAt,
      })
      .from(runs)
      .leftJoin(workspaces, eq(workspaces.runId, runs.id))
      .where(
        and(
          eq(runs.projectId, project.id),
          isNull(runs.agentConversationId),
          runScope,
          or(
            inArray(runs.status, ["Running", "WaitingOnChildren"]),
            retainedSpecialistWait,
          ),
        ),
      )
      .orderBy(asc(runs.startedAt))
      .limit(PER_TICK_LIMIT);

    const orphanRows = await db
      .select({
        runId: runs.id,
        runKind: runs.runKind,
        status: runs.status,
        retainedSpecialistWait: sql<boolean>`false`,
        assignmentId: runs.executionAssignmentId,
        currentStepId: runs.currentStepId,
        resumeStartedAt: runs.resumeStartedAt,
        runStartedAt: runs.startedAt,
        flowId: runs.flowId,
        flowRevisionId: runs.flowRevisionId,
        parentRunId: runs.parentRunId,
        taskId: runs.taskId,
        worktreePath: workspaces.worktreePath,
        workspaceOwnership: workspaces.ownershipKind,
        workspaceRemovedAt: workspaces.removedAt,
      })
      .from(runs)
      .leftJoin(workspaces, eq(workspaces.runId, runs.id))
      .where(
        and(
          eq(runs.projectId, project.id),
          isNull(runs.agentConversationId),
          runScope,
          inArray(runs.status, [
            "Pending",
            "Waiting",
            "NeedsInput",
            "NeedsInputIdle",
            "Review",
            "HumanWorking",
          ]),
          sql`NOT ${retainedSpecialistWait}`,
          orphanedParent,
        ),
      )
      .orderBy(asc(runs.startedAt))
      .limit(PER_TICK_LIMIT);

    const combined = [...rows, ...orphanRows];
    const activeByRun = await loadActiveRunSessionsByRunId(
      db,
      combined.map((row) => row.runId),
    );

    for (const row of combined) {
      if (await isTakeoverReturnCandidate(db, row.runId)) continue;

      if (
        project.repoPath === null &&
        row.workspaceOwnership === "legacy_path"
      ) {
        log.warn(
          {
            projectId: project.id,
            runId: row.runId,
            reason: "project_binding_required",
          },
          "reconcile refused a local workspace for a remote project",
        );
        continue;
      }
      all.push({
        ...row,
        acpSessionId: activeByRun.get(row.runId)?.acpSessionId ?? null,
        projectId: project.id,
        repoPath: project.repoPath,
        activeSyncAttempt: false,
      });
    }
  }

  const projectlessRows = await db
    .select({
      runId: runs.id,
      runKind: runs.runKind,
      status: runs.status,
      retainedSpecialistWait,
      companyId: runs.companyId,
      assignmentId: runs.executionAssignmentId,
      currentStepId: runs.currentStepId,
      resumeStartedAt: runs.resumeStartedAt,
      runStartedAt: runs.startedAt,
      flowId: runs.flowId,
      flowRevisionId: runs.flowRevisionId,
      parentRunId: runs.parentRunId,
      taskId: runs.taskId,
      worktreePath: workspaces.worktreePath,
      workspaceOwnership: workspaces.ownershipKind,
      workspaceRemovedAt: workspaces.removedAt,
    })
    .from(runs)
    .leftJoin(workspaces, eq(workspaces.runId, runs.id))
    .where(
      and(
        isNull(runs.projectId),
        isNull(runs.agentConversationId),
        runScope,
        or(
          inArray(runs.status, ["Running", "WaitingOnChildren"]),
          retainedSpecialistWait,
          and(
            isNotNull(runs.companyId),
            eq(runs.status, "Pending"),
            orphanedParent,
          ),
        ),
      ),
    )
    .orderBy(asc(runs.startedAt))
    .limit(PER_TICK_LIMIT);

  const activeProjectless = await loadActiveRunSessionsByRunId(
    db,
    projectlessRows.map((row) => row.runId),
  );

  for (const row of projectlessRows) {
    if (await isTakeoverReturnCandidate(db, row.runId)) continue;

    all.push({
      ...row,
      acpSessionId: activeProjectless.get(row.runId)?.acpSessionId ?? null,
      projectId: null,
      repoPath: null,
      activeSyncAttempt: false,
    });
  }

  const syncActive = await loadActiveSyncAttemptRunIds(
    db,
    all.map((c) => c.runId),
  );

  for (const cand of all) {
    if (syncActive.has(cand.runId)) cand.activeSyncAttempt = true;
  }

  return all;
}
