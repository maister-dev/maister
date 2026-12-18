import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { readMigrationFiles } from "drizzle-orm/migrator";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { seedProject, seedRun } from "@/test-support/execution-host-seed";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDbUpTo,
  applyMainMigration,
} from "@/test-support/pg-container";

const BRAIN_MIGRATIONS_DIR = "./lib/db/brain-migrations";
const BRAIN_MIGRATIONS_TABLE = "__drizzle_brain_migrations";
const PRE_0014_CUTOFF_TAG = "0013_attention_wake";

let database: StartedPostgresTestDb;
let projectId: string;
let companyId: string;
let userId: string;
let preUpgradeProjItemId: string;
let preUpgradeCompanyItemId: string;
let preUpgradeChunkId: string;
let preUpgradeCompanySourceId: string;
let preUpgradeExplicitSnapId: string;
let preUpgradeAmbientSnapId: string;
let duplicateAmbientSnapshotId: string;
let librarianTurnId: string;
let librarianConversationId: string;
let spaceTurnId: string;
let spaceDiscussionId: string;
let scratchRunId: string;
let flowRunId: string;

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

async function applyPre0014BrainMigrations(
  db: StartedPostgresTestDb,
): Promise<void> {
  const journal = JSON.parse(
    await readFile(join(BRAIN_MIGRATIONS_DIR, "meta", "_journal.json"), "utf8"),
  ) as {
    entries: Array<{ idx: number; tag: string; when: number }>;
  };
  const cutoffIdx = journal.entries.findIndex(
    (entry) => entry.tag === PRE_0014_CUTOFF_TAG,
  );

  if (cutoffIdx < 0) {
    throw new Error(`Missing brain baseline ${PRE_0014_CUTOFF_TAG}`);
  }

  const preEntries = journal.entries.slice(0, cutoffIdx + 1);
  const cutoffWhen = journal.entries[cutoffIdx]!.when;
  const client = await db.pool.connect();

  try {
    await client.query("BEGIN");
    for (const entry of preEntries) {
      const sqlText = await readFile(
        join(BRAIN_MIGRATIONS_DIR, `${entry.tag}.sql`),
        "utf8",
      );
      const statements = sqlText
        .split("--> statement-breakpoint")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);

      for (const stmt of statements) {
        await client.query(stmt);
      }
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  const applied = readMigrationFiles({
    migrationsFolder: BRAIN_MIGRATIONS_DIR,
  }).filter((entry) => entry.folderMillis <= cutoffWhen);

  await db.pool.query(
    `CREATE TABLE IF NOT EXISTS drizzle.${BRAIN_MIGRATIONS_TABLE} (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint)`,
  );
  await db.pool.query(
    `INSERT INTO drizzle.${BRAIN_MIGRATIONS_TABLE} (hash, created_at) SELECT * FROM unnest($1::text[], $2::bigint[])`,
    [applied.map((e) => e.hash), applied.map((e) => e.folderMillis)],
  );
}

beforeAll(async () => {
  database = await startMainPostgresTestDbUpTo(
    {
      databaseName: "brain_multilingual_upgrade",
    },
    "0441_ambient_memory_defaults",
  );
  await database.pool.query("CREATE SCHEMA IF NOT EXISTS drizzle");
  await declareCurrentTestDatabaseWriter(database);

  await applyPre0014BrainMigrations(database);

  companyId = (
    await database.pool.query<{ id: string }>("SELECT id FROM companies")
  ).rows[0]!.id;
  projectId = await seedProject(database.db, { slug: "brain-upgrade-proj" });

  userId = randomUUID();
  await database.pool.query(
    `INSERT INTO users (id, email, name, role, account_status, must_change_password)
     VALUES ($1, $2, 'Brain Upgrade User', 'admin', 'active', false)`,
    [userId, `${userId}@example.test`],
  );

  scratchRunId = await seedRun(database.db, {
    projectId: "",
    runKind: "scratch",
    status: "Running",
  });
  flowRunId = await seedRun(database.db, {
    projectId,
    runKind: "flow",
    status: "Running",
  });

  librarianConversationId = randomUUID();
  const segmentId = randomUUID();
  const libMsgId = randomUUID();

  await database.pool.query(
    `INSERT INTO librarian_conversations (id, user_id) VALUES ($1, $2)`,
    [librarianConversationId, userId],
  );
  await database.pool.query(
    `INSERT INTO librarian_segments (id, conversation_id, ordinal, started_at)
     VALUES ($1, $2, 1, now())`,
    [segmentId, librarianConversationId],
  );
  await database.pool.query(
    `INSERT INTO librarian_messages (id, conversation_id, segment_id, seq, author_kind, body)
     VALUES ($1, $2, $3, 1, 'owner', 'Check migration memory')`,
    [libMsgId, librarianConversationId, segmentId],
  );

  librarianTurnId = randomUUID();
  await database.pool.query(
    `INSERT INTO librarian_turns (id, conversation_id, segment_id, message_id, variant, status)
     VALUES ($1, $2, $3, $4, 'owner_message', 'completed')`,
    [librarianTurnId, librarianConversationId, segmentId, libMsgId],
  );

  const spaceId = randomUUID();

  await database.pool.query(
    `INSERT INTO spaces (id, slug, name, description, status, scope_generation, revision, created_by_user_id)
     VALUES ($1, 'brain-upgrade-space', 'Brain Upgrade Space', '', 'active', 1, 1, $2)`,
    [spaceId, userId],
  );
  spaceDiscussionId = randomUUID();
  const spaceMsgId = randomUUID();

  await database.pool.query(
    `INSERT INTO space_discussions (id, scope_kind, space_id, title, created_by_user_id)
     VALUES ($1, 'space', $2, 'Space Upgrade Disc', $3)`,
    [spaceDiscussionId, spaceId, userId],
  );
  await database.pool.query(
    `INSERT INTO space_discussion_messages
     (id, discussion_id, seq, role, author_user_id, scope_generation, context_epoch, body)
     VALUES ($1, $2, 1, 'user', $3, 1, 1, 'Discuss company knowledge')`,
    [spaceMsgId, spaceDiscussionId, userId],
  );
  spaceTurnId = randomUUID();
  await database.pool.query(
    `INSERT INTO space_discussion_turns
     (id, discussion_id, trigger_message_id, attempt_seq, requested_by_user_id, status, scope_generation, context_epoch)
     VALUES ($1, $2, $3, 1, $4, 'completed', 1, 1)`,
    [spaceTurnId, spaceDiscussionId, spaceMsgId, userId],
  );

  // Seed pre-0014 brain_items (project + company), brain_sources, brain_chunks, and brain_snapshots.
  preUpgradeProjItemId = randomUUID();
  await database.pool.query(
    `INSERT INTO brain_items (id, project_id, kind, title, content, status, confidence, content_hash, tags)
     VALUES ($1, $2, 'decision', 'Откат миграций Postgres', 'Используйте transactional DDL и checkDeploymentSafety при деплое.', 'active', 0.9, $3, '["postgres", "миграция"]'::jsonb)`,
    [preUpgradeProjItemId, projectId, sha256Hex("proj-item")],
  );

  preUpgradeCompanyItemId = randomUUID();
  await database.pool.query(
    `INSERT INTO brain_items (id, company_id, kind, title, content, status, confidence, content_hash, tags)
     VALUES ($1, $2, 'procedure', 'Incident Runbook', 'Restart systemd unit carefully and verify healthz.', 'active', 0.95, $3, '["runbook", "ops"]'::jsonb)`,
    [preUpgradeCompanyItemId, companyId, sha256Hex("company-item")],
  );

  const projSourceId = randomUUID();

  await database.pool.query(
    `INSERT INTO brain_sources (id, project_id, kind, path, chunker_id, chunker_version)
     VALUES ($1, $2, 'code', 'web/lib/brain/hybrid-search.ts', 'ts-ast', '1')`,
    [projSourceId, projectId],
  );
  preUpgradeChunkId = randomUUID();
  await database.pool.query(
    `INSERT INTO brain_chunks (id, source_id, project_id, stable_id, kind, title, path, symbol, content, content_hash)
     VALUES ($1, $2, $3, 'chunk-1', 'function', 'Hybrid Search', 'web/lib/brain/hybrid-search.ts', 'resolveRollbackPolicy', 'Функция поиска rollback_policy для RU и EN запросов.', $4)`,
    [preUpgradeChunkId, projSourceId, projectId, sha256Hex("chunk-1")],
  );

  preUpgradeCompanySourceId = randomUUID();
  await database.pool.query(
    `INSERT INTO brain_sources (id, company_id, kind, path, title, submitted_content, source_hash, chunker_id, chunker_version)
     VALUES ($1, $2, 'text', 'submitted:runbook', 'Runbook Source', 'Submitted runbook text', $3, 'native_submission', '1')`,
    [preUpgradeCompanySourceId, companyId, sha256Hex("submitted-runbook")],
  );

  preUpgradeExplicitSnapId = randomUUID();
  await database.pool.query(
    `INSERT INTO brain_snapshots (id, project_id, actor_type, actor_id, trigger, query, query_hash, embedding_model, returned_items, ranker_version)
     VALUES ($1, $2, 'user', $3, 'explicit', 'q1', 'h1', 'text-embedding-3-small', '[]'::jsonb, 'v1')`,
    [preUpgradeExplicitSnapId, projectId, userId],
  );

  preUpgradeAmbientSnapId = randomUUID();
  duplicateAmbientSnapshotId = randomUUID();
  await database.pool.query(
    `INSERT INTO brain_snapshots (id, project_id, run_id, actor_type, actor_id, trigger, query, query_hash, embedding_model, returned_items, ranker_version)
     VALUES ($1, $2, $3, 'system', 'runner', 'ambient', 'q2', 'h2', 'text-embedding-3-small', '[]'::jsonb, 'v1'),
            ($4, $2, $3, 'system', 'runner', 'ambient', 'q2', 'h2', 'text-embedding-3-small', '[]'::jsonb, 'v1')`,
    [preUpgradeAmbientSnapId, projectId, flowRunId, duplicateAmbientSnapshotId],
  );

  // Upgrade across 0014 and 0015 and verify idempotent re-run.
  await migrate(database.db, {
    migrationsFolder: BRAIN_MIGRATIONS_DIR,
    migrationsTable: BRAIN_MIGRATIONS_TABLE,
  });
  await migrate(database.db, {
    migrationsFolder: BRAIN_MIGRATIONS_DIR,
    migrationsTable: BRAIN_MIGRATIONS_TABLE,
  });
  await database.pool.query(
    `INSERT INTO scratch_runs(run_id, project_id, initial_prompt, base_branch, base_commit, created_by_user_id)
     VALUES ($1,$2,'test','main','abcdef',$3)`,
    [scratchRunId, projectId, userId],
  );
  const owned = {
    tier: "owned",
    recordId: preUpgradeProjItemId,
    revision: 1,
    excerpt: "private text",
  };
  const indexed = {
    tier: "indexed",
    ownerId: projectId,
    chunkId: preUpgradeChunkId,
    excerpt: "private text",
  };
  await database.pool.query(
    `INSERT INTO brain_snapshots(id,project_id,run_id,surface,scratch_message_id,actor_type,actor_id,trigger,
        query,query_hash,embedding_model,retrieval_mode,returned_items,ranker_version)
     VALUES ($1,$2,$3,'scratch','first','user',$4,'ambient','q','h',NULL,'lexical-only',$5::jsonb,'v2'),
       ($6,$2,$3,'scratch','second','user',$4,'ambient','q','h',NULL,'lexical-only',$7::jsonb,'v2')`,
    [
      randomUUID(),
      projectId,
      scratchRunId,
      userId,
      JSON.stringify([owned, indexed]),
      randomUUID(),
      JSON.stringify([owned, { tier: "unexpected" }]),
    ],
  );
  await applyMainMigration(database.db, "0442_scratch_ambient_sources");
}, 180_000);

afterAll(async () => {
  await database?.stop();
});

describe("populated multilingual and ambient migration upgrade", () => {
  it("retains the union of Scratch source identities without excerpts and fails closed on unexpected sources", async () => {
    const result = await database.pool.query<{
      ambient_sources: unknown[];
      visibility: string;
    }>(
      "SELECT ambient_sources, visibility FROM scratch_runs WHERE run_id=$1",
      [scratchRunId],
    );

    expect(result.rows[0]!.visibility).toBe("private");
    expect(result.rows[0]!.ambient_sources).toHaveLength(3);
    expect(result.rows[0]!.ambient_sources).toEqual(
      expect.arrayContaining([
        { tier: "owned", recordId: preUpgradeProjItemId, revision: 1 },
        { tier: "indexed", projectId, chunkId: preUpgradeChunkId },
        null,
      ]),
    );
  });
  it("generates tsv_multi, trgm_title, trgm_body on brain_items and brain_chunks without tripping brain_items_revision_consistent", async () => {
    const itemMatch = await database.pool.query<{
      id: string;
      trgm_title: string;
      trgm_body: string;
    }>(
      `SELECT id, trgm_title, trgm_body
       FROM brain_items
       WHERE id = $1
         AND tsv_multi @@ websearch_to_tsquery('russian', 'отката')
         AND tsv_multi @@ websearch_to_tsquery('simple', 'checkDeploymentSafety')
         AND tsv_multi @@ websearch_to_tsquery('russian', 'миграций')`,
      [preUpgradeProjItemId],
    );

    expect(itemMatch.rows).toHaveLength(1);
    expect(itemMatch.rows[0]?.trgm_title).toBe("откат миграций postgres");
    expect(itemMatch.rows[0]?.trgm_body.length).toBeLessThanOrEqual(4000);

    const companyItemMatch = await database.pool.query<{ id: string }>(
      `SELECT id
       FROM brain_items
       WHERE id = $1
         AND tsv_multi @@ websearch_to_tsquery('english', 'runbook')`,
      [preUpgradeCompanyItemId],
    );

    expect(companyItemMatch.rows).toHaveLength(1);

    const chunkMatch = await database.pool.query<{
      id: string;
      trgm_title: string;
    }>(
      `SELECT id, trgm_title
       FROM brain_chunks
       WHERE id = $1
         AND tsv_multi @@ websearch_to_tsquery('simple', 'resolveRollbackPolicy')
         AND tsv_multi @@ websearch_to_tsquery('russian', 'поиск')`,
      [preUpgradeChunkId],
    );

    expect(chunkMatch.rows).toHaveLength(1);
    expect(chunkMatch.rows[0]?.trgm_title).toContain("resolverollbackpolicy");

    const indexes = await database.pool.query<{ indexname: string }>(
      `SELECT indexname
       FROM pg_indexes
       WHERE tablename IN ('brain_items', 'brain_chunks')`,
    );
    const idxNames = new Set(indexes.rows.map((r) => r.indexname));

    for (const expectedIdx of [
      "brain_items_tsv_multi_gin",
      "brain_items_trgm_title_gin",
      "brain_items_trgm_body_gin",
      "brain_chunks_tsv_multi_gin",
      "brain_chunks_trgm_title_gin",
      "brain_chunks_trgm_body_gin",
    ]) {
      expect(idxNames.has(expectedIdx)).toBe(true);
    }
  });

  it("supports dual-owner brain_index_jobs while preserving brain_source_owner_check", async () => {
    const jobId = randomUUID();

    await database.pool.query(
      `INSERT INTO brain_index_jobs (id, project_id, company_id, source_id, reason)
       VALUES ($1, NULL, $2, NULL, 'manual')`,
      [jobId, companyId],
    );

    const jobRow = await database.pool.query<{
      attempts: number;
      next_attempt_at: Date | null;
      last_error: unknown;
    }>(
      "SELECT attempts, next_attempt_at, last_error FROM brain_index_jobs WHERE id = $1",
      [jobId],
    );

    expect(jobRow.rows[0]).toEqual({
      attempts: 0,
      next_attempt_at: null,
      last_error: null,
    });

    await expect(
      database.pool.query(
        `INSERT INTO brain_index_jobs (id, project_id, source_id, reason)
         VALUES ($1, NULL, $2, 'manual')`,
        [randomUUID(), preUpgradeCompanySourceId],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "brain_source_owner_check",
    });

    await expect(
      database.pool.query(
        `INSERT INTO brain_index_jobs (id, project_id, company_id, source_id, reason)
         VALUES ($1, NULL, $2, $3, 'manual')`,
        [randomUUID(), companyId, preUpgradeCompanySourceId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      database.pool.query(
        `INSERT INTO brain_index_jobs (id, project_id, company_id, reason)
         VALUES ($1, NULL, NULL, 'manual')`,
        [randomUUID()],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      database.pool.query(
        `INSERT INTO brain_index_jobs (id, project_id, company_id, reason)
         VALUES ($1, $2, $3, 'manual')`,
        [randomUUID(), projectId, companyId],
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("upgrades brain_snapshots with surface-aware owner checks, nullable embedding_model, dedup indexes, and turn cascades", async () => {
    const preRows = await database.pool.query<{
      id: string;
      surface: string;
      retrieval_mode: string;
    }>(
      "SELECT id, surface, retrieval_mode FROM brain_snapshots WHERE id = ANY($1::text[])",
      [
        [
          preUpgradeExplicitSnapId,
          preUpgradeAmbientSnapId,
          duplicateAmbientSnapshotId,
        ],
      ],
    );
    const byId = new Map(preRows.rows.map((r) => [r.id, r]));

    expect(byId.get(preUpgradeExplicitSnapId)).toEqual({
      id: preUpgradeExplicitSnapId,
      surface: "explicit",
      retrieval_mode: "hybrid",
    });
    expect(byId.get(preUpgradeAmbientSnapId)).toEqual({
      id: preUpgradeAmbientSnapId,
      surface: "flow",
      retrieval_mode: "hybrid",
    });

    expect(byId.get(duplicateAmbientSnapshotId)).toEqual({
      id: duplicateAmbientSnapshotId,
      surface: "flow",
      retrieval_mode: "hybrid",
    });

    const libSnapId = randomUUID();

    await database.pool.query(
      `INSERT INTO brain_snapshots
       (id, surface, librarian_turn_id, actor_type, actor_id, trigger, query, query_hash, retrieval_mode, embedding_model, returned_items, ranker_version, rendered_chars, scope_counts)
       VALUES ($1, 'librarian', $2, 'user', $3, 'ambient', 'q', 'h-lib', 'lexical-only', NULL, '[]'::jsonb, 'hybrid-rrf-v2', 120, '{"personal":1}'::jsonb)`,
      [libSnapId, librarianTurnId, userId],
    );

    const spaceSnapId = randomUUID();

    await database.pool.query(
      `INSERT INTO brain_snapshots
       (id, surface, space_discussion_turn_id, actor_type, actor_id, trigger, query, query_hash, retrieval_mode, embedding_model, returned_items, ranker_version)
       VALUES ($1, 'space_discussion', $2, 'user', $3, 'ambient', 'q', 'h-space', 'lexical-only', NULL, '[]'::jsonb, 'hybrid-rrf-v2')`,
      [spaceSnapId, spaceTurnId, userId],
    );

    const scratchMsgId = randomUUID();

    await database.pool.query(
      `INSERT INTO brain_snapshots
       (id, surface, run_id, scratch_message_id, scratch_turn_seq, actor_type, actor_id, trigger, query, query_hash, retrieval_mode, embedding_model, returned_items, ranker_version)
       VALUES ($1, 'scratch', $2, $3, 1, 'user', $4, 'ambient', 'q', 'h-scratch', 'hybrid', 'text-embedding-3-small', '[]'::jsonb, 'hybrid-rrf-v2')`,
      [randomUUID(), scratchRunId, scratchMsgId, userId],
    );

    await database.pool.query(
      `INSERT INTO brain_snapshots
       (id, surface, company_id, run_id, actor_type, actor_id, trigger, query, query_hash, retrieval_mode, embedding_model, returned_items, ranker_version)
       VALUES ($1, 'company_agent', $2, $3, 'agent', 'agent:ops', 'ambient', 'q', 'h-co', 'lexical-only', NULL, '[]'::jsonb, 'hybrid-rrf-v2')`,
      [randomUUID(), companyId, scratchRunId],
    );

    // Reject hybrid without embedding_model.
    await expect(
      database.pool.query(
        `INSERT INTO brain_snapshots
         (id, surface, company_id, run_id, actor_type, actor_id, trigger, query, query_hash, retrieval_mode, embedding_model, returned_items, ranker_version)
         VALUES ($1, 'company_agent', $2, $3, 'agent', 'agent:ops', 'ambient', 'q', 'h-bad-hybrid', 'hybrid', NULL, '[]'::jsonb, 'hybrid-rrf-v2')`,
        [randomUUID(), companyId, scratchRunId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // Reject both project_id and company_id set.
    await expect(
      database.pool.query(
        `INSERT INTO brain_snapshots
         (id, surface, project_id, company_id, actor_type, actor_id, trigger, query, query_hash, retrieval_mode, embedding_model, returned_items, ranker_version)
         VALUES ($1, 'explicit', $2, $3, 'user', $4, 'explicit', 'q', 'h-both', 'lexical-only', NULL, '[]'::jsonb, 'hybrid-rrf-v2')`,
        [randomUUID(), projectId, companyId, userId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // Reject missing surface anchor.
    await expect(
      database.pool.query(
        `INSERT INTO brain_snapshots
         (id, surface, actor_type, actor_id, trigger, query, query_hash, retrieval_mode, embedding_model, returned_items, ranker_version)
         VALUES ($1, 'librarian', 'user', $2, 'ambient', 'q', 'h-no-turn', 'lexical-only', NULL, '[]'::jsonb, 'hybrid-rrf-v2')`,
        [randomUUID(), userId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // Enforce dedup uniqueness on librarian turn, scratch msg, and NULLS NOT DISTINCT run ambient.
    await expect(
      database.pool.query(
        `INSERT INTO brain_snapshots
         (id, surface, librarian_turn_id, actor_type, actor_id, trigger, query, query_hash, retrieval_mode, embedding_model, returned_items, ranker_version)
         VALUES ($1, 'librarian', $2, 'user', $3, 'ambient', 'q', 'h-lib-dup', 'lexical-only', NULL, '[]'::jsonb, 'hybrid-rrf-v2')`,
        [randomUUID(), librarianTurnId, userId],
      ),
    ).rejects.toMatchObject({ code: "23505" });

    await expect(
      database.pool.query(
        `INSERT INTO brain_snapshots
         (id, surface, run_id, scratch_message_id, scratch_turn_seq, actor_type, actor_id, trigger, query, query_hash, retrieval_mode, embedding_model, returned_items, ranker_version)
         VALUES ($1, 'scratch', $2, $3, 2, 'user', $4, 'ambient', 'q', 'h-scratch-dup', 'lexical-only', NULL, '[]'::jsonb, 'hybrid-rrf-v2')`,
        [randomUUID(), scratchRunId, scratchMsgId, userId],
      ),
    ).rejects.toMatchObject({ code: "23505" });

    await expect(
      database.pool.query(
        `INSERT INTO brain_snapshots
         (id, surface, company_id, run_id, node_attempt_id, actor_type, actor_id, trigger, query, query_hash, retrieval_mode, embedding_model, returned_items, ranker_version)
         VALUES ($1, 'company_agent', $2, $3, NULL, 'agent', 'agent:ops', 'ambient', 'q', 'h-co', 'lexical-only', NULL, '[]'::jsonb, 'hybrid-rrf-v2')`,
        [randomUUID(), companyId, scratchRunId],
      ),
    ).rejects.toMatchObject({ code: "23505" });

    // Deleting librarian_turns and space_discussion_turns cascades snapshots.
    await database.pool.query("DELETE FROM librarian_turns WHERE id = $1", [
      librarianTurnId,
    ]);
    await database.pool.query(
      "DELETE FROM space_discussion_turns WHERE id = $1",
      [spaceTurnId],
    );

    const remainingTurnSnaps = await database.pool.query(
      "SELECT id FROM brain_snapshots WHERE id = ANY($1::text[])",
      [[libSnapId, spaceSnapId]],
    );

    expect(remainingTurnSnaps.rowCount).toBe(0);
  });

  it("widens brain_record_revisions provenance for human_direct and blocks raw overwrites", async () => {
    const recordId = randomUUID();
    const content = "Human-authored canonical deployment procedure.";
    const client = await database.pool.connect();

    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('maister.knowledge_writer', 'native_v1', true)",
      );
      await client.query(
        `INSERT INTO brain_items (id, project_id, kind, title, content, status, confidence, content_hash, current_revision)
         VALUES ($1, $2, 'procedure', 'Direct Procedure', $3, 'active', 1.0, $4, 1)`,
        [recordId, projectId, content, sha256Hex(content)],
      );
      await client.query(
        `INSERT INTO brain_record_revisions
         (record_id, revision, assertion, title, kind, basis, content_sha256, attribution, freshness, provenance, tags)
         VALUES ($1, 1, $2, 'Direct Procedure', 'procedure', 'observed', $3, $4::jsonb, $5::jsonb, 'human_direct', '[]'::jsonb)`,
        [
          recordId,
          content,
          sha256Hex(content),
          JSON.stringify({ kind: "user", id: userId }),
          JSON.stringify({ state: "current", applicability: "applicable" }),
        ],
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }

    await expect(
      database.pool.query(
        `INSERT INTO brain_record_revisions
         (record_id, revision, assertion, title, kind, basis, content_sha256, attribution, freshness, provenance)
         VALUES ($1, 2, '', 'Direct Procedure', 'procedure', 'observed', $2, '{}'::jsonb, '{}'::jsonb, 'human_direct')`,
        [recordId, sha256Hex("")],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      database.pool.query(
        "UPDATE brain_items SET content = 'tamper' WHERE id = $1",
        [recordId],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "brain_record_native_writer_required",
    });
  });

  it("enforces uniqueness and immutability on brain_direct_write_deliveries and brain_freshness_overrides plus project cascade", async () => {
    const cascadeProjectId = await seedProject(database.db, {
      slug: "brain-cascade-proj",
    });
    const projRecordId = randomUUID();
    const content = "Cascadeable direct record";
    const client = await database.pool.connect();

    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('maister.knowledge_writer', 'native_v1', true)",
      );
      await client.query(
        `INSERT INTO brain_items (id, project_id, kind, title, content, status, confidence, content_hash, current_revision)
         VALUES ($1, $2, 'state_fact', 'Cascade Record', $3, 'active', 1.0, $4, 1)`,
        [projRecordId, cascadeProjectId, content, sha256Hex(content)],
      );
      await client.query(
        `INSERT INTO brain_record_revisions
         (record_id, revision, assertion, title, kind, basis, content_sha256, attribution, freshness, provenance, tags)
         VALUES ($1, 1, $2, 'Cascade Record', 'state_fact', 'observed', $3, '{}'::jsonb, '{}'::jsonb, 'human_direct', '[]'::jsonb)`,
        [projRecordId, content, sha256Hex(content)],
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }

    const deliveryId = randomUUID();

    await database.pool.query(
      `INSERT INTO brain_direct_write_deliveries
       (id, project_id, company_id, principal_key, delivery_key, request_digest, record_id, revision)
       VALUES ($1, $2, NULL, 'user:u1', 'delivery-key-1', $3, $4, 1)`,
      [deliveryId, cascadeProjectId, sha256Hex("req-1"), projRecordId],
    );

    await expect(
      database.pool.query(
        `INSERT INTO brain_direct_write_deliveries
         (id, project_id, company_id, principal_key, delivery_key, request_digest, record_id, revision)
         VALUES ($1, $2, NULL, 'user:u1', 'delivery-key-1', $3, $4, 1)`,
        [randomUUID(), cascadeProjectId, sha256Hex("req-2"), projRecordId],
      ),
    ).rejects.toMatchObject({ code: "23505" });

    await expect(
      database.pool.query(
        "UPDATE brain_direct_write_deliveries SET delivery_key = 'tamper-key' WHERE id = $1",
        [deliveryId],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "brain_submission_immutable",
    });

    await expect(
      database.pool.query(
        "DELETE FROM brain_direct_write_deliveries WHERE id = $1",
        [deliveryId],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "brain_submission_immutable",
    });

    const compDeliveryId = randomUUID();

    await database.pool.query(
      `INSERT INTO brain_direct_write_deliveries
       (id, project_id, company_id, principal_key, delivery_key, request_digest, record_id, revision)
       VALUES ($1, NULL, $2, 'user:u1', 'company-deliv-1', $3, $4, 1)`,
      [
        compDeliveryId,
        companyId,
        sha256Hex("comp-req-1"),
        preUpgradeCompanyItemId,
      ],
    );

    await expect(
      database.pool.query(
        `INSERT INTO brain_direct_write_deliveries
         (id, project_id, company_id, principal_key, delivery_key, request_digest, record_id, revision)
         VALUES ($1, NULL, $2, 'user:u1', 'company-deliv-1', $3, $4, 1)`,
        [
          randomUUID(),
          companyId,
          sha256Hex("comp-req-2"),
          preUpgradeCompanyItemId,
        ],
      ),
    ).rejects.toMatchObject({ code: "23505" });

    const staleId = randomUUID();
    const currentId = randomUUID();

    await database.pool.query(
      `INSERT INTO brain_freshness_overrides
       (id, record_id, record_revision, state, reason, actor, idempotency_key, request_digest)
       VALUES ($1, $2, 1, 'stale', 'Outdated API', $3::jsonb, 'freshness-key-1', $4)`,
      [
        staleId,
        projRecordId,
        JSON.stringify({ kind: "user", id: userId }),
        sha256Hex("stale-1"),
      ],
    );
    await database.pool.query(
      `INSERT INTO brain_freshness_overrides
       (id, record_id, record_revision, state, reason, actor, idempotency_key, request_digest)
       VALUES ($1, $2, 1, 'current', 'Verified still accurate', $3::jsonb, 'freshness-key-2', $4)`,
      [
        currentId,
        projRecordId,
        JSON.stringify({ kind: "user", id: userId }),
        sha256Hex("current-1"),
      ],
    );

    const overrides = await database.pool.query<{
      id: string;
      override_sequence: string;
      state: string;
    }>(
      `SELECT id, override_sequence::text, state
       FROM brain_freshness_overrides
       WHERE record_id = $1
       ORDER BY override_sequence ASC`,
      [projRecordId],
    );

    expect(overrides.rows).toHaveLength(2);
    expect(Number(overrides.rows[1]!.override_sequence)).toBeGreaterThan(
      Number(overrides.rows[0]!.override_sequence),
    );
    expect(overrides.rows.map((r) => r.state)).toEqual(["stale", "current"]);

    const headRevision = await database.pool.query<{
      current_revision: number;
    }>("SELECT current_revision FROM brain_items WHERE id = $1", [
      projRecordId,
    ]);

    expect(headRevision.rows[0]?.current_revision).toBe(1);

    await expect(
      database.pool.query(
        `INSERT INTO brain_freshness_overrides
         (id, record_id, record_revision, state, reason, actor, idempotency_key, request_digest)
         VALUES ($1, $2, 1, 'stale', 'Dup key', '{}'::jsonb, 'freshness-key-1', $3)`,
        [randomUUID(), projRecordId, sha256Hex("dup-1")],
      ),
    ).rejects.toMatchObject({ code: "23505" });

    await expect(
      database.pool.query(
        "UPDATE brain_freshness_overrides SET reason = 'tamper' WHERE id = $1",
        [staleId],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "brain_record_revision_immutable",
    });

    await expect(
      database.pool.query(
        "DELETE FROM brain_freshness_overrides WHERE id = $1",
        [staleId],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "brain_record_revision_immutable",
    });

    await database.pool.query("DELETE FROM projects WHERE id = $1", [
      cascadeProjectId,
    ]);

    const leftoverOverrides = await database.pool.query(
      "SELECT 1 FROM brain_freshness_overrides WHERE record_id = $1",
      [projRecordId],
    );
    const leftoverDeliveries = await database.pool.query(
      "SELECT 1 FROM brain_direct_write_deliveries WHERE id = $1",
      [deliveryId],
    );

    expect(leftoverOverrides.rowCount).toBe(0);
    expect(leftoverDeliveries.rowCount).toBe(0);
  });
});
