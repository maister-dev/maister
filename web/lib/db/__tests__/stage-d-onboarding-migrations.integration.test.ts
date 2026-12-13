import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";

import { migrate } from "drizzle-orm/node-postgres/migrator";
import { expect, it } from "vitest";

import { createMigrationRootBefore } from "@/lib/db/m43-cutover-migration-root";
import { startBarePostgresTestDb } from "@/test-support/pg-container";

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
