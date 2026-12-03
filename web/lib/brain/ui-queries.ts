import "server-only";

import type { SqlDatabase, SqlTransaction } from "@/lib/db/sql-types";
import type { BrainSourceRef } from "@/lib/brain/schema";
import type {
  BrainIndexJobReason,
  BrainIndexJobStatus,
} from "@/types/scheduler";

import { sql, type SQL } from "drizzle-orm";

import { toVectorLiteral } from "@/lib/brain/codec";
import { configureKnowledgeReadExecution } from "@/lib/brain/knowledge-disclosure";
import { resolveKnowledgePrincipal } from "@/lib/brain/knowledge-access";
import {
  knowledgeOwnerActionPolicy,
  knowledgeReadPolicyCte,
  knowledgeSourceRestrictionsReadable,
} from "@/lib/brain/knowledge-query-policy";
import { isBrainSchemaApplied } from "@/lib/brain/guard";
import {
  buildFtsMatchPredicateSql,
  buildFtsRankSql,
  buildMultilingualTsQuerySql,
  buildSafeHighlightSnippet,
  buildTrigramPredicateSql,
  buildTrigramRankSql,
  fuseRrfRankings,
  normalizeSearchQuery,
  tryEmbedQueryWithFallback,
  type EmbedQueryFallbackResult,
  type HighlightSnippetSegment,
  type HybridLegName,
  type RetrievalMode,
  type RrfLegCandidate,
  type RrfLegInput,
} from "@/lib/brain/hybrid-search";
import { getBrainEmbeddingClient } from "@/lib/brain/openai-compatible";
import { getBrainSettings, isEmbeddingConfigured } from "@/lib/brain/settings";
import { listBrainSourcesPage, type BrainSourceDto } from "@/lib/brain/sources";

export type BrainUiDb = SqlDatabase;

export interface BrainMemorySearchRow {
  id: string;
  tier: "owned" | "indexed";
  kind: string;
  title: string;
  preview: string;
  confidence: number;
  pointer: BrainSourceRef | null;
  snippet?: HighlightSnippetSegment[];
}

export interface ProjectBrainPanelData {
  indexStatus: BrainIndexPanelStatus;
  memory: BrainMemorySearchRow[];
  sources: BrainSourceDto[];
  hasMoreSources: boolean;
  selectedMemory: BrainMemorySearchRow | null;
  retrievalMode?: RetrievalMode;
}

export interface BrainHealthStatus {
  retrievalMode: RetrievalMode;
  indexedCount: number;
  chunkCount: number;
  lastIndexedAt: string | null;
  embeddingModel: string | null;
  embeddingDimensions: number | null;
}

export interface BrainIndexPanelJobRow {
  id: string;
  sourceId: string | null;
  sourcePath: string | null;
  reason: BrainIndexJobReason;
  status: BrainIndexJobStatus;
  progress: number;
  createdAt: Date | string;
}

export interface BrainIndexPanelStatus {
  activeJobs: BrainIndexPanelJobRow[];
  completed: number;
  failed: number;
  failedSourceCount: number;
  enabledSourceCount: number;
  indexedChunkCount: number;
  indexedFileCount: number;
  latestSourceIndexedAt: Date | string | null;
  queued: number;
  running: number;
  sourceCount: number;
}

type BrainIndexSummaryDbRow = {
  completed: number | string | null;
  enabled_source_count: number | string | null;
  failed: number | string | null;
  failed_source_count: number | string | null;
  indexed_chunk_count: number | string | null;
  indexed_file_count: number | string | null;
  latest_source_indexed_at: Date | string | null;
  queued: number | string | null;
  running: number | string | null;
  source_count: number | string | null;
};

type BrainIndexJobDbRow = {
  created_at: Date | string;
  id: string;
  progress: number;
  reason: BrainIndexJobReason;
  source_id: string | null;
  source_path: string | null;
  status: BrainIndexJobStatus;
};

function previewOf(content: unknown): string {
  const value = String(content ?? "");

  return value.length <= 240 ? value : `${value.slice(0, 237)}...`;
}

function pointerOf(value: unknown): BrainSourceRef | null {
  return value && typeof value === "object" ? (value as BrainSourceRef) : null;
}

function coerceCount(value: number | string | null | undefined): number {
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const parsed = Number.parseInt(value, 10);

    return Number.isFinite(parsed) ? parsed : 0;
  }

  return 0;
}

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;

  return new Date(String(value));
}

function toMemoryRow(
  row: Record<string, unknown>,
  queryText?: string,
): BrainMemorySearchRow {
  const content = String(row.content ?? "");
  const snippet =
    queryText && queryText.trim().length > 0
      ? buildSafeHighlightSnippet(content, queryText, 240)
      : undefined;

  return {
    id: String(row.id),
    tier: row.tier as "owned" | "indexed",
    kind: String(row.kind),
    title: String(row.title),
    preview: previewOf(content),
    confidence: Number(row.confidence ?? 0),
    pointer: pointerOf(row.pointer),
    ...(snippet && snippet.length > 0 ? { snippet } : {}),
  };
}

type ProjectBrainReader = Readonly<{ projectId: string; userId: string }>;
type ProjectMemoryVisibility = Readonly<{
  owner: SQL;
  owned: SQL;
  source: SQL;
}>;

async function projectMemoryVisibility(
  db: SqlTransaction,
  { projectId, userId }: ProjectBrainReader,
): Promise<ProjectMemoryVisibility> {
  await configureKnowledgeReadExecution(db, "user");
  const reader = await resolveKnowledgePrincipal(
    db,
    { kind: "user", userId },
    "knowledge:read",
  );
  const policy = knowledgeReadPolicyCte(
    reader,
    sql`i.project_id = ${projectId} AND i.status = 'active' AND (i.expires_at IS NULL OR i.expires_at > now())`,
  );
  const owner = knowledgeOwnerActionPolicy(
    reader,
    sql`${projectId}::text`,
    sql`NULL::text`,
    "knowledge:read",
  );

  return {
    owner,
    owned: sql`i.id IN (${policy} SELECT id FROM knowledge_readable_records)`,
    source: sql`s.project_id = ${projectId} AND s.chunker_id <> 'native_submission'
      AND (${owner})
      AND (${knowledgeSourceRestrictionsReadable(reader, sql`s.source_restrictions`)})`,
  };
}

async function listRecentMemoryRows(
  db: SqlTransaction,
  visibility: ProjectMemoryVisibility,
): Promise<BrainMemorySearchRow[]> {
  const rows = await db.execute(sql`
    WITH owned AS (
      SELECT i.id, 'owned' AS tier, i.kind, i.title, i.content,
             i.confidence::float8 AS confidence,
             i.source_ref AS pointer,
             i.updated_at AS touched_at
      FROM brain_items i
      WHERE ${visibility.owned}
      ORDER BY i.updated_at DESC, i.id DESC
      LIMIT 8
    ),
    indexed AS (
      SELECT c.id, 'indexed' AS tier, c.kind, c.title, c.content,
             1::float8 AS confidence,
             jsonb_build_object(
               'sourcePath', c.path,
               'stableId', c.stable_id,
               'sourceRange', c.source_range
             ) AS pointer,
             c.updated_at AS touched_at
      FROM brain_chunks c
      JOIN brain_sources s ON s.id = c.source_id
        AND s.enabled = true
      WHERE ${visibility.source}
      ORDER BY c.updated_at DESC, c.id DESC
      LIMIT 8
    )
    SELECT id, tier, kind, title, content, confidence, pointer
    FROM (
      SELECT * FROM owned
      UNION ALL
      SELECT * FROM indexed
    ) hits
    ORDER BY touched_at DESC, id DESC
    LIMIT 12
  `);

  return rows.rows.map((row) => toMemoryRow(row));
}

async function listMemoryRows(
  db: SqlTransaction,
  visibility: ProjectMemoryVisibility,
  query: string,
  embedResult: EmbedQueryFallbackResult | null,
): Promise<{ rows: BrainMemorySearchRow[]; retrievalMode: RetrievalMode }> {
  const trimmed = query.trim();

  if (embedResult === null) {
    const rows = await listRecentMemoryRows(db, visibility);
    const settings = await getBrainSettings(db);

    return {
      rows,
      retrievalMode: isEmbeddingConfigured(settings)
        ? "hybrid"
        : "lexical-only",
    };
  }

  const normalized = normalizeSearchQuery(trimmed);
  const tsQuery = buildMultilingualTsQuerySql(normalized);

  if (embedResult.mode === "lexical-only" && normalized.isEmpty) {
    return { rows: [], retrievalMode: "lexical-only" };
  }

  const rowMap = new Map<string, Record<string, unknown>>();
  const legs: RrfLegInput[] = [];
  const activeLegs: HybridLegName[] = [];
  const legLimit = 24;

  const ownedFilter = visibility.owned;
  const indexedFilter = sql`s.enabled AND (${visibility.source})`;

  if (embedResult.mode === "hybrid") {
    activeLegs.push("vector");
    const nRaw = sql.raw(String(embedResult.dimensions));
    const modelLit = sql.raw(`'${embedResult.model.replace(/'/g, "''")}'`);
    const queryVec = toVectorLiteral(embedResult.vector);

    const vecOwned = await db.execute(sql`
        WITH knn AS (
          SELECT item_id,
                 (vector::vector(${nRaw})) <=> ${queryVec}::vector(${nRaw}) AS dist
          FROM brain_embeddings
          WHERE item_id IS NOT NULL
            AND embedding_model = ${modelLit}
            AND embedding_dimensions = ${nRaw}
            AND EXISTS (
              SELECT 1 FROM brain_items i
              WHERE i.id = brain_embeddings.item_id
                AND i.content_hash = brain_embeddings.content_hash
                AND ${ownedFilter}
            )
          ORDER BY (vector::vector(${nRaw})) <=> ${queryVec}::vector(${nRaw})
          LIMIT ${legLimit}
        ),
        vec AS (SELECT item_id, MIN(dist) AS dist FROM knn GROUP BY item_id)
        SELECT i.id, 'owned' AS tier, i.kind, i.title, i.content,
               i.confidence::float8 AS confidence,
               i.source_ref AS pointer,
               i.updated_at AS touched_at,
               (1.0 - v.dist)::float8 AS leg_score
        FROM vec v
        JOIN brain_items i ON i.id = v.item_id
        WHERE ${ownedFilter}
        ORDER BY v.dist ASC, i.updated_at DESC, i.id DESC
      `);
    const vecIndexed = await db.execute(sql`
        WITH knn AS (
          SELECT chunk_id,
                 (vector::vector(${nRaw})) <=> ${queryVec}::vector(${nRaw}) AS dist
          FROM brain_embeddings
          WHERE chunk_id IS NOT NULL
            AND embedding_model = ${modelLit}
            AND embedding_dimensions = ${nRaw}
            AND EXISTS (
              SELECT 1 FROM brain_chunks c
              JOIN brain_sources s ON s.id = c.source_id
              WHERE c.id = brain_embeddings.chunk_id
                AND ${indexedFilter}
            )
          ORDER BY (vector::vector(${nRaw})) <=> ${queryVec}::vector(${nRaw})
          LIMIT ${legLimit}
        ),
        vec AS (SELECT chunk_id, MIN(dist) AS dist FROM knn GROUP BY chunk_id)
        SELECT c.id, 'indexed' AS tier, c.kind, c.title, c.content,
               1::float8 AS confidence,
               jsonb_build_object(
                 'sourcePath', c.path,
                 'stableId', c.stable_id,
                 'sourceRange', c.source_range
               ) AS pointer,
               c.updated_at AS touched_at,
               (1.0 - v.dist)::float8 AS leg_score
        FROM vec v
        JOIN brain_chunks c ON c.id = v.chunk_id
        JOIN brain_sources s ON s.id = c.source_id
        WHERE ${indexedFilter}
        ORDER BY v.dist ASC, c.updated_at DESC, c.id DESC
      `);

    const combinedVec = [...vecOwned.rows, ...vecIndexed.rows].sort(
      (a, b) => Number(b.leg_score) - Number(a.leg_score),
    );
    const items: RrfLegCandidate[] = combinedVec.slice(0, legLimit).map((r) => {
      const key = `${String(r.tier)}:${String(r.id)}`;

      rowMap.set(key, r);

      return {
        id: key,
        createdAt: toDate(r.touched_at),
        legScore: Number(r.leg_score),
      };
    });

    legs.push({ leg: "vector", items });
  }

  if (tsQuery !== null) {
    activeLegs.push("fts");
    const ftsOwned = await db.execute(sql`
        SELECT i.id, 'owned' AS tier, i.kind, i.title, i.content,
               i.confidence::float8 AS confidence,
               i.source_ref AS pointer,
               i.updated_at AS touched_at,
               (${buildFtsRankSql(sql`i.tsv_multi`, tsQuery)})::float8 AS leg_score
        FROM brain_items i
        WHERE ${ownedFilter}
          AND ${buildFtsMatchPredicateSql(sql`i.tsv_multi`, tsQuery)}
        ORDER BY leg_score DESC, i.updated_at DESC, i.id DESC
        LIMIT ${legLimit}
      `);
    const ftsIndexed = await db.execute(sql`
        SELECT c.id, 'indexed' AS tier, c.kind, c.title, c.content,
               1::float8 AS confidence,
               jsonb_build_object(
                 'sourcePath', c.path,
                 'stableId', c.stable_id,
                 'sourceRange', c.source_range
               ) AS pointer,
               c.updated_at AS touched_at,
               (${buildFtsRankSql(sql`c.tsv_multi`, tsQuery)})::float8 AS leg_score
        FROM brain_chunks c
        JOIN brain_sources s ON s.id = c.source_id
        WHERE ${indexedFilter}
          AND ${buildFtsMatchPredicateSql(sql`c.tsv_multi`, tsQuery)}
        ORDER BY leg_score DESC, c.updated_at DESC, c.id DESC
        LIMIT ${legLimit}
      `);

    const combinedFts = [...ftsOwned.rows, ...ftsIndexed.rows].sort(
      (a, b) => Number(b.leg_score) - Number(a.leg_score),
    );
    const items: RrfLegCandidate[] = combinedFts.slice(0, legLimit).map((r) => {
      const key = `${String(r.tier)}:${String(r.id)}`;

      if (!rowMap.has(key)) rowMap.set(key, r);

      return {
        id: key,
        createdAt: toDate(r.touched_at),
        legScore: Number(r.leg_score),
      };
    });

    legs.push({ leg: "fts", items });
  }

  if (!normalized.isEmpty) {
    activeLegs.push("trigram");
    const trgmOwned = await db.execute(sql`
        SELECT i.id, 'owned' AS tier, i.kind, i.title, i.content,
               i.confidence::float8 AS confidence,
               i.source_ref AS pointer,
               i.updated_at AS touched_at,
               (${buildTrigramRankSql([sql`i.trgm_title`, sql`i.trgm_body`], normalized.trigramQuery)})::float8 AS leg_score
        FROM brain_items i
        WHERE ${ownedFilter}
          AND ${buildTrigramPredicateSql([sql`i.trgm_title`, sql`i.trgm_body`], normalized.trigramQuery)}
        ORDER BY leg_score DESC, i.updated_at DESC, i.id DESC
        LIMIT ${legLimit}
      `);
    const trgmIndexed = await db.execute(sql`
        SELECT c.id, 'indexed' AS tier, c.kind, c.title, c.content,
               1::float8 AS confidence,
               jsonb_build_object(
                 'sourcePath', c.path,
                 'stableId', c.stable_id,
                 'sourceRange', c.source_range
               ) AS pointer,
               c.updated_at AS touched_at,
               (${buildTrigramRankSql([sql`c.trgm_title`, sql`c.trgm_body`], normalized.trigramQuery)})::float8 AS leg_score
        FROM brain_chunks c
        JOIN brain_sources s ON s.id = c.source_id
        WHERE ${indexedFilter}
          AND ${buildTrigramPredicateSql([sql`c.trgm_title`, sql`c.trgm_body`], normalized.trigramQuery)}
        ORDER BY leg_score DESC, c.updated_at DESC, c.id DESC
        LIMIT ${legLimit}
      `);

    const combinedTrgm = [...trgmOwned.rows, ...trgmIndexed.rows].sort(
      (a, b) => Number(b.leg_score) - Number(a.leg_score),
    );
    const items: RrfLegCandidate[] = combinedTrgm
      .slice(0, legLimit)
      .map((r) => {
        const key = `${String(r.tier)}:${String(r.id)}`;

        if (!rowMap.has(key)) rowMap.set(key, r);

        return {
          id: key,
          createdAt: toDate(r.touched_at),
          legScore: Number(r.leg_score),
        };
      });

    legs.push({ leg: "trigram", items });
  }

  const fused = fuseRrfRankings(legs, { activeLegs }).slice(0, 12);

  return {
    rows: fused.map((hit) => toMemoryRow(rowMap.get(hit.id)!, trimmed)),
    retrievalMode: embedResult.mode,
  };
}

async function loadIndexStatus(
  db: SqlTransaction,
  projectId: string,
  visibility: ProjectMemoryVisibility,
): Promise<BrainIndexPanelStatus> {
  const summary = await db.execute(sql`
      WITH job_counts AS (
        SELECT
          count(*) FILTER (WHERE status = 'queued')::int AS queued,
          count(*) FILTER (WHERE status = 'running')::int AS running,
          count(*) FILTER (WHERE status = 'failed')::int AS failed,
          count(*) FILTER (WHERE status = 'completed')::int AS completed
        FROM brain_index_jobs j
        WHERE j.project_id = ${projectId} AND (${visibility.owner}) AND (j.source_id IS NULL OR EXISTS (
          SELECT 1 FROM brain_sources s WHERE s.id=j.source_id AND (${visibility.source})
        ))
      ),
      source_summary AS (
        SELECT
          count(*)::int AS source_count,
          count(*) FILTER (WHERE enabled = true)::int AS enabled_source_count,
          count(*) FILTER (WHERE last_error IS NOT NULL)::int AS failed_source_count,
          max(last_indexed_at) AS latest_source_indexed_at
        FROM brain_sources s
        WHERE ${visibility.source}
      ),
      chunk_summary AS (
        SELECT
          count(DISTINCT c.path)::int AS indexed_file_count,
          count(c.id)::int AS indexed_chunk_count
        FROM brain_chunks c
        JOIN brain_sources s ON s.id = c.source_id AND s.enabled AND (${visibility.source})
        WHERE c.project_id = ${projectId}
      )
      SELECT
        job_counts.queued,
        job_counts.running,
        job_counts.failed,
        job_counts.completed,
        source_summary.source_count,
        source_summary.enabled_source_count,
        source_summary.failed_source_count,
        chunk_summary.indexed_file_count,
        chunk_summary.indexed_chunk_count,
        source_summary.latest_source_indexed_at
      FROM job_counts
      CROSS JOIN source_summary
      CROSS JOIN chunk_summary
    `);
  const jobs = await db.execute(sql`
      SELECT
        j.id,
        j.source_id,
        s.path AS source_path,
        j.reason,
        j.status,
        j.progress,
        j.created_at
      FROM brain_index_jobs j
      LEFT JOIN brain_sources s ON s.id = j.source_id
      WHERE j.project_id = ${projectId} AND (${visibility.owner}) AND (j.source_id IS NULL OR (${visibility.source}))
        AND j.status IN ('running', 'queued', 'failed')
      ORDER BY
        CASE j.status
          WHEN 'running' THEN 0
          WHEN 'queued' THEN 1
          ELSE 2
        END ASC,
        j.created_at DESC,
        j.id ASC
      LIMIT 8
    `);
  const row = (summary.rows[0] ?? {}) as BrainIndexSummaryDbRow;

  return {
    activeJobs: jobs.rows.map((job) =>
      toBrainIndexPanelJob(job as BrainIndexJobDbRow),
    ),
    completed: coerceCount(row.completed),
    failed: coerceCount(row.failed),
    failedSourceCount: coerceCount(row.failed_source_count),
    enabledSourceCount: coerceCount(row.enabled_source_count),
    indexedChunkCount: coerceCount(row.indexed_chunk_count),
    indexedFileCount: coerceCount(row.indexed_file_count),
    latestSourceIndexedAt: row.latest_source_indexed_at ?? null,
    queued: coerceCount(row.queued),
    running: coerceCount(row.running),
    sourceCount: coerceCount(row.source_count),
  };
}

function toBrainIndexPanelJob(row: BrainIndexJobDbRow): BrainIndexPanelJobRow {
  return {
    createdAt: row.created_at,
    id: row.id,
    progress: row.progress,
    reason: row.reason,
    sourceId: row.source_id,
    sourcePath: row.source_path,
    status: row.status,
  };
}

export async function loadBrainHealthStatus(
  db: BrainUiDb,
  reader: ProjectBrainReader,
): Promise<BrainHealthStatus> {
  if (!(await isBrainSchemaApplied(db))) {
    return {
      retrievalMode: "lexical-only",
      indexedCount: 0,
      chunkCount: 0,
      lastIndexedAt: null,
      embeddingModel: null,
      embeddingDimensions: null,
    };
  }

  return db.transaction(async (tx) => {
    const settings = await getBrainSettings(tx);
    const configured = isEmbeddingConfigured(settings);
    const visibility = await projectMemoryVisibility(tx, reader);
    const stats = await tx.execute(sql`
    SELECT
      (SELECT count(*)::int FROM brain_items i WHERE ${visibility.owned}) AS indexed_count,
      (SELECT count(*)::int FROM brain_chunks c JOIN brain_sources s ON s.id=c.source_id
       WHERE s.enabled AND (${visibility.source})) AS chunk_count,
      GREATEST(
        (SELECT max(i.updated_at) FROM brain_items i WHERE ${visibility.owned}),
        (SELECT max(s.last_indexed_at) FROM brain_sources s WHERE s.enabled AND (${visibility.source}))
      ) AS last_indexed_at
  `);
    const row = stats.rows[0] ?? {};
    const lastIndexedRaw = row.last_indexed_at;
    const lastIndexedAt =
      lastIndexedRaw instanceof Date
        ? lastIndexedRaw.toISOString()
        : typeof lastIndexedRaw === "string"
          ? new Date(lastIndexedRaw).toISOString()
          : null;

    return {
      retrievalMode: configured ? "hybrid" : "lexical-only",
      indexedCount: coerceCount(row.indexed_count as number | string | null),
      chunkCount: coerceCount(row.chunk_count as number | string | null),
      lastIndexedAt,
      embeddingModel: configured ? settings.embeddingModel : null,
      embeddingDimensions: configured ? settings.embeddingDimensions : null,
    };
  });
}

export async function loadProjectBrainPanelData(
  db: BrainUiDb,
  reader: ProjectBrainReader,
  query: string,
  sourceQuery = "",
  sourcePage = 1,
  selectedMemoryId?: string,
): Promise<ProjectBrainPanelData> {
  const { projectId } = reader;
  const trimmedQuery = query.trim();
  const embedding =
    trimmedQuery.length > 0
      ? await tryEmbedQueryWithFallback(trimmedQuery, {
          circuitBreakerKey: "ui-queries",
          getClient: () => getBrainEmbeddingClient(db),
        })
      : null;

  return db.transaction(async (tx) => {
    const visibility = await projectMemoryVisibility(tx, reader);
    const indexStatus = await loadIndexStatus(tx, projectId, visibility);
    const memoryResult = await listMemoryRows(
      tx,
      visibility,
      trimmedQuery,
      embedding,
    );
    const sourceResult = await listBrainSourcesPage(
      tx,
      projectId,
      sourceQuery,
      sourcePage,
      visibility.source,
    );
    const selected = selectedMemoryId
      ? await tx.execute(sql`
        SELECT id, 'owned' AS tier, kind, title, content, confidence::float8 AS confidence, source_ref AS pointer
        FROM brain_items i
        WHERE i.id=${selectedMemoryId} AND (${visibility.owned})
      `)
      : null;

    const row = selected?.rows[0];

    return {
      indexStatus,
      memory: memoryResult.rows,
      retrievalMode: memoryResult.retrievalMode,
      sources: sourceResult.sources,
      hasMoreSources: sourceResult.hasNext,
      selectedMemory: row ? toMemoryRow(row, trimmedQuery) : null,
    };
  });
}
