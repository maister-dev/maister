import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  applyMainMigration,
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDbUpTo,
} from "@/test-support/pg-container";
import { seedProject, seedRun } from "@/test-support/execution-host-seed";

let database: StartedPostgresTestDb;
let ownerUserId: string;
let projectId: string;
let retainedProjectSlug: string;
let retainedTaskId: string;
let retainedRunId: string;
let retainedArtifactRevisionId: string;

beforeAll(async () => {
  database = await startMainPostgresTestDbUpTo(
    { databaseName: "spaces_phase1_upgrade" },
    "0419_rework_claim_failed_crashed",
  );
  await declareCurrentTestDatabaseWriter(database);

  ownerUserId = randomUUID();
  await database.pool.query(
    `INSERT INTO users (id, email, name, role, account_status, must_change_password)
     VALUES ($1, $2, 'Legacy Owner', 'member', 'active', false)`,
    [ownerUserId, `${ownerUserId}@example.test`],
  );

  projectId = await seedProject(database.db, { slug: "legacy-space-upgrade" });
  retainedProjectSlug = (
    await database.pool.query<{ slug: string }>(
      "SELECT slug FROM projects WHERE id = $1",
      [projectId],
    )
  ).rows[0].slug;

  const flowId = randomUUID();

  await database.pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, revision, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'legacy-flow', 'local', 'v1.0.0', 'abc123', '/tmp/legacy-flow', '{}'::jsonb, 1)`,
    [flowId, projectId],
  );

  retainedTaskId = randomUUID();
  await database.pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, created_by_user_id)
     VALUES ($1, $2, 1, 'Pre-0420 task', 'Legacy prompt', $3, 'Backlog', $4)`,
    [retainedTaskId, projectId, flowId, ownerUserId],
  );

  retainedRunId = await seedRun(database.db, {
    projectId,
    runKind: "scratch",
    status: "Done",
  });
  await database.pool.query(
    `INSERT INTO product_run_archives (user_id, run_id) VALUES ($1, $2)`,
    [ownerUserId, retainedRunId],
  );

  retainedArtifactRevisionId = randomUUID();
  await database.pool.query(
    `INSERT INTO product_artifact_revisions
     (id, run_id, result_id, revision, intent_key, request_digest, content_digest, assignment_id, assignment_epoch, turn_id, title, object_id)
     VALUES ($1, $2, 'res-1', 1, 'intent-1', $3, $3, $4, 1, $5, 'Pre-0420 artifact', $6)`,
    [
      retainedArtifactRevisionId,
      retainedRunId,
      "a".repeat(64),
      randomUUID(),
      randomUUID(),
      randomUUID(),
    ],
  );

  await applyMainMigration(database.db, "0420_spaces_core");
}, 180_000);

afterAll(async () => {
  await database?.stop();
});

describe("0420_spaces_core populated upgrade & constraints (V08 / SPC-11)", () => {
  it("preserves legacy projects, tasks, runs, archives, and artifacts untouched across 0419 -> 0420", async () => {
    const { rows: projRows } = await database.pool.query<{ slug: string }>(
      "SELECT slug FROM projects WHERE id = $1",
      [projectId],
    );
    const { rows: taskRows } = await database.pool.query<{ title: string }>(
      "SELECT title FROM tasks WHERE id = $1",
      [retainedTaskId],
    );
    const { rows: runRows } = await database.pool.query<{ status: string }>(
      "SELECT status FROM runs WHERE id = $1",
      [retainedRunId],
    );
    const { rows: archiveRows } = await database.pool.query<{ run_id: string }>(
      "SELECT run_id FROM product_run_archives WHERE user_id = $1",
      [ownerUserId],
    );
    const { rows: artifactRows } = await database.pool.query<{ id: string }>(
      "SELECT id FROM product_artifact_revisions WHERE id = $1",
      [retainedArtifactRevisionId],
    );

    expect(projRows).toEqual([{ slug: retainedProjectSlug }]);
    expect(taskRows).toEqual([{ title: "Pre-0420 task" }]);
    expect(runRows).toEqual([{ status: "Done" }]);
    expect(archiveRows).toEqual([{ run_id: retainedRunId }]);
    expect(artifactRows).toEqual([{ id: retainedArtifactRevisionId }]);
  });

  it("enforces CHECK, UNIQUE, and FK constraints on all six Phase 1 Space tables", async () => {
    const spaceId = randomUUID();

    await database.pool.query(
      `INSERT INTO spaces (id, slug, name, description, status, scope_generation, revision, created_by_user_id)
       VALUES ($1, 'maister-core', 'MAIster Core', '', 'active', 1, 1, $2)`,
      [spaceId, ownerUserId],
    );

    await expect(
      database.pool.query(
        `INSERT INTO spaces (id, slug, name, status, scope_generation, revision, created_by_user_id)
         VALUES ($1, 'maister-core', 'Duplicate', 'active', 1, 1, $2)`,
        [randomUUID(), ownerUserId],
      ),
    ).rejects.toMatchObject({ code: "23505" });

    await expect(
      database.pool.query(
        `INSERT INTO spaces (id, slug, name, status, scope_generation, revision, created_by_user_id)
         VALUES ($1, 'INVALID SLUG!', 'Bad Slug', 'active', 1, 1, $2)`,
        [randomUUID(), ownerUserId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      database.pool.query(
        `INSERT INTO spaces (id, slug, name, status, retired_at, scope_generation, revision, created_by_user_id)
         VALUES ($1, 'bad-retired', 'Bad Retired', 'retired', NULL, 1, 1, $2)`,
        [randomUUID(), ownerUserId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      database.pool.query(
        `INSERT INTO space_members (space_id, user_id, role) VALUES ($1, $2, 'superadmin')`,
        [spaceId, ownerUserId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await database.pool.query(
      `INSERT INTO space_members (space_id, user_id, role, added_by_user_id)
       VALUES ($1, $2, 'owner', $2)`,
      [spaceId, ownerUserId],
    );

    const ephemeralProjectId = await seedProject(database.db, {
      slug: "cascade-delete-project",
    });

    await database.pool.query(
      `INSERT INTO space_projects (id, space_id, project_id, status, added_by_user_id, added_in_generation)
       VALUES ($1, $2, $3, 'active', $4, 1)`,
      [randomUUID(), spaceId, ephemeralProjectId, ownerUserId],
    );

    await expect(
      database.pool.query(
        `INSERT INTO space_projects (id, space_id, project_id, status, added_by_user_id, added_in_generation)
         VALUES ($1, $2, $3, 'active', $4, 2)`,
        [randomUUID(), spaceId, ephemeralProjectId, ownerUserId],
      ),
    ).rejects.toMatchObject({ code: "23505" });

    await expect(
      database.pool.query(
        `INSERT INTO space_references (id, space_id, ref_kind, target_id, target_digest)
         VALUES ($1, $2, 'knowledge', 'rec-1', 'not-a-sha256')`,
        [randomUUID(), spaceId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      database.pool.query(
        `INSERT INTO space_orphan_recoveries (id, space_id, recovered_by_admin_id, granted_owner_user_id, reason)
         VALUES ($1, $2, $3, $3, '   ')`,
        [randomUUID(), spaceId, ownerUserId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      database.pool.query(
        `INSERT INTO space_idempotency_records
         (id, principal_user_id, space_id, scope_kind, resource_id, idempotency_key, request_digest, response_status, response_json, expires_at)
         VALUES ($1, $2, $3, 'space', 'create', 'short', $4, 201, '{}'::jsonb, now())`,
        [randomUUID(), ownerUserId, spaceId, "a".repeat(64)],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // Project deletion never blocks on Spaces (space_projects cascades).
    await database.pool.query("DELETE FROM projects WHERE id = $1", [
      ephemeralProjectId,
    ]);

    const { rows: remainingLinks } = await database.pool.query<{ id: string }>(
      "SELECT id FROM space_projects WHERE project_id = $1",
      [ephemeralProjectId],
    );

    expect(remainingLinks).toEqual([]);
  });
});
