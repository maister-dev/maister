import { randomUUID } from "node:crypto";

import { expect, it } from "vitest";

import { seedProject, seedRun } from "@/test-support/execution-host-seed";
import { upgradeMainTestDb } from "@/test-support/migration-upgrade";
import { startMainPostgresTestDbUpTo } from "@/test-support/pg-container";

it.each([
  "0505_stage_d_browser_authorization_indexes",
  "0525_remote_project_guard_parity",
])(
  "IT-EXTH-03 upgrades populated answer history without inventing a delivery or an API winner from %s",
  async (predecessor) => {
    const database = await startMainPostgresTestDbUpTo(
      { databaseName: "hitl_receipt_upgrade" },
      predecessor,
    );
    const { db, pool } = database;

    try {
      await pool.query(
        "SET maister.task_launch_writer='v3'; SET maister.agent_preparation_writer='v2'",
      );
      const projectId = await seedProject(db);
      const runId = await seedRun(db, { projectId, status: "Done" });
      const id = randomUUID();

      await pool.query(
        `INSERT INTO hitl_requests(id,run_id,step_id,kind,prompt,response,responded_at)
       VALUES ($1,$2,'review','permission','Allow?','{"optionId":"allow"}',now())`,
        [id, runId],
      );
      await upgradeMainTestDb(database, predecessor);
      expect(
        (
          await pool.query(
            `SELECT accepted_id, answer_accepted_at, response, delivery_attempt_count,
        (SELECT count(*)::int FROM hitl_api_answer_receipts) AS winners
       FROM hitl_requests WHERE id=$1`,
            [id],
          )
        ).rows,
      ).toEqual([
        {
          accepted_id: null,
          answer_accepted_at: null,
          response: { optionId: "allow" },
          delivery_attempt_count: 0,
          winners: 0,
        },
      ]);
      const insert = `INSERT INTO hitl_api_answer_receipts
      (hitl_request_id,token_id,owner_user_id,credential_class,accepted_at,answer_digest)
      VALUES ($1,'service',$2,'S',now(),repeat('a',64))`;

      await expect(pool.query(insert, [id, "human"])).rejects.toMatchObject({
        constraint: "hitl_api_answer_owner",
      });
      await pool.query(insert, [id, null]);
      await expect(
        pool.query(
          "UPDATE hitl_api_answer_receipts SET token_id='other' WHERE hitl_request_id=$1",
          [id],
        ),
      ).rejects.toMatchObject({ code: "23514" });
      // P and U credential classes must require owner_user_id NOT NULL
      for (const cls of ["P", "U"] as const) {
        await expect(
          pool.query(
            `INSERT INTO hitl_api_answer_receipts
            (hitl_request_id,token_id,owner_user_id,credential_class,accepted_at,answer_digest)
           VALUES ($1,'tok-pu',NULL,$2,now(),repeat('b',64))`,
            [randomUUID(), cls],
          ),
        ).rejects.toMatchObject({ constraint: "hitl_api_answer_owner" });
      }
      // Re-running upgrade/migrations on an already-upgraded DB is idempotent
      const { migrate } = await import("drizzle-orm/node-postgres/migrator");

      await migrate(db, { migrationsFolder: "./lib/db/migrations" });
      expect(
        (
          await pool.query("SELECT response FROM hitl_requests WHERE id=$1", [
            id,
          ])
        ).rows,
      ).toEqual([{ response: { optionId: "allow" } }]);
    } finally {
      await database.stop();
    }
  },
  180_000,
);
