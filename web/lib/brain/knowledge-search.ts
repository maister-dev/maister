import "server-only";

import type { SQL } from "drizzle-orm";
import type {
  KnowledgeDatabase,
  KnowledgePrincipalIdentity,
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
import type { KnowledgeWorkspaceReadScope } from "./knowledge-query-policy";

import { sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { retainKnowledgeNavigation } from "./knowledge-navigation-receipts";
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
import { splitForEmbedding } from "./chunk";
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
import {
  knowledgeReadPolicyCte,
  knowledgeWorkspaceOwnerPolicy,
} from "./knowledge-query-policy";
import { readKnowledgeRecord } from "./knowledge-records";
import {
  restrictionsForKnowledgeAccess,
  unavailableKnowledgeReference,
} from "./knowledge-restrictions";
import { getBrainEmbeddingClient } from "./openai-compatible";
import { getBrainSettings, isEmbeddingConfigured } from "./settings";
import { normalizedKnowledgeTagSql, sha256, toVectorLiteral } from "./codec";

import {
  isSpaceCompanyKnowledgeEnabled,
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
  matchedBy?: readonly HybridLegName[];
  semanticPassage?: Readonly<{ ordinal: number; text: string }>;
  position: number;
};

export type KnowledgePage = Readonly<{
  items: readonly KnowledgeSearchSummaryDto[];
  nextCursor: string | null;
  retrievalMode: RetrievalMode;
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
  scope?: KnowledgeWorkspaceReadScope,
): SQL {
  const conditions: SQL[] = [
    sql`i.status='active'`,
    sql`(i.expires_at IS NULL OR i.expires_at > now())`,
  ];

  if (scope)
    conditions.push(
      knowledgeWorkspaceOwnerPolicy(
        scope,
        sql`i.project_id`,
        sql`i.company_id`,
      ),
    );

  if (input.owner?.kind === "company")
    conditions.push(sql`i.company_id=${input.owner.companyId}`);
  if (input.owner?.kind === "project")
    conditions.push(sql`i.project_id=${input.owner.projectId}`);
  if (input.tags?.length) {
    conditions.push(sql`
      NOT EXISTS (
        SELECT FROM jsonb_array_elements_text(${JSON.stringify(input.tags)}::jsonb) wanted(tag)
        WHERE NOT EXISTS (
          SELECT FROM jsonb_array_elements_text(i.tags) stored(tag)
          WHERE ${normalizedKnowledgeTagSql(sql`stored.tag`)} = wanted.tag
        )
      )
    `);
  }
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

export async function embedKnowledgeQuery(
  db: KnowledgeDatabase,
  query: string,
  opts?: { timeoutMs: number; circuitBreakerKey: string },
): Promise<EmbedQueryFallbackResult | null> {
  return query.trim().length > 0
    ? await tryEmbedQueryWithFallback(query, {
        circuitBreakerKey: "knowledge-search",
        ...opts,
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

export function rankedKnowledgeCte(
  identity: KnowledgePrincipalIdentity,
  selection: SQL,
  input: KnowledgeSearch,
  embedResult: EmbedQueryFallbackResult,
  workspaceScope?: Parameters<typeof knowledgeReadPolicyCte>[2],
): { cte: SQL; activeLegs: HybridLegName[] } {
  const normalized = normalizeSearchQuery(input.q);
  const tsQuery = buildMultilingualTsQuerySql(normalized);
  const activeLegs: HybridLegName[] = [];
  const neighborLimit = Math.max(input.limit * 10, 200);
  const noMatches = sql`SELECT NULL::text AS id, 0::float8 AS score WHERE false`;
  let vectorMatches = sql`SELECT *, false AS authorized FROM (${noMatches}) empty`;
  let ftsMatches = noMatches;
  let trigramMatches = noMatches;

  if (embedResult.mode === "hybrid") {
    activeLegs.push("vector");
    const n = sql.raw(String(embedResult.dimensions));
    const model = sql.raw(`'${embedResult.model.replace(/'/g, "''")}'`);
    const queryVector = sql`${toVectorLiteral(embedResult.vector)}::vector(${n})`;
    const distance = sql`(e.vector::vector(${n})) <=> ${queryVector}`;
    const fullDistance = sql`(full_scan.vector::vector(${n})) <=> ${queryVector}`;

    // The probe bounds ANN work. Only distinct, current, readable records strictly
    // inside its distance boundary can establish a complete window. Otherwise
    // the exact leg keeps denied records, duplicate segments and distance ties
    // from displacing eligible results before the final LIMIT.
    const probeSize = neighborLimit * 2 + 1;
    const probePolicy = knowledgeReadPolicyCte(
      identity,
      sql`i.id IN (SELECT id FROM probed_records)`,
      workspaceScope,
    );

    vectorMatches = sql`
      WITH nearby AS MATERIALIZED (
        SELECT e.item_id AS id, e.content_hash, ${distance} AS distance
        FROM brain_embeddings e
        WHERE e.item_id IS NOT NULL AND e.embedding_model=${model} AND e.embedding_dimensions=${n}
        ORDER BY ${distance}
        LIMIT ${probeSize}
      ), probed_records AS MATERIALIZED (
        SELECT i.id, min(p.distance) AS distance FROM nearby p
        JOIN brain_items i ON i.id=p.id AND i.content_hash=p.content_hash
        WHERE ${selection} AND p.distance<=${MAX_VECTOR_COSINE_DISTANCE}
        GROUP BY i.id
      ), authorized_probe AS MATERIALIZED (
        ${probePolicy} SELECT p.id, p.distance FROM probed_records p JOIN knowledge_readable_records i USING(id)
      ), complete_window AS (
        SELECT count(*) >= ${neighborLimit} AS covered FROM authorized_probe
        WHERE distance < (SELECT max(distance) FROM nearby)
      )
      SELECT i.id, 1-min(${distance}) AS score, true AS authorized
      FROM authorized_probe p JOIN brain_items i USING(id)
      JOIN brain_embeddings e ON e.item_id=i.id AND e.content_hash=i.content_hash
      WHERE (SELECT covered FROM complete_window)
        AND e.embedding_model=${model} AND e.embedding_dimensions=${n}
      GROUP BY i.id
      UNION ALL
      SELECT i.id, 1-min(${fullDistance}) AS score, false AS authorized
      FROM brain_embeddings full_scan JOIN brain_items i ON i.id=full_scan.item_id AND i.content_hash=full_scan.content_hash
      WHERE NOT (SELECT covered FROM complete_window) AND ${selection}
        AND full_scan.embedding_model=${model} AND full_scan.embedding_dimensions=${n}
        AND ${fullDistance}<=${MAX_VECTOR_COSINE_DISTANCE}
      GROUP BY i.id
    `;
  }
  if (tsQuery) {
    activeLegs.push("fts");
    ftsMatches = sql`
      SELECT i.id, ${buildFtsRankSql(sql`i.tsv_multi`, tsQuery)} AS score
      FROM brain_items i WHERE ${selection} AND ${buildFtsMatchPredicateSql(sql`i.tsv_multi`, tsQuery)}
    `;
  }
  if (!normalized.isEmpty) {
    activeLegs.push("trigram");
    const columns = [sql`i.trgm_title`, sql`i.trgm_body`];

    trigramMatches = sql`
      SELECT i.id, ${buildTrigramRankSql(columns, normalized.trigramQuery)} AS score
      FROM brain_items i WHERE ${selection} AND ${buildTrigramPredicateSql(columns, normalized.trigramQuery)}
    `;
  }
  const policy = knowledgeReadPolicyCte(
    identity,
    sql`i.id IN (SELECT id FROM matched_ids)`,
    workspaceScope,
  );
  const rank = (matches: SQL): SQL => sql`
    SELECT m.id, dense_rank() OVER (ORDER BY m.score DESC) AS rnk
    FROM ${matches} m JOIN eligible a USING (id)
  `;

  return {
    activeLegs,
    cte: sql`WITH
      vector_matches AS MATERIALIZED (${vectorMatches}),
      fts_matches AS MATERIALIZED (${ftsMatches}),
      trigram_matches AS MATERIALIZED (${trigramMatches}),
      matched_ids AS (
        SELECT id FROM vector_matches WHERE NOT authorized UNION SELECT id FROM fts_matches UNION SELECT id FROM trigram_matches
      ),
      eligible AS MATERIALIZED (
        ${policy} SELECT i.id, i.created_at, i.current_revision, i.content_hash,
          to_char(i.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
        FROM knowledge_readable_records i
        UNION
        SELECT i.id, i.created_at, i.current_revision, i.content_hash,
          to_char(i.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
        FROM vector_matches v JOIN brain_items i USING(id) WHERE v.authorized
      ),
      vec_leg AS (${rank(sql`vector_matches`)} ORDER BY rnk, id DESC LIMIT ${neighborLimit}),
      fts_leg AS (${rank(sql`fts_matches`)}),
      trgm_leg AS (${rank(sql`trigram_matches`)}),
      scored AS (
        SELECT i.id, i.created_at, i.at, i.current_revision, i.content_hash,
          array_remove(ARRAY[CASE WHEN v.id IS NOT NULL THEN 'vector' END,
            CASE WHEN f.id IS NOT NULL THEN 'fts' END,
            CASE WHEN t.id IS NOT NULL THEN 'trigram' END]::text[],NULL) AS matched_by,
          round((
          COALESCE(${RRF_WEIGHTS.vector}::numeric / (${RRF_K} + v.rnk), 0)
          + COALESCE(${RRF_WEIGHTS.fts}::numeric / (${RRF_K} + f.rnk), 0)
          + COALESCE(${RRF_WEIGHTS.trigram}::numeric / (${RRF_K} + t.rnk), 0)
        ) * ${RRF_SCORE_SCALE})::bigint AS score_scaled
        FROM eligible i LEFT JOIN vec_leg v USING (id) LEFT JOIN fts_leg f USING (id) LEFT JOIN trgm_leg t USING (id)
        WHERE v.id IS NOT NULL OR f.id IS NOT NULL OR t.id IS NOT NULL
      )`,
  };
}

/** Select the exact best segment for each visible vector hit in the ranking statement. */
function vectorPassageJoin(embedding: EmbedQueryFallbackResult | null): SQL {
  if (embedding?.mode !== "hybrid") {
    return sql`LEFT JOIN (SELECT NULL::integer AS ordinal, NULL::text AS hash WHERE false) passage ON true`;
  }

  const dimensions = sql.raw(String(embedding.dimensions));
  const queryVector = sql`${toVectorLiteral(embedding.vector)}::vector(${dimensions})`;

  return sql`LEFT JOIN LATERAL (
    WITH current_segments AS MATERIALIZED (
      SELECT e.split_ordinal, e.source_hash, e.vector
      FROM brain_embeddings e
      WHERE page_hit.matched_by @> ARRAY['vector']::text[]
        AND e.item_id=page_hit.id AND e.content_hash=page_hit.content_hash
        AND e.embedding_model=${embedding.model}
        AND e.embedding_dimensions=${embedding.dimensions}
    )
    SELECT split_ordinal AS ordinal, source_hash AS hash
    FROM current_segments
    ORDER BY (vector::vector(${dimensions})) <=> ${queryVector}, split_ordinal
    LIMIT 1
  ) passage ON true`;
}

const vectorPassageWitness = z.object({
  passage_ordinal: z.number().int().nonnegative(),
  passage_hash: z.string().regex(/^[0-9a-f]{64}$/),
});

function readSemanticPassage(
  record: KnowledgeRecordDto,
  row: Record<string, unknown>,
): KnowledgeSearchSummaryDto["semanticPassage"] {
  const witness = vectorPassageWitness.safeParse(row);
  const ordinal = witness.success ? witness.data.passage_ordinal : undefined;
  const text =
    ordinal === undefined || record.assertionTruncated
      ? undefined
      : splitForEmbedding(record.assertion)[ordinal];

  if (
    witness.success &&
    text &&
    Buffer.from(text, "utf8").toString("utf8") === text &&
    sha256(text) === witness.data.passage_hash
  ) {
    return { ordinal: witness.data.passage_ordinal, text };
  }

  log.debug(
    { recordId: record.id, revision: record.revision, ordinal },
    "[FIX:KW-09] embedding passage could not be verified against the authorized revision",
  );

  return undefined;
}

function summarizeKnowledge(
  record: KnowledgeRecordDto,
  query: string,
  position: number,
  row: Record<string, unknown>,
): KnowledgeSearchSummaryDto {
  const assertionPreview = truncateUtf16(record.assertion, 1000);
  const baseSummary = knowledgeSummarySchema.parse({
    id: record.id,
    owner: record.owner,
    revision: record.revision,
    title: record.title,
    path: record.path,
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
  const matchedBy =
    row.matched_by == null ? undefined : searchLegs.parse(row.matched_by);
  const semanticPassage = matchedBy?.includes("vector")
    ? readSemanticPassage(record, row)
    : undefined;
  const snippet =
    query.trim().length > 0 && (!semanticPassage || matchedBy?.length !== 1)
      ? buildSafeHighlightSnippet(record.assertion, query, 240)
      : [];

  return {
    ...baseSummary,
    position,
    ...(matchedBy && { matchedBy }),
    ...(semanticPassage && { semanticPassage }),
    ...(snippet.length > 0 ? { snippet } : {}),
  };
}

const searchLegs = z.array(z.enum(["vector", "fts", "trigram"]));
const rankedHead = z.object({
  id: z.string(),
  current_revision: z.number().int().positive(),
  content_hash: z.string(),
});
const movedHead = new MaisterError(
  "CONFLICT",
  "Knowledge changed during search. Retry to see the current revisions.",
  {
    details: { reason: "search_head_changed" },
  },
);

async function lockRankedHeads(
  tx: KnowledgeTransaction,
  rows: readonly Record<string, unknown>[],
): Promise<void> {
  const heads = rows.map((row) => rankedHead.parse(row));

  if (heads.length === 0) return;
  const ids = sql.join(
    heads.map(({ id }) => sql`${id}`),
    sql`,`,
  );
  const current = z.array(rankedHead).parse(
    (
      await tx.execute(sql`
    SELECT id,current_revision,content_hash FROM brain_items WHERE id IN (${ids}) ORDER BY id FOR SHARE
  `)
    ).rows,
  );
  const byId = new Map(current.map((row) => [row.id, row]));

  if (
    heads.some((head) => {
      const locked = byId.get(head.id);

      return (
        locked?.current_revision !== head.current_revision ||
        locked.content_hash !== head.content_hash
      );
    })
  )
    throw movedHead;
}

async function stableHeadTransaction<T>(
  db: KnowledgeDatabase,
  read: (tx: KnowledgeTransaction) => Promise<T>,
): Promise<T> {
  try {
    return await db.transaction(read);
  } catch (error) {
    if (error !== movedHead) throw error;

    return db.transaction(read);
  }
}

/** SQL filters source closure before LIMIT; only disclosed rows become signed page anchors. */
export async function searchKnowledge(
  db: KnowledgeDatabase,
  principal: KnowledgePrincipal,
  input: KnowledgeSearch,
  spaceRead?: SpaceKnowledgeRead,
): Promise<KnowledgePage> {
  const { page } = await readKnowledgeSearchPage(db, principal, input, {
    kind: "disclosed",
    spaceRead,
  });

  return page;
}

type KnowledgeSearchResult = Readonly<{
  page: KnowledgePage;
  scoresById: ReadonlyMap<string, number>;
  restrictionsById: ReadonlyMap<
    string,
    ReturnType<typeof restrictionsForKnowledgeAccess>
  >;
}>;

type AmbientSearchOptions = Readonly<{
  embedding: EmbedQueryFallbackResult | null;
  statementTimeoutMs: number;
}>;

/** Ambient callers capture only facts selected for the delivered prompt. */
export function findAmbientKnowledgeCandidates(
  db: KnowledgeDatabase,
  principal: Extract<KnowledgePrincipal, { kind: "user" | "execution" }>,
  input: KnowledgeSearch,
  options?: AmbientSearchOptions,
): Promise<KnowledgeSearchResult> {
  return readKnowledgeSearchPage(db, principal, input, {
    kind: "candidates",
    options,
  });
}

async function readKnowledgeSearchPage(
  db: KnowledgeDatabase,
  principal: KnowledgePrincipal,
  input: KnowledgeSearch,
  delivery:
    | { kind: "disclosed"; spaceRead?: SpaceKnowledgeRead }
    | { kind: "candidates"; options?: AmbientSearchOptions },
): Promise<KnowledgeSearchResult> {
  const spaceRead =
    delivery.kind === "disclosed" ? delivery.spaceRead : undefined;
  const options = delivery.kind === "candidates" ? delivery.options : undefined;
  const startedAt = Date.now();
  const parsed = knowledgeSearchSchema.safeParse(input);

  if (!parsed.success)
    throw new MaisterError("CONFIG", "Invalid structured knowledge search");
  const { cursor: rawCursor, ...filters } = parsed.data;
  const hasQuery = filters.q.trim().length > 0;

  // Run embedding HTTP call outside the DB transaction so locks are never held across network IO.
  const embedResult = options
    ? options.embedding
    : await embedKnowledgeQuery(db, filters.q);

  try {
    return await stableHeadTransaction(db, async (tx) => {
      await tx.execute(
        sql`SELECT set_config('statement_timeout', ${String(options?.statementTimeoutMs ?? 10000)}, true)`,
      );
      await tx.execute(sql`SET LOCAL lock_timeout='5s'`);
      const selected = spaceRead
        ? await lockSpaceKnowledgeRead(tx, spaceRead)
        : null;
      const allowCompany = spaceRead
        ? await isSpaceCompanyKnowledgeEnabled(tx, spaceRead.turnId)
        : false;

      const retrievalMode = await resolveRetrievalMode(tx, embedResult);

      if (selected) {
        if (
          filters.owner &&
          (filters.owner.kind === "project"
            ? !selected.includes(filters.owner.projectId)
            : !allowCompany)
        )
          throw unavailableKnowledgeReference();

        if (selected.length === 0 && !allowCompany) {
          return {
            page: { items: [], nextCursor: null, retrievalMode },
            scoresById: new Map<string, number>(),
            restrictionsById: new Map(),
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
        ? contentDigest({
            nativeScope,
            turnId: spaceRead.turnId,
            selected,
            allowCompany,
          })
        : nativeScope;

      const workspaceScope = selected
        ? { projects: selected, company: allowCompany }
        : undefined;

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
          searchSelection(parsed.data, workspaceScope),
          workspaceScope,
        );
        const after =
          cursor === null
            ? sql`true`
            : sql`(i.created_at,i.id)<(${cursor.at}::timestamptz,${cursor.id})`;

        rows = (
          await tx.execute(
            sql`${policy} SELECT i.id,i.current_revision,i.content_hash,to_char(i.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at FROM knowledge_readable_records i WHERE i.created_at<=${upper}::timestamptz AND ${after} ORDER BY i.created_at DESC,i.id DESC LIMIT ${filters.limit + 1}`,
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

        const ranking = rankedKnowledgeCte(
          identity,
          sql`${searchSelection(parsed.data, workspaceScope)} AND i.created_at<=${upper}::timestamptz`,
          parsed.data,
          embedResult,
          workspaceScope,
        );

        activeLegs = ranking.activeLegs;
        const after =
          rankedCursor === null
            ? sql`true`
            : sql`(s.score_scaled, s.created_at, s.id) < (${rankedCursor.scoreScaled}::bigint, ${rankedCursor.at}::timestamptz, ${rankedCursor.id})`;

        rows = (
          await tx.execute(sql`
          ${ranking.cte}, page_items AS (
            SELECT s.id,s.current_revision,s.content_hash,s.matched_by,s.at,s.score_scaled,s.created_at
            FROM scored s WHERE ${after}
            ORDER BY s.score_scaled DESC, s.created_at DESC, s.id DESC
            LIMIT ${filters.limit + 1}
          )
          SELECT page_hit.id,page_hit.current_revision,page_hit.content_hash,page_hit.matched_by,page_hit.at,
            page_hit.score_scaled::text AS score_scaled,passage.ordinal AS passage_ordinal,passage.hash AS passage_hash
          FROM page_items page_hit
          ${vectorPassageJoin(embedResult)}
          ORDER BY page_hit.score_scaled DESC,page_hit.created_at DESC,page_hit.id DESC
        `)
        ).rows;
      }

      await lockRankedHeads(tx, rows.slice(0, filters.limit));
      const items: KnowledgeSearchSummaryDto[] = [];
      const scoresById = new Map<string, number>();
      const restrictionsById = new Map<
        string,
        ReturnType<typeof restrictionsForKnowledgeAccess>
      >();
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
          revision: Number(row.current_revision),
        });
        const { record } = result;
        const summary = summarizeKnowledge(record, filters.q, index + 1, row);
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
        const restrictions = restrictionsForKnowledgeAccess(result.access);

        restrictionsById.set(summary.id, restrictions);
        if (spaceRead) disclosed.push({ ...summary, restrictions });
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

      if (delivery.kind === "disclosed") {
        await recordKnowledgeDisclosure(
          tx,
          consumer,
          restrictionsForKnowledgeAccess(access),
        );
        await retainKnowledgeNavigation(
          tx,
          consumer,
          "search",
          { query: filters.q, tags: filters.tags, retrievalMode },
          items.map(({ id, revision, position, matchedBy, title }) => ({
            kind: "knowledge",
            id,
            revision,
            position,
            matchedBy,
            label: title,
          })),
        );
      }
      if (spaceRead && selected)
        await recordSpaceKnowledgeRead(tx, spaceRead, selected, disclosed, {
          allowCompanyKnowledge: allowCompany,
        });
      log.debug(
        {
          ownerKind: filters.owner?.kind ?? "all",
          delivery: delivery.kind,
          hasQuery,
          limit: filters.limit,
          retrievalMode,
          count: items.length,
          semanticPassageCount: items.filter((item) => item.semanticPassage)
            .length,
          hasContinuation: nextCursor !== null,
          durationMs: Date.now() - startedAt,
        },
        "[KnowledgeSearch.search] structured knowledge searched",
      );

      return {
        page: {
          items,
          nextCursor,
          retrievalMode,
        },
        scoresById,
        restrictionsById,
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
    return await stableHeadTransaction(db, async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout='10s'`);
      await tx.execute(sql`SET LOCAL lock_timeout='5s'`);
      const consumer = await lockKnowledgeReadConsumer(tx, principal);
      const identity = await resolveKnowledgePrincipal(
        tx,
        principal,
        "knowledge:read",
      );
      const retrievalMode = await resolveRetrievalMode(tx, embedResult);
      const selection = sql`${searchSelection(parsed.data)} AND i.created_at <= transaction_timestamp()`;
      const cte = embedResult
        ? rankedKnowledgeCte(identity, selection, parsed.data, embedResult).cte
        : sql`${knowledgeReadPolicyCte(identity, selection)}, scored AS (
            SELECT id,created_at,current_revision,content_hash,NULL::text[] AS matched_by,0::bigint AS score_scaled FROM knowledge_readable_records
          )`;
      const rows = (
        await tx.execute(sql`
        ${cte},
        page_count AS (
          SELECT count(*)::int AS total,
                 greatest(1, ceil(count(*)::numeric / ${filters.limit})::int) AS pages
          FROM scored
        )
        SELECT p.total,p.pages,least(p.pages, ${safeRequestedPage}::numeric) AS page,
          page_hit.id,page_hit.current_revision,page_hit.content_hash,page_hit.matched_by,
          passage.ordinal AS passage_ordinal,passage.hash AS passage_hash
        FROM page_count p
        LEFT JOIN LATERAL (
          SELECT s.id,s.created_at,s.current_revision,s.content_hash,s.matched_by,s.score_scaled FROM scored s
          ORDER BY s.score_scaled DESC,s.created_at DESC,s.id DESC
          LIMIT ${filters.limit} OFFSET ((least(p.pages, ${safeRequestedPage}::numeric) - 1) * ${filters.limit})
        ) page_hit ON true
        ${vectorPassageJoin(embedResult)}
        ORDER BY page_hit.score_scaled DESC,page_hit.created_at DESC,page_hit.id DESC
      `)
      ).rows;
      const total = Number(rows[0]!.total);
      const pageCount = Number(rows[0]!.pages);
      const page = Number(rows[0]!.page);
      const items: KnowledgeSearchSummaryDto[] = [];

      await lockRankedHeads(
        tx,
        rows.filter((row) => row.id !== null),
      );
      let access: KnowledgeAccessWalk = { visited: [], remaining: 256 };

      for (const row of rows) {
        if (row.id === null) continue;
        const result = await readKnowledgeRecord(tx, principal, {
          recordId: String(row.id),
          revision: Number(row.current_revision),
        });
        const summary = summarizeKnowledge(
          result.record,
          filters.q,
          (page - 1) * filters.limit + items.length + 1,
          row,
        );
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
          semanticPassageCount: items.filter((item) => item.semanticPassage)
            .length,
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
