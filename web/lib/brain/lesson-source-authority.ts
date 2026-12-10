import "server-only";

import type { KnowledgeTransaction } from "./knowledge-access";

import { sql } from "drizzle-orm";

import { unavailableKnowledgeReference } from "./knowledge-restrictions";

export async function assertScratchLessonProposalSource(
  tx: KnowledgeTransaction,
  proposalId: string,
): Promise<void> {
  const [origin] = (
    await tx.execute(sql`
    SELECT c.run_id FROM brain_lesson_extractions c
    WHERE c.proposal_id=${proposalId} AND c.candidate->'evidence'->0 ? 'digest'
  `)
  ).rows;

  if (!origin) return;
  const [state] = (
    await tx.execute(sql`
    SELECT visibility,personal_memory_protected_at FROM scratch_runs WHERE run_id=${origin.run_id} FOR SHARE
  `)
  ).rows;

  if (
    state?.visibility !== "project" ||
    state.personal_memory_protected_at !== null
  )
    throw unavailableKnowledgeReference();

  const { rows } = await tx.execute(sql`
    SELECT a.source_id FROM brain_lesson_extractions c
    CROSS JOIN LATERAL jsonb_array_elements(c.candidate->'evidence') e
    JOIN scratch_lesson_source_audiences a ON a.run_id=c.run_id
      AND a.source_kind=e->>'kind' AND a.source_id=split_part(e->>'identity',':',2)
      AND a.visibility='project' AND a.digest=e->>'digest'
    WHERE c.proposal_id=${proposalId} AND (
      (a.source_kind='message' AND EXISTS (
        SELECT FROM run_messages m WHERE m.run_id=a.run_id AND m.id=a.source_id
          AND encode(sha256(convert_to(m.content,'UTF8')),'hex')=a.digest
      )) OR (a.source_kind='result' AND EXISTS (
        SELECT FROM run_results r WHERE r.run_id=a.run_id AND r.revision::text=a.source_id AND r.validity='valid'
          AND encode(sha256(convert_to(r.value::text,'UTF8')),'hex')=a.digest
      ))
    ) LIMIT 1
  `);

  if (!rows.length) throw unavailableKnowledgeReference();
}
