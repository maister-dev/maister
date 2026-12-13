import "server-only";

import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

import { projectRolesForActions } from "@/lib/authz";
import { exactScratchEvidence } from "@/lib/brain/lesson-source-authority";

/** Governed personal pages carry evidence beyond the Librarian's project list. */
export function personalMemoryHasGovernedSource(
  sourceRefs: SQLWrapper,
): SQL<boolean> {
  return sql<boolean>`(jsonb_path_exists(${sourceRefs}, '$[*].scratchRunId')
    OR ${sourceRefs} @> '[{"kind":"personal_revision"}]'::jsonb
    OR ${sourceRefs} @> '[{"kind":"unknown_folder_sources"}]'::jsonb
    OR ${sourceRefs} @> '[{"kind":"unknown_scratch_lineage"}]'::jsonb)`;
}

/**
 * An accepted Scratch lesson keeps its exact personal inputs, including when the
 * source page is later deleted. UNION visits each dependency once in a chain
 * of edits, including corrections that referred to an earlier revision of self.
 */
export function personalMemoryDependenciesReadable(
  sourceRefs: SQLWrapper,
  ownerId: SQLWrapper,
): SQL<boolean> {
  const roles = (action: "readRepoFiles" | "readBrain") =>
    sql.join(
      projectRolesForActions([action]).map((role) => sql`${role}`),
      sql`, `,
    );

  return sql<boolean>`NOT EXISTS (
    WITH RECURSIVE lineage(ref) AS (
      SELECT value FROM jsonb_array_elements(${sourceRefs})
      UNION
      SELECT inherited.ref FROM lineage
      JOIN librarian_memory_items parent ON parent.id=lineage.ref->>'itemId'
        AND parent.user_id=${ownerId} AND lineage.ref->>'kind'='personal_revision'
      CROSS JOIN LATERAL (
        SELECT value AS ref FROM jsonb_array_elements(parent.source_refs)
        UNION ALL
        SELECT jsonb_build_object('kind','project_visibility','projectId',p)
        FROM unnest(array_append(parent.source_project_ids,parent.project_id)) p WHERE p IS NOT NULL
      ) inherited
    )
    SELECT FROM lineage WHERE ref->>'kind' IN ('unknown_scratch_lineage','unknown_folder_sources') OR
      (ref ? 'scratchRunId' AND NOT EXISTS (
        SELECT FROM scratch_runs s JOIN librarian_scratch_lesson_receipts l ON l.source_run_id=s.run_id
        WHERE s.run_id=ref->>'scratchRunId' AND s.visibility='private' AND s.created_by_user_id=${ownerId}
          AND l.user_id=${ownerId} AND l.episode_key=ref->>'evidenceKey' AND l.candidate_slot=0
          AND l.suppressed_at IS NULL AND l.candidate#>>'{source,digest}'=ref->>'digest'
          AND ${exactScratchEvidence(
            sql`s.run_id`,
            sql`l.candidate#>>'{source,kind}'`,
            sql`concat(l.candidate#>>'{source,kind}',':',l.candidate#>>'{source,id}')`,
            sql`ref->>'digest'`,
            "private",
          )}
          FOR SHARE OF s,l
      )) OR
      (ref->>'kind'='personal_revision' AND NOT EXISTS (
        SELECT FROM librarian_memory_items parent
        JOIN librarian_memory_item_revisions rev ON rev.item_id=parent.id
        WHERE parent.id=ref->>'itemId' AND rev.revision::text=ref->>'revision'
          AND parent.user_id=${ownerId} AND parent.forgotten_at IS NULL
          AND (parent.valid_until IS NULL OR parent.valid_until>now()) FOR SHARE OF parent
      )) OR (
        ref->>'projectId' IS NOT NULL AND NOT EXISTS (
          SELECT FROM projects p JOIN users u ON u.id=${ownerId}
          WHERE p.id=ref->>'projectId' AND p.archived_at IS NULL AND u.account_status='active'
            AND NOT u.must_change_password
            AND (ref->>'action' IS DISTINCT FROM 'readBrain' OR p.brain_enabled)
            AND (u.role='admin' OR EXISTS (
              SELECT FROM project_members m WHERE m.project_id=p.id AND m.user_id=u.id
                AND CASE WHEN ref->>'action'='readBrain' THEN m.role IN (${roles("readBrain")})
                  WHEN ref ? 'scratchRunId' OR ref->>'action'='readRepoFiles' THEN m.role IN (${roles("readRepoFiles")})
                  ELSE true END FOR SHARE OF m
            )) FOR SHARE OF p,u
        )
      )
  )`;
}
