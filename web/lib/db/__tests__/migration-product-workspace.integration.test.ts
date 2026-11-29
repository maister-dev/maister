import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, expect, it } from "vitest";

import { seedProject, seedRun } from "@/test-support/execution-host-seed";
import { upgradeMainTestDb } from "@/test-support/migration-upgrade";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDbUpTo,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const predecessor = "0410_hot_path_indexes";

let database: StartedPostgresTestDb;

beforeAll(async () => {
  database = await startMainPostgresTestDbUpTo(
    { databaseName: "product_workspace_upgrade" },
    predecessor,
  );
  await declareCurrentTestDatabaseWriter(database);
}, 180_000);

afterAll(async () => {
  await database?.stop();
});

it("PW-12 upgrades existing accounts and Run history with independent personal archives", async () => {
  const users = [randomUUID(), randomUUID()] as const;
  const projectId = await seedProject(database.db);
  const runId = await seedRun(database.db, { projectId });

  await database.pool.query(
    "INSERT INTO users (id, email) VALUES ($1, $2), ($3, $4)",
    [
      users[0],
      `${users[0]}@example.test`,
      users[1],
      `${users[1]}@example.test`,
    ],
  );

  await upgradeMainTestDb(database, predecessor);

  const readModes = async () =>
    (
      await database.pool.query<{ id: string; workspace_mode: string }>(
        "SELECT id, workspace_mode FROM users WHERE id = ANY($1::text[])",
        [users],
      )
    ).rows;

  expect(await readModes()).toEqual(
    expect.arrayContaining(
      users.map((id) => ({ id, workspace_mode: "engineering" })),
    ),
  );
  await database.pool.query(
    "UPDATE users SET workspace_mode = 'product' WHERE id = $1",
    [users[0]],
  );
  await expect(
    database.pool.query(
      "UPDATE users SET workspace_mode = 'other' WHERE id = $1",
      [users[0]],
    ),
  ).rejects.toMatchObject({ code: "23514" });

  await database.pool.query(
    "INSERT INTO product_run_archives(user_id, run_id) VALUES ($1, $3), ($2, $3)",
    [...users, runId],
  );
  await expect(
    database.pool.query(
      "INSERT INTO product_run_archives(user_id, run_id) VALUES ($1, $2)",
      [users[0], runId],
    ),
  ).rejects.toMatchObject({ code: "23505" });
  await database.pool.query("DELETE FROM users WHERE id = $1", [users[0]]);
  expect(
    (
      await database.pool.query(
        "SELECT user_id FROM product_run_archives WHERE run_id = $1",
        [runId],
      )
    ).rows,
  ).toEqual([{ user_id: users[1] }]);
  expect(
    (
      await database.pool.query("SELECT status FROM runs WHERE id = $1", [
        runId,
      ])
    ).rows,
  ).toEqual([{ status: "Running" }]);
  expect(await readModes()).toEqual([
    { id: users[1], workspace_mode: "engineering" },
  ]);

  await database.pool.query("DELETE FROM runs WHERE id = $1", [runId]);
  expect(
    (
      await database.pool.query(
        "SELECT user_id FROM product_run_archives WHERE run_id = $1",
        [runId],
      )
    ).rows,
  ).toEqual([]);
});
