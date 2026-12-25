import "server-only";

/**
 * The `updates` counter (ADR-169 D1, D2, D3, D4).
 *
 * "What happened that I have not seen." Nothing here waits on anyone — that is
 * what keeps it off the attention tone and out of `decisions`.
 *
 * ```
 * updates = unread inbox_items
 *         + activity newer than the reader's cursor
 *           MINUS rows already represented by an unread inbox_item
 * ```
 *
 * The MINUS is load-bearing and it has a key: `source_ref->>'activityId'`.
 * A single mention writes BOTH a `task_activity` row and an `inbox_items` row
 * for its recipient, so summing the two populations double-counts the most
 * common event in the system. That is why this is a join and not two cheap
 * counts.
 *
 * The same trap exists one table over: three `domain_events` kinds are emitted
 * in the SAME transaction as a `task_activity` row carrying the same fact, so
 * the event side reads `ATTENTION_EVENT_KINDS` — the complement — and the
 * activity feed renders exactly that population.
 */

import type { GlobalRole } from "@/lib/db/schema";

import { sql } from "drizzle-orm";
import pino from "pino";

import { ATTENTION_EVENT_KINDS } from "@/lib/domain-events/taxonomy";
import { humanActivityEventPredicate } from "@/lib/queries/human-activity";
import { getDb } from "@/lib/db/client";
import { visibleProjectPredicate } from "@/lib/queries/visible-projects";
import { openRelationBlockerEdges } from "@/lib/social/relations";
import { runIdVisibleToViewerSql } from "@/lib/scratch-runs/visibility-sql";

const log = pino({
  name: "queries-updates",
  level: process.env.LOG_LEVEL ?? "info",
});

/**
 * ADR-169 D3. An absent cursor row means "never looked", NOT "has seen nothing
 * ever" — counting all history would render a four-digit badge on a first visit
 * and train the reader to dismiss it permanently. Matches the digest's fallback.
 */
export const UPDATES_NO_CURSOR_WINDOW_MS = 24 * 60 * 60 * 1000;

export async function getUpdatesCount(
  userId: string,
  globalRole: GlobalRole,
  now: Date = new Date(),
): Promise<number> {
  return (await getUpdatesCountWithExpiry(userId, globalRole, now)).count;
}

/** The next counted activity to age out, for a reader without a saved cursor. */
export async function getUpdatesCountWithExpiry(
  userId: string,
  globalRole: GlobalRole,
  now: Date = new Date(),
): Promise<{ count: number; nextExpiry: Date | null }> {
  const firstVisitSince = new Date(now.getTime() - UPDATES_NO_CURSOR_WINDOW_MS);
  const {
    rows: [row],
  } = await getDb().execute<{ count: string; oldest_ms: string | null }>(sql`
    WITH visible_projects AS (
      SELECT id FROM projects WHERE ${visibleProjectPredicate(userId, globalRole)}
    ), cutoff AS (
      SELECT coalesce(saved, ${firstVisitSince.toISOString()}::timestamptz) AS since,
             saved IS NULL AS rolling
      FROM (SELECT (SELECT seen_through FROM user_activity_cursors WHERE user_id = ${userId}) AS saved) cursor
    ), blockers AS NOT MATERIALIZED (
      ${openRelationBlockerEdges}
    ), unread AS (
      SELECT i.event_kind, NULLIF(i.source_ref->>'activityId', '') AS activity_id
      FROM inbox_items i JOIN visible_projects p ON p.id = i.project_id
      WHERE i.recipient_type = 'user' AND i.recipient_id = ${userId} AND i.read_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM blockers b WHERE b.task_id = i.task_id)
    ), recent_by_task AS (
      SELECT a.task_id, count(*) AS n, min(a.created_at) AS oldest
      FROM task_activity a JOIN visible_projects p ON p.id = a.project_id
      WHERE a.created_at > (SELECT since FROM cutoff)
        AND (a.event_kind <> 'clarification_requested'
          OR (a.actor_id IS DISTINCT FROM ${userId}
            AND a.payload->>'recipientUserId' IS DISTINCT FROM ${userId}))
        -- An unread clarification also represents its activity, even though
        -- the clarification itself belongs to the decisions counter.
        AND NOT EXISTS (SELECT 1 FROM unread WHERE unread.activity_id = a.id)
      GROUP BY a.task_id
      UNION ALL
      SELECT domain_events.task_id, count(*) AS n, min(domain_events.occurred_at) AS oldest
      FROM domain_events JOIN visible_projects p ON p.id = domain_events.project_id
      WHERE domain_events.occurred_at > (SELECT since FROM cutoff)
        AND domain_events.kind = ANY(${sql.param(ATTENTION_EVENT_KINDS)}::text[])
        AND ${humanActivityEventPredicate()}
        AND ${runIdVisibleToViewerSql(sql`domain_events.run_id`, userId)}
      GROUP BY domain_events.task_id
    )
    SELECT (SELECT count(*) FROM unread WHERE event_kind <> 'clarification_requested')
      + COALESCE(sum(n), 0) AS count,
      CASE WHEN (SELECT rolling FROM cutoff)
        THEN ceil(extract(epoch FROM min(oldest)) * 1000)::bigint END AS oldest_ms
    FROM recent_by_task recent
    WHERE NOT EXISTS (SELECT 1 FROM blockers b WHERE b.task_id = recent.task_id)
  `);
  const count = Number(row.count);

  log.debug({ userId, count }, "updates counter");

  return {
    count,
    nextExpiry:
      row.oldest_ms === null
        ? null
        : new Date(Number(row.oldest_ms) + UPDATES_NO_CURSOR_WINDOW_MS),
  };
}
