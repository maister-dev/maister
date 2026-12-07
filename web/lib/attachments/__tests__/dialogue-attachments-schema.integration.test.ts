import { randomUUID } from "node:crypto";

import { expect, it } from "vitest";

import { pgErrorOf } from "@/lib/db/pg-error";
import { seedProject, seedRun } from "@/test-support/execution-host-seed";
import { seedActiveUser } from "@/test-support/librarian-seed";
import { upgradeMainTestDb } from "@/test-support/migration-upgrade";
import { startMainPostgresTestDbUpTo } from "@/test-support/pg-container";

const VALID_SHA = "a".repeat(64);
const SAMPLE_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

async function expectCheckViolation(query: Promise<unknown>, label: string): Promise<void> {
  try {
    await query;
    throw new Error(`Expected PG 23514 check violation for ${label}, but query succeeded`);
  } catch (error) {
    const pgErr = pgErrorOf(error);
    expect(pgErr?.code, `constraint check for ${label}`).toBe("23514");
  }
}

it("IT-CLIP-07 enforces dialogue_attachments XOR/bounds/cascade constraints and preserves populated rows across 0487 upgrade", async () => {
  const predecessor = "0486_stage_d_terminal_launch_settlement";
  const database = await startMainPostgresTestDbUpTo(
    { databaseName: "dialogue_attachments_schema" },
    predecessor,
  );

  try {
    const { pool, db } = database;
    await pool.query(
      `ALTER DATABASE "dialogue_attachments_schema" SET maister.task_launch_writer = 'v3'`,
    );
    await pool.query(
      `SET maister.task_launch_writer = 'v3'; SET maister.agent_preparation_writer = 'v2'`,
    );
    const projectId = await seedProject(db);
    const userId = await seedActiveUser(db);
    const runId = await seedRun(db, { projectId, createdByUserId: userId });

    // Seed pre-upgrade rows in librarian_messages and space_discussion_messages
    const convId = randomUUID();
    const segId = randomUUID();
    const preLibMsgId = randomUUID();
    await pool.query(
      `INSERT INTO librarian_conversations (id, user_id, current_segment_id, last_seq)
       VALUES ($1, $2, $3, 1)`,
      [convId, userId, segId],
    );
    await pool.query(
      `INSERT INTO librarian_segments (id, conversation_id, ordinal, started_at)
       VALUES ($1, $2, 1, now())`,
      [segId, convId],
    );
    await pool.query(
      `INSERT INTO librarian_messages (id, conversation_id, segment_id, seq, author_kind, body)
       VALUES ($1, $2, $3, 1, 'owner', 'Pre-upgrade librarian question')`,
      [preLibMsgId, convId, segId],
    );

    const discId = randomUUID();
    const preSpaceMsgId = randomUUID();
    await pool.query(
      `INSERT INTO space_discussions (id, scope_kind, project_id, title, created_by_user_id)
       VALUES ($1, 'project', $2, 'Pre-upgrade discussion', $3)`,
      [discId, projectId, userId],
    );
    await pool.query(
      `INSERT INTO space_discussion_messages (id, discussion_id, seq, role, author_user_id, scope_generation, context_epoch, body)
       VALUES ($1, $2, 1, 'user', $3, 1, 1, 'Pre-upgrade space message')`,
      [preSpaceMsgId, discId, userId],
    );

    // Upgrade to 0487_dialogue_attachments
    await upgradeMainTestDb(database, predecessor);

    // 1. Pre-upgrade rows remain intact with clean defaults
    const { rows: libRows } = await pool.query(
      `SELECT body, attachment_digest FROM librarian_messages WHERE id = $1`,
      [preLibMsgId],
    );
    expect(libRows).toEqual([
      { body: "Pre-upgrade librarian question", attachment_digest: null },
    ]);

    const { rows: spaceRows } = await pool.query(
      `SELECT body, has_attachments, attachment_digest FROM space_discussion_messages WHERE id = $1`,
      [preSpaceMsgId],
    );
    expect(spaceRows).toEqual([
      {
        body: "Pre-upgrade space message",
        has_attachments: false,
        attachment_digest: null,
      },
    ]);

    // 2. space_discussion_messages_shape_check: empty body requires has_attachments = true
    await expectCheckViolation(
      pool.query(
        `INSERT INTO space_discussion_messages (id, discussion_id, seq, role, author_user_id, scope_generation, context_epoch, body, has_attachments)
         VALUES ($1, $2, 2, 'user', $3, 1, 1, '', false)`,
        [randomUUID(), discId, userId],
      ),
      "empty space message body with has_attachments=false",
    );

    const emptySpaceMsgId = randomUUID();
    await pool.query(
      `INSERT INTO space_discussion_messages (id, discussion_id, seq, role, author_user_id, scope_generation, context_epoch, body, has_attachments, attachment_digest)
       VALUES ($1, $2, 2, 'user', $3, 1, 1, '', true, $4)`,
      [emptySpaceMsgId, discId, userId, VALID_SHA],
    );

    // Seed remaining two parent owners: specialist_input_revisions and gate_chat_messages
    const assignmentId = randomUUID();
    const actor = { kind: "user", id: userId, runId: null, attemptId: null };
    const responsible = { kind: "agent", id: "agent-1", runId: null, attemptId: null };
    const objectiveInput = {
      objective: "Inspect screenshot",
      expectedOutcome: "Report visual issues",
      input: "",
      targetIds: [],
      inputRefs: [],
      constraints: [],
      expectedResult: {},
      verification: [],
    };
    const standingDefinition = {
      schemaVersion: 1,
      definition: {},
      agentId: "agent-1",
      packageInstallId: "pkg-1",
      packageRevision: "rev-1",
      definitionSha256: VALID_SHA,
    };
    const authoritySnapshot = {
      schemaVersion: 1,
      actor,
      witnesses: [],
      executionPolicy: {},
    };
    const txClient = await pool.connect();
    try {
      await txClient.query("BEGIN");
      await txClient.query(
        `INSERT INTO specialist_assignments (id, project_id, specialist_binding_id, requester, responsible, origin, destination)
         VALUES ($1, $2, 'binding-1', $3::jsonb, $4::jsonb, '{"kind":"manual"}'::jsonb, '{"kind":"assignment"}'::jsonb)`,
        [assignmentId, projectId, JSON.stringify(actor), JSON.stringify(responsible)],
      );
      await txClient.query(
        `INSERT INTO specialist_input_revisions
          (assignment_id, revision, schema_version, objective_input, standing_definition, authority_snapshot, source_restrictions, actor, digest)
         VALUES ($1, 1, 1, $2::jsonb, $3::jsonb, $4::jsonb, '[]'::jsonb, $5::jsonb, $6),
                ($1, 2, 1, $2::jsonb, $3::jsonb, $4::jsonb, '[]'::jsonb, $5::jsonb, $6)`,
        [
          assignmentId,
          JSON.stringify(objectiveInput),
          JSON.stringify(standingDefinition),
          JSON.stringify(authoritySnapshot),
          JSON.stringify(actor),
          VALID_SHA,
        ],
      );
      await txClient.query("COMMIT");
    } catch (err) {
      await txClient.query("ROLLBACK");
      throw err;
    } finally {
      txClient.release();
    }

    const hitlRequestId = randomUUID();
    const gateMsgId = randomUUID();
    await pool.query(
      `INSERT INTO hitl_requests (id, run_id, step_id, kind, prompt, schema)
       VALUES ($1, $2, 'review', 'human', 'Confirm visual fix?', '{"schemaVersion":1,"fields":[]}')`,
      [hitlRequestId, runId],
    );
    await pool.query(
      `INSERT INTO gate_chat_messages (id, run_id, hitl_request_id, node_id, gate_attempt, role, author_user_id, author_label, body, seq)
       VALUES ($1, $2, $3, 'review', 1, 'user', $4, 'Reviewer', '', 1)`,
      [gateMsgId, runId, hitlRequestId, userId],
    );

    // 3. XOR check violations
    await expectCheckViolation(
      pool.query(
        `INSERT INTO dialogue_attachments
          (id, owner_kind, librarian_message_id, gate_chat_message_id, ordinal, file_name, verified_media_type, byte_size, sha256, width, height, content_bytes, created_by_user_id)
         VALUES ($1, 'librarian_message', $2, $3, 0, 'shot.png', 'image/png', 8, $4, 16, 16, $5, $6)`,
        [randomUUID(), preLibMsgId, gateMsgId, VALID_SHA, SAMPLE_BYTES, userId],
      ),
      "two owners populated",
    );

    await expectCheckViolation(
      pool.query(
        `INSERT INTO dialogue_attachments
          (id, owner_kind, gate_chat_message_id, ordinal, file_name, verified_media_type, byte_size, sha256, width, height, content_bytes, created_by_user_id)
         VALUES ($1, 'librarian_message', $2, 0, 'shot.png', 'image/png', 8, $3, 16, 16, $4, $5)`,
        [randomUUID(), gateMsgId, VALID_SHA, SAMPLE_BYTES, userId],
      ),
      "mismatched owner_kind",
    );

    // 4. Media bounds check violations
    const boundsCases: Array<{ label: string; ordinal: number; mediaType: string; byteSize: number; width: number }> = [
      { label: "byte_size=0", ordinal: 0, mediaType: "image/png", byteSize: 0, width: 16 },
      { label: "byte_size>8MiB", ordinal: 0, mediaType: "image/png", byteSize: 8_388_609, width: 16 },
      { label: "verified_media_type=image/webp", ordinal: 0, mediaType: "image/webp", byteSize: 8, width: 16 },
      { label: "width>4096", ordinal: 0, mediaType: "image/png", byteSize: 8, width: 4097 },
      { label: "ordinal=6", ordinal: 6, mediaType: "image/png", byteSize: 8, width: 16 },
    ];
    for (const c of boundsCases) {
      await expectCheckViolation(
        pool.query(
          `INSERT INTO dialogue_attachments
            (id, owner_kind, librarian_message_id, ordinal, file_name, verified_media_type, byte_size, sha256, width, height, content_bytes, created_by_user_id)
           VALUES ($1, 'librarian_message', $2, $3, 'shot.png', $4, $5, $6, $7, 16, $8, $9)`,
          [randomUUID(), preLibMsgId, c.ordinal, c.mediaType, c.byteSize, VALID_SHA, c.width, SAMPLE_BYTES, userId],
        ),
        c.label,
      );
    }

    // 5. Valid inserts + ON DELETE CASCADE across all 4 parent tables
    const libAttId = randomUUID();
    const spaceAttId = randomUUID();
    const specAttId = randomUUID();
    const gateAttId = randomUUID();

    await pool.query(
      `INSERT INTO dialogue_attachments
        (id, owner_kind, librarian_message_id, ordinal, file_name, verified_media_type, byte_size, sha256, width, height, content_bytes, created_by_user_id)
       VALUES ($1, 'librarian_message', $2, 0, 'lib.png', 'image/png', 8, $3, 16, 16, $4, $5)`,
      [libAttId, preLibMsgId, VALID_SHA, SAMPLE_BYTES, userId],
    );
    await pool.query(
      `INSERT INTO dialogue_attachments
        (id, owner_kind, space_discussion_id, space_message_id, ordinal, file_name, verified_media_type, byte_size, sha256, width, height, content_bytes, created_by_user_id)
       VALUES ($1, 'space_message', $2, $3, 0, 'space.png', 'image/png', 8, $4, 16, 16, $5, $6)`,
      [spaceAttId, discId, emptySpaceMsgId, VALID_SHA, SAMPLE_BYTES, userId],
    );
    await pool.query(
      `INSERT INTO dialogue_attachments
        (id, owner_kind, specialist_assignment_id, specialist_input_revision, ordinal, file_name, verified_media_type, byte_size, sha256, width, height, content_bytes, created_by_user_id)
       VALUES ($1, 'specialist_input', $2, 2, 0, 'spec.jpg', 'image/jpeg', 8, $3, 16, 16, $4, $5)`,
      [specAttId, assignmentId, VALID_SHA, SAMPLE_BYTES, userId],
    );
    await pool.query(
      `INSERT INTO dialogue_attachments
        (id, owner_kind, gate_chat_message_id, ordinal, file_name, verified_media_type, byte_size, sha256, width, height, content_bytes, created_by_user_id)
       VALUES ($1, 'gate_chat_message', $2, 0, 'gate.png', 'image/png', 8, $3, 16, 16, $4, $5)`,
      [gateAttId, gateMsgId, VALID_SHA, SAMPLE_BYTES, userId],
    );

    const { rows: beforeDel } = await pool.query(`SELECT count(*)::int AS c FROM dialogue_attachments`);
    expect(beforeDel).toEqual([{ c: 4 }]);

    await pool.query(`DELETE FROM librarian_messages WHERE id = $1`, [preLibMsgId]);
    await pool.query(`DELETE FROM space_discussion_messages WHERE id = $1`, [emptySpaceMsgId]);
    await pool.query(`DELETE FROM gate_chat_messages WHERE id = $1`, [gateMsgId]);

    // librarian_messages, space_discussion_messages, and gate_chat_messages cascade-deleted;
    // specialist_input_revisions is immutable by trigger, so verify its FK confdeltype='c' (CASCADE) directly.
    const { rows: afterDel } = await pool.query(
      `SELECT id, owner_kind FROM dialogue_attachments`,
    );
    expect(afterDel).toEqual([{ id: specAttId, owner_kind: "specialist_input" }]);

    const { rows: fkRows } = await pool.query(
      `SELECT conname, confdeltype FROM pg_constraint
       WHERE conname = 'dialogue_attachments_specialist_input_fk'`,
    );
    expect(fkRows).toEqual([
      { conname: "dialogue_attachments_specialist_input_fk", confdeltype: "c" },
    ]);
  } finally {
    await database.stop();
  }
}, 180_000);
