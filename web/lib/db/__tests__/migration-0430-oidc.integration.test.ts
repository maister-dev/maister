import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { seedProjectRow } from "@/test-support/execution-host-seed";
import { upgradeMainTestDb } from "@/test-support/migration-upgrade";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDbUpTo,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const PREDECESSOR = "0429_space_release_qualification_generation";

describe("migration 0430_oidc_provider_support (OIDC-R03)", () => {
  let database: StartedPostgresTestDb;
  const existingUserId = randomUUID();
  const existingMemberId = randomUUID();

  beforeAll(async () => {
    database = await startMainPostgresTestDbUpTo(
      { databaseName: "oidc_migration_0430" },
      PREDECESSOR,
    );
    await declareCurrentTestDatabaseWriter(database);

    const project = await seedProjectRow(database.db);

    await database.pool.query(
      `INSERT INTO users (id, name, email, role, account_status)
       VALUES ($1, 'Legacy User', 'legacy@maister.local', 'member', 'active')`,
      [existingUserId],
    );
    await database.pool.query(
      `INSERT INTO project_members (id, project_id, user_id, role)
       VALUES ($1, $2, $3, 'member')`,
      [existingMemberId, project.id, existingUserId],
    );

    await upgradeMainTestDb(database, PREDECESSOR);
  }, 180_000);

  afterAll(async () => {
    await database?.stop();
  });

  it("preserves populated legacy rows with NULL defaults and creates required OIDC columns, constraints, and indexes", async () => {
    const userRow = await database.pool.query<{
      email: string;
      role_managed_by_provider: string | null;
      last_auth_provider: string | null;
    }>(
      `SELECT email, role_managed_by_provider, last_auth_provider
       FROM users WHERE id = $1`,
      [existingUserId],
    );

    expect(userRow.rows[0]).toEqual({
      email: "legacy@maister.local",
      role_managed_by_provider: null,
      last_auth_provider: null,
    });

    const memberRow = await database.pool.query<{
      managed_by_provider: string | null;
    }>(
      `SELECT managed_by_provider FROM project_members WHERE id = $1`,
      [existingMemberId],
    );

    expect(memberRow.rows[0]?.managed_by_provider).toBeNull();

    // CHECK constraint rejects revocation row missing both provider_account_id and oidc_sid
    await expect(
      database.pool.query(
        `INSERT INTO oidc_logout_revocations (id, provider, provider_account_id, oidc_sid, revoked_before, expires_at)
         VALUES ($1, 'keycloak', NULL, NULL, now(), now() + interval '1 day')`,
        [randomUUID()],
      ),
    ).rejects.toThrow(/oidc_logout_revocations_target_check/);

    // Valid revocation row succeeds
    await database.pool.query(
      `INSERT INTO oidc_logout_revocations (id, provider, provider_account_id, oidc_sid, revoked_before, expires_at)
       VALUES ($1, 'keycloak', 'sub-1', NULL, now(), now() + interval '1 day')`,
      [randomUUID()],
    );

    // Composite PK on oidc_logout_jti_cache rejects duplicate (provider, jti)
    await database.pool.query(
      `INSERT INTO oidc_logout_jti_cache (provider, jti, expires_at)
       VALUES ('keycloak', 'jti-1', now() + interval '1 hour')`,
    );
    await expect(
      database.pool.query(
        `INSERT INTO oidc_logout_jti_cache (provider, jti, expires_at)
         VALUES ('keycloak', 'jti-1', now() + interval '1 hour')`,
      ),
    ).rejects.toThrow(/duplicate key/);

    // Verify expected indexes exist
    const indexes = await database.pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = ANY($1::text[])`,
      [
        [
          "accounts_user_id_idx",
          "project_members_managed_by_provider_idx",
          "oidc_logout_revocations_sid_idx",
          "oidc_logout_revocations_sub_idx",
          "oidc_logout_revocations_expires_idx",
          "oidc_logout_jti_cache_expires_idx",
        ],
      ],
    );

    expect(indexes.rows.map((r) => r.indexname).sort()).toEqual([
      "accounts_user_id_idx",
      "oidc_logout_jti_cache_expires_idx",
      "oidc_logout_revocations_expires_idx",
      "oidc_logout_revocations_sid_idx",
      "oidc_logout_revocations_sub_idx",
      "project_members_managed_by_provider_idx",
    ]);
  });
});
