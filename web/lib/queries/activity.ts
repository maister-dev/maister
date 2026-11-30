import "server-only";

import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { KnowledgeRecipient } from "@/lib/brain/knowledge-run-disclosure";

import { and, desc, eq, inArray, sql } from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import { resolveOffsetPage } from "@/lib/numbered-page";
import * as schema from "@/lib/db/schema";
import { visibleFlowNodeQuestion } from "@/lib/queries/hitl";
import {
  activeSessionCapabilityAgent,
  activeSessionRunnerSnapshot,
} from "@/lib/runs/active-run-session";
import { runnerAgentFromFields } from "@/lib/queries/runner-agent";
import {
  readableKnowledgeRunIds,
  assertRunsKnowledgeDisclosure,
} from "@/lib/brain/knowledge-run-disclosure";

const { hitlRequests, nodeAttempts, runs, workspaces } = schema;

function db(): NodePgDatabase<typeof schema> {
  return getDb();
}

export type ActivityAgent = AdapterId | "dev";

export interface ActivityEvent {
  id: string;
  agent: ActivityAgent | null;
  title: string;
  code: string | null;
  meta: string;
  time: string;
  at: Date;
}

const FEED_LIMIT = 30;

function relativeTime(from: Date, now: Date): string {
  const seconds = Math.max(
    0,
    Math.round((now.getTime() - from.getTime()) / 1000),
  );

  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);

  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);

  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);

  return `${days}d`;
}

export async function getActivityFeed(
  projectId: string,
  options: Readonly<{ recipient?: KnowledgeRecipient }> = {},
): Promise<ActivityEvent[]> {
  const now = new Date();
  const client = db();

  const runRows = await client
    .select({
      runId: runs.id,
      status: runs.status,
      startedAt: runs.startedAt,
      endedAt: runs.endedAt,
      capabilityAgent: activeSessionCapabilityAgent(runs.id),
      runnerSnapshot: activeSessionRunnerSnapshot(runs.id),
      branch: workspaces.branch,
      flowVersion: runs.flowVersion,
    })
    .from(runs)
    .innerJoin(workspaces, eq(workspaces.runId, runs.id))
    .where(eq(runs.projectId, projectId))
    .orderBy(desc(runs.startedAt))
    .limit(FEED_LIMIT);

  const events: ActivityEvent[] = [];
  const runIds = runRows.map((r) => r.runId);
  const disclosedNativeIds = new Set<string>();

  for (const row of runRows) {
    const at = row.endedAt ?? row.startedAt;
    const agent = runnerAgentFromFields({
      capabilityAgent: row.capabilityAgent,
      runnerSnapshot: row.runnerSnapshot,
      context: row.runId,
    });

    events.push({
      id: `run-${row.runId}`,
      agent,
      title: titleForRun(row.status),
      code: row.branch,
      meta: `${row.branch} · ${row.flowVersion}`,
      time: relativeTime(at, now),
      at,
    });
  }

  if (runIds.length > 0) {
    const attemptRows = await client
      .select({
        id: nodeAttempts.id,
        runId: nodeAttempts.runId,
        nodeId: nodeAttempts.nodeId,
        status: nodeAttempts.status,
        endedAt: nodeAttempts.endedAt,
        startedAt: nodeAttempts.startedAt,
        branch: workspaces.branch,
        capabilityAgent: activeSessionCapabilityAgent(runs.id),
        runnerSnapshot: activeSessionRunnerSnapshot(runs.id),
      })
      .from(nodeAttempts)
      .innerJoin(runs, eq(runs.id, nodeAttempts.runId))
      .innerJoin(workspaces, eq(workspaces.runId, runs.id))
      .where(inArray(nodeAttempts.runId, runIds))
      .orderBy(desc(nodeAttempts.startedAt))
      .limit(FEED_LIMIT);

    for (const attempt of attemptRows) {
      const at = attempt.endedAt ?? attempt.startedAt;
      const agent = runnerAgentFromFields({
        capabilityAgent: attempt.capabilityAgent,
        runnerSnapshot: attempt.runnerSnapshot,
        context: attempt.runId,
      });

      events.push({
        id: `node-${attempt.id}`,
        agent,
        title: `${agent} ${attempt.status.toLowerCase()} node`,
        code: attempt.nodeId,
        meta: `${attempt.branch} · ${attempt.nodeId}`,
        time: relativeTime(at, now),
        at,
      });
    }

    const hitlRows = await client
      .select({
        id: hitlRequests.id,
        kind: hitlRequests.kind,
        prompt: hitlRequests.prompt,
        nativeKnowledge: sql<boolean>`${runs.knowledgeAccess} IS NOT NULL OR ${runs.resultContract}->>'nativeContract'='evidence_findings_v1'`,
        respondedAt: hitlRequests.respondedAt,
        createdAt: hitlRequests.createdAt,
        branch: workspaces.branch,
        runId: runs.id,
        capabilityAgent: activeSessionCapabilityAgent(runs.id),
        runnerSnapshot: activeSessionRunnerSnapshot(runs.id),
      })
      .from(hitlRequests)
      .innerJoin(runs, eq(runs.id, hitlRequests.runId))
      .innerJoin(workspaces, eq(workspaces.runId, runs.id))
      .where(
        and(inArray(hitlRequests.runId, runIds), visibleFlowNodeQuestion()),
      )
      .orderBy(desc(hitlRequests.createdAt))
      .limit(FEED_LIMIT);

    const readable = await readableKnowledgeRunIds(
      client,
      options.recipient,
      hitlRows.filter((row) => row.nativeKnowledge).map((row) => row.runId),
    );

    for (const hitl of hitlRows) {
      if (hitl.nativeKnowledge && !readable.has(hitl.runId)) continue;
      if (hitl.nativeKnowledge) disclosedNativeIds.add(hitl.runId);
      const at = hitl.respondedAt ?? hitl.createdAt;
      const agent = runnerAgentFromFields({
        capabilityAgent: hitl.capabilityAgent,
        runnerSnapshot: hitl.runnerSnapshot,
        context: hitl.runId,
      });

      events.push({
        id: `hitl-${hitl.id}`,
        agent,
        title: hitl.respondedAt
          ? `${agent} resolved ${hitl.kind}`
          : `${agent} paused at ${hitl.kind}`,
        code: hitl.kind,
        meta: `${hitl.branch} · ${hitl.prompt}`,
        time: relativeTime(at, now),
        at,
      });
    }
  }

  if (options.recipient)
    await assertRunsKnowledgeDisclosure(client, options.recipient, [
      ...disclosedNativeIds,
    ]);

  return events
    .sort((a, b) => b.at.getTime() - a.at.getTime())
    .slice(0, FEED_LIMIT);
}

function titleForRun(status: string): string {
  switch (status) {
    case "Done":
      return "run merged → main";
    case "Review":
      return "run opened for review";
    case "Crashed":
    case "Failed":
      return `run ${status.toLowerCase()}`;
    case "NeedsInput":
    case "NeedsInputIdle":
      return "run paused · needs input";
    case "Pending":
      return "run queued";
    default:
      return "run running";
  }
}

// --- ADR-078: task activity log (project Log view on the Activity tab) -----

export type TaskActivityLogRow = {
  id: string;
  keyRef: string;
  taskNumber: number;
  taskTitle: string;
  eventKind: string;
  actor: import("@/lib/social/actors").ActorDTO;
  payload: Record<string, unknown>;
  createdAt: Date;
};

export type ActivityLogFilters = {
  actorType?: "user" | "agent" | "system";
  eventKind?: string;
  // Accepts "KEY-N" or a bare task number; matched within the project.
  task?: string;
  page?: number;
};

export const ACTIVITY_LOG_PAGE_SIZE = 50;

export async function getProjectActivityLog(
  projectId: string,
  filters: ActivityLogFilters = {},
): Promise<{ rows: TaskActivityLogRow[]; total: number; page: number }> {
  const { and, sql: dsql } = await import("drizzle-orm");
  const { actorDTO, resolveActorLabels } = await import("@/lib/social/actors");
  // FIXME(any): dual drizzle-orm peer-dep variants (matches lib/services/tasks.ts).
  const {
    taskActivity,
    tasks: tasksTable,
    projects: projectsTable,
  } = schema as unknown as Record<string, any>;
  const client = db() as unknown as { select: any };

  const conditions: unknown[] = [eq(taskActivity.projectId, projectId)];

  if (filters.actorType) {
    conditions.push(eq(taskActivity.actorType, filters.actorType));
  }
  if (filters.eventKind) {
    conditions.push(eq(taskActivity.eventKind, filters.eventKind));
  }
  if (filters.task) {
    const numberPart = filters.task.includes("-")
      ? filters.task.split("-").pop()
      : filters.task;
    const parsed = Number.parseInt(numberPart ?? "", 10);

    if (Number.isInteger(parsed) && parsed >= 1) {
      conditions.push(eq(tasksTable.number, parsed));
    }
  }

  const where = and(...(conditions as never[]));

  const totalRows = (await client
    .select({ count: dsql`count(*)::int` })
    .from(taskActivity)
    .innerJoin(tasksTable, eq(taskActivity.taskId, tasksTable.id))
    .where(where)) as Array<{ count: number }>;

  const total = Number(totalRows[0]?.count ?? 0);
  const { page } = resolveOffsetPage(
    filters.page ?? 1,
    total,
    ACTIVITY_LOG_PAGE_SIZE,
  );

  const rows = (await client
    .select({
      id: taskActivity.id,
      eventKind: taskActivity.eventKind,
      payload: taskActivity.payload,
      actorType: taskActivity.actorType,
      actorId: taskActivity.actorId,
      createdAt: taskActivity.createdAt,
      taskNumber: tasksTable.number,
      taskTitle: tasksTable.title,
      taskKey: projectsTable.taskKey,
    })
    .from(taskActivity)
    .innerJoin(tasksTable, eq(taskActivity.taskId, tasksTable.id))
    .innerJoin(projectsTable, eq(taskActivity.projectId, projectsTable.id))
    .where(where)
    .orderBy(desc(taskActivity.createdAt), desc(taskActivity.id))
    .limit(ACTIVITY_LOG_PAGE_SIZE)
    .offset((page - 1) * ACTIVITY_LOG_PAGE_SIZE)) as Array<{
    id: string;
    eventKind: string;
    payload: Record<string, unknown>;
    actorType: string;
    actorId: string | null;
    createdAt: Date;
    taskNumber: number;
    taskTitle: string;
    taskKey: string;
  }>;

  const labels = await resolveActorLabels(rows);

  return {
    rows: rows.map((row) => ({
      id: row.id,
      keyRef: `${row.taskKey}-${row.taskNumber}`,
      taskNumber: row.taskNumber,
      taskTitle: row.taskTitle,
      eventKind: row.eventKind,
      actor: actorDTO(row, labels),
      payload: row.payload,
      createdAt: row.createdAt,
    })),
    total,
    page,
  };
}
