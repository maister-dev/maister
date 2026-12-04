import { randomUUID } from "node:crypto";

import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vitest";

import { declareWriterCapability } from "@/lib/db/writer-capability";
import {
  seedLocalHost,
  seedProjectRow,
  seedRun,
} from "@/test-support/execution-host-seed";
import { upgradeMainTestDb } from "@/test-support/migration-upgrade";
import { startMainPostgresTestDbUpTo } from "@/test-support/pg-container";

const predecessor = "0434_r1_scratch_question_owner";

it("IT-EDGE-MP-01 adds a publication ledger while preserving prior runtime objects", async () => {
  const database = await startMainPostgresTestDbUpTo(
    { databaseName: "media_publication_upgrade" },
    predecessor,
  );

  try {
    const project = await seedProjectRow(database.db);
    const seedClient = await database.pool.connect();
    let runId: string;
    try {
      await declareWriterCapability(seedClient);
      runId = await seedRun(drizzle(seedClient), { projectId: project.id });
    } finally {
      seedClient.release();
    }
    const host = await seedLocalHost(database.db);
    const objectId = randomUUID();

    await database.pool.query(
      `INSERT INTO execution_runtime_objects
        (id, run_id, execution_host_id, kind, logical_name, mime_type, generation, retention_class, state)
       VALUES ($1, $2, $3, 'attachment', 'example.json', 'application/json', 1, 'run', 'pending')`,
      [objectId, runId, host.id],
    );
    await upgradeMainTestDb(database, predecessor);

    const client = await database.pool.connect();
    try {
      await declareWriterCapability(client);
      const legacyObject = await client.query(
        "SELECT state, sha256, declared_sha256 FROM execution_runtime_objects WHERE id = $1",
        [objectId],
      );

      expect(legacyObject.rows).toEqual([
        { state: "pending", sha256: null, declared_sha256: null },
      ]);
      const publication = await client.query(
        `INSERT INTO media_publications
          (id, run_id, producer_scope, intent_key, request_digest, source_kind, source_witness, reserved_object_id)
         VALUES ($1, $2, 'flow:fixture', 'output-1', $3, 'named_output', '{"attemptId":"fixture"}', $4)
         RETURNING state, generation, sha256`,
        [randomUUID(), runId, "a".repeat(64), randomUUID()],
      );

      expect(publication.rows).toEqual([
        { state: "pending", generation: null, sha256: null },
      ]);
    } finally {
      client.release();
    }
  } finally {
    await database.stop();
  }
}, 120_000);
