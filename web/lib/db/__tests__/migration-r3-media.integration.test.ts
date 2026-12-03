import { randomUUID } from "node:crypto";

import { expect, it } from "vitest";

import { seedProject, seedRun } from "@/test-support/execution-host-seed";
import { seedActiveUser } from "@/test-support/librarian-seed";
import { upgradeMainTestDb } from "@/test-support/migration-upgrade";
import { startMainPostgresTestDbUpTo } from "@/test-support/pg-container";

it("IT-EDGE-MP-01 preserves accepted v1 answers, Scratch visibility and Git threads across the R3 upgrade", async () => {
  const predecessor = "0442_scratch_ambient_sources";
  const database = await startMainPostgresTestDbUpTo(
    { databaseName: "r3_media_upgrade" },
    predecessor,
  );

  try {
    const { pool, db } = database;
    await pool.query(
      "SET maister.task_launch_writer='v3'; SET maister.agent_preparation_writer='v2'",
    );
    const projectId = await seedProject(db);
    const runId = await seedRun(db, { projectId, status: "Done" });
    const userId = await seedActiveUser(db);
    const base = "d".repeat(40);
    await pool.query(
      `INSERT INTO scratch_runs(run_id,project_id,initial_prompt,base_branch,base_commit,dialog_status,created_by_user_id,visibility)
       VALUES($1,$2,'Review the layout','main',$3,'Review',$4,'project')`,
      [runId, projectId, base, userId],
    );
    await pool.query(
      `INSERT INTO workspaces(id,run_id,project_id,branch,worktree_path,parent_repo_path)
       VALUES($1,$2,$3,'work','/fixture/scratch/work','/fixture/scratch')`,
      [randomUUID(), runId, projectId],
    );
    const requestId = randomUUID();
    const commentId = randomUUID();
    const originalAnswer = { answers: { approve: false } };
    await pool.query(
      `INSERT INTO hitl_requests(id, run_id, step_id, kind, prompt, schema, response, responded_at)
       VALUES($1, $2, 'review', 'human', 'Ready to ship?', '{"schemaVersion":1,"fields":[]}', $3, now())`,
      [requestId, runId, originalAnswer],
    );
    await pool.query(
      `INSERT INTO review_comments(id,run_id,hitl_request_id,node_id,gate_attempt,author_label,
        file_path,side,line,line_content,body)
       VALUES($1,$2,$3,'review',1,'Reviewer','src/checkout.ts','new',42,'original line','Keep this context')`,
      [commentId, runId, requestId],
    );

    await upgradeMainTestDb(database, predecessor);
    const { rows: answers } = await pool.query(
      "SELECT response, responded_at IS NOT NULL AS settled FROM hitl_requests WHERE id=$1",
      [requestId],
    );
    expect(answers).toEqual([{ response: originalAnswer, settled: true }]);
    const { rows: comments } = await pool.query(
      "SELECT file_path, side, line, line_content, body, image_anchor FROM review_comments WHERE id=$1",
      [commentId],
    );
    expect(comments).toEqual([
      {
        file_path: "src/checkout.ts",
        side: "new",
        line: 42,
        line_content: "original line",
        body: "Keep this context",
        image_anchor: null,
      },
    ]);
    const { rows: media } = await pool.query(
      `SELECT (SELECT count(*)::int FROM media_publications WHERE run_id=$1) AS publications,
              (SELECT count(*)::int FROM hitl_media_uses WHERE request_id=$2) AS uses`,
      [runId, requestId],
    );
    expect(media).toEqual([{ publications: 0, uses: 0 }]);
    const { rows: workspaces } = await pool.query(
      "SELECT base_commit FROM workspaces WHERE run_id=$1",
      [runId],
    );
    expect(workspaces).toEqual([{ base_commit: base }]);
    const { rows: scratch } = await pool.query(
      "SELECT visibility FROM scratch_runs WHERE run_id=$1",
      [runId],
    );
    expect(scratch).toEqual([{ visibility: "project" }]);
  } finally {
    await database.stop();
  }
}, 180_000);
