import { type SQL, sql, type SQLWrapper } from "drizzle-orm";

import { MaisterError } from "@/lib/errors";

const SQL_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function safeSqlIdentifier(identifier: string): string {
  if (!SQL_IDENTIFIER_RE.test(identifier)) {
    throw new MaisterError("CONFIG", `Invalid SQL identifier: ${identifier}`);
  }

  return identifier;
}

export function branchAncestorsVisibleSql(
  source: SQL,
  projectId: SQL,
  viewerUserId: string | SQL | null,
): SQL {
  return sql`(${source} IS NULL OR NOT EXISTS (
    WITH RECURSIVE ancestors(id) AS (
      SELECT ${source}
      UNION
      SELECT parent.branch_source_run_id
        FROM ancestors JOIN scratch_runs parent ON parent.run_id=ancestors.id
        WHERE parent.branch_source_run_id IS NOT NULL
    )
    SELECT 1 FROM ancestors LEFT JOIN scratch_runs parent ON parent.run_id=ancestors.id
      WHERE parent.project_id IS DISTINCT FROM ${projectId} OR
        ((parent.visibility='project' AND parent.personal_memory_protected_at IS NULL) OR (parent.visibility IN ('private','project') AND parent.created_by_user_id=${viewerUserId})) IS NOT TRUE
  ))`;
}

export function scratchRunVisibleSql(
  viewerUserId: string | SQL | null,
  aliases?: { runs?: string; scratchRuns?: string },
): SQL {
  const runsAlias = sql.raw(`"${safeSqlIdentifier(aliases?.runs ?? "runs")}"`);
  const scratchRunsAlias = sql.raw(
    `"${safeSqlIdentifier(aliases?.scratchRuns ?? "scratch_runs")}"`,
  );

  const isProjectScoped = sql`COALESCE(${runsAlias}.project_id, ${scratchRunsAlias}.project_id) IS NOT NULL`;
  const shared = sql`(${scratchRunsAlias}.visibility = 'project' AND ${scratchRunsAlias}.personal_memory_protected_at IS NULL AND ${isProjectScoped})`;
  const visible =
    viewerUserId === null
      ? shared
      : sql`(${shared} OR (${scratchRunsAlias}.created_by_user_id = ${viewerUserId}
      AND ${scratchRunsAlias}.visibility IN ('private', 'project')))`;

  // Even its owner must read a conversation through the private turn boundary.
  return sql`(${runsAlias}.agent_conversation_id IS NULL AND (${runsAlias}.run_kind <> 'scratch'
    OR (${scratchRunsAlias}.run_id IS NOT NULL AND ${visible}
      AND ${branchAncestorsVisibleSql(sql`${scratchRunsAlias}.branch_source_run_id`, sql`${scratchRunsAlias}.project_id`, viewerUserId)})))`;
}

export function runIdVisibleToViewerSql(
  runIdCol: SQLWrapper,
  viewerUserId: string | null,
): SQL {
  return sql`(${runIdCol} IS NULL OR EXISTS (
    SELECT 1
    FROM runs _vis_r
    LEFT JOIN scratch_runs _vis_sr ON _vis_sr.run_id = _vis_r.id
    WHERE _vis_r.id = ${runIdCol}
      AND ${scratchRunVisibleSql(viewerUserId, { runs: "_vis_r", scratchRuns: "_vis_sr" })}
  ))`;
}
