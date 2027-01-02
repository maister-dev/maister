import "server-only";

import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { SQL } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { KnowledgeRecipient } from "@/lib/brain/knowledge-run-disclosure";
import type { ActorDTO } from "@/lib/social/actors";

import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { getDb } from "@/lib/db/client";
import { parsePageParam, resolveOffsetPage } from "@/lib/numbered-page";
import * as schema from "@/lib/db/schema";
import { visibleFlowNodeQuestion } from "@/lib/queries/hitl";
import {
  activeSessionCapabilityAgent,
  activeSessionRunnerSnapshot,
} from "@/lib/runs/active-run-session";
import { runnerAgentFromFields } from "@/lib/queries/runner-agent";
import {
  readableKnowledgeRunIds,
  runDisclosureGovernedSql,
  assertRunsKnowledgeDisclosure,
} from "@/lib/brain/knowledge-run-disclosure";
import { actorDTO, resolveActorLabels } from "@/lib/social/actors";
import { visibleRelationActivity, visibleRelationProject } from "@/lib/social/relations";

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
    .where(and(eq(runs.projectId, projectId), isNull(runs.agentConversationId)))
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
        nativeKnowledge: runDisclosureGovernedSql(runs),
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
  eventKind: schema.TaskActivityEventKind;
  actor: ActorDTO;
  payload: Record<string, unknown>;
  createdAt: Date;
};

export const ACTIVITY_LOG_ACTOR_TYPES =
  schema.taskActivity.actorType.enumValues;
export const ACTIVITY_LOG_EVENT_KINDS = schema.TASK_ACTIVITY_EVENT_KINDS;

const actorTypeSchema = z.enum(ACTIVITY_LOG_ACTOR_TYPES);
const eventKindSchema = z.enum(ACTIVITY_LOG_EVENT_KINDS);
const log = pino({
  name: "project-activity-log",
  level: process.env.LOG_LEVEL ?? "info",
});

export type ActivityLogFilters = Readonly<{
  actorType?: z.infer<typeof actorTypeSchema>;
  eventKind?: z.infer<typeof eventKindSchema>;
  task?: Readonly<{ input: string; number: number | null }>;
  page?: number;
}>;

export function parseActivityLogFilters(
  search: Readonly<Record<string, string | string[] | undefined>>,
  projectKey: string,
): ActivityLogFilters {
  const actorType = actorTypeSchema.safeParse(search.actor_type).data;
  const eventKind = eventKindSchema.safeParse(search.event_kind).data;
  const input = typeof search.task === "string" ? search.task.trim() : "";
  const match = /^(?:(.+)-)?(\d+)$/u.exec(input);
  const number = match ? Number(match[2]) : NaN;
  const key = match?.[1];
  const validTask =
    (!key || key.toUpperCase() === projectKey.toUpperCase()) &&
    Number.isInteger(number) &&
    number >= 1 &&
    number <= 2_147_483_647;

  return {
    actorType,
    eventKind,
    task: input ? { input, number: validTask ? number : null } : undefined,
    page: parsePageParam(search.page),
  };
}

export const ACTIVITY_LOG_PAGE_SIZE = 50;

export async function getProjectActivityLog(
  projectId: string,
  viewerId: string,
  filters: ActivityLogFilters = {},
): Promise<{ rows: TaskActivityLogRow[]; total: number; page: number }> {
  if (filters.task?.number === null) {
    log.debug(
      { projectId },
      "[FIX:activity-task-filter] refused invalid task reference",
    );

    return { rows: [], total: 0, page: 1 };
  }

  const { taskActivity, tasks: tasksTable, projects: projectsTable } = schema;
  const client = db();

  const conditions: SQL[] = [
    eq(taskActivity.projectId, projectId),
    visibleRelationActivity(visibleRelationProject(projectId, viewerId)),
  ];

  if (filters.actorType) {
    conditions.push(eq(taskActivity.actorType, filters.actorType));
  }
  if (filters.eventKind) {
    conditions.push(eq(taskActivity.eventKind, filters.eventKind));
  }
  if (filters.task) {
    conditions.push(eq(tasksTable.number, filters.task.number));
  }

  const where = and(...conditions);

  const totalRows = await client
    .select({ count: sql<number>`count(*)::int` })
    .from(taskActivity)
    .innerJoin(tasksTable, eq(taskActivity.taskId, tasksTable.id))
    .where(where);

  const total = totalRows[0]?.count ?? 0;
  const { page } = resolveOffsetPage(
    filters.page ?? 1,
    total,
    ACTIVITY_LOG_PAGE_SIZE,
  );

  const rows = await client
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
    .offset((page - 1) * ACTIVITY_LOG_PAGE_SIZE);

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
