import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { ScratchVisibility } from "@/lib/scratch-runs/visibility-contract";

import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  sql,
  type SQL,
} from "drizzle-orm";
import pino from "pino";

import { authorDisplayFields } from "./conversations";

import { requireActiveSession, requireProjectRoleForUser } from "@/lib/authz";
import {
  readableKnowledgeRunIds,
  runDisclosureGovernedSql,
} from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import {
  executionAssignments,
  executionHosts,
  flowRevisions,
  flows,
  nodeAttempts,
  runs,
  scratchRuns,
  tasks,
  taskLaunchIntents,
  users,
} from "@/lib/db/schema";
import { buildFlightProgress } from "@/lib/queries/board-progress";
import { scratchRunVisibleSql } from "@/lib/scratch-runs/visibility-sql";
import { assertTaskLaunchReadAuthority } from "@/lib/tasks/launch-authority";

const log = pino({
  name: "product-work-overview",
  level: process.env.LOG_LEVEL ?? "info",
});

type WorkOverviewDb = NodePgDatabase<typeof schema>;

export interface ProductWorkEntry {
  id: string;
  kind: (typeof runs.$inferSelect)["runKind"];
  status: (typeof runs.$inferSelect)["status"];
  task: string | null;
  taskNumber: number | null;
  conversationName: string | null;
  startedAt: Date | null;
  parent: string | null;
  agent: string | null;
  host: string | null;
  queueReason: string | null;
  href: string;
  owner: string | null;
  visibility: ScratchVisibility | null;
  isOwn: boolean;
  authorName: string | null;
  authorInitials: string | null;
  progress: ReturnType<typeof buildFlightProgress>;
}

export interface ProductWorkIntent {
  id: string;
  state: (typeof taskLaunchIntents.$inferSelect)["state"];
  reason: string | null;
  runId: string | null;
  task: string;
  acceptedAt: Date;
}

export interface ProductWorkOverview {
  inProgress: ProductWorkEntry[];
  pending: ProductWorkEntry[];
  intents: ProductWorkIntent[];
  working: ProductWorkEntry[];
}

export async function loadProductWorkOverviewForProjects(
  db: WorkOverviewDb,
  viewerId: string,
  actionableProjectIds: readonly string[],
): Promise<Map<string, ProductWorkOverview>> {
  const result = new Map<string, ProductWorkOverview>();
  const projectIds = [...new Set(actionableProjectIds)];

  for (const projectId of projectIds) {
    result.set(projectId, {
      inProgress: [],
      pending: [],
      intents: [],
      working: [],
    });
  }

  if (projectIds.length === 0) return result;

  const perProjectCap = 25;
  const maxBatchRows = Math.min(projectIds.length * perProjectCap * 2, 2500);

  const queryBatchRuns = (scope: SQL) =>
    db
      .select({
        id: runs.id,
        projectId: runs.projectId,
        kind: runs.runKind,
        status: runs.status,
        node: runs.currentStepId,
        task: tasks.title,
        taskNumber: tasks.number,
        conversationName: scratchRuns.name,
        startedAt: runs.startedAt,
        manifest: sql<unknown>`coalesce(${flowRevisions.manifest}, ${flows.manifest})`,
        parent: runs.parentRunId,
        agent: sql<
          string | null
        >`${runs.agentActivitySnapshot}->>'displayName'`,
        host: executionHosts.displayName,
        queueReason: taskLaunchIntents.reason,
        visibility: scratchRuns.visibility,
        authorUserId: sql<
          string | null
        >`COALESCE(${scratchRuns.createdByUserId}, ${runs.createdByUserId})`,
        authorRawName: users.name,
        authorEmail: users.email,
        governed: runDisclosureGovernedSql({
          id: runs.id,
          knowledgeAccess: runs.knowledgeAccess,
          resultContract: runs.resultContract,
        }),
      })
      .from(runs)
      .leftJoin(
        tasks,
        and(eq(tasks.id, runs.taskId), eq(tasks.projectId, runs.projectId)),
      )
      .leftJoin(
        scratchRuns,
        and(
          eq(scratchRuns.runId, runs.id),
          eq(scratchRuns.projectId, runs.projectId),
        ),
      )
      .leftJoin(
        users,
        sql`${users.id} = COALESCE(${scratchRuns.createdByUserId}, ${runs.createdByUserId})`,
      )
      .leftJoin(flows, eq(flows.id, runs.flowId))
      .leftJoin(flowRevisions, eq(flowRevisions.id, runs.flowRevisionId))
      .leftJoin(
        taskLaunchIntents,
        and(
          eq(taskLaunchIntents.id, runs.taskLaunchIntentId),
          eq(taskLaunchIntents.projectId, runs.projectId),
          eq(taskLaunchIntents.runId, runs.id),
          eq(taskLaunchIntents.state, "run_bound"),
        ),
      )
      .leftJoin(
        executionAssignments,
        and(
          eq(executionAssignments.id, runs.executionAssignmentId),
          eq(executionAssignments.state, "active"),
        ),
      )
      .leftJoin(
        executionHosts,
        eq(executionHosts.id, executionAssignments.executionHostId),
      )
      .where(
        and(
          inArray(runs.projectId, projectIds),
          isNull(runs.companyId),
          isNull(runs.localPackageId),
          scratchRunVisibleSql(viewerId),
          scope,
        ),
      )
      .orderBy(desc(runs.startedAt), desc(runs.id))
      .limit(maxBatchRows);

  const [activeRaw, pendingRaw, workingRaw, intentRaw] = await Promise.all([
    queryBatchRuns(sql`${and(
      isNotNull(tasks.id),
      isNull(runs.parentRunId),
      inArray(runs.status, [
        "Running",
        "NeedsInput",
        "NeedsInputIdle",
        "HumanWorking",
        "Waiting",
        "WaitingOnChildren",
        "Review",
        "Crashed",
      ]),
    )} AND ${runs.executionRole} IS DISTINCT FROM 'auxiliary' AND (${runs.status} <> 'Crashed' OR NOT EXISTS (
      SELECT 1 FROM runs newer WHERE newer.task_id = ${runs.taskId}
        AND (newer.execution_role = 'primary' OR (newer.execution_role IS NULL AND newer.run_kind = 'flow'))
        AND (
          (${runs.executionRole} = 'primary' AND newer.execution_role = 'primary'
            AND (newer.primary_attempt_number, newer.id) > (${runs.primaryAttemptNumber}, ${runs.id}))
          OR (${runs.executionRole} IS DISTINCT FROM 'primary' AND newer.execution_role = 'primary')
          OR (${runs.executionRole} IS DISTINCT FROM 'primary' AND newer.execution_role IS NULL
            AND (newer.started_at, newer.id) > (${runs.startedAt}, ${runs.id}))
        )
    ))`),
    queryBatchRuns(eq(runs.status, "Pending")),
    queryBatchRuns(sql`${runs.status} = 'Running' AND
      (${runs.runKind} <> 'scratch' OR ${scratchRuns.dialogStatus} = 'Running')`),
    db
      .select({
        id: taskLaunchIntents.id,
        projectId: taskLaunchIntents.projectId,
        state: taskLaunchIntents.state,
        reason: taskLaunchIntents.reason,
        runId: taskLaunchIntents.runId,
        task: tasks.title,
        acceptedAt: taskLaunchIntents.acceptedAt,
      })
      .from(taskLaunchIntents)
      .innerJoin(
        tasks,
        and(
          eq(tasks.id, taskLaunchIntents.taskId),
          eq(tasks.projectId, taskLaunchIntents.projectId),
        ),
      )
      .where(
        and(
          inArray(taskLaunchIntents.projectId, projectIds),
          isNull(taskLaunchIntents.runId),
          inArray(taskLaunchIntents.state, ["queued", "preparing", "held"]),
        ),
      )
      .orderBy(desc(taskLaunchIntents.acceptedAt), desc(taskLaunchIntents.id))
      .limit(maxBatchRows),
  ]);

  const allRuns = [...activeRaw, ...pendingRaw, ...workingRaw];
  const governedIds = [
    ...new Set(allRuns.filter((row) => row.governed).map((row) => row.id)),
  ];
  const readable = governedIds.length
    ? await readableKnowledgeRunIds(
        db,
        { kind: "user", userId: viewerId },
        governedIds,
      )
    : new Set<string>();

  const filterAndCap = (rows: typeof activeRaw) => {
    const byProject = new Map<string, typeof activeRaw>();

    for (const row of rows) {
      if (!row.projectId) continue;
      if (row.governed && !readable.has(row.id)) continue;

      const list = byProject.get(row.projectId) ?? [];

      if (list.length < perProjectCap) {
        list.push(row);
        byProject.set(row.projectId, list);
      }
    }

    return byProject;
  };

  const activeByProj = filterAndCap(activeRaw);
  const pendingByProj = filterAndCap(pendingRaw);
  const workingByProj = filterAndCap(workingRaw);

  const visibleRunIds = [
    ...new Set(
      [
        ...[...activeByProj.values()].flat(),
        ...[...pendingByProj.values()].flat(),
        ...[...workingByProj.values()].flat(),
      ].map((r) => r.id),
    ),
  ];

  const attempts = visibleRunIds.length
    ? await db
        .select({
          runId: nodeAttempts.runId,
          nodeId: nodeAttempts.nodeId,
          attempt: nodeAttempts.attempt,
          status: nodeAttempts.status,
          startedAt: nodeAttempts.startedAt,
          endedAt: nodeAttempts.endedAt,
          owner: sql<string | null>`coalesce(${users.name}, ${users.email})`,
        })
        .from(nodeAttempts)
        .leftJoin(users, eq(users.id, nodeAttempts.ownerUserId))
        .where(inArray(nodeAttempts.runId, visibleRunIds))
        .orderBy(desc(nodeAttempts.attempt))
    : [];

  const attemptsByRun = new Map<string, typeof attempts>();

  for (const attempt of attempts) {
    const list = attemptsByRun.get(attempt.runId);

    if (list) list.push(attempt);
    else attemptsByRun.set(attempt.runId, [attempt]);
  }

  const projectRows = (rows: typeof activeRaw): ProductWorkEntry[] =>
    rows.map(
      ({
        manifest,
        node,
        projectId: _projectId,
        governed: _gov,
        visibility,
        authorUserId,
        authorRawName,
        authorEmail,
        ...row
      }) => {
        const currentAttempts = attemptsByRun.get(row.id) ?? [];

        return {
          ...row,
          href: `/${row.kind === "scratch" ? "scratch-runs" : "runs"}/${row.id}`,
          owner:
            currentAttempts.find((attempt) => !attempt.endedAt && attempt.owner)
              ?.owner ?? null,
          visibility: row.kind === "scratch" ? (visibility ?? null) : null,
          ...authorDisplayFields(viewerId, {
            authorUserId,
            authorRawName,
            authorEmail,
          }),
          progress: buildFlightProgress({
            currentStepId: node,
            manifest,
            runStatus: row.status,
            nodeAttempts: currentAttempts,
          }),
        };
      },
    );

  for (const intent of intentRaw) {
    const entry = result.get(intent.projectId);

    if (entry && entry.intents.length < perProjectCap) {
      const { projectId: _pid, ...rest } = intent;

      entry.intents.push(rest);
    }
  }

  for (const projectId of projectIds) {
    const entry = result.get(projectId)!;

    entry.inProgress = projectRows(activeByProj.get(projectId) ?? []);
    entry.pending = projectRows(pendingByProj.get(projectId) ?? []);
    entry.working = projectRows(workingByProj.get(projectId) ?? []);
  }

  return result;
}

export async function getProductWorkOverview(projectId: string) {
  const viewer = await requireActiveSession();
  const access = await requireProjectRoleForUser(
    viewer.id,
    projectId,
    "viewer",
  );

  if (access.role === "viewer")
    return { inProgress: [], pending: [], intents: [], working: [] };
  const db = getDb();
  const started = performance.now();
  const queryRuns = (scope: SQL, before?: { id: string; orderAt: string }) =>
    db
      .select({
        id: runs.id,
        kind: runs.runKind,
        status: runs.status,
        node: runs.currentStepId,
        task: tasks.title,
        taskNumber: tasks.number,
        conversationName: scratchRuns.name,
        startedAt: runs.startedAt,
        orderAt: sql<string>`to_char(${runs.startedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
        manifest: sql<unknown>`coalesce(${flowRevisions.manifest}, ${flows.manifest})`,
        parent: runs.parentRunId,
        agent: sql<
          string | null
        >`${runs.agentActivitySnapshot}->>'displayName'`,
        host: executionHosts.displayName,
        queueReason: taskLaunchIntents.reason,
        visibility: scratchRuns.visibility,
        authorUserId: sql<
          string | null
        >`COALESCE(${scratchRuns.createdByUserId}, ${runs.createdByUserId})`,
        authorRawName: users.name,
        authorEmail: users.email,
        governed: runDisclosureGovernedSql({
          id: runs.id,
          knowledgeAccess: runs.knowledgeAccess,
          resultContract: runs.resultContract,
        }),
      })
      .from(runs)
      .leftJoin(
        tasks,
        and(eq(tasks.id, runs.taskId), eq(tasks.projectId, runs.projectId)),
      )
      .leftJoin(
        scratchRuns,
        and(
          eq(scratchRuns.runId, runs.id),
          eq(scratchRuns.projectId, runs.projectId),
        ),
      )
      .leftJoin(
        users,
        sql`${users.id} = COALESCE(${scratchRuns.createdByUserId}, ${runs.createdByUserId})`,
      )
      .leftJoin(flows, eq(flows.id, runs.flowId))
      .leftJoin(flowRevisions, eq(flowRevisions.id, runs.flowRevisionId))
      .leftJoin(
        taskLaunchIntents,
        and(
          eq(taskLaunchIntents.id, runs.taskLaunchIntentId),
          eq(taskLaunchIntents.projectId, runs.projectId),
          eq(taskLaunchIntents.runId, runs.id),
          eq(taskLaunchIntents.state, "run_bound"),
        ),
      )
      .leftJoin(
        executionAssignments,
        and(
          eq(executionAssignments.id, runs.executionAssignmentId),
          eq(executionAssignments.state, "active"),
        ),
      )
      .leftJoin(
        executionHosts,
        eq(executionHosts.id, executionAssignments.executionHostId),
      )
      .where(
        and(
          eq(runs.projectId, projectId),
          isNull(runs.companyId),
          isNull(runs.localPackageId),
          scratchRunVisibleSql(viewer.id),
          scope,
          before
            ? sql`(${runs.startedAt}, ${runs.id}) < (${before.orderAt}::timestamptz, ${before.id})`
            : undefined,
        ),
      )
      .orderBy(desc(runs.startedAt), desc(runs.id))
      .limit(100);

  async function readCategory(scope: SQL) {
    const visible: Awaited<ReturnType<typeof queryRuns>> = [];
    let last: { id: string; orderAt: string } | undefined;

    do {
      const rows = await queryRuns(scope, last);
      const readable = await readableKnowledgeRunIds(
        db,
        { kind: "user", userId: viewer.id },
        rows.filter((row) => row.governed).map((row) => row.id),
      );

      visible.push(
        ...rows.filter((row) => !row.governed || readable.has(row.id)),
      );
      last = rows.length === 100 ? rows.at(-1) : undefined;
    } while (visible.length < 25 && last);

    return visible.slice(0, 25);
  }

  const [activeRows, pendingRows, workingRows, intentRows] = await Promise.all([
    readCategory(sql`${and(
      isNotNull(tasks.id),
      isNull(runs.parentRunId),
      inArray(runs.status, [
        "Running",
        "NeedsInput",
        "NeedsInputIdle",
        "HumanWorking",
        "Waiting",
        "WaitingOnChildren",
        "Review",
        "Crashed",
      ]),
    )} AND ${runs.executionRole} IS DISTINCT FROM 'auxiliary' AND (${runs.status} <> 'Crashed' OR NOT EXISTS (
      SELECT 1 FROM runs newer WHERE newer.task_id = ${runs.taskId}
        AND (newer.execution_role = 'primary' OR (newer.execution_role IS NULL AND newer.run_kind = 'flow'))
        AND (
          (${runs.executionRole} = 'primary' AND newer.execution_role = 'primary'
            AND (newer.primary_attempt_number, newer.id) > (${runs.primaryAttemptNumber}, ${runs.id}))
          OR (${runs.executionRole} IS DISTINCT FROM 'primary' AND newer.execution_role = 'primary')
          OR (${runs.executionRole} IS DISTINCT FROM 'primary' AND newer.execution_role IS NULL
            AND (newer.started_at, newer.id) > (${runs.startedAt}, ${runs.id}))
        )
    ))`),
    readCategory(eq(runs.status, "Pending")),
    readCategory(sql`${runs.status} = 'Running' AND
      (${runs.runKind} <> 'scratch' OR ${scratchRuns.dialogStatus} = 'Running')`),
    assertTaskLaunchReadAuthority(db, projectId, viewer.id).then(() =>
      db
        .select({
          id: taskLaunchIntents.id,
          state: taskLaunchIntents.state,
          reason: taskLaunchIntents.reason,
          runId: taskLaunchIntents.runId,
          task: tasks.title,
          acceptedAt: taskLaunchIntents.acceptedAt,
        })
        .from(taskLaunchIntents)
        .innerJoin(
          tasks,
          and(
            eq(tasks.id, taskLaunchIntents.taskId),
            eq(tasks.projectId, taskLaunchIntents.projectId),
          ),
        )
        .where(
          and(
            eq(taskLaunchIntents.projectId, projectId),
            isNull(taskLaunchIntents.runId),
            inArray(taskLaunchIntents.state, ["queued", "preparing", "held"]),
          ),
        )
        .orderBy(desc(taskLaunchIntents.acceptedAt), desc(taskLaunchIntents.id))
        .limit(25),
    ),
  ]);

  const visibleIds = [
    ...new Set(
      [...activeRows, ...pendingRows, ...workingRows].map((row) => row.id),
    ),
  ];
  const attempts = visibleIds.length
    ? await db
        .select({
          runId: nodeAttempts.runId,
          nodeId: nodeAttempts.nodeId,
          attempt: nodeAttempts.attempt,
          status: nodeAttempts.status,
          startedAt: nodeAttempts.startedAt,
          endedAt: nodeAttempts.endedAt,
          owner: sql<string | null>`coalesce(${users.name}, ${users.email})`,
        })
        .from(nodeAttempts)
        .leftJoin(users, eq(users.id, nodeAttempts.ownerUserId))
        .where(inArray(nodeAttempts.runId, visibleIds))
        .orderBy(desc(nodeAttempts.attempt))
    : [];
  const attemptsByRun = new Map<string, typeof attempts>();

  for (const attempt of attempts) {
    const items = attemptsByRun.get(attempt.runId);

    if (items) items.push(attempt);
    else attemptsByRun.set(attempt.runId, [attempt]);
  }

  const entries = (rows: typeof activeRows): ProductWorkEntry[] =>
    rows.map(
      ({
        manifest,
        node,
        orderAt: _orderAt,
        governed: _governed,
        visibility,
        authorUserId,
        authorRawName,
        authorEmail,
        ...row
      }) => {
        const currentAttempts = attemptsByRun.get(row.id) ?? [];

        return {
          ...row,
          href: `/${row.kind === "scratch" ? "scratch-runs" : "runs"}/${row.id}`,
          owner:
            currentAttempts.find((attempt) => !attempt.endedAt && attempt.owner)
              ?.owner ?? null,
          visibility: row.kind === "scratch" ? (visibility ?? null) : null,
          ...authorDisplayFields(viewer.id, {
            authorUserId,
            authorRawName,
            authorEmail,
          }),
          progress: buildFlightProgress({
            currentStepId: node,
            manifest,
            runStatus: row.status,
            nodeAttempts: currentAttempts,
          }),
        };
      },
    );
  const inProgress = entries(activeRows);
  const pending = entries(pendingRows);
  const working = entries(workingRows);

  log.debug(
    {
      projectId,
      viewerId: viewer.id,
      counts: {
        inProgress: inProgress.length,
        pending: pending.length,
        waitingReceipts: intentRows.length,
        working: working.length,
      },
      durationMs: performance.now() - started,
    },
    "[FIX] project work loaded",
  );

  return { inProgress, pending, intents: intentRows, working };
}
