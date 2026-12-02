import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { seedProjectRow, seedRun } from "@/test-support/execution-host-seed";
import {
  applyMainMigration,
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
  startMainPostgresTestDbUpTo,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
let projectId: string;
const authorUserId = randomUUID();
const editorUserId = randomUUID();
const taskId = randomUUID();
const legacyUnlinkedRunId = randomUUID();
const legacyLinkedRunId = randomUUID();

beforeAll(async () => {
  database = await startMainPostgresTestDbUpTo(
    { databaseName: "migration_0440_scratch_visibility" },
    "0439_attention_wake",
  );
  await declareCurrentTestDatabaseWriter(database);
  const project = await seedProjectRow(database.db);

  projectId = project.id;

  await database.db.execute(sql`
    INSERT INTO users (id, email)
    VALUES
      (${authorUserId}, ${`author-${authorUserId}@example.test`}),
      (${editorUserId}, ${`editor-${editorUserId}@example.test`})
  `);

  await database.db.execute(sql`
    INSERT INTO tasks (id, project_id, number, title, prompt)
    VALUES (${taskId}, ${projectId}, 1, 'Legacy task', 'Test prompt')
  `);

  await seedRun(database.db, {
    id: legacyUnlinkedRunId,
    projectId,
    runKind: "scratch",
    status: "Running",
  });
  await database.db.execute(sql`
    INSERT INTO scratch_runs
      (run_id, project_id, initial_prompt, base_branch, base_commit,
       dialog_status, created_by_user_id)
    VALUES (${legacyUnlinkedRunId}, ${projectId}, 'Legacy unlinked prompt', 'main', 'abc123',
            'Running', ${authorUserId})
  `);

  await seedRun(database.db, {
    id: legacyLinkedRunId,
    projectId,
    runKind: "scratch",
    status: "Review",
  });
  await database.db.execute(sql`
    INSERT INTO scratch_runs
      (run_id, project_id, initial_prompt, linked_task_id, base_branch, base_commit,
       dialog_status, created_by_user_id)
    VALUES (${legacyLinkedRunId}, ${projectId}, 'Legacy linked prompt', ${taskId}, 'main', 'def456',
            'Review', ${authorUserId})
  `);

  await applyMainMigration(database.db, "0440_scratch_run_visibility");
}, 180_000);

afterAll(async () => {
  await database?.stop();
});

describe("migration 0440: scratch_run_visibility (VIS-01, VIS-02, EDGE-VIS-06)", () => {
  it("backfills pre-existing unlinked and linked scratch_runs rows to 'project'", async () => {
    const result = await database.db.execute(sql`
      SELECT run_id, visibility, visibility_changed_at, visibility_changed_by
      FROM scratch_runs
      WHERE run_id IN (${legacyUnlinkedRunId}, ${legacyLinkedRunId})
      ORDER BY initial_prompt
    `);

    expect(result.rows).toHaveLength(2);
    for (const row of result.rows) {
      expect(row.visibility).toBe("project");
      expect(row.visibility_changed_at).toBeNull();
      expect(row.visibility_changed_by).toBeNull();
    }
  });

  it("defaults newly inserted scratch_runs omitting visibility to 'private'", async () => {
    const newRunId = randomUUID();

    await seedRun(database.db, {
      id: newRunId,
      projectId,
      runKind: "scratch",
      status: "Running",
    });
    await database.db.execute(sql`
      INSERT INTO scratch_runs
        (run_id, project_id, initial_prompt, base_branch, base_commit,
         dialog_status, created_by_user_id)
      VALUES (${newRunId}, ${projectId}, 'New default private prompt', 'main', 'ghi789',
              'Running', ${authorUserId})
    `);

    const inserted = await database.db.execute(sql`
      SELECT visibility FROM scratch_runs WHERE run_id = ${newRunId}
    `);

    expect(inserted.rows[0]?.visibility).toBe("private");
  });

  it("rejects invalid visibility values with scratch_runs_visibility_check (SQLSTATE 23514)", async () => {
    const badRunId = randomUUID();

    await seedRun(database.db, {
      id: badRunId,
      projectId,
      runKind: "scratch",
      status: "Running",
    });

    await expect(
      database.db.execute(sql`
        INSERT INTO scratch_runs
          (run_id, project_id, initial_prompt, visibility, base_branch, base_commit,
           dialog_status, created_by_user_id)
        VALUES (${badRunId}, ${projectId}, 'Bad visibility', 'public', 'main', 'jkl012',
                'Running', ${authorUserId})
      `),
    ).rejects.toMatchObject({
      cause: {
        code: "23514",
        constraint: "scratch_runs_visibility_check",
      },
    });
  });

  it("rejects (linked_task_id IS NOT NULL, visibility = 'private') with scratch_runs_linked_task_visibility_check (SQLSTATE 23514)", async () => {
    const linkedPrivateRunId = randomUUID();

    await seedRun(database.db, {
      id: linkedPrivateRunId,
      projectId,
      runKind: "scratch",
      status: "Running",
    });

    await expect(
      database.db.execute(sql`
        INSERT INTO scratch_runs
          (run_id, project_id, initial_prompt, linked_task_id, visibility,
           base_branch, base_commit, dialog_status, created_by_user_id)
        VALUES (${linkedPrivateRunId}, ${projectId}, 'Linked private', ${taskId}, 'private',
                'main', 'mno345', 'Running', ${authorUserId})
      `),
    ).rejects.toMatchObject({
      cause: {
        code: "23514",
        constraint: "scratch_runs_linked_task_visibility_check",
      },
    });

    await expect(
      database.db.execute(sql`
        UPDATE scratch_runs
        SET visibility = 'private'
        WHERE run_id = ${legacyLinkedRunId}
      `),
    ).rejects.toMatchObject({
      cause: {
        code: "23514",
        constraint: "scratch_runs_linked_task_visibility_check",
      },
    });
  });

  it("creates partial index scratch_runs_project_visibility_owner_idx on project_id IS NOT NULL", async () => {
    const indexes = await database.db.execute(sql`
      SELECT indexname, indexdef
      FROM pg_indexes
      WHERE tablename = 'scratch_runs'
        AND indexname = 'scratch_runs_project_visibility_owner_idx'
    `);

    expect(indexes.rows).toHaveLength(1);
    const indexdef = String(indexes.rows[0]?.indexdef ?? "");

    expect(indexdef).toMatch(/project_id.*visibility.*created_by_user_id/);
    expect(indexdef).toContain("project_id IS NOT NULL");
  });

  it("adds visibility_changed_at and visibility_changed_by with ON DELETE SET NULL FK to users.id", async () => {
    const columns = await database.db.execute(sql`
      SELECT column_name, data_type, is_nullable
      FROM information_schema.columns
      WHERE table_name = 'scratch_runs'
        AND column_name IN ('visibility', 'visibility_changed_at', 'visibility_changed_by')
      ORDER BY column_name
    `);

    expect(columns.rows).toEqual([
      {
        column_name: "visibility",
        data_type: "text",
        is_nullable: "NO",
      },
      {
        column_name: "visibility_changed_at",
        data_type: "timestamp with time zone",
        is_nullable: "YES",
      },
      {
        column_name: "visibility_changed_by",
        data_type: "text",
        is_nullable: "YES",
      },
    ]);

    const runId = randomUUID();

    await seedRun(database.db, {
      id: runId,
      projectId,
      runKind: "scratch",
      status: "Running",
    });
    await database.db.execute(sql`
      INSERT INTO scratch_runs
        (run_id, project_id, initial_prompt, visibility, visibility_changed_at,
         visibility_changed_by, base_branch, base_commit, dialog_status, created_by_user_id)
      VALUES (${runId}, ${projectId}, 'Audit FK check', 'project', now(),
              ${editorUserId}, 'main', 'pqr678', 'Running', ${authorUserId})
    `);

    await database.db.execute(sql`
      DELETE FROM users WHERE id = ${editorUserId}
    `);

    const afterDelete = await database.db.execute(sql`
      SELECT visibility_changed_by FROM scratch_runs WHERE run_id = ${runId}
    `);

    expect(afterDelete.rows[0]?.visibility_changed_by).toBeNull();
  });

  it("applies cleanly in the complete main migration lineage", async () => {
    const fresh = await startMainPostgresTestDb({
      databaseName: "migration_0440_empty",
    });

    try {
      const columns = await fresh.db.execute(sql`
        SELECT column_name, column_default, is_nullable
        FROM information_schema.columns
        WHERE table_name = 'scratch_runs'
          AND column_name = 'visibility'
      `);

      expect(columns.rows).toEqual([
        {
          column_name: "visibility",
          column_default: "'private'::text",
          is_nullable: "NO",
        },
      ]);
    } finally {
      await fresh.stop();
    }
  }, 180_000);
});
