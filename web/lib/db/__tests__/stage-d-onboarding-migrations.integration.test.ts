import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";

import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { expect, it } from "vitest";

import { createMigrationRootBefore } from "@/lib/db/m43-cutover-migration-root";
import { declareStageDHostRegistryWriter, declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { versionedTaskLaunchForUser } from "@/lib/tasks/launch-v2";
import { seedProject } from "@/test-support/execution-host-seed";
import { declareCurrentTestDatabaseWriter, startBarePostgresTestDb } from "@/test-support/pg-container";

it("DB-ONB-03 upgrades populated pre-onboarding challenge and invitation rows", async () => {
  const migrationsFolder = resolve("lib/db/migrations");
  const before = await createMigrationRootBefore(migrationsFolder, "0500_stage_d_enrollment_recovery_challenge");
  const fixture = await startBarePostgresTestDb({ databaseName: "stage_d_onboarding_migrations" });
  const hostInstance = randomUUID();
  const administrator = randomUUID();
  const invitation = randomUUID();
  const previousChallenge = randomUUID();
  const recoveryChallenge = randomUUID();
  const addChallenge = (id: string, action: string) => fixture.pool.query(
    `INSERT INTO execution_host_challenges (id, instance_id, action, attempt_id, nonce, expires_at)
     VALUES ($1,$2,$3,$1,$4,now()+interval '1 minute')`,
    [id, hostInstance, action, "a".repeat(43)],
  );
  try {
    await migrate(fixture.db, { migrationsFolder: before });
    await fixture.pool.query(
      "INSERT INTO users (id,email,role,account_status) VALUES ($1,$1||'@example.test','admin','active')", [administrator],
    );
    await fixture.pool.query(
      "INSERT INTO execution_host_instances (id,instance_id,origin) VALUES ('singleton',$1,'https://onboarding.example.test')",
      [hostInstance],
    );
    await fixture.pool.query(
      `INSERT INTO execution_host_invitations (id,instance_id,issued_by_user_id,label,secret_digest,expires_at)
       VALUES ($1,$2,$3,'fixture',$4,now()+interval '5 minutes')`,
      [invitation, hostInstance, administrator, "a".repeat(64)],
    );
    await addChallenge(previousChallenge, "enroll");
    await expect(addChallenge(recoveryChallenge, "recoverEnrollment")).rejects.toMatchObject({
      constraint: "execution_host_challenges_action_ck",
    });

    await migrate(fixture.db, { migrationsFolder });
    await migrate(fixture.db, { migrationsFolder });
    await addChallenge(recoveryChallenge, "recoverEnrollment");
    expect((await fixture.pool.query(
      "SELECT action FROM execution_host_challenges WHERE instance_id=$1 ORDER BY action", [hostInstance],
    )).rows).toEqual([{ action: "enroll" }, { action: "recoverEnrollment" }]);
    expect((await fixture.pool.query(
      "SELECT secret_digest, consumed_at FROM execution_host_invitations WHERE id=$1", [invitation],
    )).rows).toEqual([{ secret_digest: "a".repeat(64), consumed_at: null }]);
  } finally {
    await Promise.all([fixture.stop(), rm(before, { recursive: true, force: true })]);
  }
}, 120_000);

it("DB-ONB-10 preserves scoped readiness, a pinned launch and its source wait through 0501–0503", async () => {
  const migrationsFolder = resolve("lib/db/migrations");
  const fixture = await startBarePostgresTestDb({ databaseName: "stage_d_readiness_migrations" });
  async function migrateBefore(tag: string): Promise<void> {
    const root = await createMigrationRootBefore(migrationsFolder, tag);
    try {
      await migrate(fixture.db, { migrationsFolder: root });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  try {
    await migrateBefore("0501_stage_d_runner_readiness_checks");
    await declareCurrentTestDatabaseWriter(fixture);
    const projectId = await seedProject(fixture.db);
    const administrator = randomUUID();
    const hostId = randomUUID();
    const runnerId = randomUUID();
    const observationId = randomUUID();
    const digest = "a".repeat(64);
    // Name only predecessor columns. Current Drizzle inserts would emit the later smoke digest.
    await fixture.db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.execute(sql`INSERT INTO users (id,email,role,account_status)
        VALUES (${administrator},${administrator + "@example.test"},'admin','active')`);
      await tx.execute(sql`INSERT INTO execution_hosts (id,host_key,kind,display_name,transport)
        VALUES (${hostId},${"eh_" + hostId},'outbound','Migration fixture','{"kind":"outbound"}')`);
      await tx.execute(sql`INSERT INTO execution_host_enrollments (host_id,instance_id,store_id)
        VALUES (${hostId},${randomUUID()},${randomUUID()})`);
      await tx.execute(sql`INSERT INTO execution_host_project_grants
        (host_id,project_id,revision,approved_by_user_id,repository_id,source_revision,binding_digest,applied_at)
        VALUES (${hostId},${projectId},1,${administrator},${projectId},'1',${digest},now())`);
      await tx.execute(sql`INSERT INTO execution_host_project_readiness
        (host_id,project_id,grant_revision,runner_id,runner_revision,observation_id,effective_profile_digest,checked_at,expires_at)
        VALUES (${hostId},${projectId},1,${runnerId},${digest},${observationId},${digest},now(),now()+interval '1 minute')`);
    });

    await migrateBefore("0502_stage_d_source_waits");
    const claim = (revision: number) => fixture.pool.query(
      `INSERT INTO execution_host_runner_check_locks (host_id,project_id,grant_revision,runner_id,profile_digest)
       VALUES ($1,$2,$3,$4,$5)`,
      [hostId, projectId, revision, runnerId, digest],
    );
    await expect(claim(2)).rejects.toMatchObject({ constraint: "execution_host_runner_check_locks_grant_fk" });
    await claim(1);
    const taskId = randomUUID();
    const requestId = randomUUID();
    await fixture.db.transaction(async (tx) => {
      await declareStageDPlacementWriter(tx);
      await tx.execute(sql`INSERT INTO tasks (id,project_id,number,title,prompt,status,stage)
        VALUES (${taskId},${projectId},1,'Migration fixture','Check source','Backlog','Backlog')`);
      await tx.execute(sql`INSERT INTO task_launch_requests
        (id,project_id,task_id,principal_kind,principal_id,operation,request_key,payload_digest,state,reservation_lane,
         state_version,policy_version,policy_kind,policy_host_id,requested_at,source_deadline,request_witness)
        VALUES (${requestId},${projectId},${taskId},'session_user',${administrator},'launch',${randomUUID()},${digest},
          'pending_source','ordinary',1,2,'pinned',${hostId},now(),now()+interval '5 minutes','{"requestedRef":"main"}')`);
    });
    await migrateBefore("0503_stage_d_source_wait_detail");
    const receipt = () => versionedTaskLaunchForUser(fixture.db, requestId, administrator);
    const beforeWait = await receipt();
    expect(beforeWait).toMatchObject({
      kind: "pendingSource", stateVersion: 1, readinessDetail: "waiting_for_source_verification",
      placement: { kind: "pinned", executionHostId: hostId }, requestedRef: "main",
    });
    await fixture.pool.query(
      "INSERT INTO task_launch_source_waits (request_id,detail,observed_at) VALUES ($1,'git_source_unavailable',now())",
      [requestId],
    );

    await migrate(fixture.db, { migrationsFolder });
    await migrate(fixture.db, { migrationsFolder });
    await expect(fixture.pool.query(
      "UPDATE task_launch_source_waits SET detail='ready' WHERE request_id=$1", [requestId],
    )).rejects.toMatchObject({ constraint: "task_launch_source_waits_detail_ck" });
    expect(await receipt()).toEqual({ ...beforeWait, readinessDetail: "git_source_unavailable" });
    expect((await fixture.pool.query(
      `SELECT readiness.observation_id, readiness.runner_smoke_profile_digest, claim.profile_digest
       FROM execution_host_project_readiness readiness
       JOIN execution_host_runner_check_locks claim USING (host_id,project_id,grant_revision,runner_id)
       WHERE host_id=$1 AND project_id=$2 AND runner_id=$3`, [hostId, projectId, runnerId],
    )).rows).toEqual([{ observation_id: observationId, runner_smoke_profile_digest: null, profile_digest: digest }]);
  } finally {
    await fixture.stop();
  }
}, 120_000);
