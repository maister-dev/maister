import "server-only";

import type { ProjectAgentWorkSection } from "./work-outcome-contract";
import type { WorkCursorScope } from "./work-cursor";
import type { KnowledgePrincipalIdentity } from "@/lib/brain/knowledge-access";
import type { Db } from "@/lib/execution-host/db";

import { sql, type SQL } from "drizzle-orm";

import { utcTimestamp } from "./activity-queries";
import { decodeWorkCursor, encodeWorkCursor } from "./work-cursor";
import { WORK_BATCH_LIMIT, WORK_BATCH_SIZE } from "./work-history-query";
import { authorizedWorkRunIds } from "./work-history-sources";

export type WorkDetailRequest = Readonly<{
  projectId: string;
  agentId: string;
  userId: string;
  taskId: string;
  limit?: number;
  attemptCursor?: string;
  assignmentCursor?: string;
  closureCursor?: string;
}>;

export type WorkDetailScope = WorkDetailRequest & {
  allowedRunIds: readonly string[];
  highWater: string;
  limit: number;
  identity: KnowledgePrincipalIdentity;
};
export type WorkEvent = { id: string; at: string; runId: string | null };

type PageKind = "assignments" | "attempts" | "closures";

const cursorKey = {
  assignments: "assignmentCursor",
  attempts: "attemptCursor",
  closures: "closureCursor",
} as const;

/**
 * Only visible events may anchor the next cursor. Scan beyond a short page
 * to find a visible continuation, never return a boundary from an excluded row.
 */
export async function workEventPage<T extends WorkEvent>(
  db: Db,
  input: WorkDetailScope,
  kind: PageKind,
  candidates: SQL,
): Promise<ProjectAgentWorkSection<T>> {
  const { projectId, agentId, userId, taskId, limit } = input;
  const scope: WorkCursorScope = {
    projectId,
    agentId,
    userId,
    taskId,
    kind,
    filters: { limit },
  };
  const cursor = input[cursorKey[kind]];
  const position =
    cursor === undefined ? null : decodeWorkCursor(scope, cursor);
  const highWater = position?.highWater ?? input.highWater;
  const items: T[] = [];
  let after = position?.at ? { at: position.at, id: position.id } : null;

  for (let batch = 0; batch < WORK_BATCH_LIMIT; batch++) {
    const afterSql = after
      ? sql`AND (candidate.event_at, candidate.id) > (${after.at}::timestamptz, ${after.id})`
      : sql.empty();
    const result = await db.execute<T>(sql`
      SELECT candidate.*, ${utcTimestamp(sql`candidate.event_at`)} AS at
      FROM (${candidates}) candidate
      WHERE candidate.event_at <= ${highWater}::timestamptz ${afterSql}
      ORDER BY candidate.event_at, candidate.id
      LIMIT ${WORK_BATCH_SIZE}`);
    // Drizzle's conditional QueryResultRow type cannot reduce over a generic projection.
    const rows = result.rows as T[];
    const runIds = rows.flatMap(({ runId }) => (runId === null ? [] : [runId]));
    const allowed = await authorizedWorkRunIds(db, userId, runIds);

    for (const row of rows) {
      if (row.runId !== null && !allowed.has(row.runId)) continue;
      if (items.length === limit) {
        const { at, id } = items[items.length - 1];

        return {
          items,
          nextCursor: encodeWorkCursor(scope, { highWater, at, id }),
          limitation: null,
        };
      }
      items.push(row);
    }
    if (rows.length < WORK_BATCH_SIZE)
      return { items, nextCursor: null, limitation: null };
    const last = rows[rows.length - 1];
    after = { at: last.at, id: last.id };
  }

  return { items, nextCursor: null, limitation: "scan_budget" };
}
