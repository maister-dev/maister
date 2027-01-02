import "server-only";

import type { KnowledgeRecipient } from "@/lib/brain/knowledge-run-disclosure";
import type { SQL } from "drizzle-orm";
import type { Db } from "@/lib/execution-host/db";
import type { TaskLaunchReceipt } from "@/lib/tasks/launch-types";
import type { RunStatusValue } from "@/lib/runs/run-status-values";
import type { AgentActivityTimestampProvenance } from "@/lib/agents/activity-types";
import type {
  OperationalOutcome,
  OperationalTerminal,
} from "@/lib/run-results/operational-types";
import type {
  ScheduledAgentRequestSnapshot,
  ScheduledRequestState,
} from "@/lib/agents/scheduled-request";
import type { AgentTriggerAttemptOutcome } from "@/lib/agents/trigger-attempt-types";

import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import pino from "pino";

import {
  authorizedWorkRunIds,
  projectAgentParticipationSql,
  workProjectAuthoritySql,
  workRunNeedsDisclosureSql,
} from "./work-history-sources";

import {
  agentTriggerAttempts,
  taskLaunchIntents,
  tasks,
  hitlRequests,
  projects,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { authorizeCompanyUserAction } from "@/lib/company/authority";
import { installationCompany } from "@/lib/company/grants";
import { resolveKnowledgePrincipal } from "@/lib/brain/knowledge-access";
import { companyRunHistoryReadPolicy } from "@/lib/agents/company-run-read-access";
import { ACTIVE_AGENT_RUN_STATUSES } from "@/lib/agents/activity-status";
import {
  decodeAgentActivityCursor,
  encodeAgentActivityCursor,
} from "@/lib/agents/activity-cursor";
import { TERMINAL_RUN_STATUSES } from "@/lib/runs/run-status-sets";
import { RUN_STATUS_VALUES } from "@/lib/runs/run-status-values";
import { MaisterError } from "@/lib/errors";
import { parseScheduledRequestSnapshot } from "@/lib/agents/scheduled-request";
import { inspectOperationalOutcomes } from "@/lib/run-results/operational-projection";
import { authorizeRunsKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";

const log = pino({
  name: "agent-activity",
  level: process.env.LOG_LEVEL ?? "info",
});

type AgentOutcome = OperationalTerminal["effectiveOutcome"];
type RunSummary = {
  runId: string;
  status: RunStatusValue;
  at: string;
  outcome: AgentOutcome | null;
};
export type AgentActivitySummary = {
  retainedRunCount: number;
  activeRunCount: number;
  attemptCount: number | null;
  lastLaunched: (RunSummary & { estimated: boolean }) | null;
  lastCompleted: RunSummary | null;
};

function witnessedAssignments(projectId: string): SQL {
  return sql`
    SELECT agent_target_witness#>>'{previous,agentId}' AS agent_id
    FROM task_activity WHERE project_id=${projectId}
      AND agent_target_witness#>>'{previous,agentId}' IS NOT NULL
    UNION ALL
    SELECT agent_target_witness#>>'{next,agentId}'
    FROM task_activity WHERE project_id=${projectId}
      AND agent_target_witness#>>'{next,agentId}' IS NOT NULL`;
}

export type DetachedProjectAgent = { agentId: string; displayName: string };

export type ActivityReader = { userId: string; canReadRepoFiles: boolean };

/**
 * Authorize distinct Runs in native disclosure batches, independently of the
 * public sort, filters or cursor. Never use the batch boundary as a history cap.
 * The caller binds the result as one PostgreSQL text[] parameter.
 */
export async function readAuthorizedActivityIds(
  db: Db,
  userId: string,
  candidates: SQL,
): Promise<readonly string[]> {
  const batchSize = 256;
  const ids: string[] = [];
  let after: string | undefined;

  for (;;) {
    const batch = await db.execute<{ id: string }>(sql`
      SELECT DISTINCT candidate.id FROM (${candidates}) candidate
      ${after === undefined ? sql.empty() : sql`WHERE candidate.id > ${after}`}
      ORDER BY candidate.id LIMIT ${batchSize}`);
    const allowed = await authorizedWorkRunIds(
      db,
      userId,
      batch.rows.map(({ id }) => id),
    );

    ids.push(...allowed);
    if (batch.rows.length < batchSize) return ids;
    after = batch.rows[batchSize - 1].id;
  }
}

/** A Flow persona can prove participation without becoming a separate launch. */
function activitySubjects(projectId: string): SQL {
  return sql`
    SELECT r.id, r.source_agent_id AS agent_id,
      ${workRunNeedsDisclosureSql()} AS guarded, true AS launched
    FROM runs r
    WHERE r.project_id=${projectId} AND r.run_kind IN ('agent','flow')
      AND r.source_agent_id IS NOT NULL AND r.agent_conversation_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM specialist_run_links s WHERE s.run_id=r.id)
    UNION ALL
    SELECT r.id, participation.agent_id, true, participation.role <> 'node_participant'
    FROM runs r ${projectAgentParticipationSql({ projectId })}
    WHERE r.project_id=${projectId}
      AND participation.role IN ('specialist','carrier','node_participant')`;
}

async function visibleActivitySubjects(
  db: Db,
  reader: ActivityReader,
  candidates: SQL,
): Promise<SQL> {
  const ordinary = sql`SELECT id,agent_id FROM (${candidates}) source WHERE NOT guarded`;
  if (!reader.canReadRepoFiles) return ordinary;
  const authority = await resolveKnowledgePrincipal(
    db,
    { kind: "user", userId: reader.userId },
    "knowledge:read",
  );
  const allowed = await readAuthorizedActivityIds(
    db,
    reader.userId,
    sql`
    SELECT r.id FROM runs r JOIN (${candidates}) source ON source.id=r.id
    WHERE source.guarded AND ${workProjectAuthoritySql(authority)}`,
  );
  if (!allowed.length) return ordinary;

  return sql`SELECT id,agent_id FROM (${candidates}) source
    WHERE NOT guarded OR id = ANY(${sql.param(allowed)}::text[])`;
}

/** Restrict header, catalog, historical names and links to the same sources as Work. */
export async function sessionActivityRunIds(
  db: Db,
  projectId: string,
  agentId: string | readonly string[],
  reader: ActivityReader,
): Promise<SQL> {
  const ids = typeof agentId === "string" ? [agentId] : agentId;
  const subjects = await visibleActivitySubjects(
    db,
    reader,
    sql`
    SELECT * FROM (${activitySubjects(projectId)}) subject
    WHERE launched AND agent_id = ANY(${sql.param(ids)}::text[])`,
  );

  return sql`SELECT DISTINCT id FROM (${subjects}) permitted`;
}

/** The project catalog uses a stable qualified identifier even after package removal. */
export async function readDetachedProjectAgents(
  db: Db,
  projectId: string,
  reader: ActivityReader,
  agentId?: string,
): Promise<DetachedProjectAgent[]> {
  const detached = sql`
    ${agentId === undefined ? sql`true` : sql`e.agent_id=${agentId}`}
    AND NOT EXISTS (
      SELECT 1 FROM agent_project_links l
      WHERE l.project_id=${projectId} AND l.agent_id=e.agent_id
    )`;
  const subjects = await visibleActivitySubjects(
    db,
    reader,
    sql`
    SELECT * FROM (${activitySubjects(projectId)}) e WHERE ${detached}`,
  );
  // A linked attempt or incident is represented by its authorized launch.
  // Preserve pre-run and retained rowless evidence independently.
  const { rows } = await db.execute<DetachedProjectAgent>(sql`
    WITH evidence AS (
      ${witnessedAssignments(projectId)}
      UNION ALL SELECT source_agent_id FROM agent_trigger_attempts
        WHERE project_id=${projectId} AND run_id IS NULL
      UNION ALL SELECT episode.source_agent_id FROM agent_incident_episodes episode
        WHERE episode.project_id=${projectId} AND EXISTS (
          SELECT 1 FROM agent_incident_occurrences occurrence
          WHERE occurrence.episode_id=episode.id AND occurrence.run_id IS NULL
        )
      UNION ALL SELECT agent_id FROM (${subjects}) permitted
    )
    SELECT DISTINCT e.agent_id AS "agentId", coalesce(a.name,e.agent_id) AS "displayName"
    FROM evidence e LEFT JOIN agents a ON a.id=e.agent_id
    WHERE e.agent_id IS NOT NULL AND ${detached}
    ORDER BY "agentId"`);

  return rows;
}

export const utcTimestamp = (
  column: ReturnType<typeof sql>,
): ReturnType<typeof sql<string>> =>
  sql<string>`to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

function attemptScope(permitted: SQL): SQL {
  return sql`(${agentTriggerAttempts.runId} IS NULL OR EXISTS (
    SELECT 1 FROM runs linked WHERE linked.id = ${agentTriggerAttempts.runId}
    AND linked.source_agent_id = ${agentTriggerAttempts.sourceAgentId}
    AND linked.project_id = ${agentTriggerAttempts.projectId}
    AND linked.id IN (${permitted})
  ))`;
}

/** One SQL statement aggregates all requested identities, including identities with no retained runs. */
export async function getAgentActivitySummaries(
  db: Db,
  projectId: string,
  agentIds: readonly string[],
  permittedRunIds?: SQL,
): Promise<Map<string, AgentActivitySummary>> {
  if (!agentIds.length) return new Map();
  const ids = [...new Set(agentIds)];
  const result = await db.execute<{
    agent_id: string;
    retained: number;
    active: number;
    attempts: number | null;
    latest: AgentActivitySummary["lastLaunched"];
    completed: AgentActivitySummary["lastCompleted"];
  }>(sql`
    WITH requested AS (SELECT unnest(${sql.param(ids)}::text[]) AS agent_id),
    ${permittedRunIds ? sql`permitted AS MATERIALIZED (${permittedRunIds}),` : sql.empty()}
    totals AS (
      SELECT source_agent_id, count(*)::int AS retained,
        count(*) FILTER (WHERE status IN ${ACTIVE_AGENT_RUN_STATUSES})::int AS active
      FROM runs WHERE project_id=${projectId} AND source_agent_id IN (SELECT agent_id FROM requested)
        AND agent_conversation_id IS NULL
        ${permittedRunIds ? sql`AND runs.id IN (SELECT id FROM permitted)` : sql``}
      GROUP BY source_agent_id
    ), attempts AS (
      SELECT source_agent_id, CASE WHEN bool_or(provenance='legacy_latest') THEN NULL ELSE count(*)::int END AS amount
      FROM agent_trigger_attempts WHERE project_id=${projectId} AND source_agent_id IN (SELECT agent_id FROM requested)
        ${permittedRunIds ? sql`AND ${attemptScope(sql`SELECT id FROM permitted`)}` : sql.empty()}
      GROUP BY source_agent_id
    )
    SELECT requested.agent_id, coalesce(totals.retained,0) AS retained, coalesce(totals.active,0) AS active,
      CASE WHEN attempts.source_agent_id IS NULL THEN 0 ELSE attempts.amount END AS attempts,
      latest.value AS latest, completed.value AS completed
    FROM requested LEFT JOIN totals ON totals.source_agent_id=requested.agent_id
    LEFT JOIN attempts ON attempts.source_agent_id=requested.agent_id
    LEFT JOIN LATERAL (
      SELECT json_build_object('runId',r.id,'status',r.status,'at',${utcTimestamp(sql`r.activity_sort_at`)},
        'estimated',r.activity_timestamp_provenance NOT IN ('launch','verified_creation'),
        'outcome',r.operational_terminal->>'effectiveOutcome') AS value
      FROM runs r WHERE r.project_id=${projectId} AND r.source_agent_id=requested.agent_id
        AND r.agent_conversation_id IS NULL
        ${permittedRunIds ? sql`AND r.id IN (SELECT id FROM permitted)` : sql``}
      ORDER BY r.activity_sort_at DESC,r.id DESC LIMIT 1
    ) latest ON true
    LEFT JOIN LATERAL (
      SELECT json_build_object('runId',r.id,'status',r.status,'at',${utcTimestamp(sql`r.ended_at`)},
        'outcome',r.operational_terminal->>'effectiveOutcome') AS value
      FROM runs r WHERE r.project_id=${projectId} AND r.source_agent_id=requested.agent_id
        AND r.agent_conversation_id IS NULL
        ${permittedRunIds ? sql`AND r.id IN (SELECT id FROM permitted)` : sql``}
        AND r.status IN ${[...TERMINAL_RUN_STATUSES]} AND r.ended_at IS NOT NULL
      ORDER BY r.ended_at DESC,r.id DESC LIMIT 1
    ) completed ON true
  `);

  return new Map(
    result.rows.map((row) => [
      row.agent_id,
      {
        retainedRunCount: row.retained,
        activeRunCount: row.active,
        attemptCount: row.attempts,
        lastLaunched: row.latest,
        lastCompleted: row.completed,
      },
    ]),
  );
}

const agentRunHistoryFiltersSchema = z
  .object({
    agentId: z.string().min(1).max(256),
    limit: z.number().int().min(1).max(100).default(25),
    cursor: z.string().min(1).max(2048).optional(),
    status: z.enum(RUN_STATUS_VALUES).optional(),
    triggerSource: z
      .enum(["manual", "cron", "domain_event", "webhook", "flow", "scheduled"])
      .optional(),
    outcome: z
      .enum(["success", "partial", "blocked", "failed", "cancelled", "crashed"])
      .optional(),
  })
  .strict();

const historySchema = agentRunHistoryFiltersSchema
  .extend({ projectId: z.string().min(1).max(256) })
  .strict();

export type CompanyAgentHistoryFilter = z.input<
  typeof agentRunHistoryFiltersSchema
>;
export type AgentHistoryFilter = z.input<typeof historySchema>;
export type AgentHistoryItem = {
  runId: string;
  agentId: string;
  runKind: "agent" | "flow";
  status: RunStatusValue;
  triggerSource: typeof runs.$inferSelect.triggerSource;
  launchedAt: string | null;
  sortAt: string;
  timestampProvenance: AgentActivityTimestampProvenance;
  workspaceAvailable: boolean;
  outcome: AgentOutcome | null;
  retryOfRunId: string | null;
  scheduledRequestState: ScheduledRequestState;
  scheduledRequest?: ScheduledAgentRequestSnapshot;
};
export type ActivityPage<T> = {
  items: T[];
  nextCursor: string | null;
  asOf: string;
};

export async function activityPageBounds(
  db: Db,
  scope: string,
  cursor: string | undefined,
): Promise<{ upper: string; at: string | null; id: string | null }> {
  if (cursor) return decodeAgentActivityCursor(scope, cursor);
  const result = await db.execute<{ at: string }>(
    sql`SELECT ${utcTimestamp(sql`clock_timestamp()`)} AS at`,
  );

  return { upper: result.rows[0].at, at: null, id: null };
}

/** Cursor membership is bounded by launch time; status/outcome filters remain live canonical state. */
export async function getAgentRunHistory(
  db: Db,
  input: AgentHistoryFilter,
  permittedRunIds?: SQL,
): Promise<ActivityPage<AgentHistoryItem>> {
  const parsed = historySchema.safeParse(input);

  if (!parsed.success)
    throw new MaisterError("CONFIG", "Invalid agent history filters", {
      details: { issues: parsed.error.issues },
    });
  const { projectId, agentId, status, triggerSource, outcome } = parsed.data;
  const scope = JSON.stringify([
    "runs",
    projectId,
    agentId,
    status ?? null,
    triggerSource ?? null,
    outcome ?? null,
  ]);

  return readAgentRunHistoryPage(
    db,
    parsed.data,
    scope,
    permittedRunIds
      ? sql`${runs.projectId}=${projectId} AND ${runs.id} IN (${permittedRunIds})`
      : eq(runs.projectId, projectId),
  );
}

/** Current company authority and captured source closure govern retained metadata, including retired roles. */
export async function getCompanyAgentRunHistory(
  db: Db,
  userId: string,
  input: CompanyAgentHistoryFilter,
): Promise<ActivityPage<AgentHistoryItem>> {
  const parsed = agentRunHistoryFiltersSchema.safeParse(input);

  if (!parsed.success)
    throw new MaisterError("CONFIG", "Invalid company agent history filters", {
      details: { issues: parsed.error.issues },
    });

  return db.transaction(async (tx) => {
    const companyId = await installationCompany(tx);
    const authority = await authorizeCompanyUserAction(
      tx,
      userId,
      companyId,
      "assignments:read",
    );
    const identity = await resolveKnowledgePrincipal(
      tx,
      { kind: "user", userId },
      "knowledge:read",
    );

    if (identity.kind !== "user")
      throw new MaisterError(
        "UNAUTHORIZED",
        "A current receiving user is required for company history",
      );
    const { agentId, status, triggerSource, outcome, cursor } = parsed.data;
    const scope = JSON.stringify([
      "company-runs",
      companyId,
      agentId,
      userId,
      authority.witness.authorityId,
      authority.witness.revision,
      status ?? null,
      triggerSource ?? null,
      outcome ?? null,
    ]);
    const page = await readAgentRunHistoryPage(
      tx,
      parsed.data,
      scope,
      sql`${runs.companyId}=${companyId} AND (${companyRunHistoryReadPolicy(identity)})`,
    );

    log.debug(
      {
        companyId,
        agentId,
        userId,
        itemCount: page.items.length,
        continued: cursor !== undefined,
      },
      "company retained history read",
    );

    return page;
  });
}

async function readAgentRunHistoryPage(
  db: Db,
  input: z.output<typeof agentRunHistoryFiltersSchema>,
  scope: string,
  ownerReadPolicy: SQL,
): Promise<ActivityPage<AgentHistoryItem>> {
  const { agentId, limit, cursor, status, triggerSource, outcome } = input;
  const bounds = await activityPageBounds(db, scope, cursor);
  const rows = await db
    .select({
      runId: runs.id,
      agentId: runs.sourceAgentId,
      runKind: runs.runKind,
      status: runs.status,
      triggerSource: runs.triggerSource,
      launchedAt: runs.launchedAt,
      sortAt: utcTimestamp(sql`${runs.activitySortAt}`),
      timestampProvenance: runs.activityTimestampProvenance,
      workspaceAvailable: sql<boolean>`${workspaces.id} IS NOT NULL`,
      outcome: sql<AgentOutcome | null>`${runs.operationalTerminal}->>'effectiveOutcome'`,
      retryOfRunId: runs.retryOfRunId,
      scheduledRequestState: sql<ScheduledRequestState>`CASE
        WHEN ${runs.scheduledRequestSnapshot} IS NOT NULL THEN CASE
          WHEN ${runs.scheduledRequestSnapshot}->>'requestAtLaunch' IS NULL THEN 'empty' ELSE 'present' END
        WHEN ${runs.triggerSource}='cron' THEN 'legacy_unrecorded' ELSE 'not_applicable' END`,
    })
    .from(runs)
    .leftJoin(
      workspaces,
      and(eq(workspaces.runId, runs.id), isNull(workspaces.removedAt)),
    )
    .where(
      and(
        ownerReadPolicy,
        isNull(runs.agentConversationId),
        eq(runs.sourceAgentId, agentId),
        inArray(runs.runKind, ["agent", "flow"]),
        sql`${runs.activitySortAt} <= ${bounds.upper}::timestamptz`,
        bounds.at
          ? sql`(${runs.activitySortAt},${runs.id}) < (${bounds.at}::timestamptz,${bounds.id})`
          : undefined,
        status ? eq(runs.status, status) : undefined,
        triggerSource ? eq(runs.triggerSource, triggerSource) : undefined,
        outcome
          ? sql`${runs.operationalTerminal}->>'effectiveOutcome'=${outcome}`
          : undefined,
      ),
    )
    .orderBy(
      sql`${runs.activitySortAt} DESC NULLS LAST`,
      sql`${runs.id} DESC NULLS LAST`,
    )
    .limit(limit + 1);
  const items: AgentHistoryItem[] = rows.slice(0, limit).map((row) => {
    if (
      !row.agentId ||
      !row.timestampProvenance ||
      (row.runKind !== "agent" && row.runKind !== "flow")
    )
      throw new MaisterError("CONFIG", "Agent history identity is incomplete", {
        details: { runId: row.runId },
      });

    return {
      ...row,
      agentId: row.agentId,
      runKind: row.runKind,
      timestampProvenance: row.timestampProvenance,
      launchedAt: row.launchedAt?.toISOString() ?? null,
    };
  });
  const last = items.at(-1);

  return {
    items,
    asOf: bounds.upper,
    nextCursor:
      rows.length > limit && last
        ? encodeAgentActivityCursor(scope, {
            upper: bounds.upper,
            at: last.sortAt,
            id: last.runId,
          })
        : null,
  };
}

/** Protected result bodies are hydrated only after the HTTP/page owner grants repository-content access. */
export async function loadAgentHistoryEvidence(
  db: Db,
  page: ActivityPage<AgentHistoryItem>,
  scope: { projectId: string; agentId: string; recipient?: KnowledgeRecipient },
): Promise<
  ActivityPage<AgentHistoryItem & { operationalOutcome?: OperationalOutcome }>
> {
  const ids = page.items.map((row) => row.runId);

  return db.transaction(async (tx) => {
    await authorizeRunsKnowledgeDisclosure(tx, scope.recipient, ids);
    const [outcomes, snapshots] = await Promise.all([
      inspectOperationalOutcomes(tx, ids),
      ids.length
        ? tx
            .select({ id: runs.id, snapshot: runs.scheduledRequestSnapshot })
            .from(runs)
            .where(
              and(
                eq(runs.projectId, scope.projectId),
                eq(runs.sourceAgentId, scope.agentId),
                isNull(runs.agentConversationId),
                inArray(runs.id, ids),
              ),
            )
        : Promise.resolve([]),
    ]);
    const requests = new Map(
      snapshots.map((row) => [
        row.id,
        parseScheduledRequestSnapshot(row.snapshot),
      ]),
    );

    return {
      ...page,
      items: page.items.map((row) => {
        const operationalOutcome = outcomes.get(row.runId);
        const scheduledRequest = requests.get(row.runId);

        return {
          ...row,
          ...(operationalOutcome ? { operationalOutcome } : {}),
          ...(scheduledRequest ? { scheduledRequest } : {}),
        };
      }),
    };
  });
}

/** Call only after a live readRepoFiles grant; raw input never enters the base page projection. */
export async function loadAgentAttemptEvidence(
  db: Db,
  page: ActivityPage<AgentAttemptItem>,
  scope: { projectId: string; agentId: string; recipient?: KnowledgeRecipient },
): Promise<ActivityPage<AgentAttemptItem>> {
  const ids = page.items.map((row) => row.attemptId);

  return db.transaction(async (tx) => {
    await authorizeRunsKnowledgeDisclosure(
      tx,
      scope.recipient,
      page.items.flatMap((row) => (row.runId === null ? [] : [row.runId])),
    );

    if (!ids.length) return page;
    const rows = await tx
      .select({
        id: agentTriggerAttempts.id,
        snapshot: agentTriggerAttempts.scheduledRequestSnapshot,
      })
      .from(agentTriggerAttempts)
      .where(
        and(
          eq(agentTriggerAttempts.projectId, scope.projectId),
          eq(agentTriggerAttempts.sourceAgentId, scope.agentId),
          inArray(agentTriggerAttempts.id, ids),
        ),
      );
    const requests = new Map(
      rows.map((row) => [row.id, parseScheduledRequestSnapshot(row.snapshot)]),
    );

    return {
      ...page,
      items: page.items.map((row) => {
        const scheduledRequest = requests.get(row.attemptId);

        return { ...row, ...(scheduledRequest ? { scheduledRequest } : {}) };
      }),
    };
  });
}

/** Server-private execution evidence; the page owner must authorize repository-content access first. */
export async function loadRunScheduledRequest(
  db: Db,
  runId: string,
  projectId: string,
): Promise<ScheduledAgentRequestSnapshot | null> {
  const [row] = await db
    .select({ snapshot: runs.scheduledRequestSnapshot })
    .from(runs)
    .where(
      and(
        eq(runs.id, runId),
        eq(runs.projectId, projectId),
        isNull(runs.agentConversationId),
      ),
    );

  return parseScheduledRequestSnapshot(row?.snapshot);
}

export type AgentAttemptLaunchIntent = Readonly<{
  intentId: string;
  taskId: string;
  taskNumber: number;
  state: TaskLaunchReceipt["state"];
  reason: string | null;
}>;

export type AgentAttemptItem = {
  launchIntent?: AgentAttemptLaunchIntent;
  attemptId: string;
  triggerSource: string;
  claimedAt: string;
  settledAt: string | null;
  outcome: AgentTriggerAttemptOutcome | null;
  runId: string | null;
  reasonCode: string | null;
  provenance: "recorded" | "legacy_latest";
  scheduledRequestState: ScheduledRequestState;
  scheduledRequest?: ScheduledAgentRequestSnapshot;
};

export async function getAgentAttemptHistory(
  db: Db,
  input: Pick<AgentHistoryFilter, "projectId" | "agentId" | "limit" | "cursor">,
  permittedRunIds?: SQL,
): Promise<ActivityPage<AgentAttemptItem>> {
  const parsed = historySchema
    .pick({ projectId: true, agentId: true, limit: true, cursor: true })
    .safeParse(input);

  if (!parsed.success)
    throw new MaisterError("CONFIG", "Invalid agent attempt history filters");
  const { projectId, agentId, limit, cursor } = parsed.data;
  const scope = JSON.stringify(["attempts", projectId, agentId]);
  const bounds = await activityPageBounds(db, scope, cursor);
  const rows = await db
    .select({
      attemptId: agentTriggerAttempts.id,
      triggerSource: agentTriggerAttempts.triggerSource,
      claimedAt: utcTimestamp(sql`${agentTriggerAttempts.claimedAt}`),
      settledAt: agentTriggerAttempts.settledAt,
      outcome: agentTriggerAttempts.outcome,
      runId: agentTriggerAttempts.runId,
      reasonCode: agentTriggerAttempts.reasonCode,
      provenance: agentTriggerAttempts.provenance,
      scheduledRequestState: sql<ScheduledRequestState>`CASE
        WHEN ${agentTriggerAttempts.scheduledRequestSnapshot} IS NOT NULL THEN CASE
          WHEN ${agentTriggerAttempts.scheduledRequestSnapshot}->>'requestAtLaunch' IS NULL THEN 'empty' ELSE 'present' END
        WHEN ${agentTriggerAttempts.triggerSource}='cron' THEN 'legacy_unrecorded' ELSE 'not_applicable' END`,
    })
    .from(agentTriggerAttempts)
    .where(
      and(
        eq(agentTriggerAttempts.projectId, projectId),
        eq(agentTriggerAttempts.sourceAgentId, agentId),
        permittedRunIds ? attemptScope(permittedRunIds) : undefined,
        sql`${agentTriggerAttempts.claimedAt} <= ${bounds.upper}::timestamptz`,
        bounds.at
          ? sql`(${agentTriggerAttempts.claimedAt},${agentTriggerAttempts.id}) < (${bounds.at}::timestamptz,${bounds.id})`
          : undefined,
      ),
    )
    .orderBy(
      desc(agentTriggerAttempts.claimedAt),
      desc(agentTriggerAttempts.id),
    )
    .limit(limit + 1);
  const visibleRows = rows.slice(0, limit);
  const attemptIds = visibleRows.map((row) => row.attemptId);
  const owners =
    attemptIds.length > 0
      ? await db
          .select({
            attemptId: agentTriggerAttempts.id,
            intentId: taskLaunchIntents.id,
            taskId: taskLaunchIntents.taskId,
            taskNumber: tasks.number,
            state: taskLaunchIntents.state,
            reason: taskLaunchIntents.reason,
          })
          .from(taskLaunchIntents)
          .innerJoin(tasks, eq(tasks.id, taskLaunchIntents.taskId))
          .innerJoin(
            agentTriggerAttempts,
            sql`${taskLaunchIntents.settingsSnapshot}->'serverExecution'->'execution'->'agentTriggerReservation'->>'attemptId'=${agentTriggerAttempts.id} AND ${taskLaunchIntents.settingsSnapshot}->'serverExecution'->'execution'->'agentTriggerReservation'->>'runId'=${agentTriggerAttempts.reservedRunId}`,
          )
          .where(
            and(
              eq(taskLaunchIntents.projectId, projectId),
              eq(agentTriggerAttempts.projectId, projectId),
              eq(agentTriggerAttempts.sourceAgentId, agentId),
              sql`${taskLaunchIntents.settingsSnapshot}->'serverExecution'->>'kind'='agent_trigger'`,
              inArray(agentTriggerAttempts.id, attemptIds),
            ),
          )
      : [];
  const ownersByAttempt = new Map(
    owners.map(({ attemptId, ...owner }) => [attemptId, owner]),
  );
  const items: AgentAttemptItem[] = visibleRows.map((row) => ({
    ...row,
    ...(ownersByAttempt.has(row.attemptId)
      ? { launchIntent: ownersByAttempt.get(row.attemptId) }
      : {}),
    settledAt: row.settledAt?.toISOString() ?? null,
    provenance: row.provenance === "claim" ? "recorded" : "legacy_latest",
  }));
  const last = items.at(-1);

  return {
    items,
    asOf: bounds.upper,
    nextCursor:
      rows.length > limit && last
        ? encodeAgentActivityCursor(scope, {
            upper: bounds.upper,
            at: last.claimedAt,
            id: last.attemptId,
          })
        : null,
  };
}

export type ActiveAgentExecution = {
  runId: string;
  projectId: string;
  projectSlug: string;
  projectName: string;
  agentId: string | null;
  displayName: string | null;
  status: RunStatusValue;
  runKind: "agent" | "flow";
  pool: "agent" | "flow";
  launchedAt: string | null;
  workspaceAvailable: boolean;
  pendingInputCount: number;
};

/** The caller supplies its already-authorized project set; an empty set never widens visibility. */
export async function getActiveAgentExecutions(
  db: Db,
  projectIds: readonly string[],
): Promise<ActiveAgentExecution[]> {
  if (!projectIds.length) return [];
  const rows = await db
    .select({
      runId: runs.id,
      projectId: projects.id,
      projectSlug: projects.slug,
      projectName: projects.name,
      agentId: runs.sourceAgentId,
      displayName: sql<
        string | null
      >`${runs.agentActivitySnapshot}->>'displayName'`,
      status: runs.status,
      runKind: runs.runKind,
      launchedAt: runs.launchedAt,
      workspaceAvailable: sql<boolean>`${workspaces.id} IS NOT NULL`,
      pendingInputCount: sql<number>`(SELECT count(*)::int FROM ${hitlRequests} WHERE ${hitlRequests.runId}=${runs.id} AND ${hitlRequests.respondedAt} IS NULL AND ${hitlRequests.supersededAt} IS NULL AND (${hitlRequests.activationState} IS NULL OR ${hitlRequests.activationState}='active'))`,
    })
    .from(runs)
    .innerJoin(projects, eq(projects.id, runs.projectId))
    .leftJoin(
      workspaces,
      and(eq(workspaces.runId, runs.id), isNull(workspaces.removedAt)),
    )
    .where(
      and(
        inArray(runs.projectId, [...projectIds]),
        isNull(runs.agentConversationId),
        isNull(projects.archivedAt),
        inArray(runs.status, ACTIVE_AGENT_RUN_STATUSES),
        sql`(${runs.runKind}='agent' OR (${runs.runKind}='flow' AND ${runs.sourceAgentId} IS NOT NULL))`,
      ),
    )
    .orderBy(desc(runs.activitySortAt), desc(runs.id));

  return rows.map((row) => {
    if (row.runKind !== "agent" && row.runKind !== "flow")
      throw new MaisterError("CONFIG", "Unexpected agent execution kind");

    return {
      ...row,
      runKind: row.runKind,
      pool: row.runKind,
      launchedAt: row.launchedAt?.toISOString() ?? null,
    };
  });
}
