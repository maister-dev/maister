import "server-only";

import type { SQL } from "drizzle-orm";
import type {
  KnowledgeDatabase,
  KnowledgeTransaction,
} from "./knowledge-access";
import type { SpaceKnowledgeRead } from "@/lib/spaces/knowledge-disclosure";
import type { KnowledgePrincipal } from "./knowledge-types";
import type {
  KnowledgeRecordDto,
  KnowledgeSearch,
  KnowledgeSummaryDto,
} from "./knowledge-read-types";
import type { KnowledgeAccessWalk } from "./knowledge-restrictions";

import { sql } from "drizzle-orm";
import pino from "pino";

import {
  buildFtsMatchPredicateSql,
  buildFtsRankSql,
  buildMultilingualTsQuerySql,
  buildSafeHighlightSnippet,
  buildTrigramPredicateSql,
  buildTrigramRankSql,
  MAX_VECTOR_COSINE_DISTANCE,
  normalizeRrfScore,
  normalizeSearchQuery,
  RRF_K,
  RRF_SCORE_SCALE,
  RRF_WEIGHTS,
  tryEmbedQueryWithFallback,
  type EmbedQueryFallbackResult,
  type HighlightSnippetSegment,
  type HybridLegName,
  type RetrievalMode,
} from "./hybrid-search";
import { resolveKnowledgePrincipal } from "./knowledge-access";
import {
  decodeKnowledgeCursor,
  decodeRankedKnowledgeCursor,
  encodeKnowledgeCursor,
  encodeRankedKnowledgeCursor,
  knowledgeCursorScope,
} from "./knowledge-cursor";
import {
  lockKnowledgeReadConsumer,
  recordKnowledgeDisclosure,
} from "./knowledge-disclosure";
import {
  knowledgeSearchSchema,
  knowledgeSummarySchema,
} from "./knowledge-read-types";
import { knowledgeReadPolicyCte } from "./knowledge-query-policy";
import { readKnowledgeRecord } from "./knowledge-records";
import {
  restrictionsForKnowledgeAccess,
  unavailableKnowledgeReference,
} from "./knowledge-restrictions";
import { getBrainEmbeddingClient } from "./openai-compatible";
import { getBrainSettings, isEmbeddingConfigured } from "./settings";
import { toVectorLiteral } from "./codec";

import {
  lockSpaceKnowledgeRead,
  recordSpaceKnowledgeRead,
} from "@/lib/spaces/knowledge-disclosure";
import { redactQueryError } from "@/lib/db/pg-error";
import { contentDigest } from "@/lib/evaluations/digest";
import { MaisterError } from "@/lib/errors";
import { truncateUtf16 } from "@/lib/utf8";

const log = pino({
  name: "brain:knowledge-search",
  level: process.env.LOG_LEVEL ?? "info",
});

export type KnowledgeSearchSummaryDto = KnowledgeSummaryDto & {
  snippet?: readonly HighlightSnippetSegment[];
};

export type KnowledgePage = Readonly<{
  items: readonly KnowledgeSearchSummaryDto[];
  nextCursor: string | null;
  retrievalMode?: RetrievalMode;
}>;

export type KnowledgeNumberedPage = Readonly<{
  items: readonly KnowledgeSearchSummaryDto[];
  retrievalMode: RetrievalMode;
  total: number;
  page: number;
  pageSize: number;
  pageCount: number;
}>;

function searchSelection(
  input: KnowledgeSearch,
  selected: readonly string[] | null,
): SQL {
  const conditions: SQL[] = [
    sql`i.status='active'`,
    sql`(i.expires_at IS NULL OR i.expires_at > now())`,
  ];

  if (selected?.length)
    conditions.push(
      sql`i.project_id IN (${sql.join(
        selected.map((id) => sql`${id}`),
        sql`, `,
      )})`,
    );

  if (input.owner?.kind === "company")
    conditions.push(sql`i.company_id=${input.owner.companyId}`);
  if (input.owner?.kind === "project")
    conditions.push(sql`i.project_id=${input.owner.projectId}`);
  if (input.kind !== undefined) conditions.push(sql`i.kind=${input.kind}`);
  if (input.confirmation !== undefined)
    conditions.push(
      sql`coalesce((SELECT CASE c.decision WHEN 'confirm' THEN 'confirmed' ELSE 'revoked' END FROM brain_confirmations c WHERE c.record_id=i.id AND c.record_revision=i.current_revision ORDER BY c.decision_sequence DESC LIMIT 1),'unconfirmed')=${input.confirmation}`,
    );
  if (input.freshness !== undefined)
    conditions.push(
      sql`coalesce(
        (SELECT o.state FROM brain_freshness_overrides o WHERE o.record_id=i.id AND o.record_revision=i.current_revision ORDER BY o.override_sequence DESC LIMIT 1),
        (SELECT r.freshness->>'state' FROM brain_record_revisions r WHERE r.record_id=i.id AND r.revision=i.current_revision),
        'unknown'
      )=${input.freshness}`,
    );
  if (input.conflict !== undefined)
    conditions.push(
      input.conflict === "resolved"
        ? sql`false`
        : sql`EXISTS (SELECT 1 FROM brain_edges e WHERE e.claim_state IS NOT NULL AND ((e.from_ref->>'id'=i.id AND e.from_revision=i.current_revision) OR (e.to_ref->>'id'=i.id AND e.to_revision=i.current_revision)))`,
    );

  return sql.join(conditions, sql` AND `);
}

async function embedKnowledgeQuery(
  db: KnowledgeDatabase,
  query: string,
): Promise<EmbedQueryFallbackResult | null> {
  return query.trim().length > 0
    ? await tryEmbedQueryWithFallback(query, {
        circuitBreakerKey: "knowledge-search",
        getClient: async () =>
          getBrainEmbeddingClient(
            db as unknown as Parameters<typeof getBrainEmbeddingClient>[0],
          ),
      })
    : null;
}

async function resolveRetrievalMode(
  db: KnowledgeTransaction,
  embedding: EmbedQueryFallbackResult | null,
): Promise<RetrievalMode> {
  if (embedding) return embedding.mode;
  const settings = await getBrainSettings(
    db as unknown as Parameters<typeof getBrainSettings>[0],
  );

  return isEmbeddingConfigured(settings) ? "hybrid" : "lexical-only";
}

function rankedKnowledgeCte(
  policy: SQL,
  input: KnowledgeSearch,
  embedResult: EmbedQueryFallbackResult,
): { cte: SQL; activeLegs: HybridLegName[] } {
  const normalized = normalizeSearchQuery(input.q);
  const tsQuery = buildMultilingualTsQuerySql(normalized);
  const activeLegs: HybridLegName[] = [];
  const vecLegLimit = Math.max(input.limit * 10, 200);

  if (embedResult?.mode === "hybrid") activeLegs.push("vector");
  if (tsQuery !== null) activeLegs.push("fts");
  if (!normalized.isEmpty) activeLegs.push("trigram");

  const vecLegSql =
    embedResult?.mode === "hybrid"
      ? (() => {
          const nRaw = sql.raw(String(embedResult.dimensions));
          const modelLit = sql.raw(
            `'${embedResult.model.replace(/'/g, "''")}'`,
          );
          const queryVec = toVectorLiteral(embedResult.vector);
          const maxDist = sql.raw(String(MAX_VECTOR_COSINE_DISTANCE));

          return sql`
          SELECT e.item_id AS id,
                 DENSE_RANK() OVER (ORDER BY MIN((e.vector::vector(${nRaw})) <=> ${queryVec}::vector(${nRaw})) ASC) AS rnk
          FROM brain_embeddings e
          JOIN eligible i ON i.id = e.item_id
          WHERE e.embedding_model = ${modelLit}
            AND e.embedding_dimensions = ${nRaw}
          GROUP BY e.item_id
          HAVING MIN((e.vector::vector(${nRaw})) <=> ${queryVec}::vector(${nRaw})) <= ${maxDist}
          ORDER BY rnk ASC, e.item_id DESC
          LIMIT ${vecLegLimit}
        `;
        })()
      : sql`SELECT NULL::text AS id, 1::bigint AS rnk WHERE false`;

  const ftsLegSql =
    tsQuery !== null
      ? sql`
        SELECT i.id,
               DENSE_RANK() OVER (ORDER BY (${buildFtsRankSql(sql`i.tsv_multi`, tsQuery)}) DESC) AS rnk
        FROM eligible i
        WHERE ${buildFtsMatchPredicateSql(sql`i.tsv_multi`, tsQuery)}
      `
      : sql`SELECT NULL::text AS id, 1::bigint AS rnk WHERE false`;

  const trgmLegSql = !normalized.isEmpty
    ? sql`
      SELECT i.id,
             DENSE_RANK() OVER (ORDER BY (${buildTrigramRankSql([sql`i.trgm_title`, sql`i.trgm_body`], normalized.trigramQuery)}) DESC) AS rnk
      FROM eligible i
      WHERE ${buildTrigramPredicateSql([sql`i.trgm_title`, sql`i.trgm_body`], normalized.trigramQuery)}
    `
    : sql`SELECT NULL::text AS id, 1::bigint AS rnk WHERE false`;

  const vecW = sql.raw(String(RRF_WEIGHTS.vector));
  const ftsW = sql.raw(String(RRF_WEIGHTS.fts));
  const trgmW = sql.raw(String(RRF_WEIGHTS.trigram));
  const rrfK = sql.raw(String(RRF_K));
  const rrfScale = sql.raw(String(RRF_SCORE_SCALE));

  return {
    activeLegs,
    cte: sql`
${policy},
eligible AS MATERIALIZED (
  SELECT i.id, i.created_at, i.tsv_multi, i.trgm_title, i.trgm_body,
         to_char(i.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
  FROM knowledge_readable_records i
),
vec_leg AS (${vecLegSql}),
fts_leg AS (${ftsLegSql}),
trgm_leg AS (${trgmLegSql}),
fused_ids AS (
  SELECT id FROM vec_leg
  UNION
  SELECT id FROM fts_leg
  UNION
  SELECT id FROM trgm_leg
),
scored AS (
  SELECT i.id, i.created_at, i.at,
         round((
           COALESCE(${vecW}::numeric / (${rrfK} + v.rnk), 0)
           + COALESCE(${ftsW}::numeric / (${rrfK} + f.rnk), 0)
           + COALESCE(${trgmW}::numeric / (${rrfK} + t.rnk), 0)
         ) * ${rrfScale})::bigint AS score_scaled
  FROM fused_ids u
  JOIN eligible i ON i.id = u.id
  LEFT JOIN vec_leg v ON v.id = u.id
  LEFT JOIN fts_leg f ON f.id = u.id
  LEFT JOIN trgm_leg t ON t.id = u.id
)
`,
  };
}

function summarizeKnowledge(
  record: KnowledgeRecordDto,
  query: string,
): KnowledgeSearchSummaryDto {
  const assertionPreview = truncateUtf16(record.assertion, 1000);
  const baseSummary = knowledgeSummarySchema.parse({
    id: record.id,
    owner: record.owner,
    revision: record.revision,
    title: record.title,
    assertionPreview,
    assertionTruncated:
      record.assertionTruncated ||
      assertionPreview.length !== record.assertion.length,
    kind: record.kind,
    basis: record.basis,
    lifecycle: record.lifecycle,
    visibility: record.visibility,
    confirmationState: record.confirmation.state,
    freshnessState: record.freshness.state,
    conflict: record.conflict,
    updatedAt: record.updatedAt,
  });
  const snippet =
    query.trim().length > 0
      ? buildSafeHighlightSnippet(record.assertion, query, 240)
      : [];

  return {
    ...baseSummary,
    ...(snippet.length > 0 ? { snippet } : {}),
  };
}

/** SQL filters source closure before LIMIT; only disclosed rows become signed page anchors. */
export async function searchKnowledge(
  db: KnowledgeDatabase,
  principal: KnowledgePrincipal,
  input: KnowledgeSearch,
  spaceRead?: SpaceKnowledgeRead,
): Promise<KnowledgePage> {
  const { page } = await searchKnowledgeWithScores(
    db,
    principal,
    input,
    spaceRead,
  );

  return page;
}

/** Internal ambient helper returning normalized RRF scores alongside the public page without altering CBKnowledgeSummary. */
export async function searchKnowledgeWithScores(
  db: KnowledgeDatabase,
  principal: KnowledgePrincipal,
  input: KnowledgeSearch,
  spaceRead?: SpaceKnowledgeRead,
): Promise<{
  page: KnowledgePage;
  scoresById: ReadonlyMap<string, number>;
}> {
  const startedAt = Date.now();
  const parsed = knowledgeSearchSchema.safeParse(input);

  if (!parsed.success)
    throw new MaisterError("CONFIG", "Invalid structured knowledge search");
  const { cursor: rawCursor, ...filters } = parsed.data;
  const hasQuery = filters.q.trim().length > 0;

  // Run embedding HTTP call outside the DB transaction so locks are never held across network IO.
  const embedResult = await embedKnowledgeQuery(db, filters.q);

  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout='10s'`);
      await tx.execute(sql`SET LOCAL lock_timeout='5s'`);
      const selected = spaceRead
        ? await lockSpaceKnowledgeRead(tx, spaceRead)
        : null;

      const retrievalMode = await resolveRetrievalMode(tx, embedResult);

      if (selected) {
        if (
          filters.owner &&
          (filters.owner.kind !== "project" ||
            !selected.includes(filters.owner.projectId))
        )
          throw unavailableKnowledgeReference();

        if (selected.length === 0) {
          return {
            page: { items: [], nextCursor: null },
            scoresById: new Map<string, number>(),
          };
        }
      }
      const consumer = await lockKnowledgeReadConsumer(tx, principal);
      const identity = await resolveKnowledgePrincipal(
        tx,
        principal,
        "knowledge:read",
      );

      const retrievalScope = hasQuery
        ? {
            retrievalMode,
            embeddingModel: embedResult?.model ?? null,
            embeddingDimensions: embedResult?.dimensions ?? null,
          }
        : undefined;
      const nativeScope = await knowledgeCursorScope(
        tx,
        principal,
        identity,
        filters,
        retrievalScope,
      );
      const scope = spaceRead
        ? contentDigest({ nativeScope, turnId: spaceRead.turnId, selected })
        : nativeScope;

      let rows: Array<Record<string, unknown>>;
      let upper: string;
      let activeLegs: HybridLegName[] = [];

      if (embedResult === null) {
        const cursor =
          rawCursor === undefined
            ? null
            : decodeKnowledgeCursor(rawCursor, scope);

        upper =
          cursor?.upper ??
          String(
            (
              await tx.execute(
                sql`SELECT to_char(transaction_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`,
              )
            ).rows[0].at,
          );
        const policy = knowledgeReadPolicyCte(
          identity,
          searchSelection(parsed.data, selected),
        );
        const after =
          cursor === null
            ? sql`true`
            : sql`(i.created_at,i.id)<(${cursor.at}::timestamptz,${cursor.id})`;

        rows = (
          await tx.execute(
            sql`${policy} SELECT i.id,to_char(i.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at FROM knowledge_readable_records i WHERE i.created_at<=${upper}::timestamptz AND ${after} ORDER BY i.created_at DESC,i.id DESC LIMIT ${filters.limit + 1}`,
          )
        ).rows;
      } else {
        const rankedCursor =
          rawCursor === undefined
            ? null
            : decodeRankedKnowledgeCursor(rawCursor, scope);

        upper =
          rankedCursor?.upper ??
          String(
            (
              await tx.execute(
                sql`SELECT to_char(transaction_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`,
              )
            ).rows[0].at,
          );

        const policy = knowledgeReadPolicyCte(
          identity,
          sql`${searchSelection(parsed.data, selected)} AND i.created_at<=${upper}::timestamptz`,
        );
        const ranking = rankedKnowledgeCte(policy, parsed.data, embedResult);

        activeLegs = ranking.activeLegs;
        const after =
          rankedCursor === null
            ? sql`true`
            : sql`(s.score_scaled, s.created_at, s.id) < (${rankedCursor.scoreScaled}::bigint, ${rankedCursor.at}::timestamptz, ${rankedCursor.id})`;

        rows = (
          await tx.execute(sql`
          ${ranking.cte}
          SELECT s.id, s.at, s.score_scaled::text AS score_scaled FROM scored s
          WHERE ${after}
          ORDER BY s.score_scaled DESC, s.created_at DESC, s.id DESC
          LIMIT ${filters.limit + 1}
        `)
        ).rows;
      }

      const items: KnowledgeSearchSummaryDto[] = [];
      const scoresById = new Map<string, number>();
      const disclosed: Parameters<
        typeof recordSpaceKnowledgeRead
      >[3][number][] = [];
      let access: KnowledgeAccessWalk = { visited: [], remaining: 256 };
      let lastRow: Record<string, unknown> | null = null;
      let hasMore = false;

      for (
        let index = 0;
        index < rows.length && index < filters.limit;
        index++
      ) {
        const row = rows[index]!;
        const result = await readKnowledgeRecord(tx, principal, {
          recordId: String(row.id),
        });
        const { record } = result;
        const summary = summarizeKnowledge(record, filters.q);
        const visited = [
          ...new Set([...access.visited, ...result.access.visited]),
        ];
        const wouldContinue = index + 1 < rows.length;
        const candidate = {
          items: [...items, summary],
          nextCursor: wouldContinue ? "c".repeat(512) : null,
          retrievalMode,
        };

        if (
          visited.length > 256 ||
          Buffer.byteLength(JSON.stringify(candidate), "utf8") > 131072
        ) {
          if (items.length === 0)
            throw new MaisterError(
              "PRECONDITION",
              "Knowledge summary exceeds the bounded page contract",
            );
          break;
        }
        items.push(summary);
        if (hasQuery && row.score_scaled !== undefined) {
          const rawRrf = Number(row.score_scaled) / RRF_SCORE_SCALE;

          scoresById.set(
            summary.id,
            normalizeRrfScore(rawRrf, activeLegs, RRF_K, RRF_WEIGHTS),
          );
        }
        if (spaceRead)
          disclosed.push({
            ...summary,
            restrictions: restrictionsForKnowledgeAccess(result.access),
          });
        access = { visited, remaining: 256 - visited.length };
        lastRow = row;
        hasMore = wouldContinue;
      }

      const nextCursor =
        hasMore && lastRow !== null
          ? hasQuery
            ? encodeRankedKnowledgeCursor({
                version: 2,
                scope,
                upper,
                scoreScaled: String(lastRow.score_scaled),
                at: String(lastRow.at),
                id: String(lastRow.id),
              })
            : encodeKnowledgeCursor({
                version: 1,
                scope,
                upper,
                at: String(lastRow.at),
                id: String(lastRow.id),
              })
          : null;

      await recordKnowledgeDisclosure(
        tx,
        consumer,
        restrictionsForKnowledgeAccess(access),
      );
      if (spaceRead && selected)
        await recordSpaceKnowledgeRead(tx, spaceRead, selected, disclosed);
      log.debug(
        {
          ownerKind: filters.owner?.kind ?? "all",
          hasQuery,
          limit: filters.limit,
          retrievalMode,
          count: items.length,
          hasContinuation: nextCursor !== null,
          durationMs: Date.now() - startedAt,
        },
        "[KnowledgeSearch.search] structured knowledge searched",
      );

      return {
        page: {
          items,
          nextCursor,
          ...(items.length > 0 ? { retrievalMode } : {}),
        },
        scoresById,
      };
    });
  } catch (error) {
    throw redactQueryError(error);
  }
}

export async function searchKnowledgeNumberedPage(
  db: KnowledgeDatabase,
  principal: KnowledgePrincipal,
  input: Omit<KnowledgeSearch, "cursor">,
  requestedPage: number,
): Promise<KnowledgeNumberedPage> {
  const parsed = knowledgeSearchSchema.safeParse({
    ...input,
    cursor: undefined,
  });

  if (!parsed.success)
    throw new MaisterError("CONFIG", "Invalid structured knowledge search");
  const { cursor: _cursor, ...filters } = parsed.data;
  const safeRequestedPage =
    Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;

  const embedResult = await embedKnowledgeQuery(db, filters.q);

  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout='10s'`);
      await tx.execute(sql`SET LOCAL lock_timeout='5s'`);
      const consumer = await lockKnowledgeReadConsumer(tx, principal);
      const identity = await resolveKnowledgePrincipal(
        tx,
        principal,
        "knowledge:read",
      );
      const retrievalMode = await resolveRetrievalMode(tx, embedResult);
      const policy = knowledgeReadPolicyCte(
        identity,
        sql`${searchSelection(parsed.data, null)} AND i.created_at <= transaction_timestamp()`,
      );
      const cte = embedResult
        ? rankedKnowledgeCte(policy, parsed.data, embedResult).cte
        : sql`${policy}, scored AS (
            SELECT id, created_at, 0::bigint AS score_scaled FROM knowledge_readable_records
          )`;
      const rows = (
        await tx.execute(sql`
        ${cte},
        page_count AS (
          SELECT count(*)::int AS total,
                 greatest(1, ceil(count(*)::numeric / ${filters.limit})::int) AS pages
          FROM scored
        )
        SELECT p.total, p.pages, least(p.pages, ${safeRequestedPage}::numeric) AS page, r.id
        FROM page_count p
        LEFT JOIN LATERAL (
          SELECT s.id,s.created_at,s.score_scaled FROM scored s
          ORDER BY s.score_scaled DESC,s.created_at DESC,s.id DESC
          LIMIT ${filters.limit} OFFSET ((least(p.pages, ${safeRequestedPage}::numeric) - 1) * ${filters.limit})
        ) r ON true
        ORDER BY r.score_scaled DESC,r.created_at DESC,r.id DESC
      `)
      ).rows;
      const total = Number(rows[0]!.total);
      const pageCount = Number(rows[0]!.pages);
      const page = Number(rows[0]!.page);
      const items: KnowledgeSearchSummaryDto[] = [];
      let access: KnowledgeAccessWalk = { visited: [], remaining: 256 };

      for (const row of rows) {
        if (row.id === null) continue;
        const result = await readKnowledgeRecord(tx, principal, {
          recordId: String(row.id),
        });
        const summary = summarizeKnowledge(result.record, filters.q);
        const visited = [
          ...new Set([...access.visited, ...result.access.visited]),
        ];

        if (visited.length > 256) break;
        items.push(summary);
        access = { visited, remaining: 256 - visited.length };
      }

      await recordKnowledgeDisclosure(
        tx,
        consumer,
        restrictionsForKnowledgeAccess(access),
      );
      log.debug(
        {
          queryHash: contentDigest(filters),
          page,
          pageCount,
          total,
          count: items.length,
        },
        "structured knowledge numbered page searched",
      );

      return {
        items,
        total,
        page,
        pageSize: filters.limit,
        pageCount,
        retrievalMode,
      };
    });
  } catch (error) {
    throw redactQueryError(error);
  }
}
