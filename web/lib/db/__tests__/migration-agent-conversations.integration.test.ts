import type { PoolClient } from "pg";

import { randomUUID } from "node:crypto";

import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vitest";

import { insertPrivateTurn } from "@/lib/agent-conversations/store";
import { resolveEffectiveAgentDefinition } from "@/lib/agents/effective";
import { captureProjectAgentProfile } from "@/lib/agents/project-instance-profile";
import * as schema from "@/lib/db/schema";
import { declareWriterCapability } from "@/lib/db/writer-capability";
import { mintAssignment } from "@/lib/execution-host/assignments";
import { insertAssignedTaskInTransaction } from "@/test-support/assigned-task";
import {
  seedLocalHost,
  seedProjectRow,
} from "@/test-support/execution-host-seed";
import { upgradeMainTestDb } from "@/test-support/migration-upgrade";
import { startMainPostgresTestDbUpTo } from "@/test-support/pg-container";
import {
  commitConversationWrite,
  conversationFixture,
  writePair,
} from "@/test-support/project-agent-conversation";
import { verifyConversationRetirement } from "./project-agent-conversation-retirement";
import { verifyProjectAgentConversationUpgrade } from "./project-agent-conversation-upgrade";
import { withSelectedHostCase } from "@/test-support/selected-host-case";

const cutoff = "0571_recover_retained_primary_flow";

it("upgrades a populated 0578 private turn and fences non-create commands without blocking the current writer", async () => {
  const baseline = "0578_private_agent_change_receipts_immutable";

  await withSelectedHostCase(
    "conversation_command_upgrade",
    async ({ database, root }) => {
      const fixture = await conversationFixture(database, root);
      const { runId, sessionId } = fixture;
      const { db, pool } = database;
      const host = await seedLocalHost(db);

      await commitConversationWrite(database, (client) =>
        writePair(client, fixture),
      );
      const assignment = await db.transaction((tx) =>
        mintAssignment(tx, { runId, hostId: host.id, reason: "launch" }),
      );
      await upgradeMainTestDb(database, baseline);

      const insert = (client: PoolClient) =>
        client.query(
          `INSERT INTO execution_commands
            (id,run_id,execution_assignment_id,execution_host_id,assignment_epoch,kind,target_session_id,max_attempts)
          VALUES ($1,$2,$3,$4,$5,'session.delete',$6,3)`,
          [
            randomUUID(),
            runId,
            assignment.id,
            host.id,
            assignment.epoch,
            sessionId,
          ],
        );

      await expect(
        commitConversationWrite(database, async (client) => {
          await client.query(
            "SET LOCAL maister.project_agent_conversation_writer='v0'",
          );
          await insert(client);
        }),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "project_agent_conversation_writer_capability",
      });
      await commitConversationWrite(database, insert);
      expect(
        (
          await pool.query(
            `SELECT c.kind, t.conversation_id FROM execution_commands c
           JOIN project_agent_conversation_turns t ON t.run_id=c.run_id WHERE c.run_id=$1`,
            [runId],
          )
        ).rows,
      ).toEqual([
        { kind: "session.delete", conversation_id: fixture.conversationId },
      ]);
      const indexes = await pool.query<{ indexname: string; indexdef: string }>(
        `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname='public'
         AND indexname IN ('agent_conversation_list_idx', 'agent_turn_deadline_idx',
           'agent_memory_promotion_proposal_idx', 'agent_memory_proposal_applied_operation_idx')`,
      );
      expect(
        Object.fromEntries(
          indexes.rows.map((row) => [row.indexname, row.indexdef]),
        ),
      ).toEqual({
        agent_conversation_list_idx: expect.stringContaining(
          "(owner_user_id, project_id, source_agent_id, updated_at DESC NULLS LAST, id DESC NULLS LAST)",
        ),
        agent_turn_deadline_idx: expect.stringContaining(
          "(run_id) WHERE (released_at IS NULL)",
        ),
        agent_memory_promotion_proposal_idx:
          expect.stringContaining("(proposal_id)"),
        agent_memory_proposal_applied_operation_idx: expect.stringContaining(
          "(vault_id, applied_operation_id) WHERE (applied_operation_id IS NOT NULL)",
        ),
      });
    },
    (options) => startMainPostgresTestDbUpTo(options, baseline),
  );
}, 120_000);

it("upgrades a populated 0579 database to 0580, allows pg_restore-order project cascades, fences private command UPDATE/DELETE, and blocks unwitnessed target-change deletes", async () => {
  const baseline = "0579_private_agent_conversation_guards";

  await withSelectedHostCase(
    "guard_hardening_0580_upgrade",
    async ({ database, root }) => {
      const fixture = await conversationFixture(database, root);
      const { runId, sessionId } = fixture;
      const { db, pool } = database;
      const host = await seedLocalHost(db);
      const commandId = randomUUID();
      const liveTaskId = randomUUID();
      const unwitnessedActivityId = randomUUID();
      const commentActivityId = randomUUID();
      const cascadeProjectId = randomUUID();
      const cascadeLinkId = randomUUID();
      const cascadeTaskId = randomUUID();
      const cascadeUnwitnessedActivityId = randomUUID();

      await commitConversationWrite(database, (client) =>
        writePair(client, fixture),
      );
      const assignment = await db.transaction((tx) =>
        mintAssignment(tx, { runId, hostId: host.id, reason: "launch" }),
      );
      await commitConversationWrite(database, (client) =>
        client.query(
          `INSERT INTO execution_commands
            (id,run_id,execution_assignment_id,execution_host_id,assignment_epoch,kind,target_session_id,max_attempts)
          VALUES ($1,$2,$3,$4,$5,'session.delete',$6,3)`,
          [
            commandId,
            runId,
            assignment.id,
            host.id,
            assignment.epoch,
            sessionId,
          ],
        ),
      );
      await commitConversationWrite(database, async (client) => {
        await client.query(
          `INSERT INTO tasks (id, project_id, number, title, prompt, target_revision, target_source)
           VALUES ($1, $2, 10, 'Live Task', 'Retain unwitnessed target evidence', 1, 'explicit')`,
          [liveTaskId, fixture.projectId],
        );
        await client.query(
          `INSERT INTO task_activity (id, project_id, task_id, actor_type, event_kind, payload)
           VALUES
             ($1, $2, $3, 'system', 'execution_target_changed',
              '{"previousTarget":{"kind":"unassigned"},"nextTarget":{"kind":"unassigned"},"previousTargetRevision":0,"nextTargetRevision":1}'::jsonb),
             ($4, $2, $3, 'system', 'comment_added', '{}'::jsonb)`,
          [unwitnessedActivityId, fixture.projectId, liveTaskId, commentActivityId],
        );
      });
      await seedProjectRow(db, { id: cascadeProjectId, taskKey: "CASC" });
      await db.transaction(async (tx) => {
        await tx.insert(schema.agentProjectLinks).values({
          id: cascadeLinkId,
          projectId: cascadeProjectId,
          agentId: fixture.agentId,
          enabled: true,
          taskParticipation: "manual",
        });
        await insertAssignedTaskInTransaction(tx, {
          id: cascadeTaskId,
          projectId: cascadeProjectId,
          number: 1,
          title: "Cascade Task",
          prompt: "Delete via project cascade",
          assignedAgentLinkId: cascadeLinkId,
          targetRevision: 1,
          targetSource: "explicit",
        });
        await tx.insert(schema.taskActivity).values({
          id: cascadeUnwitnessedActivityId,
          projectId: cascadeProjectId,
          taskId: cascadeTaskId,
          actorType: "system",
          actorId: null,
          eventKind: "execution_target_changed",
          payload: {
            previousTarget: { kind: "unassigned" },
            nextTarget: { kind: "unassigned" },
            previousTargetRevision: 0,
            nextTargetRevision: 1,
          },
          agentTargetWitness: null,
        });
      });

      await upgradeMainTestDb(database, baseline);

      // 1. Verify 0580 partial indexes exist with expected key order and predicates.
      const indexes = await pool.query<{ indexname: string; indexdef: string }>(
        `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname='public'
         AND indexname IN ('task_activity_unwitnessed_target_change_idx', 'runs_project_pending_idx')`,
      );
      expect(
        Object.fromEntries(
          indexes.rows.map((row) => [row.indexname, row.indexdef]),
        ),
      ).toEqual({
        task_activity_unwitnessed_target_change_idx: expect.stringContaining(
          "(project_id, task_id, created_at DESC NULLS LAST, id DESC NULLS LAST) WHERE ((event_kind = 'execution_target_changed'::text) AND (agent_target_witness IS NULL))",
        ),
        runs_project_pending_idx: expect.stringContaining(
          "(run_kind, project_id, launched_at, id) WHERE ((status = 'Pending'::text) AND (project_id IS NOT NULL))",
        ),
      });

      // 2. Pre-0573 writers cannot UPDATE or DELETE private execution_commands.
      await expect(
        commitConversationWrite(database, async (client) => {
          await client.query(
            "SET LOCAL maister.project_agent_conversation_writer='v0'",
          );
          await client.query(
            `UPDATE execution_commands SET state='failed', completed_at=now(), updated_at=now() WHERE id=$1`,
            [commandId],
          );
        }),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "project_agent_conversation_writer_capability",
      });
      await expect(
        commitConversationWrite(database, async (client) => {
          await client.query(
            "SET LOCAL maister.project_agent_conversation_writer='v0'",
          );
          await client.query(`DELETE FROM execution_commands WHERE id=$1`, [
            commandId,
          ]);
        }),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "project_agent_conversation_writer_capability",
      });
      // Positive control: current writer can update and delete the non-create private command.
      await commitConversationWrite(database, async (client) => {
        const updated = await client.query(
          `UPDATE execution_commands SET state='failed', completed_at=now(), updated_at=now() WHERE id=$1`,
          [commandId],
        );
        expect(updated.rowCount).toBe(1);
        const deleted = await client.query(
          `DELETE FROM execution_commands WHERE id=$1`,
          [commandId],
        );
        expect(deleted.rowCount).toBe(1);
      });

      // 3. Unwitnessed execution_target_changed rows cannot be deleted on a live task,
      //    while unrelated unwitnessed activity rows remain deletable.
      await expect(
        commitConversationWrite(database, (client) =>
          client.query(`DELETE FROM task_activity WHERE id=$1`, [
            unwitnessedActivityId,
          ]),
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "task_agent_target_witness_immutable",
      });
      await commitConversationWrite(database, async (client) => {
        const deleted = await client.query(
          `DELETE FROM task_activity WHERE id=$1`,
          [commentActivityId],
        );
        expect(deleted.rowCount).toBe(1);
      });

      // 4. Stale writers cannot insert any row carrying agent_target_witness, even non-agent.
      await expect(
        commitConversationWrite(database, async (client) => {
          await client.query(
            "SET LOCAL maister.project_agent_work_history_writer=''",
          );
          await client.query(
            `INSERT INTO task_activity (id, project_id, task_id, actor_type, event_kind, payload, agent_target_witness)
             VALUES ($1, $2, $3, 'system', 'comment_added', '{}'::jsonb, '{"version":1}'::jsonb)`,
            [randomUUID(), fixture.projectId, liveTaskId],
          );
        }),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "project_agent_work_history_writer_capability",
      });

      // 5. Reproduce pg_restore alphabetical FK creation order so task_activity's
      //    ON DELETE CASCADE from projects fires BEFORE tasks' cascade, and prove
      //    DELETE FROM projects succeeds with both witnessed and unwitnessed rows.
      await pool.query(`
        ALTER TABLE public.task_activity
          DROP CONSTRAINT task_activity_project_id_projects_id_fk,
          ADD CONSTRAINT task_activity_project_id_projects_id_fk
            FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;
        ALTER TABLE public.tasks
          DROP CONSTRAINT tasks_project_id_projects_id_fk,
          ADD CONSTRAINT tasks_project_id_projects_id_fk
            FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;
      `);
      const cascadeOrder = await pool.query<{
        table_name: string;
        tgname: string;
      }>(`
        SELECT c.conrelid::regclass::text AS table_name, t.tgname
        FROM pg_trigger t
        JOIN pg_constraint c ON c.oid = t.tgconstraint
        WHERE t.tgrelid = 'public.projects'::regclass
          AND c.conname IN ('task_activity_project_id_projects_id_fk', 'tasks_project_id_projects_id_fk')
          AND (t.tgtype & 8) <> 0
        ORDER BY t.tgname ASC
      `);
      expect(cascadeOrder.rows.map((row) => row.table_name)).toEqual([
        "task_activity",
        "tasks",
      ]);

      await commitConversationWrite(database, (client) =>
        client.query(`DELETE FROM projects WHERE id=$1`, [cascadeProjectId]),
      );
      expect(
        (
          await pool.query(
            `SELECT id FROM projects WHERE id=$1
             UNION ALL SELECT id FROM tasks WHERE project_id=$1
             UNION ALL SELECT id FROM task_activity WHERE project_id=$1`,
            [cascadeProjectId],
          )
        ).rows,
      ).toEqual([]);
    },
    (options) => startMainPostgresTestDbUpTo(options, baseline),
  );
}, 120_000);

it("IT-PAC-01 commits only bound private pairs and a single immutable default session", async () => {
  await withSelectedHostCase(
    "private_agent_pair",
    async ({ database, root }) => {
      const fixture = await conversationFixture(database, root);
      const { runId, conversationId, userId } = fixture;
      const commit = (sql: string, id: string) =>
        commitConversationWrite(database, (client) => client.query(sql, [id]));

      // Prove the thread owner FK independently of runs.created_by_user_id SET NULL.
      await expect(
        commitConversationWrite(database, async (client) => {
          await client.query(
            `INSERT INTO project_agent_conversations
        (id,project_id,owner_user_id,source_agent_id,agent_link_id,creation_key,creation_digest)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [
              conversationId,
              fixture.projectId,
              userId,
              fixture.agentId,
              fixture.linkId,
              runId,
              "a".repeat(64),
            ],
          );
          await client.query("DELETE FROM users WHERE id=$1", [userId]);
        }),
      ).rejects.toMatchObject({
        code: "23503",
        constraint: "agent_conversation_owner_fk",
      });
      await commitConversationWrite(database, (client) =>
        writePair(client, fixture),
      );
      const foreignProject = await seedProjectRow(database.db, {
        id: "unrelated",
        taskKey: "UNCHANGED",
      });
      await expect(
        commitConversationWrite(database, (client) =>
          writePair(client, {
            ...fixture,
            projectId: "unrelated",
            conversationId: randomUUID(),
            runId: randomUUID(),
          }),
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "agent_conversation_attachment",
      });
      await expect(
        commitConversationWrite(database, async (client) => {
          await client.query(
            "SET LOCAL maister.direct_task_assignment_writer=''",
          );
          await client.query("UPDATE runs SET status='Running' WHERE id=$1", [
            runId,
          ]);
        }),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "direct_task_assignment_writer_required",
      });
      await expect(
        commitConversationWrite(database, async (client) => {
          await client.query(
            `INSERT INTO runs SELECT (jsonb_populate_record(NULL::runs,
        to_jsonb(r)||'{"id":"ordinary","agent_conversation_id":null}'::jsonb)).*
        FROM runs r WHERE r.id=$1`,
            [runId],
          );
          await client.query(
            "UPDATE runs SET agent_conversation_id=$1 WHERE id='ordinary'",
            [conversationId],
          );
        }),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "agent_run_marker_immutable",
      });
      const append = `INSERT INTO project_agent_conversation_turns
       (run_id,conversation_id,ordinal,request_key,request_digest,prior_turn_run_id,request_envelope,
        context_manifest,disposition,queue_deadline_at)
       SELECT 'next-turn',conversation_id,2,'next-turn',repeat('b',64),$2,
         request_envelope||'{"kind":"append"}'::jsonb,context_manifest,'queued',now()+interval '15 minutes'
       FROM project_agent_conversation_turns WHERE run_id=$1`;
      await expect(
        commitConversationWrite(database, (client) =>
          client.query(append, [runId, runId]),
        ),
      ).rejects.toMatchObject({
        code: "23505",
        constraint: "agent_turn_open_uq",
      });
      await expect(
        commitConversationWrite(database, (client) =>
          client.query(append, [runId, "next-turn"]),
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "agent_turn_append",
      });
      await expect(
        commitConversationWrite(database, async (client) => {
          await client.query(
            `WITH original AS (DELETE FROM run_sessions WHERE run_id=$1 RETURNING *)
        INSERT INTO run_sessions SELECT * FROM original`,
            [runId],
          );
        }),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "agent_session_immutable",
      });
      for (const change of [
        "DELETE FROM run_sessions WHERE run_id=$1",
        "UPDATE run_sessions SET session_name='other' WHERE run_id=$1",
        "UPDATE run_sessions SET runner_snapshot='{}' WHERE run_id=$1",
        "INSERT INTO run_sessions(id,run_id,session_name) VALUES('extra',$1,'extra')",
        "UPDATE runs SET agent_conversation_id=NULL WHERE id=$1",
        "UPDATE runs SET persistent=true WHERE id=$1",
        "UPDATE runs SET project_agent_profile='{}' WHERE id=$1",
        "UPDATE runs SET agent_config='{\"extra\":true}' WHERE id=$1",
        "UPDATE runs SET status='Review' WHERE id=$1",
        "UPDATE project_agent_conversation_turns SET request_key='new-request' WHERE run_id=$1",
      ]) {
        await expect(commit(change, runId), change).rejects.toMatchObject({
          code: "23514",
        });
      }
      for (const change of [
        "DELETE FROM project_agent_conversation_turns WHERE run_id=$1",
        "DELETE FROM runs WHERE id=$1",
      ]) {
        await expect(commit(change, runId), change).rejects.toMatchObject({
          code: "23503",
        });
      }
      await expect(
        commit(
          "UPDATE project_agent_conversations SET agent_link_id='other' WHERE id=$1",
          conversationId,
        ),
      ).rejects.toMatchObject({ code: "23514" });
      const { rows } = await database.pool.query(
        `SELECT s.session_name, t.ordinal, r.status FROM runs r JOIN run_sessions s ON s.run_id=r.id
        JOIN project_agent_conversation_turns t ON t.run_id=r.id WHERE r.id=$1`,
        [runId],
      );

      expect(rows).toEqual([
        { session_name: "default", ordinal: 1, status: "Pending" },
      ]);
      const db = drizzle(database.pool, { schema });
      const sibling = await db.transaction(async (tx) => {
        const definition = await resolveEffectiveAgentDefinition(fixture, tx);
        const profile = await captureProjectAgentProfile(tx, {
          projectId: fixture.projectId,
          agentId: fixture.agentId,
          packageName: definition.packageName,
          packageInstallId: definition.packageInstallId,
          definition: definition.parsed,
        });
        return insertPrivateTurn(tx, {
          ownerUserId: fixture.userId,
          projectId: fixture.projectId,
          sourceAgentId: fixture.agentId,
          agentLinkId: fixture.linkId,
          activity: fixture.snapshot,
          profile,
          configuration: null,
          resolution: {
            runnerId: fixture.runner.id,
            runnerSnapshot: fixture.runner,
            capabilityAgent: "codex",
            runnerResolutionTier: "platformDefault",
            isolationDecision: fixture.capture.slots[0],
          },
          receipt: { key: randomUUID(), digest: "d".repeat(64) },
          envelope: {
            version: 1,
            kind: "new",
            question: "What do you know?",
            scope: { kind: "general" },
            references: [],
          },
          manifest: { version: 1, sources: [], restrictions: [] },
        });
      });
      expect(
        (
          await database.pool.query(
            `SELECT r.status, t.disposition, t.ordinal,
        t.queue_deadline_at - t.created_at = interval '15 minutes' AS bounded
        FROM runs r JOIN project_agent_conversation_turns t ON t.run_id=r.id
        WHERE r.id=$1 AND r.agent_conversation_id=$2 AND r.task_id IS NULL`,
            [sibling.runId, sibling.conversationId],
          )
        ).rows,
      ).toEqual([
        { status: "Pending", disposition: "queued", ordinal: 1, bounded: true },
      ]);
      await verifyConversationRetirement(database, fixture);
      await commit("UPDATE runs SET status='Running' WHERE id=$1", runId);
      await commit(
        "UPDATE project_agent_conversation_turns SET disposition='running',exec_deadline_at=now()+interval '2 minutes' WHERE run_id=$1",
        runId,
      );
      await expect(
        commit(
          `UPDATE project_agent_conversation_turns SET disposition='answered',
      answer_payload='{"version":1}',settled_at=now() WHERE run_id=$1`,
          runId,
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "agent_turn_shape",
      });
      await commitConversationWrite(database, async (client) => {
        await client.query("UPDATE runs SET status='Done' WHERE id=$1", [
          runId,
        ]);
        await client.query(
          `UPDATE project_agent_conversation_turns SET disposition='answered',
        answer_payload='{"version":1,"facts":[],"rationale":[],"interpretations":[],"suggestions":[],
         "missingEvidence":["No previous decision retained"],"generalAdvice":null,"clarification":null}',
        settled_at=now() WHERE run_id=$1`,
          [runId],
        );
      });
      await expect(
        commit(
          'UPDATE project_agent_conversation_turns SET answer_payload=answer_payload||\'{"clarification":"Changed"}\'::jsonb WHERE run_id=$1',
          runId,
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "agent_turn_immutable",
      });
      await expect(
        commit(
          "UPDATE project_agent_conversations SET archived_at=now(),version=version+1 WHERE id=$1",
          conversationId,
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "agent_conversation_immutable",
      });
      await commit(
        "UPDATE project_agent_conversation_turns SET released_at=now() WHERE run_id=$1",
        runId,
      );
      await expect(
        commit(
          "UPDATE project_agent_conversation_turns SET released_at=NULL WHERE run_id=$1",
          runId,
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "agent_turn_immutable",
      });
      await commit("DELETE FROM agents WHERE id=$1", fixture.agentId);
      expect(
        (
          await database.pool.query(
            "SELECT agent_id,source_agent_id,agent_link_id FROM runs WHERE id=$1",
            [runId],
          )
        ).rows,
      ).toEqual([
        {
          agent_id: null,
          source_agent_id: fixture.agentId,
          agent_link_id: fixture.linkId,
        },
      ]);
      await commit("DELETE FROM projects WHERE id=$1", fixture.projectId);
      expect(
        (
          await database.pool.query(
            `SELECT id FROM runs WHERE id=$1
      UNION ALL SELECT run_id FROM project_agent_conversation_turns WHERE run_id=$1
      UNION ALL SELECT id FROM project_agent_conversations WHERE id=$2`,
            [runId, conversationId],
          )
        ).rows,
      ).toEqual([]);
      expect(
        (
          await database.pool.query("SELECT id FROM projects WHERE id=$1", [
            foreignProject.id,
          ])
        ).rowCount,
      ).toBe(1);
    },
  );
}, 180_000);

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

it("IT-EDGE-PAC-06 upgrades unwitnessed assignments and detachments without reconstructing history and fences stale writers", async () => {
  await verifyProjectAgentConversationUpgrade({
    cutoff,
    seedLegacyAssignments,
    clearLegacyAssignment,
  });
}, 180_000);
