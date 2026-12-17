import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { expect, it } from "vitest";

import { assertPredecessorCannotBoot } from "@/test-support/predecessor-boot";
import { createMigrationRootThrough } from "@/lib/db/m43-cutover-migration-root";
import { nextRetainedWorkspaceFence } from "@/lib/execution-host/workspace-retained-operation";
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

it("IT-RPC-11 upgrades the physical fence of a 0509 owner even when its last command failed", async () => {
  const database = await startBarePostgresTestDb({ databaseName: "retained_fences" });
  const { db, pool } = database;
  const migrationsFolder = resolve("lib/db/migrations");
  const predecessor = await createMigrationRootThrough(migrationsFolder, "0509_scratch_input_composite_ownership");
  try {
    await migrate(db, { migrationsFolder: predecessor });
    await declareCurrentTestDatabaseWriter(database);
    const projectId = await seedProject(db);
    const runId = await seedRun(db, { projectId, status: "Running" });
    const { id: hostId } = await seedLocalHost(db);
    const assignment = await db.transaction((tx) => mintAssignment(tx, { runId, hostId, reason: "launch" }));
    const workspaceId = randomUUID();
    const handle = "ws_" + randomUUID().replaceAll("-", "");
    const claimId = randomUUID();
    await pool.query("UPDATE execution_assignments SET execution_workspace_id=$1 WHERE id=$2", [handle, assignment.id]);
    await pool.query(
      `INSERT INTO workspaces(id, run_id, project_id, branch, ownership_kind, execution_host_id,
        preparation_assignment_id, workspace_generation, workspace_input_digest, execution_workspace_id,
        promotion_state, promotion_attempt_id, promotion_claimed_at)
      VALUES ($1,$2,$3,'fixture','host_owned',$4,$5,1,$6,$7,'claiming',$8,now())`,
      [workspaceId, runId, projectId, hostId, assignment.id, "a".repeat(64), handle, claimId],
    );
    const command = await insertCommand(db, {
      assignmentId: assignment.id, hostId, runId, assignmentEpoch: assignment.epoch,
      kind: "workspace.publish", targetSessionId: handle, maxAttempts: 3, driverless: true,
      payload: {
        fence: 41, generation: 1, claimId, publication: "push",
        expected: { head: "b".repeat(40), remoteId: projectId, targetRef: "refs/heads/topic", priorTarget: null },
      },
    });
    await pool.query("UPDATE execution_commands SET state='failed', completed_at=now() WHERE id=$1", [command.id]);
    await migrate(db, { migrationsFolder });
    const upgraded = drizzle(pool, { schema });
    expect(await upgraded.transaction((tx) => nextRetainedWorkspaceFence(tx, hostId, handle))).toBe(42);
    await expect(pool.query("UPDATE workspaces SET retained_fence=0 WHERE id=$1", [workspaceId]))
      .rejects.toMatchObject({ constraint: "retained_workspace_fence_regression" });
  } finally {
    await database.stop();
    await rm(predecessor, { recursive: true, force: true });
  }
}, 180_000);

it("IT-RPC-11 IT-EDGE-RPC-07 upgrades Pending agents and fences Git writes under an ancestor Stop", async () => {
  const database = await startBarePostgresTestDb({ databaseName: "addressed_stop" });
  const { db, pool } = database;
  const migrationsFolder = resolve("lib/db/migrations");
  const predecessor = await createMigrationRootThrough(migrationsFolder, "0510_retained_workspace_fences");
  try {
    await migrate(db, { migrationsFolder: predecessor });
    await declareCurrentTestDatabaseWriter(database);
    const projectId = await seedProject(db);
    const { id: hostId } = await seedLocalHost(db);
    const reserve = async (runKind: "agent" | "flow" | "scratch", handle: string | null) => {
      const runId = await seedRun(db, { projectId, status: handle ? "Running" : "Pending", runKind });
      const assignment = await db.transaction((tx) => mintAssignment(tx, { runId, hostId, reason: "launch" }));
      if (handle) await pool.query("UPDATE execution_assignments SET execution_workspace_id=$1 WHERE id=$2", [handle, assignment.id]);
      await pool.query(
        `INSERT INTO workspaces(id, run_id, project_id, branch, ownership_kind, execution_host_id,
          preparation_assignment_id, workspace_generation, workspace_input_digest, execution_workspace_id)
        VALUES ($1,$2,$3,'fixture','host_owned',$4,$5,1,$6,$7)`,
        [randomUUID(), runId, projectId, hostId, assignment.id, "a".repeat(64), handle],
      );
      return { runId, assignment };
    };
    const agent = await reserve("agent", null);
    await pool.query("UPDATE runs SET agent_kind='code_delivery',agent_workspace='worktree' WHERE id=$1", [agent.runId]);
    const scratch = await reserve("scratch", null);
    const parent = await reserve("flow", null);
    const handle = "ws_" + randomUUID().replaceAll("-", "");
    const child = await reserve("flow", handle);
    await pool.query("UPDATE runs SET parent_run_id=$1 WHERE id=$2", [parent.runId, child.runId]);
    const stop = (assignmentId: string) => pool.query(
      `UPDATE execution_assignments SET addressed_stop_requested_at=clock_timestamp(),
        addressed_stop_requested_by='operator' WHERE id=$1`, [assignmentId],
    );
    const checkpoint = () => pool.query(
      `INSERT INTO execution_commands(id,run_id,execution_assignment_id,execution_host_id,
        assignment_epoch,kind,target_session_id,payload,max_attempts)
       VALUES ($1,$2,$3,$4,$5,'workspace.checkpoint',$6,'{"generation":1}',3)`,
      [randomUUID(), child.runId, child.assignment.id, hostId, child.assignment.epoch, handle],
    );
    await expect(stop(agent.assignment.id)).rejects.toMatchObject({ constraint: "addressed_stop_workspace_owner_required" });
    await stop(parent.assignment.id);
    await checkpoint();
    await migrate(db, { migrationsFolder });
    await stop(scratch.assignment.id);
    await expect.soft(checkpoint()).rejects.toMatchObject({ constraint: "addressed_stop_pending" });
    await stop(agent.assignment.id);
    const unrelated = await reserve("agent", null);
    await expect(stop(unrelated.assignment.id)).rejects.toMatchObject({ constraint: "addressed_stop_workspace_owner_required" });
  } finally {
    await database.stop();
    await rm(predecessor, { recursive: true, force: true });
  }
}, 180_000);

it("IT-RPS-01 IT-RPS-11 IT-RPS-12 rejects a 0512 reader after upgrade and preserves local paths and retry fingerprints", async () => {
  const database = await startBarePostgresTestDb({ databaseName: "project_source_upgrade" });
  const { db, pool } = database;
  const migrationsFolder = resolve("lib/db/migrations");
  const predecessor = await createMigrationRootThrough(migrationsFolder, "0512_positive_workspace_disposal");
  try {
    await migrate(db, { migrationsFolder: predecessor });
    await declareCurrentTestDatabaseWriter(database);
    const projectId = await seedProject(db);
    const runId = await seedRun(db, { projectId, runKind: "agent", agentWorkspace: "worktree" });
    const parent = (await pool.query<{ repo_path: string }>("SELECT repo_path FROM projects WHERE id=$1", [projectId])).rows[0];
    await pool.query(`INSERT INTO workspaces(id,run_id,project_id,branch,worktree_path,parent_repo_path,base_commit,base_branch)
      VALUES ($1,$2,$3,'fixture','/tmp/fixture-worktree',$4,$5,'main')`,
      [randomUUID(), runId, projectId, parent.repo_path, "d".repeat(40)]);
    const read = async () => (await pool.query<{ witness: { repositorySha256: string } }>(
      "SELECT project_worktree_retry_source($1) AS witness", [runId])).rows[0].witness;
    const before = await read();
    expect(before.repositorySha256).toMatch(/^[a-f0-9]{64}$/);
    await migrate(db, { migrationsFolder });
    await assertPredecessorCannotBoot(database.databaseUrl, predecessor);
    expect(await read()).toEqual(before);
    const upgraded = await pool.query("SELECT source_kind,repo_path,source_locator_digest,managed_checkout_generation FROM projects WHERE id=$1", [projectId]);
    expect(upgraded.rows).toEqual([{ source_kind: "local", repo_path: parent.repo_path, source_locator_digest: null, managed_checkout_generation: 0 }]);
    await expect(pool.query("INSERT INTO projects(id,slug,name,task_key,repo_path) VALUES ('duplicate','dup','dup','DUP',$1)", [parent.repo_path]))
      .rejects.toMatchObject({ code: "23505" });
  } finally {
    await database.stop();
    await rm(predecessor, { recursive: true, force: true });
  }
}, 180_000);
