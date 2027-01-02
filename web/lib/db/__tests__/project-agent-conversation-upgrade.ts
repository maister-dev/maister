import type { Pool, PoolClient } from "pg";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pino from "pino";
import { expect, vi } from "vitest";

import { canonicalSqlDrift, readCanonicalSql } from "@/lib/db/canonical-sql";
import {
  assertDatabaseNotAheadOfBinary,
  findPendingMigrations,
  mainMigrationHash,
  readMainMigrationJournal,
} from "@/lib/db/check-migrations";
import { buildClient } from "@/lib/db/client";
import { configureMigrationSession } from "@/lib/db/migration-session";
import { closePostgresPool } from "@/lib/db/pool-lifecycle";
import { assertScratchRunVisibleForActor } from "@/lib/scratch-runs/visibility";
import { seedProjectRow, seedRun } from "@/test-support/execution-host-seed";
import { addProjectMember, seedActiveUser } from "@/test-support/librarian-seed";
import { upgradeMainTestDb } from "@/test-support/migration-upgrade";
import { startMainPostgresTestDbUpTo } from "@/test-support/pg-container";
import {
  commitConversationWrite,
  conversationFixture,
  writePair,
} from "@/test-support/project-agent-conversation";
import { withSelectedHostCase } from "@/test-support/selected-host-case";

const log = pino({
  name: "project-agent-upgrade",
  level: process.env.LOG_LEVEL ?? "info",
});
const projectId = "history";

type UpgradeCase = Readonly<{
  cutoff: string;
  seedLegacyAssignments: (client: PoolClient) => Promise<void>;
  clearLegacyAssignment: (client: PoolClient) => Promise<void>;
}>;

/** Match the accepted v2 launch at the historical cutoff without using today's launch writer. */
async function seedQueuedIntent(
  client: PoolClient,
  userId: string,
): Promise<void> {
  const taskId = "legacy-queue";
  const input = {
    version: 2,
    projectId,
    taskId,
    number: 9,
    title: "Queued",
    prompt: "Ship",
    statementRevision: null,
    sourceVersion: null,
    target: "main",
    deliveryTarget: "main",
    clarifications: [],
  };
  const settings = {
    version: 2,
    kind: "agent",
    agentId: "team:first",
    definitionSha256: "a".repeat(64),
    flowId: null,
    flowRefId: null,
    flowRevisionId: null,
    packageInstallId: null,
    workspace: "worktree",
    targetBranch: "main",
    baseBranch: "main",
    baseCommit: "b".repeat(40),
    sessions: [
      {
        sessionName: "default",
        runnerId: "legacy",
        runnerSnapshot: { id: "legacy" },
        runnerConfigDigest: "c".repeat(64),
      },
    ],
    promotionMode: "local_merge",
    autoPromote: false,
    deliveryPolicy: {
      strategy: "merge",
      trigger: "manual",
      push: "never",
      targetBranch: "main",
    },
    executionPolicy: { preset: "supervised" },
    resolvedCapabilitySet: null,
    taskSettingsDigest: "d".repeat(64),
    capabilityResolutionDigest: "e".repeat(64),
    resolutionToken: "f".repeat(64),
  };
  const witness = {
    version: 1,
    role: "primary",
    targetKind: "agent",
    flowId: null,
    attachmentId: "link-a",
    targetRevision: 1,
    inputRevision: 1,
    attachmentDigest: "1".repeat(64),
    resultContractSha256: "2".repeat(64),
    predecessorRunId: null,
  };

  await client.query(
    `INSERT INTO task_launch_intents(
      id,project_id,task_id,principal_kind,principal_id,actor_user_id,launch_source,operation,
      request_key,payload_digest,task_revision,input_revision,input_digest,settings_digest,
      input_snapshot,settings_snapshot,basis,due_at,execution_witness,agent_link_id)
    VALUES ('legacy-intent','history',$1,'session_user',$2,$2,'web','launch','old-request',
      repeat('3',64),0,1,repeat('4',64),repeat('5',64),$3,$4,$5,now(),$6,'link-a')`,
    [taskId, userId, input, settings, { kind: "manual", userId }, witness],
  );
}

async function seedHistoricalWork(
  client: PoolClient,
  userId: string,
): Promise<void> {
  await client.query(`
    INSERT INTO flows(id,project_id,flow_ref_id,source,version,installed_path,manifest,schema_version)
      VALUES ('old-flow','history','legacy','local','1.0.0','/tmp/flow','{}',2);
    INSERT INTO tasks(id,project_id,number,title,prompt,flow_id,target_revision,target_source)
      VALUES ('removed-flow','history',4,'Former Flow','Check','old-flow',1,'explicit');
    UPDATE tasks SET flow_id=NULL, target_revision=2, revision=revision+1 WHERE id='removed-flow';
    INSERT INTO task_activity(id,project_id,task_id,actor_type,event_kind,payload)
      VALUES ('flow-detach','history','removed-flow','system','execution_target_changed',
       '{"previousTarget":{"kind":"flow","flowId":"old-flow"},"nextTarget":null,"targetRevision":2,"reason":"package_detached"}');
    DELETE FROM flows WHERE id='old-flow';

    INSERT INTO tasks(id,project_id,number,title,prompt,assigned_agent_link_id,target_revision,target_source)
      VALUES ('legacy-clear','history',5,'Former assignment','Clear','link-a',1,'explicit'),
             ('legacy-queue','history',9,'Queued','Ship','link-a',1,'explicit');
    INSERT INTO task_activity(id,project_id,task_id,actor_type,event_kind,payload)
      SELECT 'assign-' || id,project_id,id,'system','execution_target_changed',
        '{"previousTarget":{"kind":"unassigned"},"nextTarget":{"kind":"agent","attachmentId":"link-a"},
          "previousTargetRevision":0,"nextTargetRevision":1,"targetSource":"explicit","viaLegacyFlowId":false}'::jsonb
      FROM tasks WHERE id IN ('legacy-clear','legacy-queue');
    UPDATE tasks SET assigned_agent_link_id=NULL, target_revision=2, revision=revision+1 WHERE id='legacy-clear';
    INSERT INTO task_activity(id,project_id,task_id,actor_type,event_kind,payload)
      VALUES ('explicit-clear','history','legacy-clear','system','execution_target_changed',
        '{"previousTarget":{"kind":"agent","attachmentId":"link-a"},"nextTarget":{"kind":"unassigned"},
          "previousTargetRevision":1,"nextTargetRevision":2,"targetSource":"explicit","viaLegacyFlowId":false}');

    INSERT INTO tasks(id,project_id,number,title,prompt,status) VALUES
      ('closed','history',6,'Completed','Ship','Done'),
      ('reopened','history',7,'Reopened','Recheck','Done'),
      ('asked','history',8,'Waiting for answer','Ask','InFlight');
    INSERT INTO runs(id,project_id,task_id,run_kind,flow_version,status,ended_at)
      SELECT 'run-' || id,project_id,id,'flow','legacy','Done',now() FROM tasks WHERE id IN ('closed','reopened');
    INSERT INTO task_activity(id,project_id,task_id,actor_type,event_kind,payload)
      SELECT 'completion-' || task_id,project_id,task_id,'system','task_completed',
        jsonb_build_object('runId',id,'cause','pr_merged') FROM runs WHERE task_id IN ('closed','reopened');
    UPDATE runs SET status='Review',ended_at=NULL WHERE id='run-reopened';
    UPDATE tasks SET status='InFlight',revision=revision+1 WHERE id='reopened';
    INSERT INTO domain_events(project_id,task_id,run_id,kind,actor_type,occurred_at,payload)
      VALUES('history','reopened','run-reopened','run.review_opened','system',clock_timestamp(),
        '{"runId":"run-reopened","taskId":"reopened","cause":"pr_reopened"}');

    INSERT INTO runs(id,project_id,task_id,run_kind,agent_id,source_agent_id,agent_link_id,
        agent_workspace,flow_version,status,persistent,execution_role,activity_sort_at,activity_timestamp_provenance)
      VALUES ('parked','history','asked','agent','team:first','team:first','link-a',
        'none','agent','NeedsInputIdle',true,'auxiliary',now(),'verified_creation');
    INSERT INTO run_sessions(id,run_id,session_name,acp_session_id)
      VALUES ('parked-session','parked','default','old-session');
    INSERT INTO hitl_requests(id,run_id,step_id,kind,task_id,activation_state,retrigger_mode,schema,prompt)
      VALUES ('open-request','parked','agent','agent_question','asked','active','agent',
        '{"schemaVersion":1,"fields":[{"name":"component","type":"string","required":true}]}','Which component?');
    INSERT INTO run_messages(id,run_id,sequence,role,content)
      VALUES ('removed-message','run-closed',1,'assistant','Pruned');
    DELETE FROM run_messages WHERE id='removed-message';
  `);
  await seedQueuedIntent(client, userId);
}

/** Compare full row contents, ignoring only the two additive marker columns. */
async function retainedRows(
  pool: Pool,
): Promise<readonly { source: string; row: string }[]> {
  const { rows } = await pool.query<{ source: string; row: string }>(`
    SELECT source, value::text AS row FROM (
      SELECT 'activity' AS source, to_jsonb(a) - 'agent_target_witness' AS value FROM task_activity a
      UNION ALL SELECT 'task', to_jsonb(t) FROM tasks t
      UNION ALL SELECT 'link', to_jsonb(l) FROM agent_project_links l
      UNION ALL SELECT 'intent', to_jsonb(i) FROM task_launch_intents i
      UNION ALL SELECT 'run', to_jsonb(r) - 'agent_conversation_id' FROM runs r
      UNION ALL SELECT 'session', to_jsonb(s) FROM run_sessions s
      UNION ALL SELECT 'message', to_jsonb(m) FROM run_messages m
      UNION ALL SELECT 'scratch', to_jsonb(s) FROM scratch_runs s
      UNION ALL SELECT 'question', to_jsonb(h) FROM hitl_requests h
      UNION ALL SELECT 'reopen', to_jsonb(e) FROM domain_events e WHERE e.kind='run.review_opened'
    ) facts ORDER BY source, value::text`);

  return rows;
}

async function structure(
  pool: Pool,
): Promise<readonly { definition: string }[]> {
  const { rows } = await pool.query<{ definition: string }>(`
    WITH relations AS (
      SELECT c.* FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S')
    ), objects AS (
      SELECT jsonb_build_array('relation',relname,relkind,relrowsecurity,relforcerowsecurity,reloptions) AS definition
        FROM relations
      UNION ALL SELECT jsonb_build_array('column',r.relname,a.attnum,a.attname,format_type(a.atttypid,a.atttypmod),
        a.attnotnull,a.attidentity,a.attgenerated,pg_get_expr(d.adbin,d.adrelid))
        FROM relations r JOIN pg_attribute a ON a.attrelid=r.oid
        LEFT JOIN pg_attrdef d ON d.adrelid=r.oid AND d.adnum=a.attnum
        WHERE a.attnum>0 AND NOT a.attisdropped
      UNION ALL SELECT jsonb_build_array('constraint',r.relname,k.conname,k.convalidated,pg_get_constraintdef(k.oid))
        FROM relations r JOIN pg_constraint k ON k.conrelid=r.oid
      UNION ALL SELECT jsonb_build_array('index',r.relname,i.indisvalid,pg_get_indexdef(i.indexrelid))
        FROM relations r JOIN pg_index i ON i.indrelid=r.oid
      UNION ALL SELECT jsonb_build_array('view',relname,pg_get_viewdef(oid))
        FROM relations WHERE relkind IN ('v','m')
      UNION ALL SELECT jsonb_build_array('enum',t.typname,e.enumsortorder,e.enumlabel)
        FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid WHERE t.typnamespace='public'::regnamespace
    ) SELECT definition::text AS definition FROM objects ORDER BY definition::text`);

  return rows;
}

async function checkFreshInstall(upgraded: Pool, fresh: Pool): Promise<void> {
  const drift = canonicalSqlDrift(
    await readCanonicalSql(fresh),
    await readCanonicalSql(upgraded),
  );

  if (drift.length)
    log.error({ changed: drift }, "Upgrade changed SQL functions or triggers");
  expect(drift).toEqual([]);
  const actual = await structure(upgraded);
  const expected = await structure(fresh);
  const mismatch = actual.findIndex(
    (row, i) => row.definition !== expected[i]?.definition,
  );

  if (mismatch !== -1 || actual.length !== expected.length)
    log.error(
      { mismatch, actual: actual.length, expected: expected.length },
      "Upgraded database schema differs from fresh install",
    );
  expect(actual).toHaveLength(expected.length);
  expect(actual).toEqual(expected);
}

const ledger =
  "SELECT hash,created_at::text AS watermark FROM drizzle.__drizzle_migrations ORDER BY id";

async function verifyMigrationLedger(
  database: StartedPostgresTestDb,
): Promise<void> {
  const expected = readMainMigrationJournal().map(({ tag, when }) => ({
    hash: mainMigrationHash(tag),
    watermark: String(when),
  }));
  const first = await database.pool.query<{ hash: string; watermark: string }>(
    ledger,
  );

  const mismatch = first.rows.findIndex(
    (row, i) =>
      row.hash !== expected[i]?.hash ||
      row.watermark !== expected[i]?.watermark,
  );

  if (mismatch !== -1 || first.rows.length !== expected.length)
    log.error(
      { mismatch, actual: first.rows.length, expected: expected.length },
      "Migration ledger differs from journal",
    );
  expect(first.rows).toEqual(expected);
  await assertDatabaseNotAheadOfBinary(database.db);
  expect(await findPendingMigrations(database.db)).toEqual([]);
  log.info(
    { entries: first.rows.length, watermark: first.rows.at(-1)?.watermark },
    "Verified upgrade ledger",
  );

  const client = await database.pool.connect();

  try {
    await configureMigrationSession(client);
    await migrate(drizzle(client), { migrationsFolder: "./lib/db/migrations" });
    expect((await client.query(ledger)).rows).toEqual(first.rows);
  } finally {
    client.release();
  }
}

async function verifyPrivateWriterFloor(
  database: StartedPostgresTestDb,
  root: string,
  resources: AsyncDisposableStack,
): Promise<void> {
  const fixture = await conversationFixture(database, root);
  const stale = {
    code: "23514",
    constraint: "project_agent_conversation_writer_capability",
  };

  await expect(
    commitConversationWrite(database, async (client) => {
      await client.query(
        "SET LOCAL maister.project_agent_conversation_writer=''",
      );
      await writePair(client, fixture);
    }),
  ).rejects.toMatchObject(stale);
  await commitConversationWrite(database, (client) =>
    writePair(client, fixture),
  );

  // Prove the Web onConnect declaration independently of fixture setup.
  vi.stubEnv("DB_URL", database.databaseUrl);
  vi.stubEnv("MAISTER_DB_POOL_MAX", "2");
  const web = buildClient().$client;

  resources.defer(() => closePostgresPool(web));
  const first = await web.connect();

  try {
    const second = await web.connect();

    try {
      const increment =
        "UPDATE project_agent_conversations SET version=version+1 WHERE id=$1 RETURNING version::text";
      const params = [fixture.conversationId];

      expect((await first.query(increment, params)).rows).toEqual([
        { version: "2" },
      ]);
      expect((await second.query(increment, params)).rows).toEqual([
        { version: "3" },
      ]);
      await second.query("SET maister.project_agent_conversation_writer='v0'");
      await expect(second.query(increment, params)).rejects.toMatchObject(
        stale,
      );
      await expect(
        second.query("UPDATE runs SET status='Running' WHERE id=$1", [
          fixture.runId,
        ]),
      ).rejects.toMatchObject(stale);
      await expect(
        second.query(
          "UPDATE project_agent_conversation_turns SET stop_requested_at=now(),stop_reason='cancelled' WHERE run_id=$1",
          [fixture.runId],
        ),
      ).rejects.toMatchObject(stale);
      await configureMigrationSession(second);
      expect((await second.query(increment, params)).rows).toEqual([
        { version: "4" },
      ]);
    } finally {
      second.release();
    }
  } finally {
    first.release();
  }
}

/** A single historical fixture is reused whenever the private conversation schema advances. */
export async function verifyProjectAgentConversationUpgrade(
  input: UpgradeCase,
): Promise<void> {
  await withSelectedHostCase(
    "agent_history_fresh",
    async ({ database: fresh, root, resources }) => {
      const database = await startMainPostgresTestDbUpTo(
        { databaseName: "agent_work_history_upgrade" },
        input.cutoff,
      );

      resources.defer(() => database.stop());
      const { db, pool } = database;

      await seedProjectRow(db, {
        id: projectId,
        taskKey: "HIST",
        nextTaskNumber: 10,
      });
      const owner = await seedActiveUser(db);
      const observer = await seedActiveUser(db, { role: "admin" });

      await addProjectMember(db, { projectId, userId: owner, role: "member" });

      const client = await pool.connect();

      try {
        await input.seedLegacyAssignments(client);
        expect(
          (
            await client.query(
              "SELECT id FROM task_activity WHERE project_id='history'",
            )
          ).rows,
        ).toHaveLength(4);
        await seedHistoricalWork(client, owner);
        await client.query("SET maister.scratch_input_delivery_writer='v1'");
      } finally {
        client.release();
      }
      const scratch = await seedRun(db, {
        projectId,
        id: "old-scratch",
        runKind: "scratch",
        createdByUserId: owner,
      });

      await pool.query(
        `INSERT INTO scratch_runs(run_id,project_id,initial_prompt,base_branch,base_commit,created_by_user_id,visibility)
      VALUES ($1,'history','Private question','main','abc1234',$2,'private')`,
        [scratch, owner],
      );
      const before = await retainedRows(pool);

      await upgradeMainTestDb(database, input.cutoff);
      await verifyMigrationLedger(database);
      await checkFreshInstall(pool, fresh.pool);
      expect(await retainedRows(pool)).toEqual(before);
      expect(
        (
          await pool.query(
            "SELECT id FROM task_activity WHERE agent_target_witness IS NOT NULL",
          )
        ).rows,
      ).toEqual([]);
      expect(
        (
          await pool.query(
            "SELECT id FROM runs WHERE agent_conversation_id IS NOT NULL",
          )
        ).rows,
      ).toEqual([]);
      expect(
        (await pool.query("SELECT id FROM project_agent_conversations")).rows,
      ).toEqual([]);
      expect(
        (
          await pool.query(
            "SELECT run_id FROM project_agent_conversation_turns",
          )
        ).rows,
      ).toEqual([]);
      expect(
        (
          await pool.query(
            "SELECT turn_run_id FROM project_agent_conversation_change_receipts",
          )
        ).rows,
      ).toEqual([]);
      await assertScratchRunVisibleForActor(db, scratch, owner);
      await expect(
        assertScratchRunVisibleForActor(db, scratch, observer),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "run_unavailable" },
      });

      const legacy = await pool.connect();

      try {
        await legacy.query(
          "RESET maister.project_agent_work_history_writer; RESET maister.project_agent_conversation_writer",
        );
        await input.clearLegacyAssignment(legacy);
      } finally {
        legacy.release();
      }
      await verifyPrivateWriterFloor(database, root, resources);
    },
  );
}
