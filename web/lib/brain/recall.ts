import "server-only";

import type { BrainItemKind, BrainSnapshotReturnedItem } from "./schema";

import { randomUUID } from "node:crypto";

import { sql, type SQL } from "drizzle-orm";
import pino from "pino";

import { sha256 } from "./codec";
import { assertBrainSchemaApplied, assertProjectBrainEnabled } from "./guard";
import { tryEmbedQueryWithFallback, type RetrievalMode } from "./hybrid-search";
import {
  getBrainEmbeddingClient,
  type OpenAiCompatibleClient,
} from "./openai-compatible";
import { BRAIN_POLICY } from "./policy";
import {
  resolveRecallRanker,
  type RankedBrainItem,
  type RecallRanker,
} from "./recall-ranker";

import { truncateUtf16 } from "@/lib/utf8";
import { getDb } from "@/lib/db/client";

const log = pino({
  name: "brain:recall",
  level: process.env.LOG_LEVEL ?? "info",
});

// Project Brain (ADR-122 / ADR-236) recall orchestration: attempt query
// embedding with transparent lexical-only fallback, then hand query + optional
// embedding to RecallRanker (NO LLM at read — E-6).

type RecallDb = {
  execute(query: SQL): Promise<{ rows: Array<Record<string, unknown>> }>;
};

export interface RecallOptions {
  limit?: number;
  kinds?: BrainItemKind[];
  minConfidence?: number;
  sourceClass?: "owned";
  db?: RecallDb;
  client?: OpenAiCompatibleClient;
  ranker?: RecallRanker;
  // Precomputed query embedding — lets the ambient path memoize per runner and
  // avoid re-embedding on every node attempt (T4.3).
  queryEmbedding?: number[];
}

export async function recall(
  projectId: string,
  queryText: string,
  opts: RecallOptions = {},
): Promise<RankedBrainItem[]> {
  const startedAt = Date.now();
  const db = opts.db ?? (getDb() as unknown as RecallDb);

  await assertBrainSchemaApplied(db);

  // Enablement belt INSIDE the service (F1 recurrence-proof): every future
  // caller inherits the kill switch, and it runs before the paid embed call.
  await assertProjectBrainEnabled(db, projectId);

  const ranker = resolveRecallRanker(opts.ranker);
  const limit = opts.limit ?? BRAIN_POLICY.ambientK;

  let queryEmbedding: number[] | null = null;
  let model: string | null = null;
  let dimensions: number | null = null;
  let retrievalMode: RetrievalMode = "lexical-only";

  if (opts.queryEmbedding && opts.client) {
    queryEmbedding = opts.queryEmbedding;
    model = opts.client.model;
    dimensions = opts.client.dimensions;
    retrievalMode = "hybrid";
  } else {
    const embedResult = await tryEmbedQueryWithFallback(queryText, {
      circuitBreakerKey: opts.client
        ? `brain-recall:${opts.client.version}`
        : "brain-recall",
      getClient: async () =>
        opts.client ??
        (await getBrainEmbeddingClient(
          db as unknown as Parameters<typeof getBrainEmbeddingClient>[0],
        )),
    });

    if (embedResult.mode === "hybrid") {
      queryEmbedding = embedResult.vector;
      model = embedResult.model;
      dimensions = embedResult.dimensions;
      retrievalMode = "hybrid";
    }
  }

  const hits = await ranker.rank(db, {
    projectId,
    queryText,
    queryEmbedding,
    model,
    dimensions,
    limit,
    kinds: opts.kinds,
    minConfidence: opts.minConfidence,
    sourceClass: opts.sourceClass,
  });

  log.debug(
    {
      ownerKind: "project",
      hasQuery: queryText.trim().length > 0,
      limit,
      retrievalMode,
      hitCount: hits.length,
      durationMs: Date.now() - startedAt,
    },
    "[BrainRecall.recall] completed",
  );

  return hits;
}

export function queryHash(query: string): string {
  return sha256(query);
}

/** Preserve the excerpt that was returned by the explicit tool lookup. */
export function captureRecallResult(
  hit: RankedBrainItem,
): BrainSnapshotReturnedItem {
  if (hit.tier === "owned")
    return {
      tier: "owned",
      itemId: hit.itemId,
      score: hit.score,
      captured: {
        revision: hit.revision,
        title: hit.title,
        excerpt: truncateUtf16(hit.content, 600),
      },
    };

  return {
    tier: "indexed",
    chunkId: hit.chunkId,
    score: hit.score,
    pointer: hit.pointer,
    captured: { title: hit.title, excerpt: truncateUtf16(hit.preview, 600) },
  };
}

export interface SnapshotInput {
  projectId: string;
  runId?: string | null;
  nodeAttemptId?: string | null;
  actorType: "user" | "agent" | "system";
  actorId: string;
  trigger: "ambient" | "explicit";
  surface?: "flow" | "agent" | "explicit";
  query: string;
  embeddingModel?: string | null;
  retrievalMode?: RetrievalMode;
  returnedItems: BrainSnapshotReturnedItem[];
  rankerVersion: string;
}

// Every run/node that consumes Brain context records a snapshot (E-12).
export async function writeBrainSnapshot(
  db: RecallDb,
  s: SnapshotInput,
): Promise<void> {
  const embeddingModel = s.embeddingModel ?? null;
  const retrievalMode: RetrievalMode =
    s.retrievalMode ?? (embeddingModel !== null ? "hybrid" : "lexical-only");
  const surface =
    s.surface ?? (s.trigger === "ambient" && s.runId ? "flow" : "explicit");

  await db.execute(sql`
    INSERT INTO brain_snapshots
      (id, project_id, run_id, node_attempt_id, actor_type, actor_id, trigger,
       surface, query, query_hash, embedding_model, retrieval_mode, returned_items, ranker_version)
    VALUES
      (${randomUUID()}, ${s.projectId}, ${s.runId ?? null}, ${s.nodeAttemptId ?? null},
       ${s.actorType}, ${s.actorId}, ${s.trigger},
       ${surface}, ${s.query}, ${queryHash(s.query)},
       ${retrievalMode === "hybrid" ? embeddingModel : null}, ${retrievalMode},
       ${JSON.stringify(s.returnedItems)}::jsonb, ${s.rankerVersion})
  `);
}
