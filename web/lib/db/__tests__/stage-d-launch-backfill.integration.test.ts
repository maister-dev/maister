import { expect, it } from "vitest";

import { startMainPostgresTestDb } from "@/test-support/pg-container";

it("seals the restartable launch request backfill before validating the intent foreign key", async () => {
  const fixture = await startMainPostgresTestDb({
    databaseName: "stage_d_launch_backfill",
  });

  try {
    const { rows } = await fixture.pool.query(
      `SELECT p.completed_at IS NOT NULL AS complete, c.convalidated AS validated
       FROM task_launch_request_backfill p
       JOIN pg_constraint c ON c.conname = 'task_launch_intents_id_task_launch_requests_id_fk'
       WHERE p.id = 'singleton'`,
    );

    expect(rows).toEqual([{ complete: true, validated: true }]);
  } finally {
    await fixture.stop();
  }
}, 180_000);
