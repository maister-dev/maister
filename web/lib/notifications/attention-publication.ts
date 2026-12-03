import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { GlobalRole } from "@/lib/db/schema";

import { sql } from "drizzle-orm";
import pino from "pino";

import { getDb } from "@/lib/db/client";
import { runDisclosureGovernedSql } from "@/lib/brain/knowledge-run-disclosure";
import { ATTENTION_PLANE_EVENT_KINDS } from "@/lib/domain-events/taxonomy";
import { computeDecisionsQueue } from "@/lib/queries/decisions";
import { ACTIVE_RUN_STATUSES } from "@/lib/queries/portfolio";
import { getActionableProjectIds } from "@/lib/queries/visible-projects";
import { episodeReadCte } from "@/lib/runs/agent-incident-projection";
import {
  runIdVisibleToViewerSql,
  scratchRunVisibleSql,
} from "@/lib/scratch-runs/visibility";

const log = pino({
  name: "notifications-attention-publication",
  level: process.env.LOG_LEVEL ?? "info",
});

export interface ChangedProject {
  projectId: string;
  at: string;
  atMs: number;
}

export type RunActivityHint = Readonly<{ projectId: string; runId: string }>;

export async function readVisibleRunActivity(
  hints: readonly RunActivityHint[],
  userId: string,
): Promise<{ projectId: string; projectScoped: boolean }[]> {
  if (hints.length === 0) return [];

  const identities = sql.join(
    hints.map(
      ({ projectId, runId }) => sql`(${projectId}::text, ${runId}::text)`,
    ),
    sql`, `,
  );
  const { rows } = await getDb().execute<{
    projectId: string;
    projectScoped: boolean;
  }>(sql`
    SELECT hint.project_id AS "projectId",
           bool_and(r.project_id IS NOT DISTINCT FROM hint.project_id
             AND r.run_kind IN ('flow','agent') AND r.company_id IS NULL
             AND NOT ${runDisclosureGovernedSql({ id: sql`r.id`, knowledgeAccess: sql`r.knowledge_access`, resultContract: sql`r.result_contract` })}
             AND r.parent_run_id IS NULL
             AND NOT EXISTS (SELECT 1 FROM runs child WHERE child.parent_run_id = r.id)) AS "projectScoped"
      FROM (VALUES ${identities}) AS hint(project_id, run_id)
      JOIN runs r ON r.id = hint.run_id
      LEFT JOIN scratch_runs s ON s.run_id = r.id
     WHERE ${scratchRunVisibleSql(userId, { runs: "r", scratchRuns: "s" })}
     GROUP BY hint.project_id
  `);

  return rows;
}

export async function scanChangedProjects(
  projectIds: string[],
  since: string,
  userId: string,
): Promise<ChangedProject[]> {
  if (projectIds.length === 0) return [];

  const client = getDb();
  const kinds = [...ATTENTION_PLANE_EVENT_KINDS];
  const inFlight = [...ACTIVE_RUN_STATUSES];
  const result = await client.execute(sql`
    select
      project_id,
      max(ts)::text as ts_text,
      (floor(extract(epoch from max(ts)) * 1000))::bigint as ts_ms
    from (
      select project_id, created_at as ts
        from task_activity
       where project_id in ${projectIds} and created_at > ${since}::timestamptz
      union all
      select project_id, occurred_at
        from domain_events
       where project_id in ${projectIds} and occurred_at > ${since}::timestamptz
         and kind in ${kinds}
         and ${runIdVisibleToViewerSql(sql`domain_events.run_id`, userId)}
      union all
      select project_id, occurred_at
        from webhook_events
       where project_id in ${projectIds} and occurred_at > ${since}::timestamptz
         and type = 'run.needs_input'
         and ${runIdVisibleToViewerSql(sql`webhook_events.run_id`, userId)}
      union all
      select project_id, promoted_at
        from workspaces
       where project_id in ${projectIds} and promoted_at > ${since}::timestamptz
         and ${runIdVisibleToViewerSql(sql`workspaces.run_id`, userId)}
      union all
      select e.project_id, d.updated_at
        from webhook_deliveries d
        join webhook_events e on e.id = d.event_id
       where e.project_id in ${projectIds} and d.updated_at > ${since}::timestamptz
         and d.status in ('delivered', 'dead')
         and ${runIdVisibleToViewerSql(sql`e.run_id`, userId)}
      union all
      select r.project_id, greatest(na.started_at, coalesce(na.ended_at, na.started_at))
        from node_attempts na
        join runs r on r.id = na.run_id
       where r.project_id in ${projectIds} and r.status in ${inFlight}
         and (na.started_at > ${since}::timestamptz or na.ended_at > ${since}::timestamptz)
         and ${runIdVisibleToViewerSql(sql`r.id`, userId)}
    ) moved
    group by project_id
    order by max(ts) desc
  `);
  const rows = (
    result as unknown as {
      rows: Array<{ project_id: string; ts_text: string; ts_ms: string }>;
    }
  ).rows;

  log.debug(
    {
      surface: "attention_stream_scan",
      viewerId: userId,
      returnedCount: rows.length,
    },
    "attention stream changed projects scanned",
  );

  return rows.map((row) => ({
    projectId: row.project_id,
    at: row.ts_text,
    atMs: Number(row.ts_ms),
  }));
}

export type AttentionDecisionSnapshot = {
  decisions: number;
  ordinaryDecisions: number;
};

export type AttentionEpisodeReceipt = {
  id: string;
  attention_revision: number;
};

export async function readAttentionDecisionSnapshot(
  db: Db,
  userId: string,
  role: GlobalRole,
): Promise<AttentionDecisionSnapshot> {
  const queue = await computeDecisionsQueue(userId, role, {}, db);
  const groups = queue.items.filter(
    (item) => item.kind === "operational" && "aggregation" in item.operational,
  ).length;

  return { decisions: queue.count, ordinaryDecisions: queue.count - groups };
}

/** Lock eligible episode revisions, then recheck receipts after any concurrent acknowledgement commits. */
export async function lockUnpublishedAttentionEpisodes(
  db: Db,
  userId: string,
  role: GlobalRole,
): Promise<AttentionEpisodeReceipt[]> {
  const projectIds = await getActionableProjectIds(userId, role, db);

  if (!projectIds.length) return [];
  const eligible = sql`WITH reader_episodes AS (${episodeReadCte(userId, projectIds)})
    SELECT e.id,e.attention_revision FROM agent_incident_episodes e
    JOIN reader_episodes visible ON visible.id=e.id
    WHERE e.state='open' AND NOT visible.acknowledged
      AND NOT EXISTS (SELECT 1 FROM agent_incident_reader_states receipt
        WHERE receipt.user_id=${userId} AND receipt.episode_id=e.id
          AND receipt.attention_revision=e.attention_revision AND receipt.notification_recorded_at IS NOT NULL)`;
  const candidates = await db.execute<AttentionEpisodeReceipt>(
    sql`${eligible} ORDER BY e.id LIMIT 100 FOR UPDATE OF e`,
  );

  if (!candidates.rows.length) return [];
  const checked = await db.execute<AttentionEpisodeReceipt>(
    sql`${eligible} AND e.id IN ${candidates.rows.map((row) => row.id)} ORDER BY e.id`,
  );

  return checked.rows;
}

export async function recordAttentionEpisodePublications(
  db: Db,
  userId: string,
  episodes: readonly AttentionEpisodeReceipt[],
  eventId: string,
): Promise<void> {
  if (!episodes.length) return;

  await db.execute(sql`INSERT INTO agent_incident_reader_states
    (user_id,episode_id,attention_revision,notification_recorded_at,notification_mode,notification_event_id)
    VALUES ${sql.join(
      episodes.map(
        (episode) =>
          sql`(${userId},${episode.id},${episode.attention_revision},clock_timestamp(),'published',${eventId})`,
      ),
      sql`, `,
    )}
    ON CONFLICT (user_id,episode_id,attention_revision) DO UPDATE SET
      notification_recorded_at=excluded.notification_recorded_at,
      notification_mode=excluded.notification_mode,notification_event_id=excluded.notification_event_id
    WHERE agent_incident_reader_states.notification_recorded_at IS NULL`);
}
