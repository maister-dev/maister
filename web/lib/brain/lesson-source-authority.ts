import "server-only";

import type { SQL } from "drizzle-orm";
import type { KnowledgeTransaction } from "./knowledge-access";

import { sql } from "drizzle-orm";
import pino from "pino";

import { unavailableKnowledgeReference } from "./knowledge-reference-error";

import { branchAncestorsVisibleSql } from "@/lib/scratch-runs/visibility-sql";

const log = pino({ name: "knowledge-scratch-lesson-source" });

export type ScratchLessonWitnessOrigin = Readonly<{
  runId: string;
  kind: "message" | "result";
  identity: string;
  digest: string;
}>;

export function exactScratchEvidence(
  runId: SQL,
  kind: SQL,
  identity: SQL,
  digest: SQL,
  visibility: "private" | "project",
): SQL {
  return sql`EXISTS (
    SELECT 1 FROM scratch_lesson_source_audiences a
    JOIN scratch_runs origin_run ON origin_run.run_id=a.run_id
    WHERE a.run_id=${runId} AND a.source_kind=${kind}
      AND (a.source_kind || ':' || a.source_id)=${identity}
      AND a.visibility=${visibility} AND a.digest=${digest}
      AND ${branchAncestorsVisibleSql(
        sql`origin_run.branch_source_run_id`,
        sql`origin_run.project_id`,
        visibility === "private" ? sql`origin_run.created_by_user_id` : null,
      )}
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
          ${exactScratchEvidence(sql`s.run_id`, sql`${origin}->>'kind'`, sql`${origin}->>'identity'`, sql`${origin}->>'digest'`, "project")}
        ELSE EXISTS (
          SELECT 1 FROM brain_lesson_extractions c JOIN brain_proposals p ON p.id=c.proposal_id
          WHERE c.run_id=s.run_id
            AND p.draft->'evidence' @> jsonb_build_array(jsonb_build_object('reference',jsonb_build_object('kind','witness','id',${witnessId})))
            AND EXISTS (
              SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(c.candidate->'evidence')='array'
                THEN c.candidate->'evidence' ELSE '[]'::jsonb END) AS item(e)
              WHERE ${locator}->>'content'=concat(e->>'href',chr(10),chr(10),e->>'excerpt')
                AND ${exactScratchEvidence(sql`s.run_id`, sql`e->>'kind'`, sql`e->>'identity'`, sql`e->>'digest'`, "project")}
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

// Edits replace the claim's evidence, but its native Scratch sources continue to
// constrain disclosure. The immutable ledger covers edits made before this policy.
function retainedRecordWitnesses(recordId: SQL, revision: SQL): SQL {
  return sql`FROM (
    SELECT DISTINCT e.witness_id FROM brain_revision_evidence e
    WHERE e.record_id=${recordId} AND e.revision<=${revision}
  ) retained JOIN brain_evidence_witnesses w ON w.id=retained.witness_id`;
}

/** Legacy Brain transports can retain only a project grant for an item. */
export function projectOnlyBrainItemPolicy(alias: string): SQL {
  const item = sql.identifier(alias);

  return sql`(${item}.visibility='owner_grants'
    AND coalesce(${item}.source_restrictions,'[]'::jsonb)='[]'::jsonb
    AND NOT EXISTS (
      SELECT 1 ${retainedRecordWitnesses(sql`${item}.id`, sql`${item}.current_revision`)}
      WHERE ${isScratchLessonWitness(sql`w.id`, sql`w.capture_locator`, sql`w.selector`)}
    ))`;
}

export function scratchLessonRecordReadPolicy(
  recordId: SQL,
  revision: SQL,
): SQL {
  return sql`NOT EXISTS (
    SELECT 1 ${retainedRecordWitnesses(recordId, revision)}
    WHERE NOT ${scratchLessonWitnessReadPolicy(sql`w.id`, sql`w.capture_locator`, sql`w.selector`)}
  )`;
}

export async function assertScratchLessonRecordSources(
  tx: KnowledgeTransaction,
  recordId: string,
  revision: number,
): Promise<void> {
  const origins = await tx.execute(sql`
    SELECT locked.run_id FROM (
      SELECT DISTINCT ${scratchWitnessRunId(sql`w.capture_locator`)} AS run_id
      ${retainedRecordWitnesses(sql`${recordId}`, sql`${revision}`)}
      WHERE ${isScratchLessonWitness(sql`w.id`, sql`w.capture_locator`, sql`w.selector`)}
      ORDER BY run_id
    ) origin LEFT JOIN LATERAL (
      SELECT s.run_id FROM scratch_runs s WHERE s.run_id=origin.run_id FOR SHARE
    ) locked ON true
  `);

  if (!origins.rows.length) return;
  const readable = await tx.execute(sql`
    SELECT 1 WHERE ${scratchLessonRecordReadPolicy(sql`${recordId}`, sql`${revision}`)}
  `);

  if (!readable.rows.length) {
    log.debug(
      { recordId, revision },
      "[FIX:scratch-witness] retained record source unavailable",
    );
    throw unavailableKnowledgeReference();
  }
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
        WHERE NOT (${exactScratchEvidence(sql`c.run_id`, sql`e->>'kind'`, sql`e->>'identity'`, sql`e->>'digest'`, "project")})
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
