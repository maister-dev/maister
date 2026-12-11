import type { VaultAccess } from "@/lib/agent-memory-vault/store";

import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";

import { sql } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { parseAgentMemoryMutation } from "@/lib/agent-memory-vault/commands";
import { agentMemoryVaultLimits } from "@/lib/agent-memory-vault/limits";
import { searchMemory } from "@/lib/agent-memory-vault/search";
import { applyVaultMutation } from "@/lib/agent-memory-vault/store";
import {
  seedBrainProject,
  seedPlatformSettings,
  startBrainTestDb,
  stopBrainTestDb,
  type BrainTestDb,
} from "@/lib/brain/__tests__/helpers";
import { selectAmbientItems } from "@/lib/brain/ambient";
import { sha256 } from "@/lib/brain/codec";
import {
  ensureAgentMemoryEmbeddingIndex,
  ensureEmbeddingIndex,
} from "@/lib/brain/embedding-index";
import { resetHybridSearchCircuitBreaker } from "@/lib/brain/hybrid-search";
import { resolveKnowledgePrincipal } from "@/lib/brain/knowledge-access";
import {
  InvalidKeysetCursorError,
  knowledgeCursorScope,
  signKnowledgeCursor,
} from "@/lib/brain/knowledge-cursor";
import {
  searchKnowledge,
  searchKnowledgeNumberedPage,
} from "@/lib/brain/knowledge-search";
import { BRAIN_POLICY } from "@/lib/brain/policy";
import { recall, writeBrainSnapshot } from "@/lib/brain/recall";
import { RANKER_VERSION } from "@/lib/brain/recall-ranker";
import { runBrainReindexSweep } from "@/lib/brain/reindex";
import { updateBrainSettings } from "@/lib/brain/settings";
import {
  loadBrainHealthStatus,
  loadProjectBrainPanelData,
  type BrainUiDb,
} from "@/lib/brain/ui-queries";
import { seedActiveUser } from "@/test-support/librarian-seed";

const DIMS = 8;
let ctx: BrainTestDb;
let server: Server;
let serverUrl: string;
let embedFault: "none" | "503" = "none";

function topicVector(text: string): number[] {
  const lower = text.toLowerCase();
  const v = new Array<number>(DIMS).fill(0);

  if (lower.includes("миграц") || lower.includes("migration")) v[0] = 1;
  else if (lower.includes("auth") || lower.includes("токен")) v[1] = 1;
  else if (lower.includes("restart") || lower.includes("рестарт")) v[2] = 1;
  else if (lower.includes("postgres") || lower.includes("checkpoint")) v[3] = 1;
  else v[7] = 1;

  return v;
}

async function configureServer(model = "wiring-embed-v1") {
  await updateBrainSettings(
    {
      embeddingBaseUrl: serverUrl,
      embeddingModel: model,
      embeddingDimensions: DIMS,
      embeddingApiKeyRef: null,
      distillModel: "distill-v1",
    },
    ctx.db,
  );
  await ensureEmbeddingIndex(ctx.db, model, DIMS);
  await ensureAgentMemoryEmbeddingIndex(ctx.db, model, DIMS);
}

async function clearEmbeddings() {
  await ctx.db.execute(sql`
    UPDATE platform_runtime_settings
    SET embedding_base_url = NULL,
        embedding_model = NULL,
        embedding_dimensions = NULL,
        embedding_api_key_ref = NULL
    WHERE id = 'singleton'
  `);
}

async function insertProjectItem(opts: {
  projectId: string;
  title: string;
  content: string;
  kind?: string;
  confidence?: number;
  visibility?: "owner_grants" | "restricted";
  expiresAt?: string | null;
  restrictions?: unknown[];
  createdAt?: string;
  vector?: number[];
  model?: string;
}): Promise<string> {
  const id = randomUUID();
  const hash = sha256(opts.content);
  const createdAt = opts.createdAt ?? new Date().toISOString();

  await ctx.db.execute(sql`
    INSERT INTO brain_items
      (id, project_id, kind, title, content, status, confidence, content_hash, visibility, expires_at, source_restrictions, created_at)
    VALUES
      (${id}, ${opts.projectId}, ${opts.kind ?? "lesson"}, ${opts.title}, ${opts.content}, 'active',
       ${opts.confidence ?? 0.8}, ${hash}, ${opts.visibility ?? "owner_grants"},
       ${opts.expiresAt ?? null}::timestamptz, ${JSON.stringify(opts.restrictions ?? [])}::jsonb,
       ${createdAt}::timestamptz)
  `);

  if (opts.vector) {
    const model = opts.model ?? "wiring-embed-v1";

    await ctx.db.execute(sql`
      INSERT INTO brain_embeddings
        (id, item_id, split_ordinal, vector, embedding_provider, embedding_model, embedding_dimensions, embedding_version, source_hash, content_hash)
      VALUES
        (${randomUUID()}, ${id}, 0, ${`[${opts.vector.join(",")}]`}::vector, 'openai_compatible',
         ${model}, ${DIMS}, ${`${model}@${DIMS}`}, ${hash}, ${hash})
    `);
  }

  return id;
}

beforeAll(async () => {
  ctx = await startBrainTestDb();

  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];

    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const parsed = JSON.parse(Buffer.concat(chunks).toString()) as {
      input?: string[];
    };

    if (embedFault === "503") {
      res.writeHead(503, { "content-type": "application/json" }).end("{}");

      return;
    }

    const inputs = parsed.input ?? [];

    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        data: inputs.map((text, index) => ({
          index,
          embedding: topicVector(text),
        })),
      }),
    );
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();

  if (!addr || typeof addr === "string") {
    throw new Error("Expected TCP server address");
  }

  serverUrl = `http://127.0.0.1:${addr.port}`;
}, 180_000);

afterAll(async () => {
  server?.close();
  await stopBrainTestDb(ctx);
});

beforeEach(async () => {
  embedFault = "none";
  resetHybridSearchCircuitBreaker();
  await seedPlatformSettings(ctx.db);
  await clearEmbeddings();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Task 8 — hybrid retrieval wiring & Cursor v2", () => {
  it("recall() degrades to lexical-only without throwing, matches RU/camelCase/typo, filters expired/restricted, and writes lexical-only snapshots", async () => {
    const projectId = await seedBrainProject(ctx.db);

    const ruId = await insertProjectItem({
      projectId,
      title: "Миграции базы",
      content: "Настраиваем миграцию баз данных перед релизом",
    });
    const codeId = await insertProjectItem({
      projectId,
      title: "ACP Runner API",
      content: "Route handler getAdminAcpRunners returns active runners",
    });
    const typoId = await insertProjectItem({
      projectId,
      title: "Checkpoint guide",
      content: "PostgreSQL checkpoint recovery steps for operators",
    });
    const expiredId = await insertProjectItem({
      projectId,
      title: "Expired migration note",
      content: "Настраиваем миграцию баз данных (устарело)",
      expiresAt: "2020-01-01T00:00:00Z",
    });
    const restrictedId = await insertProjectItem({
      projectId,
      title: "Restricted migration note",
      content: "Настраиваем миграцию баз данных (секрет)",
      visibility: "restricted",
    });

    const ruHits = await recall(projectId, "настройка миграций базы", {
      db: ctx.db,
      limit: 5,
    });

    expect(ruHits.map((h) => h.id)).toContain(ruId);
    expect(ruHits.map((h) => h.id)).not.toContain(expiredId);
    expect(ruHits.map((h) => h.id)).not.toContain(restrictedId);

    const codeHits = await recall(projectId, "getAdminAcpRunners", {
      db: ctx.db,
      limit: 5,
    });

    expect(codeHits[0]?.id).toBe(codeId);

    const typoHits = await recall(projectId, "PostgeSQL chekpoint", {
      db: ctx.db,
      limit: 5,
    });

    expect(typoHits[0]?.id).toBe(typoId);

    // Lexical-only snapshot persistence satisfies 0015 constraint
    await writeBrainSnapshot(ctx.db, {
      projectId,
      actorType: "user",
      actorId: "u-lex",
      trigger: "explicit",
      query: "настройка миграций базы",
      embeddingModel: null,
      retrievalMode: "lexical-only",
      returnedItems: [{ tier: "owned", itemId: ruId, score: ruHits[0]!.score }],
      rankerVersion: RANKER_VERSION,
    });

    const snap = await ctx.db.execute(sql`
      SELECT retrieval_mode, embedding_model
      FROM brain_snapshots
      WHERE project_id = ${projectId}
      ORDER BY created_at DESC
      LIMIT 1
    `);

    expect(snap.rows[0]).toEqual({
      retrieval_mode: "lexical-only",
      embedding_model: null,
    });

    // Also degrades on 503 outage without throwing
    await configureServer();
    embedFault = "503";
    const outageHits = await recall(projectId, "настройка миграций базы", {
      db: ctx.db,
      limit: 5,
    });

    expect(outageHits.map((h) => h.id)).toContain(ruId);
  });

  it("IT-KW-09 searchKnowledge() runs hybrid RRF with pre-LIMIT authZ, excludes expired, coalesces freshness overrides, returns snippets, and enforces Cursor v2", async () => {
    vi.stubEnv("AUTH_SECRET", "hybrid-wiring-cursor-v2-secret");
    await configureServer();

    const userId = await seedActiveUser(ctx.db, { role: "admin" });
    const principal = { kind: "user" as const, userId };
    const allowedProjectId = await seedBrainProject(ctx.db);
    const forbiddenProjectId = await seedBrainProject(ctx.db);

    await ctx.db.execute(sql`
      INSERT INTO project_members (id, project_id, user_id, role)
      VALUES (${randomUUID()}, ${allowedProjectId}, ${userId}, 'owner')
    `);

    // Seed restricted project-sourced items inside allowedProject that transitively require forbiddenProjectId
    // Note: admin bypasses project_members in knowledgeOwnerActionPolicy! So test with a non-admin member user!
    const memberId = await seedActiveUser(ctx.db, { role: "member" });
    const memberPrincipal = { kind: "user" as const, userId: memberId };

    await ctx.db.execute(sql`
      INSERT INTO project_members (id, project_id, user_id, role)
      VALUES (${randomUUID()}, ${allowedProjectId}, ${memberId}, 'member')
    `);

    const tag = `tag-${randomUUID().slice(0, 8)}`;

    // 3 unauthorized records (restricted via source_restrictions to forbiddenProjectId) with high vector match
    for (let i = 0; i < 3; i++) {
      await insertProjectItem({
        projectId: allowedProjectId,
        title: `${tag} Restricted migration ${i}`,
        content: `Миграция базы данных секрет ${tag} ${i}`,
        restrictions: [{ kind: "project", projectId: forbiddenProjectId }],
        vector: topicVector("migration"),
      });
    }

    // Expired record
    await insertProjectItem({
      projectId: allowedProjectId,
      title: `${tag} Expired migration`,
      content: `Миграция базы данных expired ${tag}`,
      expiresAt: "2020-01-01T00:00:00Z",
      vector: topicVector("migration"),
    });

    // 3 authorized records with varying timestamps & contents
    const auth1 = await insertProjectItem({
      projectId: allowedProjectId,
      title: `${tag} Настраиваем миграцию`,
      content: `Инструкция: настраиваем миграцию баз данных ${tag} шаг 1`,
      createdAt: "2026-01-01T00:00:00.000Z",
      vector: topicVector("migration"),
    });
    const auth2 = await insertProjectItem({
      projectId: allowedProjectId,
      title: `${tag} Миграция сервиса`,
      content: `Порядок миграции схемы ${tag} шаг 2`,
      createdAt: "2026-01-02T00:00:00.000Z",
      vector: topicVector("migration"),
    });
    const auth3 = await insertProjectItem({
      projectId: allowedProjectId,
      title: `${tag} Откат миграции`,
      content: `Быстрый откат миграции ${tag} шаг 3`,
      createdAt: "2026-01-03T00:00:00.000Z",
      vector: topicVector("migration"),
    });

    await insertProjectItem({
      projectId: allowedProjectId,
      title: "Flowers",
      content: "Botanical catalogue of garden flowers",
    });

    // Ensure brain_freshness_overrides coalesces onto rev 1 (trigger already created rev 1 on brain_items INSERT)
    await ctx.db.execute(sql`
      INSERT INTO brain_freshness_overrides
        (record_id, record_revision, state, reason, actor, idempotency_key, request_digest)
      VALUES
        (${auth1}, 1, 'stale', 'Outdated migration script', '{"kind":"user","id":"u"}'::jsonb, 'override-key-12345', ${sha256("stale-override")})
    `);

    // Freshness coalesced filter sees 'stale' override on auth1
    const stalePage = await searchKnowledge(ctx.db, memberPrincipal, {
      owner: { kind: "project", projectId: allowedProjectId },
      q: "миграции",
      freshness: "stale",
      limit: 10,
    });

    expect(stalePage.items.map((i) => i.id)).toEqual([auth1]);

    // conflict: "resolved" still returns []
    const resolvedPage = await searchKnowledge(ctx.db, memberPrincipal, {
      owner: { kind: "project", projectId: allowedProjectId },
      q: "миграции",
      conflict: "resolved",
      limit: 10,
    });

    expect(resolvedPage.items).toEqual([]);

    // Pre-LIMIT fill & Cursor v2 pagination across all 3 authorized rows
    const p1 = await searchKnowledge(ctx.db, memberPrincipal, {
      owner: { kind: "project", projectId: allowedProjectId },
      q: `${tag} миграции`,
      limit: 2,
    });

    expect(p1.retrievalMode).toBe("hybrid");
    expect(p1.items).toHaveLength(2);
    expect(p1.items[0]).toMatchObject({
      position: 1,
      revision: 1,
      matchedBy: expect.arrayContaining(["vector"]),
    });
    expect(p1.items[0]?.snippet?.some((s) => s.match)).toBe(true);
    expect(p1.nextCursor).not.toBeNull();

    const p2 = await searchKnowledge(ctx.db, memberPrincipal, {
      owner: { kind: "project", projectId: allowedProjectId },
      q: `${tag} миграции`,
      limit: 2,
      cursor: p1.nextCursor!,
    });

    expect(p2.items).toHaveLength(1);
    expect(p2.nextCursor).toBeNull();
    const seen = new Set([
      ...p1.items.map((i) => i.id),
      ...p2.items.map((i) => i.id),
    ]);

    expect(seen).toEqual(new Set([auth1, auth2, auth3]));

    const filters = {
      owner: { kind: "project" as const, projectId: allowedProjectId },
      q: `${tag} миграции`,
      limit: 2,
    };
    const first = await searchKnowledgeNumberedPage(
      ctx.db,
      memberPrincipal,
      filters,
      1,
    );
    const clamped = await searchKnowledgeNumberedPage(
      ctx.db,
      memberPrincipal,
      filters,
      99,
    );

    expect(first).toMatchObject({
      items: p1.items,
      total: 3,
      page: 1,
      pageCount: 2,
      retrievalMode: "hybrid",
    });
    expect(clamped).toMatchObject({
      items: p2.items.map((item) => ({ ...item, position: item.position + 2 })),
      total: 3,
      page: 2,
      pageCount: 2,
      retrievalMode: "hybrid",
    });

    // Switching mode mid-pagination (hybrid -> lexical-only) MUST reject with InvalidKeysetCursorError
    embedFault = "503";
    resetHybridSearchCircuitBreaker();

    await expect(
      searchKnowledge(ctx.db, memberPrincipal, {
        owner: { kind: "project", projectId: allowedProjectId },
        q: `${tag} миграции`,
        limit: 2,
        cursor: p1.nextCursor!,
      }),
    ).rejects.toBeInstanceOf(InvalidKeysetCursorError);

    // Lexical-only page from scratch succeeds transparently
    const lexPage = await searchKnowledge(ctx.db, principal, {
      owner: { kind: "project", projectId: allowedProjectId },
      q: `${tag} миграции`,
      limit: 10,
    });

    expect(lexPage.retrievalMode).toBe("lexical-only");
    expect(lexPage.items.map((i) => i.id)).toEqual(
      expect.arrayContaining([auth1, auth2, auth3]),
    );
  });

  it("IT-KW-09 returns the exact later embedding passage for a Russian vector-only query in both search surfaces", async () => {
    await configureServer();
    const projectId = await seedBrainProject(ctx.db);
    const deniedProjectId = await seedBrainProject(ctx.db);
    const userId = await seedActiveUser(ctx.db, { role: "member" });
    const principal = { kind: "user" as const, userId };

    await ctx.db.execute(sql`
      INSERT INTO project_members (id, project_id, user_id, role)
      VALUES (${randomUUID()}, ${projectId}, ${userId}, 'member')
    `);

    const opening = "Window inventory. ".repeat(429).trimEnd();
    const passage = [
      "The incident operator confirms the release was staged. "
        .repeat(9)
        .trimEnd(),
      "Restart the worker only after its queue has drained.",
    ].join("\n\n");
    const id = await insertProjectItem({
      projectId,
      title: "Operations handbook",
      content: `${opening}\n\n${passage}`,
    });

    await insertProjectItem({
      projectId,
      title: "Restricted operations handbook",
      content: `${opening}\n\n${passage} This material belongs to a different project.`,
      restrictions: [{ kind: "project", projectId: deniedProjectId }],
    });
    await runBrainReindexSweep({ db: ctx.db });

    const filters = {
      owner: { kind: "project" as const, projectId },
      q: "Когда можно выполнить рестарт?",
      limit: 10,
    };

    const cursorPage = await searchKnowledge(ctx.db, principal, filters);
    const numberedPage = await searchKnowledgeNumberedPage(
      ctx.db,
      principal,
      filters,
      1,
    );

    expect(cursorPage.items).toHaveLength(1);
    expect(cursorPage.items[0]).toMatchObject({
      id,
      revision: 1,
      matchedBy: ["vector"],
      semanticPassage: { ordinal: 1, text: passage },
    });
    expect(numberedPage.items).toEqual(cursorPage.items);

    await ctx.db.execute(sql`
      UPDATE brain_embeddings SET source_hash=${sha256("different passage")}
      WHERE item_id=${id} AND split_ordinal=1
    `);

    const unverifiable = await searchKnowledge(ctx.db, principal, filters);

    expect(unverifiable.items[0]).toMatchObject({ id, matchedBy: ["vector"] });
    expect(unverifiable.items[0]).not.toHaveProperty("semanticPassage");
  });

  it("loadProjectBrainPanelData returns recent items when query is empty, snippets when searching, and loadBrainHealthStatus reports health", async () => {
    await configureServer();
    const projectId = await seedBrainProject(ctx.db);

    const itemId = await insertProjectItem({
      projectId,
      title: "Recent brain item",
      content: "Пошаговый план рестарта сервиса после сбоя",
      vector: topicVector("рестарт"),
    });

    const viewerId = await seedActiveUser(ctx.db, { role: "admin" });
    const restrictedId = await insertProjectItem({
      projectId,
      title: "Restricted restart",
      content: "restricted private restart",
      visibility: "restricted",
    });

    await insertProjectItem({
      projectId,
      title: "Expired restart",
      content: "expired private restart",
      expiresAt: "2000-01-01T00:00:00Z",
    });
    const beforeGrant = await loadBrainHealthStatus(
      ctx.db as unknown as BrainUiDb,
      { projectId, userId: viewerId },
    );

    expect(beforeGrant.indexedCount).toBe(1);
    const emptyData = await loadProjectBrainPanelData(
      ctx.db as unknown as BrainUiDb,
      { projectId, userId: viewerId },
      "",
    );

    expect(emptyData.memory.map((m) => m.id)).toEqual([itemId]);

    const queryData = await loadProjectBrainPanelData(
      ctx.db as unknown as BrainUiDb,
      { projectId, userId: viewerId },
      "рестарт сервиса",
    );

    expect(queryData.retrievalMode).toBe("hybrid");
    expect(queryData.memory[0]?.id).toBe(itemId);
    expect(queryData.memory[0]?.snippet?.some((s) => s.match)).toBe(true);

    await ctx.db.execute(sql`
      INSERT INTO brain_record_grants(record_id,principal_type,principal_id,action,created_by)
      VALUES (${restrictedId},'user',${viewerId},'knowledge:read',jsonb_build_object('kind','user','id',${viewerId}::text,'runId',null,'attemptId',null))
    `);
    const afterGrant = await loadProjectBrainPanelData(
      ctx.db,
      { projectId, userId: viewerId },
      "restart",
      "",
      1,
      restrictedId,
    );

    expect(afterGrant.memory.map((item) => item.id)).toContain(restrictedId);
    expect(afterGrant.selectedMemory?.id).toBe(restrictedId);

    const health = await loadBrainHealthStatus(ctx.db as unknown as BrainUiDb, {
      projectId,
      userId: viewerId,
    });

    expect(health).toMatchObject({
      retrievalMode: "hybrid",
      indexedCount: 2,
      chunkCount: 0,
      embeddingModel: "wiring-embed-v1",
      embeddingDimensions: DIMS,
    });
  });

  it("searchMemory() defaults to hybrid RRF, falls back to lexical-only, matches typos/CJK via pg_trgm, and captures only delivered revisions", async () => {
    vi.stubEnv("MAISTER_AGENT_MEMORY_VECTOR_ENABLED", "1");
    await configureServer();

    const projectId = await seedBrainProject(ctx.db);
    const vaultRows = await ctx.db.execute(sql`
      INSERT INTO agent_memory_vaults (project_id, agent_id)
      VALUES (${projectId}, 'agent:hybrid-search')
      RETURNING id
    `);
    const vaultId = String(vaultRows.rows[0]?.id);
    const captured: string[] = [];
    let hiddenId = "";

    const access: VaultAccess = {
      vaultId,
      principalKey: "user:vault-search",
      actor: { kind: "human", userId: "vault-search" },
      sourceProjectIds: [projectId],
      sourceRestrictions: [],
      writeAdmission: "apply",
      canRead: async (_tx, rev) => rev.id !== hiddenId,
      capture: async (_tx, revs) => {
        captured.push(...revs.map((r) => r.id));
      },
    };
    const prepare = async () => access;

    const typoNote = await applyVaultMutation(
      ctx.db,
      parseAgentMemoryMutation({
        command: "create",
        path: "/memories/checkpoint.md",
        file_text: "PostgreSQL checkpoint recovery runbook",
        ifRevisionId: null,
        ifHash: null,
        requestKey: "vault-typo",
      }),
      prepare,
      agentMemoryVaultLimits(),
    );
    const cjkNote = await applyVaultMutation(
      ctx.db,
      parseAgentMemoryMutation({
        command: "create",
        path: "/memories/lock-cjk.md",
        file_text: "分布式锁超时处理手册",
        ifRevisionId: null,
        ifHash: null,
        requestKey: "vault-cjk",
      }),
      prepare,
      agentMemoryVaultLimits(),
    );
    const hiddenNote = await applyVaultMutation(
      ctx.db,
      parseAgentMemoryMutation({
        command: "create",
        path: "/memories/secret-cjk.md",
        file_text: "分布式锁超时处理内部密钥",
        ifRevisionId: null,
        ifHash: null,
        requestKey: "vault-hidden",
      }),
      prepare,
      agentMemoryVaultLimits(),
    );

    if (
      typoNote.status !== "applied" ||
      cjkNote.status !== "applied" ||
      hiddenNote.status !== "applied"
    ) {
      throw new Error("Expected applied vault notes");
    }

    const typoRevId = typoNote.affected[0]!.revisionId;
    const cjkRevId = cjkNote.affected[0]!.revisionId;

    hiddenId = hiddenNote.affected[0]!.revisionId;

    // Default mode (omitted -> hybrid) with 503 outage transparently falls back to lexical-only
    captured.length = 0;
    embedFault = "503";
    const typoRes = await searchMemory(
      ctx.db,
      { q: "PostgeSQL chekpoint", limit: 5 },
      prepare,
    );

    expect(typoRes.hits.map((h) => h.revisionId)).toEqual([typoRevId]);
    expect(captured).toEqual([typoRevId]);

    captured.length = 0;
    const cjkRes = await searchMemory(
      ctx.db,
      { q: "分布式锁", limit: 5 },
      prepare,
    );

    expect(cjkRes.hits.map((h) => h.revisionId)).toEqual([cjkRevId]);
    expect(captured).toEqual([cjkRevId]);
  });

  it("retains rank-1 trigram-only indexed chunk in 3-leg hybrid mode via selectAmbientItems() and rejects overflow scoreScaled cursor", async () => {
    vi.stubEnv("AUTH_SECRET", "hybrid-wiring-cursor-overflow-secret");
    await configureServer();

    const projectId = await seedBrainProject(ctx.db);
    const sourceId = randomUUID();
    const chunkId = randomUUID();
    const chunkContent = "PostgreSQL checkpoint recovery steps for operators";

    await ctx.db.execute(sql`
      INSERT INTO brain_sources
        (id, project_id, kind, path, title, chunker_id, chunker_version, enabled)
      VALUES
        (${sourceId}, ${projectId}, 'markdown', 'docs/checkpoint.md', 'Checkpoint guide', 'markdown_v1', '1', true)
    `);

    await ctx.db.execute(sql`
      INSERT INTO brain_chunks
        (id, source_id, project_id, stable_id, kind, title, path, content, metadata, content_hash)
      VALUES
        (${chunkId}, ${sourceId}, ${projectId}, 'docs/checkpoint.md#1', 'markdown', 'Checkpoint guide',
         'docs/checkpoint.md', ${chunkContent}, '{}'::jsonb, ${sha256(chunkContent)})
    `);

    const hits = await recall(projectId, "PostgeSQL chekpoint", {
      db: ctx.db,
      limit: 5,
    });

    expect(hits).toHaveLength(1);
    expect(hits[0]?.tier).toBe("indexed");
    expect(hits[0]?.id).toBe(chunkId);
    expect(hits[0]!.score).toBeGreaterThanOrEqual(
      BRAIN_POLICY.ambientIndexedMinScore,
    );

    const selected = selectAmbientItems(hits);

    expect(selected.map((item) => item.id)).toEqual([chunkId]);

    const adminId = await seedActiveUser(ctx.db, { role: "admin" });
    const principal = { kind: "user" as const, userId: adminId };
    const scope = await ctx.db.transaction(async (tx) => {
      const txAccess = tx as unknown as Parameters<
        typeof knowledgeCursorScope
      >[0];
      const identity = await resolveKnowledgePrincipal(
        txAccess,
        principal,
        "knowledge:read",
      );

      return knowledgeCursorScope(
        txAccess,
        principal,
        identity,
        { owner: { kind: "project", projectId }, q: "checkpoint" },
        {
          retrievalMode: "hybrid",
          embeddingModel: "wiring-embed-v1",
          embeddingDimensions: DIMS,
        },
      );
    });

    for (const invalidScoreScaled of [
      "99999999999999999999",
      "9223372036854775808",
      "1e5",
      "abc",
    ]) {
      const invalidCursor = signKnowledgeCursor({
        version: 2,
        scope,
        upper: "2026-01-02T00:00:00.000000Z",
        scoreScaled: invalidScoreScaled,
        at: "2026-01-01T00:00:00.000000Z",
        id: "rec-invalid",
      });

      await expect(
        searchKnowledge(ctx.db, principal, {
          owner: { kind: "project", projectId },
          q: "checkpoint",
          limit: 5,
          cursor: invalidCursor,
        }),
      ).rejects.toBeInstanceOf(InvalidKeysetCursorError);
    }
  });
});
