import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import { expect, it } from "vitest";

import { seedProject, seedRun } from "@/test-support/execution-host-seed";
import {
  applyMainMigration,
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDbUpTo,
} from "@/test-support/pg-container";

it("advances a populated 0418 database through the release ledger and preserves legacy identities and bytes", async () => {
  const from = "0419_rework_claim_failed_crashed";
  const through = "0426_space_release_steps_and_claims";
  const database = await startMainPostgresTestDbUpTo(
    { databaseName: "spaces_populated_upgrade" },
    from,
  );

  try {
    await declareCurrentTestDatabaseWriter(database);
    const userId = randomUUID();
    const runId = randomUUID();
    const artifactId = randomUUID();
    const conversationId = randomUUID();

    await database.pool.query(
      "INSERT INTO users(id,name,email,account_status,must_change_password) VALUES ($1,'Legacy reader',$2,'active',false)",
      [userId, "legacy-owner@example.test"],
    );
    const projectId = await seedProject(database.db, {
      slug: "existing-project",
    });

    await seedRun(database.db, {
      id: runId,
      projectId,
      runKind: "scratch",
      status: "Done",
    });
    await database.pool.query(
      "INSERT INTO artifact_instances(id,run_id,kind,producer,locator) VALUES ($1,$2,'human_note','human',$3)",
      [
        artifactId,
        runId,
        JSON.stringify({ kind: "inline", text: "Retained existing outcome" }),
      ],
    );
    await database.pool.query(
      "INSERT INTO librarian_conversations(id,user_id,history_generation) VALUES ($1,$2,2)",
      [conversationId, userId],
    );
    const legacy = () =>
      database.pool.query(
        `SELECT p.id AS project, p.slug, r.id AS run, r.status, a.id AS artifact, a.locator,
        l.id AS conversation, l.history_generation FROM projects p JOIN runs r ON r.project_id = p.id
        JOIN artifact_instances a ON a.run_id = r.id JOIN librarian_conversations l ON l.user_id=$1
        WHERE p.id=$2`,
        [userId, projectId],
      );
    const prior = (await legacy()).rows;

    expect(prior).toHaveLength(1);
    const journal = JSON.parse(
      await readFile("./lib/db/migrations/meta/_journal.json", "utf8"),
    ) as { entries: { tag: string }[] };
    const start = journal.entries.findIndex((entry) => entry.tag === from);
    const end = journal.entries.findIndex((entry) => entry.tag === through);

    expect(end - start).toBe(7);
    for (const { tag } of journal.entries.slice(start + 1, end + 1))
      await applyMainMigration(database.db, tag);
    expect((await legacy()).rows).toEqual(prior);
    expect(
      (await database.pool.query("SELECT count(*)::int AS count FROM spaces"))
        .rows,
    ).toEqual([{ count: 0 }]);
    expect(
      (
        await database.pool.query(
          "SELECT count(*)::int AS count FROM space_release_observations",
        )
      ).rows,
    ).toEqual([{ count: 0 }]);
  } finally {
    await database.stop();
  }
}, 120_000);
