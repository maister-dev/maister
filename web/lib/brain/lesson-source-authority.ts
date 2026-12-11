import "server-only";

import type { SQL } from "drizzle-orm";
import type { KnowledgeTransaction } from "./knowledge-access";

import { sql } from "drizzle-orm";
import pino from "pino";

import { unavailableKnowledgeReference } from "./knowledge-reference-error";

const log = pino({ name: "knowledge-scratch-lesson-source" });

export type ScratchLessonWitnessOrigin = Readonly<{
  runId: string;
  kind: "message" | "result";
  identity: string;
  digest: string;
}>;

function exactProjectEvidence(
  runId: SQL,
  kind: SQL,
  identity: SQL,
  digest: SQL,
): SQL {
  return sql`EXISTS (
    SELECT 1 FROM scratch_lesson_source_audiences a
    WHERE a.run_id=${runId} AND a.source_kind=${kind}
      AND (a.source_kind || ':' || a.source_id)=${identity}
      AND a.visibility='project' AND a.digest=${digest}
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
  )`;
}

function legacyScratchWitness(
  witnessId: SQL,
  locator: SQL,
  selector: SQL,
): SQL {
  return sql`CASE WHEN ${selector}='submitted:text' AND ${locator}->>'kind'='inline'
    AND split_part(${locator}->>'content', chr(10), 1) ~ '^/work/scratch-runs/[^/]+/lesson-sources/(message|result)%3A[^/]+$'
    THEN EXISTS (
      SELECT 1 FROM brain_evidence_witnesses captured
      JOIN brain_evidence_observations observation ON observation.id=captured.observation_id
      JOIN brain_sources source ON source.id=observation.source_id
      WHERE captured.id=${witnessId} AND source.title IN ('Run evidence · message','Run evidence · result')
    ) ELSE false END`;
}

export function isScratchLessonWitness(
  witnessId: SQL,
  locator: SQL,
  selector: SQL,
): SQL {
  return sql`(${locator} ? 'scratchLessonSource' OR ${legacyScratchWitness(witnessId, locator, selector)})`;
}

function scratchWitnessRunId(locator: SQL): SQL {
  return sql`CASE WHEN ${locator} ? 'scratchLessonSource'
    THEN ${locator}->'scratchLessonSource'->>'runId'
    ELSE split_part(${locator}->>'content', '/', 4) END`;
}

/** Inline Scratch captures keep native authority even when their proposal or Run is gone. */
export function scratchLessonWitnessReadPolicy(
  witnessId: SQL,
  locator: SQL,
  selector: SQL,
): SQL {
  const origin = sql`${locator}->'scratchLessonSource'`;
  const typed = sql`${locator} ? 'scratchLessonSource'`;

  return sql`(
    NOT ${isScratchLessonWitness(witnessId, locator, selector)} OR EXISTS (
      SELECT 1 FROM scratch_runs s WHERE s.run_id=${scratchWitnessRunId(locator)}
        AND s.visibility='project' AND s.personal_memory_protected_at IS NULL
        AND CASE WHEN ${typed} THEN
          ${exactProjectEvidence(sql`s.run_id`, sql`${origin}->>'kind'`, sql`${origin}->>'identity'`, sql`${origin}->>'digest'`)}
        ELSE EXISTS (
          SELECT 1 FROM brain_lesson_extractions c JOIN brain_proposals p ON p.id=c.proposal_id
          WHERE c.run_id=s.run_id
            AND p.draft->'evidence' @> jsonb_build_array(jsonb_build_object('reference',jsonb_build_object('kind','witness','id',${witnessId})))
            AND EXISTS (
              SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(c.candidate->'evidence')='array'
                THEN c.candidate->'evidence' ELSE '[]'::jsonb END) AS item(e)
              WHERE ${locator}->>'content'=concat(e->>'href',chr(10),chr(10),e->>'excerpt')
                AND ${exactProjectEvidence(sql`s.run_id`, sql`e->>'kind'`, sql`e->>'identity'`, sql`e->>'digest'`)}
            )
        ) END
    )
  )`;
}

/** Serialize disclosure with audience changes, then read current native authority. */
export async function scratchLessonWitnessIsReadable(
  tx: KnowledgeTransaction,
  witnessId: string,
): Promise<boolean> {
  const { rows: origins } = await tx.execute(sql`
    SELECT locked.run_id FROM brain_evidence_witnesses w LEFT JOIN LATERAL (
      SELECT s.run_id FROM scratch_runs s WHERE s.run_id=${scratchWitnessRunId(sql`w.capture_locator`)} FOR SHARE
    ) locked ON true
    WHERE w.id=${witnessId} AND ${isScratchLessonWitness(sql`w.id`, sql`w.capture_locator`, sql`w.selector`)}
  `);

  if (!origins.length) return true;
  if (!origins[0]?.run_id) return false;
  const { rows } = await tx.execute(sql`
    SELECT 1 FROM brain_evidence_witnesses w WHERE w.id=${witnessId}
      AND ${scratchLessonWitnessReadPolicy(sql`w.id`, sql`w.capture_locator`, sql`w.selector`)}
  `);

  return rows.length > 0;
}

export async function assertScratchLessonWitnessSource(
  tx: KnowledgeTransaction,
  witnessId: string,
): Promise<void> {
  if (await scratchLessonWitnessIsReadable(tx, witnessId)) return;

  log.debug(
    { witnessId, reason: "scratch_evidence_unavailable" },
    "[FIX:scratch-witness] source check refused",
  );
  throw unavailableKnowledgeReference();
}

export function scratchLessonRecordReadPolicy(
  recordId: SQL,
  revision: SQL,
): SQL {
  return sql`NOT EXISTS (
    SELECT 1 FROM brain_revision_evidence e JOIN brain_evidence_witnesses w ON w.id=e.witness_id
    WHERE e.record_id=${recordId} AND e.revision=${revision}
      AND NOT ${scratchLessonWitnessReadPolicy(sql`w.id`, sql`w.capture_locator`, sql`w.selector`)}
  )`;
}

export async function assertScratchLessonRecordSources(
  tx: KnowledgeTransaction,
  recordId: string,
  revision: number,
): Promise<void> {
  const { rows } = await tx.execute(sql`
    SELECT DISTINCT w.id, ${scratchWitnessRunId(sql`w.capture_locator`)} AS origin
    FROM brain_revision_evidence e JOIN brain_evidence_witnesses w ON w.id=e.witness_id
    WHERE e.record_id=${recordId} AND e.revision=${revision}
      AND ${isScratchLessonWitness(sql`w.id`, sql`w.capture_locator`, sql`w.selector`)}
    ORDER BY origin, w.id
  `);

  for (const row of rows)
    await assertScratchLessonWitnessSource(tx, String(row.id));
}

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
        WHERE NOT (${exactProjectEvidence(sql`c.run_id`, sql`e->>'kind'`, sql`e->>'identity'`, sql`e->>'digest'`)})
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
