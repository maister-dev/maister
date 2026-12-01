import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";

import { pgErrorOf } from "@/lib/db/pg-error";
import { seedProject, seedRun } from "@/test-support/execution-host-seed";
import { upgradeMainTestDb } from "@/test-support/migration-upgrade";
import {
  startMainPostgresTestDbUpTo,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const predecessor = "0429_space_release_qualification_generation";
let database: StartedPostgresTestDb;
const requestIds = {
  unanswered: randomUUID(),
  accepted: randomUUID(),
  delivered: randomUUID(),
};

beforeAll(async () => {
  database = await startMainPostgresTestDbUpTo(
    { databaseName: "r1_human_answers" },
    predecessor,
  );
  const { db, pool } = database;

  await pool.query(
    "SET maister.task_launch_writer='v3'; SET maister.agent_preparation_writer='v2'",
  );

  const projectId = await seedProject(db);
  const runId = await seedRun(db, { projectId, status: "Done" });

  for (const [state, id] of Object.entries(requestIds)) {
    await db.execute(sql`
      INSERT INTO hitl_requests (id,run_id,step_id,kind,prompt,schema,response,responded_at)
      VALUES (${id},${runId},${state},'human','Choose a rollout','{"schemaVersion":1,"fields":[]}'::jsonb,
        CASE WHEN ${state} = 'unanswered' THEN NULL ELSE '{"choice":"canary"}'::jsonb END,
        CASE WHEN ${state} = 'delivered' THEN now() ELSE NULL END)
    `);
  }
  await upgradeMainTestDb(database, predecessor);
}, 180_000);

afterAll(async () => {
  await database?.stop();
});

it("R1-04 preserves historic answers and rejects a partial personal token snapshot", async () => {
  const { pool, db } = database;
  const { rows } = await pool.query(`
    SELECT step_id,response,responded_at IS NOT NULL AS delivered,answer_attribution,additional_note
    FROM hitl_requests ORDER BY step_id
  `);

  expect(rows).toEqual([
    {
      step_id: "accepted",
      response: { choice: "canary" },
      delivered: false,
      answer_attribution: null,
      additional_note: null,
    },
    {
      step_id: "delivered",
      response: { choice: "canary" },
      delivered: true,
      answer_attribution: null,
      additional_note: null,
    },
    {
      step_id: "unanswered",
      response: null,
      delivered: false,
      answer_attribution: null,
      additional_note: null,
    },
  ]);
  await expect(
    db
      .execute(
        sql`UPDATE hitl_requests SET answer_attribution='{"version":1,"answeredVia":"personal_token","ownerUserId":"owner"}'::jsonb WHERE id=${requestIds.accepted}`,
      )
      .catch((error: unknown) => {
        throw pgErrorOf(error) ?? error;
      }),
  ).rejects.toMatchObject({
    constraint: "hitl_requests_answer_attribution_check",
  });
  await db.execute(sql`
    UPDATE hitl_requests SET answer_attribution='{"version":1,"answeredVia":"personal_token","ownerUserId":"owner","tokenId":"historic-token","tokenLabel":"My agent"}'::jsonb,
      additional_note='Inspect the canary.'
    WHERE id=${requestIds.accepted}
  `);
  const saved = await pool.query(
    "SELECT answer_attribution,additional_note FROM hitl_requests WHERE id=$1",
    [requestIds.accepted],
  );

  expect(saved.rows[0]).toMatchObject({
    answer_attribution: {
      answeredVia: "personal_token",
      tokenId: "historic-token",
    },
    additional_note: "Inspect the canary.",
  });
});
