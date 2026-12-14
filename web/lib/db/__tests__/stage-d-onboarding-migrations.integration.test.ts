import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";

import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { expect, it } from "vitest";

import { createMigrationRootBefore, createMigrationRootThrough } from "@/lib/db/m43-cutover-migration-root";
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

it("IT-EDGE-HBA-09 preserves pending enrollment, conversion and rotation evidence through the additive upgrade", async () => {
  const migrationsFolder = resolve("lib/db/migrations");
  const fixture = await startBarePostgresTestDb({
    databaseName: "stage_d_browser_authorization_migrations",
  });
  const instanceId = randomUUID();
  const ownerId = randomUUID();
  const hostId = randomUUID();
  const storeId = randomUUID();
  const convertedHostId = randomUUID();
  const convertedStoreId = randomUUID();
  const convertedCredentialId = randomUUID();
  const conversionAttempt = randomUUID();
  const rotationAttempt = randomUUID();
  const digest = "b".repeat(64);
  const conversion = {
    hostKey: `eh_${convertedHostId}`, storeId: convertedStoreId, streamId: randomUUID(),
    acknowledgedThrough: "3", publicKey: "conversion-fixture-key",
  };
  const preceding = await createMigrationRootThrough(
    migrationsFolder,
    "0503_stage_d_source_wait_detail",
  );

  try {
    await migrate(fixture.db, { migrationsFolder: preceding });
    await fixture.db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.execute(sql`INSERT INTO users (id,email,role,account_status)
        VALUES (${ownerId},${ownerId + "@example.test"},'member','active')`);
      await tx.execute(sql`INSERT INTO execution_host_instances (id,instance_id,origin)
        VALUES ('singleton',${instanceId},'https://browser.example.test')`);
      await tx.execute(sql`INSERT INTO execution_hosts (id,host_key,kind,display_name,transport)
        VALUES (${hostId},${"eh_" + hostId},'outbound','Migration fixture','{"kind":"outbound"}'),
          (${convertedHostId},${conversion.hostKey},'outbound','Converted fixture','{"kind":"outbound"}')`);
      await tx.execute(sql`INSERT INTO execution_host_enrollments (host_id,instance_id,owner_user_id,store_id)
        VALUES (${hostId},${instanceId},${ownerId},${storeId}),
          (${convertedHostId},${instanceId},NULL,${convertedStoreId})`);
      await tx.execute(sql`INSERT INTO execution_host_credentials
        (id,host_id,generation,public_key,key_fingerprint,state,revoked_at)
        VALUES (${randomUUID()},${hostId},1,'fixture-key',${digest},'revoked',now()),
               (${randomUUID()},${hostId},2,'fixture-key-2',${"c".repeat(64)},'active',NULL),
               (${convertedCredentialId},${convertedHostId},1,${conversion.publicKey},${"d".repeat(64)},'active',NULL)`);
      await tx.execute(sql`INSERT INTO execution_host_credentials
        (id,host_id,generation,public_key,key_fingerprint,state,rotation_attempt,expires_at)
        VALUES (${randomUUID()},${hostId},3,'fixture-key-3',${"e".repeat(64)},'pending',${rotationAttempt},now()+interval '5 minutes')`);
      await tx.execute(sql`INSERT INTO execution_host_invitations (id,instance_id,issued_by_user_id,label,secret_digest,expires_at)
        VALUES (${randomUUID()},${instanceId},${ownerId},'existing invitation',${digest},now()+interval '5 minutes')`);
      await tx.execute(sql`INSERT INTO execution_host_invitations
        (id,instance_id,issued_by_user_id,label,secret_digest,expires_at,consumed_at,redeemed_host_id,redeemed_credential_id,attempt_id,direct_conversion)
        VALUES (${randomUUID()},${instanceId},${ownerId},'converted invitation',${"f".repeat(64)},now()+interval '5 minutes',
          now(),${convertedHostId},${convertedCredentialId},${conversionAttempt},${JSON.stringify(conversion)}::jsonb)`);
    });
    await migrate(fixture.db, { migrationsFolder });
    await migrate(fixture.db, { migrationsFolder });
    expect(
      (
        await fixture.pool.query(
          `SELECT instance_id, personal_registration_enabled, personal_registration_policy_revision
       FROM execution_host_instances WHERE id='singleton'`,
        )
      ).rows,
    ).toEqual([
      {
        instance_id: instanceId,
        personal_registration_enabled: false,
        personal_registration_policy_revision: "1",
      },
    ]);
    expect(
      (
        await fixture.pool.query(
          "SELECT store_id,owner_user_id FROM execution_host_enrollments WHERE host_id=$1",
          [hostId],
        )
      ).rows,
    ).toEqual([{ store_id: storeId, owner_user_id: ownerId }]);
    expect(
      (
        await fixture.pool.query(
          "SELECT generation,state,rotation_attempt FROM execution_host_credentials WHERE host_id=$1 ORDER BY generation",
          [hostId],
        )
      ).rows,
    ).toEqual([
      { generation: "1", state: "revoked", rotation_attempt: null },
      { generation: "2", state: "active", rotation_attempt: null },
      { generation: "3", state: "pending", rotation_attempt: rotationAttempt },
    ]);
    expect(
      (
        await fixture.pool.query(
          `SELECT secret_digest,redeemed_host_id,redeemed_credential_id,attempt_id,direct_conversion
           FROM execution_host_invitations WHERE instance_id=$1 ORDER BY secret_digest`,
          [instanceId],
        )
      ).rows,
    ).toEqual([
      { secret_digest: digest, redeemed_host_id: null, redeemed_credential_id: null, attempt_id: null, direct_conversion: null },
      { secret_digest: "f".repeat(64), redeemed_host_id: convertedHostId, redeemed_credential_id: convertedCredentialId,
        attempt_id: conversionAttempt, direct_conversion: conversion },
    ]);
    const legacyChallenge = await fixture.pool.query(
      `INSERT INTO execution_host_challenges (id,instance_id,action,attempt_id,nonce,expires_at)
       VALUES ($1,$2,'recoverEnrollment',$1,$3,now()+interval '1 minute') RETURNING action`,
      [randomUUID(), instanceId, "d".repeat(43)],
    );
    expect(legacyChallenge.rows).toEqual([{ action: "recoverEnrollment" }]);
    for (const [assignment, expected] of [
      ["last_login_at=now()", "1"],
      ["account_status='disabled'", "2"],
      ["account_status='active'", "3"],
      ["role='viewer'", "4"],
      ["must_change_password=true", "5"],
      ["password_hash='fixture'", "6"],
      ["password_hash='replacement'", "7"],
      ["password_hash='replacement'", "7"],
    ] as const) {
      const result = await fixture.pool.query(
        `UPDATE users SET ${assignment} WHERE id=$1 RETURNING account_security_revision`,
        [ownerId],
      );

      expect(result.rows).toEqual([{ account_security_revision: expected }]);
    }
    await fixture.pool.query(
      `INSERT INTO execution_host_challenges (id,instance_id,action,attempt_id,nonce,expires_at)
       VALUES ($1,$2,'browserBegin',$1,$3,now()+interval '1 minute')`,
      [randomUUID(), instanceId, "a".repeat(43)],
    );
    const begin = (state: string, codeDigest: string, label = "Fixture") =>
      fixture.pool.query(
        `INSERT INTO execution_host_browser_authorizations (
         id,instance_id,attempt_id,public_launch_ref,host_key,store_id,public_key,key_fingerprint,
         display_label,platform,arch,protocol_version,display_digest,request_digest,discovery_at,policy_revision,
         presentation_mode,state,user_code_lookup_digest,expires_at
       ) VALUES ($1,$2,$3,$4,'fixture-host',$5,'fixture-key',$6,$7,'darwin','arm64',1,$6,$6,now(),1,
         'manual',$8,$9,now()+interval '10 minutes') RETURNING id`,
        [
          randomUUID(),
          instanceId,
          randomUUID(),
          randomUUID(),
          randomUUID(),
          digest,
          label,
          state,
          codeDigest,
        ],
      );

    await expect(begin("committed", digest)).rejects.toMatchObject({
      constraint: "execution_host_browser_auth_state_shape_ck",
    });
    const authorized = await begin("pending", digest);

    await expect(begin("pending", digest)).rejects.toMatchObject({
      constraint: "execution_host_browser_auth_code_uq",
    });
    await expect(
      fixture.pool.query(
        "UPDATE execution_host_browser_authorizations SET display_label='Different computer' WHERE id=$1",
        [authorized.rows[0].id],
      ),
    ).rejects.toMatchObject({
      constraint: "execution_host_browser_auth_immutable",
    });
  } finally {
    await Promise.all([
      fixture.stop(),
      rm(preceding, { recursive: true, force: true }),
    ]);
  }
}, 120_000);
