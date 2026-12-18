import "server-only";

import type { AgentEventMatchFilters } from "@/lib/agents/event-match";
import type { KnowledgeRecipient } from "@/lib/brain/knowledge-run-disclosure";
import type { RunScheduleOverlapPolicy } from "@/lib/db/schema";
import type { OperationalOutcome } from "@/lib/run-results/operational-types";
import type { AutomationListKind } from "@/lib/scheduled-launches/automation-list-selection";
import type { ScheduledLaunchRequest } from "@/lib/scheduled-launches/types";

import { createHash } from "node:crypto";

import { and, asc, desc, eq, ne, sql, type SQL } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { inspectOperationalOutcomes } from "@/lib/run-results/operational-projection";
import { authorizeRunsKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import {
  agentProjectLinks,
  agents,
  agentSchedules,
  runSchedules,
  runs,
  scheduledTaskLaunchEvents,
  scheduledTaskLaunches,
  tasks,
  users,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { parseCursorPayload, signCursorPayload } from "@/lib/keyset-cursor";
import { postgresTextSchema } from "@/lib/text-schema";

const log = pino({
  name: "project-automations-queries",
  level: process.env.LOG_LEVEL ?? "info",
});

type DateValue = Date | string | null;

function iso(value: DateValue): string | null {
  if (value === null) return null;
  if (typeof value === "string") return new Date(value).toISOString();

  return value.toISOString();
}

function durationMs(value: unknown): number | null {
  if (value === null) return null;

  const parsed = typeof value === "number" ? value : Number(value);

  if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;

  throw new MaisterError(
    "PRECONDITION",
    "scheduled launch contains an invalid late duration",
  );
}

export type ScheduledLaunchDTO = {
  id: string;
  type: "one_time_task_launch";
  revision: number;
  task: { id: string | null; key: string; number: number; title: string };
  scheduledLocalTime: string;
  timezone: string;
  disambiguation: "earlier" | "later" | null;
  scheduledForAt: string;
  launchRequest: ScheduledLaunchRequest;
  state: typeof scheduledTaskLaunches.$inferSelect.state;
  nextAttemptAt: string | null;
  attemptCount: number;
  maxAttempts: number;
  latestOutcome: typeof scheduledTaskLaunches.$inferSelect.latestOutcome;
  errorCode: string | null;
  errorMessage: string | null;
  lateByMs: number | null;
  resultingRun: {
    id: string;
    status: string;
    agentKind?: "code_delivery" | "operational" | null;
    operationalOutcome?: OperationalOutcome | null;
  } | null;
  createdBy: { id: string; email: string } | null;
  createdAt: string;
  updatedAt: string;
};

type ScheduledLaunchRow = {
  launch: typeof scheduledTaskLaunches.$inferSelect;
  runId: string | null;
  runStatus: string | null;
  userId: string | null;
  userEmail: string | null;
};

function toScheduledLaunchDto(row: ScheduledLaunchRow): ScheduledLaunchDTO {
  const launch = row.launch;

  return {
    id: launch.id,
    type: "one_time_task_launch",
    revision: launch.revision,
    task: {
      id: launch.taskId,
      key: launch.taskKey,
      number: launch.taskNumber,
      title: launch.taskTitle,
    },
    scheduledLocalTime: launch.scheduledLocalTime,
    timezone: launch.timezone,
    disambiguation: launch.disambiguation,
    scheduledForAt: iso(launch.scheduledForAt)!,
    launchRequest: launch.launchRequest,
    state: launch.state,
    nextAttemptAt: iso(launch.nextAttemptAt),
    attemptCount: launch.attemptCount,
    maxAttempts: launch.maxAttempts,
    latestOutcome: launch.latestOutcome,
    errorCode: launch.errorCode,
    errorMessage: launch.errorMessage,
    lateByMs: durationMs(launch.lateByMs),
    resultingRun:
      row.runId && row.runStatus
        ? { id: row.runId, status: row.runStatus }
        : null,
    createdBy:
      row.userId && row.userEmail
        ? { id: row.userId, email: row.userEmail }
        : null,
    createdAt: iso(launch.createdAt)!,
    updatedAt: iso(launch.updatedAt)!,
  };
}

const scheduledLaunchSelection = {
  launch: scheduledTaskLaunches,
  runId: runs.id,
  runStatus: runs.status,
  userId: users.id,
  userEmail: users.email,
} as const;

export async function findScheduledLaunchForProject(input: {
  projectId: string;
  scheduledLaunchId: string;
}): Promise<typeof scheduledTaskLaunches.$inferSelect | null> {
  const rows = await getDb()
    .select()
    .from(scheduledTaskLaunches)
    .where(
      and(
        eq(scheduledTaskLaunches.id, input.scheduledLaunchId),
        eq(scheduledTaskLaunches.projectId, input.projectId),
      ),
    );

  return rows[0] ?? null;
}

export async function getScheduledLaunchDto(input: {
  projectId: string;
  scheduledLaunchId: string;
}): Promise<ScheduledLaunchDTO | null> {
  const rows = await getDb()
    .select(scheduledLaunchSelection)
    .from(scheduledTaskLaunches)
    .leftJoin(runs, eq(runs.scheduledLaunchId, scheduledTaskLaunches.id))
    .leftJoin(users, eq(users.id, scheduledTaskLaunches.createdByUserId))
    .where(
      and(
        eq(scheduledTaskLaunches.id, input.scheduledLaunchId),
        eq(scheduledTaskLaunches.projectId, input.projectId),
      ),
    );
  const row = rows[0];

  return row ? toScheduledLaunchDto(row) : null;
}

export async function listScheduledLaunchEvents(input: {
  projectId: string;
  latest?: number;
  scheduledLaunchId: string;
}): Promise<
  Array<{
    id: string;
    kind: string;
    actorType: string;
    claimFence: number | null;
    errorCode: string | null;
    message: string | null;
    createdAt: string;
  }>
> {
  const query = getDb()
    .select({
      id: scheduledTaskLaunchEvents.id,
      kind: scheduledTaskLaunchEvents.kind,
      actorType: scheduledTaskLaunchEvents.actorType,
      claimFence: scheduledTaskLaunchEvents.claimFence,
      errorCode: scheduledTaskLaunchEvents.errorCode,
      message: scheduledTaskLaunchEvents.message,
      createdAt: scheduledTaskLaunchEvents.createdAt,
    })
    .from(scheduledTaskLaunchEvents)
    .innerJoin(
      scheduledTaskLaunches,
      eq(scheduledTaskLaunchEvents.scheduledLaunchId, scheduledTaskLaunches.id),
    )
    .where(
      and(
        eq(
          scheduledTaskLaunchEvents.scheduledLaunchId,
          input.scheduledLaunchId,
        ),
        eq(scheduledTaskLaunches.projectId, input.projectId),
      ),
    )
    .orderBy(
      input.latest
        ? desc(scheduledTaskLaunchEvents.createdAt)
        : asc(scheduledTaskLaunchEvents.createdAt),
    );
  const rows = await (input.latest ? query.limit(input.latest) : query);

  return rows.map((row) => ({ ...row, createdAt: iso(row.createdAt)! }));
}

export type AutomationKind =
  | "one_time_task_launch"
  | "recurring_task_schedule"
  | "agent_cron"
  | "agent_event";

type AutomationRowBase = {
  id: string;
  name: string;
  target: string;
  trigger: string;
  timezone: string | null;
  nextActionAt: string | null;
  state: string;
  latestOutcome: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  lateByMs: number | null;
  resultingRun: {
    id: string;
    status: string;
    agentKind?: "code_delivery" | "operational" | null;
    operationalOutcome?: OperationalOutcome | null;
  } | null;
  detailHref: string;
  updatedAt: string;
};

export type OneTimeTaskLaunchAutomationRow = AutomationRowBase & {
  type: "one_time_task_launch";
  revision?: number;
  taskId?: string | null;
  timezone: string;
};

export type RecurringTaskScheduleAutomationRow = AutomationRowBase & {
  type: "recurring_task_schedule";
  timezone: string;
  overlapPolicy: RunScheduleOverlapPolicy;
  queueOnePending: boolean;
  queuedFireAt: string | null;
};

export type AgentCronAutomationRow = AutomationRowBase & {
  type: "agent_cron";
};

export type AgentEventAutomationRow = AutomationRowBase & {
  type: "agent_event";
  eventFilters: AgentEventMatchFilters | null;
};

export type AutomationRow =
  | OneTimeTaskLaunchAutomationRow
  | RecurringTaskScheduleAutomationRow
  | AgentCronAutomationRow
  | AgentEventAutomationRow;

type AutomationPageRow = AutomationRow & { boundaryAt: string };

// ISO 8601 admits a year zero, but PostgreSQL has no year zero.
function hasPostgresCalendarYear(value: string): boolean {
  return !value.startsWith("0000-");
}

const cursorFields = {
  active: z.boolean(),
  kindRank: z.number().int().min(0).max(3),
  id: postgresTextSchema.min(1),
};
const legacyCursorTimestamp = z.iso.datetime().refine(hasPostgresCalendarYear);
const legacyCursorSchema = z
  .object({
    ...cursorFields,
    version: z.literal(1),
    nextActionAt: legacyCursorTimestamp.nullable(),
    updatedAt: legacyCursorTimestamp,
  })
  .refine((cursor) => cursor.active === (cursor.nextActionAt !== null));
const currentCursorSchema = z.strictObject({
  ...cursorFields,
  version: z.literal(2),
  at: z.iso.datetime({ precision: 6 }).refine(hasPostgresCalendarYear),
  scope: z.string().length(43),
});
const cursorNamespace = "maister.project-automations.v2";

type AutomationCursor = Pick<
  z.infer<typeof currentCursorSchema>,
  "active" | "at" | "kindRank" | "id"
>;

function kindRank(type: AutomationKind): number {
  return {
    one_time_task_launch: 0,
    recurring_task_schedule: 1,
    agent_cron: 2,
    agent_event: 3,
  }[type];
}

function encodeAutomationCursor(row: AutomationPageRow, scope: string): string {
  return signCursorPayload(cursorNamespace, {
    version: 2,
    active: row.nextActionAt !== null,
    at: row.boundaryAt,
    kindRank: kindRank(row.type),
    id: row.id,
    scope,
  });
}

function decodeAutomationCursor(
  raw: string | undefined,
  kind: AutomationListKind | undefined,
  scope: string,
): AutomationCursor | null {
  if (raw === undefined) return null;

  if (raw.length > 512 || raw.length === 0)
    throw new MaisterError("CONFIG", "invalid automation cursor");
  if (raw.includes(".")) {
    const cursor = currentCursorSchema.safeParse(
      parseCursorPayload(cursorNamespace, raw),
    );

    if (cursor.success && cursor.data.scope === scope) return cursor.data;
    throw new MaisterError(
      "CONFIG",
      "automation cursor does not match this selection",
    );
  }
  if (!/^[A-Za-z0-9_-]+$/.test(raw))
    throw new MaisterError("CONFIG", "invalid automation cursor");
  if (kind !== undefined)
    throw new MaisterError(
      "CONFIG",
      "legacy automation cursor requires an unfiltered selection",
    );

  try {
    const legacy = legacyCursorSchema.parse(
      JSON.parse(Buffer.from(raw, "base64url").toString("utf8")),
    );

    return {
      active: legacy.active,
      at: legacy.nextActionAt ?? legacy.updatedAt,
      kindRank: legacy.kindRank,
      id: legacy.id,
    };
  } catch {
    throw new MaisterError("CONFIG", "invalid automation cursor");
  }
}

function compareAutomationRows(
  left: AutomationPageRow,
  right: AutomationPageRow,
): number {
  const leftActive = left.nextActionAt !== null;
  const rightActive = right.nextActionAt !== null;

  if (leftActive !== rightActive) return leftActive ? -1 : 1;
  if (left.boundaryAt !== right.boundaryAt)
    return (
      (left.boundaryAt < right.boundaryAt ? -1 : 1) * (leftActive ? 1 : -1)
    );
  const rank = kindRank(left.type) - kindRank(right.type);

  if (rank !== 0) return rank;

  return Buffer.compare(Buffer.from(left.id), Buffer.from(right.id));
}

type AutomationSortColumns = {
  active: SQL<boolean>;
  id: SQL<string>;
  kindRank: SQL<number>;
  nextActionAt: SQL<Date | null>;
  updatedAt: SQL<Date>;
};

function automationRowsAfterCursor(input: {
  cursor: AutomationCursor | null;
  sort: AutomationSortColumns;
}): SQL {
  const { cursor, sort } = input;

  if (!cursor) return sql`true`;

  if (cursor.active) {
    return sql`
      (${sort.active} = false)
      OR (
        ${sort.active} = true
        AND (
          ${sort.nextActionAt} > ${cursor.at}::timestamptz
          OR (
            ${sort.nextActionAt} = ${cursor.at}::timestamptz
            AND (
              ${sort.kindRank} > ${cursor.kindRank}
              OR (
                ${sort.kindRank} = ${cursor.kindRank}
                AND ${sort.id} > ${cursor.id}
              )
            )
          )
        )
      )
    `;
  }

  return sql`
    ${sort.active} = false
    AND (
      ${sort.updatedAt} < ${cursor.at}::timestamptz
      OR (
        ${sort.updatedAt} = ${cursor.at}::timestamptz
        AND (
          ${sort.kindRank} > ${cursor.kindRank}
          OR (
            ${sort.kindRank} = ${cursor.kindRank}
            AND ${sort.id} > ${cursor.id}
          )
        )
      )
    )
  `;
}

function automationSourceOrder(sort: AutomationSortColumns): SQL[] {
  return [
    desc(sort.active),
    asc(sort.nextActionAt),
    desc(sql`CASE WHEN NOT (${sort.active}) THEN ${sort.updatedAt} END`),
    asc(sort.kindRank),
    asc(sort.id),
  ];
}

function automationBoundaryAt(sort: AutomationSortColumns): SQL<string> {
  return sql<string>`to_char(
    (CASE WHEN ${sort.active} THEN ${sort.nextActionAt} ELSE ${sort.updatedAt} END) AT TIME ZONE 'UTC',
    'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
  )`;
}

async function listProjectAutomationRows(input: {
  cursor?: AutomationCursor | null;
  kind?: AutomationListKind;
  limit?: number;
  projectId: string;
  projectSlug?: string;
}): Promise<AutomationPageRow[]> {
  const db = getDb();
  const cursor = input.cursor ?? null;
  const sourceLimit = input.limit === undefined ? undefined : input.limit + 1;
  const oneTimeSort: AutomationSortColumns = {
    active: sql<boolean>`${scheduledTaskLaunches.nextAttemptAt} IS NOT NULL`,
    id: sql<string>`${scheduledTaskLaunches.id}::text COLLATE "C"`,
    // `0::int`, not `0`. A BARE integer literal in ORDER BY is an ORDINAL
    // POSITION to Postgres, not a constant — `ORDER BY 0` is out of range and
    // the whole query dies with "ORDER BY position 0 is not in select list",
    // which took the project Automations tab down with it. The cast makes it an
    // expression, which is what a rank constant has to be.
    //
    // `1::int` below was NOT breaking anything: within one source every row has
    // the same rank, so the key is inert, and `ORDER BY 1` happened to resolve
    // to that query's first selected column — `runSchedules.id`, already the
    // next tiebreaker. It is cast for the same reason regardless: as an ordinal
    // it silently tracks the select list, so reordering the columns would
    // change the sort. Cross-KIND ordering never came from here — it is the
    // `kindRank(type)` comparator that merges the three sources.
    kindRank: sql<number>`0::int`,
    nextActionAt: sql<Date | null>`${scheduledTaskLaunches.nextAttemptAt}`,
    updatedAt: sql<Date>`${scheduledTaskLaunches.updatedAt}`,
  };
  const recurringNextActionAt = sql<Date | null>`CASE
    WHEN ${runSchedules.enabled} THEN ${runSchedules.nextFireAt}
    ELSE NULL
  END`;
  const recurringSort: AutomationSortColumns = {
    active: sql<boolean>`${recurringNextActionAt} IS NOT NULL`,
    id: sql<string>`${runSchedules.id}::text COLLATE "C"`,
    kindRank: sql<number>`1::int`,
    nextActionAt: recurringNextActionAt,
    updatedAt: sql<Date>`${runSchedules.updatedAt}`,
  };
  const agentNextActionAt = sql<Date | null>`CASE
    WHEN ${agentSchedules.triggerType} = 'cron' AND ${agentSchedules.enabled}
      THEN ${agentSchedules.nextFireAt}
    ELSE NULL
  END`;
  const agentSort: AutomationSortColumns = {
    active: sql<boolean>`${agentNextActionAt} IS NOT NULL`,
    id: sql<string>`${agentSchedules.id}::text COLLATE "C"`,
    kindRank: sql<number>`CASE
      WHEN ${agentSchedules.triggerType} = 'cron' THEN 2
      ELSE 3
    END`,
    nextActionAt: agentNextActionAt,
    updatedAt: sql<Date>`${agentSchedules.updatedAt}`,
  };
  const launchesQuery = db
    .select({
      ...scheduledLaunchSelection,
      boundaryAt: automationBoundaryAt(oneTimeSort),
    })
    .from(scheduledTaskLaunches)
    .leftJoin(runs, eq(runs.scheduledLaunchId, scheduledTaskLaunches.id))
    .leftJoin(users, eq(users.id, scheduledTaskLaunches.createdByUserId))
    .where(
      and(
        eq(scheduledTaskLaunches.projectId, input.projectId),
        automationRowsAfterCursor({ cursor, sort: oneTimeSort }),
      ),
    )
    .orderBy(...automationSourceOrder(oneTimeSort));
  const recurringQuery = db
    .select({
      id: runSchedules.id,
      boundaryAt: automationBoundaryAt(recurringSort),
      name: runSchedules.name,
      taskTitle: tasks.title,
      cronExpr: runSchedules.cronExpr,
      timezone: runSchedules.timezone,
      overlapPolicy: runSchedules.overlapPolicy,
      queueOnePending: runSchedules.queueOnePending,
      queuedFireAt: runSchedules.queuedFireAt,
      nextFireAt: runSchedules.nextFireAt,
      enabled: runSchedules.enabled,
      lastOutcome: runSchedules.lastFireOutcome,
      lastError: runSchedules.lastFireError,
      runId: runs.id,
      runStatus: runs.status,
      updatedAt: runSchedules.updatedAt,
    })
    .from(runSchedules)
    .leftJoin(tasks, eq(tasks.id, runSchedules.taskId))
    .leftJoin(runs, eq(runs.id, runSchedules.lastRunId))
    .where(
      and(
        eq(runSchedules.projectId, input.projectId),
        automationRowsAfterCursor({ cursor, sort: recurringSort }),
      ),
    )
    .orderBy(...automationSourceOrder(recurringSort));
  const agentQuery = db
    .select({
      id: agentSchedules.id,
      boundaryAt: automationBoundaryAt(agentSort),
      triggerType: agentSchedules.triggerType,
      cronExpr: agentSchedules.cronExpr,
      timezone: agentSchedules.timezone,
      nextFireAt: agentSchedules.nextFireAt,
      eventMatch: agentSchedules.eventMatch,
      enabled: agentSchedules.enabled,
      lastOutcome: agentSchedules.lastOutcome,
      lastErrorCode: agentSchedules.lastErrorCode,
      lastErrorMessage: agentSchedules.lastErrorMessage,
      lastRunId: agentSchedules.lastRunId,
      runStatus: runs.status,
      agentKind: runs.agentKind,
      updatedAt: agentSchedules.updatedAt,
      agentId: agents.id,
      agentName: agents.name,
    })
    .from(agentSchedules)
    .innerJoin(agents, eq(agents.id, agentSchedules.agentId))
    .leftJoin(runs, eq(runs.id, agentSchedules.lastRunId))
    .innerJoin(
      agentProjectLinks,
      and(
        eq(agentProjectLinks.agentId, agentSchedules.agentId),
        eq(agentProjectLinks.projectId, agentSchedules.projectId),
        eq(agentProjectLinks.enabled, true),
      ),
    )
    .where(
      and(
        eq(agentSchedules.projectId, input.projectId),
        // ADR-151: a `mention` binding has no cadence, no trigger expression,
        // and no next action — it is a summon GRANT, not an automation. The
        // `agent_cron`/`agent_event` projection below would label it
        // `agent_event` with an empty trigger and a detail href that resolves
        // to nothing. Its home is Project Settings → Agents.
        ne(agentSchedules.triggerType, "mention"),
        automationRowsAfterCursor({ cursor, sort: agentSort }),
      ),
    )
    .orderBy(...automationSourceOrder(agentSort));
  const [launches, recurring, bindings] = await Promise.all([
    input.kind === undefined || input.kind === "one_time_task_launch"
      ? sourceLimit === undefined
        ? launchesQuery
        : launchesQuery.limit(sourceLimit)
      : [],
    input.kind === undefined || input.kind === "recurring_task_schedule"
      ? sourceLimit === undefined
        ? recurringQuery
        : recurringQuery.limit(sourceLimit)
      : [],
    input.kind === undefined || input.kind === "agent"
      ? sourceLimit === undefined
        ? agentQuery
        : agentQuery.limit(sourceLimit)
      : [],
  ]);
  const projectIdentifier = input.projectSlug ?? input.projectId;
  const rows: AutomationPageRow[] = [
    ...launches.map((row) => {
      const dto = toScheduledLaunchDto(row);

      return {
        id: dto.id,
        revision: dto.revision,
        taskId: dto.task.id,
        boundaryAt: row.boundaryAt,
        type: "one_time_task_launch" as const,
        name: `Schedule ${dto.task.key}-${dto.task.number}`,
        target: dto.task.title,
        trigger: dto.scheduledLocalTime,
        timezone: dto.timezone,
        nextActionAt: dto.nextAttemptAt,
        state: dto.state,
        latestOutcome: dto.latestOutcome,
        errorCode: dto.errorCode,
        errorMessage: dto.errorMessage,
        lateByMs: dto.lateByMs,
        resultingRun: dto.resultingRun,
        detailHref: `/api/projects/${projectIdentifier}/automations/one_time_task_launch/${dto.id}`,
        updatedAt: dto.updatedAt,
      };
    }),
    ...recurring.map((row) => ({
      id: row.id,
      boundaryAt: row.boundaryAt,
      type: "recurring_task_schedule" as const,
      name: row.name,
      target: row.taskTitle ?? "Deleted task",
      trigger: row.cronExpr,
      timezone: row.timezone,
      overlapPolicy: row.overlapPolicy,
      queueOnePending: row.queueOnePending,
      queuedFireAt: iso(row.queuedFireAt),
      nextActionAt: row.enabled ? iso(row.nextFireAt) : null,
      state: row.enabled ? "Enabled" : "Disabled",
      latestOutcome: row.lastOutcome,
      errorCode: null,
      errorMessage: row.lastError,
      lateByMs: null,
      resultingRun:
        row.runId && row.runStatus
          ? { id: row.runId, status: row.runStatus }
          : null,
      detailHref: `/api/projects/${projectIdentifier}/automations/recurring_task_schedule/${row.id}`,
      updatedAt: iso(row.updatedAt)!,
    })),
    ...bindings.map((row): AutomationPageRow => {
      const common = {
        id: row.id,
        boundaryAt: row.boundaryAt,
        name: row.agentName,
        target: row.agentName,
        timezone: row.timezone,
        nextActionAt:
          row.triggerType === "cron" && row.enabled ? iso(row.nextFireAt) : null,
        state: row.enabled ? "Enabled" : "Disabled",
        latestOutcome: row.lastOutcome,
        errorCode: row.lastErrorCode,
        errorMessage: row.lastErrorMessage,
        lateByMs: null,
        resultingRun:
          row.lastRunId && row.runStatus
            ? {
                id: row.lastRunId,
                status: row.runStatus,
                agentKind: row.agentKind,
                operationalOutcome: null,
              }
            : null,
        updatedAt: iso(row.updatedAt)!,
      };

      if (row.triggerType === "cron") {
        return {
          ...common,
          type: "agent_cron",
          trigger: row.cronExpr ?? "",
          detailHref: `/api/projects/${projectIdentifier}/automations/agent_cron/${row.id}`,
        };
      }

      return {
        ...common,
        type: "agent_event",
        trigger: Array.isArray(row.eventMatch?.kinds)
          ? row.eventMatch.kinds.join(", ")
          : "",
        eventFilters: row.eventMatch?.filters ?? null,
        detailHref: `/api/projects/${projectIdentifier}/automations/agent_event/${row.id}`,
      };
    }),
  ];

  return rows.sort(compareAutomationRows);
}

/** Hydrate only the selected outward rows, while their current source grants remain locked. */
async function hydrateAutomationEvidence(
  rows: AutomationRow[],
  recipient?: KnowledgeRecipient,
): Promise<AutomationRow[]> {
  const runIds = rows.flatMap((row) =>
    row.resultingRun ? [row.resultingRun.id] : [],
  );

  if (!runIds.length) return rows;

  return getDb().transaction(async (tx) => {
    await authorizeRunsKnowledgeDisclosure(tx, recipient, runIds);
    const outcomes = await inspectOperationalOutcomes(
      tx,
      rows.flatMap((row) =>
        row.resultingRun?.agentKind === "operational"
          ? [row.resultingRun.id]
          : [],
      ),
    );

    return rows.map((row) =>
      row.resultingRun?.agentKind === "operational"
        ? {
            ...row,
            resultingRun: {
              ...row.resultingRun,
              operationalOutcome: outcomes.get(row.resultingRun.id) ?? null,
            },
          }
        : row,
    );
  });
}

export async function listProjectAutomations(input: {
  recipient?: KnowledgeRecipient;
  projectId: string;
  projectSlug?: string;
  limit: number;
  kind?: AutomationListKind;
  cursor?: string;
}): Promise<{ rows: AutomationRow[]; nextCursor: string | null }> {
  const scope = createHash("sha256")
    .update(JSON.stringify([input.projectId, input.kind ?? null]))
    .digest("base64url");
  const cursor = decodeAutomationCursor(input.cursor, input.kind, scope);
  const ordered = await listProjectAutomationRows({
    ...input,
    cursor,
    limit: input.limit,
  });
  const page = ordered.slice(0, input.limit);
  const finalRow = page.at(-1);

  log.debug(
    {
      projectId: input.projectId,
      kind: input.kind ?? "all",
      count: page.length,
    },
    "project automations projected",
  );

  return {
    rows: await hydrateAutomationEvidence(
      page.map(({ boundaryAt: _boundaryAt, ...row }) => row),
      input.recipient,
    ),
    nextCursor:
      finalRow && ordered.length > page.length
        ? encodeAutomationCursor(finalRow, scope)
        : null,
  };
}

export async function getProjectAutomationDetail(input: {
  recipient?: KnowledgeRecipient;
  projectId: string;
  projectSlug?: string;
  kind: AutomationKind;
  automationId: string;
}): Promise<AutomationRow | null> {
  const rows = await listProjectAutomationRows({
    projectId: input.projectId,
    projectSlug: input.projectSlug,
  });

  const row = rows.find(
    (row) => row.type === input.kind && row.id === input.automationId,
  );

  if (!row) return null;
  const { boundaryAt: _boundaryAt, ...detail } = row;
  const [hydrated] = await hydrateAutomationEvidence([detail], input.recipient);

  return hydrated ?? null;
}
