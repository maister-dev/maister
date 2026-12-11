import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { personalMemoryDependenciesReadable } from "./dependencies";

import { toVectorLiteral } from "@/lib/brain/codec";
import { getBrainEmbeddingClient } from "@/lib/brain/openai-compatible";
import { getBrainSettings, isEmbeddingConfigured } from "@/lib/brain/settings";
import { contentDigest } from "@/lib/evaluations/digest";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { truncateUtf16 } from "@/lib/utf8";

const log = pino({
  name: "personal-memory-index",
  level: process.env.LOG_LEVEL ?? "info",
});
const modelRevision = "personal-memory-body-v1";
const claimSchema = z.object({
  user_id: z.string(),
  item_id: z.string(),
  revision: z.number().int().positive(),
  forget_generation: z.number().int().nonnegative(),
  body_hash: z.string().length(64),
  attempts: z.number().int().nonnegative(),
  content: z.string(),
});

export function personalEmbeddingGeneration(
  model: string,
  dimensions: number,
): string {
  return contentDigest({ model, dimensions, modelRevision });
}

/** Use the current owner and every relevant project in each provider and commit gate. */
function embeddingEligibility() {
  return sql`a.account_status='active' AND i.forgotten_at IS NULL
    AND ${personalMemoryDependenciesReadable(sql`i.source_refs`, sql`i.user_id`)}
    AND (i.valid_until IS NULL OR i.valid_until > now())
    AND NOT EXISTS (
      SELECT FROM unnest(i.source_project_ids || CASE WHEN i.project_id IS NULL
        THEN ARRAY[]::text[] ELSE ARRAY[i.project_id] END) ref(project_id)
      WHERE NOT EXISTS (
        SELECT FROM projects p WHERE p.id=ref.project_id AND p.archived_at IS NULL
          AND (a.role='admin' OR EXISTS(
            SELECT FROM project_members m WHERE m.project_id=p.id AND m.user_id=i.user_id
          ))
      )
    )`;
}

const currentPage = sql`
  FROM librarian_memory_items i
  JOIN librarian_memory_item_revisions r ON r.item_id=i.id AND r.revision=i.revision
  JOIN librarian_conversations c ON c.user_id=i.user_id
  JOIN users a ON a.id=i.user_id
`;
const currentHash = sql`encode(sha256(convert_to(r.content,'UTF8')),'hex')`;

export async function supportsPersonalMemoryEmbeddings(
  db: Db,
): Promise<boolean> {
  const { rows } = await db.execute<{ available: boolean }>(sql`
    SELECT to_regclass('public.librarian_memory_embeddings') IS NOT NULL AS available
  `);

  return rows[0]?.available === true;
}

export async function runPersonalMemoryEmbeddingSweep(db: Db) {
  if (!(await supportsPersonalMemoryEmbeddings(db))) {
    log.debug(
      { reason: "brain_lineage_unavailable" },
      "[FIX] skipped personal embedding sweep",
    );

    return { claimed: 0, ready: 0, errors: [] as string[] };
  }

  const settings = await getBrainSettings(db);

  await db.execute(sql`
    DELETE FROM librarian_memory_embeddings e USING (
      SELECT e.user_id,e.item_id,e.revision,e.model,e.dimensions,e.generation
      FROM librarian_memory_embeddings e
      JOIN librarian_memory_items i ON i.id=e.item_id AND i.user_id=e.user_id
      JOIN librarian_conversations c ON c.user_id=i.user_id
      WHERE i.forgotten_at IS NOT NULL OR i.revision<>e.revision
        OR e.forget_generation<>c.forget_generation
      ORDER BY e.item_id LIMIT 200
    ) obsolete
    WHERE (e.user_id,e.item_id,e.revision,e.model,e.dimensions,e.generation)
      = (obsolete.user_id,obsolete.item_id,obsolete.revision,obsolete.model,obsolete.dimensions,obsolete.generation)
  `);
  if (!isEmbeddingConfigured(settings))
    return { claimed: 0, ready: 0, errors: [] as string[] };
  const provider = await getBrainEmbeddingClient(db);
  const generation = personalEmbeddingGeneration(
    provider.model,
    provider.dimensions,
  );
  const lease = randomUUID();
  const batch = await db.transaction(async (tx) => {
    await tx.execute(sql`
      INSERT INTO librarian_memory_embeddings(user_id,item_id,revision,body_hash,model,dimensions,generation,forget_generation)
      SELECT i.user_id,i.id,i.revision,${currentHash},${provider.model},${provider.dimensions},${generation},c.forget_generation
      ${currentPage}
      WHERE ${embeddingEligibility()} AND NOT EXISTS (
        SELECT FROM librarian_memory_embeddings e WHERE e.user_id=i.user_id AND e.item_id=i.id
          AND e.revision=i.revision AND e.model=${provider.model} AND e.dimensions=${provider.dimensions}
          AND e.generation=${generation}
      )
      ORDER BY i.updated_at,i.id LIMIT 100
      ON CONFLICT DO NOTHING
    `);
    const { rows } = await tx.execute(sql`
      WITH due AS (
        SELECT e.user_id,e.item_id,e.revision
        FROM librarian_memory_embeddings e JOIN librarian_memory_items i ON i.id=e.item_id
          AND i.user_id=e.user_id AND i.revision=e.revision
        WHERE e.model=${provider.model} AND e.dimensions=${provider.dimensions} AND e.generation=${generation}
          AND e.state='pending' AND e.next_attempt_at<=clock_timestamp()
          AND (e.lease_until IS NULL OR e.lease_until<=clock_timestamp()) AND i.forgotten_at IS NULL
        ORDER BY e.next_attempt_at,e.item_id LIMIT 20 FOR UPDATE OF e SKIP LOCKED
      )
      UPDATE librarian_memory_embeddings e SET lease_token=${lease},lease_until=clock_timestamp()+interval '3 minutes'
      FROM due WHERE (e.user_id,e.item_id,e.revision)=(due.user_id,due.item_id,due.revision)
        AND e.model=${provider.model} AND e.dimensions=${provider.dimensions} AND e.generation=${generation}
      RETURNING e.item_id,e.user_id,e.revision
    `);

    return rows.length;
  });

  if (batch === 0) return { claimed: 0, ready: 0, errors: [] as string[] };
  // Repeat the source and generation gate at the point where text leaves PostgreSQL.
  const { rows } = await db.execute(sql`
    SELECT e.user_id,e.item_id,e.revision,e.forget_generation,e.body_hash,e.attempts,r.content
    ${currentPage}
    JOIN librarian_memory_embeddings e ON e.item_id=i.id AND e.user_id=i.user_id
      AND e.revision=i.revision AND e.body_hash=${currentHash} AND e.forget_generation=c.forget_generation
    WHERE ${embeddingEligibility()} AND e.lease_token=${lease} AND e.state='pending'
  `);
  const claims = z.array(claimSchema).parse(rows);

  if (claims.length === 0) {
    await db.execute(sql`UPDATE librarian_memory_embeddings SET lease_token=NULL,lease_until=NULL,
      next_attempt_at=clock_timestamp()+interval '5 minutes' WHERE lease_token=${lease}`);

    return { claimed: batch, ready: 0, errors: [] as string[] };
  }

  try {
    const vectors = await provider.embed(
      claims.map((entry) => truncateUtf16(entry.content, 8000)),
    );

    if (vectors.length !== claims.length)
      throw new MaisterError(
        "EMBEDDING_UNAVAILABLE",
        "Personal embedding batch size did not match the request",
      );
    let ready = 0;

    for (const [index, entry] of claims.entries()) {
      const vector = vectors[index]!;
      const saved = await db.execute(sql`
        UPDATE librarian_memory_embeddings e
        SET state='ready',vector=${toVectorLiteral(vector)}::vector,lease_token=NULL,lease_until=NULL
        WHERE e.lease_token=${lease} AND e.lease_until>clock_timestamp()
          AND e.user_id=${entry.user_id} AND e.item_id=${entry.item_id}
          AND e.revision=${entry.revision} AND e.generation=${generation}
          AND EXISTS(SELECT 1 ${currentPage} JOIN platform_runtime_settings s ON s.id='singleton'
            WHERE i.id=e.item_id AND i.user_id=e.user_id AND i.revision=e.revision
              AND ${currentHash}=e.body_hash AND c.forget_generation=e.forget_generation
              AND s.embedding_model=e.model AND s.embedding_dimensions=e.dimensions AND ${embeddingEligibility()})
        RETURNING e.item_id
      `);

      ready += saved.rows.length;
    }
    await db.execute(sql`UPDATE librarian_memory_embeddings SET lease_token=NULL,lease_until=NULL,
      next_attempt_at=clock_timestamp()+interval '5 minutes' WHERE lease_token=${lease}`);
    log.info(
      { claimed: batch, ready, generation },
      "personal embedding batch settled",
    );

    return { claimed: batch, ready, errors: [] as string[] };
  } catch (error) {
    const code = isMaisterError(error) ? error.code : "CRASH";

    await db.execute(sql`
      UPDATE librarian_memory_embeddings SET attempts=least(attempts+1,5),
        state=CASE WHEN attempts>=4 THEN 'poisoned' ELSE 'pending' END,
        next_attempt_at=clock_timestamp()+interval '5 minutes',lease_token=NULL,lease_until=NULL
      WHERE lease_token=${lease}
    `);
    log.warn(
      { claimed: batch, code, generation },
      "personal embedding batch failed",
    );
    if (!isMaisterError(error)) throw error;

    return { claimed: batch, ready: 0, errors: [code] };
  }
}
