import "server-only";

import type {
  ProjectAgentWorkAttempt,
  ProjectAgentWorkSection,
} from "./work-outcome-contract";
import type { WorkDetailScope, WorkEvent } from "./work-outcome-pages";
import type { Db } from "@/lib/execution-host/db";

import { sql } from "drizzle-orm";

import { utcTimestamp } from "./activity-queries";
import { visibleWorkRunSql } from "./work-history-query";
import {
  authorizedWorkRunIds,
  projectAgentParticipationSql,
  workProjectAuthoritySql,
  workRunOutcomeSql,
} from "./work-history-sources";
import { workEventPage } from "./work-outcome-pages";
import { readWorkPublications } from "./work-publication";
import {
  workDeliverySql,
  workPrReopenedPredicate,
  workRejectedPredicate,
  workReportAcceptanceSql,
  workReturnPredicate,
} from "./work-outcome-sources";

type AttemptRow = Omit<ProjectAgentWorkAttempt, "outcomes" | "canDiscuss"> & {
  outcome: ProjectAgentWorkAttempt["outcomes"][number];
  accepted: boolean;
  completedTask: boolean;
  prReopened: boolean;
  rejected: boolean;
};

function projectAttempt(
  row: AttemptRow,
  visibleSuccessors: ReadonlySet<string>,
  launchAllowed: boolean,
): ProjectAgentWorkAttempt {
  const { outcome, accepted, completedTask, prReopened, rejected, ...attempt } =
    row;
  const corrections = row.corrections.filter(
    ({ successorRunId }) =>
      successorRunId === null || visibleSuccessors.has(successorRunId),
  );
  const reopened =
    prReopened || corrections.some((c) => c.reopenedCompletedTask);
  const outcomes = [outcome];

  if (accepted) outcomes.push("accepted");
  if (reopened) outcomes.push("reopened");
  if (rejected) outcomes.push("rejected");
  if (corrections.length > 0) outcomes.push("returned");

  return {
    ...attempt,
    outcomes,
    corrections,
    canDiscuss:
      launchAllowed &&
      completedTask &&
      attempt.role === "primary" &&
      attempt.status === "Done",
  };
}

/** Hydrate only authorized Runs. Keep verification artifact kinds aligned with agent-task-evidence. */
async function readAttempts(
  db: Db,
  input: WorkDetailScope,
  ids: string[],
): Promise<AttemptRow[]> {
  if (!ids.length) return [];
  const { rows } = await db.execute<AttemptRow>(sql`
    SELECT DISTINCT ON (r.id) r.id AS "runId", participation.role, participation.specialist, r.status,
      CASE WHEN participation.role = 'primary' THEN r.primary_attempt_number END AS "primaryAttemptNumber",
      ${utcTimestamp(sql`COALESCE(r.launched_at, r.activity_sort_at)`)} AS "launchedAt",
      (r.launched_at IS NULL AND r.activity_timestamp_provenance IN ('migration_estimate', 'legacy_estimate')) AS estimated,
      ${utcTimestamp(sql`r.ended_at`)} AS "endedAt",
      ${workRunOutcomeSql()} AS outcome,
      ${workDeliverySql()} AS delivery,
      CASE WHEN length(w.branch) BETWEEN 1 AND 1024 THEN w.branch END AS branch,
      result.revision AS "resultRevision",
      CASE WHEN result.id IS NULL THEN 'missing'
        WHEN result.validity = 'invalid' OR result.schema_sha256 <> r.result_contract->>'sha256' THEN 'invalid'
        WHEN result.validity = 'valid' THEN 'valid' ELSE 'unknown' END AS "resultValidity",
      closure.accepted, closure.completed AS "completedTask",
      EXISTS (SELECT 1 FROM domain_events e WHERE ${workPrReopenedPredicate()}
        AND e.occurred_at <= ${input.highWater}::timestamptz) AS "prReopened",
      EXISTS (SELECT 1 FROM task_qualifications q WHERE ${workRejectedPredicate()}
        AND q.published_at <= ${input.highWater}::timestamptz) AS rejected,
      evidence.items AS evidence, corrections.items AS corrections
    FROM runs r
    ${projectAgentParticipationSql(input)}
    LEFT JOIN workspaces w ON w.run_id = r.id AND w.project_id = r.project_id
    CROSS JOIN LATERAL (
      SELECT COALESCE(bool_or(${workReportAcceptanceSql()}), false) AS accepted,
        COALESCE(bool_or(a.payload->>'cause' IS DISTINCT FROM 'non_code_acceptance'
          OR ${workReportAcceptanceSql()}), false) AS completed
      FROM task_activity a WHERE a.task_id = r.task_id AND a.project_id = r.project_id
        AND participation.role = 'primary' AND a.event_kind = 'task_completed'
        AND a.payload->>'runId' = r.id AND a.created_at <= ${input.highWater}::timestamptz
    ) closure
    LEFT JOIN LATERAL (
      SELECT id, revision, validity, schema_sha256 FROM run_results
      WHERE run_id = r.id ORDER BY revision DESC LIMIT 1
    ) result ON true
    CROSS JOIN LATERAL (
      SELECT COALESCE(json_agg(json_build_object('kind', proof.kind, 'id', proof.id,
        'revision', proof.revision, 'label', left(proof.label, 512))), '[]') AS items
      FROM (
        SELECT * FROM (
          SELECT 'result' AS kind, result.id, result.revision::text AS revision, result.validity AS label, 1 AS priority
          UNION ALL SELECT 'branch', w.id, r.promoted_head_sha, w.branch, 2
          UNION ALL SELECT 'commit', r.merge_commit_sha, NULL, r.merge_commit_sha, 3
          UNION ALL SELECT 'commit', w.pr_merge_commit_sha, NULL, w.pr_merge_commit_sha, 4
            WHERE w.pr_merge_commit_sha IS DISTINCT FROM r.merge_commit_sha
          UNION ALL SELECT 'delivery', w.id, NULL, COALESCE(w.pr_state, w.promotion_state), 5
            WHERE w.promotion_state <> 'none' OR w.pr_state IS NOT NULL
          UNION ALL SELECT CASE WHEN gate.kind = 'human_review' THEN 'review' ELSE 'check' END,
            gate.id, NULL, gate.gate_id, 6 FROM gate_results gate WHERE gate.run_id = r.id
          UNION ALL SELECT 'feedback', comment.id, NULL, comment.status, 7
            FROM review_comments comment JOIN hitl_requests h ON h.id = comment.hitl_request_id AND h.run_id = r.id
            WHERE comment.run_id = r.id
          UNION ALL SELECT CASE WHEN a.kind IN ('test_report','lint_report','ai_judgment','mutation_report')
              THEN 'check' ELSE 'artifact' END,
            a.id, a.hash, COALESCE(a.artifact_def_id, a.kind), 8
            FROM artifact_instances a WHERE a.run_id = r.id AND a.validity = 'current'
        ) refs WHERE length(id) BETWEEN 1 AND 256 AND length(label) > 0
          AND (revision IS NULL OR length(revision) BETWEEN 1 AND 256)
        ORDER BY priority, id LIMIT 100
      ) proof
    ) evidence
    CROSS JOIN LATERAL (
      SELECT COALESCE(json_agg(item), '[]') AS items FROM (
        SELECT i.id AS "intentId", i.run_id AS "successorRunId",
          (i.settings_snapshot#>'{returnContext,reopenedCompletedTask}' = 'true'::jsonb) AS "reopenedCompletedTask"
        FROM task_launch_intents i WHERE ${workReturnPredicate(input.allowedRunIds)}
          AND i.accepted_at <= ${input.highWater}::timestamptz
        ORDER BY i.accepted_at, i.id LIMIT 100
      ) item
    ) corrections
    WHERE participation.task_id = ${input.taskId} AND r.id IN ${ids}
    ORDER BY r.id, participation.role, participation.at`);

  return rows.sort((a, b) => ids.indexOf(a.runId) - ids.indexOf(b.runId));
}

export async function readWorkAttemptPage(
  db: Db,
  input: WorkDetailScope,
  launchAllowed: boolean,
): Promise<ProjectAgentWorkSection<ProjectAgentWorkAttempt>> {
  const page = await workEventPage<WorkEvent>(
    db,
    input,
    "attempts",
    sql`
    SELECT r.id, r.id AS "runId", COALESCE(r.launched_at, r.activity_sort_at) AS event_at
    FROM runs r ${projectAgentParticipationSql(input)}
    WHERE r.project_id = ${input.projectId} AND participation.task_id = ${input.taskId}
      AND ${visibleWorkRunSql(input.allowedRunIds)}
      AND ${workProjectAuthoritySql(input.identity)} GROUP BY r.id`,
  );
  const rows = await readAttempts(
    db,
    input,
    page.items.map(({ id }) => id),
  );
  const successors = rows.flatMap((row) =>
    row.corrections.flatMap(({ successorRunId }) =>
      successorRunId ? [successorRunId] : [],
    ),
  );
  const visible = await authorizedWorkRunIds(db, input.userId, successors);
  const publications = await readWorkPublications(
    db,
    input,
    rows.filter((row) => row.role === "primary").map((row) => row.runId),
  );

  return {
    ...page,
    items: rows.map((row) => {
      const attempt = projectAttempt(row, visible, launchAllowed);
      const samePullRequest = publications.get(row.runId);
      return samePullRequest ? { ...attempt, samePullRequest } : attempt;
    }),
  };
}
