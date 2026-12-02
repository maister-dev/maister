import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";

import { pgErrorOf } from "@/lib/db/pg-error";
import {
  seedLocalHost,
  seedProject,
  seedRun,
} from "@/test-support/execution-host-seed";
import { upgradeMainTestDb } from "@/test-support/migration-upgrade";
import {
  startMainPostgresTestDbUpTo,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const predecessor = "0431_oidc_logout_hints";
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

it("R1-04 upgrades populated 0432 discussions and rejects an answer linked across discussions", async () => {
  const cutoff = "0432_r1_human_answer_attribution";
  const staged = await startMainPostgresTestDbUpTo(
    { databaseName: "r1_conversation_upgrade" },
    cutoff,
  );

  try {
    const { db, pool } = staged;
    const projectId = await seedProject(db);
    const discussionId = randomUUID();
    const otherDiscussionId = randomUUID();
    const oldMessage = randomUUID();

    await pool.query(
      "INSERT INTO space_discussions(id,scope_kind,project_id,title) VALUES($1,'project',$3,'Previous discussion'),($2,'project',$3,'Another discussion')",
      [discussionId, otherDiscussionId, projectId],
    );
    await pool.query(
      "INSERT INTO space_discussion_messages(id,discussion_id,seq,role,scope_generation,context_epoch,body) VALUES($1,$2,1,'assistant',1,1,'Original reply')",
      [oldMessage, discussionId],
    );
    await upgradeMainTestDb(staged, cutoff);
    expect(
      (
        await pool.query(
          "SELECT body, structured_ask, structured_ask_answer, ask_response_to_id FROM space_discussion_messages WHERE id=$1",
          [oldMessage],
        )
      ).rows,
    ).toEqual([
      {
        body: "Original reply",
        structured_ask: null,
        structured_ask_answer: null,
        ask_response_to_id: null,
      },
    ]);
    await expect(
      pool.query(
        "INSERT INTO space_discussion_messages(id,discussion_id,seq,role,scope_generation,context_epoch,body,ask_response_to_id) VALUES($1,$2,1,'user',1,1,'Unrelated answer',$3)",
        [randomUUID(), otherDiscussionId, oldMessage],
      ),
    ).rejects.toMatchObject({
      constraint: "space_discussion_messages_ask_response_fk",
    });
  } finally {
    await staged.stop();
  }
}, 180_000);

it("R1-04 upgrades populated 0433 Scratch history and rejects a foreign incarnation", async () => {
  const cutoff = "0433_r1_conversation_question_owners";
  const staged = await startMainPostgresTestDbUpTo(
    { databaseName: "r1_scratch_upgrade" },
    cutoff,
  );

  try {
    const { db, pool } = staged;
    const projectId = await seedProject(db);

    await pool.query(
      "SET maister.task_launch_writer='v3'; SET maister.agent_preparation_writer='v2'",
    );
    const runId = await seedRun(db, { projectId, status: "Done" });
    const foreignRunId = await seedRun(db, { projectId });
    const host = await seedLocalHost(db);
    const sessionId = randomUUID();
    const incarnation = randomUUID();
    const oldRequest = randomUUID();

    await pool.query(
      "INSERT INTO run_sessions(id,run_id,session_name) VALUES($1,$2,'scratch')",
      [sessionId, foreignRunId],
    );
    await pool.query(
      "INSERT INTO run_session_incarnations(id,run_session_id,run_id,execution_host_id,host_session_id,state,origin) VALUES($1,$2,$3,$4,$5,'exited','native')",
      [incarnation, sessionId, foreignRunId, host.id, randomUUID()],
    );
    await pool.query(
      "INSERT INTO hitl_requests(id,run_id,step_id,kind,prompt,response,responded_at) VALUES($1,$2,'scratch','permission','Old permission',$3,now())",
      [oldRequest, runId, JSON.stringify({ optionId: "allow" })],
    );
    await upgradeMainTestDb(staged, cutoff);
    expect(
      (
        await pool.query(
          "SELECT response, scratch_question_source, scratch_question_incarnation_id FROM hitl_requests WHERE id=$1",
          [oldRequest],
        )
      ).rows,
    ).toEqual([
      {
        response: { optionId: "allow" },
        scratch_question_source: null,
        scratch_question_incarnation_id: null,
      },
    ]);
    await expect(
      pool.query(
        `INSERT INTO hitl_requests(id,run_id,step_id,kind,prompt,schema,scratch_question_source,scratch_question_incarnation_id)
       VALUES($1,$2,'scratch','form','Misbound question','{"structuredAsk":{"kind":"structured_ask"}}',$3,$4)`,
        [
          randomUUID(),
          runId,
          JSON.stringify({
            version: 1,
            incarnationId: incarnation,
            commandId: "command",
            assignmentId: "assignment",
            assignmentEpoch: 1,
            promptOrdinal: 1,
            requestKey: "question",
            requestDigest: "a".repeat(64),
          }),
          incarnation,
        ],
      ),
    ).rejects.toMatchObject({ constraint: "hitl_scratch_question_owner_fk" });
  } finally {
    await staged.stop();
  }
}, 180_000);
