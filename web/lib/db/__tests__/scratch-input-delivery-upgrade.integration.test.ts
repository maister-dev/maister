import { createHash, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";

import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { expect, it } from "vitest";

import { createMigrationRootBefore } from "@/lib/db/m43-cutover-migration-root";
import { pgErrorOf } from "@/lib/db/pg-error";
import {
  declareStageDHostRegistryWriter,
  declareStageDPlacementWriter,
} from "@/lib/db/stage-d-writer-capability";
import {
  declareCurrentTestDatabaseWriter,
  startBarePostgresTestDb,
} from "@/test-support/pg-container";
import { reconcileLegacyPendingScratchRuns } from "@/lib/scratch-runs/pending-recovery";
import { stopScratchWorkbench } from "@/lib/scratch-runs/service";
import { assertScratchCapacityAvailableInTransaction } from "@/lib/scheduler";

function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

it("DB-SID-05 upgrades populated pre-0507 scratch_runs and scratch_attachments cleanly and enforces 0507 invariants", async () => {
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
    await declareCurrentTestDatabaseWriter(fixture);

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
    const keyedRunId = randomUUID();
    const runningRunId = randomUUID();
    const ordinaryRunId = randomUUID();
    const keyedAssignmentId = randomUUID();
    const keyedWorkspaceId = randomUUID();
    const launchDigest = sha256Hex("product-launch-digest");

    await fixture.pool.query(
      `INSERT INTO runs (id, run_kind, project_id, status, flow_version, flow_revision, created_by_user_id)
       VALUES
         ($1, 'scratch', $4, 'Pending', 'scratch', 'scratch', $5),
         ($2, 'scratch', $4, 'Running', 'scratch', 'scratch', $5),
         ($3, 'scratch', $4, 'Running', 'scratch', 'scratch', $5)`,
      [keyedRunId, runningRunId, ordinaryRunId, projectId, userId],
    );
    await fixture.db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await declareStageDPlacementWriter(tx);
      await tx.execute(
        sql`INSERT INTO execution_assignments
              (id, run_id, execution_host_id, epoch, state, placement_reason, created_at)
            VALUES (${keyedAssignmentId}, ${keyedRunId}, ${hostId}, 1, 'active', 'launch', ${now})`,
      );
      await tx.execute(
        sql`UPDATE runs SET execution_assignment_id = ${keyedAssignmentId} WHERE id = ${keyedRunId}`,
      );
      await tx.execute(
        sql`INSERT INTO workspaces
              (id, run_id, project_id, execution_host_id, preparation_assignment_id, ownership_kind, branch, workspace_generation, workspace_input_digest, created_at)
            VALUES (${keyedWorkspaceId}, ${keyedRunId}, ${projectId}, ${hostId}, ${keyedAssignmentId}, 'host_owned', 'scratch-branch', 1, ${sha256Hex("ws-input")}, ${now})`,
      );
    });

    await fixture.pool.query(
      `INSERT INTO scratch_runs
         (run_id, project_id, initial_prompt, launch_key, launch_digest, base_branch, base_commit, dialog_status, created_by_user_id, visibility)
       VALUES
         ($1, $4, 'Product launch prompt', 'prod-key-1', $5, 'main', $6, 'Starting', $7, 'private'),
         ($2, $4, 'Legacy running prompt', NULL, NULL, 'main', $6, 'Running', $7, 'project'),
         ($3, $4, 'Ordinary private prompt', NULL, NULL, 'main', $6, 'Running', $7, 'private')`,
      [
        keyedRunId,
        runningRunId,
        ordinaryRunId,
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

    // Apply 0507_scratch_input_delivery
    await migrate(fixture.db, { migrationsFolder });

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
    expect(legacyAtts.rows.every((r) => r.runtime_object_id === null)).toBe(true);
    expect(legacyAtts.rows.every((r) => r.storage_path?.startsWith("/legacy/"))).toBe(true);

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
    ).rejects.toSatisfy((err: unknown) => pgErrorOf(err)?.code === "23514");

    // 3. Security invariant: launch_request_id MUST NOT satisfy guard_project_token_run_origin for product_scratch!
    const tokenExpiresAt = new Date(now.getTime() + 3_600_000);
    await expect(
      fixture.pool.query(
        `INSERT INTO project_tokens
           (id, project_id, name, token_hash, prefix, scopes, origin_kind, bound_run_id, owner_user_id, created_by, expires_at)
         VALUES ($1, $2, 'forged-product', $3, 'mst_f', '["product_artifact:publish"]'::jsonb, 'product_scratch', $4, $5, $5, $6)`,
        [randomUUID(), projectId, sha256Hex("tok-forged"), ordinaryRunId, userId, tokenExpiresAt],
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
      [randomUUID(), projectId, sha256Hex("tok-legit"), keyedRunId, userId, tokenExpiresAt],
    );

    // 4. guard_addressed_stop_owner now permits Scratch host_owned stop, and guard_addressed_stop_before_execution blocks runtime_object.{reserve,upload}!
    await fixture.pool.query(
      `UPDATE execution_assignments
          SET addressed_stop_requested_at = $1,
              addressed_stop_requested_by = $2
        WHERE id = $3`,
      [now, userId, keyedAssignmentId],
    );
    for (const kind of ["runtime_object.reserve", "runtime_object.upload"] as const) {
      await expect(
        fixture.pool.query(
          `INSERT INTO execution_commands
             (id, run_id, execution_host_id, execution_assignment_id, assignment_epoch, kind, state, attempts, max_attempts, payload)
           VALUES ($1, $2, $3, $4, 1, $5, 'queued', 0, 3, '{}'::jsonb)`,
          [randomUUID(), keyedRunId, hostId, keyedAssignmentId, kind],
        ),
      ).rejects.toSatisfy(
        (err: unknown) => pgErrorOf(err)?.constraint === "addressed_stop_pending",
      );
    }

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
      [objId, ordinaryRunId, hostId, ordinaryAssignmentId, payloadBytes.byteLength, payloadSha],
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
      [itemId, captureId, ordinaryRunId, objId, payloadBytes.byteLength, payloadSha],
    );
    await fixture.pool.query(
      `INSERT INTO scratch_turn_input_bytes (item_id, run_id, bytes, sha256)
       VALUES ($1, $2, $3, $4)`,
      [itemId, ordinaryRunId, payloadBytes, payloadSha],
    );
    await fixture.pool.query(
      `INSERT INTO scratch_attachments
         (id, run_id, message_id, ordinal, kind, value, file_name, mime_type, byte_size, sha256, runtime_object_id)
       VALUES ($1, $2, NULL, 0, 'uploaded_file', $3, 'doc.txt', 'text/plain', $4, $5, $3)`,
      [randomUUID(), ordinaryRunId, objId, payloadBytes.byteLength, payloadSha],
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

    // 6. M2 cross-Run ownership constraints (migration 0509):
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
           (id, capture_id, run_id, ordinal, kind, value, runtime_object_id)
         VALUES ($1, $2, $3, 0, 'uploaded_file', $4, $4)`,
        [randomUUID(), runningCaptureId, runningRunId, objId],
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

    // 7. M1 legacy pre-0507 Pending host-owned Scratch Run (`keyedRunId`) reconciliation:
    //    `keyedRunId` upgraded with `pre_create_stage = NULL`, `pre_create_intent = NULL`.
    //    `reconcileLegacyPendingScratchRuns` classifies it as explicit `blocked`,
    //    excludes it from active Scratch capacity, and `stopScratchWorkbench` safely
    //    transitions it to `Abandoned` (never `Review`) and releases its assignment.
    const classified = await reconcileLegacyPendingScratchRuns(
      fixture.db as never,
      { runId: keyedRunId, now },
    );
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

    // Blocked legacy Pending Run MUST NOT hold Scratch capacity once other Runs finish.
    await fixture.pool.query(
      `UPDATE runs SET status = 'Done', ended_at = now() WHERE id IN ($1, $2)`,
      [runningRunId, ordinaryRunId],
    );
    const priorCap = process.env.MAISTER_MAX_CONCURRENT_RUNS;
    process.env.MAISTER_MAX_CONCURRENT_RUNS = "1";
    try {
      const capDecision = await fixture.db.transaction((tx) =>
        assertScratchCapacityAvailableInTransaction(tx as never),
      );
      expect(capDecision.allowed).toBe(true);
      expect(capDecision.liveCount).toBe(0);
    } finally {
      if (priorCap === undefined) delete process.env.MAISTER_MAX_CONCURRENT_RUNS;
      else process.env.MAISTER_MAX_CONCURRENT_RUNS = priorCap;
    }

    const stopped = await stopScratchWorkbench(keyedRunId, {
      db: fixture.db as never,
    });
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
}, 60_000);
