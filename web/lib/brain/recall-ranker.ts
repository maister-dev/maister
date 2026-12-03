import "server-only";

import type { BrainItemKind, BrainSourceRef } from "./schema";

import { sql, type SQL } from "drizzle-orm";

import { toVectorLiteral } from "./codec";
import {
  buildFtsMatchPredicateSql,
  buildFtsRankSql,
  buildMultilingualTsQuerySql,
  buildTrigramPredicateSql,
  buildTrigramRankSql,
  fuseRrfRankings,
  HYBRID_RANKER_VERSION,
  MAX_VECTOR_COSINE_DISTANCE,
  normalizeSearchQuery,
  type HybridLegName,
  type RrfLegCandidate,
  type RrfLegInput,
} from "./hybrid-search";

export const RANKER_VERSION = HYBRID_RANKER_VERSION;

const INDEXED_CONFIDENCE = 1;

export type RecallRankerDb = {
  execute(query: SQL): Promise<{ rows: Array<Record<string, unknown>> }>;
};

export interface RecallQuery {
  projectId: string;
  queryText: string;
  queryEmbedding: number[] | null;
  model: string | null;
  dimensions: number | null;
  limit: number;
  kinds?: BrainItemKind[];
  minConfidence?: number;
  sourceClass?: "owned";
}

export interface RankedOwnedBrainItem {
  tier: "owned";
  id: string;
  itemId: string;
  revision: number;
  kind: BrainItemKind;
  title: string;
  content: string;
  confidence: number;
  score: number;
  tags: string[];
  createdAt: Date;
  expiresAt: Date | null;
  provenance: { runId: string | null; gateKind: string | null };
}

export interface RankedIndexedBrainChunk {
  tier: "indexed";
  id: string;
  chunkId: string;
  kind: string;
  title: string;
  content: string;
  preview: string;
  confidence: number;
  score: number;
  pointer: BrainSourceRef;
}

export type RankedBrainItem = RankedOwnedBrainItem | RankedIndexedBrainChunk;

export interface RecallRanker {
  readonly version: string;
  rank(db: RecallRankerDb, q: RecallQuery): Promise<RankedBrainItem[]>;
}

function tierOrder(hit: RankedBrainItem): number {
  return hit.tier === "owned" ? 0 : 1;
}

function previewOf(content: string): string {
  return content.length <= 400 ? content : `${content.slice(0, 397)}...`;
}

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;

  return new Date(String(value));
}

export const pgVectorRecallRanker: RecallRanker = {
  version: RANKER_VERSION,

  async rank(db: RecallRankerDb, q: RecallQuery): Promise<RankedBrainItem[]> {
    const limit = Math.max(1, Math.min(Math.floor(q.limit) || 1, 50));
    const legLimit = Math.max(limit * 4, 24);
    const normalized = normalizeSearchQuery(q.queryText);
    const tsQuery = buildMultilingualTsQuerySql(normalized);
    const hasVector =
      q.queryEmbedding !== null &&
      q.queryEmbedding.length > 0 &&
      q.model !== null &&
      q.dimensions !== null &&
      q.dimensions > 0;

    if (!hasVector && normalized.isEmpty) {
      return [];
    }

    const owned = await rankOwnedItems(db, {
      q,
      limit,
      legLimit,
      normalized,
      tsQuery,
      hasVector,
    });

    const indexed =
      q.sourceClass === "owned" || (q.kinds && q.kinds.length > 0)
        ? []
        : await rankIndexedChunks(db, {
            q,
            limit,
            legLimit,
            normalized,
            tsQuery,
            hasVector,
          });

    return [...owned, ...indexed]
      .sort((a, b) => b.score - a.score || tierOrder(a) - tierOrder(b))
      .slice(0, limit);
  },
};

async function rankOwnedItems(
  db: RecallRankerDb,
  args: {
    q: RecallQuery;
    limit: number;
    legLimit: number;
    normalized: ReturnType<typeof normalizeSearchQuery>;
    tsQuery: ReturnType<typeof buildMultilingualTsQuerySql>;
    hasVector: boolean;
  },
): Promise<RankedOwnedBrainItem[]> {
  const { q, limit, legLimit, normalized, tsQuery, hasVector } = args;
  const kindClause =
    q.kinds && q.kinds.length > 0
      ? sql` AND i.kind IN (${sql.join(
          q.kinds.map((k) => sql`${k}`),
          sql`, `,
        )})`
      : sql``;
  const confClause =
    q.minConfidence != null
      ? sql` AND i.confidence >= ${q.minConfidence}`
      : sql``;

  const baseFilter = sql`
    i.project_id = ${q.projectId}
    AND i.status = 'active'
    AND i.visibility = 'owner_grants'
    AND (i.source_restrictions IS NULL OR i.source_restrictions = '[]'::jsonb)
    AND (i.expires_at IS NULL OR i.expires_at > now())
    ${kindClause}
    ${confClause}
  `;

  const rowMap = new Map<string, Record<string, unknown>>();
  const legs: RrfLegInput[] = [];
  const activeLegs: HybridLegName[] = [];

  if (hasVector && q.queryEmbedding && q.model && q.dimensions) {
    activeLegs.push("vector");
    const nRaw = sql.raw(String(q.dimensions));
    const modelLit = sql.raw(`'${q.model.replace(/'/g, "''")}'`);
    const queryVec = toVectorLiteral(q.queryEmbedding);
    const maxDist = sql.raw(String(MAX_VECTOR_COSINE_DISTANCE));
    const vecRows = await db.execute(sql`
      WITH knn AS (
        SELECT item_id,
               (vector::vector(${nRaw})) <=> ${queryVec}::vector(${nRaw}) AS dist
        FROM brain_embeddings
        WHERE embedding_model = ${modelLit}
          AND embedding_dimensions = ${nRaw}
          AND EXISTS (
            SELECT 1 FROM brain_items i
            WHERE i.id = brain_embeddings.item_id
                AND i.content_hash = brain_embeddings.content_hash
              AND ${baseFilter}
          )
        ORDER BY (vector::vector(${nRaw})) <=> ${queryVec}::vector(${nRaw})
        LIMIT ${legLimit}
      ),
      vec AS (
        SELECT item_id, MIN(dist) AS dist
        FROM knn
        GROUP BY item_id
        HAVING MIN(dist) <= ${maxDist}
      )
      SELECT i.id, i.current_revision, i.kind, i.title, i.content, i.tags,
             i.confidence::float8 AS confidence,
             i.created_at, i.expires_at, i.source_run_id, i.source_gate_kind,
             (1.0 - v.dist)::float8 AS leg_score
      FROM vec v
      JOIN brain_items i ON i.id = v.item_id
      WHERE ${baseFilter}
      ORDER BY v.dist ASC, i.created_at DESC, i.id DESC
    `);

    const items: RrfLegCandidate[] = vecRows.rows.map((r) => {
      const id = String(r.id);

      rowMap.set(id, r);

      return {
        id,
        createdAt: toDate(r.created_at),
        legScore: Number(r.leg_score),
      };
    });

    legs.push({ leg: "vector", items });
  }

  if (tsQuery !== null) {
    activeLegs.push("fts");
    const ftsPred = buildFtsMatchPredicateSql(sql`i.tsv_multi`, tsQuery);
    const ftsRank = buildFtsRankSql(sql`i.tsv_multi`, tsQuery);
    const ftsRows = await db.execute(sql`
      SELECT i.id, i.current_revision, i.kind, i.title, i.content, i.tags,
             i.confidence::float8 AS confidence,
             i.created_at, i.expires_at, i.source_run_id, i.source_gate_kind,
             (${ftsRank})::float8 AS leg_score
      FROM brain_items i
      WHERE ${baseFilter}
        AND ${ftsPred}
      ORDER BY leg_score DESC, i.created_at DESC, i.id DESC
      LIMIT ${legLimit}
    `);

    const items: RrfLegCandidate[] = ftsRows.rows.map((r) => {
      const id = String(r.id);

      if (!rowMap.has(id)) rowMap.set(id, r);

      return {
        id,
        createdAt: toDate(r.created_at),
        legScore: Number(r.leg_score),
      };
    });

    legs.push({ leg: "fts", items });
  }

  if (!normalized.isEmpty) {
    activeLegs.push("trigram");
    const trgmPred = buildTrigramPredicateSql(
      [sql`i.trgm_title`, sql`i.trgm_body`],
      normalized.trigramQuery,
    );
    const trgmRank = buildTrigramRankSql(
      [sql`i.trgm_title`, sql`i.trgm_body`],
      normalized.trigramQuery,
    );
    const trgmRows = await db.execute(sql`
      SELECT i.id, i.current_revision, i.kind, i.title, i.content, i.tags,
             i.confidence::float8 AS confidence,
             i.created_at, i.expires_at, i.source_run_id, i.source_gate_kind,
             (${trgmRank})::float8 AS leg_score
      FROM brain_items i
      WHERE ${baseFilter}
        AND ${trgmPred}
      ORDER BY leg_score DESC, i.created_at DESC, i.id DESC
      LIMIT ${legLimit}
    `);

    const items: RrfLegCandidate[] = trgmRows.rows.map((r) => {
      const id = String(r.id);

      if (!rowMap.has(id)) rowMap.set(id, r);

      return {
        id,
        createdAt: toDate(r.created_at),
        legScore: Number(r.leg_score),
      };
    });

    legs.push({ leg: "trigram", items });
  }

  const fused = fuseRrfRankings(legs, { activeLegs }).slice(0, limit);

  return fused.map((hit) => {
    const r = rowMap.get(hit.id)!;

    return {
      tier: "owned",
      id: hit.id,
      itemId: hit.id,
      revision: Number(r.current_revision),
      kind: r.kind as BrainItemKind,
      title: String(r.title),
      content: String(r.content),
      confidence: Number(r.confidence),
      score: hit.score,
      tags: (r.tags as string[] | null) ?? [],
      createdAt: toDate(r.created_at),
      expiresAt: r.expires_at ? toDate(r.expires_at) : null,
      provenance: {
        runId: (r.source_run_id as string | null) ?? null,
        gateKind: (r.source_gate_kind as string | null) ?? null,
      },
    };
  });
}

async function rankIndexedChunks(
  db: RecallRankerDb,
  args: {
    q: RecallQuery;
    limit: number;
    legLimit: number;
    normalized: ReturnType<typeof normalizeSearchQuery>;
    tsQuery: ReturnType<typeof buildMultilingualTsQuerySql>;
    hasVector: boolean;
  },
): Promise<RankedIndexedBrainChunk[]> {
  const { q, limit, legLimit, normalized, tsQuery, hasVector } = args;
  const baseFilter = sql`
    c.project_id = ${q.projectId}
    AND s.enabled = true
    AND s.chunker_id <> 'native_submission'
    AND (s.source_restrictions IS NULL OR s.source_restrictions = '[]'::jsonb)
  `;

  const rowMap = new Map<string, Record<string, unknown>>();
  const legs: RrfLegInput[] = [];
  const activeLegs: HybridLegName[] = [];

  if (hasVector && q.queryEmbedding && q.model && q.dimensions) {
    activeLegs.push("vector");
    const nRaw = sql.raw(String(q.dimensions));
    const modelLit = sql.raw(`'${q.model.replace(/'/g, "''")}'`);
    const queryVec = toVectorLiteral(q.queryEmbedding);
    const maxDist = sql.raw(String(MAX_VECTOR_COSINE_DISTANCE));
    const vecRows = await db.execute(sql`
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
              AND c.content_hash = brain_embeddings.content_hash
              AND s.chunker_id = brain_embeddings.chunker_id
              AND s.chunker_version = brain_embeddings.chunker_version
              AND ${baseFilter}
          )
        ORDER BY (vector::vector(${nRaw})) <=> ${queryVec}::vector(${nRaw})
        LIMIT ${legLimit}
      ),
      vec AS (
        SELECT chunk_id, MIN(dist) AS dist
        FROM knn
        GROUP BY chunk_id
        HAVING MIN(dist) <= ${maxDist}
      )
      SELECT c.id, c.kind, c.title, c.content, c.path, c.stable_id,
             c.source_range, c.updated_at,
             (1.0 - v.dist)::float8 AS leg_score
      FROM vec v
      JOIN brain_chunks c ON c.id = v.chunk_id
      JOIN brain_sources s ON s.id = c.source_id
      WHERE ${baseFilter}
      ORDER BY v.dist ASC, c.updated_at DESC, c.id DESC
    `);

    const items: RrfLegCandidate[] = vecRows.rows.map((r) => {
      const id = String(r.id);

      rowMap.set(id, r);

      return {
        id,
        createdAt: toDate(r.updated_at),
        legScore: Number(r.leg_score),
      };
    });

    legs.push({ leg: "vector", items });
  }

  if (tsQuery !== null) {
    activeLegs.push("fts");
    const ftsPred = buildFtsMatchPredicateSql(sql`c.tsv_multi`, tsQuery);
    const ftsRank = buildFtsRankSql(sql`c.tsv_multi`, tsQuery);
    const ftsRows = await db.execute(sql`
      SELECT c.id, c.kind, c.title, c.content, c.path, c.stable_id,
             c.source_range, c.updated_at,
             (${ftsRank})::float8 AS leg_score
      FROM brain_chunks c
      JOIN brain_sources s ON s.id = c.source_id
      WHERE ${baseFilter}
        AND ${ftsPred}
      ORDER BY leg_score DESC, c.updated_at DESC, c.id DESC
      LIMIT ${legLimit}
    `);

    const items: RrfLegCandidate[] = ftsRows.rows.map((r) => {
      const id = String(r.id);

      if (!rowMap.has(id)) rowMap.set(id, r);

      return {
        id,
        createdAt: toDate(r.updated_at),
        legScore: Number(r.leg_score),
      };
    });

    legs.push({ leg: "fts", items });
  }

  if (!normalized.isEmpty) {
    activeLegs.push("trigram");
    const trgmPred = buildTrigramPredicateSql(
      [sql`c.trgm_title`, sql`c.trgm_body`],
      normalized.trigramQuery,
    );
    const trgmRank = buildTrigramRankSql(
      [sql`c.trgm_title`, sql`c.trgm_body`],
      normalized.trigramQuery,
    );
    const trgmRows = await db.execute(sql`
      SELECT c.id, c.kind, c.title, c.content, c.path, c.stable_id,
             c.source_range, c.updated_at,
             (${trgmRank})::float8 AS leg_score
      FROM brain_chunks c
      JOIN brain_sources s ON s.id = c.source_id
      WHERE ${baseFilter}
        AND ${trgmPred}
      ORDER BY leg_score DESC, c.updated_at DESC, c.id DESC
      LIMIT ${legLimit}
    `);

    const items: RrfLegCandidate[] = trgmRows.rows.map((r) => {
      const id = String(r.id);

      if (!rowMap.has(id)) rowMap.set(id, r);

      return {
        id,
        createdAt: toDate(r.updated_at),
        legScore: Number(r.leg_score),
      };
    });

    legs.push({ leg: "trigram", items });
  }

  const fused = fuseRrfRankings(legs, { activeLegs }).slice(0, limit);

  return fused.map((hit) => {
    const r = rowMap.get(hit.id)!;
    const content = String(r.content);

    return {
      tier: "indexed",
      id: hit.id,
      chunkId: hit.id,
      kind: String(r.kind),
      title: String(r.title),
      content,
      preview: previewOf(content),
      confidence: INDEXED_CONFIDENCE,
      score: hit.score,
      pointer: {
        sourcePath: String(r.path),
        stableId: String(r.stable_id),
        sourceRange: (r.source_range as BrainSourceRef["sourceRange"]) ?? null,
      },
    };
  });
}

// Injection point (SOLID/DIP): callers pass an override for tests or an
// alternate reranker; otherwise the default pgvector ranker is used.
export function resolveRecallRanker(override?: RecallRanker): RecallRanker {
  return override ?? pgVectorRecallRanker;
}
