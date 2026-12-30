import { setTimeout as delay } from "node:timers/promises";

import { DatabaseError, Pool, type PoolClient } from "pg";

import { insertDefaultRunSession, type DefaultRunSession } from "./run-session";

import { resolvePostgresDbUrl } from "@/lib/db/postgres-url";
import {
  DIRECT_TASK_ASSIGNMENT_WRITER_CAPABILITY,
  DIRECT_TASK_ASSIGNMENT_WRITER_SETTING,
  PROJECT_AGENT_WORK_HISTORY_WRITER_SETTING,
  PROJECT_AGENT_WORK_HISTORY_WRITER_CAPABILITY,
  PROJECT_AGENT_CONVERSATION_WRITER_SETTING,
  PROJECT_AGENT_CONVERSATION_WRITER_CAPABILITY,
  EXECUTION_AB_WRITER_CAPABILITY,
  SCRATCH_INPUT_DELIVERY_WRITER_CAPABILITY,
  SCRATCH_INPUT_DELIVERY_WRITER_SETTING,
  TASK_LAUNCH_WRITER_CAPABILITY,
  TASK_LAUNCH_WRITER_SETTING,
  TASK_QUALIFICATION_WRITER_CAPABILITY,
  TASK_QUALIFICATION_WRITER_SETTING,
  AGENT_PREPARATION_WRITER_CAPABILITY,
  WRITER_CAPABILITY_SETTING,
} from "@/lib/db/writer-capability";

export function createE2EDbPool(connectionString: string): Pool {
  return new Pool({
    connectionString,
    options: `-c ${WRITER_CAPABILITY_SETTING}=${EXECUTION_AB_WRITER_CAPABILITY} -c ${TASK_QUALIFICATION_WRITER_SETTING}=${TASK_QUALIFICATION_WRITER_CAPABILITY} -c maister.agent_preparation_writer=${AGENT_PREPARATION_WRITER_CAPABILITY} -c ${TASK_LAUNCH_WRITER_SETTING}=${TASK_LAUNCH_WRITER_CAPABILITY} -c ${SCRATCH_INPUT_DELIVERY_WRITER_SETTING}=${SCRATCH_INPUT_DELIVERY_WRITER_CAPABILITY} -c ${DIRECT_TASK_ASSIGNMENT_WRITER_SETTING}=${DIRECT_TASK_ASSIGNMENT_WRITER_CAPABILITY} -c ${PROJECT_AGENT_WORK_HISTORY_WRITER_SETTING}=${PROJECT_AGENT_WORK_HISTORY_WRITER_CAPABILITY} -c ${PROJECT_AGENT_CONVERSATION_WRITER_SETTING}=${PROJECT_AGENT_CONVERSATION_WRITER_CAPABILITY}`,
  });
}

export async function withE2EDb<T>(fn: (pool: Pool) => Promise<T>): Promise<T> {
  const pool = createE2EDbPool(resolvePostgresDbUrl());

  try {
    return await fn(pool);
  } finally {
    await pool.end();
  }
}

export async function retireFixtureRuns(
  runIds: readonly string[],
  reportRetry: (description: string) => void,
): Promise<void> {
  await withE2EDb(async (pool) => {
    await pool.query(
      "UPDATE runs SET status='Done', ended_at=now() WHERE id=ANY($1::text[]) AND status='Running'",
      [runIds],
    );
    for (const runId of runIds) {
      for (let attempt = 1; ; attempt += 1) {
        try {
          await pool.query("DELETE FROM runs WHERE id=$1", [runId]);
          break;
        } catch (error) {
          // A projector may still retire the last accepted event after the page closes.
          if (
            !(error instanceof DatabaseError) ||
            error.code !== "40P01" ||
            attempt === 3
          )
            throw error;
          reportRetry(
            `PostgreSQL rolled back fixture Run ${runId} cleanup (attempt ${attempt})`,
          );
          await delay(100 * attempt);
        }
      }
    }
  });
}

export async function countRows(
  tableName:
    "projects" | "runs" | "scratch_runs" | "tasks" | "users" | "workspaces",
  whereSql: string,
  values: readonly unknown[],
): Promise<number> {
  return withE2EDb(async (pool) => {
    const result = await pool.query<{ value: string }>(
      `SELECT count(*)::text AS value FROM ${tableName} WHERE ${whereSql}`,
      [...values],
    );

    return Number(result.rows[0]?.value ?? 0);
  });
}

export async function singleValue<T>(
  sql: string,
  values: readonly unknown[],
): Promise<T | null> {
  return withE2EDb(async (pool) => {
    const result = await pool.query<{ value: T }>(sql, [...values]);

    return result.rows[0]?.value ?? null;
  });
}

/** Counts physical Flow children only after their immutable intent association exists. */
export async function countBoundExecutionFlowChildren(
  parentRunId: string,
  flowRefId: string,
): Promise<number> {
  return withE2EDb(async (pool) => {
    const result = await pool.query<{ value: number }>(
      `SELECT count(*)::integer AS value
         FROM runs r JOIN flow_revisions fr ON fr.id = r.flow_revision_id
         JOIN task_launch_intents intent
           ON intent.id = r.task_launch_intent_id AND intent.run_id = r.id
        WHERE r.parent_run_id = $1 AND fr.flow_ref_id = $2
          AND intent.basis->>'kind' = 'execution_child'
          AND intent.basis->'parent'->>'parentRunId' = $1`,
      [parentRunId, flowRefId],
    );
    const [count] = result.rows;

    if (!count) throw new Error("The execution-child count returned no row");

    return count.value;
  });
}

export { e2eClaudeRunnerSnapshot } from "./run-session";

// Browser scenarios address the default session by its stable Run-derived ID.
export function seedDefaultRunSession(
  pool: Pool | PoolClient,
  args: DefaultRunSession,
): Promise<void> {
  return insertDefaultRunSession(pool, `${args.runId}-default`, args);
}

export async function withE2ETransaction<T>(
  write: (client: PoolClient) => Promise<T>,
): Promise<T> {
  return withE2EDb(async (pool) => {
    const client = await pool.connect();

    try {
      await client.query("BEGIN");
      const result = await write(client);

      await client.query("COMMIT");

      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (rollback) {
        throw new AggregateError(
          [error, rollback],
          "Browser fixture transaction and rollback failed",
        );
      }
      throw error;
    } finally {
      client.release();
    }
  });
}
