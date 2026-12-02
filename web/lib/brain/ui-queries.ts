import "server-only";

import type { BrainSourceRef } from "@/lib/brain/schema";
import type {
  BrainIndexJobReason,
  BrainIndexJobStatus,
} from "@/types/scheduler";

import { sql, type SQL } from "drizzle-orm";

import { toVectorLiteral } from "@/lib/brain/codec";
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
  type HighlightSnippetSegment,
  type HybridLegName,
  type RetrievalMode,
  type RrfLegCandidate,
  type RrfLegInput,
} from "@/lib/brain/hybrid-search";
import { getBrainEmbeddingClient } from "@/lib/brain/openai-compatible";
import { getBrainSettings, isEmbeddingConfigured } from "@/lib/brain/settings";
import { listBrainSourcesPage, type BrainSourceDto } from "@/lib/brain/sources";

export type BrainUiDb = {
  execute(query: SQL): Promise<{ rows: Array<Record<string, unknown>> }>;
};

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

async function listRecentMemoryRows(
  db: BrainUiDb,
  projectId: string,
): Promise<BrainMemorySearchRow[]> {
  const rows = await db.execute(sql`
    WITH owned AS (
      SELECT i.id, 'owned' AS tier, i.kind, i.title, i.content,
             i.confidence::float8 AS confidence,
             i.source_ref AS pointer,
             i.updated_at AS touched_at
      FROM brain_items i
      WHERE i.project_id = ${projectId}
        AND i.status = 'active'
        AND i.visibility = 'owner_grants'
        AND (i.source_restrictions IS NULL OR i.source_restrictions = '[]'::jsonb)
        AND (i.expires_at IS NULL OR i.expires_at > now())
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
        AND s.chunker_id <> 'native_submission'
        AND (s.source_restrictions IS NULL OR s.source_restrictions = '[]'::jsonb)
      WHERE c.project_id = ${projectId}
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
  db: BrainUiDb,
  projectId: string,
  query: string,
): Promise<{ rows: BrainMemorySearchRow[]; retrievalMode: RetrievalMode }> {
  const trimmed = query.trim();

  if (trimmed.length === 0) {
    const [rows, settings] = await Promise.all([
      listRecentMemoryRows(db, projectId),
      getBrainSettings(db as unknown as Parameters<typeof getBrainSettings>[0]),
    ]);

    return {
      rows,
      retrievalMode: isEmbeddingConfigured(settings)
        ? "hybrid"
        : "lexical-only",
    };
  }

  const normalized = normalizeSearchQuery(trimmed);
  const tsQuery = buildMultilingualTsQuerySql(normalized);
  const embedResult = await tryEmbedQueryWithFallback(trimmed, {
    circuitBreakerKey: "ui-queries",
    getClient: async () =>
      getBrainEmbeddingClient(
        db as unknown as Parameters<typeof getBrainEmbeddingClient>[0],
      ),
  });

  if (embedResult.mode === "lexical-only" && normalized.isEmpty) {
    return { rows: [], retrievalMode: "lexical-only" };
  }

  const rowMap = new Map<string, Record<string, unknown>>();
  const legs: RrfLegInput[] = [];
  const activeLegs: HybridLegName[] = [];
  const legLimit = 24;

  const ownedFilter = sql`
    i.project_id = ${projectId}
    AND i.status = 'active'
    AND i.visibility = 'owner_grants'
    AND (i.source_restrictions IS NULL OR i.source_restrictions = '[]'::jsonb)
    AND (i.expires_at IS NULL OR i.expires_at > now())
  `;
  const indexedFilter = sql`
    c.project_id = ${projectId}
    AND s.enabled = true
    AND s.chunker_id <> 'native_submission'
    AND (s.source_restrictions IS NULL OR s.source_restrictions = '[]'::jsonb)
  `;

  if (embedResult.mode === "hybrid") {
    activeLegs.push("vector");
    const nRaw = sql.raw(String(embedResult.dimensions));
    const modelLit = sql.raw(`'${embedResult.model.replace(/'/g, "''")}'`);
    const queryVec = toVectorLiteral(embedResult.vector);

    const [vecOwned, vecIndexed] = await Promise.all([
      db.execute(sql`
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
      `),
      db.execute(sql`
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
      `),
    ]);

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
    const [ftsOwned, ftsIndexed] = await Promise.all([
      db.execute(sql`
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
      `),
      db.execute(sql`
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
      `),
    ]);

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
    const [trgmOwned, trgmIndexed] = await Promise.all([
      db.execute(sql`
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
      `),
      db.execute(sql`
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
      `),
    ]);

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
  db: BrainUiDb,
  projectId: string,
): Promise<BrainIndexPanelStatus> {
  const [summary, jobs] = await Promise.all([
    db.execute(sql`
      WITH job_counts AS (
        SELECT
          count(*) FILTER (WHERE status = 'queued')::int AS queued,
          count(*) FILTER (WHERE status = 'running')::int AS running,
          count(*) FILTER (WHERE status = 'failed')::int AS failed,
          count(*) FILTER (WHERE status = 'completed')::int AS completed
        FROM brain_index_jobs
        WHERE project_id = ${projectId}
      ),
      source_summary AS (
        SELECT
          count(*)::int AS source_count,
          count(*) FILTER (WHERE enabled = true)::int AS enabled_source_count,
          count(*) FILTER (WHERE last_error IS NOT NULL)::int AS failed_source_count,
          max(last_indexed_at) AS latest_source_indexed_at
        FROM brain_sources
        WHERE project_id = ${projectId} AND chunker_id <> 'native_submission' AND (source_restrictions IS NULL OR source_restrictions='[]'::jsonb)
      ),
      chunk_summary AS (
        SELECT
          count(DISTINCT c.path)::int AS indexed_file_count,
          count(c.id)::int AS indexed_chunk_count
        FROM brain_chunks c
        JOIN brain_sources s ON s.id = c.source_id AND s.enabled = true AND s.chunker_id <> 'native_submission' AND (s.source_restrictions IS NULL OR s.source_restrictions='[]'::jsonb)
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
    `),
    db.execute(sql`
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
      WHERE j.project_id = ${projectId}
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
    `),
  ]);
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
  opts: { projectId?: string } = {},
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

  const settings = await getBrainSettings(
    db as unknown as Parameters<typeof getBrainSettings>[0],
  );
  const configured = isEmbeddingConfigured(settings);
  const itemProjectFilter = opts.projectId
    ? sql`AND i.project_id = ${opts.projectId}`
    : sql``;
  const chunkProjectFilter = opts.projectId
    ? sql`AND c.project_id = ${opts.projectId}`
    : sql``;
  const sourceProjectFilter = opts.projectId
    ? sql`AND s.project_id = ${opts.projectId}`
    : sql``;

  const stats = await db.execute(sql`
    SELECT
      (SELECT count(*)::int FROM brain_items i WHERE i.status = 'active' ${itemProjectFilter}) AS indexed_count,
      (SELECT count(*)::int FROM brain_chunks c JOIN brain_sources s ON s.id = c.source_id WHERE s.enabled = true ${chunkProjectFilter}) AS chunk_count,
      GREATEST(
        (SELECT max(i.updated_at) FROM brain_items i WHERE i.status = 'active' ${itemProjectFilter}),
        (SELECT max(s.last_indexed_at) FROM brain_sources s WHERE s.enabled = true ${sourceProjectFilter})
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
}

export async function loadProjectBrainPanelData(
  db: BrainUiDb,
  projectId: string,
  query: string,
  sourceQuery = "",
  sourcePage = 1,
  selectedMemoryId?: string,
): Promise<ProjectBrainPanelData> {
  const trimmedQuery = query.trim();
  const [indexStatus, memoryResult, sourceResult, selected] = await Promise.all(
    [
      loadIndexStatus(db, projectId),
      listMemoryRows(db, projectId, trimmedQuery),
      listBrainSourcesPage(db, projectId, sourceQuery, sourcePage),
      selectedMemoryId
        ? db.execute(sql`
      SELECT id, 'owned' AS tier, kind, title, content, confidence::float8 AS confidence, source_ref AS pointer
      FROM brain_items
      WHERE id=${selectedMemoryId} AND project_id=${projectId}
        AND status='active' AND visibility='owner_grants'
        AND (source_restrictions IS NULL OR source_restrictions='[]'::jsonb)
        AND (expires_at IS NULL OR expires_at > now())
    `)
        : null,
    ],
  );

  const row = selected?.rows[0];

  return {
    indexStatus,
    memory: memoryResult.rows,
    retrievalMode: memoryResult.retrievalMode,
    sources: sourceResult.sources,
    hasMoreSources: sourceResult.hasNext,
    selectedMemory: row ? toMemoryRow(row, trimmedQuery) : null,
  };
}
