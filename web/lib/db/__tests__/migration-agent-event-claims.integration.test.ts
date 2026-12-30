import type { Db } from "@/lib/execution-host/db";

import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";

import { sql, TransactionRollbackError } from "drizzle-orm";
import { expect, it } from "vitest";

import { qualificationFixture } from "@/test-support/task-qualification";
import { assertTaskAgentTriggerReservation } from "@/lib/agents/task-trigger-reservation";
import { issueToken } from "@/lib/tokens/issue";
import { lockAgentEventClaim } from "@/lib/agents/event-claims";
import {
  assertDatabaseNotAheadOfBinary,
  findPendingMigrations,
} from "@/lib/db/check-migrations";
import { seedProject } from "@/test-support/execution-host-seed";
import { upgradeMainTestDb } from "@/test-support/migration-upgrade";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDbUpTo,
} from "@/test-support/pg-container";

const oldInsert = `INSERT INTO tasks(id,project_id,title,prompt,number,agent_id,trigger_event_id)
 VALUES ($1,$2,'Sample','Test',$3,'a',$4)
 ON CONFLICT (agent_id, trigger_event_id) WHERE trigger_event_id IS NOT NULL DO NOTHING`;

it("IT-EDGE-EXTI-01 upgrades only proven native sources and preserves unknown numbers after deletion", async () => {
  const predecessor = "0527_clarification_answer_identity";
  const database = await startMainPostgresTestDbUpTo(
    { databaseName: "event_upgrade" },
    predecessor,
  );
  const { db, pool } = database;

  try {
    await pool.query(
      "SET maister.task_launch_writer='v3'; SET maister.agent_preparation_writer='v2'",
    );
    const project = await seedProject(db);
    const second = await seedProject(db);

    await pool.query(`INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path)
      VALUES('a','migration','legacy','git','Observer','Project source','none','session','["webhook"]','read_only','/tmp/agent.md')`);
    await pool.query(oldInsert, ["manual", project, 1, null]);
    await pool.query(oldInsert, ["unknown", project, 2, 8002]);
    await pool.query(
      `INSERT INTO domain_events(id,project_id,kind,payload,occurred_at)
      OVERRIDING SYSTEM VALUE VALUES (8000,$1,'task.created','{}',now())`,
      [project],
    );
    await pool.query(
      `INSERT INTO runs(id,project_id,agent_id,source_agent_id,activity_sort_at,activity_timestamp_provenance,run_kind,flow_version,trigger_source,trigger_event_id,retry_of_run_id)
      VALUES ('native',$1,'a','a',now(),'migration_estimate','agent','agent','domain_event',8000,null),
       ('native-retry',$1,'a','a',now(),'migration_estimate','agent','agent','domain_event',null,'native'),
       ('legacy',$1,'a','a',now(),'migration_estimate','agent','agent','webhook',8001,null),
       ('unkeyed',$1,'a','a',now(),'migration_estimate','agent','agent','webhook',null,null)`,
      [project],
    );
    await upgradeMainTestDb(database, predecessor);
    await declareCurrentTestDatabaseWriter(database);
    expect(
      (
        await pool.query(`SELECT r.id,c.run_id,c.issuer_kind FROM agent_event_claims c
      JOIN runs r ON r.agent_event_claim_id=c.id ORDER BY r.id`)
      ).rows,
    ).toEqual([
      { id: "native", run_id: "native", issuer_kind: "native" },
      { id: "native-retry", run_id: "native", issuer_kind: "native" },
    ]);
    await pool.query("DELETE FROM tasks WHERE id='unknown'");
    expect(
      (
        await pool.query(
          "SELECT external_event_id::text,trigger_source FROM agent_event_quarantine ORDER BY 1",
        )
      ).rows,
    ).toEqual([
      { external_event_id: "8001", trigger_source: "webhook" },
      { external_event_id: "8002", trigger_source: "*" },
    ]);
    const claim = `INSERT INTO agent_event_claims(project_id,source_agent_id,trigger_source,issuer_kind,
      issuer_key,issuer_token_id,external_event_id,payload_digest) VALUES ($1,'a','webhook',$2,$3,$3,8000,repeat('a',64))`;

    await pool.query(claim, [project, "S", "one"]);
    await pool.query(claim, [project, "U", "two"]);
    await pool.query(claim, [second, "S", "one"]);
    await expect(
      pool.query(claim, [project, "S", "one"]),
    ).rejects.toMatchObject({ code: "23505" });
    // Keep the historical writer for the seed. This insert models the upgraded binary.
    await declareCurrentTestDatabaseWriter(database);
    const ordinary = await pool.query(
      `INSERT INTO tasks(id,project_id,title,prompt,number)
      VALUES ('ordinary',$1,'Sample','Test',3) ON CONFLICT (agent_event_claim_id)
      WHERE agent_event_claim_id IS NOT NULL DO NOTHING RETURNING id, agent_event_claim_id`,
      [project],
    );
    expect(ordinary.rows).toEqual([{ id: "ordinary", agent_event_claim_id: null }]);
  } finally {
    await database.stop();
  }
}, 180_000);

it("IT-EDGE-EXTI-02 preserves a queued native reservation when a stopped worker resumes after cutover", async () => {
  const previous = "0527_clarification_answer_identity";
  const database = await startMainPostgresTestDbUpTo(
    { databaseName: "event_pending" },
    previous,
  );
  const { pool, db } = database;

  try {
    const projectId = await seedProject(db);
    const userId = crypto.randomUUID();

    await pool.query(
      "INSERT INTO users(id,email,role,account_status,must_change_password) VALUES($1,'operator@example.org','admin','active',false)",
      [userId],
    );
    await pool.query(
      "SET maister.task_launch_writer='v3'; SET maister.agent_preparation_writer='v2'",
    );
    await pool.query(`INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path)
      VALUES('a','migration','legacy','git','Observer','Project source','none','session','["domain_event"]','read_only','/tmp/agent.md')`);
    await pool.query("SET maister.task_qualification_writer='v1'");
    await pool.query(oldInsert, ["existing", projectId, 1, null]);
    await pool.query(
      "UPDATE tasks SET qualification_revision_counter=1 WHERE id='existing'",
    );
    const {
      rows: [q],
    } = await pool.query(
      `INSERT INTO task_qualifications(id,project_id,task_id,revision,input_revision,input_digest,request_key,payload_digest,
      author_kind,author_identity,author_user_id,evidence_target,evidence_sha,value,routing,publication_state,published_at)
      VALUES($1,$2,'existing',1,1,repeat('a',64),$3,repeat('a',64),'user',$4,$4,'main',repeat('a',40),$5,
        '{"flowId":null,"runnerId":null,"baseBranch":null,"enqueue":false}','accepted',clock_timestamp()) RETURNING *`,
      [
        crypto.randomUUID(),
        projectId,
        crypto.randomUUID(),
        userId,
        qualificationFixture(),
      ],
    );

    await pool.query(
      "UPDATE tasks SET current_qualification_id=$1,current_qualification_revision=1 WHERE id='existing'",
      [q.id],
    );
    await pool.query(
      `INSERT INTO domain_events(id,project_id,task_id,kind,payload,occurred_at)
      OVERRIDING SYSTEM VALUE VALUES (8000,$1,'existing','task.created','{}',now())`,
      [projectId],
    );
    await pool.query(
      `INSERT INTO agent_schedules(id,project_id,agent_id,trigger_type,event_match)
      VALUES('scheduled',$1,'a','event','{"kinds":["task.created"]}')`,
      [projectId],
    );
    await pool.query(
      `INSERT INTO agent_trigger_attempts(id,project_id,source_agent_id,schedule_id,binding_snapshot,
      fence,delivery_key,trigger_source,trigger_event_id,reserved_run_id,claimed_at,due_at,settled_at,outcome)
      VALUES('attempt',$1,'a','scheduled','{"version":1,"scheduleId":"scheduled"}',1,'event:8000','domain_event',8000,'reserved',now(),now(),now(),'queued')`,
      [projectId],
    );
    const source = {
      version: 1,
      kind: "agent_trigger",
      id: "agent:accepted",
      projectId,
      taskId: "existing",
      revisionDigest: "a".repeat(64),
      execution: {
        agentId: "a",
        triggerSource: "domain_event",
        triggerEventId: 8000,
        agentTriggerReservation: { attemptId: "attempt", runId: "reserved" },
      },
    } as const;

    await pool.query(
      `INSERT INTO task_launch_intents(id,project_id,task_id,principal_kind,principal_id,launch_source,operation,
       request_key,payload_digest,task_revision,input_revision,input_digest,input_snapshot,settings_digest,settings_snapshot,basis,due_at)
       VALUES('pending',$1,'existing','system','agent_trigger:agent:accepted','scheduler','launch','queued',repeat('a',64),0,1,repeat('a',64),
         $2,repeat('a',64),$3,$4,now())`,
      [
        projectId,
        {
          version: 2,
          projectId,
          taskId: "existing",
          number: 1,
          statementRevision: 1,
          sourceVersion: null,
          target: "main",
          deliveryTarget: "main",
          title: "Sample",
          prompt: "Test",
          clarifications: [],
        },
        {
          version: 2,
          kind: "agent",
          resolvedCapabilitySet: null,
          capabilityResolutionDigest: "c".repeat(64),
          agentId: "a",
          definitionSha256: "b".repeat(64),
          flowId: null,
          flowRefId: null,
          flowRevisionId: null,
          sessions: [
            {
              sessionName: "default",
              runnerId: "fixture",
              runnerSnapshot: { id: "fixture" },
              runnerConfigDigest: "d".repeat(64),
            },
          ],
          baseBranch: "main",
          targetBranch: "main",
          taskSettingsDigest: "a".repeat(64),
          resolutionToken: "c".repeat(64),
          packageInstallId: null,
          promotionMode: "local_merge",
          baseCommit: null,
          workspace: "none",
          autoPromote: false,
          executionPolicy: {},
          deliveryPolicy: {},
          serverExecution: source,
        },
        {
          kind: "automatic",
          qualificationId: q.id,
          qualificationRevision: q.revision,
          qualificationInputDigest: q.input_digest,
          evidenceSha: q.evidence_sha,
          evidenceTarget: q.evidence_target,
        },
      ],
    );
    await upgradeMainTestDb(database, previous);
    await assertTaskAgentTriggerReservation(db as Db, source);
    const result =
      await pool.query(`SELECT c.id FROM agent_event_claims c JOIN agent_trigger_attempts a ON a.agent_event_claim_id=c.id
      WHERE c.external_event_id=8000 AND c.task_id IS NULL AND c.run_id IS NULL AND a.reserved_run_id='reserved'`);

    expect(result.rowCount).toBe(1);
    expect(
      (await pool.query("SELECT * FROM agent_event_quarantine")).rowCount,
    ).toBe(0);
  } finally {
    await database.stop();
  }
}, 180_000);

it("IT-EDGE-EXTI-02 replays the 0505 upgrade, drains pre-cutover clients and qualifies lookup plans", async () => {
  const predecessor = "0505_stage_d_browser_authorization_indexes";
  const database = await startMainPostgresTestDbUpTo(
    { databaseName: "event_0505" },
    predecessor,
  );
  const { db, pool } = database;
  const stale = await pool.connect();

  try {
    const projectId = await seedProject(db);
    const other = await seedProject(db);

    await stale.query(
      "SET maister.task_launch_writer='v3'; SET maister.agent_preparation_writer='v2'",
    );
    await stale.query(
      `INSERT INTO domain_events(id,project_id,kind,payload,occurred_at)
       OVERRIDING SYSTEM VALUE VALUES (8000,$1,'task.created','{}',now())`,
      [projectId],
    );
    await stale.query(`INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path)
      VALUES('a','migration','legacy','git','Observer','Project source','none','session','["webhook"]','read_only','/tmp/agent.md')`);
    await stale.query(
      `INSERT INTO runs(id,project_id,agent_id,run_kind,flow_version,trigger_source,trigger_event_id)
      VALUES ('native',$1,'a','agent','agent','domain_event',8000),
       ('ambiguous',$1,'a','agent','agent','webhook',8001)`,
      [projectId],
    );
    await stale.query(
      "INSERT INTO agent_project_links(id,project_id,agent_id) VALUES('legacy-link',$1,'a')",
      [projectId],
    );
    await stale.query(
      "INSERT INTO tasks(id,project_id,number,title,prompt) VALUES('legacy-task',$1,90000,'Old task','Review')",
      [projectId],
    );
    await stale.query(
      `INSERT INTO run_schedules(id,project_id,task_id,name,cron_expr,timezone,next_fire_at,last_fired_at,last_fire_outcome)
       VALUES('legacy-clock',$1,'legacy-task','Morning','0 9 * * *','UTC',now(),now()-interval '1 day','skipped_task_busy')`,
      [projectId],
    );
    await stale.query("BEGIN; LOCK TABLE runs IN ROW EXCLUSIVE MODE");
    const started = performance.now();
    const upgraded = upgradeMainTestDb(database, predecessor);

    await stale.query("SELECT pg_sleep(0.1)");
    await stale.query("COMMIT");
    await upgraded;
    expect(performance.now() - started).toBeLessThan(5000);
    await assertDatabaseNotAheadOfBinary(db);
    expect(await findPendingMigrations(db)).toEqual([]);
    expect(
      (
        await stale.query(
          "SELECT link_revision FROM agent_project_links WHERE id='legacy-link'",
        )
      ).rows,
    ).toEqual([{ link_revision: 1 }]);
    await stale.query("DELETE FROM run_schedules WHERE id='legacy-clock'");
    expect(
      (
        await stale.query(
          "SELECT schedule_id,schedule_revision,trigger_kind,outcome FROM run_schedule_attempts WHERE original_schedule_id='legacy-clock'",
        )
      ).rows,
    ).toEqual([
      {
        schedule_id: null,
        schedule_revision: 1,
        trigger_kind: "legacy",
        outcome: "skipped_task_busy",
      },
    ]);
    await db
      .transaction(async (tx) => {
        await tx.execute(
          sql`UPDATE drizzle.__drizzle_migrations SET hash=repeat('0',64) WHERE id=(SELECT max(id) FROM drizzle.__drizzle_migrations)`,
        );
        await expect(assertDatabaseNotAheadOfBinary(tx)).rejects.toThrow(
          "database is ahead",
        );
        tx.rollback();
      })
      .catch((error: unknown) => {
        if (!(error instanceof TransactionRollbackError)) throw error;
      });
    await assertDatabaseNotAheadOfBinary(db);
    await expect(
      stale.query(oldInsert.replace(/ON CONFLICT.*/, ""), [
        "refused",
        projectId,
        1,
        10000,
      ]),
    ).rejects.toThrow(/agent_event_claim_writer/);
    const issue = (projectId: string) =>
      issueToken(
        {
          projectId,
          tokenKind: "project",
          name: "reviewed-client",
          scopes: ["agents:trigger"],
        },
        db,
      );
    const original = await issue(projectId);
    const second = await issue(other);
    const submit = (projectId: string) =>
      (db as Db).transaction((tx) =>
        lockAgentEventClaim(tx, {
          projectId,
          agentId: "a",
          trigger: {
            source: "webhook",
            eventId: 8001,
            issuer: {
              kind: "S",
              ownerUserId: null,
              tokenId: projectId === other ? second.tokenId : original.tokenId,
            },
          },
        }),
      );

    await expect(submit(projectId)).rejects.toMatchObject({
      details: { reason: "agent_event_identity_unknown" },
    });
    const accepted = await Promise.all([submit(other), submit(other)]);

    expect(accepted[0]?.id).toEqual(accepted[1]?.id);
    await stale.query("SET enable_seqscan=off");
    const lookups = [
      [
        "agent_event_claim_identity",
        "SELECT id FROM agent_event_claims WHERE project_id=$1 AND source_agent_id='a' AND trigger_source='domain_event' AND issuer_key='domain_events' AND external_event_id=8000",
      ],
      [
        "tasks_agent_event_claim_uq",
        "SELECT id FROM tasks WHERE agent_event_claim_id=$1",
      ],
      [
        "runs_agent_event_claim_uq",
        "SELECT id FROM runs WHERE agent_event_claim_id=$1 AND company_id IS NULL AND retry_of_run_id IS NULL",
      ],
      [
        "agent_trigger_attempt_claim_idx",
        "SELECT id FROM agent_trigger_attempts WHERE agent_event_claim_id=$1",
      ],
    ] as const;

    for (const [index, stmt] of lookups)
      expect(
        JSON.stringify(
          (await stale.query("EXPLAIN " + stmt, [projectId])).rows,
        ),
      ).toContain(index);
    expect(
      (await stale.query("SELECT count(*)::int AS n FROM runs")).rows,
    ).toEqual([{ n: 2 }]);
  } finally {
    stale.release(true);
    await database.stop();
  }
}, 180_000);

it("IT-EDGE-EXTI-02 rejects predecessor writers before a keyed effect becomes visible", async () => {
  const database = await startMainPostgresTestDbUpTo(
    { databaseName: "event_cutover" },
    "0528_agent_event_claims",
  );
  const { db, pool } = database;

  try {
    const project = await seedProject(db);

    await upgradeMainTestDb(database, "0528_agent_event_claims");
    await pool.query(
      "SET maister.task_launch_writer='v3'; SET maister.agent_preparation_writer='v2'",
    );
    const legacy = `INSERT INTO runs(id,project_id,run_kind,flow_version,trigger_source,trigger_event_id)
      VALUES ('stale',$1,'agent','agent','webhook',8000)`;

    await expect(pool.query(legacy, [project])).rejects.toThrow(
      /agent_event_claim_writer/,
    );
    expect(
      (await pool.query("SELECT id FROM runs WHERE id='stale'")).rowCount,
    ).toBe(0);
  } finally {
    await database.stop();
  }
}, 180_000);

it("IT-EDGE-EXTI-01 retains quarantine when a legacy writer finishes a Run between expansion and cutover", async () => {
  const db = await startMainPostgresTestDbUpTo(
    { databaseName: "event_late_writer" },
    "0527_clarification_answer_identity",
  );

  try {
    const projectId = await seedProject(db.db);
    const pool = db.pool;

    await pool.query(
      "SET maister.task_launch_writer='v3'; SET maister.agent_preparation_writer='v2'",
    );
    await pool.query(`INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path)
      VALUES('a','migration','legacy','git','Observer','Project source','none','session','["domain_event"]','read_only','/tmp/agent.md')`);
    await pool.query(
      `INSERT INTO domain_events(id,project_id,kind,payload,occurred_at)
      OVERRIDING SYSTEM VALUE VALUES (8000,$1,'task.created','{}',now())`,
      [projectId],
    );
    await pool.query(oldInsert, ["partial", projectId, 1, 8000]);
    await pool.query(
      await readFile("./lib/db/migrations/0528_agent_event_claims.sql", "utf8"),
    );
    await pool.query(
      `INSERT INTO runs(id,project_id,agent_id,run_kind,flow_version,trigger_source,trigger_event_id)
      VALUES ('late',$1,'a','agent','agent','domain_event',8000)`,
      [projectId],
    );
    await upgradeMainTestDb(db, "0528_agent_event_claims");
    expect(
      (await pool.query("SELECT id,agent_event_claim_id FROM runs")).rows,
    ).toEqual([{ id: "late", agent_event_claim_id: null }]);
    expect(
      (
        await pool.query(
          "SELECT * FROM agent_event_quarantine WHERE trigger_source='*'",
        )
      ).rowCount,
    ).toBe(1);
  } finally {
    await db.stop();
  }
}, 180_000);

it("IT-EDGE-EXTI-01 keeps both conflict targets usable on the expanded schema", async () => {
  const database = await startMainPostgresTestDbUpTo(
    { databaseName: "event_expand" },
    "0528_agent_event_claims",
  );
  const { db, pool } = database;

  try {
    const project = await seedProject(db);

    await pool.query(oldInsert.replace("'a',$4", "NULL,$4"), [
      "manual",
      project,
      1,
      null,
    ]);
    await pool.query(
      `INSERT INTO tasks(id,project_id,title,prompt,number)
      VALUES ('ordinary',$1,'Sample','Test',2) ON CONFLICT (agent_event_claim_id)
      WHERE agent_event_claim_id IS NOT NULL DO NOTHING`,
      [project],
    );
    expect(
      (
        await pool.query(`SELECT count(*)::int AS arbiters FROM pg_index i
      JOIN pg_class c ON c.oid=i.indexrelid WHERE i.indisvalid AND i.indisunique
      AND c.relname IN ('tasks_agent_trigger_event_uq','runs_agent_trigger_event_uq',
        'tasks_agent_event_claim_uq','runs_agent_event_claim_uq')`)
      ).rows[0].arbiters,
    ).toBe(4);
  } finally {
    await database.stop();
  }
}, 180_000);

it("allows DELETE FROM agents and DELETE FROM projects on claimed rows while blocking raw UPDATE runs SET task_id", async () => {
  const database = await startMainPostgresTestDbUpTo(
    { databaseName: "event_triggers_cascade" },
    "0540_external_scratch_input_drafts",
  );
  const { db, pool } = database;

  try {
    const projectId = await seedProject(db);
    const claimId = randomUUID();
    const taskId = randomUUID();
    const otherTaskId = randomUUID();
    const runId = randomUUID();

    await pool.query(`INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path)
      VALUES('ag-del','migration','v1','git','Observer','Project source','none','session','["domain_event"]','read_only','/tmp/agent.md')`);
    await pool.query(
      `INSERT INTO agent_event_claims(id,project_id,source_agent_id,trigger_source,issuer_kind,issuer_key,external_event_id,payload_digest)
       VALUES ($1,$2,'ag-del','domain_event','native','domain_events',9001,repeat('a',64))`,
      [claimId, projectId],
    );
    const writer = await pool.connect();

    try {
      await writer.query("BEGIN");
      await writer.query(
        "SET LOCAL maister.agent_event_claim_writer='v1'; SET LOCAL maister.task_launch_writer='v3'; SET LOCAL maister.agent_preparation_writer='v2'",
      );
      await writer.query(
        `INSERT INTO tasks(id,project_id,number,title,prompt,agent_id,trigger_event_id,agent_event_claim_id)
         VALUES ($1,$2,1,'Claimed','P','ag-del',9001,$3),($4,$2,2,'Other','P',NULL,NULL,NULL)`,
        [taskId, projectId, claimId, otherTaskId],
      );
      await writer.query(
        `INSERT INTO runs(id,project_id,task_id,agent_id,source_agent_id,activity_sort_at,activity_timestamp_provenance,run_kind,flow_version,trigger_source,trigger_event_id,agent_event_claim_id)
         VALUES ($1,$2,$3,'ag-del','ag-del',now(),'migration_estimate','agent','agent','domain_event',9001,$4)`,
        [runId, projectId, taskId, claimId],
      );
      await writer.query("COMMIT");
    } finally {
      writer.release();
    }

    // 1. Raw UPDATE runs SET task_id without writer GUC MUST be rejected by agent_event_run_writer
    await expect(
      pool.query("UPDATE runs SET task_id=$1 WHERE id=$2", [
        otherTaskId,
        runId,
      ]),
    ).rejects.toMatchObject({ code: "23514" });

    // 2. DELETE FROM agents cascades ON DELETE SET NULL without trigger rejection
    await pool.query("DELETE FROM agents WHERE id='ag-del'");
    expect(
      (await pool.query("SELECT agent_id FROM runs WHERE id=$1", [runId])).rows,
    ).toEqual([{ agent_id: null }]);

    // 3. DELETE FROM projects cascades cleanly without 23503 abort on agent_event_claims
    await pool.query("DELETE FROM projects WHERE id=$1", [projectId]);
    expect(
      (
        await pool.query("SELECT id FROM agent_event_claims WHERE id=$1", [
          claimId,
        ])
      ).rowCount,
    ).toBe(0);
  } finally {
    await database.stop();
  }
}, 180_000);
