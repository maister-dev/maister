import { createHash, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";

import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { expect, it } from "vitest";

import { createMigrationRootBefore } from "@/lib/db/m43-cutover-migration-root";
import { pgErrorOf } from "@/lib/db/pg-error";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import {
  AGENT_PREPARATION_WRITER_CAPABILITY,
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

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

it("DB-SID-04 upgrades populated v1 execution_host_read_relays cleanly and enforces current multi-window invariants", async () => {
  const fixture = await startBarePostgresTestDb({
    databaseName: "stage_d_multi_window_relay_upgrade",
  });
  const migrationsFolder = resolve("lib/db/migrations");
  let predecessorRoot: string | null = null;

  try {
    predecessorRoot = await createMigrationRootBefore(
      migrationsFolder,
      "0506_stage_d_multi_window_relay",
    );
    await migrate(fixture.db, { migrationsFolder: predecessorRoot });
    // Seed historical rows strictly under the pre-0506 writer contract (without 0513/0523 GUCs).
    await fixture.pool.query(
      `SET ${WRITER_CAPABILITY_SETTING} = '${EXECUTION_AB_WRITER_CAPABILITY}'; SET ${TASK_QUALIFICATION_WRITER_SETTING} = '${TASK_QUALIFICATION_WRITER_CAPABILITY}'; SET maister.agent_preparation_writer = '${AGENT_PREPARATION_WRITER_CAPABILITY}'; SET ${TASK_LAUNCH_WRITER_SETTING} = '${TASK_LAUNCH_WRITER_CAPABILITY}'`,
    );

    const hostId = randomUUID();
    const hostKey = `eh_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
    const now = new Date();
    const expires = new Date(now.getTime() + 15_000);

    await fixture.db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.execute(
        sql`INSERT INTO execution_hosts (id, display_name, kind, transport, host_key, readiness)
            VALUES (${hostId}, 'Upgrade Test Host', 'outbound', '{"kind":"outbound"}'::jsonb, ${hostKey}, 'ready')`,
      );
      await tx.execute(
        sql`INSERT INTO execution_host_enrollments (host_id, instance_id, store_id)
            VALUES (${hostId}, 'inst-upgrade', 'store-upgrade')`,
      );
    });

    // Seed active v1 relays across queued/running/done states
    const v1Payload = Buffer.from("v1-single-window-payload");
    const v1Sha = sha256Hex(v1Payload);
    const v1UploadQueuedId = randomUUID();
    const v1UploadRunningId = randomUUID();
    const v1ReadRunningId = randomUUID();
    const v1ReadDoneId = randomUUID();
    const sessionId = randomUUID();

    const makeV1UploadRequest = () =>
      JSON.stringify({
        operation: "uploadRuntimeObject",
        arguments: [randomUUID()],
        transfer: {
          transferId: randomUUID(),
          operation: "uploadRuntimeObject",
          direction: "toHost",
          length: v1Payload.byteLength,
          offset: "0",
          sha256: v1Sha,
          expiresAt: expires.toISOString(),
        },
      });
    const makeV1ReadRequest = () =>
      JSON.stringify({
        operation: "openRuntimeObjectContent",
        arguments: [randomUUID(), null],
        transfer: {
          transferId: randomUUID(),
          operation: "openRuntimeObjectContent",
          direction: "toWeb",
          length: v1Payload.byteLength,
          offset: "0",
          sha256: v1Sha,
          expiresAt: expires.toISOString(),
        },
      });

    await fixture.pool.query(
      `INSERT INTO execution_host_read_relays
         (id, host_id, generation, session_id, owner_gateway_id, requester_gateway_id,
          state, request, result, transfer_bytes, transfer_claimed, created_at, expires_at)
       VALUES
         ($1, $5, 1, $6, 'gw-a', 'gw-b', 'queued', $7::jsonb, NULL, $8, false, $9, $10),
         ($2, $5, 1, $6, 'gw-a', 'gw-b', 'running', $7::jsonb, NULL, $8, true, $9, $10),
         ($3, $5, 1, $6, 'gw-a', 'gw-b', 'running', $11::jsonb, NULL, NULL, true, $9, $10),
         ($4, $5, 1, $6, 'gw-a', 'gw-b', 'done', $11::jsonb, '{"status":200,"body":{"ok":true}}'::jsonb, $8, false, $9, $10)`,
      [
        v1UploadQueuedId,
        v1UploadRunningId,
        v1ReadRunningId,
        v1ReadDoneId,
        hostId,
        sessionId,
        makeV1UploadRequest(),
        v1Payload,
        now,
        expires,
        makeV1ReadRequest(),
      ],
    );

    const v1SnapshotBefore = await fixture.pool.query<{
      id: string;
      row: Record<string, unknown>;
    }>(
      `SELECT id, to_jsonb(r) AS row
         FROM execution_host_read_relays r
        WHERE host_id = $1
        ORDER BY id`,
      [hostId],
    );
    expect(v1SnapshotBefore.rows).toHaveLength(4);

    // Upgrade through the relay and Scratch writer guards, then verify idempotent replay and boot fencing.
    await migrate(fixture.db, { migrationsFolder });
    await migrate(fixture.db, { migrationsFolder });
    await assertPredecessorCannotBoot(fixture.databaseUrl, predecessorRoot);
    await declareCurrentTestDatabaseWriter(fixture);

    // 1. All 4 populated v1 rows survive with unchanged pre-0506 columns and default window_state='single'
    const v1SnapshotAfter = await fixture.pool.query<{
      id: string;
      row: Record<string, unknown>;
    }>(
      `SELECT id, (to_jsonb(r) - ARRAY['attempt_id','window_index','window_offset','window_length','window_sha256','window_state','window_expires_at']) AS row
         FROM execution_host_read_relays r
        WHERE host_id = $1
        ORDER BY id`,
      [hostId],
    );
    expect(v1SnapshotAfter.rows).toEqual(v1SnapshotBefore.rows);

    const upgraded = await fixture.pool.query<{
      id: string;
      attempt_id: string | null;
      window_index: number;
      window_offset: string;
      window_length: number | null;
      window_sha256: string | null;
      window_state: string;
      window_expires_at: Date | null;
    }>(
      `SELECT id, attempt_id, window_index, window_offset, window_length, window_sha256, window_state, window_expires_at
         FROM execution_host_read_relays
        WHERE host_id = $1`,
      [hostId],
    );
    expect(upgraded.rows).toHaveLength(4);
    for (const row of upgraded.rows) {
      expect(row.attempt_id).toBeNull();
      expect(row.window_index).toBe(0);
      expect(row.window_offset).toBe("0");
      expect(row.window_length).toBeNull();
      expect(row.window_sha256).toBeNull();
      expect(row.window_state).toBe("single");
      expect(row.window_expires_at).toBeNull();
    }

    // 2. Partial indexes exist (including eot2. active transferId unique index)
    const indexes = await fixture.pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE tablename = 'execution_host_read_relays'
          AND indexname IN (
            'execution_host_read_relays_active_slots_idx',
            'execution_host_read_relays_window_dispatch_idx',
            'execution_host_read_relays_mw_transfer_uq'
          )`,
    );
    expect(indexes.rows.map((r) => r.indexname).sort()).toEqual([
      "execution_host_read_relays_active_slots_idx",
      "execution_host_read_relays_mw_transfer_uq",
      "execution_host_read_relays_window_dispatch_idx",
    ]);

    // 3. Multi-window v2 lifecycle transitions succeed on one logical relay row
    const v2Id = randomUUID();
    const attemptId = randomUUID();
    const transferId = randomUUID();
    const windowBytes = Buffer.from("window-zero-content");
    const windowSha = sha256Hex(windowBytes);
    const attemptExpires = new Date(now.getTime() + 120_000);
    const windowExpires = new Date(now.getTime() + 20_000);
    const v2Request = JSON.stringify({
      operation: "uploadRuntimeObject",
      arguments: [randomUUID()],
      multiWindow: {
        attemptId,
        totalLength: 26_214_400,
        objectSha256: windowSha,
        generation: 1,
        windowOffer: { transferId },
      },
    });

    // Initial insert matches wss-read-relay.ts: state = 'running', window_state = 'awaiting_producer'
    await fixture.pool.query(
      `INSERT INTO execution_host_read_relays
         (id, host_id, generation, session_id, owner_gateway_id, requester_gateway_id,
          state, request, transfer_bytes, transfer_claimed, created_at, expires_at,
          attempt_id, window_index, window_offset, window_length, window_sha256,
          window_state, window_expires_at)
       VALUES
         ($1, $2, 1, $3, 'gw-a', 'gw-b',
          'running', $4::jsonb, NULL, false, $5, $6,
          $7, 0, 0, NULL, NULL,
          'awaiting_producer', $8)`,
      [v2Id, hostId, sessionId, v2Request, now, attemptExpires, attemptId, windowExpires],
    );

    // window 0 queued + window_ready (produceNextWindow on index 0)
    await fixture.pool.query(
      `UPDATE execution_host_read_relays
          SET state = 'queued',
              window_state = 'window_ready',
              window_length = $2,
              window_sha256 = $3,
              transfer_bytes = $4,
              transfer_claimed = false
        WHERE id = $1`,
      [v2Id, windowBytes.byteLength, windowSha, windowBytes],
    );

    // Duplicate active multi-window transferId MUST fail partial unique index (23505)
    await expect(
      fixture.pool.query(
        `INSERT INTO execution_host_read_relays
           (id, host_id, generation, session_id, owner_gateway_id, requester_gateway_id,
            state, request, transfer_bytes, transfer_claimed, created_at, expires_at,
            attempt_id, window_index, window_offset, window_length, window_sha256,
            window_state, window_expires_at)
         VALUES
           ($1, $2, 1, $3, 'gw-a', 'gw-b',
            'running', $4::jsonb, NULL, false, $5, $6,
            $7, 0, 0, NULL, NULL,
            'awaiting_producer', $8)`,
        [randomUUID(), hostId, sessionId, v2Request, now, attemptExpires, randomUUID(), windowExpires],
      ),
    ).rejects.toSatisfy(
      (err) =>
        pgErrorOf(err)?.code === "23505" &&
        pgErrorOf(err)?.constraint === "execution_host_read_relays_mw_transfer_uq",
    );

    // Verify planner uses execution_host_read_relays_mw_transfer_uq for active eot2 lookup
    const planText = await fixture.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const plan = await tx.execute<{ "QUERY PLAN": unknown }>(
        sql`EXPLAIN (FORMAT JSON)
            SELECT id FROM execution_host_read_relays
             WHERE state IN ('queued', 'running')
               AND window_state <> 'single'
               AND (request->'multiWindow'->'windowOffer'->>'transferId') = ${transferId}`,
      );
      return JSON.stringify(plan.rows);
    });
    expect(planText).toContain("execution_host_read_relays_mw_transfer_uq");

    // Terminal failed multi-window row with the same transferId MUST NOT collide with active row
    await fixture.pool.query(
      `INSERT INTO execution_host_read_relays
         (id, host_id, generation, session_id, owner_gateway_id, requester_gateway_id,
          state, request, transfer_bytes, transfer_claimed, created_at, expires_at,
          attempt_id, window_index, window_offset, window_length, window_sha256,
          window_state, window_expires_at)
       VALUES
         ($1, $2, 1, $3, 'gw-a', 'gw-b',
          'failed', $4::jsonb, NULL, false, $5, $6,
          $7, 0, 0, NULL, NULL,
          'awaiting_producer', NULL)`,
      [randomUUID(), hostId, sessionId, v2Request, now, attemptExpires, randomUUID()],
    );

    // window_ready under running (claimed by gateway pump)
    await fixture.pool.query(
      `UPDATE execution_host_read_relays
          SET state = 'running'
        WHERE id = $1`,
      [v2Id],
    );

    // window_claimed (transfer_claimed = true, transfer_bytes still present until ack)
    await fixture.pool.query(
      `UPDATE execution_host_read_relays
          SET window_state = 'window_claimed',
              transfer_claimed = true
        WHERE id = $1`,
      [v2Id],
    );

    // Exact 25 MiB tail window (index 3, offset 25165824, length 1048576) MUST succeed
    const tailBytes = Buffer.alloc(1_048_576, 7);
    await fixture.pool.query(
      `UPDATE execution_host_read_relays
          SET window_state = 'window_ready',
              window_index = 3,
              window_offset = 25165824,
              window_length = $2,
              window_sha256 = $3,
              transfer_bytes = $4,
              transfer_claimed = false
        WHERE id = $1`,
      [v2Id, tailBytes.byteLength, sha256Hex(tailBytes), tailBytes],
    );

    // awaiting_final_reply (transfer_bytes cleared, transfer_claimed = false)
    await fixture.pool.query(
      `UPDATE execution_host_read_relays
          SET window_state = 'awaiting_final_reply',
              window_length = NULL,
              window_sha256 = NULL,
              transfer_bytes = NULL,
              transfer_claimed = false
        WHERE id = $1`,
      [v2Id],
    );

    // Zero-byte window 0 upload MUST succeed (transfer_bytes = empty bytea, window_length = 0)
    const zeroBytes = Buffer.alloc(0);
    const zeroId = randomUUID();
    await fixture.pool.query(
      `INSERT INTO execution_host_read_relays
         (id, host_id, generation, session_id, owner_gateway_id, requester_gateway_id,
          state, request, transfer_bytes, transfer_claimed, created_at, expires_at,
          attempt_id, window_index, window_offset, window_length, window_sha256,
          window_state, window_expires_at)
       VALUES
         ($1, $2, 1, $3, 'gw-a', 'gw-b',
          'queued', $4::jsonb, $5, false, $6, $7,
          $8, 0, 0, 0, $9,
          'window_ready', $10)`,
      [
        zeroId,
        hostId,
        sessionId,
        JSON.stringify({ operation: "uploadRuntimeObject", arguments: [randomUUID()] }),
        zeroBytes,
        now,
        attemptExpires,
        randomUUID(),
        sha256Hex(zeroBytes),
        windowExpires,
      ],
    );

    // 4. DB-level CHECK rejects > 8 MiB window_length / transfer_bytes and invalid states
    const expectTransferCheckRejection = async (queryPromise: Promise<unknown>) => {
      await expect(queryPromise).rejects.toSatisfy(
        (err) =>
          pgErrorOf(err)?.code === "23514" &&
          pgErrorOf(err)?.constraint === "execution_host_read_relays_transfer_ck",
      );
    };
    const tooLarge = Buffer.alloc(8_388_609);
    await expectTransferCheckRejection(
      fixture.pool.query(
        `UPDATE execution_host_read_relays
            SET window_state = 'window_ready',
                window_index = 0,
                window_offset = 0,
                window_length = $2,
                window_sha256 = $3,
                transfer_bytes = $4,
                transfer_claimed = false
          WHERE id = $1`,
        [v2Id, tooLarge.byteLength, sha256Hex(tooLarge), tooLarge],
      ),
    );

    // window_ready with transfer_claimed = true MUST be rejected
    await expectTransferCheckRejection(
      fixture.pool.query(
        `UPDATE execution_host_read_relays
            SET window_state = 'window_ready',
                window_index = 0,
                window_offset = 0,
                window_length = $2,
                window_sha256 = $3,
                transfer_bytes = $4,
                transfer_claimed = true
          WHERE id = $1`,
        [v2Id, windowBytes.byteLength, windowSha, windowBytes],
      ),
    );

    // window_index > 3 MUST be rejected
    await expectTransferCheckRejection(
      fixture.pool.query(
        `UPDATE execution_host_read_relays
            SET window_index = 4,
                window_offset = 33554432
          WHERE id = $1`,
        [v2Id],
      ),
    );

    // queued + awaiting_producer MUST be rejected
    await expectTransferCheckRejection(
      fixture.pool.query(
        `UPDATE execution_host_read_relays
            SET state = 'queued',
                window_state = 'awaiting_producer',
                window_index = 0,
                window_offset = 0
          WHERE id = $1`,
        [v2Id],
      ),
    );

    // queued + window_ready on window_index > 0 MUST be rejected
    await expectTransferCheckRejection(
      fixture.pool.query(
        `UPDATE execution_host_read_relays
            SET state = 'queued',
                window_state = 'window_ready',
                window_index = 1,
                window_offset = 8388608,
                window_length = $2,
                window_sha256 = $3,
                transfer_bytes = $4,
                transfer_claimed = false
          WHERE id = $1`,
        [v2Id, windowBytes.byteLength, windowSha, windowBytes],
      ),
    );

    // active multi-window with NULL window_expires_at MUST be rejected
    await expectTransferCheckRejection(
      fixture.pool.query(
        `UPDATE execution_host_read_relays
            SET window_expires_at = NULL
          WHERE id = $1`,
        [v2Id],
      ),
    );

    // window_expires_at > expires_at MUST be rejected
    await expectTransferCheckRejection(
      fixture.pool.query(
        `UPDATE execution_host_read_relays
            SET window_expires_at = expires_at + interval '1 second'
          WHERE id = $1`,
        [v2Id],
      ),
    );

    // window_offset != window_index * 8388608 MUST be rejected
    await expectTransferCheckRejection(
      fixture.pool.query(
        `UPDATE execution_host_read_relays
            SET window_index = 1,
                window_offset = 0
          WHERE id = $1`,
        [v2Id],
      ),
    );

    // window_index > 0 with window_length = 0 MUST be rejected
    await expectTransferCheckRejection(
      fixture.pool.query(
        `UPDATE execution_host_read_relays
            SET window_state = 'window_ready',
                window_index = 1,
                window_offset = 8388608,
                window_length = 0,
                window_sha256 = $2,
                transfer_bytes = $3,
                transfer_claimed = false
          WHERE id = $1`,
        [v2Id, sha256Hex(zeroBytes), zeroBytes],
      ),
    );

    // window_offset + window_length > 26214400 (25 MiB) MUST be rejected
    const over25MiB = Buffer.alloc(1_048_577, 9);
    await expectTransferCheckRejection(
      fixture.pool.query(
        `UPDATE execution_host_read_relays
            SET window_state = 'window_ready',
                window_index = 3,
                window_offset = 25165824,
                window_length = $2,
                window_sha256 = $3,
                transfer_bytes = $4,
                transfer_claimed = false
          WHERE id = $1`,
        [v2Id, over25MiB.byteLength, sha256Hex(over25MiB), over25MiB],
      ),
    );

    // window_length IS NOT NULL when transfer_bytes IS NULL MUST be rejected (active and terminal)
    await expectTransferCheckRejection(
      fixture.pool.query(
        `UPDATE execution_host_read_relays
            SET window_length = $2,
                window_sha256 = $3
          WHERE id = $1`,
        [v2Id, windowBytes.byteLength, windowSha],
      ),
    );
    await expectTransferCheckRejection(
      fixture.pool.query(
        `UPDATE execution_host_read_relays
            SET state = 'failed',
                window_length = $2,
                window_sha256 = $3,
                transfer_bytes = NULL,
                transfer_claimed = false
          WHERE id = $1`,
        [v2Id, windowBytes.byteLength, windowSha],
      ),
    );
  } finally {
    if (predecessorRoot) await rm(predecessorRoot, { recursive: true, force: true });
    await fixture.stop();
  }
}, 180_000);
