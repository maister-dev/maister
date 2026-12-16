import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { expect, it } from "vitest";

import { createMigrationRootThrough } from "@/lib/db/m43-cutover-migration-root";
import { mintAssignment } from "@/lib/execution-host/assignments";
import * as schema from "@/lib/db/schema";
import { evaluateRuntimeObjectHold } from "@/lib/execution-host/runtime-object-holds";
import { storePrivateRequest } from "@/lib/execution-host/private-command-request";
import { readPrivateLedgerRequest } from "@/lib/execution-host/transports/ledger-control";
import {
  getCommand,
  insertCommand,
  insertPrivateCommand,
} from "@/lib/execution-host/commands";
import {
  seedLocalHost,
  seedProject,
  seedRun,
} from "@/test-support/execution-host-seed";
import {
  createTestPool,
  closeTestPool,
  declareCurrentTestDatabaseWriter,
  startBarePostgresTestDb,
} from "@/test-support/pg-container";

it("IT-RPC-02 IT-EDGE-RPC-02 preserves populated 0507 and refuses fabricated private request evidence", async () => {
  const database = await startBarePostgresTestDb({
    databaseName: "private_command_requests",
  });
  const { db, pool } = database;
  const migrationsFolder = resolve("lib/db/migrations");
  const predecessor = await createMigrationRootThrough(
    migrationsFolder,
    "0507_scratch_input_delivery",
  );

  try {
    await migrate(db, { migrationsFolder: predecessor });
    await declareCurrentTestDatabaseWriter(database);
    const projectId = await seedProject(db);
    const runId = await seedRun(db, { projectId, status: "Running" });
    const { id: hostId } = await seedLocalHost(db);
    const assignment = await db.transaction((tx) =>
      mintAssignment(tx, { runId, hostId, reason: "launch" }),
    );
    const owner = {
      runId,
      hostId,
      assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
      targetSessionId: randomUUID(),
      maxAttempts: 3,
    };
    const steer = {
      parentCommandId: randomUUID(),
      contentBlocks: [{ type: "text", text: "privacy-canary-не-для-журнала" }],
    };
    const legacy = await insertCommand(db, {
      ...owner,
      kind: "session.steer",
      payload: steer,
    });

    await migrate(db, { migrationsFolder });
    expect(await getCommand(db, legacy.id)).toEqual(legacy);
    expect(JSON.stringify(legacy)).not.toContain("privacy-canary");
    expect(
      (
        await pool.query(
          "SELECT to_regclass('execution_command_requests') AS name",
        )
      ).rows[0].name,
    ).toBe("execution_command_requests");
    expect(
      (await pool.query("SELECT command_id FROM execution_command_requests"))
        .rows,
    ).toEqual([]);
    await expect(
      pool.query(
        "INSERT INTO execution_command_requests (command_id,kind,request_sha256,payload) VALUES ($1,$2,$3,$4)",
        [legacy.id, legacy.kind, "a".repeat(64), steer],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    const sibling = createTestPool({ connectionString: database.databaseUrl });

    try {
      const replica = drizzle(sibling, { schema });
      const publication = {
        action: "open_pr",
        remote: "origin",
        headRef: "refs/heads/test",
        baseRef: "refs/heads/main",
        repoIdentity: "example.test/team/project",
        title: "Review",
        body: "privacy-canary-issue",
        draft: true,
        expectedHead: "c".repeat(40),
      };
      const distribution = {
        refId: "github",
        packageName: "@scope/server",
        registryName: "scope/server",
        version: "1.0.0",
        executable: "privacy-canary-executable",
        runtime: "node",
        artifactDigest: "e".repeat(64),
        integrity: "sha512-" + Buffer.alloc(64).toString("base64"),
      };
      const cases = [
        {
          kind: "session.steer",
          payload: steer,
          targetSessionId: owner.targetSessionId,
        },
        { kind: "mcp.prepare", payload: distribution, targetSessionId: null },
        {
          kind: "workspace.publication",
          payload: publication,
          targetSessionId: "ws_" + "1".repeat(32),
        },
      ] as const;

      await expect(
        readPrivateLedgerRequest(replica, legacy),
      ).rejects.toMatchObject({
        details: { reason: "private_request_missing" },
      });
      // Even a no-op UPDATE creates a fresh xmin. It must not make a legacy request eligible.
      await expect(
        replica.transaction(async (tx) => {
          await tx
            .update(schema.executionCommands)
            .set({ updatedAt: new Date() })
            .where(eq(schema.executionCommands.id, legacy.id));
          await storePrivateRequest(tx, legacy, steer);
        }),
      ).rejects.toMatchObject({
        details: { reason: "private_request_rejected" },
      });
      for (const entry of cases) {
        const issued = await insertPrivateCommand(db, { ...owner, ...entry });

        expect(JSON.stringify(issued)).not.toContain("privacy-canary");
        const row = await getCommand(replica, issued.id);

        if (!row) throw new Error("The command was not committed");
        await expect(readPrivateLedgerRequest(replica, row)).resolves.toEqual(
          entry.payload,
        );
        await expect(
          readPrivateLedgerRequest(replica, {
            ...row,
            assignmentEpoch: row.assignmentEpoch + 1,
          }),
        ).rejects.toMatchObject({
          details: { reason: "private_request_mismatch" },
        });
        for (const statement of [
          "UPDATE execution_command_requests SET command_id = gen_random_uuid()::text WHERE command_id=$1",
          "UPDATE execution_command_requests SET payload='{}' WHERE command_id=$1",
          "UPDATE execution_commands SET target_session_id = 'another' WHERE id=$1",
          "DELETE FROM execution_command_requests WHERE command_id=$1",
          "DELETE FROM execution_commands WHERE id=$1",
        ]) {
          await expect(
            sibling.query(statement, [issued.id]),
          ).rejects.toMatchObject({ code: "23514" });
        }
        await sibling.query(
          "UPDATE execution_commands SET state='failed', completed_at=now() WHERE id=$1",
          [issued.id],
        );
        await sibling.query(
          "UPDATE execution_commands SET retired_at=now(), payload='{}' WHERE id=$1",
          [issued.id],
        );
        await expect(readPrivateLedgerRequest(db, row)).rejects.toMatchObject({
          details: { reason: "private_request_missing" },
        });
      }
      await expect(
        sibling.query(
          "UPDATE execution_commands SET payload=payload || '{\"privateRequestVersion\":1}'::jsonb WHERE id=$1",
          [legacy.id],
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "private_command_identity",
      });
      await expect(
        replica.transaction(async (tx) => {
          await tx.insert(schema.executionCommands).values({
            ...legacy,
            id: randomUUID(),
            payload: { ...legacy.payload, privateRequestVersion: 1 },
          });
        }),
      ).rejects.toMatchObject({
        cause: { code: "23514", constraint: "private_request_required" },
      });
      const [object] = await replica
        .insert(schema.executionRuntimeObjects)
        .values({
          id: randomUUID(),
          runId,
          executionHostId: hostId,
          executionAssignmentId: assignment.id,
          assignmentEpoch: assignment.epoch,
          generation: 1,
          retentionClass: "ephemeral",
          state: "available",
          logicalName: "input",
          mimeType: "text/plain",
          kind: "generated_artifact",
          sha256: "e".repeat(64),
          sizeBytes: 12n,
          sealedAt: new Date(),
          expiresAt: new Date(Date.now() + 60_000),
        })
        .returning();
      const steerObject = (objectId: string) =>
        insertPrivateCommand(replica, {
          ...owner,
          kind: "session.steer",
          payload: {
            ...steer,
            contentBlocks: [
              { type: "runtime_object", objectId, name: "input" },
            ],
          },
        });

      await expect(steerObject(randomUUID())).rejects.toMatchObject({
        details: {
          reason: "private_request_rejected",
          constraint: "private_command_object_owner",
        },
      });
      const open = await steerObject(object.id);

      expect(await evaluateRuntimeObjectHold(replica, object)).toBe(
        "open_command",
      );
      await sibling.query(
        "UPDATE execution_commands SET state='failed', completed_at=now() WHERE id=$1",
        [open.id],
      );
      expect(await evaluateRuntimeObjectHold(replica, object)).toBeNull();
      const refused = randomUUID();

      await expect(
        insertPrivateCommand(db, {
          ...owner,
          id: refused,
          kind: "workspace.publication",
          payload: { ...publication, credential: "credential-canary" },
        }),
      ).rejects.toMatchObject({
        details: { reason: "private_request_invalid" },
      });
      expect(await getCommand(replica, refused)).toBeNull();
    } finally {
      await closeTestPool(sibling);
    }
  } finally {
    await database.stop();
    await rm(predecessor, { recursive: true, force: true });
  }
}, 180_000);
