import "server-only";

import type { TaskRunTotals } from "./task-detail";

import { sql, type SQL } from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { CANONICAL_PROJECTION_CONSUMERS } from "@/lib/execution-host/events/projection-consumers";

type UsageField =
  | "inputTokens"
  | "outputTokens"
  | "cacheReadInputTokens"
  | "cacheCreationInputTokens";

// The projector parses JSON numbers as binary64 before truncating them.
// PostgreSQL JSONB can retain decimals outside that finite range.
function pendingTokenSum(field: UsageField): SQL {
  const value = sql`(e.payload ->> ${field}::text)`;

  return sql`SUM(CASE WHEN jsonb_typeof(e.payload -> ${field}::text) = 'number'
    AND pg_input_is_valid(${value}, 'double precision')
    THEN GREATEST(TRUNC(${value}::double precision), 0)::numeric
    ELSE 0 END)`;
}

type TaskFlowCostRow = {
  run_count: string;
  input_tokens: string;
  output_tokens: string;
  cache_read_tokens: string;
  cache_creation_tokens: string;
  visible_tokens: Record<string, number>;
  poisoned_run: string | null;
  invalid_cursor_run: string | null;
};

/** Read projected totals and accepted usage after the cursor in the same snapshot. */
export async function readTaskFlowCosts(
  taskId: string,
  visibleRunIds: readonly string[],
): Promise<{
  totals: TaskRunTotals;
  visibleTokens: ReadonlyMap<string, number>;
}> {
  const {
    rows: [row],
  } = await getDb().execute<TaskFlowCostRow>(sql`
    WITH task_runs AS (
      SELECT r.id, c.state, c.last_run_sequence,
        rc.input_tokens, rc.output_tokens, rc.cache_read_tokens, rc.cache_creation_tokens,
        rc.source_cursor LIKE 'canonical-worker:v1:%' AS canonical,
        substring(rc.source_cursor FROM '^canonical-worker:v1:([0-9]{1,19})$') AS usage_position
      FROM runs r
      LEFT JOIN run_cost_rollups rc ON rc.run_id = r.id
      LEFT JOIN execution_event_consumers c
        ON c.run_id = r.id AND c.consumer_name = ${CANONICAL_PROJECTION_CONSUMERS.cost}
      WHERE r.task_id = ${taskId}
        AND (r.execution_role = 'primary' OR (r.execution_role IS NULL AND r.run_kind = 'flow'))
    ), run_costs AS (
      SELECT r.id, r.state, r.canonical AND cursor.usage_sequence IS NULL AS invalid_cursor,
        (CASE WHEN replace_legacy THEN 0 ELSE r.input_tokens END) + COALESCE(t.input_tokens, 0) AS input_tokens,
        (CASE WHEN replace_legacy THEN 0 ELSE r.output_tokens END) + COALESCE(t.output_tokens, 0) AS output_tokens,
        (CASE WHEN replace_legacy THEN 0 ELSE r.cache_read_tokens END) + COALESCE(t.cache_read_tokens, 0) AS cache_read_tokens,
        (CASE WHEN replace_legacy THEN 0 ELSE r.cache_creation_tokens END) + COALESCE(t.cache_creation_tokens, 0) AS cache_creation_tokens
      FROM task_runs r
      CROSS JOIN LATERAL (
        SELECT CASE WHEN pg_input_is_valid(r.usage_position, 'bigint')
          THEN r.usage_position::bigint END AS usage_sequence
      ) cursor
      CROSS JOIN LATERAL (
        SELECT ${pendingTokenSum("inputTokens")} AS input_tokens,
          ${pendingTokenSum("outputTokens")} AS output_tokens,
          ${pendingTokenSum("cacheReadInputTokens")} AS cache_read_tokens,
          ${pendingTokenSum("cacheCreationInputTokens")} AS cache_creation_tokens
        FROM execution_events e
        WHERE e.run_id = r.id AND e.event_type = 'usage.recorded'
          AND e.ingest_disposition = 'accepted'
          -- The consumer also advances over non-usage events. The rollup's
          -- last billed event covers the prefix even if its consumer is absent.
          AND e.run_sequence > GREATEST(r.last_run_sequence, cursor.usage_sequence, -1::bigint)
      ) t
      CROSS JOIN LATERAL (
        -- The first billable canonical event replaces all four legacy counters.
        -- With neither a rollup nor billable usage the display cost stays NULL.
        SELECT r.canonical IS NOT TRUE AND
          GREATEST(t.input_tokens, t.output_tokens, t.cache_read_tokens, t.cache_creation_tokens) > 0
          AS replace_legacy
      ) basis
    )
    SELECT count(*) AS run_count,
      COALESCE(sum(input_tokens), 0) AS input_tokens,
      COALESCE(sum(output_tokens), 0) AS output_tokens,
      COALESCE(sum(cache_read_tokens), 0) AS cache_read_tokens,
      COALESCE(sum(cache_creation_tokens), 0) AS cache_creation_tokens,
      COALESCE(jsonb_object_agg(id, input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens)
        FILTER (WHERE id = ANY(${sql.param(visibleRunIds)}::text[]) AND input_tokens IS NOT NULL),
        '{}'::jsonb) AS visible_tokens,
      min(id) FILTER (WHERE state = 'poisoned') AS poisoned_run,
      min(id) FILTER (WHERE invalid_cursor) AS invalid_cursor_run
    FROM run_costs
  `);

  if (row.poisoned_run !== null) {
    throw new MaisterError(
      "CONFLICT",
      "canonical cost projection requires repair",
      {
        details: {
          reason: "cost_projection_poisoned",
          runId: row.poisoned_run,
        },
      },
    );
  }
  if (row.invalid_cursor_run !== null) {
    throw new MaisterError(
      "CONFLICT",
      "canonical cost rollup has an invalid source cursor",
      {
        details: {
          reason: "cost_projection_invalid_cursor",
          runId: row.invalid_cursor_run,
        },
      },
    );
  }

  const inputTokens = Number(row.input_tokens);
  const outputTokens = Number(row.output_tokens);
  const cacheReadTokens = Number(row.cache_read_tokens);
  const cacheCreationTokens = Number(row.cache_creation_tokens);

  return {
    totals: {
      runCount: Number(row.run_count),
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      tokenTotal:
        inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens,
    },
    visibleTokens: new Map(Object.entries(row.visible_tokens)),
  };
}
