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
  declareCurrentTestDatabaseWriter,
  startBarePostgresTestDb,
} from "@/test-support/pg-container";

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

it("DB-SID-04 upgrades populated v1 execution_host_read_relays cleanly and enforces 0506 multi-window invariants", async () => {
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
    await declareCurrentTestDatabaseWriter(fixture);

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

    // Upgrade through 0506_stage_d_multi_window_relay
    await migrate(fixture.db, { migrationsFolder });

    // 1. All 4 populated v1 rows survive with default window_state='single'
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

    // 2. Partial indexes exist
    const indexes = await fixture.pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE tablename = 'execution_host_read_relays'
          AND indexname IN (
            'execution_host_read_relays_active_slots_idx',
            'execution_host_read_relays_window_dispatch_idx'
          )`,
    );
    expect(indexes.rows.map((r) => r.indexname).sort()).toEqual([
      "execution_host_read_relays_active_slots_idx",
      "execution_host_read_relays_window_dispatch_idx",
    ]);

    // 3. Multi-window v2 lifecycle transitions succeed on one logical relay row
    const v2Id = randomUUID();
    const attemptId = randomUUID();
    const windowBytes = Buffer.from("window-zero-content");
    const windowSha = sha256Hex(windowBytes);
    const attemptExpires = new Date(now.getTime() + 120_000);
    const windowExpires = new Date(now.getTime() + 20_000);
    const v2Request = JSON.stringify({
      operation: "uploadRuntimeObject",
      arguments: [randomUUID()],
    });

    // awaiting_producer (no transfer_bytes yet)
    await fixture.pool.query(
      `INSERT INTO execution_host_read_relays
         (id, host_id, generation, session_id, owner_gateway_id, requester_gateway_id,
          state, request, transfer_bytes, transfer_claimed, created_at, expires_at,
          attempt_id, window_index, window_offset, window_length, window_sha256,
          window_state, window_expires_at)
       VALUES
         ($1, $2, 1, $3, 'gw-a', 'gw-b',
          'queued', $4::jsonb, NULL, false, $5, $6,
          $7, 0, 0, NULL, NULL,
          'awaiting_producer', $8)`,
      [v2Id, hostId, sessionId, v2Request, now, attemptExpires, attemptId, windowExpires],
    );

    // window_ready (transfer_bytes matches window_length, transfer_claimed = false)
    await fixture.pool.query(
      `UPDATE execution_host_read_relays
          SET state = 'running',
              window_state = 'window_ready',
              window_length = $2,
              window_sha256 = $3,
              transfer_bytes = $4,
              transfer_claimed = false
        WHERE id = $1`,
      [v2Id, windowBytes.byteLength, windowSha, windowBytes],
    );

    // window_claimed (transfer_claimed = true, transfer_bytes still present until ack)
    await fixture.pool.query(
      `UPDATE execution_host_read_relays
          SET window_state = 'window_claimed',
              transfer_claimed = true
        WHERE id = $1`,
      [v2Id],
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

    // 4. DB-level CHECK rejects > 8 MiB window_length / transfer_bytes and invalid states
    const tooLarge = Buffer.alloc(8_388_609);
    await expect(
      fixture.pool.query(
        `UPDATE execution_host_read_relays
            SET window_state = 'window_ready',
                window_length = $2,
                window_sha256 = $3,
                transfer_bytes = $4,
                transfer_claimed = false
          WHERE id = $1`,
        [v2Id, tooLarge.byteLength, sha256Hex(tooLarge), tooLarge],
      ),
    ).rejects.toSatisfy((err) => pgErrorOf(err)?.code === "23514");

    // window_ready with transfer_claimed = true MUST be rejected
    await expect(
      fixture.pool.query(
        `UPDATE execution_host_read_relays
            SET window_state = 'window_ready',
                window_length = $2,
                window_sha256 = $3,
                transfer_bytes = $4,
                transfer_claimed = true
          WHERE id = $1`,
        [v2Id, windowBytes.byteLength, windowSha, windowBytes],
      ),
    ).rejects.toSatisfy((err) => pgErrorOf(err)?.code === "23514");

    // window_index > 3 MUST be rejected
    await expect(
      fixture.pool.query(
        `UPDATE execution_host_read_relays
            SET window_index = 4
          WHERE id = $1`,
        [v2Id],
      ),
    ).rejects.toSatisfy((err) => pgErrorOf(err)?.code === "23514");
  } finally {
    if (predecessorRoot) await rm(predecessorRoot, { recursive: true, force: true });
    await fixture.stop();
  }
}, 90_000);
