import type { Db } from "@/lib/execution-host/db";

import { createHash, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";

import { sql, TransactionRollbackError } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client } from "pg";
import { expect, it } from "vitest";

import { addProjectMember } from "@/test-support/librarian-seed";
import { createMigrationRootBefore } from "@/lib/db/m43-cutover-migration-root";
import { pgErrorOf } from "@/lib/db/pg-error";
import {
  declareStageDHostRegistryWriter,
  declareStageDPlacementWriter,
} from "@/lib/db/stage-d-writer-capability";
import {
  AGENT_PREPARATION_WRITER_CAPABILITY,
  declareWriterCapability,
  EXECUTION_AB_WRITER_CAPABILITY,
  TASK_LAUNCH_WRITER_CAPABILITY,
  TASK_LAUNCH_WRITER_SETTING,
  TASK_QUALIFICATION_WRITER_CAPABILITY,
  TASK_QUALIFICATION_WRITER_SETTING,
  WRITER_CAPABILITY_SETTING,
} from "@/lib/db/writer-capability";
import {
  declareCurrentTestDatabaseWriter,
  startBarePostgresTestDb,
} from "@/test-support/pg-container";
import { assertPredecessorCannotBoot } from "@/test-support/predecessor-boot";
import { reconcileLegacyPendingScratchRuns } from "@/lib/scratch-runs/pending-recovery";
import { stopScratchWorkbench } from "@/lib/scratch-runs/service";
import { assertScratchCapacityAvailableInTransaction } from "@/lib/scheduler";

function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

it("DB-SID-05 upgrades populated pre-0507 scratch_runs and scratch_attachments cleanly and enforces current delivery invariants", async () => {
  const fixture = await startBarePostgresTestDb({
    databaseName: "scratch_input_delivery_upgrade",
  });
  const migrationsFolder = resolve("lib/db/migrations");
  let predecessorRoot: string | null = null;

  try {
    predecessorRoot = await createMigrationRootBefore(
      migrationsFolder,
      "0507_scratch_input_delivery",
    );
    await migrate(fixture.db, { migrationsFolder: predecessorRoot });
    // Seed historical rows strictly under the pre-0507 writer contract (without 0513/0523 GUCs).
    await fixture.pool.query(
      `SET ${WRITER_CAPABILITY_SETTING} = '${EXECUTION_AB_WRITER_CAPABILITY}'; SET ${TASK_QUALIFICATION_WRITER_SETTING} = '${TASK_QUALIFICATION_WRITER_CAPABILITY}'; SET maister.agent_preparation_writer = '${AGENT_PREPARATION_WRITER_CAPABILITY}'; SET ${TASK_LAUNCH_WRITER_SETTING} = '${TASK_LAUNCH_WRITER_CAPABILITY}'`,
    );

    const userId = randomUUID();
    const projectId = randomUUID();
    const hostId = randomUUID();
    const hostKey = `eh_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
    const now = new Date();
    const tiedAt = new Date(now.getTime() - 10_000);

    await fixture.db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.execute(
        sql`INSERT INTO users (id, email, name, role, account_status)
            VALUES (${userId}, ${`u-${userId.slice(0, 8)}@example.test`}, 'Upgrade Tester', 'member', 'active')`,
      );
      await tx.execute(
        sql`INSERT INTO projects (id, name, slug, task_key, repo_path, main_branch)
            VALUES (${projectId}, 'Upgrade Project', ${`proj-${projectId.slice(0, 8)}`}, 'UPG', '/tmp/upgrade-repo', 'main')`,
      );
      await tx.execute(
        sql`INSERT INTO execution_hosts (id, display_name, kind, transport, host_key, readiness)
            VALUES (${hostId}, 'Upgrade Scratch Host', 'outbound', '{"kind":"outbound"}'::jsonb, ${hostKey}, 'ready')`,
      );
    });

    // Seed pre-0507 scratch runs:
    // 1. Product keyed launch (Pending, private, launch_key + launch_digest)
    // 2. Legacy Running project Scratch (project visibility) with 2 legacy scratch_attachments (tied created_at, storage_path non-null)
    // 3. Ordinary private Scratch (no launch_key)
    // 4. Legacy Pending host-owned Scratch with an already-issued session.create command (reconciles to create_issued)
    const keyedRunId = randomUUID();
    const runningRunId = randomUUID();
    const ordinaryRunId = randomUUID();
    const createIssuedRunId = randomUUID();
    const keyedAssignmentId = randomUUID();
    const keyedWorkspaceId = randomUUID();
    const createIssuedAssignmentId = randomUUID();
    const createIssuedWorkspaceId = randomUUID();
    const launchDigest = sha256Hex("product-launch-digest");

    await fixture.pool.query(
      `INSERT INTO runs (id, run_kind, project_id, status, flow_version, flow_revision, created_by_user_id)
       VALUES
         ($1, 'scratch', $5, 'Pending', 'scratch', 'scratch', $6),
         ($2, 'scratch', $5, 'Running', 'scratch', 'scratch', $6),
         ($3, 'scratch', $5, 'Running', 'scratch', 'scratch', $6),
         ($4, 'scratch', $5, 'Pending', 'scratch', 'scratch', $6)`,
      [
        keyedRunId,
        runningRunId,
        ordinaryRunId,
        createIssuedRunId,
        projectId,
        userId,
      ],
    );
    await fixture.db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await declareStageDPlacementWriter(tx);
      const createIssuedWorkspaceHandle =
        "ws_" + randomUUID().replaceAll("-", "");

      await tx.execute(
        sql`INSERT INTO execution_assignments
              (id, run_id, execution_host_id, epoch, state, placement_reason, execution_workspace_id, created_at)
            VALUES
              (${keyedAssignmentId}, ${keyedRunId}, ${hostId}, 1, 'active', 'launch', NULL, ${now}),
              (${createIssuedAssignmentId}, ${createIssuedRunId}, ${hostId}, 1, 'active', 'launch', ${createIssuedWorkspaceHandle}, ${now})`,
      );
      await tx.execute(
        sql`UPDATE runs SET execution_assignment_id = ${keyedAssignmentId} WHERE id = ${keyedRunId}`,
      );
      await tx.execute(
        sql`UPDATE runs SET execution_assignment_id = ${createIssuedAssignmentId} WHERE id = ${createIssuedRunId}`,
      );
      await tx.execute(
        sql`INSERT INTO workspaces
              (id, run_id, project_id, execution_host_id, preparation_assignment_id, execution_workspace_id, workspace_materialization_generation, ownership_kind, branch, workspace_generation, workspace_input_digest, created_at)
            VALUES
              (${keyedWorkspaceId}, ${keyedRunId}, ${projectId}, ${hostId}, ${keyedAssignmentId}, NULL, NULL, 'host_owned', 'scratch-branch', 1, ${sha256Hex("ws-input")}, ${now}),
              (${createIssuedWorkspaceId}, ${createIssuedRunId}, ${projectId}, ${hostId}, ${createIssuedAssignmentId}, ${createIssuedWorkspaceHandle}, 1, 'host_owned', 'scratch-create-branch', 1, ${sha256Hex("ws-create-input")}, ${now})`,
      );
      await tx.execute(
        sql`INSERT INTO execution_commands
              (id, run_id, execution_assignment_id, execution_host_id, assignment_epoch, kind, payload, max_attempts)
            VALUES
              (${randomUUID()}, ${createIssuedRunId}, ${createIssuedAssignmentId}, ${hostId}, 1, 'session.create', '{}'::jsonb, 3)`,
      );
    });

    await fixture.pool.query(
      `INSERT INTO scratch_runs
         (run_id, project_id, initial_prompt, launch_key, launch_digest, base_branch, base_commit, dialog_status, created_by_user_id, visibility)
       VALUES
         ($1, $5, 'Product launch prompt', 'prod-key-1', $6, 'main', $7, 'Starting', $8, 'private'),
         ($2, $5, 'Legacy running prompt', NULL, NULL, 'main', $7, 'Running', $8, 'project'),
         ($3, $5, 'Ordinary private prompt', NULL, NULL, 'main', $7, 'Running', $8, 'private'),
         ($4, $5, 'Legacy create issued prompt', NULL, NULL, 'main', $7, 'Starting', $8, 'private')`,
      [
        keyedRunId,
        runningRunId,
        ordinaryRunId,
        createIssuedRunId,
        projectId,
        launchDigest,
        "a".repeat(40),
        userId,
      ],
    );

    const legacyAttA = randomUUID();
    const legacyAttB = randomUUID();

    await fixture.pool.query(
      `INSERT INTO scratch_attachments
         (id, run_id, message_id, kind, value, file_name, mime_type, byte_size, sha256, storage_path, created_at)
       VALUES
         ($1, $3, NULL, 'uploaded_file', 'legacy-obj-a', 'a.txt', 'text/plain', 12, $4, '/legacy/a.txt', $5),
         ($2, $3, NULL, 'uploaded_file', 'legacy-obj-b', 'b.txt', 'text/plain', 14, $4, '/legacy/b.txt', $5)`,
      [legacyAttA, legacyAttB, runningRunId, sha256Hex("legacy"), tiedAt],
    );

    // Apply the full Scratch and remote execution migration sequence, verify idempotent replay and downgrade fencing.
    await migrate(fixture.db, { migrationsFolder });
    await migrate(fixture.db, { migrationsFolder });
    await assertPredecessorCannotBoot(fixture.databaseUrl, predecessorRoot);
    await declareCurrentTestDatabaseWriter(fixture);

    // Confirm scratch_attachments_message_run_fk was validated and all consolidated indexes exist
    const fkValidated = await fixture.pool.query<{ convalidated: boolean }>(
      `SELECT convalidated FROM pg_constraint
        WHERE conname = 'scratch_attachments_message_run_fk'`,
    );

    expect(fkValidated.rows).toEqual([{ convalidated: true }]);

    const newIndexes = await fixture.pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE indexname IN (
          'execution_runtime_objects_pending_attachments_idx',
          'scratch_turn_input_captures_message_idx',
          'scratch_turn_input_captures_execution_assignment_idx',
          'scratch_turn_input_captures_workspace_idx',
          'scratch_turn_input_captures_actor_user_idx',
          'scratch_turn_input_items_run_idx',
          'scratch_turn_input_bytes_run_idx'
        )`,
    );

    expect(newIndexes.rows.map((r) => r.indexname).sort()).toEqual([
      "execution_runtime_objects_pending_attachments_idx",
      "scratch_turn_input_bytes_run_idx",
      "scratch_turn_input_captures_actor_user_idx",
      "scratch_turn_input_captures_execution_assignment_idx",
      "scratch_turn_input_captures_message_idx",
      "scratch_turn_input_captures_workspace_idx",
      "scratch_turn_input_items_run_idx",
    ]);

    // 1. Pre-0507 rows survive intact with NULL ordinal / launch_request_id and preserved storage_path / launch_key
    const legacyAtts = await fixture.pool.query<{
      id: string;
      ordinal: number | null;
      runtime_object_id: string | null;
      storage_path: string | null;
    }>(
      `SELECT id, ordinal, runtime_object_id, storage_path
         FROM scratch_attachments
        WHERE run_id = $1
        ORDER BY ordinal ASC NULLS LAST, created_at ASC, id ASC`,
      [runningRunId],
    );

    expect(legacyAtts.rows).toHaveLength(2);
    expect(legacyAtts.rows.every((r) => r.ordinal === null)).toBe(true);
    expect(legacyAtts.rows.every((r) => r.runtime_object_id === null)).toBe(
      true,
    );
    expect(
      legacyAtts.rows.every((r) => r.storage_path?.startsWith("/legacy/")),
    ).toBe(true);

    // 2. Ordinary launch_request_id + digest works AND stays strictly mutually exclusive from launch_key
    const reqId = randomUUID();
    const reqDigest = sha256Hex("ordinary-request-digest");

    await fixture.pool.query(
      `UPDATE scratch_runs
          SET launch_request_id = $1,
              launch_request_digest = $2,
              pre_create_stage = 'pending_workspace',
              pre_create_intent = '{"version":1,"mode":"text"}'::jsonb
        WHERE run_id = $3`,
      [reqId, reqDigest, ordinaryRunId],
    );

    // Combining launch_key AND launch_request_id MUST fail CHECK constraint
    await expect(
      fixture.pool.query(
        `UPDATE scratch_runs
            SET launch_request_id = $1,
                launch_request_digest = $2
          WHERE run_id = $3`,
        [randomUUID(), reqDigest, keyedRunId],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.code === "23514" &&
        pgErrorOf(err)?.constraint === "scratch_runs_launch_request_id_check",
    );

    // 3. Security invariant: launch_request_id MUST NOT satisfy guard_project_token_run_origin for product_scratch!
    const tokenExpiresAt = new Date(now.getTime() + 3_600_000);

    await expect(
      fixture.pool.query(
        `INSERT INTO project_tokens
           (id, project_id, name, token_hash, prefix, scopes, origin_kind, bound_run_id, owner_user_id, created_by, expires_at)
         VALUES ($1, $2, 'forged-product', $3, 'mst_f', '["product_artifact:publish"]'::jsonb, 'product_scratch', $4, $5, $5, $6)`,
        [
          randomUUID(),
          projectId,
          sha256Hex("tok-forged"),
          ordinaryRunId,
          userId,
          tokenExpiresAt,
        ],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint === "project_tokens_run_origin_owner",
    );

    // Keyed product scratch (launch_key IS NOT NULL) STILL succeeds!
    await fixture.pool.query(
      `INSERT INTO project_tokens
         (id, project_id, name, token_hash, prefix, scopes, origin_kind, bound_run_id, owner_user_id, created_by, expires_at)
       VALUES ($1, $2, 'legit-product', $3, 'mst_l', '["product_artifact:publish"]'::jsonb, 'product_scratch', $4, $5, $5, $6)`,
      [
        randomUUID(),
        projectId,
        sha256Hex("tok-legit"),
        keyedRunId,
        userId,
        tokenExpiresAt,
      ],
    );

    // Exercise Stop and upgrade recovery as independent outcomes of the same
    // populated predecessor. Recovery cannot take a Run already owned by Stop.
    const db: Db = fixture.db;

    await expect(
      db.transaction(async (tx) => {
        await tx.execute(sql`UPDATE execution_assignments
        SET addressed_stop_requested_at = ${now}, addressed_stop_requested_by = ${userId}
        WHERE id = ${keyedAssignmentId}`);
        expect(
          await reconcileLegacyPendingScratchRuns(tx, {
            runId: keyedRunId,
            now,
          }),
        ).toBe(0);
        for (const kind of [
          "runtime_object.reserve",
          "runtime_object.upload",
          "workspace.checkpoint",
          "workspace.restore",
        ] as const) {
          await expect(
            tx.transaction(async (nested) => {
              await nested.execute(sql`INSERT INTO execution_commands
            (id, run_id, execution_host_id, execution_assignment_id, assignment_epoch, kind, state, attempts, max_attempts, payload)
            VALUES (${randomUUID()}, ${keyedRunId}, ${hostId}, ${keyedAssignmentId}, 1, ${kind}, 'queued', 0, 3, '{}'::jsonb)`);
            }),
          ).rejects.toSatisfy(
            (err: unknown) =>
              pgErrorOf(err)?.constraint === "addressed_stop_pending",
          );
        }
        tx.rollback();
      }),
    ).rejects.toBeInstanceOf(TransactionRollbackError);

    // 5. scratch_turn_input_captures / items / bytes + execution_runtime_objects FK + runs ON DELETE CASCADE cleanliness
    const objId = randomUUID();
    const captureId = randomUUID();
    const itemId = randomUUID();
    const payloadBytes = Buffer.from("staged-scratch-bytes");
    const payloadSha = sha256Hex(payloadBytes);

    const ordinaryAssignmentId = randomUUID();

    await fixture.db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await declareStageDPlacementWriter(tx);
      await tx.execute(
        sql`INSERT INTO execution_assignments
              (id, run_id, execution_host_id, epoch, state, placement_reason, created_at)
            VALUES (${ordinaryAssignmentId}, ${ordinaryRunId}, ${hostId}, 1, 'active', 'launch', ${now})`,
      );
    });
    await fixture.pool.query(
      `INSERT INTO execution_runtime_objects
         (id, run_id, execution_host_id, execution_assignment_id, assignment_epoch, kind, logical_name, mime_type, retention_class, generation, state, declared_size_bytes, declared_sha256)
       VALUES ($1, $2, $3, $4, 1, 'attachment', 'doc.txt', 'text/plain', 'run', 1, 'pending', $5, $6)`,
      [
        objId,
        ordinaryRunId,
        hostId,
        ordinaryAssignmentId,
        payloadBytes.byteLength,
        payloadSha,
      ],
    );
    await fixture.pool.query(
      `INSERT INTO scratch_turn_input_captures
         (id, run_id, message_id, turn_scope_key, request_id, request_digest, actor_user_id, execution_assignment_id, assignment_epoch, manifest_digest, state, deadline_at)
       VALUES ($1, $2, NULL, 'launch', $3, $4, $5, $6, 1, $7, 'staged', $8)`,
      [
        captureId,
        ordinaryRunId,
        randomUUID(),
        reqDigest,
        userId,
        ordinaryAssignmentId,
        sha256Hex("manifest"),
        new Date(now.getTime() + 600_000),
      ],
    );
    await fixture.pool.query(
      `INSERT INTO scratch_turn_input_items
         (id, capture_id, run_id, ordinal, kind, value, file_name, mime_type, byte_size, sha256, runtime_object_id, runtime_object_generation, publication_state)
       VALUES ($1, $2, $3, 0, 'uploaded_file', $4, 'doc.txt', 'text/plain', $5, $6, $4, 1, 'reserved')`,
      [
        itemId,
        captureId,
        ordinaryRunId,
        objId,
        payloadBytes.byteLength,
        payloadSha,
      ],
    );
    await fixture.pool.query(
      `INSERT INTO scratch_turn_input_bytes (item_id, run_id, bytes, sha256)
       VALUES ($1, $2, $3, $4)`,
      [itemId, ordinaryRunId, payloadBytes, payloadSha],
    );
    const ordinaryAttachmentId = randomUUID();

    await fixture.pool.query(
      `INSERT INTO scratch_attachments
         (id, run_id, message_id, ordinal, kind, value, file_name, mime_type, byte_size, sha256, runtime_object_id)
       VALUES ($1, $2, NULL, 0, 'uploaded_file', $3, 'doc.txt', 'text/plain', $4, $5, $3)`,
      [
        ordinaryAttachmentId,
        ordinaryRunId,
        objId,
        payloadBytes.byteLength,
        payloadSha,
      ],
    );

    // Duplicate (run_id, ordinal) when message_id IS NULL MUST fail split partial unique index
    await expect(
      fixture.pool.query(
        `INSERT INTO scratch_attachments
           (id, run_id, message_id, ordinal, kind, value)
         VALUES ($1, $2, NULL, 0, 'text_note', 'dup')`,
        [randomUUID(), ordinaryRunId],
      ),
    ).rejects.toSatisfy((err: unknown) => pgErrorOf(err)?.code === "23505");

    // 6. Cross-Run ownership constraints (0509 and 0523).
    //    PostgreSQL MUST reject cross-Run references on message_id, capture_id,
    //    item_id, runtime_object_id, execution_assignment_id, and workspace_id.
    const otherMsgId = randomUUID();

    await fixture.pool.query(
      `INSERT INTO run_messages (id, run_id, sequence, role, content)
       VALUES ($1, $2, 1, 'user', 'other run message')`,
      [otherMsgId, runningRunId],
    );

    // Cross-Run message_id on scratch_attachments -> FK 23503
    await expect(
      fixture.pool.query(
        `INSERT INTO scratch_attachments (id, run_id, message_id, kind, value)
         VALUES ($1, $2, $3, 'text_note', 'cross-run-msg')`,
        [randomUUID(), ordinaryRunId, otherMsgId],
      ),
    ).rejects.toSatisfy((err: unknown) => pgErrorOf(err)?.code === "23503");

    // Cross-Run message_id on scratch_turn_input_captures -> FK 23503
    await expect(
      fixture.pool.query(
        `INSERT INTO scratch_turn_input_captures
           (id, run_id, message_id, turn_scope_key, actor_user_id, manifest_digest, state, deadline_at)
         VALUES ($1, $2, $3, 'cross-msg', $4, $5, 'staged', $6)`,
        [
          randomUUID(),
          ordinaryRunId,
          otherMsgId,
          userId,
          sha256Hex("cross-msg-manifest"),
          new Date(now.getTime() + 600_000),
        ],
      ),
    ).rejects.toSatisfy((err: unknown) => pgErrorOf(err)?.code === "23503");

    // Cross-Run capture_id on scratch_turn_input_items -> FK 23503
    await expect(
      fixture.pool.query(
        `INSERT INTO scratch_turn_input_items
           (id, capture_id, run_id, ordinal, kind, value)
         VALUES ($1, $2, $3, 1, 'text_note', 'cross-capture')`,
        [randomUUID(), captureId, runningRunId],
      ),
    ).rejects.toSatisfy((err: unknown) => pgErrorOf(err)?.code === "23503");

    // Cross-Run item_id on scratch_turn_input_bytes -> FK 23503 (use a fresh item on ordinaryRunId without bytes yet)
    const itemIdNoBytes = randomUUID();

    await fixture.pool.query(
      `INSERT INTO scratch_turn_input_items
         (id, capture_id, run_id, ordinal, kind, value)
       VALUES ($1, $2, $3, 1, 'text_note', 'second-item')`,
      [itemIdNoBytes, captureId, ordinaryRunId],
    );
    await expect(
      fixture.pool.query(
        `INSERT INTO scratch_turn_input_bytes (item_id, run_id, bytes, sha256)
         VALUES ($1, $2, $3, $4)`,
        [itemIdNoBytes, runningRunId, payloadBytes, payloadSha],
      ),
    ).rejects.toSatisfy((err: unknown) => pgErrorOf(err)?.code === "23503");

    // Cross-Run runtime_object_id on scratch_turn_input_items -> trigger 23514
    const runningCaptureId = randomUUID();

    await fixture.pool.query(
      `INSERT INTO scratch_turn_input_captures
         (id, run_id, message_id, turn_scope_key, actor_user_id, manifest_digest, state, deadline_at)
       VALUES ($1, $2, NULL, 'running-cap', $3, $4, 'staged', $5)`,
      [
        runningCaptureId,
        runningRunId,
        userId,
        sha256Hex("running-manifest"),
        new Date(now.getTime() + 600_000),
      ],
    );
    await expect(
      fixture.pool.query(
        `INSERT INTO scratch_turn_input_items
           (id, capture_id, run_id, ordinal, kind, value, byte_size, sha256, runtime_object_id)
         VALUES ($1, $2, $3, 0, 'uploaded_file', $4, $5, $6, $4)`,
        [
          randomUUID(),
          runningCaptureId,
          runningRunId,
          objId,
          payloadBytes.byteLength,
          payloadSha,
        ],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint ===
        "scratch_turn_input_items_runtime_object_run_check",
    );

    // Cross-Run runtime_object_id on scratch_attachments -> trigger 23514
    await expect(
      fixture.pool.query(
        `INSERT INTO scratch_attachments
           (id, run_id, message_id, kind, value, runtime_object_id)
         VALUES ($1, $2, NULL, 'uploaded_file', $3, $3)`,
        [randomUUID(), runningRunId, objId],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint ===
        "scratch_attachments_runtime_object_run_check",
    );

    // Cross-Run execution_assignment_id & workspace_id on scratch_turn_input_captures -> trigger 23514
    await expect(
      fixture.pool.query(
        `INSERT INTO scratch_turn_input_captures
           (id, run_id, message_id, turn_scope_key, actor_user_id, execution_assignment_id, manifest_digest, state, deadline_at)
         VALUES ($1, $2, NULL, 'cross-assign', $3, $4, $5, 'staged', $6)`,
        [
          randomUUID(),
          runningRunId,
          userId,
          ordinaryAssignmentId,
          sha256Hex("cross-assign"),
          new Date(now.getTime() + 600_000),
        ],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint ===
        "scratch_turn_input_captures_assignment_run_check",
    );
    await expect(
      fixture.pool.query(
        `INSERT INTO scratch_turn_input_captures
           (id, run_id, message_id, turn_scope_key, actor_user_id, workspace_id, manifest_digest, state, deadline_at)
         VALUES ($1, $2, NULL, 'cross-ws', $3, $4, $5, 'staged', $6)`,
        [
          randomUUID(),
          runningRunId,
          userId,
          keyedWorkspaceId,
          sha256Hex("cross-ws"),
          new Date(now.getTime() + 600_000),
        ],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint ===
        "scratch_turn_input_captures_workspace_run_check",
    );

    // 6b. UPDATE-path cross-Run ownership & parent immutability
    const runningAssignmentId = randomUUID();
    const runningObjId = randomUUID();

    await fixture.db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await declareStageDPlacementWriter(tx);
      await tx.execute(
        sql`INSERT INTO execution_assignments
              (id, run_id, execution_host_id, epoch, state, placement_reason, created_at)
            VALUES (${runningAssignmentId}, ${runningRunId}, ${hostId}, 1, 'active', 'launch', ${now})`,
      );
    });
    await fixture.pool.query(
      `INSERT INTO execution_runtime_objects
         (id, run_id, execution_host_id, execution_assignment_id, assignment_epoch, kind, logical_name, mime_type, retention_class, generation, state, declared_size_bytes, declared_sha256)
       VALUES ($1, $2, $3, $4, 1, 'attachment', 'other.txt', 'text/plain', 'run', 1, 'pending', $5, $6)`,
      [
        runningObjId,
        runningRunId,
        hostId,
        runningAssignmentId,
        payloadBytes.byteLength,
        payloadSha,
      ],
    );
    await expect(
      fixture.pool.query(
        `UPDATE scratch_turn_input_captures SET execution_assignment_id = $1 WHERE id = $2`,
        [runningAssignmentId, captureId],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint ===
        "scratch_turn_input_captures_assignment_run_check",
    );
    await expect(
      fixture.pool.query(
        `UPDATE scratch_turn_input_captures SET workspace_id = $1 WHERE id = $2`,
        [keyedWorkspaceId, captureId],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint ===
        "scratch_turn_input_captures_workspace_run_check",
    );
    await expect(
      fixture.pool.query(
        `UPDATE scratch_turn_input_items SET runtime_object_id = $1 WHERE id = $2`,
        [runningObjId, itemId],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint ===
        "scratch_turn_input_items_runtime_object_run_check",
    );
    await expect(
      fixture.pool.query(
        `UPDATE scratch_turn_input_items SET runtime_object_generation = 2 WHERE id = $1`,
        [itemId],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint ===
        "scratch_turn_input_items_runtime_object_run_check",
    );
    await expect(
      fixture.pool.query(
        `UPDATE scratch_attachments SET runtime_object_id = $1 WHERE id = $2`,
        [runningObjId, ordinaryAttachmentId],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint ===
        "scratch_attachments_runtime_object_run_check",
    );
    await expect(
      fixture.pool.query(
        `UPDATE execution_assignments SET run_id = $1 WHERE id = $2`,
        [runningRunId, ordinaryAssignmentId],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint === "execution_assignments_run_id_immutable",
    );
    await expect(
      fixture.pool.query(`UPDATE workspaces SET run_id = $1 WHERE id = $2`, [
        runningRunId,
        keyedWorkspaceId,
      ]),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint === "workspaces_run_id_immutable",
    );
    await expect(
      fixture.pool.query(
        `UPDATE execution_runtime_objects SET run_id = $1 WHERE id = $2`,
        [runningRunId, objId],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint ===
        "execution_runtime_objects_run_id_immutable",
    );
    await expect(
      fixture.pool.query(
        `UPDATE execution_runtime_objects SET generation = 2 WHERE id = $1`,
        [objId],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint ===
        "execution_runtime_objects_generation_immutable",
    );
    // Unreferenced runtime object generation update remains allowed
    await fixture.pool.query(
      `UPDATE execution_runtime_objects SET generation = 2 WHERE id = $1`,
      [runningObjId],
    );

    // 6c. Unsealed provisional tombstone CHECK (0520)
    const tombstoneObjId = randomUUID();

    await fixture.pool.query(
      `INSERT INTO execution_runtime_objects
         (id, run_id, execution_host_id, execution_assignment_id, assignment_epoch, kind, logical_name, mime_type, retention_class, generation, state, declared_size_bytes, declared_sha256)
       VALUES ($1, $2, $3, $4, 1, 'attachment', 'prov.bin', 'application/octet-stream', 'run', 1, 'pending', 16, $5)`,
      [tombstoneObjId, ordinaryRunId, hostId, ordinaryAssignmentId, payloadSha],
    );
    await fixture.pool.query(
      `UPDATE execution_runtime_objects SET state = 'deleting' WHERE id = $1`,
      [tombstoneObjId],
    );
    await fixture.pool.query(
      `UPDATE execution_runtime_objects SET state = 'deleted', deleted_at = now() WHERE id = $1`,
      [tombstoneObjId],
    );
    await expect(
      fixture.pool.query(
        `INSERT INTO execution_runtime_objects
           (id, run_id, execution_host_id, kind, logical_name, mime_type, retention_class, generation, state, declared_size_bytes, declared_sha256, expires_at)
         VALUES ($1, $2, $3, 'attachment', 'ephem.bin', 'application/octet-stream', 'ephemeral', 1, 'deleting', 16, $4, now() + interval '1 hour')`,
        [randomUUID(), ordinaryRunId, hostId, payloadSha],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.code === "23514" &&
        pgErrorOf(err)?.constraint ===
          "execution_runtime_objects_metadata_state_check",
    );
    await expect(
      fixture.pool.query(
        `INSERT INTO execution_runtime_objects
           (id, run_id, execution_host_id, kind, logical_name, mime_type, retention_class, generation, state)
         VALUES ($1, $2, $3, 'attachment', 'nodecl.bin', 'application/octet-stream', 'run', 1, 'deleted')`,
        [randomUUID(), ordinaryRunId, hostId],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint ===
        "execution_runtime_objects_metadata_state_check",
    );

    // 6d. Tightened 0523 CHECK constraints (plus valid launch capture with non-null message_id)
    const deadline = new Date(now.getTime() + 600_000);

    await expect(
      fixture.pool.query(
        `INSERT INTO scratch_turn_input_captures
           (id, run_id, message_id, turn_scope_key, actor_user_id, manifest_digest, state, deadline_at)
         VALUES ($1, $2, NULL, 'launch', $3, $4, 'staged', $5)`,
        [randomUUID(), runningRunId, userId, sha256Hex("ok"), deadline],
      ),
    ).resolves.toBeDefined();
    // Launching with an initial prompt legitimately links turn_scope_key = 'launch' to message_id
    await fixture.pool.query(
      `UPDATE scratch_turn_input_captures SET message_id = $1 WHERE run_id = $2 AND turn_scope_key = 'launch'`,
      [otherMsgId, runningRunId],
    );
    await expect(
      fixture.pool.query(
        `INSERT INTO scratch_turn_input_captures
           (id, run_id, turn_scope_key, actor_user_id, capture_version, manifest_digest, state, deadline_at)
         VALUES ($1, $2, 'bad-ver', $3, 0, $4, 'staged', $5)`,
        [randomUUID(), runningRunId, userId, sha256Hex("bad-ver"), deadline],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint ===
        "scratch_turn_input_captures_shape_check",
    );
    await expect(
      fixture.pool.query(
        `INSERT INTO scratch_turn_input_captures
           (id, run_id, turn_scope_key, actor_user_id, attempt_count, manifest_digest, state, deadline_at)
         VALUES ($1, $2, 'bad-att', $3, -1, $4, 'staged', $5)`,
        [randomUUID(), runningRunId, userId, sha256Hex("bad-att"), deadline],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint ===
        "scratch_turn_input_captures_shape_check",
    );
    await expect(
      fixture.pool.query(
        `INSERT INTO scratch_turn_input_captures
           (id, run_id, turn_scope_key, actor_user_id, manifest_digest, state, deadline_at)
         VALUES ($1, $2, '', $3, $4, 'staged', $5)`,
        [
          randomUUID(),
          runningRunId,
          userId,
          sha256Hex("empty-scope"),
          deadline,
        ],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint ===
        "scratch_turn_input_captures_shape_check",
    );
    await expect(
      fixture.pool.query(
        `INSERT INTO scratch_turn_input_captures
           (id, run_id, turn_scope_key, actor_user_id, assignment_epoch, manifest_digest, state, deadline_at)
         VALUES ($1, $2, 'orphan-epoch', $3, 1, $4, 'staged', $5)`,
        [
          randomUUID(),
          runningRunId,
          userId,
          sha256Hex("orphan-epoch"),
          deadline,
        ],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint ===
        "scratch_turn_input_captures_shape_check",
    );
    await expect(
      fixture.pool.query(
        `INSERT INTO scratch_turn_input_captures
           (id, run_id, turn_scope_key, actor_user_id, workspace_generation, manifest_digest, state, deadline_at)
         VALUES ($1, $2, 'orphan-wsgen', $3, 1, $4, 'staged', $5)`,
        [
          randomUUID(),
          runningRunId,
          userId,
          sha256Hex("orphan-wsgen"),
          deadline,
        ],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint ===
        "scratch_turn_input_captures_shape_check",
    );
    await expect(
      fixture.pool.query(
        `INSERT INTO scratch_turn_input_captures
           (id, run_id, turn_scope_key, actor_user_id, manifest_digest, state, deadline_at)
         VALUES ($1, $2, 'pub-nolease', $3, $4, 'publishing', $5)`,
        [
          randomUUID(),
          runningRunId,
          userId,
          sha256Hex("pub-nolease"),
          deadline,
        ],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint ===
        "scratch_turn_input_captures_lease_check",
    );
    await expect(
      fixture.pool.query(
        `INSERT INTO scratch_turn_input_captures
           (id, run_id, turn_scope_key, actor_user_id, lease_token, manifest_digest, state, deadline_at)
         VALUES ($1, $2, 'half-lease', $3, $4, $5, 'staged', $6)`,
        [
          randomUUID(),
          runningRunId,
          userId,
          randomUUID(),
          sha256Hex("half-lease"),
          deadline,
        ],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint ===
        "scratch_turn_input_captures_lease_check",
    );
    await expect(
      fixture.pool.query(
        `INSERT INTO scratch_turn_input_items
           (id, capture_id, run_id, ordinal, kind, value)
         VALUES ($1, $2, $3, 2, 'bogus_kind', 'x')`,
        [randomUUID(), captureId, ordinaryRunId],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint === "scratch_turn_input_items_kind_check",
    );
    await expect(
      fixture.pool.query(
        `INSERT INTO scratch_turn_input_items
           (id, capture_id, run_id, ordinal, kind, value)
         VALUES ($1, $2, $3, 2, 'uploaded_file', 'missing-meta')`,
        [randomUUID(), captureId, ordinaryRunId],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint ===
        "scratch_turn_input_items_file_metadata_check",
    );
    await expect(
      fixture.pool.query(
        `INSERT INTO scratch_turn_input_items
           (id, capture_id, run_id, ordinal, kind, value, byte_size, sha256)
         VALUES ($1, $2, $3, 2, 'text_note', 'has-meta', 4, $4)`,
        [randomUUID(), captureId, ordinaryRunId, payloadSha],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint ===
        "scratch_turn_input_items_file_metadata_check",
    );
    await expect(
      fixture.pool.query(
        `INSERT INTO scratch_turn_input_items
           (id, capture_id, run_id, ordinal, kind, value, byte_size, sha256)
         VALUES ($1, $2, $3, 2, 'uploaded_file', 'bad-sha', 4, 'NOTHEX')`,
        [randomUUID(), captureId, ordinaryRunId],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint ===
        "scratch_turn_input_items_file_metadata_check",
    );
    await expect(
      fixture.pool.query(
        `INSERT INTO scratch_turn_input_items
           (id, capture_id, run_id, ordinal, kind, value, runtime_object_generation)
         VALUES ($1, $2, $3, 2, 'text_note', 'orphan-gen', 1)`,
        [randomUUID(), captureId, ordinaryRunId],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint ===
        "scratch_turn_input_items_runtime_object_check",
    );
    // Because execution_runtime_objects.generation >= 1, the BEFORE UPDATE ownership trigger
    // rejects mismatched generation = 0 ahead of scratch_turn_input_items_runtime_object_check;
    // verify both the trigger constraint and the CHECK definition in pg_constraint.
    await expect(
      fixture.pool.query(
        `UPDATE scratch_turn_input_items SET runtime_object_generation = 0 WHERE id = $1`,
        [itemId],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.code === "23514" &&
        pgErrorOf(err)?.constraint ===
          "scratch_turn_input_items_runtime_object_run_check",
    );
    const runtimeObjCheck = await fixture.pool.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conname = 'scratch_turn_input_items_runtime_object_check'`,
    );

    expect(runtimeObjCheck.rows[0]?.def).toContain(
      "runtime_object_generation >= 1",
    );
    await expect(
      fixture.pool.query(
        `UPDATE scratch_runs SET pre_create_attempts = -1 WHERE run_id = $1`,
        [ordinaryRunId],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint === "scratch_runs_pre_create_lease_check",
    );
    await expect(
      fixture.pool.query(
        `UPDATE scratch_runs SET pre_create_stage = 'claimed_for_create' WHERE run_id = $1`,
        [ordinaryRunId],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint === "scratch_runs_pre_create_lease_check",
    );
    await expect(
      fixture.pool.query(
        `UPDATE scratch_runs SET pre_create_lease_token = $1 WHERE run_id = $2`,
        [randomUUID(), ordinaryRunId],
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        pgErrorOf(err)?.constraint === "scratch_runs_pre_create_lease_check",
    );

    // 6e. C16 writer-capability gate: fresh connection without maister.scratch_input_delivery_writer = 'v1'
    const enrollmentHostId = hostId;

    await fixture.db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.execute(
        sql`INSERT INTO execution_host_enrollments (host_id, instance_id, store_id)
            VALUES (${enrollmentHostId}, 'inst-scratch-upg', 'store-scratch-upg')`,
      );
    });
    const uncapable = new Client({ connectionString: fixture.databaseUrl });

    await uncapable.connect();
    try {
      await uncapable.query(
        "SET maister.task_launch_writer = 'v3'; SET maister.agent_preparation_writer = 'v2'",
      );
      const expectWriterRefusal = async (p: Promise<unknown>) => {
        await expect(p).rejects.toSatisfy(
          (err: unknown) =>
            pgErrorOf(err)?.code === "23514" &&
            pgErrorOf(err)?.constraint ===
              "scratch_input_delivery_writer_capability",
        );
      };
      // Legacy writes succeed without v1
      const legacyOnlyRunId = randomUUID();

      await uncapable.query(
        `INSERT INTO runs (id, run_kind, project_id, status, flow_version, flow_revision, created_by_user_id)
         VALUES ($1, 'scratch', $2, 'Running', 'scratch', 'scratch', $3)`,
        [legacyOnlyRunId, projectId, userId],
      );
      await uncapable.query(
        `INSERT INTO scratch_runs (run_id, project_id, initial_prompt, base_branch, base_commit, dialog_status, created_by_user_id, visibility)
         VALUES ($1, $2, 'legacy', 'main', $3, 'Running', $4, 'private')`,
        [legacyOnlyRunId, projectId, "b".repeat(40), userId],
      );
      await uncapable.query(
        `UPDATE scratch_runs SET dialog_status = 'WaitingForUser' WHERE run_id = $1`,
        [legacyOnlyRunId],
      );
      await uncapable.query(
        `INSERT INTO scratch_attachments (id, run_id, message_id, kind, value)
         VALUES ($1, $2, NULL, 'text_note', 'legacy-note')`,
        [randomUUID(), legacyOnlyRunId],
      );
      const legacyPendingObjId = randomUUID();

      await uncapable.query(
        `INSERT INTO execution_runtime_objects
           (id, run_id, execution_host_id, kind, logical_name, mime_type, retention_class, generation, state, declared_size_bytes, declared_sha256)
         VALUES ($1, $2, $3, 'attachment', 'legacy.txt', 'text/plain', 'run', 1, 'pending', 8, $4)`,
        [legacyPendingObjId, legacyOnlyRunId, hostId, payloadSha],
      );
      const legacyRelayId = randomUUID();

      await uncapable.query(
        `INSERT INTO execution_host_read_relays
           (id, host_id, generation, session_id, owner_gateway_id, requester_gateway_id,
            state, request, created_at, expires_at)
         VALUES ($1, $2, 1, $3, 'gw-a', 'gw-b', 'queued', '{"operation":"capabilities"}'::jsonb, $4, $5)`,
        [
          legacyRelayId,
          hostId,
          randomUUID(),
          now,
          new Date(now.getTime() + 15_000),
        ],
      );
      await uncapable.query(
        `UPDATE execution_host_read_relays SET state = 'failed' WHERE id = $1`,
        [legacyRelayId],
      );
      await uncapable.query(
        `DELETE FROM execution_host_read_relays WHERE id = $1`,
        [legacyRelayId],
      );

      // Seed a multi-window relay via capable connection to verify uncapable UPDATE/DELETE refusal
      const capableMultiWindowRelayId = randomUUID();

      await fixture.pool.query(
        `INSERT INTO execution_host_read_relays
           (id, host_id, generation, session_id, owner_gateway_id, requester_gateway_id,
            state, request, attempt_id, window_state, window_expires_at, created_at, expires_at)
         VALUES ($1, $2, 1, $3, 'gw-a', 'gw-b', 'running',
                 '{"operation":"uploadRuntimeObject","arguments":["c-cap"]}'::jsonb,
                 $4, 'awaiting_producer', $5, $6, $7)`,
        [
          capableMultiWindowRelayId,
          hostId,
          randomUUID(),
          randomUUID(),
          new Date(now.getTime() + 10_000),
          now,
          new Date(now.getTime() + 15_000),
        ],
      );

      // New-contract INSERT/UPDATE/DELETE across all 7 guarded tables are refused
      await expectWriterRefusal(
        uncapable.query(
          `INSERT INTO scratch_turn_input_captures
             (id, run_id, turn_scope_key, actor_user_id, manifest_digest, state, deadline_at)
           VALUES ($1, $2, 'uncap', $3, $4, 'staged', $5)`,
          [randomUUID(), legacyOnlyRunId, userId, payloadSha, deadline],
        ),
      );
      await expectWriterRefusal(
        uncapable.query(
          `UPDATE scratch_turn_input_captures SET state = 'abandoned' WHERE id = $1`,
          [captureId],
        ),
      );
      await expectWriterRefusal(
        uncapable.query(
          `DELETE FROM scratch_turn_input_captures WHERE id = $1`,
          [captureId],
        ),
      );
      await expectWriterRefusal(
        uncapable.query(
          `INSERT INTO scratch_turn_input_items
             (id, capture_id, run_id, ordinal, kind, value)
           VALUES ($1, $2, $3, 3, 'text_note', 'uncap')`,
          [randomUUID(), captureId, ordinaryRunId],
        ),
      );
      await expectWriterRefusal(
        uncapable.query(
          `UPDATE scratch_turn_input_items SET publication_state = 'failed' WHERE id = $1`,
          [itemId],
        ),
      );
      await expectWriterRefusal(
        uncapable.query(`DELETE FROM scratch_turn_input_items WHERE id = $1`, [
          itemId,
        ]),
      );
      await expectWriterRefusal(
        uncapable.query(
          `INSERT INTO scratch_turn_input_bytes (item_id, run_id, bytes, sha256)
           VALUES ($1, $2, $3, $4)`,
          [itemIdNoBytes, ordinaryRunId, payloadBytes, payloadSha],
        ),
      );
      await expectWriterRefusal(
        uncapable.query(
          `UPDATE scratch_turn_input_bytes SET sha256 = $1 WHERE item_id = $2`,
          [payloadSha, itemId],
        ),
      );
      await expectWriterRefusal(
        uncapable.query(
          `DELETE FROM scratch_turn_input_bytes WHERE item_id = $1`,
          [itemId],
        ),
      );
      const uncapRunId = randomUUID();

      await uncapable.query(
        `INSERT INTO runs (id, run_kind, project_id, status, flow_version, flow_revision, created_by_user_id)
         VALUES ($1, 'scratch', $2, 'Pending', 'scratch', 'scratch', $3)`,
        [uncapRunId, projectId, userId],
      );
      await expectWriterRefusal(
        uncapable.query(
          `INSERT INTO scratch_runs
             (run_id, project_id, initial_prompt, launch_request_id, launch_request_digest,
              pre_create_stage, base_branch, base_commit, dialog_status, created_by_user_id, visibility)
           VALUES ($1, $2, 'uncap-insert', $3, $4, 'pending_workspace', 'main', $5, 'Starting', $6, 'private')`,
          [
            uncapRunId,
            projectId,
            randomUUID(),
            payloadSha,
            "b".repeat(40),
            userId,
          ],
        ),
      );
      await uncapable.query(`DELETE FROM runs WHERE id = $1`, [uncapRunId]);
      await expectWriterRefusal(
        uncapable.query(
          `UPDATE scratch_runs SET pre_create_stage = 'pending_workspace' WHERE run_id = $1`,
          [legacyOnlyRunId],
        ),
      );
      await expectWriterRefusal(
        uncapable.query(
          `UPDATE scratch_runs SET dialog_status = 'Crashed' WHERE run_id = $1`,
          [ordinaryRunId],
        ),
      );
      await expectWriterRefusal(
        uncapable.query(`DELETE FROM scratch_runs WHERE run_id = $1`, [
          ordinaryRunId,
        ]),
      );
      await expectWriterRefusal(
        uncapable.query(
          `INSERT INTO scratch_attachments (id, run_id, message_id, ordinal, kind, value)
           VALUES ($1, $2, NULL, 0, 'text_note', 'ord-uncap')`,
          [randomUUID(), legacyOnlyRunId],
        ),
      );
      await expectWriterRefusal(
        uncapable.query(
          `UPDATE scratch_attachments SET label = 'changed' WHERE id = $1`,
          [ordinaryAttachmentId],
        ),
      );
      await expectWriterRefusal(
        uncapable.query(`DELETE FROM scratch_attachments WHERE id = $1`, [
          ordinaryAttachmentId,
        ]),
      );
      await expectWriterRefusal(
        uncapable.query(
          `INSERT INTO execution_runtime_objects
             (id, run_id, execution_host_id, kind, logical_name, mime_type, retention_class, generation, state, declared_size_bytes, declared_sha256)
           VALUES ($1, $2, $3, 'attachment', 'uncap-tomb.bin', 'application/octet-stream', 'run', 1, 'deleting', 8, $4)`,
          [randomUUID(), legacyOnlyRunId, hostId, payloadSha],
        ),
      );
      await expectWriterRefusal(
        uncapable.query(
          `UPDATE execution_runtime_objects SET state = 'deleting' WHERE id = $1`,
          [legacyPendingObjId],
        ),
      );
      await expectWriterRefusal(
        uncapable.query(`DELETE FROM execution_runtime_objects WHERE id = $1`, [
          tombstoneObjId,
        ]),
      );
      await expectWriterRefusal(
        uncapable.query(
          `INSERT INTO execution_host_read_relays
             (id, host_id, generation, session_id, owner_gateway_id, requester_gateway_id,
              state, request, attempt_id, window_state, window_expires_at, created_at, expires_at)
           VALUES ($1, $2, 1, $3, 'gw-a', 'gw-b', 'running',
                   '{"operation":"uploadRuntimeObject","arguments":["c1"]}'::jsonb,
                   $4, 'awaiting_producer', $5, $6, $7)`,
          [
            randomUUID(),
            hostId,
            randomUUID(),
            randomUUID(),
            new Date(now.getTime() + 10_000),
            now,
            new Date(now.getTime() + 15_000),
          ],
        ),
      );
      await expectWriterRefusal(
        uncapable.query(
          `UPDATE execution_host_read_relays SET state = 'failed', window_expires_at = NULL WHERE id = $1`,
          [capableMultiWindowRelayId],
        ),
      );
      await expectWriterRefusal(
        uncapable.query(
          `DELETE FROM execution_host_read_relays WHERE id = $1`,
          [capableMultiWindowRelayId],
        ),
      );
      await fixture.pool.query(
        `DELETE FROM execution_host_read_relays WHERE id = $1`,
        [capableMultiWindowRelayId],
      );

      // The FK cleanup exemption uses to_jsonb(NEW/OLD) - ARRAY[...] so future columns cannot slip through.
      const {
        rows: [guard],
      } = await fixture.pool.query<{ prosrc: string }>(
        "SELECT prosrc FROM pg_proc WHERE oid='public.guard_scratch_input_delivery_writer()'::regprocedure",
      );

      for (const [table, cleared] of [
        [
          "scratch_turn_input_captures",
          [
            "execution_assignment_id",
            "assignment_epoch",
            "workspace_id",
            "workspace_generation",
          ],
        ],
        [
          "scratch_turn_input_items",
          ["runtime_object_id", "runtime_object_generation"],
        ],
      ] as const) {
        const branch = guard.prosrc
          .split(`TG_TABLE_NAME = '${table}'`)[1]
          .split("ELSIF TG_TABLE_NAME")[0];
        const expectedList = cleared.map((column) => `'${column}'`).join(",");

        expect(branch, table).toContain(
          `(to_jsonb(NEW) - ARRAY[${expectedList}])`,
        );
        expect(branch, table).toContain(
          `(to_jsonb(OLD) - ARRAY[${expectedList}])`,
        );
      }

      // ON DELETE SET NULL from an un-capable connection MUST succeed and clear paired generation/epoch columns
      const setNullRunId = randomUUID();
      const setNullAssignId = randomUUID();
      const setNullWsId = randomUUID();
      const setNullObjId = randomUUID();
      const setNullCapId = randomUUID();
      const setNullItemId = randomUUID();
      const setNullAttId = randomUUID();

      await fixture.pool.query(
        `INSERT INTO runs (id, run_kind, project_id, status, flow_version, flow_revision, created_by_user_id)
         VALUES ($1, 'scratch', $2, 'Running', 'scratch', 'scratch', $3)`,
        [setNullRunId, projectId, userId],
      );
      await fixture.pool.query(
        `INSERT INTO scratch_runs (run_id, project_id, initial_prompt, base_branch, base_commit, dialog_status, created_by_user_id, visibility)
         VALUES ($1, $2, 'setnull', 'main', $3, 'Running', $4, 'private')`,
        [setNullRunId, projectId, "c".repeat(40), userId],
      );
      await fixture.db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await declareStageDPlacementWriter(tx);
        await tx.execute(
          sql`INSERT INTO execution_assignments (id, run_id, execution_host_id, epoch, state, placement_reason, created_at)
              VALUES (${setNullAssignId}, ${setNullRunId}, ${hostId}, 1, 'active', 'launch', ${now})`,
        );
        await tx.execute(
          sql`INSERT INTO workspaces (id, run_id, project_id, execution_host_id, preparation_assignment_id, ownership_kind, branch, workspace_generation, workspace_input_digest, created_at)
              VALUES (${setNullWsId}, ${setNullRunId}, ${projectId}, ${hostId}, ${setNullAssignId}, 'host_owned', 'setnull-br', 1, ${sha256Hex("sn-ws")}, ${now})`,
        );
      });
      await fixture.pool.query(
        `INSERT INTO execution_runtime_objects
           (id, run_id, execution_host_id, kind, logical_name, mime_type, retention_class, generation, state, declared_size_bytes, declared_sha256)
         VALUES ($1, $2, $3, 'attachment', 'sn.txt', 'text/plain', 'run', 1, 'pending', 8, $4)`,
        [setNullObjId, setNullRunId, hostId, payloadSha],
      );
      await fixture.pool.query(
        `INSERT INTO scratch_turn_input_captures
           (id, run_id, turn_scope_key, actor_user_id, execution_assignment_id, assignment_epoch, workspace_id, workspace_generation, manifest_digest, state, deadline_at)
         VALUES ($1, $2, 'launch', $3, $4, 1, $5, 1, $6, 'staged', $7)`,
        [
          setNullCapId,
          setNullRunId,
          userId,
          setNullAssignId,
          setNullWsId,
          payloadSha,
          deadline,
        ],
      );
      await fixture.pool.query(
        `INSERT INTO scratch_turn_input_items
           (id, capture_id, run_id, ordinal, kind, value, byte_size, sha256, runtime_object_id, runtime_object_generation)
         VALUES ($1, $2, $3, 0, 'uploaded_file', $4, 8, $5, $4, 1)`,
        [setNullItemId, setNullCapId, setNullRunId, setNullObjId, payloadSha],
      );
      await fixture.pool.query(
        `INSERT INTO scratch_attachments
           (id, run_id, ordinal, kind, value, runtime_object_id)
         VALUES ($1, $2, 0, 'uploaded_file', $3, $3)`,
        [setNullAttId, setNullRunId, setNullObjId],
      );
      await uncapable.query(
        `DELETE FROM execution_runtime_objects WHERE id = $1`,
        [setNullObjId],
      );
      await uncapable.query(`DELETE FROM workspaces WHERE id = $1`, [
        setNullWsId,
      ]);
      await uncapable.query(`DELETE FROM execution_assignments WHERE id = $1`, [
        setNullAssignId,
      ]);
      const clearedCap = await fixture.pool.query(
        `SELECT execution_assignment_id, assignment_epoch, workspace_id, workspace_generation
           FROM scratch_turn_input_captures WHERE id = $1`,
        [setNullCapId],
      );

      expect(clearedCap.rows).toEqual([
        {
          execution_assignment_id: null,
          assignment_epoch: null,
          workspace_id: null,
          workspace_generation: null,
        },
      ]);
      const clearedItem = await fixture.pool.query(
        `SELECT runtime_object_id, runtime_object_generation
           FROM scratch_turn_input_items WHERE id = $1`,
        [setNullItemId],
      );

      expect(clearedItem.rows).toEqual([
        { runtime_object_id: null, runtime_object_generation: null },
      ]);
      const clearedAtt = await fixture.pool.query(
        `SELECT runtime_object_id FROM scratch_attachments WHERE id = $1`,
        [setNullAttId],
      );

      expect(clearedAtt.rows).toEqual([{ runtime_object_id: null }]);

      // Declaring writer capability on the same connection allows the write immediately
      await declareWriterCapability(uncapable);
      await uncapable.query(
        `UPDATE execution_runtime_objects SET state = 'deleting' WHERE id = $1`,
        [legacyPendingObjId],
      );
      await uncapable.query(`DELETE FROM runs WHERE id IN ($1, $2)`, [
        legacyOnlyRunId,
        setNullRunId,
      ]);
    } finally {
      await uncapable.end();
    }

    // 7. M1 legacy pre-0507 Pending host-owned Scratch Run (`keyedRunId`) reconciliation:
    //    `keyedRunId` upgraded with `pre_create_stage = NULL`, `pre_create_intent = NULL`.
    //    `reconcileLegacyPendingScratchRuns` classifies it as explicit `blocked`,
    //    excludes it from active Scratch capacity, and `stopScratchWorkbench` safely
    //    transitions it to `Abandoned` (never `Review`) and releases its assignment.
    const classified = await reconcileLegacyPendingScratchRuns(db, {
      runId: keyedRunId,
      now,
    });

    expect(classified).toBe(1);
    const legacyRow = await fixture.pool.query<{
      status: string;
      pre_create_stage: string | null;
      error_message: string | null;
    }>(
      `SELECT r.status, sr.pre_create_stage, sr.error_message
         FROM runs r
         JOIN scratch_runs sr ON sr.run_id = r.id
        WHERE r.id = $1`,
      [keyedRunId],
    );

    expect(legacyRow.rows[0]).toEqual({
      status: "Pending",
      pre_create_stage: "blocked",
      error_message: "legacy_pending_upgrade_blocked",
    });

    // Legacy Pending Run with an existing session.create command reconciles to create_issued.
    const classifiedCreateIssued = await reconcileLegacyPendingScratchRuns(db, {
      runId: createIssuedRunId,
      now,
    });

    expect(classifiedCreateIssued).toBe(1);
    const createIssuedRow = await fixture.pool.query<{
      status: string;
      pre_create_stage: string | null;
      error_message: string | null;
    }>(
      `SELECT r.status, sr.pre_create_stage, sr.error_message
         FROM runs r
         JOIN scratch_runs sr ON sr.run_id = r.id
        WHERE r.id = $1`,
      [createIssuedRunId],
    );

    expect(createIssuedRow.rows[0]).toEqual({
      status: "Pending",
      pre_create_stage: "create_issued",
      error_message: null,
    });

    // Blocked legacy Pending Run MUST NOT hold Scratch capacity once other Runs finish.
    await fixture.pool.query(
      `UPDATE runs SET status = 'Done', ended_at = now() WHERE id IN ($1, $2, $3)`,
      [runningRunId, ordinaryRunId, createIssuedRunId],
    );
    const priorCap = process.env.MAISTER_MAX_CONCURRENT_RUNS;

    process.env.MAISTER_MAX_CONCURRENT_RUNS = "1";
    try {
      const capDecision = await db.transaction((tx) =>
        assertScratchCapacityAvailableInTransaction(tx),
      );

      expect(capDecision.allowed).toBe(true);
      expect(capDecision.liveCount).toBe(0);
    } finally {
      if (priorCap === undefined)
        delete process.env.MAISTER_MAX_CONCURRENT_RUNS;
      else process.env.MAISTER_MAX_CONCURRENT_RUNS = priorCap;
    }

    const stop = () =>
      stopScratchWorkbench(keyedRunId, {
        db: fixture.db,
        requestedBy: userId,
      });

    await expect(stop()).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "run_unavailable" },
    });
    await addProjectMember(fixture.db, { projectId, userId, role: "member" });
    const stopped = await stop();

    expect(stopped).toMatchObject({
      runId: keyedRunId,
      runStatus: "Abandoned",
      dialogStatus: "Abandoned",
      workspaceActive: false,
      stopped: true,
    });
    const assignmentAfterStop = await fixture.pool.query<{ state: string }>(
      `SELECT state FROM execution_assignments WHERE id = $1`,
      [keyedAssignmentId],
    );

    expect(assignmentAfterStop.rows[0]?.state).toBe("released");

    // DELETE FROM runs MUST cascade cleanly without FK RESTRICT failure!
    await fixture.pool.query(`DELETE FROM runs WHERE id = $1`, [ordinaryRunId]);
    const remaining = await fixture.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM scratch_turn_input_captures WHERE run_id = $1`,
      [ordinaryRunId],
    );

    expect(remaining.rows[0]?.count).toBe("0");
  } finally {
    if (predecessorRoot) {
      await rm(predecessorRoot, { recursive: true, force: true });
    }
    await fixture.stop();
  }
}, 180_000);
