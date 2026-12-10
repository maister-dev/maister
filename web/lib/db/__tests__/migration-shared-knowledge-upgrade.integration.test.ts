import { randomUUID } from "node:crypto";

import { readMigrationFiles } from "drizzle-orm/migrator";
import { expect, it } from "vitest";

import {
  findPendingBrainMigrations,
  findPendingMigrations,
} from "@/lib/db/check-migrations";
import { seedProjectRow } from "@/test-support/execution-host-seed";
import { migrateTestDatabase } from "@/test-support/migrate-test-database";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDbUpTo,
} from "@/test-support/pg-container";

const mainBaseline = "0488_scheduler_jobs_cron_timezone";
const brainMigration = {
  migrationsFolder: "./lib/db/brain-migrations",
  migrationsTable: "__drizzle_brain_migrations",
};

it("KW-01 preserves real predecessor revisions and only captures known head metadata during upgrade", async () => {
  const database = await startMainPostgresTestDbUpTo(
    { databaseName: "shared_knowledge_upgrade" },
    mainBaseline,
  );

  try {
    await declareCurrentTestDatabaseWriter(database);
    const predecessorBrain = readMigrationFiles(brainMigration).filter(
      (file) => file.folderMillis <= 1796237542186,
    );
    const client = await database.pool.connect();

    try {
      await client.query("BEGIN");
      await client.query(
        "CREATE SCHEMA drizzle; CREATE TABLE drizzle.__drizzle_brain_migrations(id serial PRIMARY KEY,hash text NOT NULL,created_at bigint)",
      );
      for (const file of predecessorBrain) {
        for (const statement of file.sql) await client.query(statement);
        await client.query(
          "INSERT INTO drizzle.__drizzle_brain_migrations(hash,created_at) VALUES ($1,$2)",
          [file.hash, file.folderMillis],
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    const { id: projectId } = await seedProjectRow(database.db);
    const recordId = randomUUID();

    await database.pool.query(
      `INSERT INTO brain_items(id,project_id,title,kind,content,confidence,content_hash,tags)
       VALUES ($1,$2,'Task status','lesson','An earlier assertion',1, 'early-hash', '["early-tag"]')`,
      [recordId, projectId],
    );
    await database.pool.query(
      `UPDATE brain_items SET content='Later assertion  ' || E'\\n', content_hash='new-hash', tags='["head-tag"]'
       WHERE id=$1`,
      [recordId],
    );

    const baseline = await database.pool.query(
      `SELECT revision, assertion, content_sha256, attribution, freshness FROM brain_record_revisions WHERE record_id=$1 ORDER BY revision`,
      [recordId],
    );

    expect(baseline.rows).toHaveLength(2);
    // The fixture already owns the Brain ledger. Main upgrade installs its
    // predecessor watermark and applies the outstanding main migration.
    await database.pool.query(
      "CREATE TABLE drizzle.__drizzle_migrations(id serial PRIMARY KEY,hash text NOT NULL,created_at bigint)",
    );
    const predecessorMain = readMigrationFiles({
      migrationsFolder: "./lib/db/migrations",
    }).filter((file) => file.folderMillis <= 1796658021023);

    await database.pool.query(
      "INSERT INTO drizzle.__drizzle_migrations(hash,created_at) SELECT * FROM unnest($1::text[],$2::bigint[])",
      [
        predecessorMain.map((file) => file.hash),
        predecessorMain.map((file) => file.folderMillis),
      ],
    );
    await migrateTestDatabase(database.pool, {
      migrationsFolder: "./lib/db/migrations",
    });
    await migrateTestDatabase(database.pool, brainMigration);
    await migrateTestDatabase(database.pool, brainMigration);

    expect(await findPendingMigrations(database.db)).toEqual([]);
    expect(await findPendingBrainMigrations(database.db)).toEqual([]);

    const retained = await database.pool.query(
      `SELECT revision, assertion, content_sha256, attribution, freshness, path, tags
       FROM brain_record_revisions WHERE record_id=$1 ORDER BY revision`,
      [recordId],
    );

    expect(retained.rows).toEqual([
      { ...baseline.rows[0], path: null, tags: null },
      { ...baseline.rows[1], path: null, tags: ["head-tag"] },
    ]);
    await expect(
      database.pool.query(
        "UPDATE brain_record_revisions SET tags='[\"invented\"]' WHERE record_id=$1 AND revision=1",
        [recordId],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "brain_record_revision_immutable",
    });
  } finally {
    await database.stop();
  }
}, 120000);
