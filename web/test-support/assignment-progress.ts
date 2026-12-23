import type { Pool } from "pg";

export type AssignmentObservation = Readonly<{
  hostId: string;
  epoch: number;
}>;

/** Read both fields from one row, including a retired assignment while parked. */
export async function latestAssignment(
  pool: Pool,
  runId: string,
): Promise<AssignmentObservation | null> {
  const { rows } = await pool.query<AssignmentObservation>(
    `SELECT execution_host_id AS "hostId", epoch
       FROM execution_assignments
      WHERE run_id = $1
      ORDER BY epoch DESC LIMIT 1`,
    [runId],
  );

  return rows[0] ?? null;
}

export async function observeAssignmentAdvance(
  pool: Pool,
  runId: string,
  previous: AssignmentObservation,
): Promise<
  Readonly<{ current: AssignmentObservation | null; advancedOnHost: boolean }>
> {
  const current = await latestAssignment(pool, runId);

  return {
    current,
    advancedOnHost:
      current !== null &&
      current.hostId === previous.hostId &&
      current.epoch > previous.epoch,
  };
}
