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

it("preserves an existing Scratch publication credential and staged answer across the R3 repair migrations", async () => {
  const predecessor = "0452_r3_live_capture_provenance";
  const database = await startMainPostgresTestDbUpTo(
    { databaseName: "r3_media_repair_upgrade" },
    predecessor,
  );

  try {
    const { pool, db } = database;
    await pool.query(
      "SET maister.task_launch_writer='v3'; SET maister.agent_preparation_writer='v2'",
    );
    const projectId = await seedProject(db);
    const userId = await seedActiveUser(db);
    const runId = await seedRun(db, { projectId, runKind: "scratch", createdByUserId: userId });
    await pool.query(
      `INSERT INTO scratch_runs
        (run_id,project_id,initial_prompt,base_branch,base_commit,dialog_status,created_by_user_id,launch_key,launch_digest)
       VALUES($1,$2,'Review the layout','main',$3,'WaitingForUser',$4,$5,$6)`,
      [runId, projectId, "d".repeat(40), userId, randomUUID(), "e".repeat(64)],
    );
    const issueCredential = (scopes: string[]) =>
      pool.query(
        `INSERT INTO project_tokens
          (id, project_id, token_kind, name, prefix, token_hash, scopes, owner_user_id,
           expires_at, bound_run_id, origin_kind)
         VALUES($1,$2,'project',$3,'fixture',$4,$5,$6,now() + interval '1 hour',$7,'product_scratch')
         RETURNING id, scopes`,
        [randomUUID(), projectId, `product-scratch:${runId}`, randomUUID(), JSON.stringify(scopes), userId, runId],
      );
    const originalScopes = ["product_artifact:publish"];
    const { rows: [legacyGrant] } = await issueCredential(originalScopes);
    const requestId = randomUUID();
    const publicationId = randomUUID();
    const uploadId = randomUUID();
    const digest = "a".repeat(64);
    await pool.query(
      `INSERT INTO hitl_requests(id, run_id, step_id, kind, prompt, schema)
       VALUES($1,$2,'scratch','form','Add review file','{"kind":"structured_ask","version":2}')`,
      [requestId, runId],
    );
    await pool.query(
      `INSERT INTO media_publications
        (id, run_id, producer_scope, intent_key, request_digest, source_kind, source_witness, reserved_object_id)
       VALUES ($1,$2,'responder:fixture','first',$3,'responder_upload',$4,$5)`,
      [publicationId, runId, digest, { requestId, fieldId: "correction", responderId: userId }, randomUUID()],
    );
    await pool.query(
      `INSERT INTO hitl_media_uploads
        (id,run_id,request_id,field_id,responder_id,publication_id,intent_key,request_digest,
         size_bytes,sha256,state,expires_at)
       VALUES($1,$2,$3,'correction',$4,$5,'first',$6,42,$6,'uploading',now() + interval '1 hour')`,
      [uploadId, runId, requestId, userId, publicationId, digest],
    );
    await pool.query(
      `INSERT INTO hitl_media_drafts(request_id,field_id,responder_id,upload_id,version)
       VALUES($1,'correction',$2,$3,1)`,
      [requestId, userId, uploadId],
    );

    await upgradeMainTestDb(database, predecessor);

    const { rows: grants } = await pool.query(
      "SELECT id, scopes FROM project_tokens WHERE id=$1", [legacyGrant.id],
    );
    expect(grants).toEqual([legacyGrant]);
    const r3Scopes = [...originalScopes, "run_attachment:publish"];
    expect((await issueCredential(r3Scopes)).rows[0]).toMatchObject({ scopes: r3Scopes });
    await expect(issueCredential([...r3Scopes, "runs:read"]))
      .rejects.toMatchObject({ constraint: "project_tokens_origin_binding_check" });
    const { rows: drafts } = await pool.query(
      `SELECT draft.upload_id, draft.version, upload.state, upload.ingress_until
       FROM hitl_media_drafts draft JOIN hitl_media_uploads upload ON upload.id=draft.upload_id
       WHERE draft.request_id=$1`,
      [requestId],
    );
    expect(drafts).toEqual([{ upload_id: uploadId, version: 1, state: "uploading", ingress_until: null }]);
  } finally {
    await database.stop();
  }
}, 180_000);
