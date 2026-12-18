import { createHash, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";

import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";

import { createMigrationRootThrough } from "@/lib/db/m43-cutover-migration-root";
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
import { executionHostEnrollments, executionHostProjectGrants, executionHosts } from "@/lib/db/schema";
import { seedProject, seedRun } from "@/test-support/execution-host-seed";
import {
  declareCurrentTestDatabaseWriter,
  startBarePostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const migrationsFolder = resolve("lib/db/migrations");
const digest = "a".repeat(64);
const hostId = randomUUID();
const actorId = randomUUID();
const objectId = randomUUID();
const ticket = randomUUID();
const setupId = randomUUID();
const projectionId = randomUUID();
let fixture: StartedPostgresTestDb;
let projectId: string;

async function upgradeThrough(tag: string): Promise<void> {
  const root = await createMigrationRootThrough(migrationsFolder, tag);
  try {
    await migrate(fixture.db, { migrationsFolder: root });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function seedHistoricalOwners(): Promise<void> {
  const { pool, db } = fixture;
  projectId = await seedProject(db);
  await pool.query("INSERT INTO users (id,email) VALUES ($1,'upgrade@example.test')", [actorId]);
  await pool.query(
    `INSERT INTO project_config_persist_operations
      (id,project_id,actor_user_id,repository_key,snapshot,snapshot_digest,expires_at)
      VALUES ('config',$1,$2,'local','{}',$3,now()+interval '1 hour')`,
    [projectId, actorId, digest],
  );
  await pool.query(
    `INSERT INTO project_config_push_intents
      (id,operation_id,project_id,actor_user_id,snapshot,snapshot_digest,expires_at)
      VALUES ('push','config',$1,$2,'{}',$3,now()+interval '1 hour')`,
    [projectId, actorId, digest],
  );
  await pool.query(
    `INSERT INTO project_flow_link_publications(operation_id,project_id,flow_ref_id,workspace_root)
      VALUES ('local',$1,'flow','/tmp/local')`, [projectId],
  );
  await pool.query(
    `INSERT INTO project_dependency_setup_receipts(material_key,physical_key,status,claim_token)
      VALUES ('local','local','succeeded','original')`,
  );
  await db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.insert(executionHosts).values({
      id: hostId, hostKey: "eh_" + hostId.replaceAll("-", ""),
      kind: "outbound", displayName: "Upgrade", transport: { kind: "outbound" },
    });
    await tx.insert(executionHostEnrollments).values({ hostId, storeId: "store", instanceId: randomUUID() });
    await tx.insert(executionHostProjectGrants).values({
      hostId, projectId, repositoryId: projectId, revision: 1n, approvedByUserId: actorId,
      sourceRevision: "0", bindingDigest: digest, appliedAt: new Date(), bindingAckGeneration: 1n,
      bindingAckAction: "install",
    });
  });
  const runId = await seedRun(db, { projectId });
  await pool.query(
    `INSERT INTO execution_runtime_objects
      (id,run_id,execution_host_id,kind,logical_name,mime_type,retention_class,generation,state,declared_size_bytes,declared_sha256)
      VALUES ('pending',$1,$2,'attachment','note.txt','text/plain','run',1,'pending',8,$3)`,
    [runId, hostId, digest],
  );
}

async function seedHostOperations(): Promise<void> {
  const { pool } = fixture;
  for (const [id, purpose, payload] of [
    [setupId, "dependency_setup", { materialKey: "host", physicalKey: digest, scriptDigest: digest,
      projection: { sha256: digest }, installGeneration: 1 }],
    [projectionId, "flow_link_sync", { flowRefId: "flow", action: "publish", revision: "1", pinDigest: digest }],
  ] as const) {
    await pool.query(
      `INSERT INTO project_host_operations
        (id,project_id,scoped_key,purpose,service_owner_ref,execution_host_id,host_store_id,
         grant_revision,source_revision,checkout_generation,request_digest,request_payload,state,
         max_attempts,next_attempt_at,deadline_at)
       VALUES ($1,$2,'current',$3,'worker',$4,'store',1,0,1,$5,$6,'queued',3,now(),now()+interval '1 hour')`,
      [id, projectId, purpose, hostId, digest, payload],
    );
  }
  await pool.query(
    `INSERT INTO project_flow_link_publications
       (operation_id,parent_operation_id,project_id,flow_ref_id,target_kind,execution_host_id,
        host_store_id,host_operation_id,checkout_generation,action,pin_digest)
     VALUES ('host','parent',$1,'flow','host_managed',$2,'store',$3,1,'publish',$4)`,
    [projectId, hostId, projectionId, digest],
  );
  await pool.query(
    `INSERT INTO project_dependency_setup_receipts
       (material_key,physical_key,execution_host_id,host_store_id,host_operation_id,install_generation,
        script_digest,content_witness,status,claim_token)
     VALUES ('host',$1,$2,'store',$3,1,$1,$1,'running','lease')`,
    [digest, hostId, setupId],
  );
}

const addWindow = (id: string, offset: number) => fixture.pool.query(
  `INSERT INTO project_transfer_windows
    (ticket_id,object_id,session_id,generation,correlation_id,start_byte,byte_length,sha256,expires_at)
   VALUES ($1,$2,'session',1,$3,$4,2,encode(sha256('ab'::bytea),'hex'),now()+interval '30 seconds')`,
  [id, objectId, randomUUID(), offset],
);

beforeAll(async () => {
  fixture = await startBarePostgresTestDb({ databaseName: "project_writer_upgrade" });
  await upgradeThrough("0505_stage_d_browser_authorization_indexes");
  // Seed pre-0506 rows under the predecessor writer contract before declaring remote-project GUCs.
  await fixture.pool.query(
    `SET ${WRITER_CAPABILITY_SETTING} = '${EXECUTION_AB_WRITER_CAPABILITY}'; SET ${TASK_QUALIFICATION_WRITER_SETTING} = '${TASK_QUALIFICATION_WRITER_CAPABILITY}'; SET maister.agent_preparation_writer = '${AGENT_PREPARATION_WRITER_CAPABILITY}'; SET ${TASK_LAUNCH_WRITER_SETTING} = '${TASK_LAUNCH_WRITER_CAPABILITY}'`,
  );
  await seedHistoricalOwners();
  await upgradeThrough("0514_project_transfer_windows");
  await declareCurrentTestDatabaseWriter(fixture);
  await fixture.pool.query(
    `INSERT INTO project_transfer_objects
       (id,project_id,execution_host_id,host_store_id,direction,authority_digest,request_digest,sha256,byte_length,expires_at)
      VALUES ($1,$2,$3,'store','fromHost',$4,$4,$4,4,now()+interval '1 hour')`,
    [objectId, projectId, hostId, digest],
  );
  await addWindow(ticket, 0);
  await upgradeThrough("0518_host_dependency_setup");
  await seedHostOperations();
  await migrate(fixture.db, { migrationsFolder });
  await migrate(fixture.db, { migrationsFolder });
}, 180_000);

afterAll(async () => {
  await fixture?.stop();
});

it("preserves local reviews, setup, projection and pending attachment across the source and ownership cutovers", async () => {
  const { rows } = await fixture.pool.query(
    `SELECT cp.snapshot_digest, cp.execution_host_id AS persist_host, push.execution_host_id AS push_host,
       l.target_kind,l.workspace_root,s.claim_token,s.execution_host_id AS setup_host,o.state
     FROM project_config_persist_operations cp
     JOIN project_config_push_intents push ON push.operation_id=cp.id
     JOIN project_flow_link_publications l ON l.project_id=cp.project_id AND l.operation_id='local'
     JOIN project_dependency_setup_receipts s ON s.material_key='local'
     JOIN execution_runtime_objects o ON o.id='pending'`,
  );
  expect(rows).toEqual([{ snapshot_digest: digest, persist_host: null, push_host: null,
    target_kind: "local_path", workspace_root: "/tmp/local", claim_token: "original", setup_host: null, state: "pending" }]);
});

it("rejects undeclared writers across source and project-operation tables while local rows stay writable", async () => {
  const stale = new Client({ connectionString: fixture.databaseUrl });
  await stale.connect();
  try {
    await expect(stale.query("INSERT INTO projects (source_kind) VALUES ('remote')"))
      .rejects.toMatchObject({ code: "23514", constraint: "remote_project_source_writer_required" });
    for (const table of [
      "project_registration_intents", "project_registration_tombstones", "project_host_operations",
      "project_transfer_objects", "project_transfer_windows",
    ]) {
      await expect(stale.query(`INSERT INTO ${table} DEFAULT VALUES`), table)
        .rejects.toMatchObject({ code: "23514", constraint: "remote_project_ops_writer_required" });
    }
    for (const table of [
      "project_config_persist_operations", "project_config_push_intents",
      "project_flow_link_publications", "project_dependency_setup_receipts",
    ]) {
      await expect(stale.query(`INSERT INTO ${table}(execution_host_id) VALUES ($1)`, [hostId]), table)
        .rejects.toMatchObject({ code: "23514", constraint: "remote_project_ops_writer_required" });
    }
    for (const table of ["project_flow_link_publications", "project_dependency_setup_receipts"]) {
      await expect(stale.query(`UPDATE ${table} SET execution_host_id=NULL WHERE execution_host_id=$1`, [hostId]))
        .rejects.toMatchObject({ code: "23514", constraint: "remote_project_ops_writer_required" });
      await expect(stale.query(`DELETE FROM ${table} WHERE execution_host_id=$1`, [hostId]))
        .rejects.toMatchObject({ code: "23514", constraint: "remote_project_ops_writer_required" });
    }
    await stale.query("UPDATE project_flow_link_publications SET reason='retry' WHERE operation_id='local'");
    await stale.query("UPDATE project_dependency_setup_receipts SET updated_at=now() WHERE material_key='local'");
  } finally {
    await stale.end();
  }
});

it("refuses overlapping windows and late consumption of an existing transfer ticket", async () => {
  await expect(addWindow(randomUUID(), 1)).rejects.toMatchObject({ code: "23514", constraint: "project_transfer_window_overlap" });
  await expect(fixture.pool.query(
    "UPDATE project_transfer_windows SET body='ab'::bytea,consumed_at=expires_at+interval '1 second' WHERE ticket_id=$1",
    [ticket],
  )).rejects.toMatchObject({ code: "23514", constraint: "project_transfer_window_expired" });
  await addWindow(randomUUID(), 2);
});

it("keeps physical projection and setup receipt open until the owning operation settles", async () => {
  const { pool } = fixture;
  const settleProjection = () => pool.query("UPDATE project_flow_link_publications SET settled_at=now() WHERE operation_id='host'");
  const failSetup = () => pool.query("UPDATE project_dependency_setup_receipts SET status='failed' WHERE material_key='host'");
  await expect(settleProjection()).rejects.toMatchObject({ code: "23514" });
  await expect(failSetup()).rejects.toMatchObject({ code: "23514" });
  await pool.query("UPDATE project_host_operations SET state='cancelled', next_attempt_at=NULL WHERE state='queued'");
  // Updating an already-cancelled operation's updated_at must stay permitted (T19-5).
  await expect(
    pool.query("UPDATE project_host_operations SET updated_at=now() WHERE id=$1", [setupId]),
  ).resolves.toMatchObject({ rowCount: 1 });
  await expect(settleProjection()).resolves.toMatchObject({ rowCount: 1 });
  await expect(failSetup()).resolves.toMatchObject({ rowCount: 1 });
});

it("tightens check_project_locator against malformed hosts, default :443 and out-of-range ports (T19-2)", async () => {
  const check = async (locator: string) => {
    const hash = createHash("sha256").update(locator, "utf8").digest("hex");
    const { rows: [row] } = await fixture.pool.query<{ ok: boolean }>(
      "SELECT check_project_locator($1, $2) AS ok",
      [locator, hash],
    );
    return row.ok;
  };
  for (const valid of [
    "https://github.com/org/repo.git",
    "https://example.com:8443/org/repo",
    "https://[::1]:8443/org/repo",
    "ssh://git@github.com:22/org/repo.git",
    "git@github.com:org/repo.git",
  ]) {
    expect(await check(valid), valid).toBe(true);
  }
  for (const invalid of [
    "https://.../org/repo",
    "https://example.com:443/org/repo",
    "https://example.com:0/org/repo",
    "https://example.com:65536/org/repo",
    "https://example.com:99999/org/repo",
    "https://-bad.example.com/org/repo",
    "https://a..b/org/repo",
    "git@a..b:org/repo",
  ]) {
    expect(await check(invalid), invalid).toBe(false);
  }
});

it("allows coexisting multi-runner succeeded setup receipts and blocks deleting receipts in use by active workspaces (T19-1)", async () => {
  const { pool, db } = fixture;
  const physicalKey = "b".repeat(64);
  const op1 = randomUUID();
  const op2 = randomUUID();
  const makeSucceededSetup = async (opId: string, materialKey: string) => {
    await pool.query(
      `INSERT INTO project_host_operations
        (id,project_id,scoped_key,purpose,service_owner_ref,execution_host_id,host_store_id,
         grant_revision,source_revision,checkout_generation,request_digest,request_payload,state,
         max_attempts,next_attempt_at,deadline_at)
       VALUES ($1::uuid,$2,$1::text,'dependency_setup','worker',$3,'store',1,0,1,$4,$5::jsonb,'queued',3,now(),now()+interval '1 hour')`,
      [
        opId,
        projectId,
        hostId,
        digest,
        JSON.stringify({
          materialKey,
          physicalKey,
          scriptDigest: digest,
          projection: { sha256: digest },
          installGeneration: 1,
        }),
      ],
    );
    await pool.query(
      `INSERT INTO project_dependency_setup_receipts
        (material_key,physical_key,execution_host_id,host_store_id,host_operation_id,install_generation,
         script_digest,content_witness,status,claim_token)
       VALUES ($1,$2,$3,'store',$4,1,$5,$5,'running','lease')`,
      [materialKey, physicalKey, hostId, opId, digest],
    );
    await pool.query(
      `UPDATE project_host_operations
         SET state='delivering', attempts=1, claim_token=$2, lease_expires_at=now()+interval '1 minute'
       WHERE id=$1`,
      [opId, randomUUID()],
    );
    await pool.query(
      `UPDATE project_host_operations
         SET state='reconciliation_required', claim_token=NULL, lease_expires_at=NULL,
             accepted_at=now(), completed_at=now(), receipt_digest=$2, receipt_ref='{"phase":"completed"}'::jsonb
       WHERE id=$1`,
      [opId, digest],
    );
    await pool.query(
      "UPDATE project_dependency_setup_receipts SET status='succeeded', updated_at=now() WHERE material_key=$1",
      [materialKey],
    );
    await pool.query(
      `UPDATE project_host_operations
         SET state='succeeded', applied_at=now(), next_attempt_at=now(), updated_at=now()
       WHERE id=$1`,
      [opId],
    );
    // Clearing next_attempt_at atomically on retirement must succeed (X06-2).
    await pool.query(
      `UPDATE project_host_operations
         SET retired_at=now(), next_attempt_at=NULL, updated_at=now()
       WHERE id=$1`,
      [opId],
    );
  };
  await makeSucceededSetup(op1, "runner-a-mat");
  await makeSucceededSetup(op2, "runner-b-mat");

  // Bind runner-a-mat to an active host-owned workspace and verify deletion is blocked.
  const runId = await seedRun(db, { projectId, status: "Running" });
  const assignmentId = randomUUID();
  const workspaceId = randomUUID();
  await db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.execute(
      sql`INSERT INTO execution_assignments (id,run_id,execution_host_id,epoch,state,placement_reason)
          VALUES (${assignmentId},${runId},${hostId},1,'active','launch')`,
    );
  });
  await pool.query(
    `INSERT INTO workspaces
      (id,run_id,project_id,branch,ownership_kind,execution_host_id,preparation_assignment_id,
       workspace_generation,workspace_input_digest)
     VALUES ($1,$2,$3,'dep-test','host_owned',$4,$5,1,$6)`,
    [workspaceId, runId, projectId, hostId, assignmentId, digest],
  );
  await pool.query(
    `INSERT INTO workspace_input_captures (workspace_id,files,content_digest,dependency_setup_keys)
     VALUES ($1, '[]'::jsonb, $2, ARRAY['runner-a-mat']::text[])`,
    [workspaceId, digest],
  );
  await expect(
    pool.query("DELETE FROM project_dependency_setup_receipts WHERE material_key='runner-a-mat'"),
  ).rejects.toMatchObject({ code: "23514", constraint: "dependency_setup_receipt_in_use" });

  // Removing the run/workspace unblocks deletion of the receipt; expired retired op on active project can also be pruned (X06-2).
  await pool.query("DELETE FROM runs WHERE id=$1", [runId]);
  await pool.query("DELETE FROM project_dependency_setup_receipts WHERE material_key='runner-a-mat'");
  const expiredOpId = randomUUID();
  await pool.query(
    `INSERT INTO project_host_operations
      (id,project_id,scoped_key,purpose,service_owner_ref,execution_host_id,host_store_id,
       grant_revision,source_revision,checkout_generation,request_digest,request_payload,state,
       max_attempts,next_attempt_at,created_at,deadline_at)
     VALUES ($1::uuid,$2,$1::text,'mcp_probe','worker',$3,'store',1,0,1,$4,'{}'::jsonb,'queued',3,now(),
             now()-interval '2 hours', now()-interval '1 hour')`,
    [expiredOpId, projectId, hostId, digest],
  );
  await pool.query(
    "UPDATE project_host_operations SET state='cancelled', next_attempt_at=NULL WHERE id=$1",
    [expiredOpId],
  );
  await expect(
    pool.query("DELETE FROM project_host_operations WHERE id=$1", [expiredOpId]),
  ).resolves.toMatchObject({ rowCount: 1 });
});

it("cascades DELETE FROM runs for settled retained_workspace_captures while blocking unsettled captures (X06-4 / T20-4 / X06-5)", async () => {
  const { pool, db } = fixture;
  const runId = await seedRun(db, { projectId, status: "Done" });
  const assignmentId = randomUUID();
  const workspaceId = randomUUID();
  const handle = "ws_" + "2".repeat(32);
  const captureId = randomUUID();
  const pubId = randomUUID();
  const claimId = randomUUID();
  await db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.execute(
      sql`INSERT INTO execution_assignments (id,run_id,execution_host_id,execution_workspace_id,epoch,state,ended_at,placement_reason)
          VALUES (${assignmentId},${runId},${hostId},${handle},1,'released',now(),'launch')`,
    );
  });
  await pool.query("UPDATE runs SET execution_assignment_id=$1 WHERE id=$2", [assignmentId, runId]);
  await pool.query(
    `INSERT INTO workspaces
      (id,run_id,project_id,branch,ownership_kind,execution_host_id,execution_workspace_id,
       preparation_assignment_id,workspace_generation,workspace_input_digest,base_commit)
     VALUES ($1,$2,$3,'capture-test','host_owned',$4,$5,$6,1,$7,$8)`,
    [workspaceId, runId, projectId, hostId, handle, assignmentId, digest, "c".repeat(40)],
  );
  // X06-5: git_recovery_claim is mutually exclusive with promotion/lifecycle claiming.
  await expect(
    pool.query(
      `UPDATE workspaces SET git_recovery_claim='{"commandId":"x"}'::jsonb, promotion_state='claiming' WHERE id=$1`,
      [workspaceId],
    ),
  ).rejects.toMatchObject({ code: "23514", constraint: "workspaces_git_recovery_claim_exclusive" });

  await pool.query(
    `INSERT INTO execution_runtime_objects
      (id,run_id,execution_host_id,execution_assignment_id,assignment_epoch,kind,logical_name,mime_type,retention_class,generation,state,declared_size_bytes,declared_sha256)
     VALUES ($1,$2,$3,$4,1,'diagnostic','workspace-attachment','application/octet-stream','run',1,'pending',8,$5)`,
    [captureId, runId, hostId, assignmentId, digest],
  );
  await pool.query(
    `INSERT INTO media_publications
      (id,run_id,state,source_kind,producer_scope,intent_key,request_digest,reserved_object_id,source_witness)
     VALUES ($1,$2,'pending','workspace_capture',$3,'capture-intent-1',$4,$5,$6::jsonb)`,
    [
      pubId,
      runId,
      `user:${actorId}`,
      digest,
      captureId,
      JSON.stringify({
        base: "c".repeat(40),
        workspaceId,
        assignmentId,
        executionHostId: hostId,
        assignmentEpoch: "1",
        workspaceGeneration: "1",
        witness: digest,
        path: "notes.txt",
        side: "head",
      }),
    ],
  );
  await pool.query(
    `INSERT INTO retained_workspace_captures
      (command_id,claim_id,actor_user_id,assignment_id,assignment_epoch,host_store_id,request_digest,
       object_id,workspace_id,run_id,execution_host_id,workspace_handle,generation,fence,publication_id,
       state,claimed_at,expires_at)
     VALUES ($1::uuid,$2,$3,$4,1,'store',$5,$1::text,$6,$7,$8,$9,1,1,$10,'claimed',now()-interval '1 second',now()+interval '2 minutes')`,
    [captureId, claimId, actorId, assignmentId, digest, workspaceId, runId, hostId, handle, pubId],
  );
  // Unsettled capture must block DELETE FROM runs.
  await expect(
    pool.query("DELETE FROM runs WHERE id=$1", [runId]),
  ).rejects.toMatchObject({ code: "23514", constraint: "retained_workspace_capture_pending" });

  // Settling the capture allows DELETE FROM runs to cascade cleanly without FK RESTRICT failure.
  await pool.query(
    "UPDATE retained_workspace_captures SET state='failed', settled_at=now() WHERE command_id=$1",
    [captureId],
  );
  await expect(
    pool.query("DELETE FROM runs WHERE id=$1", [runId]),
  ).resolves.toMatchObject({ rowCount: 1 });
});

it("enforces workspace Git recovery invariants and exempts claimed recovery rollbacks from live dependency setup changes (X06-3 / T19-3 / T19-4 / T20-2 / T20-3)", async () => {
  const { pool, db } = fixture;
  const runId = await seedRun(db, { projectId, status: "NeedsInput", runKind: "flow" });
  const assignmentId = randomUUID();
  const workspaceId = randomUUID();
  const handle = "ws_" + "3".repeat(32);
  const stepId = "review_gate";
  const attemptId = randomUUID();
  const pauseId = randomUUID();
  const msgId = randomUUID();
  const turnId = randomUUID();
  const tree1 = "1".repeat(40);
  const head1 = "2".repeat(40);
  const indexDigest1 = "3".repeat(64);
  const tree2 = "4".repeat(40);
  const head2 = "5".repeat(40);
  const indexDigest2 = "6".repeat(64);

  await pool.query("UPDATE runs SET current_step_id=$1 WHERE id=$2", [stepId, runId]);
  await db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.execute(
      sql`INSERT INTO execution_assignments (id,run_id,execution_host_id,execution_workspace_id,epoch,state,placement_reason)
          VALUES (${assignmentId},${runId},${hostId},${handle},1,'active','launch')`,
    );
  });
  await pool.query("UPDATE runs SET execution_assignment_id=$1 WHERE id=$2", [assignmentId, runId]);
  await pool.query(
    `INSERT INTO workspaces
      (id,run_id,project_id,branch,ownership_kind,execution_host_id,execution_workspace_id,
       preparation_assignment_id,workspace_generation,workspace_input_digest,base_commit)
     VALUES ($1,$2,$3,'recovery-test','host_owned',$4,NULL,$5,1,$6,$7)`,
    [workspaceId, runId, projectId, hostId, assignmentId, digest, head1],
  );
  await pool.query(
    `INSERT INTO workspace_input_captures (workspace_id,files,content_digest,dependency_setup_keys)
     VALUES ($1, '[]'::jsonb, $2, '{}'::text[])`,
    [workspaceId, digest],
  );
  await pool.query(
    `UPDATE workspaces SET execution_workspace_id=$1, workspace_materialization_generation=1 WHERE id=$2`,
    [handle, workspaceId],
  );
  await pool.query(
    `INSERT INTO node_attempts (id,run_id,node_id,node_type,attempt,status)
     VALUES ($1,$2,$3,'human',1,'NeedsInput')`,
    [attemptId, runId, stepId],
  );
  await pool.query(
    `INSERT INTO hitl_requests (id,run_id,step_id,kind,prompt)
     VALUES ($1,$2,$3,'human','Review changes')`,
    [pauseId, runId, stepId],
  );
  await pool.query(
    `INSERT INTO gate_chat_messages (id,run_id,hitl_request_id,node_id,gate_attempt,role,author_user_id,author_label,body,seq)
     VALUES ($1,$2,$3,$4,1,'user',$5,'Tester','Check diff',1)`,
    [msgId, runId, pauseId, stepId, actorId],
  );
  await pool.query(
    `INSERT INTO gate_chat_turns (id,run_id,hitl_request_id,user_message_id,state,lease_expires_at)
     VALUES ($1,$2,$3,$4,'pending',now()+interval '5 minutes')`,
    [turnId, runId, pauseId, msgId],
  );

  const setClaim = async (commandId: string, fence: number, recovery: Record<string, unknown>, claimTurnId?: string) => {
    await pool.query(
      `UPDATE workspaces SET retained_fence=$1, git_recovery_claim=$2::jsonb WHERE id=$3`,
      [
        fence,
        JSON.stringify({
          commandId,
          attemptId,
          ...(claimTurnId ? { turnId: claimTurnId } : {}),
          recovery,
        }),
        workspaceId,
      ],
    );
  };

  // T20-3: gate_chat_baseline without expectedHead/indexDigest is rejected.
  const badBaseId = randomUUID();
  const badBaseRecovery = {
    variant: "workspace.git.recovery.v1",
    action: "gate_chat_baseline",
    actorId,
    claimId: pauseId,
    runId,
    assignmentId,
    assignmentEpoch: 1,
    hostId,
    storeId: "store",
    checkpointId: badBaseId,
    expectedTree: tree1,
    fence: 1,
  };
  await setClaim(badBaseId, 1, badBaseRecovery, turnId);
  await expect(
    pool.query(
      `INSERT INTO execution_commands (id,run_id,execution_assignment_id,execution_host_id,assignment_epoch,kind,target_session_id,payload,max_attempts)
       VALUES ($1,$2,$3,$4,1,'workspace.checkpoint',$5,$6::jsonb,3)`,
      [badBaseId, runId, assignmentId, hostId, handle, JSON.stringify({ generation: 1, recovery: badBaseRecovery })],
    ),
  ).rejects.toMatchObject({ code: "23514", constraint: "workspace_git_recovery_owner_required" });

  // Valid gate_chat_baseline succeeds and seals tree1.
  const base1Id = randomUUID();
  const base1Recovery = {
    ...badBaseRecovery,
    checkpointId: base1Id,
    expectedHead: head1,
    indexDigest: indexDigest1,
    fence: 2,
  };
  await setClaim(base1Id, 2, base1Recovery, turnId);
  await pool.query(
    `INSERT INTO execution_commands (id,run_id,execution_assignment_id,execution_host_id,assignment_epoch,kind,target_session_id,payload,max_attempts)
     VALUES ($1,$2,$3,$4,1,'workspace.checkpoint',$5,$6::jsonb,3)`,
    [base1Id, runId, assignmentId, hostId, handle, JSON.stringify({ generation: 1, recovery: base1Recovery })],
  );
  await pool.query(
    `UPDATE execution_commands SET state='succeeded', completed_at=now(), result=$2::jsonb WHERE id=$1`,
    [base1Id, JSON.stringify({ generation: 1, tree: tree1 })],
  );

  // X06-3: even when workspace_dependency_setup_pending is true on a host-owned workspace, a claimed recovery workspace.restore succeeds while workspace.checkpoint is blocked.
  const depRunId = await seedRun(db, { projectId, status: "Failed", runKind: "flow" });
  const depAssignmentId = randomUUID();
  const depWorkspaceId = randomUUID();
  const depHandle = "ws_" + "4".repeat(32);
  await db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.execute(
      sql`INSERT INTO execution_assignments (id,run_id,execution_host_id,execution_workspace_id,epoch,state,ended_at,placement_reason)
          VALUES (${depAssignmentId},${depRunId},${hostId},${depHandle},1,'released',now(),'launch')`,
    );
  });
  await pool.query("UPDATE runs SET execution_assignment_id=$1, current_step_id='step-1' WHERE id=$2", [depAssignmentId, depRunId]);
  await pool.query(
    `INSERT INTO workspaces
      (id,run_id,project_id,branch,ownership_kind,execution_host_id,execution_workspace_id,
       preparation_assignment_id,workspace_generation,workspace_input_digest,base_commit)
     VALUES ($1,$2,$3,'dep-rollback-test','host_owned',$4,NULL,$5,1,$6,$7)`,
    [depWorkspaceId, depRunId, projectId, hostId, depAssignmentId, digest, head1],
  );
  await pool.query(
    `INSERT INTO workspace_input_captures (workspace_id,files,content_digest,dependency_setup_keys)
     VALUES ($1, '[]'::jsonb, $2, ARRAY['missing-after-dep-bump']::text[])`,
    [depWorkspaceId, digest],
  );
  await pool.query(
    `UPDATE workspaces SET execution_workspace_id=$1, workspace_materialization_generation=1 WHERE id=$2`,
    [depHandle, depWorkspaceId],
  );
  const restartCheckpointId = randomUUID();
  const depAttemptId = randomUUID();
  await pool.query(
    `INSERT INTO node_attempts (id,run_id,node_id,node_type,attempt,status,checkpoint_ref)
     VALUES ($1,$2,'step-1','agent',1,'Failed',$3)`,
    [depAttemptId, depRunId, `host-checkpoint:${restartCheckpointId}`],
  );
  // Seed the prior retained checkpoint command via direct row (state='succeeded') before failing setup.
  // Insert while dependency_setup_keys is not yet blocking by creating checkpoint on a fresh clean run or before capture.
  await pool.query("DELETE FROM workspace_input_captures WHERE workspace_id=$1", [depWorkspaceId]);
  await pool.query("UPDATE runs SET status='Running' WHERE id=$1", [depRunId]);
  await pool.query("UPDATE execution_assignments SET state='active', ended_at=NULL WHERE id=$1", [depAssignmentId]);
  await pool.query(
    `INSERT INTO execution_commands (id,run_id,execution_assignment_id,execution_host_id,assignment_epoch,kind,target_session_id,payload,state,completed_at,result,max_attempts)
     VALUES ($1,$2,$3,$4,1,'workspace.checkpoint',$5,'{"generation":1}'::jsonb,'succeeded',now(),$6::jsonb,3)`,
    [restartCheckpointId, depRunId, depAssignmentId, hostId, depHandle, JSON.stringify({ generation: 1, tree: tree1 })],
  );
  await pool.query("UPDATE runs SET status='Failed' WHERE id=$1", [depRunId]);
  await pool.query("UPDATE execution_assignments SET state='released', ended_at=now() WHERE id=$1", [depAssignmentId]);
  await pool.query("UPDATE workspaces SET execution_workspace_id=NULL, workspace_materialization_generation=NULL WHERE id=$1", [depWorkspaceId]);
  await pool.query(
    `INSERT INTO workspace_input_captures (workspace_id,files,content_digest,dependency_setup_keys)
     VALUES ($1, '[]'::jsonb, $2, ARRAY['missing-after-dep-bump']::text[])`,
    [depWorkspaceId, digest],
  );
  await pool.query(
    `UPDATE workspaces SET execution_workspace_id=$1, workspace_materialization_generation=1 WHERE id=$2`,
    [depHandle, depWorkspaceId],
  );
  const restartCmdId = randomUUID();
  const restartRecovery = {
    variant: "workspace.git.recovery.v1",
    action: "restart",
    actorId,
    claimId: randomUUID(),
    runId: depRunId,
    assignmentId: depAssignmentId,
    assignmentEpoch: 1,
    hostId,
    storeId: "store",
    checkpointId: restartCheckpointId,
    expectedTree: tree1,
    fence: 1,
  };
  await pool.query(
    `UPDATE workspaces SET retained_fence=1, git_recovery_claim=$2::jsonb WHERE id=$1`,
    [depWorkspaceId, JSON.stringify({ commandId: restartCmdId, attemptId: depAttemptId, turnId: null, recovery: restartRecovery })],
  );
  await expect(
    pool.query(
      `INSERT INTO execution_commands (id,run_id,execution_assignment_id,execution_host_id,assignment_epoch,kind,target_session_id,payload,max_attempts)
       VALUES ($1,$2,$3,$4,1,'workspace.restore',$5,$6::jsonb,3)`,
      [
        restartCmdId,
        depRunId,
        depAssignmentId,
        hostId,
        depHandle,
        JSON.stringify({ generation: 1, checkpointId: restartCheckpointId, recovery: restartRecovery }),
      ],
    ),
  ).resolves.toMatchObject({ rowCount: 1 });
  // Non-recovery commands remain blocked while dependency setup is pending.
  await expect(
    pool.query(
      `INSERT INTO execution_commands (id,run_id,execution_assignment_id,execution_host_id,assignment_epoch,kind,target_session_id,payload,max_attempts)
       VALUES ($1,$2,$3,$4,1,'session.create',$5,'{}'::jsonb,3)`,
      [randomUUID(), depRunId, depAssignmentId, hostId, depHandle],
    ),
  ).rejects.toMatchObject({ code: "23514", constraint: "host_setup_unverified" });

  // Claimed gate_chat_rollback also succeeds on the pause workspace.
  const rollback1Id = randomUUID();
  const rollback1Recovery = {
    variant: "workspace.git.recovery.v1",
    action: "gate_chat_rollback",
    actorId,
    claimId: pauseId,
    runId,
    assignmentId,
    assignmentEpoch: 1,
    hostId,
    storeId: "store",
    checkpointId: base1Id,
    expectedTree: tree1,
    fence: 3,
  };
  await setClaim(rollback1Id, 3, rollback1Recovery, turnId);
  await expect(
    pool.query(
      `INSERT INTO execution_commands (id,run_id,execution_assignment_id,execution_host_id,assignment_epoch,kind,target_session_id,payload,max_attempts)
       VALUES ($1,$2,$3,$4,1,'workspace.restore',$5,$6::jsonb,3)`,
      [
        rollback1Id,
        runId,
        assignmentId,
        hostId,
        handle,
        JSON.stringify({ generation: 1, checkpointId: base1Id, recovery: rollback1Recovery }),
      ],
    ),
  ).resolves.toMatchObject({ rowCount: 1 });

  // Close turn 1 so dirty_resolution can run.
  await pool.query(
    "UPDATE gate_chat_turns SET state='aborted', completed_at=now(), lease_expires_at=NULL, error_code='ABORTED' WHERE id=$1",
    [turnId],
  );

  // T19-4: human pauses cannot be superseded at the table level, and guard_workspace_git_command also checks pause.superseded_at IS NULL.
  await expect(
    pool.query("UPDATE hitl_requests SET superseded_at=now() WHERE id=$1", [pauseId]),
  ).rejects.toMatchObject({
    code: "23514",
    constraint: "hitl_requests_agent_question_supersession_check",
  });

  // Execute dirty_resolution (fence 5) and mark it succeeded.
  const dirtyId = randomUUID();
  const dirtyRecovery = {
    variant: "workspace.git.recovery.v1",
    action: "dirty_resolution",
    choice: "discard",
    actorId,
    claimId: pauseId,
    runId,
    assignmentId,
    assignmentEpoch: 1,
    hostId,
    storeId: "store",
    checkpointId: dirtyId,
    expectedTree: tree1,
    expectedHead: head1,
    indexDigest: indexDigest1,
    fence: 5,
  };
  await setClaim(dirtyId, 5, dirtyRecovery);
  await pool.query(
    `INSERT INTO execution_commands (id,run_id,execution_assignment_id,execution_host_id,assignment_epoch,kind,target_session_id,payload,max_attempts)
     VALUES ($1,$2,$3,$4,1,'workspace.checkpoint',$5,$6::jsonb,3)`,
    [dirtyId, runId, assignmentId, hostId, handle, JSON.stringify({ generation: 1, recovery: dirtyRecovery })],
  );
  await pool.query(
    `UPDATE execution_commands SET state='succeeded', completed_at=now(), result=$2::jsonb WHERE id=$1`,
    [dirtyId, JSON.stringify({ generation: 1, tree: tree2 })],
  );

  // T20-2: After dirty_resolution succeeds, gate_chat_rollback against pre-dirty base1 is rejected,
  // and a fresh gate_chat_baseline (base2) can be anchored for the new epoch.
  const msg2Id = randomUUID();
  const turn2Id = randomUUID();
  await pool.query(
    `INSERT INTO gate_chat_messages (id,run_id,hitl_request_id,node_id,gate_attempt,role,author_user_id,author_label,body,seq)
     VALUES ($1,$2,$3,$4,1,'user',$5,'Tester','Check after discard',2)`,
    [msg2Id, runId, pauseId, stepId, actorId],
  );
  await pool.query(
    `INSERT INTO gate_chat_turns (id,run_id,hitl_request_id,user_message_id,state,lease_expires_at)
     VALUES ($1,$2,$3,$4,'pending',now()+interval '5 minutes')`,
    [turn2Id, runId, pauseId, msg2Id],
  );
  const staleRollbackId = randomUUID();
  const staleRollbackRecovery = { ...rollback1Recovery, fence: 6 };
  await setClaim(staleRollbackId, 6, staleRollbackRecovery, turn2Id);
  await expect(
    pool.query(
      `INSERT INTO execution_commands (id,run_id,execution_assignment_id,execution_host_id,assignment_epoch,kind,target_session_id,payload,max_attempts)
       VALUES ($1,$2,$3,$4,1,'workspace.restore',$5,$6::jsonb,3)`,
      [
        staleRollbackId,
        runId,
        assignmentId,
        hostId,
        handle,
        JSON.stringify({ generation: 1, checkpointId: base1Id, recovery: staleRollbackRecovery }),
      ],
    ),
  ).rejects.toMatchObject({ code: "23514", constraint: "workspace_git_recovery_owner_required" });

  // Re-anchoring a fresh baseline (base2) after dirty_resolution succeeds!
  const base2Id = randomUUID();
  const base2Recovery = {
    ...base1Recovery,
    checkpointId: base2Id,
    expectedTree: tree2,
    expectedHead: head2,
    indexDigest: indexDigest2,
    fence: 7,
  };
  await setClaim(base2Id, 7, base2Recovery, turn2Id);
  await expect(
    pool.query(
      `INSERT INTO execution_commands (id,run_id,execution_assignment_id,execution_host_id,assignment_epoch,kind,target_session_id,payload,max_attempts)
       VALUES ($1,$2,$3,$4,1,'workspace.checkpoint',$5,$6::jsonb,3)`,
      [base2Id, runId, assignmentId, hostId, handle, JSON.stringify({ generation: 1, recovery: base2Recovery })],
    ),
  ).resolves.toMatchObject({ rowCount: 1 });
});

it("settles expired/rejected dependency_setup via production writers and detaches expired cancelled config ops under 0525", async () => {
  const { pool, db } = fixture;
  const { claimProjectOperation, recordProjectReply } = await import(
    "@/lib/execution-host/project-operations"
  );
  const { compactConfigReceipts } = await import(
    "@/lib/execution-host/project-config-authority"
  );
  const {
    setupMaterialKey,
    setupOperationDigest,
    setupResourceKey,
  } = await import("../../../../runtime/execution-host-project-operation");

  const makeValidSetupPayload = (opId: string, memberRef: string, deadline: Date) => {
    const physicalKey = setupResourceKey(projectId, memberRef);
    const base = {
      operationId: opId,
      hostId,
      storeId: "store",
      projectId,
      authorityDigest: digest,
      deadline: deadline.toISOString(),
      grantRevision: "1",
      sourceRevision: "0",
      installGeneration: 1,
      trustRevision: 1,
      scriptDigest: digest,
      physicalKey,
      packageId: "pkg-a",
      memberId: "mem-a",
      memberRef,
      runnerDigest: digest,
      projection: { objectId: opId, byteLength: 16, sha256: digest },
    };
    const materialKey = setupMaterialKey(base);
    const requestDigest = setupOperationDigest({ ...base, materialKey });
    return { ...base, materialKey, requestDigest };
  };

  // 1. Expired queued dependency_setup settled by claimProjectOperation()
  const expiredSetupOpId = randomUUID();
  const expiredDeadline = new Date(Date.now() + 30);
  const expiredPayload = makeValidSetupPayload(expiredSetupOpId, "mem-expired", expiredDeadline);
  await pool.query(
    `INSERT INTO project_host_operations
      (id,project_id,scoped_key,purpose,service_owner_ref,execution_host_id,host_store_id,
       grant_revision,source_revision,checkout_generation,request_digest,request_payload,state,
       max_attempts,next_attempt_at,deadline_at)
     VALUES ($1::uuid,$2,$1::text,'dependency_setup','worker',$3,'store',1,0,1,$4,$5::jsonb,'queued',3,now(),$6)`,
    [
      expiredSetupOpId,
      projectId,
      hostId,
      expiredPayload.requestDigest,
      JSON.stringify(expiredPayload),
      expiredDeadline,
    ],
  );
  await pool.query(
    `INSERT INTO project_dependency_setup_receipts
      (material_key,physical_key,execution_host_id,host_store_id,host_operation_id,install_generation,
       script_digest,content_witness,status,claim_token)
     VALUES ($1,$2,$3,'store',$4,1,$5,$5,'running','lease-expired')`,
    [expiredPayload.materialKey, expiredPayload.physicalKey, hostId, expiredSetupOpId, digest],
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  const claimedExpired = await claimProjectOperation(db, expiredSetupOpId);
  expect(claimedExpired).toBeNull();
  const { rows: [expiredReceipt] } = await pool.query<{ status: string }>(
    "SELECT status FROM project_dependency_setup_receipts WHERE host_operation_id=$1",
    [expiredSetupOpId],
  );
  expect(expiredReceipt.status).toBe("failed");

  // 2. Host-rejected dependency_setup settled by recordProjectReply()
  const rejectedSetupOpId = randomUUID();
  const rejectedDeadline = new Date(Date.now() + 300_000);
  const rejectedPayload = makeValidSetupPayload(rejectedSetupOpId, "mem-rejected", rejectedDeadline);
  await pool.query(
    `INSERT INTO project_host_operations
      (id,project_id,scoped_key,purpose,service_owner_ref,execution_host_id,host_store_id,
       grant_revision,source_revision,checkout_generation,request_digest,request_payload,state,
       max_attempts,next_attempt_at,deadline_at)
     VALUES ($1::uuid,$2,$1::text,'dependency_setup','worker',$3,'store',1,0,1,$4,$5::jsonb,'queued',3,now(),$6)`,
    [
      rejectedSetupOpId,
      projectId,
      hostId,
      rejectedPayload.requestDigest,
      JSON.stringify(rejectedPayload),
      rejectedDeadline,
    ],
  );
  await pool.query(
    `INSERT INTO project_dependency_setup_receipts
      (material_key,physical_key,execution_host_id,host_store_id,host_operation_id,install_generation,
       script_digest,content_witness,status,claim_token)
     VALUES ($1,$2,$3,'store',$4,1,$5,$5,'running','lease-rejected')`,
    [rejectedPayload.materialKey, rejectedPayload.physicalKey, hostId, rejectedSetupOpId, digest],
  );
  const rejectedRelay = await claimProjectOperation(db, rejectedSetupOpId);
  expect(rejectedRelay).not.toBeNull();
  await recordProjectReply(db, rejectedRelay!, {
    status: 202,
    body: {
      operationId: rejectedSetupOpId,
      hostId,
      storeId: "store",
      requestDigest: rejectedPayload.requestDigest,
      phase: "rejected",
      error: {
        code: "EXECUTOR_UNAVAILABLE",
        status: 503,
        reason: "effect_unconfirmed",
      },
    },
  });
  const { rows: [rejectedReceipt] } = await pool.query<{ status: string }>(
    "SELECT status FROM project_dependency_setup_receipts WHERE host_operation_id=$1",
    [rejectedSetupOpId],
  );
  expect(rejectedReceipt.status).toBe("failed");

  // 3. Expired cancelled config_commit detached by compactConfigReceipts() and pruned under 0525
  const cancelledCfgOpId = randomUUID();
  const cfgIntentId = randomUUID();
  await pool.query(
    `INSERT INTO project_config_persist_operations
      (id,project_id,actor_user_id,repository_key,state,snapshot,snapshot_digest,expires_at,
       execution_host_id,host_store_id,cleanup_state)
     VALUES ($1,$2,$3,'repo:remote','previewed','{}'::jsonb,$4,now()-interval '1 minute',$5,'store','pending')`,
    [cfgIntentId, projectId, actorId, digest, hostId],
  );
  await pool.query(
    `INSERT INTO project_host_operations
      (id,project_id,scoped_key,purpose,service_owner_ref,execution_host_id,host_store_id,
       actor_user_id,grant_revision,source_revision,checkout_generation,request_digest,request_payload,state,
       max_attempts,next_attempt_at,deadline_at)
     VALUES ($1::uuid,$2,$3,'config_commit',NULL,$4,'store',$5,1,0,1,$6,'{}'::jsonb,'queued',3,now(),now()+interval '30 milliseconds')`,
    [cancelledCfgOpId, projectId, cfgIntentId, hostId, actorId, digest],
  );
  await pool.query(
    `UPDATE project_config_persist_operations
       SET state='preparing', accepted_at=now(), checkout_generation=1, host_operation_id=$2
     WHERE id=$1`,
    [cfgIntentId, cancelledCfgOpId],
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(await claimProjectOperation(db, cancelledCfgOpId)).toBeNull();
  await compactConfigReceipts(db);
  const { rows: [detachedCfg] } = await pool.query<{ host_operation_id: string | null; cleanup_state: string }>(
    "SELECT host_operation_id, cleanup_state FROM project_config_persist_operations WHERE id=$1",
    [cfgIntentId],
  );
  expect(detachedCfg).toEqual({ host_operation_id: null, cleanup_state: "complete" });
  await expect(
    pool.query("DELETE FROM project_host_operations WHERE id=$1", [cancelledCfgOpId]),
  ).resolves.toMatchObject({ rowCount: 1 });
});
