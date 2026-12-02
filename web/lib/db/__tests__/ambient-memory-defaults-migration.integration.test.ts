import type { StartedPostgresTestDb } from "@/test-support/pg-container";
import type { VaultAccess } from "@/lib/agent-memory-vault/store";

import { createHash, randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { parseAgentMemoryMutation } from "@/lib/agent-memory-vault/commands";
import { agentMemoryVaultLimits } from "@/lib/agent-memory-vault/limits";
import { applyVaultMutation } from "@/lib/agent-memory-vault/store";
import { seedProject } from "@/test-support/execution-host-seed";
import {
  applyMainMigration,
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDbUpTo,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
let projectId: string;
let spaceId: string;
let userId: string;
let turnId: string;
let vaultId: string;
let shortNoteId: string;
let longNoteId: string;
let librarianItemId: string;

const shortContent =
  "---\ntags: [ops]\n---\nКороткая заметка о rollback_policy и откате миграций";
const longContent = `LongPrefix_${"x".repeat(4400)}_TailMarker`;

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

beforeAll(async () => {
  database = await startMainPostgresTestDbUpTo(
    { databaseName: "ambient_memory_defaults_upgrade" },
    "0429_space_release_qualification_generation",
  );
  await declareCurrentTestDatabaseWriter(database);

  const runnerId = "runner-ambient-test";

  await database.pool.query(
    `INSERT INTO platform_acp_runners (id, adapter, capability_agent, model, provider)
     VALUES ($1, 'claude', 'claude', 'claude-sonnet-4-6', '{"kind":"anthropic"}'::jsonb)
     ON CONFLICT (id) DO NOTHING`,
    [runnerId],
  );
  await database.pool.query(
    `INSERT INTO platform_runtime_settings (id, default_runner_id)
     VALUES ('singleton', $1)
     ON CONFLICT (id) DO NOTHING`,
    [runnerId],
  );

  projectId = await seedProject(database.db, {
    slug: "ambient-legacy-project",
  });

  userId = randomUUID();
  await database.pool.query(
    `INSERT INTO users (id, email, name, role, account_status, must_change_password)
     VALUES ($1, $2, 'Ambient Legacy Owner', 'member', 'active', false)`,
    [userId, `${userId}@example.test`],
  );

  spaceId = randomUUID();
  await database.pool.query(
    `INSERT INTO spaces (id, slug, name, description, status, scope_generation, revision, created_by_user_id)
     VALUES ($1, 'ambient-legacy-space', 'Ambient Legacy Space', '', 'active', 1, 1, $2)`,
    [spaceId, userId],
  );

  const discussionId = randomUUID();
  const messageId = randomUUID();

  await database.pool.query(
    `INSERT INTO space_discussions (id, scope_kind, space_id, title, created_by_user_id)
     VALUES ($1, 'space', $2, 'Legacy Discussion', $3)`,
    [discussionId, spaceId, userId],
  );
  await database.pool.query(
    `INSERT INTO space_discussion_messages
     (id, discussion_id, seq, role, author_user_id, scope_generation, context_epoch, body)
     VALUES ($1, $2, 1, 'user', $3, 1, 1, 'Need context')`,
    [messageId, discussionId, userId],
  );

  turnId = randomUUID();
  await database.pool.query(
    `INSERT INTO space_discussion_turns
     (id, discussion_id, trigger_message_id, attempt_seq, requested_by_user_id, status, scope_generation, context_epoch)
     VALUES ($1, $2, $3, 1, $4, 'completed', 1, 1)`,
    [turnId, discussionId, messageId, userId],
  );
  await database.pool.query(
    `INSERT INTO space_discussion_turn_sources
     (id, turn_id, project_id, source_kind, source_id, restriction_class, disclosed)
     VALUES ($1, $2, $3, 'brain', 'legacy-brain-rec-1', 'project_member', true)`,
    [randomUUID(), turnId, projectId],
  );

  vaultId = randomUUID();
  shortNoteId = randomUUID();
  longNoteId = randomUUID();
  const shortRevId = randomUUID();
  const longRevId = randomUUID();
  const authorJson = JSON.stringify({
    kind: "operator_import",
    userId,
  });

  const client = await database.pool.connect();

  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO agent_memory_vaults (id, project_id, agent_id)
       VALUES ($1, $2, 'test:ambient')`,
      [vaultId, projectId],
    );

    for (const [noteId, revId, path, content] of [
      [shortNoteId, shortRevId, "/memories/notes/short.md", shortContent],
      [longNoteId, longRevId, "/memories/notes/long.md", longContent],
    ] as const) {
      await client.query(
        `INSERT INTO agent_memory_notes (id, vault_id, path, head_revision_id)
         VALUES ($1, $2, $3, $4)`,
        [noteId, vaultId, path, revId],
      );
      await client.query(
        `INSERT INTO agent_memory_revisions
         (id, vault_id, note_id, path, kind, content_sha256, size_chars, size_bytes, author, source_project_ids)
         VALUES ($1, $2, $3, $4, 'created', $5, $6, $7, $8::jsonb, $9::text[])`,
        [
          revId,
          vaultId,
          noteId,
          path,
          sha256Hex(content),
          content.length,
          Buffer.byteLength(content, "utf8"),
          authorJson,
          [projectId],
        ],
      );
      await client.query(
        `INSERT INTO agent_memory_revision_payloads (vault_id, note_id, revision_id, content)
         VALUES ($1, $2, $3, $4)`,
        [vaultId, noteId, revId, content],
      );
      await client.query(
        `INSERT INTO agent_memory_note_index
         (vault_id, note_id, revision_id, path, basename_key, tags, aliases, alias_keys, headings, state, document)
         VALUES ($1, $2, $3, $4, $5, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, 'ready',
           to_tsvector('english', $6) || to_tsvector('russian', $6))`,
        [
          vaultId,
          noteId,
          revId,
          path,
          path.includes("short") ? "short" : "long",
          content,
        ],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  librarianItemId = randomUUID();
  const librarianContent =
    "Откат миграции deployRollbackPolicy при сбое database";

  await database.pool.query(
    `INSERT INTO librarian_memory_items (id, user_id, kind, content, scope, origin, revision)
     VALUES ($1, $2, 'fact', $3, 'general', 'explicit', 1)`,
    [librarianItemId, userId, librarianContent],
  );
  await database.pool.query(
    `INSERT INTO librarian_memory_item_revisions (item_id, revision, content)
     VALUES ($1, 1, $2)`,
    [librarianItemId, librarianContent],
  );

  await applyMainMigration(database.db, "0430_ambient_memory_defaults");
}, 180_000);

afterAll(async () => {
  await database?.stop();
});

describe("0430_ambient_memory_defaults populated upgrade", () => {
  it("runs standalone without Brain/pgvector and installs pg_trgm + maister_build_multilingual_tsv", async () => {
    const ext = await database.pool.query<{ extname: string }>(
      "SELECT extname FROM pg_extension WHERE extname IN ('pg_trgm', 'vector')",
    );
    const extNames = ext.rows.map((r) => r.extname);

    expect(extNames).toContain("pg_trgm");
    expect(extNames).not.toContain("vector");

    const fts = await database.pool.query<{
      matched: boolean;
      nullSafe: boolean;
    }>(
      `SELECT
         (public.maister_build_multilingual_tsv('DeploymentRunbook', 'Откат релиза rollback_policy', 'ops', '')
           @@ (websearch_to_tsquery('russian', 'откаты')
               || websearch_to_tsquery('english', 'deployment')
               || websearch_to_tsquery('simple', 'rollback_policy'))) AS matched,
         (public.maister_build_multilingual_tsv(NULL, 'откат', NULL, NULL) IS NOT NULL) AS "nullSafe"`,
    );

    expect(fts.rows[0]).toEqual({ matched: true, nullSafe: true });
  });

  it("adds ambient defaults and nullability on platform_runtime_settings, projects, and spaces", async () => {
    const settings = await database.pool.query<{
      ambient_memory_enabled: boolean;
    }>(
      "SELECT ambient_memory_enabled FROM platform_runtime_settings WHERE id = 'singleton'",
    );

    expect(settings.rows[0]?.ambient_memory_enabled).toBe(true);

    const project = await database.pool.query<{
      ambient_memory_enabled: boolean | null;
    }>("SELECT ambient_memory_enabled FROM projects WHERE id = $1", [
      projectId,
    ]);

    expect(project.rows[0]?.ambient_memory_enabled).toBeNull();

    const space = await database.pool.query<{
      ambient_company_knowledge_enabled: boolean;
    }>("SELECT ambient_company_knowledge_enabled FROM spaces WHERE id = $1", [
      spaceId,
    ]);

    expect(space.rows[0]?.ambient_company_knowledge_enabled).toBe(true);

    await database.pool.query(
      "UPDATE projects SET ambient_memory_enabled = false WHERE id = $1",
      [projectId],
    );
    await database.pool.query(
      "UPDATE spaces SET ambient_company_knowledge_enabled = false WHERE id = $1",
      [spaceId],
    );

    const updatedProject = await database.pool.query<{
      ambient_memory_enabled: boolean | null;
    }>("SELECT ambient_memory_enabled FROM projects WHERE id = $1", [
      projectId,
    ]);
    const updatedSpace = await database.pool.query<{
      ambient_company_knowledge_enabled: boolean;
    }>("SELECT ambient_company_knowledge_enabled FROM spaces WHERE id = $1", [
      spaceId,
    ]);

    expect(updatedProject.rows[0]?.ambient_memory_enabled).toBe(false);
    expect(updatedSpace.rows[0]?.ambient_company_knowledge_enabled).toBe(false);
  });

  it("backfills agent_memory_note_index.body_snippet to 4000 chars and populates it on new vault mutations", async () => {
    const backfilled = await database.pool.query<{
      note_id: string;
      body_snippet: string | null;
    }>(
      `SELECT note_id, body_snippet
       FROM agent_memory_note_index
       WHERE vault_id = $1`,
      [vaultId],
    );
    const byNote = new Map(
      backfilled.rows.map((r) => [r.note_id, r.body_snippet]),
    );

    expect(byNote.get(shortNoteId)).toBe(shortContent);
    expect(byNote.get(longNoteId)).toBe(longContent.slice(0, 4000));
    expect(byNote.get(longNoteId)?.length).toBe(4000);
    expect(byNote.get(longNoteId)).not.toContain("_TailMarker");

    const access: VaultAccess = {
      vaultId,
      actor: { kind: "human", userId },
      principalKey: `user:${userId}`,
      sourceProjectIds: [projectId],
      sourceRestrictions: [],
      writeAdmission: "apply",
      canRead: async () => true,
      capture: async () => {},
    };

    const writtenContent = `FreshHeader_${"z".repeat(4300)}_FreshTail`;
    const createResult = await applyVaultMutation(
      database.db,
      parseAgentMemoryMutation({
        command: "create",
        path: "/memories/notes/fresh-long.md",
        file_text: writtenContent,
        requestKey: "req-fresh-long-1",
        ifRevisionId: null,
        ifHash: null,
      }),
      async () => access,
      agentMemoryVaultLimits(),
    );

    expect(createResult.status).toBe("applied");
    if (createResult.status !== "applied") return;

    const freshNote = createResult.affected[0]!;
    const freshRow = await database.pool.query<{ body_snippet: string | null }>(
      `SELECT body_snippet
       FROM agent_memory_note_index
       WHERE vault_id = $1 AND note_id = $2`,
      [vaultId, freshNote.noteId],
    );

    expect(freshRow.rows[0]?.body_snippet).toBe(writtenContent.slice(0, 4000));
    expect(freshRow.rows[0]?.body_snippet?.length).toBe(4000);

    await applyVaultMutation(
      database.db,
      parseAgentMemoryMutation({
        command: "delete",
        path: freshNote.path,
        requestKey: "req-fresh-long-del-1",
        ifRevisionId: freshNote.revisionId,
        ifHash: freshNote.hash,
      }),
      async () => access,
      agentMemoryVaultLimits(),
    );

    const deletedRow = await database.pool.query(
      `SELECT 1 FROM agent_memory_note_index WHERE vault_id = $1 AND note_id = $2`,
      [vaultId, freshNote.noteId],
    );

    expect(deletedRow.rowCount).toBe(0);
  });

  it("creates GIN FTS and trigram indexes on agent_memory_note_index and librarian_memory_item_revisions", async () => {
    const indexes = await database.pool.query<{
      tablename: string;
      indexname: string;
      indexdef: string;
    }>(
      `SELECT tablename, indexname, indexdef
       FROM pg_indexes
       WHERE tablename IN ('agent_memory_note_index', 'librarian_memory_item_revisions')`,
    );

    const defs = indexes.rows.map((r) => `${r.tablename}:${r.indexdef}`);

    expect(
      defs.some(
        (d) =>
          d.startsWith("agent_memory_note_index:") &&
          d.includes("USING gin") &&
          d.includes("maister_build_multilingual_tsv"),
      ),
    ).toBe(true);
    expect(
      defs.some(
        (d) =>
          d.startsWith("agent_memory_note_index:") &&
          d.includes("USING gin") &&
          d.includes("gin_trgm_ops"),
      ),
    ).toBe(true);
    expect(
      defs.some(
        (d) =>
          d.startsWith("librarian_memory_item_revisions:") &&
          d.includes("USING gin") &&
          d.includes("maister_build_multilingual_tsv"),
      ),
    ).toBe(true);
    expect(
      defs.some(
        (d) =>
          d.startsWith("librarian_memory_item_revisions:") &&
          d.includes("USING gin") &&
          d.includes("gin_trgm_ops"),
      ),
    ).toBe(true);

    const noteHit = await database.pool.query<{ note_id: string }>(
      `SELECT note_id
       FROM agent_memory_note_index
       WHERE vault_id = $1
         AND public.maister_build_multilingual_tsv(path, body_snippet, '', '')
             @@ websearch_to_tsquery('russian', 'отката')`,
      [vaultId],
    );

    expect(noteHit.rows.map((r) => r.note_id)).toEqual([shortNoteId]);

    const librarianHit = await database.pool.query<{ item_id: string }>(
      `SELECT item_id
       FROM librarian_memory_item_revisions
       WHERE item_id = $1
         AND public.maister_build_multilingual_tsv('', content, '', '')
             @@ websearch_to_tsquery('russian', 'отката')
         AND word_similarity('deployRollback', left(content, 4000)) > 0.2`,
      [librarianItemId],
    );

    expect(librarianHit.rows.map((r) => r.item_id)).toEqual([librarianItemId]);
  });

  it("expands space_discussion_turn_sources_kind_check to admit company_knowledge", async () => {
    await database.pool.query(
      `INSERT INTO space_discussion_turn_sources
       (id, turn_id, project_id, source_kind, source_id, restriction_class, disclosed)
       VALUES ($1, $2, NULL, 'company_knowledge', 'co-rec-1', 'company_grant', true)`,
      [randomUUID(), turnId],
    );

    await expect(
      database.pool.query(
        `INSERT INTO space_discussion_turn_sources
         (id, turn_id, project_id, source_kind, source_id, restriction_class, disclosed)
         VALUES ($1, $2, NULL, 'invalid_kind', 'bad-rec', 'none', true)`,
        [randomUUID(), turnId],
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });
});
