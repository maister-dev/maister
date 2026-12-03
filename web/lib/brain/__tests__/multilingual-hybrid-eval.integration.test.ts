import type { VaultAccess } from "@/lib/agent-memory-vault/store";

import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";

import { sql } from "drizzle-orm";
import pino from "pino";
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
import { runMemoryIndexSweep } from "@/lib/agent-memory-vault/embedding-sweep";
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
import { sha256 } from "@/lib/brain/codec";
import { ensureEmbeddingIndex } from "@/lib/brain/embedding-index";
import { resetHybridSearchCircuitBreaker } from "@/lib/brain/hybrid-search";
import { searchKnowledge } from "@/lib/brain/knowledge-search";
import { recall } from "@/lib/brain/recall";
import { updateBrainSettings } from "@/lib/brain/settings";
import { seedActiveUser } from "@/test-support/librarian-seed";

const evalLog = pino({
  name: "brain:multilingual-eval",
  level: process.env.LOG_LEVEL ?? "info",
});

const DIMS = 16;
const MODEL = "eval-topic-v1";

type EvalSubstrate =
  "project_item" | "project_chunk" | "company_item" | "vault";
type EvalCategory =
  | "ru_inflection"
  | "en_semantic"
  | "mixed_code"
  | "typo_fuzzy"
  | "cjk_non_latin";

interface EvalCase {
  readonly id: string;
  readonly category: EvalCategory;
  readonly substrate: EvalSubstrate;
  readonly query: string;
  readonly title: string;
  readonly content: string;
  readonly path?: string;
  readonly topicAxis: number;
  targetId: string;
}

const EVAL_CASES: EvalCase[] = [
  // 7 pure Russian inflection/morphology cases
  {
    id: "ru-1",
    category: "ru_inflection",
    substrate: "project_item",
    query: "настройка миграций базы",
    title: "Миграции Postgres",
    content: "Настраиваем миграцию баз данных перед выкладкой релиза.",
    topicAxis: 0,
    targetId: "",
  },
  {
    id: "ru-2",
    category: "ru_inflection",
    substrate: "project_item",
    query: "откатили деплой",
    title: "Аварийный откат",
    content: "Откат деплоя на стейджинге выполняется через контрольный тег.",
    topicAxis: 1,
    targetId: "",
  },
  {
    id: "ru-3",
    category: "ru_inflection",
    substrate: "company_item",
    query: "права доступа пользователя",
    title: "Управление правами",
    content: "Выдача прав пользователю в корпоративном пространстве знаний.",
    topicAxis: 2,
    targetId: "",
  },
  {
    id: "ru-4",
    category: "ru_inflection",
    substrate: "company_item",
    query: "блокировки очередей",
    title: "Очереди задач",
    content: "Блокировка очереди задач возникает при долгом удержании лиза.",
    topicAxis: 3,
    targetId: "",
  },
  {
    id: "ru-5",
    category: "ru_inflection",
    substrate: "project_chunk",
    query: "кеширование токенов",
    title: "Кеш авторизации",
    content: "Кешировать токен сессии следует только в памяти сервера.",
    path: "docs/ru/auth-cache.md",
    topicAxis: 4,
    targetId: "",
  },
  {
    id: "ru-6",
    category: "ru_inflection",
    substrate: "vault",
    query: "журналы ошибок",
    title: "Логирование",
    content: "Журнал ошибки валидации сохраняется с идентификатором запроса.",
    path: "/memories/error-log.md",
    topicAxis: 5,
    targetId: "",
  },
  {
    id: "ru-7",
    category: "ru_inflection",
    substrate: "vault",
    query: "индексация документов",
    title: "Индексатор",
    content: "Индексируем документ сразу после сохранения ревизии заметки.",
    path: "/memories/doc-indexing.md",
    topicAxis: 6,
    targetId: "",
  },

  // 6 pure English prose & semantic cases
  {
    id: "en-1",
    category: "en_semantic",
    substrate: "project_item",
    query: "prevent stale cursor drift during pagination",
    title: "Cursor quantization",
    content:
      "Keyset cursor quantization eliminates floating point boundary drift.",
    topicAxis: 7,
    targetId: "",
  },
  {
    id: "en-2",
    category: "en_semantic",
    substrate: "company_item",
    query: "graceful fallback when vector provider fails",
    title: "Provider outage handling",
    content:
      "Circuit breaker switches retrieval to lexical mode on embedding outage.",
    topicAxis: 8,
    targetId: "",
  },
  {
    id: "en-3",
    category: "en_semantic",
    substrate: "company_item",
    query: "isolate restricted knowledge sources from unauthorized readers",
    title: "Transitive source isolation",
    content:
      "Source closure policy filters confidential attachments before limit.",
    topicAxis: 9,
    targetId: "",
  },
  {
    id: "en-4",
    category: "en_semantic",
    substrate: "project_chunk",
    query: "keep agent worktrees clean on abort",
    title: "Worktree preservation",
    content:
      "Preserve uncommitted workspace changes before pruning orphaned run trees.",
    path: "docs/worktree-cleanup.md",
    topicAxis: 10,
    targetId: "",
  },
  {
    id: "en-5",
    category: "en_semantic",
    substrate: "vault",
    query: "store long notes as normalized vectors",
    title: "Long memory pooling",
    content:
      "Mean pooling combines oversize note segment embeddings into one unit vector.",
    path: "/memories/vector-pooling.md",
    topicAxis: 11,
    targetId: "",
  },
  {
    id: "en-6",
    category: "en_semantic",
    substrate: "project_item",
    query: "enforce monotonic confirmation decisions",
    title: "Verification receipt ledger",
    content:
      "Separate confirmation ledger records verifier decision sequence and snapshot.",
    topicAxis: 12,
    targetId: "",
  },

  // 7 mixed RU+EN+code identifier cases
  {
    id: "mix-1",
    category: "mixed_code",
    substrate: "project_chunk",
    query: "почему падает getAdminAcpRunners",
    title: "getAdminAcpRunners",
    content:
      "OpenAPI endpoint getAdminAcpRunners lists configured ACP runner profiles.",
    path: "docs/api/admin-runners.yaml",
    topicAxis: 13,
    targetId: "",
  },
  {
    id: "mix-2",
    category: "mixed_code",
    substrate: "project_item",
    query: "ошибка brain_items_revision_consistent в 0014",
    title: "Constraint 0014",
    content:
      "Migration 0014 avoids firing brain_items_revision_consistent during backfill.",
    topicAxis: 14,
    targetId: "",
  },
  {
    id: "mix-3",
    category: "mixed_code",
    substrate: "project_chunk",
    query: "путь web/lib/brain/hybrid-search.ts",
    title: "Hybrid Search Core",
    content:
      "Shared retrieval module lives at web/lib/brain/hybrid-search.ts with RRF.",
    path: "web/lib/brain/hybrid-search.ts",
    topicAxis: 15,
    targetId: "",
  },
  {
    id: "mix-4",
    category: "mixed_code",
    substrate: "company_item",
    query: "код EMBEDDING_UNAVAILABLE при таймауте",
    title: "Error EMBEDDING_UNAVAILABLE",
    content:
      "Provider timeout raises EMBEDDING_UNAVAILABLE internally before fallback.",
    topicAxis: 0,
    targetId: "",
  },
  {
    id: "mix-5",
    category: "mixed_code",
    substrate: "project_chunk",
    query: "метод enqueueKnowledgeItemEmbedJob",
    title: "enqueueKnowledgeItemEmbedJob",
    content:
      "export async function enqueueKnowledgeItemEmbedJob enqueues dual-owner jobs.",
    path: "web/lib/brain/reindex.ts",
    topicAxis: 1,
    targetId: "",
  },
  {
    id: "mix-6",
    category: "mixed_code",
    substrate: "vault",
    query: "таблица agent_memory_note_index",
    title: "Vault Index Table",
    content:
      "Table agent_memory_note_index stores path and body_snippet for vault search.",
    path: "/memories/agent_memory_note_index.md",
    topicAxis: 2,
    targetId: "",
  },
  {
    id: "mix-7",
    category: "mixed_code",
    substrate: "project_item",
    query: "флаг MAISTER_AGENT_MEMORY_VECTOR_ENABLED",
    title: "Vault Vector Env Flag",
    content:
      "Set MAISTER_AGENT_MEMORY_VECTOR_ENABLED=0 only to opt out of vault vectors.",
    topicAxis: 3,
    targetId: "",
  },

  // 4 typo/fuzzy cases (2 RU + 2 EN)
  {
    id: "typo-1",
    category: "typo_fuzzy",
    substrate: "project_item",
    query: "канфигурация супервизара",
    title: "Конфигурация супервизора",
    content:
      "Конфигурация супервизора задаёт порт HTTP и параметры ACP адаптеров.",
    topicAxis: 4,
    targetId: "",
  },
  {
    id: "typo-2",
    category: "typo_fuzzy",
    substrate: "company_item",
    query: "протакол аутинтификации",
    title: "Протокол аутентификации",
    content:
      "Протокол аутентификации проверяет подпись токена и срок действия.",
    topicAxis: 5,
    targetId: "",
  },
  {
    id: "typo-3",
    category: "typo_fuzzy",
    substrate: "vault",
    query: "PostgeSQL chekpoint",
    title: "PostgreSQL Checkpoint",
    content:
      "PostgreSQL checkpoint recovery guide for interrupted transactions.",
    path: "/memories/pg-checkpoint.md",
    topicAxis: 6,
    targetId: "",
  },
  {
    id: "typo-4",
    category: "typo_fuzzy",
    substrate: "project_chunk",
    query: "knowlege_serch",
    title: "knowledge_search",
    content:
      "Module knowledge_search executes pre-LIMIT policy checks in Postgres.",
    path: "docs/knowledge_search.md",
    topicAxis: 7,
    targetId: "",
  },

  // 4 non-Latin / CJK / unsegmented script cases
  {
    id: "cjk-1",
    category: "cjk_non_latin",
    substrate: "project_item",
    query: "データベース移行手順",
    title: "移行ガイド",
    content: "データベース移行手順とロールバック計画の確認。",
    topicAxis: 8,
    targetId: "",
  },
  {
    id: "cjk-2",
    category: "cjk_non_latin",
    substrate: "company_item",
    query: "分布式锁超时处理",
    title: "分布式锁",
    content: "分布式锁超时处理与租约续期指南。",
    topicAxis: 9,
    targetId: "",
  },
  {
    id: "cjk-3",
    category: "cjk_non_latin",
    substrate: "vault",
    query: "인증 토큰 만료 정책",
    title: "토큰 정책",
    content: "인증 토큰 만료 정책 및 갱신 절차.",
    path: "/memories/token-policy-ko.md",
    topicAxis: 10,
    targetId: "",
  },
  {
    id: "cjk-4",
    category: "cjk_non_latin",
    substrate: "project_chunk",
    query: "إعدادات قاعدة البيانات",
    title: "قاعدة البيانات",
    content: "دليل إعدادات قاعدة البيانات والنسخ الاحتياطي.",
    path: "docs/ar/db-setup.md",
    topicAxis: 11,
    targetId: "",
  },
];

let ctx: BrainTestDb;
let server: Server;
let serverUrl: string;
let faultMode: "none" | "503" | "timeout" = "none";
let projectId: string;
let otherProjectId: string;
let companyId: string;
let readerId: string;
let noGrantUserId: string;
let vaultId: string;
let hiddenVaultRevId = "";

const textToAxis = new Map<string, number>();

function registerAxis(text: string, axis: number) {
  textToAxis.set(text.normalize("NFC").trim().toLowerCase(), axis);
}

function vectorForAxis(axis: number): number[] {
  const v = new Array<number>(DIMS).fill(0);

  v[axis % DIMS] = 1;

  return v;
}

function resolveVector(inputText: string): number[] {
  const key = inputText.normalize("NFC").trim().toLowerCase();
  const exact = textToAxis.get(key);

  if (exact !== undefined) return vectorForAxis(exact);

  for (const [registered, axis] of textToAxis.entries()) {
    if (key.includes(registered) || registered.includes(key)) {
      return vectorForAxis(axis);
    }
  }

  return vectorForAxis(DIMS - 1);
}

async function configureProvider() {
  await updateBrainSettings(
    {
      embeddingBaseUrl: serverUrl,
      embeddingModel: MODEL,
      embeddingDimensions: DIMS,
      embeddingApiKeyRef: null,
      distillModel: "eval-distill",
    },
    ctx.db,
  );
  await ensureEmbeddingIndex(ctx.db, MODEL, DIMS);
}

async function clearProvider() {
  await ctx.db.execute(sql`
    UPDATE platform_runtime_settings
    SET embedding_base_url = NULL,
        embedding_model = NULL,
        embedding_dimensions = NULL,
        embedding_api_key_ref = NULL
    WHERE id = 'singleton'
  `);
}

function vaultPrepare(): () => Promise<VaultAccess> {
  return async () => ({
    vaultId,
    principalKey: "user:eval-reader",
    actor: { kind: "human", userId: readerId },
    sourceProjectIds: [projectId],
    sourceRestrictions: [],
    writeAdmission: "apply",
    canRead: async (_tx, rev) => rev.id !== hiddenVaultRevId,
    capture: async () => {},
  });
}

async function runSingleCase(
  evalCase: EvalCase,
): Promise<{ hitAt5: boolean; rank: number | null }> {
  if (
    evalCase.substrate === "project_item" ||
    evalCase.substrate === "project_chunk"
  ) {
    const hits = await recall(projectId, evalCase.query, {
      db: ctx.db,
      limit: 5,
    });
    const idx = hits.findIndex((h) => h.id === evalCase.targetId);

    return { hitAt5: idx !== -1, rank: idx === -1 ? null : idx + 1 };
  }

  if (evalCase.substrate === "company_item") {
    const page = await searchKnowledge(
      ctx.db,
      { kind: "user", userId: readerId },
      {
        owner: { kind: "company", companyId },
        q: evalCase.query,
        limit: 5,
      },
    );
    const idx = page.items.findIndex((i) => i.id === evalCase.targetId);

    return { hitAt5: idx !== -1, rank: idx === -1 ? null : idx + 1 };
  }

  const res = await searchMemory(
    ctx.db,
    { q: evalCase.query, limit: 5 },
    vaultPrepare(),
  );
  const idx = res.hits.findIndex((h) => h.revisionId === evalCase.targetId);

  return { hitAt5: idx !== -1, rank: idx === -1 ? null : idx + 1 };
}

async function evaluateCorpus(modeLabel: string) {
  const byCat = new Map<EvalCategory, { hits: number; total: number }>();

  for (const evalCase of EVAL_CASES) {
    const res = await runSingleCase(evalCase);
    const curr = byCat.get(evalCase.category) ?? { hits: 0, total: 0 };

    curr.total += 1;
    if (res.hitAt5) curr.hits += 1;
    byCat.set(evalCase.category, curr);
  }

  let totalHits = 0;
  let totalCount = 0;
  const summaryRows: Array<{
    category: EvalCategory;
    hits: number;
    total: number;
    recallAt5: number;
  }> = [];

  for (const [category, stats] of byCat.entries()) {
    totalHits += stats.hits;
    totalCount += stats.total;
    summaryRows.push({
      category,
      hits: stats.hits,
      total: stats.total,
      recallAt5: Number((stats.hits / stats.total).toFixed(3)),
    });
  }

  const overall = totalHits / totalCount;
  const semantic = byCat.get("en_semantic");

  expect(totalCount).toBe(28);
  expect(semantic?.total).toBe(6);

  evalLog.info(
    {
      mode: modeLabel,
      totalHits,
      totalCount,
      overallRecallAt5: Number(overall.toFixed(3)),
      categories: summaryRows,
    },
    "[MultilingualEval] recall@5 summary",
  );

  const semanticHits = semantic?.hits ?? 0;

  return { overall, semanticHits, lexicalTargetHits: totalHits - semanticHits };
}

beforeAll(async () => {
  ctx = await startBrainTestDb();
  await seedPlatformSettings(ctx.db);

  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];

    for await (const chunk of req) chunks.push(Buffer.from(chunk));

    if (faultMode === "503") {
      res.writeHead(503, { "content-type": "application/json" }).end("{}");

      return;
    }

    if (faultMode === "timeout") {
      await new Promise((resolve) => setTimeout(resolve, 2_200));
      if (!res.writableEnded) {
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
      }

      return;
    }

    const parsed = JSON.parse(Buffer.concat(chunks).toString()) as {
      input?: string[];
    };
    const inputs = parsed.input ?? [];

    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        data: inputs.map((text, index) => ({
          index,
          embedding: resolveVector(text),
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

  projectId = await seedBrainProject(ctx.db);
  otherProjectId = await seedBrainProject(ctx.db);
  companyId = String(
    (await ctx.db.execute(sql`SELECT id FROM companies LIMIT 1`)).rows[0]!.id,
  );
  readerId = await seedActiveUser(ctx.db, { role: "member" });
  noGrantUserId = await seedActiveUser(ctx.db, { role: "viewer" });

  await ctx.db.execute(sql`
    INSERT INTO company_grants (company_id, principal_type, principal_id, action, created_by)
    VALUES (${companyId}, 'user', ${readerId}, 'knowledge:read', ${readerId})
  `);

  const vaultRows = await ctx.db.execute(sql`
    INSERT INTO agent_memory_vaults (project_id, agent_id)
    VALUES (${projectId}, 'agent:eval-benchmark')
    RETURNING id
  `);

  vaultId = String(vaultRows.rows[0]!.id);

  // Seed all 28 benchmark items + vectors across the 4 substrates
  const chunkSourceId = randomUUID();

  await ctx.db.execute(sql`
    INSERT INTO brain_sources (id, project_id, kind, path, chunker_id, chunker_version)
    VALUES (${chunkSourceId}, ${projectId}, 'markdown', 'docs/', 'markdown', '1')
  `);

  for (const c of EVAL_CASES) {
    registerAxis(c.query, c.topicAxis);
    registerAxis(c.content, c.topicAxis);
    const vec = vectorForAxis(c.topicAxis);
    const hash = sha256(c.content);

    if (c.substrate === "project_item") {
      const id = randomUUID();

      c.targetId = id;
      await ctx.db.execute(sql`
        INSERT INTO brain_items (id, project_id, kind, title, content, status, confidence, content_hash)
        VALUES (${id}, ${projectId}, 'lesson', ${c.title}, ${c.content}, 'active', 0.85, ${hash})
      `);
      await ctx.db.execute(sql`
        INSERT INTO brain_embeddings
          (id, item_id, split_ordinal, vector, embedding_provider, embedding_model, embedding_dimensions, embedding_version, source_hash, content_hash)
        VALUES
          (${randomUUID()}, ${id}, 0, ${`[${vec.join(",")}]`}::vector, 'openai_compatible', ${MODEL}, ${DIMS}, ${`${MODEL}@${DIMS}`}, ${hash}, ${hash})
      `);
    } else if (c.substrate === "company_item") {
      const id = randomUUID();

      c.targetId = id;
      await ctx.db.execute(sql`
        INSERT INTO brain_items (id, company_id, kind, title, content, status, confidence, content_hash)
        VALUES (${id}, ${companyId}, 'observation', ${c.title}, ${c.content}, 'active', 0.85, ${hash})
      `);
      await ctx.db.execute(sql`
        INSERT INTO brain_embeddings
          (id, item_id, split_ordinal, vector, embedding_provider, embedding_model, embedding_dimensions, embedding_version, source_hash, content_hash)
        VALUES
          (${randomUUID()}, ${id}, 0, ${`[${vec.join(",")}]`}::vector, 'openai_compatible', ${MODEL}, ${DIMS}, ${`${MODEL}@${DIMS}`}, ${hash}, ${hash})
      `);
    } else if (c.substrate === "project_chunk") {
      const id = randomUUID();
      const path = c.path ?? `docs/${c.id}.md`;

      c.targetId = id;
      await ctx.db.execute(sql`
        INSERT INTO brain_chunks
          (id, source_id, project_id, stable_id, kind, title, path, symbol, content, metadata, source_range, content_hash)
        VALUES
          (${id}, ${chunkSourceId}, ${projectId}, ${`${path}#${c.id}`}, 'markdown_section', ${c.title}, ${path}, ${c.title}, ${c.content}, '{}'::jsonb, '{"startLine":1,"endLine":3}'::jsonb, ${hash})
      `);
      await ctx.db.execute(sql`
        INSERT INTO brain_embeddings
          (id, chunk_id, split_ordinal, vector, embedding_provider, embedding_model, embedding_dimensions, embedding_version, source_hash, content_hash, chunker_id, chunker_version)
        VALUES
          (${randomUUID()}, ${id}, 0, ${`[${vec.join(",")}]`}::vector, 'openai_compatible', ${MODEL}, ${DIMS}, ${`${MODEL}@${DIMS}`}, ${hash}, ${hash}, 'markdown', '1')
      `);
    } else {
      const res = await applyVaultMutation(
        ctx.db,
        parseAgentMemoryMutation({
          command: "create",
          path: c.path ?? `/memories/${c.id}.md`,
          file_text: c.content,
          ifRevisionId: null,
          ifHash: null,
          requestKey: `eval-${c.id}`,
        }),
        vaultPrepare(),
        agentMemoryVaultLimits(),
      );

      if (res.status !== "applied")
        throw new Error(`Failed vault seed ${c.id}`);
      c.targetId = res.affected[0]!.revisionId;
    }
  }

  // Seed 24 distractors across all 4 substrates so recall@5 tests genuine ranking
  for (let i = 0; i < 6; i++) {
    const pContent = `Distractor project note ${i}: general checklist item for sprint ${i}`;
    const pId = randomUUID();
    const pHash = sha256(pContent);

    await ctx.db.execute(sql`
      INSERT INTO brain_items (id, project_id, kind, title, content, status, confidence, content_hash)
      VALUES (${pId}, ${projectId}, 'lesson', ${`Distractor P${i}`}, ${pContent}, 'active', 0.9, ${pHash})
    `);
    await ctx.db.execute(sql`
      INSERT INTO brain_embeddings
        (id, item_id, split_ordinal, vector, embedding_provider, embedding_model, embedding_dimensions, embedding_version, source_hash, content_hash)
      VALUES (${randomUUID()}, ${pId}, 0, ${`[${vectorForAxis(15).join(",")}]`}::vector, 'openai_compatible', ${MODEL}, ${DIMS}, ${`${MODEL}@${DIMS}`}, ${pHash}, ${pHash})
    `);

    const cContent = `Distractor company policy ${i}: standard office operations manual ${i}`;
    const cId = randomUUID();
    const cHash = sha256(cContent);

    await ctx.db.execute(sql`
      INSERT INTO brain_items (id, company_id, kind, title, content, status, confidence, content_hash)
      VALUES (${cId}, ${companyId}, 'assertion', ${`Distractor C${i}`}, ${cContent}, 'active', 0.9, ${cHash})
    `);
    await ctx.db.execute(sql`
      INSERT INTO brain_embeddings
        (id, item_id, split_ordinal, vector, embedding_provider, embedding_model, embedding_dimensions, embedding_version, source_hash, content_hash)
      VALUES (${randomUUID()}, ${cId}, 0, ${`[${vectorForAxis(15).join(",")}]`}::vector, 'openai_compatible', ${MODEL}, ${DIMS}, ${`${MODEL}@${DIMS}`}, ${cHash}, ${cHash})
    `);

    const chContent = `Distractor chunk ${i}: boilerplate license header and changelog entry ${i}`;
    const chId = randomUUID();
    const chHash = sha256(chContent);

    await ctx.db.execute(sql`
      INSERT INTO brain_chunks
        (id, source_id, project_id, stable_id, kind, title, path, symbol, content, metadata, source_range, content_hash)
      VALUES (${chId}, ${chunkSourceId}, ${projectId}, ${`docs/distractor-${i}.md#s`}, 'markdown_section', ${`Distractor CH${i}`}, ${`docs/distractor-${i}.md`}, ${`DistractorCH${i}`}, ${chContent}, '{}'::jsonb, '{"startLine":1,"endLine":2}'::jsonb, ${chHash})
    `);
    await ctx.db.execute(sql`
      INSERT INTO brain_embeddings
        (id, chunk_id, split_ordinal, vector, embedding_provider, embedding_model, embedding_dimensions, embedding_version, source_hash, content_hash, chunker_id, chunker_version)
      VALUES (${randomUUID()}, ${chId}, 0, ${`[${vectorForAxis(15).join(",")}]`}::vector, 'openai_compatible', ${MODEL}, ${DIMS}, ${`${MODEL}@${DIMS}`}, ${chHash}, ${chHash}, 'markdown', '1')
    `);

    await applyVaultMutation(
      ctx.db,
      parseAgentMemoryMutation({
        command: "create",
        path: `/memories/distractor-${i}.md`,
        file_text: `Distractor vault memo ${i}: miscellaneous meeting notes ${i}`,
        ifRevisionId: null,
        ifHash: null,
        requestKey: `eval-dist-${i}`,
      }),
      vaultPrepare(),
      agentMemoryVaultLimits(),
    );
  }

  // Embed all vault notes cleanly using auto-enabled sweep
  delete process.env.MAISTER_AGENT_MEMORY_VECTOR_ENABLED;
  await configureProvider();
  await runMemoryIndexSweep(ctx.db);
}, 180_000);

afterAll(async () => {
  server?.close();
  await stopBrainTestDb(ctx);
});

beforeEach(() => {
  vi.stubEnv("AUTH_SECRET", "multilingual-hybrid-eval-secret");
});

afterEach(() => {
  faultMode = "none";
  resetHybridSearchCircuitBreaker();
  vi.unstubAllEnvs();
});

describe("Task 9 — 28-case multilingual hybrid retrieval benchmark & security matrix", () => {
  it("achieves recall@5 >= 0.85 in hybrid mode across all 28 cases and 4 substrates", async () => {
    faultMode = "none";
    await configureProvider();

    const { overall, semanticHits } = await evaluateCorpus("hybrid");

    expect(overall).toBeGreaterThanOrEqual(0.85);
    expect(semanticHits).toBe(6);
  });

  it("achieves recall@5 >= 0.75 in lexical-only fallback mode (unconfigured & 503 outage)", async () => {
    await clearProvider();
    const unconfigured = await evaluateCorpus("lexical-only (unconfigured)");

    expect(unconfigured.overall).toBeGreaterThanOrEqual(0.75);
    expect(unconfigured.lexicalTargetHits).toBeGreaterThanOrEqual(21);

    await configureProvider();
    faultMode = "503";
    resetHybridSearchCircuitBreaker();
    const outage = await evaluateCorpus("lexical-only (503 outage)");

    expect(outage.overall).toBeGreaterThanOrEqual(0.75);
    expect(outage.lexicalTargetHits).toBeGreaterThanOrEqual(21);
  });

  it("enforces full security negative matrix and pre-LIMIT fill in BOTH hybrid and lexical-only modes", async () => {
    const canaryQuery = "prelimit-security-canary";
    const canaryAxis = 14;

    registerAxis(canaryQuery, canaryAxis);

    // 1. Cross-project record in otherProjectId
    const crossId = randomUUID();
    const crossContent = `${canaryQuery} cross project secret`;

    await ctx.db.execute(sql`
      INSERT INTO brain_items (id, project_id, kind, title, content, status, confidence, content_hash)
      VALUES (${crossId}, ${otherProjectId}, 'lesson', 'Cross', ${crossContent}, 'active', 0.99, ${sha256(crossContent)})
    `);
    await ctx.db.execute(sql`
      INSERT INTO brain_embeddings
        (id, item_id, split_ordinal, vector, embedding_provider, embedding_model, embedding_dimensions, embedding_version, source_hash, content_hash)
      VALUES (${randomUUID()}, ${crossId}, 0, ${`[${vectorForAxis(canaryAxis).join(",")}]`}::vector, 'openai_compatible', ${MODEL}, ${DIMS}, ${`${MODEL}@${DIMS}`}, ${sha256(crossContent)}, ${sha256(crossContent)})
    `);

    // 2. Visibility restricted without brain_record_grants (in projectId & companyId)
    const restrictedProjId = randomUUID();

    await ctx.db.execute(sql`
      INSERT INTO brain_items (id, project_id, kind, title, content, status, confidence, content_hash, visibility)
      VALUES (${restrictedProjId}, ${projectId}, 'lesson', 'Restricted', ${`${canaryQuery} restricted`}, 'active', 0.99, ${sha256("r1")}, 'restricted')
    `);

    // 3. Expired active item
    const expiredId = randomUUID();

    await ctx.db.execute(sql`
      INSERT INTO brain_items (id, project_id, kind, title, content, status, confidence, content_hash, expires_at)
      VALUES (${expiredId}, ${projectId}, 'lesson', 'Expired', ${`${canaryQuery} expired`}, 'active', 0.99, ${sha256("exp")}, '2020-01-01T00:00:00Z')
    `);

    // 4. Transitive source_restrictions (5 high-similarity unauthorized company records) + 3 authorized lower-similarity company records -> pre-LIMIT fill check
    for (let i = 0; i < 5; i++) {
      const rId = randomUUID();
      const rContent = `${canaryQuery} restricted company ${i}`;

      await ctx.db.execute(sql`
        INSERT INTO brain_items (id, company_id, kind, title, content, status, confidence, content_hash, source_restrictions)
        VALUES (${rId}, ${companyId}, 'assertion', ${`Restricted ${i}`}, ${rContent}, 'active', 0.99, ${sha256(rContent)}, ${JSON.stringify([{ kind: "project", projectId: otherProjectId }])}::jsonb)
      `);
      await ctx.db.execute(sql`
        INSERT INTO brain_embeddings
          (id, item_id, split_ordinal, vector, embedding_provider, embedding_model, embedding_dimensions, embedding_version, source_hash, content_hash)
        VALUES (${randomUUID()}, ${rId}, 0, ${`[${vectorForAxis(canaryAxis).join(",")}]`}::vector, 'openai_compatible', ${MODEL}, ${DIMS}, ${`${MODEL}@${DIMS}`}, ${sha256(rContent)}, ${sha256(rContent)})
      `);
    }

    const authorizedIds: string[] = [];

    for (let i = 0; i < 3; i++) {
      const aId = randomUUID();
      const aContent = `${canaryQuery} authorized company ${i}`;

      authorizedIds.push(aId);
      await ctx.db.execute(sql`
        INSERT INTO brain_items (id, company_id, kind, title, content, status, confidence, content_hash, source_restrictions)
        VALUES (${aId}, ${companyId}, 'assertion', ${`Authorized ${i}`}, ${aContent}, 'active', 0.4, ${sha256(aContent)}, '[]'::jsonb)
      `);
      await ctx.db.execute(sql`
        INSERT INTO brain_embeddings
          (id, item_id, split_ordinal, vector, embedding_provider, embedding_model, embedding_dimensions, embedding_version, source_hash, content_hash)
        VALUES (${randomUUID()}, ${aId}, 0, ${`[${vectorForAxis(canaryAxis).join(",")}]`}::vector, 'openai_compatible', ${MODEL}, ${DIMS}, ${`${MODEL}@${DIMS}`}, ${sha256(aContent)}, ${sha256(aContent)})
      `);
    }

    // 5. Vault hidden note excluded via canRead
    const hiddenRes = await applyVaultMutation(
      ctx.db,
      parseAgentMemoryMutation({
        command: "create",
        path: "/memories/canary-hidden.md",
        file_text: `${canaryQuery} hidden vault secret`,
        ifRevisionId: null,
        ifHash: null,
        requestKey: "eval-canary-hidden",
      }),
      vaultPrepare(),
      agentMemoryVaultLimits(),
    );
    const visibleRes = await applyVaultMutation(
      ctx.db,
      parseAgentMemoryMutation({
        command: "create",
        path: "/memories/canary-visible.md",
        file_text: `${canaryQuery} visible vault note`,
        ifRevisionId: null,
        ifHash: null,
        requestKey: "eval-canary-visible",
      }),
      vaultPrepare(),
      agentMemoryVaultLimits(),
    );

    if (hiddenRes.status !== "applied" || visibleRes.status !== "applied") {
      throw new Error("Expected canary vault mutations");
    }
    hiddenVaultRevId = hiddenRes.affected[0]!.revisionId;
    const visibleVaultRevId = visibleRes.affected[0]!.revisionId;

    await configureProvider();
    await runMemoryIndexSweep(ctx.db);

    for (const mode of ["hybrid", "503", "timeout"] as const) {
      faultMode = mode === "hybrid" ? "none" : mode;
      resetHybridSearchCircuitBreaker();

      const expectedMode = mode === "hybrid" ? "hybrid" : "lexical-only";

      // Cross-project, restricted, expired excluded from recall
      const projHits = await recall(projectId, canaryQuery, {
        db: ctx.db,
        limit: 10,
      });

      expect(projHits.map((h) => h.id)).not.toContain(crossId);
      expect(projHits.map((h) => h.id)).not.toContain(restrictedProjId);
      expect(projHits.map((h) => h.id)).not.toContain(expiredId);

      // User without company_grants gets 0 company records
      const noGrantPage = await searchKnowledge(
        ctx.db,
        { kind: "user", userId: noGrantUserId },
        { owner: { kind: "company", companyId }, q: canaryQuery, limit: 10 },
      );

      expect(noGrantPage.items).toEqual([]);

      // Authorized company reader with limit=3 fills all 3 slots (0 restricted leaked!)
      const preLimitPage = await searchKnowledge(
        ctx.db,
        { kind: "user", userId: readerId },
        { owner: { kind: "company", companyId }, q: canaryQuery, limit: 3 },
      );

      expect(preLimitPage.retrievalMode).toBe(expectedMode);
      expect(preLimitPage.items).toHaveLength(3);
      expect(new Set(preLimitPage.items.map((i) => i.id))).toEqual(
        new Set(authorizedIds),
      );

      // Vault canRead hides hiddenVaultRevId pre-LIMIT
      const vaultPage = await searchMemory(
        ctx.db,
        { q: canaryQuery, limit: 1 },
        vaultPrepare(),
      );

      expect(vaultPage.hits.map((h) => h.revisionId)).toEqual([
        visibleVaultRevId,
      ]);
    }
  }, 60_000);
});
