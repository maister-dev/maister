import type { PoolClient } from "pg";

import { migrate } from "drizzle-orm/node-postgres/migrator";
import { expect, it } from "vitest";

import { declareWriterCapability } from "@/lib/db/writer-capability";
import { seedProjectRow } from "@/test-support/execution-host-seed";
import { upgradeMainTestDb } from "@/test-support/migration-upgrade";
import { startMainPostgresTestDbUpTo } from "@/test-support/pg-container";

const cutoff = "0561_agent_delivery_policy_and_restrictions";

async function seedLegacyAssignments(client: PoolClient): Promise<void> {
  await client.query(`
    SET maister.direct_task_assignment_writer = 'v1';
    SET maister.task_launch_writer = 'v3';
    INSERT INTO agents(id,package_name,version_label,origin,name,description,kind,mode,workspace,risk_tier,triggers,source_path)
      SELECT 'team:' || name,'team','1.0.0','git',name,'Developer','code_delivery',
             'session','worktree','standard','["manual"]'::jsonb,'/unused/' || name || '.md'
      FROM (VALUES ('first'),('second')) AS names(name);
    INSERT INTO agent_project_links(id,project_id,agent_id,enabled,task_participation)
      VALUES ('link-a','history','team:first',true,'manual'),
             ('link-b','history','team:second',true,'manual');
    INSERT INTO tasks(id,project_id,number,title,prompt,assigned_agent_link_id,target_revision,target_source)
      VALUES ('retained','history',1,'Assigned','Review','link-a',1,'explicit'),
             ('detached','history',2,'Reassigned','Review','link-a',1,'explicit');
    INSERT INTO task_activity(id,project_id,task_id,actor_type,event_kind,payload)
      SELECT 'assign-' || id, project_id, id, 'system', 'execution_target_changed',
        '{"previousTarget":{"kind":"unassigned"},"nextTarget":{"kind":"agent","attachmentId":"link-a"},
          "previousTargetRevision":0,"nextTargetRevision":1,"targetSource":"explicit","viaLegacyFlowId":false}'::jsonb
      FROM tasks WHERE project_id='history';
    UPDATE tasks SET assigned_agent_link_id='link-b',target_revision=2,revision=revision+1
      WHERE id='detached';
    INSERT INTO task_activity(id,project_id,task_id,actor_type,event_kind,payload)
      VALUES ('reassign','history','detached','system','execution_target_changed',
        '{"previousTarget":{"kind":"agent","attachmentId":"link-a"},"nextTarget":{"kind":"agent","attachmentId":"link-b"},
          "previousTargetRevision":1,"nextTargetRevision":2,"targetSource":"explicit","viaLegacyFlowId":false}');
    UPDATE tasks SET assigned_agent_link_id=NULL,target_revision=3,revision=revision+1
      WHERE id='detached';
    INSERT INTO task_activity(id,project_id,task_id,actor_type,event_kind,payload)
      VALUES ('detach','history','detached','system','execution_target_changed',
        '{"previousTarget":{"kind":"agent","attachmentId":"link-b"},"nextTarget":{"kind":"unassigned"},
          "previousTargetRevision":2,"nextTargetRevision":3,"reason":"agent_detached"}');
    DELETE FROM agent_project_links WHERE id='link-b';
  `);
}

async function clearLegacyAssignment(client: PoolClient): Promise<void> {
  const change = `UPDATE tasks SET assigned_agent_link_id=NULL,target_revision=2,revision=revision+1
    WHERE id='retained' AND assigned_agent_link_id='link-a' AND target_revision=1`;
  const event = `INSERT INTO task_activity(id,project_id,task_id,actor_type,event_kind,payload,agent_target_witness)
    VALUES ('clear','history','retained','system','execution_target_changed',
      '{"previousTarget":{"kind":"agent","attachmentId":"link-a"},"nextTarget":{"kind":"unassigned"},
        "previousTargetRevision":1,"nextTargetRevision":2,"targetSource":"explicit","viaLegacyFlowId":false}', $1::jsonb)`;
  const witness = {
    version: 1,
    previous: { agentId: "team:first", linkId: "link-a" },
    next: null,
    previousTargetRevision: 1,
    nextTargetRevision: 2,
  };
  const oldWriter = {
    code: "23514",
    constraint: "project_agent_work_history_writer_capability",
  };

  await expect(
    client.query(
      `INSERT INTO tasks(id,project_id,number,title,prompt,assigned_agent_link_id,target_revision,target_source)
      VALUES ('stale','history',3,'Stale launch','Review','link-a',1,'explicit')`,
    ),
  ).rejects.toMatchObject(oldWriter);
  await expect(client.query(change)).rejects.toMatchObject(oldWriter);
  await declareWriterCapability(client);
  await expect(
    client.query(`INSERT INTO task_activity(id,task_id,project_id,actor_type,event_kind,payload,agent_target_witness)
      SELECT 'forged',task_id,project_id,actor_type,event_kind,payload,
        '{"version":1,"previous":null,"next":{"agentId":"team:first","linkId":"link-a"},
          "previousTargetRevision":0,"nextTargetRevision":1}'::jsonb
      FROM task_activity WHERE id='assign-retained'`),
  ).rejects.toMatchObject({
    code: "23514",
    constraint: "task_agent_target_witness_binding",
  });
  await expect(
    client.query(
      "UPDATE agent_project_links SET agent_id='team:second' WHERE id='link-a'",
    ),
  ).rejects.toMatchObject({
    code: "23514",
    constraint: "task_agent_target_witness_binding",
  });
  await client.query("BEGIN");
  try {
    expect((await client.query(change)).rowCount).toBe(1);
    await client.query("SAVEPOINT before_event");
    await client.query(
      "SET LOCAL maister.project_agent_work_history_writer = ''",
    );
    await expect(client.query(event, [witness])).rejects.toMatchObject(
      oldWriter,
    );
    await client.query("ROLLBACK TO SAVEPOINT before_event");
    await expect(client.query(event, [null])).rejects.toMatchObject({
      code: "23514",
      constraint: "task_agent_target_witness_required",
    });
    await client.query("ROLLBACK TO SAVEPOINT before_event");
    await client.query(event, [witness]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }

  expect(
    (
      await client.query(
        "SELECT agent_target_witness FROM task_activity WHERE id='clear'",
      )
    ).rows,
  ).toEqual([{ agent_target_witness: witness }]);
}

it("upgrades unwitnessed assignments and detachments without reconstructing history and fences stale writers", async () => {
  const database = await startMainPostgresTestDbUpTo(
    { databaseName: "agent_work_history_upgrade" },
    cutoff,
  );

  try {
    await seedProjectRow(database.db, {
      id: "history",
      taskKey: "HIST",
      nextTaskNumber: 3,
    });
    const client = await database.pool.connect();

    try {
      await seedLegacyAssignments(client);
      const history = `SELECT id,project_id,task_id,actor_type,actor_id,event_kind,payload,created_at::text
        FROM task_activity WHERE project_id='history' ORDER BY id`;
      const before = (await client.query(history)).rows;

      expect(before).toHaveLength(4);
      await upgradeMainTestDb(database, cutoff);
      const ledger =
        "SELECT id,hash,created_at FROM drizzle.__drizzle_migrations ORDER BY id";
      const firstPass = (await client.query(ledger)).rows;

      await migrate(database.db, { migrationsFolder: "./lib/db/migrations" });
      expect((await client.query(ledger)).rows).toEqual(firstPass);
      expect((await client.query(history)).rows).toEqual(before);
      expect(
        (
          await client.query(
            "SELECT id FROM task_activity WHERE project_id='history' AND agent_target_witness IS NOT NULL",
          )
        ).rows,
      ).toEqual([]);
      await clearLegacyAssignment(client);
    } finally {
      client.release();
    }
  } finally {
    await database.stop();
  }
}, 180_000);
