import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { sql } from "drizzle-orm";

// Assignment, placement and capacity writers share this PostgreSQL transaction lock.
const schedulerLockKey = 0x6d61_6973;

export async function takeSchedulerLock(tx: Pick<Db, "execute">): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${schedulerLockKey})`);
}

export async function tryTakeSchedulerLock(tx: Pick<Db, "execute">): Promise<boolean> {
  const result = await tx.execute<{ locked: boolean }>(
    sql`SELECT pg_try_advisory_xact_lock(${schedulerLockKey}) AS locked`,
  );

  return result.rows[0]?.locked === true;
}
