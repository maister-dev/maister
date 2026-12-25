import type { Pool } from "pg";
import type { E2EM22Fixture } from "./fixtures";

import { randomUUID } from "node:crypto";

type M43CutoverFixtureRecord = {
  runId: string;
};

export async function seedM43CutoverFixture(
  pool: Pool,
  m22: Pick<E2EM22Fixture, "projectId" | "repoPath" | "runId">,
): Promise<M43CutoverFixtureRecord> {
  const ids = {
    flow: randomUUID(),
    task: randomUUID(),
    run: randomUUID(),
    workspace: randomUUID(),
    session: randomUUID(),
  };

  await pool.query(
    `INSERT INTO flows
     (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'legacy-cutover', 'e2e', 'v2.9.0', '/tmp/legacy-cutover',
       '{"schemaVersion":1,"name":"Legacy cut-over","nodes":[]}'::jsonb, 1)`,
    [ids.flow, m22.projectId],
  );
  await pool.query(
    `INSERT INTO tasks
       (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2,
       (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2),
       'Legacy run closed by engine 3.0', 'Retained cut-over history', $3,
       'Done', 'Backlog')`,
    [ids.task, m22.projectId, ids.flow],
  );
  await pool.query(
    `INSERT INTO runs
       (id, task_id, project_id, flow_id, status, flow_version, ended_at)
     VALUES ($1, $2, $3, $4, 'Failed', 'v2.9.0', now())`,
    [ids.run, ids.task, m22.projectId, ids.flow],
  );
  const session = await pool.query(
    `INSERT INTO run_sessions
       (id, run_id, session_name, runner_id, runner_resolution_tier,
        capability_agent, runner_snapshot, acp_session_id, resolution_source)
     SELECT $1, $2, session_name, runner_id, runner_resolution_tier,
       capability_agent, runner_snapshot, NULL, resolution_source
     FROM run_sessions
     WHERE run_id = $3
       AND session_name = 'default'`,
    [ids.session, ids.run, m22.runId],
  );

  if (session.rowCount !== 1)
    throw new Error(
      "Historical cutover requires exactly one default M22 session",
    );
  await pool.query(
    `INSERT INTO workspaces
       (id, run_id, project_id, branch, worktree_path, parent_repo_path,
        base_branch, target_branch)
     VALUES ($1, $2, $3, 'main', $4, $4, 'main', 'main')`,
    [ids.workspace, ids.run, m22.projectId, m22.repoPath],
  );
  // The post-M43 database trigger prevents creating a new legacy run. Build the
  // historical row with a graph-shaped cache, then model the old stored cache
  // after it is terminal. No run row is written against a legacy manifest.
  await pool.query(
    `UPDATE flows
     SET manifest = '{"schemaVersion":1,"name":"Legacy cut-over","steps":[]}'::jsonb
     WHERE id = $1`,
    [ids.flow],
  );
  await pool.query(
    `INSERT INTO domain_events
       (kind, project_id, task_id, run_id, actor_type, payload, occurred_at)
     VALUES ('run.failed', $1, $2, $3, 'system',
       jsonb_build_object(
         'runId', $3::text,
         'taskId', $2::text,
         'flowId', $4::text,
         'runKind', 'flow',
         'reason', 'legacy_steps_engine_3_cutover',
         'source', 'upgrade_cutover'
       ), now())`,
    [m22.projectId, ids.task, ids.run, ids.flow],
  );

  return { runId: ids.run };
}
