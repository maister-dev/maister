import "server-only";

import type { SQL } from "drizzle-orm";
import type { KnowledgeTransaction } from "./knowledge-access";

import { sql } from "drizzle-orm";
import pino from "pino";

import { unavailableKnowledgeReference } from "./knowledge-restrictions";

const log = pino({ name: "knowledge-scratch-lesson-source" });

/** A Scratch proposal requires the original project audience and current bytes for every native source. */
export function scratchLessonProposalSourcePolicy(proposalId: SQL): SQL {
  const evidence = sql`CASE WHEN jsonb_typeof(c.candidate->'evidence')='array'
    THEN c.candidate->'evidence' ELSE '[]'::jsonb END`;

  return sql`NOT EXISTS (
    SELECT 1
    FROM brain_lesson_extractions c
    JOIN runs r ON r.id=c.run_id AND r.run_kind='scratch'
    LEFT JOIN scratch_runs s ON s.run_id=c.run_id
    WHERE c.proposal_id=${proposalId} AND (
      s.visibility IS DISTINCT FROM 'project'
      OR s.personal_memory_protected_at IS NOT NULL
      OR jsonb_array_length(${evidence}) NOT BETWEEN 1 AND 12
      OR EXISTS (
        SELECT 1 FROM jsonb_array_elements(${evidence}) AS item(e)
        WHERE NOT EXISTS (
          SELECT 1 FROM scratch_lesson_source_audiences a
          WHERE a.run_id=c.run_id
            AND a.source_kind=e->>'kind'
            AND (a.source_kind || ':' || a.source_id)=e->>'identity'
            AND a.visibility='project'
            AND a.digest=e->>'digest'
            AND (
              (a.source_kind='message' AND EXISTS (
                SELECT FROM run_messages m WHERE m.run_id=a.run_id AND m.id=a.source_id
                  AND m.role IN ('user','assistant')
                  AND (m.role='assistant' OR m.delivery IS DISTINCT FROM 'queued')
                  AND encode(sha256(convert_to(m.content,'UTF8')),'hex')=a.digest
              )) OR (a.source_kind='result' AND EXISTS (
                SELECT FROM run_results q WHERE q.run_id=a.run_id AND q.revision::text=a.source_id
                  AND q.validity='valid'
                  AND encode(sha256(convert_to(q.value::text,'UTF8')),'hex')=a.digest
              ))
            )
        )
      )
    )
  )`;
}

export async function assertScratchLessonProposalSource(
  tx: KnowledgeTransaction,
  proposalId: string,
): Promise<void> {
  // Fence concurrent audience changes before the fresh check used by exact reads and review.
  const origins = await tx.execute(sql`
    SELECT locked.run_id
    FROM (
      SELECT DISTINCT c.run_id FROM brain_lesson_extractions c
      JOIN runs r ON r.id=c.run_id AND r.run_kind='scratch'
      WHERE c.proposal_id=${proposalId} ORDER BY c.run_id
    ) origin
    LEFT JOIN LATERAL (
      SELECT s.run_id FROM scratch_runs s WHERE s.run_id=origin.run_id FOR SHARE
    ) locked ON true
  `);

  if (!origins.rows.length) return;
  const { rows } = await tx.execute(
    sql`SELECT 1 WHERE ${scratchLessonProposalSourcePolicy(sql`${proposalId}`)}`,
  );

  if (!rows.length) {
    log.debug(
      { proposalId, reason: "scratch_evidence_unavailable" },
      "Scratch proposal source check refused",
    );
    throw unavailableKnowledgeReference();
  }
}
