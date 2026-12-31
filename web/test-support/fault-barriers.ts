import type { Db } from "@/lib/execution-host/db";
import type { Pool } from "pg";

import { randomInt, randomUUID } from "node:crypto";

import { sql, type SQL } from "drizzle-orm";

import { poll } from "./durable-workers-ledger";
import { retryIdempotentPostgresOperation } from "./pg-container";
import { FaultBarrierError, recordFaultEvent } from "./supervisor-fault-proxy";

import { takeSchedulerLock } from "@/lib/scheduler/lock";

type Contender<T> = () => Promise<T>;

/** Start each wave only once PostgreSQL sees all earlier writers blocked. */
async function raceLockWaves<T>(
  pool: Pool,
  lockSql: string,
  lockParams: readonly unknown[],
  waves: readonly (readonly Contender<T>[])[],
): Promise<PromiseSettledResult<T>[]> {
  const count = waves.reduce((total, wave) => total + wave.length, 0);

  if (!count || pool.options.max < count + 1)
    throw new FaultBarrierError("A lock race needs a holder and one connection per contender");

  const holder = await pool.connect();
  const pending: Promise<PromiseSettledResult<T>>[] = [];
  let settled = false;
  let results: PromiseSettledResult<T>[];

  try {
    await holder.query("BEGIN");
    await holder.query(lockSql, [...lockParams]);
    for (const wave of waves) {
      for (const task of wave) {
        const result = Promise.resolve().then(task).then(
          (value): PromiseFulfilledResult<T> => ({ status: "fulfilled", value }),
          (reason: unknown): PromiseRejectedResult => ({ status: "rejected", reason }),
        );

        pending.push(result);
        void result.then(() => { settled = true; });
      }
      await poll(async () => {
        if (settled)
          throw new FaultBarrierError("Contender finished before reaching the contested lock");
        await holder.query("SELECT pg_stat_clear_snapshot()");
        const { rows } = await holder.query<{ waiting: number }>(`
          WITH RECURSIVE waiting(pid) AS (
            SELECT pg_backend_pid()
            UNION
            SELECT a.pid FROM pg_stat_activity a JOIN waiting w
              ON w.pid = ANY(pg_blocking_pids(a.pid))
            WHERE a.datname = current_database()
          )
          SELECT (count(*) - 1)::int AS waiting FROM waiting`);

        if (rows[0].waiting > pending.length)
          throw new FaultBarrierError("Unexpected writer at the contested lock");

        return rows[0].waiting === pending.length ? true : null;
      }, 10_000, "all contenders waiting on the lock", 25);
    }
  } finally {
    try {
      await holder.query("ROLLBACK");
    } catch (error) {
      holder.release(true);
      await Promise.all(pending);
      throw error;
    }
    holder.release();
    results = await Promise.all(pending);
  }

  return results;
}

export function raceBehindLock<T>(
  pool: Pool,
  lockSql: string,
  lockParams: readonly unknown[],
  tasks: readonly Contender<T>[],
): Promise<PromiseSettledResult<T>[]> {
  return raceLockWaves(pool, lockSql, lockParams, [tasks]);
}

export function raceInLockOrder<T>(
  pool: Pool,
  lockSql: string,
  lockParams: readonly unknown[],
  tasks: readonly Contender<T>[],
): Promise<PromiseSettledResult<T>[]> {
  return raceLockWaves(pool, lockSql, lockParams, tasks.map((task) => [task]));
}

/** Release the shared scheduler lock only after two independent transactions
 * are waiting for the same lock in PostgreSQL. */
export async function raceForSchedulerLock<T>(
  db: Db,
  caseId: string,
  compete: () => Promise<T>,
): Promise<T> {
  let pending: Promise<T> | undefined;
  let finished = false;

  try {
    await db.transaction(async (tx) => {
      await takeSchedulerLock(tx);
      pending = compete();
      const finish = (): void => {
        finished = true;
      };

      void pending.then(finish, finish);
      await poll(async () => {
        if (finished)
          throw new FaultBarrierError(`${caseId}: writers ended before contention`);
        const waiting = await tx.execute<{ count: number }>(sql`
          SELECT count(DISTINCT contender.pid)::int AS count
          FROM pg_locks holder
          JOIN pg_locks contender USING (locktype, database, classid, objid, objsubid)
          WHERE holder.locktype='advisory' AND holder.pid=pg_backend_pid()
            AND holder.granted AND NOT contender.granted`);

        return waiting.rows[0]?.count === 2 ? true : null;
      }, 5_000, `${caseId}: two scheduler lock waiters`, 25);
    });
  } catch (error) {
    const [result] = await Promise.allSettled([pending]);

    if (result.status === "rejected")
      throw new AggregateError([error, result.reason], `${caseId}: contention failed`);
    throw error;
  }
  if (!pending) throw new FaultBarrierError(`${caseId}: no competing writers`);

  return pending;
}

export type DatabaseFaultBarrier = {
  awaitReached(timeoutMs?: number): Promise<number>;
  release(): Promise<void>;
  terminateWriter(): Promise<number>;
  close(): Promise<void>;
};

function identifier(value: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(value))
    throw new FaultBarrierError(`invalid fixture SQL identifier: ${value}`);

  return `"${value}"`;
}

/** A row-scoped trigger on a disposable database. `column.key` matches a JSON text field. */
export async function holdDatabaseWrite(input: {
  pool: Pool;
  caseId: string;
  table: string;
  matches: Readonly<Record<string, string>>;
}): Promise<DatabaseFaultBarrier> {
  const table = identifier(input.table);
  const name = identifier(`s52_${randomUUID().replaceAll("-", "")}`);
  const key = randomInt(1, 2_000_000_000);
  const namespace = 5252;
  const entries = Object.entries(input.matches);

  if (!entries.length)
    throw new FaultBarrierError("database fault requires a row predicate");
  const literal = (value: string): string => `'${value.replaceAll("'", "''")}'`;
  const predicate = entries
    .map(([field, value]) => {
      const [column, key, extra] = field.split(".");

      if (extra !== undefined || key === "")
        throw new FaultBarrierError(`invalid fixture row field: ${field}`);
      const source = `NEW.${identifier(column)}`;
      const expression =
        key === undefined ? `${source}::text` : `(${source}->>${literal(key)})`;

      return `${expression} = ${literal(value)}`;
    })
    .join(" AND ");
  const owner = await input.pool.connect();
  let ownerError: Error | undefined;
  let ownerReleased = false;
  let reached: number | null = null;
  let disposed = false;
  let closing: Promise<void> | undefined;

  const onOwnerError = (error: Error): void => {
    ownerError ??= error;
  };

  // pg-pool removes its idle error listener while the barrier owns this socket.
  owner.on("error", onOwnerError);

  function releaseOwner(destroy: boolean): void {
    if (ownerReleased) return;
    ownerReleased = true;
    owner.off("error", onOwnerError);
    owner.release(destroy);
  }

  async function closeOwner(): Promise<void> {
    if (ownerReleased) return;
    let unlocked = false;

    try {
      if (ownerError) throw ownerError;
      await owner.query("SELECT pg_advisory_unlock_all()");
      unlocked = true;
    } finally {
      releaseOwner(!unlocked || ownerError !== undefined);
    }
  }

  async function cleanup(): Promise<void> {
    const errors: unknown[] = [];

    try {
      await closeOwner();
    } catch (error) {
      errors.push(error);
    }
    try {
      await retryIdempotentPostgresOperation(
        () => input.pool.query(`DROP FUNCTION IF EXISTS ${name}() CASCADE`),
        { operation: "drop fault barrier", caseId: input.caseId },
      );
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1)
      throw new AggregateError(errors, `${input.caseId}: database barrier cleanup failed`, {
        cause: errors[0],
      });
  }

  try {
    await owner.query("SELECT pg_advisory_lock($1::int, $2::int)", [
      namespace,
      key,
    ]);
    await input.pool
      .query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $s52$
      BEGIN IF ${predicate} THEN PERFORM pg_advisory_xact_lock(${namespace}, ${key}); END IF; RETURN NEW; END $s52$`);
    await input.pool.query(
      `CREATE TRIGGER ${name} BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION ${name}()`,
    );
    recordFaultEvent(input.caseId, "database-barrier-armed", {
      table: input.table,
      key,
    });
  } catch (error) {
    try {
      await cleanup();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `${input.caseId}: arming database barrier and cleanup failed`,
        { cause: error },
      );
    }
    throw error;
  }
  async function release(): Promise<void> {
    if (closing || disposed || reached === null)
      throw new FaultBarrierError(
        `${input.caseId}: database barrier unreached/already released`,
      );
    if (ownerError) throw ownerError;
    disposed = true;
    let unlocked = false;

    try {
      await owner.query("SELECT pg_advisory_unlock($1::int, $2::int)", [
        namespace,
        key,
      ]);
      unlocked = true;
    } finally {
      // Return the session once the advisory lock is released so a later
      // unrelated backend restart during teardown cannot surface a stale error.
      releaseOwner(!unlocked || ownerError !== undefined);
    }
    recordFaultEvent(input.caseId, "database-barrier-released", {
      backendPid: reached,
      key,
    });
  }

  return {
    async awaitReached(timeoutMs = 30_000) {
      reached = await poll(
        async () => {
          if (ownerError) throw ownerError;
          const result = await input.pool.query<{ pid: number }>(
            "SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND classid = $1::oid AND objid = $2::oid AND NOT granted ORDER BY pid",
            [namespace, key],
          );

          return result.rows[0]?.pid ?? null;
        },
        timeoutMs,
        `${input.caseId}: scoped database writer waiter`,
        25,
      );

      recordFaultEvent(input.caseId, "database-barrier-reached", {
        backendPid: reached,
        key,
      });

      return reached;
    },
    release,
    async terminateWriter() {
      if (reached === null || disposed)
        throw new FaultBarrierError(
          `${input.caseId}: no blocked writer to terminate`,
        );
      const result = await input.pool.query<{ killed: boolean }>(
        "SELECT pg_terminate_backend(pid) AS killed FROM pg_locks WHERE pid = $1 AND locktype = 'advisory' AND classid = $2::oid AND objid = $3::oid AND NOT granted",
        [reached, namespace, key],
      );

      if (result.rows[0]?.killed !== true)
        throw new FaultBarrierError(
          `${input.caseId}: writer no longer owns the reached window`,
        );
      recordFaultEvent(input.caseId, "database-writer-terminated", {
        backendPid: reached,
        key,
      });

      return reached;
    },
    close() {
      closing ??= (async () => {
        await cleanup();
        if (!disposed)
          throw new FaultBarrierError(
            `${input.caseId}: database barrier closed without disposition`,
          );
      })();

      return closing;
    },
  };
}

/**
 * Open independent transactions in reverse order. Each writer commits only
 * after PostgreSQL confirms the reader is blocked on its FOR SHARE lock.
 * Use single-row writes that change the tuple version without changing access.
 */
export async function readAcrossWriters<T>(
  db: Db,
  caseId: string,
  writes: readonly SQL[],
  read: () => Promise<T>,
): Promise<T> {
  let pending: Promise<T> | undefined;
  let finished = false;

  async function hold(index: number): Promise<void> {
    if (index < 0) {
      pending = read();
      const finish = (): void => {
        finished = true;
      };

      void pending.then(finish, finish);

      return;
    }
    await db.transaction(async (tx) => {
      const result = await tx.execute(writes[index]);

      if (result.rowCount !== 1)
        throw new FaultBarrierError(
          `${caseId}: expected one contested row at ${index}`,
        );
      await hold(index - 1);
      const backendPid = await poll(
        async () => {
          if (finished)
            throw new FaultBarrierError(
              `${caseId}: read ended before barrier ${index}`,
            );
          await tx.execute(sql`SELECT pg_stat_clear_snapshot()`);
          const waiting = await tx.execute<{ pid: number }>(sql`
            SELECT pid FROM pg_stat_activity
            WHERE datname = current_database()
              AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
              AND query ILIKE '%for share%'`);

          if (waiting.rows.length > 1)
            throw new FaultBarrierError(
              `${caseId}: ambiguous blocked reader at ${index}`,
            );

          return waiting.rows[0]?.pid;
        },
        5_000,
        `${caseId}: blocked snapshot at ${index}`,
        25,
      );

      recordFaultEvent(caseId, "snapshot-writer-releasing", {
        backendPid,
        index,
      });
    });
  }

  try {
    await hold(writes.length - 1);
  } catch (error) {
    const [result] = await Promise.allSettled([pending]);

    if (result.status === "rejected")
      throw new AggregateError(
        [error, result.reason],
        `${caseId}: writer and reader failed`,
      );
    throw error;
  }
  if (!pending) throw new FaultBarrierError(`${caseId}: read never started`);

  return pending;
}
