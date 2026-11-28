import "server-only";

import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { requireActiveSession, requireProjectRoleForUser } from "@/lib/authz";
import {
  assertRunKnowledgeDisclosure,
  isRunKnowledgeUnavailable,
  runDisclosureGovernedSql,
} from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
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
import { assertTaskLaunchReadAuthority } from "@/lib/tasks/launch-authority";

const log = pino({
  name: "product-work-overview",
  level: process.env.LOG_LEVEL ?? "info",
});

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
  const [runRows, intentRows] = await Promise.all([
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
        manifest: sql<unknown>`coalesce(${flowRevisions.manifest}, ${flows.manifest})`,
        parent: runs.parentRunId,
        agent: sql<
          string | null
        >`${runs.agentActivitySnapshot}->>'displayName'`,
        host: executionHosts.displayName,
        queueReason: taskLaunchIntents.reason,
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
          inArray(runs.status, [
            "Pending",
            "Running",
            "NeedsInput",
            "NeedsInputIdle",
            "HumanWorking",
            "Waiting",
            "WaitingOnChildren",
            "Review",
          ]),
        ),
      )
      .orderBy(desc(runs.startedAt), desc(runs.id))
      .limit(100),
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

  const visible = [];

  for (const row of runRows) {
    try {
      if (row.governed)
        await assertRunKnowledgeDisclosure(
          db,
          { kind: "user", userId: viewer.id },
          row.id,
        );
      visible.push(row);
    } catch (error) {
      if (!isRunKnowledgeUnavailable(error)) throw error;
    }
  }
  const visibleIds = visible.map((row) => row.id);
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

  const entries = visible.map(
    ({ manifest, node, governed: _governed, ...row }) => {
      const currentAttempts = attemptsByRun.get(row.id) ?? [];

      return {
        ...row,
        href: `/${row.kind === "scratch" ? "scratch-runs" : "runs"}/${row.id}`,
        owner:
          currentAttempts.find((attempt) => !attempt.endedAt && attempt.owner)
            ?.owner ?? null,
        progress: buildFlightProgress({
          currentStepId: node,
          manifest,
          runStatus: row.status,
          nodeAttempts: currentAttempts,
        }),
      };
    },
  );
  const inProgress = entries
    .filter((row) => row.task && row.status !== "Pending" && !row.parent)
    .slice(0, 25);
  const pending = entries
    .filter((row) => row.status === "Pending")
    .slice(0, 25);
  const working = entries
    .filter((row) => row.status === "Running")
    .slice(0, 25);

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
    "project work loaded",
  );

  return { inProgress, pending, intents: intentRows, working };
}
