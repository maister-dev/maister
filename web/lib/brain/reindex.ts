import "server-only";

import type { Owner } from "@/lib/company/types";

import { randomUUID } from "node:crypto";

import { sql, type SQL } from "drizzle-orm";
import pino from "pino";

import { splitForEmbedding } from "./chunk";
import { reconcileBrainIndexJobs } from "./settings";
import { sha256, toVectorLiteral } from "./codec";
import { ensureEmbeddingIndex } from "./embedding-index";
import { processSourceIndexJob, type SourceIndexerDb } from "./indexer";
import { brainSchemaMissingWarnOnce, isBrainSchemaApplied } from "./guard";
import {
  getBrainEmbeddingClient,
  type OpenAiCompatibleClient,
} from "./openai-compatible";

import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";

// Project Brain (ADR-122, D4/E-2/E-8) reindex worker. A model OR dimension
// switch enqueues one brain_index_jobs row per Brain-enabled project (T5.1). This
// sweep-driven worker re-embeds each project's ACTIVE items into the new
// generation (the current platform embedding_model/dimensions), writing NEW
// brain_embeddings rows and NEVER mutating old ones — old-generation rows + their
// HNSW index stay intact so a rollback is free. Recall (T4.1) follows the active
// settings automatically; mid-reindex, un-re-embedded items are still covered by
// the lexical leg.
//
// Resumability (E-8): an item is "done for this generation" once it has an
// active-generation embedding row, so the worklist is `active items WITHOUT an
// active-generation embedding` — inherently idempotent and crash-safe (each
// item's segments are inserted in ONE transaction). resumable_cursor records the
// last processed item for progress/observability. Dimension change is a
// first-class path: ensureEmbeddingIndex already created the new expression index
// (T5.1); here it is called idempotently as a belt.

const log = pino({
  name: "brain:reindex",
  level: process.env.LOG_LEVEL ?? "info",
});

// Bound per-job work per tick so one huge project cannot starve the sweep; the
// job stays `running` and resumes next tick.
export const REINDEX_MAX_ITEMS_PER_JOB = 200;

export interface BrainReindexSummary {
  ran: boolean;
  jobsProcessed: number;
  jobsCompleted: number;
  itemsEmbedded: number;
  errors: string[];
}

export type KnowledgeOwner = Owner;

export type ReindexTx = {
  execute(query: SQL): Promise<{ rows: Array<Record<string, unknown>> }>;
};
export type ReindexDb = ReindexTx & {
  transaction<T>(fn: (tx: ReindexTx) => Promise<T>): Promise<T>;
};

type JobRow = {
  id: string;
  project_id: string | null;
  company_id: string | null;
  source_id: string | null;
  status: string;
  attempts: number;
};

export async function enqueueKnowledgeItemEmbedJob(
  db: ReindexDb,
  owner: KnowledgeOwner,
): Promise<void> {
  if (!(await isBrainSchemaApplied(db))) return;

  const result =
    owner.kind === "project"
      ? await db.execute(sql`
          INSERT INTO brain_index_jobs (id, project_id, company_id, source_id, reason, status)
          SELECT gen_random_uuid()::text, p.id, NULL, NULL, 'event', 'queued'
          FROM projects p
          WHERE p.id = ${owner.projectId}
            AND p.brain_enabled = true
            AND NOT EXISTS (
              SELECT 1 FROM brain_index_jobs j
              WHERE j.project_id = p.id
                AND j.source_id IS NULL
                AND j.status = 'queued'
            )
          RETURNING id
        `)
      : await db.execute(sql`
          INSERT INTO brain_index_jobs (id, project_id, company_id, source_id, reason, status)
          SELECT gen_random_uuid()::text, NULL, c.id, NULL, 'event', 'queued'
          FROM companies c
          WHERE c.id = ${owner.companyId}
            AND NOT EXISTS (
              SELECT 1 FROM brain_index_jobs j
              WHERE j.company_id = c.id
                AND j.source_id IS NULL
                AND j.status = 'queued'
            )
          RETURNING id
        `);

  log.debug(
    {
      ownerKind: owner.kind,
      enqueued: result.rows.length > 0,
      jobId: result.rows[0]?.id ?? null,
    },
    "[BrainReindex.enqueue] knowledge item embed job checked",
  );
}

// Re-embed one item's content into the active generation, all segments in ONE
// transaction. Deletes any stale-hash vectors for this (item, model, dims)
// generation before inserting fresh vectors; older generations stay intact.
async function reindexItem(
  db: ReindexDb,
  client: OpenAiCompatibleClient,
  item: { id: string; content: string; contentHash: string },
): Promise<boolean> {
  const content = item.content.trim();

  if (!content) return false;

  const contentHash = item.contentHash || sha256(content);
  const segments = splitForEmbedding(content);
  // Embed OUTSIDE the transaction (network) — the tx does DB work only.
  const vectors = await client.embed(segments);
  const n = client.dimensions;

  return db.transaction(async (tx) => {
    const current = await tx.execute(sql`
      SELECT id FROM brain_items
      WHERE id = ${item.id} AND content_hash = ${contentHash} AND status = 'active'
      FOR UPDATE
    `);

    if (current.rows.length === 0) return false;

    await tx.execute(sql`
      DELETE FROM brain_embeddings
      WHERE item_id = ${item.id}
        AND embedding_model = ${client.model}
        AND embedding_dimensions = ${n}
        AND content_hash <> ${contentHash}
    `);

    for (let i = 0; i < segments.length; i++) {
      await tx.execute(sql`
        INSERT INTO brain_embeddings
          (id, item_id, split_ordinal, vector, embedding_provider, embedding_model,
           embedding_dimensions, embedding_version, source_hash, content_hash)
        VALUES
          (${randomUUID()}, ${item.id}, ${i}, ${toVectorLiteral(vectors[i])}::vector,
           ${client.provider}, ${client.model}, ${n}, ${client.version},
           ${sha256(segments[i])}, ${contentHash})
        ON CONFLICT (item_id, split_ordinal, embedding_model, embedding_dimensions)
        DO NOTHING
      `);
    }

    return true;
  });
}

// Process one job: re-embed up to `maxItems` of its active items still missing an
// active-generation embedding with matching content_hash. Marks the job
// `completed` once none remain. Returns the number of items embedded this tick.
async function processJob(
  db: ReindexDb,
  client: OpenAiCompatibleClient,
  job: JobRow,
  maxItems: number,
): Promise<{ embedded: number; skipped: number }> {
  const claimed = await db.execute(sql`
    UPDATE brain_index_jobs SET status = 'running'
    WHERE id = ${job.id}
      AND status IN ('queued', 'running')
      AND (next_attempt_at IS NULL OR next_attempt_at <= now())
    RETURNING id
  `);

  if (claimed.rows.length === 0) return { embedded: 0, skipped: 0 };

  const ownerClause = job.company_id
    ? sql`i.company_id = ${job.company_id}`
    : sql`i.project_id = ${job.project_id}`;
  const model = client.model;
  const n = client.dimensions;
  let embedded = 0;
  let skipped = 0;
  let lastItemId: string | null = null;

  while (embedded < maxItems) {
    const cursorClause = lastItemId ? sql`AND i.id > ${lastItemId}` : sql``;
    const batch = await db.execute(sql`
      SELECT i.id AS id, i.content AS content, i.content_hash AS content_hash
      FROM brain_items i
      WHERE ${ownerClause}
        AND i.status = 'active'
        ${cursorClause}
        AND NOT EXISTS (
          SELECT 1 FROM brain_embeddings e
          WHERE e.item_id = i.id
            AND e.embedding_model = ${model}
            AND e.embedding_dimensions = ${n}
            AND e.content_hash = i.content_hash
        )
      ORDER BY i.id ASC
      LIMIT ${Math.min(maxItems - embedded, 50)}
    `);

    if (batch.rows.length === 0) {
      await db.execute(sql`
        UPDATE brain_index_jobs
        SET status = 'completed',
            next_attempt_at = NULL,
            last_error = NULL
        WHERE id = ${job.id}
      `);

      return { embedded, skipped };
    }

    for (const row of batch.rows) {
      const item = {
        id: String(row.id),
        content: String(row.content),
        contentHash: String(row.content_hash),
      };

      lastItemId = item.id;

      try {
        const didEmbed = await reindexItem(db, client, item);

        if (!didEmbed) {
          skipped += 1;
          continue;
        }
      } catch (err) {
        if (isMaisterError(err) && err.code === "CONFIG") {
          await db.execute(sql`
            UPDATE brain_index_jobs
            SET status = 'failed',
                next_attempt_at = NULL,
                last_error = ${JSON.stringify({
                  code: err.code,
                  message: err.message,
                  itemId: item.id,
                })}::jsonb,
                resumable_cursor = ${JSON.stringify({
                  lastItemId: item.id,
                  error: err.message,
                })}::jsonb
            WHERE id = ${job.id}
          `);
          log.error(
            { jobId: job.id, itemId: item.id, code: err.code },
            "[BrainReindex.runSweep] brain reindex job failed on a non-retryable item",
          );

          return { embedded, skipped };
        }

        throw err;
      }

      embedded += 1;
      await db.execute(sql`
        UPDATE brain_index_jobs
        SET progress = progress + 1,
            resumable_cursor = ${JSON.stringify({ lastItemId: item.id })}::jsonb
        WHERE id = ${job.id}
      `);

      if (embedded >= maxItems) break;
    }
  }

  return { embedded, skipped };
}

export async function runBrainReindexSweep(
  opts: {
    db?: ReindexDb;
    client?: OpenAiCompatibleClient;
    maxItemsPerJob?: number;
  } = {},
): Promise<BrainReindexSummary> {
  const db = opts.db ?? (getDb() as unknown as ReindexDb);
  const maxItems = opts.maxItemsPerJob ?? REINDEX_MAX_ITEMS_PER_JOB;
  const errors: string[] = [];

  if (!(await isBrainSchemaApplied(db))) {
    if (brainSchemaMissingWarnOnce()) {
      log.warn(
        "brain lineage not applied — decay/reindex sweeps are no-ops until `pnpm db:migrate:brain` runs",
      );
    }

    return {
      ran: false,
      jobsProcessed: 0,
      jobsCompleted: 0,
      itemsEmbedded: 0,
      errors: [],
    };
  }

  await reconcileBrainIndexJobs(db, { reason: "event" });
  const jobsResult = await db.execute(sql`
    SELECT j.id, j.project_id, j.company_id, j.source_id, j.status, j.attempts
    FROM brain_index_jobs j
    LEFT JOIN projects p ON p.id = j.project_id
    WHERE j.status IN ('queued', 'running')
      AND (j.company_id IS NOT NULL OR p.brain_enabled = true)
      AND (j.next_attempt_at IS NULL OR j.next_attempt_at <= now())
    ORDER BY j.created_at ASC
  `);
  const jobs = jobsResult.rows as unknown as JobRow[];

  if (jobs.length === 0) {
    return {
      ran: true,
      jobsProcessed: 0,
      jobsCompleted: 0,
      itemsEmbedded: 0,
      errors: [],
    };
  }

  let client: OpenAiCompatibleClient | null = opts.client ?? null;

  if (!client) {
    try {
      client = await getBrainEmbeddingClient(
        db as unknown as Parameters<typeof getBrainEmbeddingClient>[0],
      );
    } catch (err) {
      if (isMaisterError(err) && err.code === "CONFIG") {
        client = null;
        log.info(
          "[BrainReindex.runSweep] embedding provider unconfigured — running source jobs in lexical-only mode",
        );
      } else {
        const message = err instanceof Error ? err.message : String(err);

        log.warn(
          { err: message },
          "[BrainReindex.runSweep] embedding client unavailable",
        );

        return {
          ran: true,
          jobsProcessed: 0,
          jobsCompleted: 0,
          itemsEmbedded: 0,
          errors: [message],
        };
      }
    }
  }

  const projectJobs = jobs.filter((j) => j.project_id !== null).length;
  const companyJobs = jobs.filter((j) => j.company_id !== null).length;

  log.debug(
    {
      projectJobs,
      companyJobs,
      mode: client ? "hybrid" : "lexical-only",
    },
    "[BrainReindex.runSweep] starting sweep",
  );

  if (client !== null) {
    try {
      await ensureEmbeddingIndex(db, client.model, client.dimensions);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  let jobsProcessed = 0;
  let jobsCompleted = 0;
  let itemsEmbedded = 0;

  for (const job of jobs) {
    const startedAt = Date.now();

    try {
      let embedded = 0;
      let skipped = 0;

      if (job.source_id !== null) {
        const sourceResult = await processSourceIndexJob(
          db as unknown as SourceIndexerDb,
          client,
          {
            id: job.id,
            project_id: job.project_id as string,
            source_id: job.source_id,
            status: job.status,
          },
        );

        embedded = sourceResult.chunksEmbedded;
      } else if (client === null) {
        log.debug(
          { jobId: job.id, ownerKind: job.company_id ? "company" : "project" },
          "[BrainReindex.runSweep] deferring item embedding job in lexical-only mode",
        );
        continue;
      } else {
        const itemResult = await processJob(db, client, job, maxItems);

        embedded = itemResult.embedded;
        skipped = itemResult.skipped;
      }

      itemsEmbedded += embedded;
      jobsProcessed += 1;

      const after = await db.execute(sql`
        SELECT status FROM brain_index_jobs WHERE id = ${job.id}
      `);

      if (String(after.rows[0]?.status) === "completed") jobsCompleted += 1;

      log.info(
        {
          jobId: job.id,
          ownerKind: job.company_id ? "company" : "project",
          embeddedCount: embedded,
          skippedCount: skipped,
          durationMs: Date.now() - startedAt,
        },
        "[BrainReindex.runSweep] job processed",
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = isMaisterError(err) ? err.code : "CRASH";
      const nextAttempts = job.attempts + 1;
      const backoffSeconds = Math.min(900, 15 * 2 ** Math.min(job.attempts, 6));
      const nextAttemptAt = new Date(
        Date.now() + backoffSeconds * 1000,
      ).toISOString();

      await db.execute(sql`
        UPDATE brain_index_jobs
        SET attempts = attempts + 1,
            next_attempt_at = now() + (${backoffSeconds} * INTERVAL '1 second'),
            last_error = ${JSON.stringify({ code, message })}::jsonb
        WHERE id = ${job.id}
      `);

      errors.push(`reindex job ${job.id} failed: ${message}`);
      log.warn(
        {
          jobId: job.id,
          attempts: nextAttempts,
          nextAttemptAt,
          code,
        },
        "[BrainReindex.runSweep] transient job failure, scheduled backoff",
      );
    }
  }

  return {
    ran: true,
    jobsProcessed,
    jobsCompleted,
    itemsEmbedded,
    errors,
  };
}
