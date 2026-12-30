import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { PrepareVaultAccess } from "./store";

import { sql } from "drizzle-orm";
import pino from "pino";

import {
  currentMemoryEmbeddingProfile,
  memoryVectorLiteral,
  resolveOptionalMemoryEmbeddingProfile,
} from "./embedding-profile";
import {
  memoryIndexGeneration,
  memoryIndexScope,
  pageIndexItems,
  visibleMemoryHeads,
} from "./index-queries";
import { lockVault } from "./store";

import {
  buildFtsMatchPredicateSql,
  buildFtsRankSql,
  buildMultilingualTsQuerySql,
  buildSafeHighlightSnippet,
  buildTrigramPredicateSql,
  buildTrigramRankSql,
  fuseRrfRankings,
  MAX_VECTOR_COSINE_DISTANCE,
  normalizeSearchQuery,
  tryEmbedQueryWithFallback,
  type HybridLegName,
  type RetrievalMode,
  type RrfLegCandidate,
  type RrfLegInput,
} from "@/lib/brain/hybrid-search";
import { MaisterError } from "@/lib/errors";

const log = pino({
  name: "agent-memory-search",
  level: process.env.LOG_LEVEL ?? "info",
});

export type MemorySearch = Readonly<{
  q: string;
  tag?: string;
  mode?: "hybrid" | "lexical" | "vector";
  limit: number;
  cursor?: string;
}>;

type SearchRow = {
  note_id: string;
  revision_id: string;
  path: string;
  score: number;
};

type MemoryProfile = Awaited<ReturnType<typeof currentMemoryEmbeddingProfile>>;

function formatMemorySnippet(content: string, queryText: string): string {
  const trimmed = queryText.trim();
  const text =
    trimmed.length > 0
      ? buildSafeHighlightSnippet(content, trimmed, 240)
          .map((seg) => seg.text)
          .join("")
      : content.slice(0, 240);

  return text.toWellFormed().slice(0, 512).toWellFormed();
}

export async function searchMemory(
  db: Db,
  request: MemorySearch,
  prepare: PrepareVaultAccess,
) {
  const started = performance.now();
  const mode = request.mode ?? "hybrid";
  const hasQuery = request.q.trim().length > 0;

  let strictProfile: MemoryProfile | null = null;
  let strictVectorLiteral: string | null = null;
  let hybridProfile: MemoryProfile | null = null;
  let hybridVectorLiteral: string | null = null;
  let retrievalMode: RetrievalMode = "lexical-only";

  if (mode === "vector") {
    strictProfile = await db.transaction(async (tx) => {
      await prepare(tx);

      return currentMemoryEmbeddingProfile(tx);
    });
    const embedding = (await strictProfile.client.embed([request.q]))[0];

    if (!embedding) {
      throw new MaisterError(
        "EMBEDDING_UNAVAILABLE",
        "Provider returned no query vector",
      );
    }
    strictVectorLiteral = memoryVectorLiteral(embedding);
    retrievalMode = "hybrid";
  } else if (mode === "hybrid" && hasQuery) {
    const resolved = await db.transaction(async (tx) => {
      await prepare(tx);

      return resolveOptionalMemoryEmbeddingProfile(tx);
    });

    if (resolved) {
      const embedResult = await tryEmbedQueryWithFallback(request.q, {
        circuitBreakerKey: "agent-memory-search",
        getClient: async () => resolved.client,
      });

      if (embedResult.mode === "hybrid") {
        try {
          hybridVectorLiteral = memoryVectorLiteral(embedResult.vector);
          hybridProfile = resolved;
          retrievalMode = "hybrid";
        } catch {
          hybridProfile = null;
          hybridVectorLiteral = null;
          retrievalMode = "lexical-only";
        }
      }
    }
  }

  const filtered = await db.transaction(async (tx) => {
    const access = await prepare(tx);
    const vault = access.lock==="share" && mode==="lexical"
      ? {id:access.vaultId}
      : await lockVault(tx, access.vaultId);
    const visible = await visibleMemoryHeads(tx, access);

    if (visible.length === 0) return { hits: [], nextCursor: null };

    let activeProfile: MemoryProfile | null = null;
    let activeVecLiteral: string | null = null;

    if (strictProfile && strictVectorLiteral) {
      const liveProfile = await currentMemoryEmbeddingProfile(tx);

      if (liveProfile.generation !== strictProfile.generation) {
        throw new MaisterError(
          "CONFLICT",
          "Memory embedding configuration changed while searching",
        );
      }
      activeProfile = liveProfile;
      activeVecLiteral = strictVectorLiteral;
    } else if (hybridProfile && hybridVectorLiteral) {
      const liveProfile = await resolveOptionalMemoryEmbeddingProfile(tx);

      if (liveProfile && liveProfile.generation === hybridProfile.generation) {
        activeProfile = liveProfile;
        activeVecLiteral = hybridVectorLiteral;
      } else {
        retrievalMode = "lexical-only";
      }
    }

    const visibleList = sql.join(
      visible.map(({ id }) => sql`${id}`),
      sql`,`,
    );
    const baseWhere = sql`
      projection.vault_id = ${vault.id}
      AND projection.revision_id IN (${visibleList})
      ${request.tag === undefined ? sql`` : sql`AND projection.tags ? ${request.tag}`}
    `;

    let rows: SearchRow[] = [];

    if (!hasQuery) {
      const result = await tx.execute<{
        note_id: string;
        revision_id: string;
        path: string;
      }>(sql`
        SELECT projection.note_id, projection.revision_id, projection.path
        FROM agent_memory_note_index projection
        JOIN agent_memory_revision_payloads payload USING (vault_id, note_id, revision_id)
        WHERE ${baseWhere}
        ORDER BY projection.path COLLATE "C", projection.revision_id
      `);

      rows = result.rows.map((r) => ({
        note_id: r.note_id,
        revision_id: r.revision_id,
        path: r.path,
        score: 0,
      }));
    } else {
      const normalized = normalizeSearchQuery(request.q);
      const tsQuery = buildMultilingualTsQuerySql(normalized);

      if (activeProfile || !normalized.isEmpty) {
        const rowMap = new Map<
          string,
          {
            note_id: string;
            revision_id: string;
            path: string;
          }
        >();
        const legs: RrfLegInput[] = [];
        const activeLegs: HybridLegName[] = [];

        if (activeProfile && activeVecLiteral) {
          activeLegs.push("vector");
          const nRaw = sql.raw(String(activeProfile.dimensions));
          const modelLit = sql.raw(
            `'${activeProfile.model.replace(/'/g, "''")}'`,
          );
          const vecRows = await tx.execute<{
            note_id: string;
            revision_id: string;
            path: string;
            leg_score: number;
          }>(sql`
            SELECT projection.note_id, projection.revision_id, projection.path,
                   (1.0 - ((cache.vector::vector(${nRaw})) <=> ${activeVecLiteral}::vector(${nRaw})))::float8 AS leg_score
            FROM agent_memory_note_index projection
            JOIN agent_memory_revision_payloads payload USING (vault_id, note_id, revision_id)
            JOIN agent_memory_embeddings cache
              ON (cache.vault_id, cache.note_id, cache.revision_id) = (projection.vault_id, projection.note_id, projection.revision_id)
            WHERE ${baseWhere}
              AND cache.model = ${modelLit}
              AND cache.dimensions = ${nRaw}
              AND cache.generation = ${activeProfile.generation}
              AND cache.state = 'ready'
              ${
                mode === "hybrid"
                  ? sql`AND (cache.vector::vector(${nRaw})) <=> ${activeVecLiteral}::vector(${nRaw}) <= ${MAX_VECTOR_COSINE_DISTANCE}`
                  : sql``
              }
            ORDER BY (cache.vector::vector(${nRaw})) <=> ${activeVecLiteral}::vector(${nRaw}) ASC,
                     projection.path COLLATE "C", projection.revision_id
          `);

          const items: RrfLegCandidate[] = vecRows.rows.map((r) => {
            rowMap.set(r.revision_id, r);

            return {
              id: r.revision_id,
              createdAt: 0,
              legScore: Number(r.leg_score),
            };
          });

          legs.push({ leg: "vector", items });
        }

        if (tsQuery !== null) {
          activeLegs.push("fts");
          const tsvExpr = sql`public.maister_build_multilingual_tsv(projection.path, projection.body_snippet, '', '')`;
          const ftsRows = await tx.execute<{
            note_id: string;
            revision_id: string;
            path: string;
            leg_score: number;
          }>(sql`
            SELECT projection.note_id, projection.revision_id, projection.path,
                   (greatest(${buildFtsRankSql(tsvExpr, tsQuery)}, ${buildFtsRankSql(sql`projection.document`, tsQuery)}))::float8 AS leg_score
            FROM agent_memory_note_index projection
            JOIN agent_memory_revision_payloads payload USING (vault_id, note_id, revision_id)
            WHERE ${baseWhere}
              AND (${buildFtsMatchPredicateSql(tsvExpr, tsQuery)} OR ${buildFtsMatchPredicateSql(sql`projection.document`, tsQuery)})
            ORDER BY leg_score DESC, projection.path COLLATE "C", projection.revision_id
          `);

          const items: RrfLegCandidate[] = ftsRows.rows.map((r) => {
            if (!rowMap.has(r.revision_id)) rowMap.set(r.revision_id, r);

            return {
              id: r.revision_id,
              createdAt: 0,
              legScore: Number(r.leg_score),
            };
          });

          legs.push({ leg: "fts", items });
        }

        if (!normalized.isEmpty) {
          activeLegs.push("trigram");
          const trgmCols = [
            sql`projection.path`,
            sql`left(projection.body_snippet, 4000)`,
          ];
          const trgmRows = await tx.execute<{
            note_id: string;
            revision_id: string;
            path: string;
            leg_score: number;
          }>(sql`
            SELECT projection.note_id, projection.revision_id, projection.path,
                   (${buildTrigramRankSql(trgmCols, normalized.trigramQuery)})::float8 AS leg_score
            FROM agent_memory_note_index projection
            JOIN agent_memory_revision_payloads payload USING (vault_id, note_id, revision_id)
            WHERE ${baseWhere}
              AND ${buildTrigramPredicateSql(trgmCols, normalized.trigramQuery)}
            ORDER BY leg_score DESC, projection.path COLLATE "C", projection.revision_id
          `);

          const items: RrfLegCandidate[] = trgmRows.rows.map((r) => {
            if (!rowMap.has(r.revision_id)) rowMap.set(r.revision_id, r);

            return {
              id: r.revision_id,
              createdAt: 0,
              legScore: Number(r.leg_score),
            };
          });

          legs.push({ leg: "trigram", items });
        }

        const fused = fuseRrfRankings(legs, { activeLegs });

        rows = fused
          .map((hit) => {
            const r = rowMap.get(hit.id)!;

            return {
              note_id: r.note_id,
              revision_id: r.revision_id,
              path: r.path,
              score: hit.score,
              scoreScaled: hit.scoreScaled,
            };
          })
          .sort((a, b) => {
            if (a.scoreScaled !== b.scoreScaled) {
              return b.scoreScaled > a.scoreScaled ? 1 : -1;
            }
            if (a.path !== b.path) {
              return a.path < b.path ? -1 : 1;
            }

            return a.revision_id < b.revision_id
              ? -1
              : a.revision_id > b.revision_id
                ? 1
                : 0;
          })
          .map(({ scoreScaled: _unused, ...rest }) => rest);
      }
    }

    const scope = memoryIndexScope(
      access.principalKey,
      vault.id,
      "search",
      request.q,
      request.tag,
      mode,
      request.limit,
    );
    const generation = memoryIndexGeneration([
      activeProfile?.generation,
      ...rows.map(({ revision_id, score }) => [revision_id, score]),
    ]);
    const page = pageIndexItems(rows, request, scope, generation);
    const delivered = new Set(page.items.map(({ revision_id }) => revision_id));

    const contents = new Map<string, string>();
    if (delivered.size) {
      const payloads = await tx.execute<{
        revision_id: string;
        content: string;
      }>(sql`
        SELECT revision_id, content FROM agent_memory_revision_payloads
        WHERE vault_id = ${vault.id} AND revision_id IN (${sql.join(
          [...delivered].map((id) => sql`${id}`),
          sql`, `,
        )})
      `);
      for (const row of payloads.rows)
        contents.set(row.revision_id, row.content);
    }
    await access.capture(
      tx,
      visible.filter(({ id }) => delivered.has(id)),
    );

    return {
      hits: page.items.map((row) => ({
        noteId: row.note_id,
        revisionId: row.revision_id,
        path: row.path,
        score: row.score,
        snippet: formatMemorySnippet(contents.get(row.revision_id)!, request.q),
      })),
      nextCursor: page.nextCursor,
    };
  });

  log.debug(
    {
      mode,
      retrievalMode,
      hasQuery,
      limit: request.limit,
      hits: filtered.hits.length,
      elapsedMs: performance.now() - started,
    },
    "[AgentVaultSearch.search] memory search completed",
  );

  return filtered;
}
