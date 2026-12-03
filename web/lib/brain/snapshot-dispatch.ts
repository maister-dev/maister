import "server-only";

import type { SqlTransaction } from "@/lib/db/sql-types";

import { sql } from "drizzle-orm";

import { MaisterError } from "@/lib/errors";

export async function bindAmbientSnapshotToDispatch(
  tx: SqlTransaction,
  runId: string,
  snapshotId: string,
  dispatchKey: string,
): Promise<void> {
  const { rows } = await tx.execute(sql`
    INSERT INTO brain_snapshot_dispatches (snapshot_id, prompt_dispatch_key)
      SELECT id, ${dispatchKey} FROM brain_snapshots
      WHERE id = ${snapshotId} AND run_id = ${runId} AND trigger = 'ambient'
    ON CONFLICT (prompt_dispatch_key) DO UPDATE SET snapshot_id = excluded.snapshot_id
      WHERE brain_snapshot_dispatches.snapshot_id = excluded.snapshot_id
    RETURNING snapshot_id
  `);

  if (!rows.length)
    throw new MaisterError(
      "CONFLICT",
      "The prompt already owns a different ambient selection",
      {
        details: { reason: "ambient_snapshot_replay_conflict" },
      },
    );
}
