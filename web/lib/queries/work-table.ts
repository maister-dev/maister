import "server-only";

/**
 * The `/work` read model (ADR-170 · `STG-08`, `STG-09`).
 *
 * One batched pass over every task the reader can see, across projects, whether
 * or not it has ever launched a run. The board's batching, not its per-project
 * scope: every derived value is read set-at-a-time keyed on the ids already in
 * hand, so the statement count is a function of the SHAPE of the read model and
 * not of how many rows come back (`STG-08`, asserted by `IT-STG-08`).
 *
 * Scope is `getVisibleProjectIds` and nothing else (`STG-09`). The route's
 * project/stage filters narrow the returned set in memory rather than in SQL —
 * a filter is a view over the one comparable list, not a different query, and
 * that is also what keeps the statement count flat.
 */

import type { GlobalRole, RunStatus } from "@/lib/db/schema";
import type { ReadinessState } from "@/lib/flows/graph/readiness-core";
import type {
  PromotedKind,
  WorkInFlightStage,
  WorkProgress,
  WorkStage,
} from "@/lib/work/stage";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNull,
  max,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import pino from "pino";

import { automaticArmStateSql, boardTaskPredicate } from "@/lib/tasks/qualification-predicates";
import { getDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import {
  buildFlightProgress,
  type ProgressNodeAttempt,
} from "@/lib/queries/board-progress";
import { visibleFlowNodeQuestion } from "@/lib/queries/hitl";
import {
  latestWorkRunOrder,
  primaryWorkRunFilter,
} from "@/lib/queries/latest-work-run-order";
import { computeReadinessByRun } from "@/lib/queries/readiness-batch";
import { getVisibleProjectIds } from "@/lib/queries/visible-projects";
import { queryTokensByTaskIds } from "@/lib/runs/cost-rollups";
import { getOpenRelationBlockers } from "@/lib/social/relations";
import {
  ATTACHMENT_CAPACITY_WAIT_REASON,
  intentAttachmentCapacityAvailableSql,
} from "@/lib/scheduler/attachment-capacity";
import { countOpenBlockingClarificationsByTask } from "@/lib/tasks/clarification-gate";
import { resolveAllowAgentAutoLaunch } from "@/lib/tasks/queue-settings";
import {
  classifyTaskLaunchStatus,
  type TaskLaunchStatusCode,
} from "@/lib/tasks/task-next-action";
import { RUN_STATUS_VALUES } from "@/lib/runs/run-status-values";
import {
  deriveWorkStage,
  isWorkInFlight,
  workStageForRun,
} from "@/lib/work/stage";
import {
  countWorkInFlightByStage,
  type WorkInFlightCounts,
} from "@/lib/work/stage-counts";

const {
  actorIdentities,
  agentProjectLinks,
  agents,
  assignments,
  flows,
  hitlRequests,
  nodeAttempts,
  projects,
  runs,
  taskLaunchIntents,
  tasks,
  users,
  workspaces,
} = schema;

const log = pino({
  name: "queries-work-table",
  level: process.env.LOG_LEVEL ?? "info",
});

export interface WorkTableResult {
  rows: WorkTableRow[];
  /**
   * How many projects the reader can see at all. An empty `rows` means two very
   * different things — "you belong to nothing" and "nothing matched" — and the
   * page must be able to say which without asking a second query.
   */
  projectCount: number;
}

export interface WorkTableUser {
  id: string;
  role: GlobalRole;
}

/**
 * Who the row is parked on. `you` is the reader; `person` is a named someone
 * else; `anyone` is an open request nobody has been assigned. The distinction
 * comes from the HITL assignment's actor identity — there is no role concept in
 * the flow DSL to read one from.
 */
export interface WorkTableWaitingOn {
  kind: "you" | "person" | "anyone";
  name: string | null;
  since: Date;
}

export interface WorkTableBlocker {
  taskId: string;
  keyRef: string;
}

export interface WorkTableRow {
  taskId: string;
  number: number;
  keyRef: string;
  title: string;
  projectId: string;
  projectSlug: string;
  projectName: string;
  stage: WorkStage;
  blocked: boolean;
  clarificationPending: boolean;
  promotedKind: PromotedKind | null;
  progress: WorkProgress | null;
  runId: string | null;
  runStatus: RunStatus | null;
  readiness: ReadinessState | null;
  waitingOn: WorkTableWaitingOn | null;
  blockers: WorkTableBlocker[];
  tokens: number;
  lastActivityAt: Date;
  assignedAgentName?: string | null;
  launchBlockerReason?: string | null;
  launchStatus?: TaskLaunchStatusCode | null;
}

function progressOfSpine(
  spine: ReturnType<typeof buildFlightProgress>["spine"],
): WorkProgress | null {
  if (spine.length === 0) return null;

  return {
    done: spine.filter((segment) => segment.state === "done").length,
    total: spine.length,
  };
}

type WorkDb = NodePgDatabase<typeof schema>;

const DESK_WORK_ROWS = 12;
const inFlightStatuses = RUN_STATUS_VALUES.filter((status) =>
  isWorkInFlight(workStageForRun(status, false)),
);

function compareWorkActivity(
  a: Pick<WorkTableRow, "lastActivityAt" | "keyRef">,
  b: Pick<WorkTableRow, "lastActivityAt" | "keyRef">,
): number {
  return (
    b.lastActivityAt.getTime() - a.lastActivityAt.getTime() ||
    a.keyRef.localeCompare(b.keyRef)
  );
}

interface DeskWorkTable extends WorkTableResult {
  stageCounts: WorkInFlightCounts;
  visibleCount: number;
}

/** Count the full in-flight population, then hydrate only the visible Desk rows. */
export async function getDeskWorkTable(
  user: WorkTableUser,
  activeStage: WorkInFlightStage | null,
): Promise<DeskWorkTable> {
  return getDb().transaction(
    async (tx) => {
      const projectIds = await getVisibleProjectIds(user.id, user.role, tx);
      const candidates = projectIds.length
        ? await deskWorkCandidates(tx, projectIds)
        : [];
      const visible = candidates.filter(
        ({ stage }) => activeStage === null || stage === activeStage,
      );
      const selected = visible
        .sort(compareWorkActivity)
        .slice(0, DESK_WORK_ROWS);
      const rows = selected.length
        ? await readWorkRows(
            tx,
            user,
            projectIds,
            inArray(
              tasks.id,
              selected.map((row) => row.taskId),
            ),
          )
        : [];

      return {
        rows,
        projectCount: projectIds.length,
        stageCounts: countWorkInFlightByStage(candidates),
        visibleCount: visible.length,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

async function deskWorkCandidates(client: WorkDb, projectIds: string[]) {
  // Apply the status filter outside DISTINCT ON: a settled retry supersedes
  // an earlier in-flight Run. A task without a workspace-backed Flow is backlog or settled.
  const latest = client
    .selectDistinctOn([runs.taskId], {
      taskId: sql<string>`${tasks.id}`.as("work_task_id"),
      runId: runs.id,
      projectId: tasks.projectId,
      number: tasks.number,
      taskKey: projects.taskKey,
      status: runs.status,
      endedAt: runs.endedAt,
      startedAt: runs.startedAt,
      removedAt: workspaces.removedAt,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(runs, eq(runs.taskId, tasks.id))
    .leftJoin(workspaces, eq(workspaces.runId, runs.id))
    .where(
      and(
        inArray(tasks.projectId, projectIds),
        boardTaskPredicate(),
        primaryWorkRunFilter(),
      ),
    )
    .orderBy(...latestWorkRunOrder)
    .as("latest");
  const lastAttempt = client
    .select({ startedAt: max(nodeAttempts.startedAt) })
    .from(nodeAttempts)
    .where(eq(nodeAttempts.runId, latest.runId));
  const candidates = await client
    .select({
      taskId: latest.taskId,
      projectId: latest.projectId,
      number: latest.number,
      taskKey: latest.taskKey,
      status: latest.status,
      removedAt: latest.removedAt,
      lastActivityAt:
        sql`coalesce(${lastAttempt}, ${latest.endedAt}, ${latest.startedAt})`.mapWith(
          runs.startedAt,
        ),
    })
    .from(latest)
    .where(inArray(latest.status, inFlightStatuses));

  return candidates.flatMap((row) => {
    const stage = workStageForRun(row.status, row.removedAt !== null);

    return isWorkInFlight(stage)
      ? [{ ...row, stage, keyRef: `${row.taskKey}-${row.number}` }]
      : [];
  });
}

export async function getWorkTable(
  user: WorkTableUser,
): Promise<WorkTableResult> {
  const client = getDb();
  const projectIds = await getVisibleProjectIds(user.id, user.role, client);
  const rows = projectIds.length
    ? await readWorkRows(
        client,
        user,
        projectIds,
        inArray(tasks.projectId, projectIds),
      )
    : [];

  return { rows, projectCount: projectIds.length };
}

async function readWorkRows(
  client: WorkDb,
  user: WorkTableUser,
  projectIds: string[],
  taskScope: SQL,
): Promise<WorkTableRow[]> {
  const startedAt = Date.now();
  // leftJoin on flows for the same reason the board does it: a flowless
  // simple-intent task is still work, and still belongs in the table.
  const taskRows = await client
    .select({
      taskId: tasks.id,
      projectId: tasks.projectId,
      number: tasks.number,
      title: tasks.title,
      status: tasks.status,
      stage: tasks.stage,
      triageStatus: tasks.triageStatus,
      queuePaused: tasks.queuePaused,
      launchMode: tasks.launchMode,
      launchArmedAt: tasks.launchArmedAt,
      automaticArmState: automaticArmStateSql(),
      assignedAgentLinkId: tasks.assignedAgentLinkId,
      linkTaskParticipation: agentProjectLinks.taskParticipation,
      qualificationStale: sql<boolean>`(${tasks.currentQualificationId} IS NULL AND EXISTS(
        SELECT 1 FROM task_qualifications q
        WHERE q.task_id = ${tasks.id}
          AND q.publication_state = 'accepted'
          AND q.input_revision < ${tasks.qualificationInputRevision}
      ))`,
      createdAt: tasks.createdAt,
      flowManifest: flows.manifest,
      assignedAgentName: agents.name,
    })
    .from(tasks)
    .leftJoin(flows, eq(flows.id, tasks.flowId))
    .leftJoin(
      agentProjectLinks,
      eq(agentProjectLinks.id, tasks.assignedAgentLinkId),
    )
    .leftJoin(agents, eq(agents.id, agentProjectLinks.agentId))
    .where(and(taskScope, boardTaskPredicate()));

  if (taskRows.length === 0) {
    return [];
  }

  const projectRows = await client
    .select({
      id: projects.id,
      slug: projects.slug,
      name: projects.name,
      taskKey: projects.taskKey,
      taskQueueSettings: projects.taskQueueSettings,
    })
    .from(projects)
    .where(inArray(projects.id, [...new Set(taskRows.map((task) => task.projectId))]));
  const projectById = new Map(projectRows.map((row) => [row.id, row]));

  const taskIds = taskRows.map((row) => row.taskId);
  const runRows = await client
    .selectDistinctOn([runs.taskId], {
      runId: runs.id,
      taskId: runs.taskId,
      status: runs.status,
      runKind: runs.runKind,
      currentStepId: runs.currentStepId,
      startedAt: runs.startedAt,
      endedAt: runs.endedAt,
      promotionState: workspaces.promotionState,
      removedAt: workspaces.removedAt,
    })
    .from(runs)
    .leftJoin(workspaces, eq(workspaces.runId, runs.id))
    .where(and(primaryWorkRunFilter(), inArray(runs.taskId, taskIds)))
    .orderBy(...latestWorkRunOrder);

  const latestRunByTask = new Map(runRows.map((row) => [row.taskId, row]));
  const latestRunIds = runRows.map((row) => row.runId);
  const attemptsByRun = new Map<string, ProgressNodeAttempt[]>();
  const latestAttemptAtByRun = new Map<string, Date>();
  const waitingByRun = new Map<string, WorkTableWaitingOn>();

  // The three run-keyed reads short-circuit together on an empty run set, the
  // same way computeReadinessByRun and getOpenRelationBlockers do — `inArray`
  // with an empty list is a Drizzle footgun, and a table of pre-flight tasks
  // should cost nothing extra.
  if (latestRunIds.length > 0) {
    const attemptRows = await client
      .select({
        attempt: nodeAttempts.attempt,
        nodeId: nodeAttempts.nodeId,
        runId: nodeAttempts.runId,
        startedAt: nodeAttempts.startedAt,
        status: nodeAttempts.status,
      })
      .from(nodeAttempts)
      .where(inArray(nodeAttempts.runId, latestRunIds));

    for (const attempt of attemptRows) {
      const list = attemptsByRun.get(attempt.runId) ?? [];

      list.push(attempt);
      attemptsByRun.set(attempt.runId, list);

      const seen = latestAttemptAtByRun.get(attempt.runId);

      if (!seen || attempt.startedAt > seen) {
        latestAttemptAtByRun.set(attempt.runId, attempt.startedAt);
      }
    }

    // The open, respondable HITL per run, with whoever it was assigned to. Same
    // open-request predicate as the cross-project inbox, so the table and the
    // inbox never disagree about what is waiting.
    const hitlRows = await client
      .select({
        runId: hitlRequests.runId,
        createdAt: hitlRequests.createdAt,
        assigneeUserId: actorIdentities.userId,
        assigneeLabel: actorIdentities.label,
      })
      .from(hitlRequests)
      .innerJoin(runs, eq(runs.id, hitlRequests.runId))
      .leftJoin(assignments, eq(assignments.hitlRequestId, hitlRequests.id))
      .leftJoin(
        actorIdentities,
        eq(actorIdentities.id, assignments.assigneeActorId),
      )
      .where(
        and(
          inArray(hitlRequests.runId, latestRunIds),
          isNull(hitlRequests.respondedAt),
          visibleFlowNodeQuestion(),
          isNull(hitlRequests.flowAnswerAcceptedAt),
          or(
            inArray(runs.status, ["NeedsInput", "NeedsInputIdle"]),
            and(
              eq(hitlRequests.kind, "agent_question"),
              eq(hitlRequests.activationState, "active"),
              isNull(hitlRequests.supersededAt),
            ),
          ),
        ),
      )
      .orderBy(asc(hitlRequests.createdAt));

    for (const row of hitlRows) {
      if (waitingByRun.has(row.runId)) continue;
      waitingByRun.set(row.runId, {
        kind:
          row.assigneeUserId === null
            ? "anyone"
            : row.assigneeUserId === user.id
              ? "you"
              : "person",
        name: row.assigneeLabel,
        since: row.createdAt,
      });
    }

    // An open takeover claim (ADR-030) parks the run on a named person even
    // though no HITL row is outstanding.
    const takeoverRows = await client
      .select({
        runId: nodeAttempts.runId,
        startedAt: nodeAttempts.startedAt,
        attempt: nodeAttempts.attempt,
        ownerUserId: nodeAttempts.ownerUserId,
        ownerName: users.name,
        ownerEmail: users.email,
      })
      .from(nodeAttempts)
      .innerJoin(users, eq(users.id, nodeAttempts.ownerUserId))
      .where(
        and(
          inArray(nodeAttempts.runId, latestRunIds),
          isNull(nodeAttempts.endedAt),
        ),
      )
      .orderBy(desc(nodeAttempts.attempt));

    for (const row of takeoverRows) {
      if (waitingByRun.has(row.runId)) continue;
      waitingByRun.set(row.runId, {
        kind: row.ownerUserId === user.id ? "you" : "person",
        name: row.ownerName ?? row.ownerEmail,
        since: row.startedAt,
      });
    }
  }

  const readinessByRun = await computeReadinessByRun(client, latestRunIds);
  const tokensByTask = await queryTokensByTaskIds(taskIds, { client });
  const blockersByTask = await getOpenRelationBlockers(
    taskIds,
    client,
    inArray(projects.id, projectIds),
  );
  const openBlockingClarificationsByTask =
    await countOpenBlockingClarificationsByTask(
      taskIds,
      client as ReturnType<typeof getDb>,
    );
  const activeIntentRows = await client
    .select({
      taskId: taskLaunchIntents.taskId,
      state: taskLaunchIntents.state,
      basisKind: sql<string | null>`${taskLaunchIntents.basis}->>'kind'`,
      blockerReason: sql<string | null>`CASE
        WHEN ${taskLaunchIntents.reason} IS NOT NULL THEN ${taskLaunchIntents.reason}
        WHEN ${taskLaunchIntents.state} = 'queued'
          AND ${taskLaunchIntents.settingsSnapshot}->>'kind' = 'agent'
          AND NOT (${intentAttachmentCapacityAvailableSql()})
          THEN ${ATTACHMENT_CAPACITY_WAIT_REASON}
        ELSE NULL
      END`,
    })
    .from(taskLaunchIntents)
    .where(
      and(
        inArray(taskLaunchIntents.taskId, taskIds),
        isNull(taskLaunchIntents.dispatchCommittedAt),
        inArray(taskLaunchIntents.state, [
          "queued",
          "preparing",
          "run_bound",
          "held",
        ]),
      ),
    )
    .orderBy(desc(taskLaunchIntents.acceptedAt), desc(taskLaunchIntents.id));
  const launchBlockerByTask = new Map<string, string>();
  const activeIntentByTask = new Map<
    string,
    {
      state: "queued" | "preparing" | "run_bound" | "held";
      basisKind: "manual" | "automatic" | "execution_child" | null;
      blockerReason: string | null;
    }
  >();

  for (const intentRow of activeIntentRows) {
    if (
      intentRow.blockerReason &&
      !launchBlockerByTask.has(intentRow.taskId)
    ) {
      launchBlockerByTask.set(intentRow.taskId, intentRow.blockerReason);
    }
    if (!activeIntentByTask.has(intentRow.taskId)) {
      activeIntentByTask.set(intentRow.taskId, {
        state: intentRow.state as "queued" | "preparing" | "run_bound" | "held",
        basisKind:
          intentRow.basisKind === "manual" ||
          intentRow.basisKind === "automatic" ||
          intentRow.basisKind === "execution_child"
            ? intentRow.basisKind
            : null,
        blockerReason: intentRow.blockerReason,
      });
    }
  }

  const rows: WorkTableRow[] = [];

  for (const task of taskRows) {
    const project = projectById.get(task.projectId);

    if (!project) continue;

    const run = latestRunByTask.get(task.taskId) ?? null;
    const spine = run
      ? buildFlightProgress({
          currentStepId: run.currentStepId,
          manifest: task.flowManifest,
          nodeAttempts: attemptsByRun.get(run.runId) ?? [],
          runStatus: run.status,
        }).spine
      : [];
    const blockers = blockersByTask.get(task.taskId) ?? [];
    const derived = deriveWorkStage({
      taskStatus: task.status,
      taskStage: task.stage,
      triageStatus: task.triageStatus,
      runStatus: run?.status ?? null,
      runKind: run?.runKind ?? null,
      promotionState: run?.promotionState ?? null,
      workspaceRemoved: run?.removedAt != null,
      blockingRelationCount: Number(blockersByTask.has(task.taskId)),
      openBlockingClarificationCount:
        openBlockingClarificationsByTask.get(task.taskId) ?? 0,
      progress: progressOfSpine(spine),
    });

    const activeIntent = activeIntentByTask.get(task.taskId) ?? null;
    const launchStatus = classifyTaskLaunchStatus({
      taskStatus: task.status,
      hasActiveRun:
        run !== null &&
        !["Done", "Failed", "Abandoned", "Crashed"].includes(run.status),
      queuePaused: task.queuePaused ?? false,
      assignedAgentLinkId: task.assignedAgentLinkId ?? null,
      launchMode:
        task.launchMode === "auto" || task.launchMode === "manual"
          ? task.launchMode
          : null,
      launchArmedAt: task.launchArmedAt ?? null,
      automaticArmState: task.automaticArmState,
      allowAgentAutoLaunch: resolveAllowAgentAutoLaunch({
        taskQueueSettings: project.taskQueueSettings ?? null,
      }),
      linkTaskParticipation:
        task.linkTaskParticipation === "off" ||
        task.linkTaskParticipation === "manual" ||
        task.linkTaskParticipation === "automatic"
          ? task.linkTaskParticipation
          : null,
      qualificationFreshness: task.qualificationStale ? "stale" : "current",
      activeIntentReason: activeIntent?.blockerReason ?? null,
      activeIntentState: activeIntent?.state ?? null,
      activeIntentBasis: activeIntent?.basisKind ?? null,
    });

    rows.push({
      taskId: task.taskId,
      number: task.number,
      keyRef: `${project.taskKey}-${task.number}`,
      title: task.title,
      projectId: project.id,
      projectSlug: project.slug,
      projectName: project.name,
      stage: derived.stage,
      blocked: derived.blocked,
      clarificationPending: derived.clarificationPending,
      promotedKind: derived.promotedKind,
      progress: derived.progress,
      runId: run?.runId ?? null,
      runStatus: run?.status ?? null,
      readiness: run ? (readinessByRun.get(run.runId) ?? null) : null,
      waitingOn: run ? (waitingByRun.get(run.runId) ?? null) : null,
      blockers: blockers.map((blocker) => ({
        taskId: blocker.taskId,
        keyRef: `${blocker.key}-${blocker.number}`,
      })),
      tokens: tokensByTask.get(task.taskId) ?? 0,
      lastActivityAt:
        (run && latestAttemptAtByRun.get(run.runId)) ??
        run?.endedAt ??
        run?.startedAt ??
        task.createdAt,
      ...(task.assignedAgentName
        ? { assignedAgentName: task.assignedAgentName }
        : {}),
      ...(launchBlockerByTask.has(task.taskId)
        ? { launchBlockerReason: launchBlockerByTask.get(task.taskId) ?? null }
        : {}),
      ...(launchStatus ? { launchStatus } : {}),
    });
  }

  rows.sort(compareWorkActivity);

  log.debug(
    {
      userId: user.id,
      projectCount: projectIds.length,
      rowCount: rows.length,
      elapsedMs: Date.now() - startedAt,
    },
    "work table",
  );

  return rows;
}
