import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { expect, it } from "vitest";

import {
  createDirectKnowledgeRecord,
  updateDirectKnowledgeRecord,
} from "@/lib/brain/knowledge-direct";
import {
  findPendingBrainMigrations,
  findPendingMigrations,
} from "@/lib/db/check-migrations";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { readLibrarianMemorySources } from "@/lib/librarian/disclosed-context";
import {
  seedProjectRow,
  seedRun,
  seedScratchRun,
} from "@/test-support/execution-host-seed";
import { migrateTestDatabase } from "@/test-support/migrate-test-database";
import { upgradeMainTestDb } from "@/test-support/migration-upgrade";
import { seedActiveUser } from "@/test-support/librarian-seed";
import {
  applyMainMigration,
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDbUpTo,
} from "@/test-support/pg-container";

const mainBaseline = "0489_scratch_turn_checkpoints";
const brainMigration = {
  migrationsFolder: "./lib/db/brain-migrations",
  migrationsTable: "__drizzle_brain_migrations",
};

it("retains predecessor read identities and conceals derived text after source deletion", async () => {
  const database = await startMainPostgresTestDbUpTo(
    { databaseName: "personal_read_identity_upgrade" },
    "0498_knowledge_persistence_guards",
  );

  try {
    const db = database.db;
    const userId = await seedActiveUser(db);
    const { id: projectId } = await seedProjectRow(db);
    const itemId = randomUUID();
    const turnId = randomUUID();

    await database.pool.query(
      "INSERT INTO librarian_memory_items(id,user_id,kind,content,scope,project_id,origin) VALUES($1,$2,'fact','Source passage','project',$3,'explicit')",
      [itemId, userId, projectId],
    );
    await database.pool.query(
      "INSERT INTO librarian_memory_item_revisions(item_id,revision,content) VALUES($1,1,'Source passage')",
      [itemId],
    );
    await database.pool.query(
      `INSERT INTO librarian_memory_read_receipts(user_id,consumer_kind,consumer_id,turn_id,item_id,revision,forget_generation)
       VALUES($1,'librarian',$2,$2,$3,1,0),($1,'scratch',$4,$5,$3,1,0)`,
      [userId, turnId, itemId, randomUUID(), randomUUID()],
    );
    await applyMainMigration(db, "0499_retained_personal_read_sources");
    expect(
      (await readLibrarianMemorySources(db, userId, [turnId])).get(turnId),
    ).toEqual([{ kind: "project_visibility", projectId }]);
    await database.pool.query("DELETE FROM projects WHERE id=$1", [projectId]);
    const receipts = await database.pool.query(
      "SELECT consumer_kind FROM librarian_memory_read_receipts WHERE item_id=$1 ORDER BY consumer_kind",
      [itemId],
    );

    expect(receipts.rows).toEqual([
      { consumer_kind: "librarian" },
      { consumer_kind: "scratch" },
    ]);
    expect(
      (await readLibrarianMemorySources(db, userId, [turnId])).get(turnId),
    ).toBeNull();
  } finally {
    await database.stop();
  }
}, 180_000);

it("IT-KW-01 preserves real predecessor revisions and only captures known head metadata during upgrade", async () => {
  const database = await startMainPostgresTestDbUpTo(
    { databaseName: "shared_knowledge_upgrade" },
    mainBaseline,
  );

  try {
    const predecessorBrain = readMigrationFiles(brainMigration).filter(
      (file) => file.folderMillis <= 1796237542186,
    );
    const client = await database.pool.connect();

    try {
      await client.query("BEGIN");
      await client.query(
        "CREATE SCHEMA drizzle; CREATE TABLE drizzle.__drizzle_brain_migrations(id serial PRIMARY KEY,hash text NOT NULL,created_at bigint)",
      );
      for (const file of predecessorBrain) {
        for (const statement of file.sql) await client.query(statement);
        await client.query(
          "INSERT INTO drizzle.__drizzle_brain_migrations(hash,created_at) VALUES ($1,$2)",
          [file.hash, file.folderMillis],
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    const { id: projectId } = await seedProjectRow(database.db);
    const recordId = randomUUID();

    await database.pool.query(
      `INSERT INTO brain_items(id,project_id,title,kind,content,confidence,content_hash,tags)
       VALUES ($1,$2,'Task status','lesson','An earlier assertion',1, 'early-hash', '["early-tag"]')`,
      [recordId, projectId],
    );
    await database.pool.query(
      `UPDATE brain_items SET content='Later assertion  ' || E'\\n', content_hash='new-hash', tags='["head-tag"]'
       WHERE id=$1`,
      [recordId],
    );

    const baseline = await database.pool.query(
      `SELECT revision, assertion, content_sha256, attribution, freshness FROM brain_record_revisions WHERE record_id=$1 ORDER BY revision`,
      [recordId],
    );

    expect(baseline.rows).toHaveLength(2);
    // The fixture already owns the Brain ledger. Main upgrade installs its
    // predecessor watermark and applies the outstanding main migration.
    await database.pool.query(
      "CREATE TABLE drizzle.__drizzle_migrations(id serial PRIMARY KEY,hash text NOT NULL,created_at bigint)",
    );
    const predecessorMain = readMigrationFiles({
      migrationsFolder: "./lib/db/migrations",
    }).filter((file) => file.folderMillis <= 1796910432965);

    await database.pool.query(
      "INSERT INTO drizzle.__drizzle_migrations(hash,created_at) SELECT * FROM unnest($1::text[],$2::bigint[])",
      [
        predecessorMain.map((file) => file.hash),
        predecessorMain.map((file) => file.folderMillis),
      ],
    );
    await migrateTestDatabase(database.pool, {
      migrationsFolder: "./lib/db/migrations",
    });
    await migrateTestDatabase(database.pool, brainMigration);
    await migrateTestDatabase(database.pool, brainMigration);

    await declareCurrentTestDatabaseWriter(database);
    expect(await findPendingMigrations(database.db)).toEqual([]);
    expect(await findPendingBrainMigrations(database.db)).toEqual([]);

    const retained = await database.pool.query(
      `SELECT revision, assertion, content_sha256, attribution, freshness, path, tags
       FROM brain_record_revisions WHERE record_id=$1 ORDER BY revision`,
      [recordId],
    );

    expect(retained.rows).toEqual([
      { ...baseline.rows[0], path: null, tags: null },
      { ...baseline.rows[1], path: null, tags: ["head-tag"] },
    ]);
    await expect(
      database.pool.query(
        "UPDATE brain_record_revisions SET tags='[\"invented\"]' WHERE record_id=$1 AND revision=1",
        [recordId],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "brain_record_revision_immutable",
    });

    const userId = randomUUID();

    await database.pool.query(
      "INSERT INTO users(id,email,role,account_status) VALUES($1,$2,'admin','active')",
      [userId, `${userId}@example.test`],
    );
    await database.pool.query(
      "UPDATE projects SET brain_enabled=true WHERE id=$1",
      [projectId],
    );
    const updated = await updateDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId },
      recordId,
      {
        expectedRevision: 2,
        path: "Review/Task status",
        reason: "File the predecessor lesson",
        idempotencyKey: randomUUID(),
      },
    );

    expect(updated.record).toMatchObject({
      revision: 3,
      path: "Review/Task status",
    });

    await database.pool.query(
      "UPDATE brain_items SET status='expired' WHERE id=$1",
      [recordId],
    );
    const replacement = await createDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId },
      {
        owner: { kind: "project", projectId },
        kind: "lesson",
        title: "Current task status guidance",
        content: "Show the task outcome first.",
        path: "Review/Task status",
        idempotencyKey: randomUUID(),
      },
    );

    expect(replacement.record).toMatchObject({
      revision: 1,
      path: "Review/Task status",
    });
    expect(replacement.record.id).not.toBe(recordId);
    const retainedPath = await database.pool.query(
      "SELECT path FROM brain_record_revisions WHERE record_id=$1 AND revision=3",
      [recordId],
    );

    expect(retainedPath.rows).toEqual([{ path: "Review/Task status" }]);

    const taskId = randomUUID();
    const runId = await seedRun(database.db, {
      projectId,
      runKind: "agent",
      status: "Done",
    });

    await database.pool.query(
      "INSERT INTO tasks(id,project_id,number,title,prompt) VALUES($1,$2,1,'Review','Report task status')",
      [taskId, projectId],
    );
    const beforeTerminalEvent = await database.pool.query(
      "UPDATE runs SET task_id=$2 WHERE id=$1 RETURNING xmin::text,lesson_suggestion_generation",
      [runId, taskId],
    );

    await emitDomainEvent({
      db: database.db,
      kind: "run.done",
      projectId,
      taskId,
      runId,
      parentRunId: null,
      payload: {},
    });
    const afterTerminalEvent = await database.pool.query(
      "SELECT xmin::text,lesson_suggestion_generation FROM runs WHERE id=$1",
      [runId],
    );

    expect(afterTerminalEvent.rows).toEqual(beforeTerminalEvent.rows);

    const generation = randomUUID();

    await database.pool.query(
      `UPDATE projects SET lesson_suggestion_generation=$2,
         lesson_suggestion_enabled_at=clock_timestamp() - interval '1 second' WHERE id=$1`,
      [projectId, generation],
    );
    const eligibleRunId = await seedRun(database.db, {
      projectId,
      runKind: "agent",
      status: "Running",
    });

    await database.pool.query("UPDATE runs SET task_id=$2 WHERE id=$1", [
      eligibleRunId,
      taskId,
    ]);
    const projectWriter = await database.pool.connect();

    try {
      await projectWriter.query("BEGIN");
      await projectWriter.query(
        "SELECT id FROM projects WHERE id=$1 FOR NO KEY UPDATE",
        [projectId],
      );
      await database.db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout='500ms'`);
        await tx.execute(
          sql`UPDATE runs SET status='Done' WHERE id=${eligibleRunId}`,
        );
        await emitDomainEvent({
          db: tx,
          kind: "run.done",
          projectId,
          taskId,
          runId: eligibleRunId,
          parentRunId: null,
          payload: {},
        });
      });
    } finally {
      await projectWriter.query("ROLLBACK");
      projectWriter.release();
    }

    const eligibleRun = await database.pool.query(
      "SELECT lesson_suggestion_generation FROM runs WHERE id=$1",
      [eligibleRunId],
    );

    expect(eligibleRun.rows).toEqual([
      { lesson_suggestion_generation: generation },
    ]);

    const { runId: scratchRunId } = await seedScratchRun(database.db, {
      projectId,
      createdByUserId: userId,
      status: "Done",
      dialogStatus: "Done",
    });
    const conversationId = randomUUID();

    await database.pool.query(
      "INSERT INTO librarian_conversations(id,user_id) VALUES($1,$2)",
      [conversationId, userId],
    );
    await expect(
      database.pool.query(
        `INSERT INTO librarian_cards(id,conversation_id,kind,status,target,payload,payload_digest,
            requires_owner,expires_at,source_scratch_run_id,source_episode_key,candidate_version,target_memory_item_id)
         VALUES($1,$2,'memory_suggestion','pending','{}','{}',repeat('a',64),
            true,now() + interval '1 day',$3,repeat('b',64),1,$4)`,
        [randomUUID(), conversationId, scratchRunId, randomUUID()],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "librarian_cards_scratch_source_shape_check",
    });

    const proposalId = randomUUID();

    await database.pool.query(
      "INSERT INTO brain_proposals(id,project_id,kind,actor) VALUES($1,$2,'rule',$3)",
      [proposalId, projectId, JSON.stringify({ kind: "user", id: userId })],
    );
    await database.pool.query(
      `INSERT INTO brain_lesson_extractions(project_id,run_id,episode_key,candidate_slot,proposal_id,state)
       VALUES($1,$2,repeat('a',64),0,$3,'ready')`,
      [projectId, runId, proposalId],
    );
    await expect(
      database.pool.query("DELETE FROM brain_proposals WHERE id=$1", [
        proposalId,
      ]),
    ).rejects.toMatchObject({ code: "23503" });
    await database.pool.query("DELETE FROM projects WHERE id=$1", [projectId]);

    expect(
      (
        await database.pool.query(
          "SELECT 1 FROM brain_lesson_extractions WHERE proposal_id=$1",
          [proposalId],
        )
      ).rowCount,
    ).toBe(0);
  } finally {
    await database.stop();
  }
}, 120000);

it("withholds historical Scratch output only when a successful exact open proves a missing read", async () => {
  const database = await startMainPostgresTestDbUpTo(
    { databaseName: "scratch_lost_exact_read" },
    "0498_knowledge_persistence_guards",
  );

  try {
    await declareCurrentTestDatabaseWriter(database);
    const { db, pool } = database;
    const userId = await seedActiveUser(db);
    const { id: projectId } = await seedProjectRow(db);
    const lost = randomUUID();
    const kept = randomUUID();

    for (const item of [lost, kept]) {
      await pool.query(
        "INSERT INTO librarian_memory_items(id,user_id,kind,content,scope,origin) VALUES($1,$2,'fact','Example','general','explicit')",
        [item, userId],
      );
      await pool.query(
        "INSERT INTO librarian_memory_item_revisions(item_id,revision,content) VALUES($1,1,'Example')",
        [item],
      );
    }
    const exact = "GET /api/v1/ext/librarian/memory/[itemId]";
    const browse = "GET /api/v1/ext/librarian/memory";
    const addRun = async (endpoint: string) => {
      const runId = await seedRun(db, {
        projectId,
        runKind: "scratch",
        createdByUserId: userId,
      });

      await pool.query(
        `INSERT INTO scratch_runs(run_id,project_id,initial_prompt,base_branch,base_commit,created_by_user_id,visibility,personal_memory_protected_at)
         VALUES($1,$2,'Review changes','main','abc',$3,'private',now())`,
        [runId, projectId, userId],
      );
      const tokenId = randomUUID();

      await pool.query(
        `INSERT INTO project_tokens(id,project_id,bound_run_id,origin_kind,owner_user_id,name,token_kind,prefix,token_hash,scopes,expires_at)
         VALUES($1,$2,$3,'scratch_knowledge',$4,$1,'project',$1,$1,'["scratch:knowledge:read"]',now()+interval '1 hour')`,
        [tokenId, projectId, runId, userId],
      );
      await pool.query(
        `INSERT INTO token_audit_log(id,token_id,project_id,actor_label,scope_used,endpoint,method,result,status_code,created_at)
         VALUES($1,$2,$3,'Scratch','scratch:knowledge:read',$4,'GET','ok',200,now()-interval '1 hour')`,
        [randomUUID(), tokenId, projectId, endpoint],
      );

      return runId;
    };
    const pin = (run: string, item: string, hoursAgo: number) =>
      pool.query(
        `INSERT INTO librarian_memory_read_receipts(user_id,consumer_kind,consumer_id,turn_id,item_id,revision,forget_generation,read_at)
       VALUES($1,'scratch',$2,$3,$4,1,0,now()-$5::int*interval '1 hour')`,
        [userId, run, randomUUID(), item, hoursAgo],
      );
    const missing = await addRun(exact);
    const partial = await addRun(exact);
    const intact = await addRun(exact);
    const emptySearch = await addRun(browse);
    const restrictions = [{ kind: "project_visibility", projectId }];

    await pin(missing, lost, 2);
    await pin(partial, lost, 2);
    await pin(partial, kept, 0);
    await pin(intact, kept, 2);
    await pool.query("UPDATE runs SET knowledge_access=$2::jsonb WHERE id=$1", [
      partial,
      JSON.stringify({
        schemaVersion: 2,
        state: "complete",
        generation: 5,
        restrictions,
      }),
    ]);
    // Under 0498, removal of the source cascades its only exact receipt.
    await pool.query("DELETE FROM librarian_memory_items WHERE id=$1", [lost]);
    await applyMainMigration(db, "0499_retained_personal_read_sources");
    const capture = async (run: string) =>
      (await pool.query("SELECT knowledge_access FROM runs WHERE id=$1", [run]))
        .rows[0]?.knowledge_access;

    expect(await capture(missing)).toEqual({
      schemaVersion: 2,
      state: "unknown",
      generation: 1,
      restrictions: [],
    });
    expect(await capture(partial)).toEqual({
      schemaVersion: 2,
      state: "unknown",
      generation: 6,
      restrictions,
    });
    expect(await capture(intact)).toBeNull();
    expect(await capture(emptySearch)).toBeNull();
    // Freeze the 0499 outcomes above, then exercise today's private Run
    // disclosure guard against the full production schema.
    await upgradeMainTestDb(database, "0499_retained_personal_read_sources");
    await declareCurrentTestDatabaseWriter(database);
    const { assertRunKnowledgeDisclosure } =
      await import("@/lib/brain/knowledge-run-disclosure");
    const read = (runId: string) =>
      assertRunKnowledgeDisclosure(db, { kind: "user", userId }, runId);

    await pin(missing, kept, 0);
    for (const runId of [missing, partial])
      await expect(read(runId)).rejects.toMatchObject({
        details: { reason: "knowledge_reference_unavailable" },
      });
    await expect(read(intact)).resolves.toBeUndefined();
    await expect(read(emptySearch)).resolves.toBeUndefined();
  } finally {
    await database.stop();
  }
}, 180_000);
