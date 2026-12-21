import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import { expect, it } from "vitest";

import { seedProject, seedRun } from "@/test-support/execution-host-seed";
import {
  applyMainMigration,
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDbUpTo,
} from "@/test-support/pg-container";

it("IT-SPC-11 upgrades legacy tasks, links, evidence, and installed packages without changing their identity or content", async () => {
  const from = "0419_rework_claim_failed_crashed";
  const beforeCapture = "0426_space_release_steps_and_claims";
  const database = await startMainPostgresTestDbUpTo(
    { databaseName: "spaces_populated_upgrade" },
    from,
  );

  try {
    await declareCurrentTestDatabaseWriter(database);
    const userId = randomUUID();
    const runId = randomUUID();
    const artifactId = randomUUID();
    const conversationId = randomUUID();
    const taskId = randomUUID();
    const dependentTaskId = randomUUID();
    const relationId = randomUUID();
    const firstRevisionId = randomUUID();
    const latestRevisionId = randomUUID();
    const packageInstallId = randomUUID();
    const attachmentId = randomUUID();
    const packageCommit = "b".repeat(40);
    const packageDigest = "c".repeat(64);

    await database.pool.query(
      "INSERT INTO users(id,name,email,account_status,must_change_password) VALUES ($1,'Legacy reader',$2,'active',false)",
      [userId, "legacy-owner@example.test"],
    );
    const projectId = await seedProject(database.db, {
      slug: "existing-project",
    });
    const dependentProjectId = await seedProject(database.db, {
      slug: "existing-dependent-project",
    });

    await database.pool.query(
      `INSERT INTO tasks(id,project_id,number,title,prompt,status,revision)
       VALUES ($1,$2,7,'Legacy release task','Preserve the reviewed result','Done',3),
              ($3,$4,12,'Legacy follow-up','Verify the downstream dependency','Backlog',2)`,
      [taskId, projectId, dependentTaskId, dependentProjectId],
    );
    await database.pool.query(
      `INSERT INTO task_relations(id,project_id,from_task_id,kind,to_task_id,actor_type,actor_id)
       VALUES ($1,$2,$3,'blocks',$4,'user',$5)`,
      [relationId, projectId, taskId, dependentTaskId, userId],
    );

    await seedRun(database.db, {
      id: runId,
      projectId,
      runKind: "scratch",
      status: "Done",
    });
    await database.pool.query("UPDATE runs SET task_id = $1 WHERE id = $2", [
      taskId,
      runId,
    ]);
    await database.pool.query(
      "INSERT INTO artifact_instances(id,run_id,kind,producer,locator) VALUES ($1,$2,'human_note','human',$3)",
      [
        artifactId,
        runId,
        JSON.stringify({ kind: "inline", text: "Retained existing outcome" }),
      ],
    );
    await database.pool.query(
      "INSERT INTO librarian_conversations(id,user_id,history_generation) VALUES ($1,$2,2)",
      [conversationId, userId],
    );
    await database.pool.query(
      `INSERT INTO product_artifact_revisions
         (id,run_id,result_id,revision,predecessor_id,intent_key,request_digest,content_digest,
          assignment_id,assignment_epoch,turn_id,title,object_id,artifact_id)
       VALUES ($1,$3,'legacy-result',1,NULL,'legacy-first',$4,$5,'legacy-assignment',1,
               'legacy-turn','Earlier result','legacy-first-object',NULL),
              ($2,$3,'legacy-result',2,$1,'legacy-second',$5,$6,'legacy-assignment',1,
               'legacy-turn','Reviewed result','legacy-second-object',$7)`,
      [
        firstRevisionId,
        latestRevisionId,
        runId,
        "d".repeat(64),
        "e".repeat(64),
        "f".repeat(64),
        artifactId,
      ],
    );
    await database.pool.query(
      `INSERT INTO product_task_materials(id,task_id,run_id,revision_id,kind,fingerprint)
       VALUES ($1,$2,$3,$4,'artifact',$5)`,
      [randomUUID(), taskId, runId, latestRevisionId, "f".repeat(64)],
    );
    await database.pool.query(
      `INSERT INTO package_installs
         (id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,
          installed_path,package_status,trust_status)
       VALUES ($1,'https://example.test/legacy-package.git','legacy-package','v1.2.3',$2,
               '{"name":"legacy-package"}',$3,'/legacy/package-cache','Installed','trusted')`,
      [packageInstallId, packageCommit, packageDigest],
    );
    await database.pool.query(
      `INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name,scope_revision)
       VALUES ($1,$2,$3,'legacy-package',4)`,
      [attachmentId, projectId, packageInstallId],
    );

    const legacy = () =>
      database.pool.query(
        `SELECT p.id AS project, p.slug, r.id AS run, r.status, a.id AS artifact, a.locator,
                l.id AS conversation, l.history_generation,
                t.id AS task, t.title, t.prompt, t.number, t.revision AS task_revision,
                rel.id AS relation, rel.kind, rel.actor_id, dest.id AS dependent_task,
                dest.project_id AS dependent_project, dest.revision AS dependent_revision,
                rev.id AS artifact_revision, rev.revision AS result_revision, rev.content_digest,
                prev.id AS predecessor, prev.content_digest AS predecessor_digest, rev.object_id,
                m.id AS task_material, att.id AS attachment, att.scope_revision AS attachment_revision,
                pkg.id AS package_install, pkg.resolved_revision, pkg.manifest_digest,
                pkg.package_status, pkg.trust_status, pkg.manifest
         FROM projects p
         JOIN tasks t ON t.project_id = p.id AND t.id = $3
         JOIN runs r ON r.project_id = p.id AND r.task_id = t.id AND r.id = $4
         JOIN artifact_instances a ON a.run_id = r.id AND a.id = $5
         JOIN librarian_conversations l ON l.user_id = $1
         JOIN task_relations rel ON rel.project_id = p.id AND rel.from_task_id = t.id
         JOIN tasks dest ON dest.id = rel.to_task_id
         JOIN product_artifact_revisions rev ON rev.artifact_id = a.id AND rev.run_id = r.id
         JOIN product_artifact_revisions prev ON prev.id = rev.predecessor_id
         JOIN product_task_materials m ON m.task_id = t.id AND m.run_id = r.id AND m.revision_id = rev.id
         JOIN project_package_attachments att ON att.project_id = p.id
         JOIN package_installs pkg ON pkg.id = att.package_install_id
         WHERE p.id = $2`,
        [userId, projectId, taskId, runId, artifactId],
      );
    const prior = (await legacy()).rows;

    expect(prior).toEqual([
      expect.objectContaining({
        attachment: attachmentId,
        artifact_revision: latestRevisionId,
        dependent_project: dependentProjectId,
        predecessor: firstRevisionId,
        relation: relationId,
        resolved_revision: packageCommit,
        task: taskId,
      }),
    ]);
    const journal = JSON.parse(
      await readFile("./lib/db/migrations/meta/_journal.json", "utf8"),
    ) as { entries: { tag: string }[] };
    const start = journal.entries.findIndex((entry) => entry.tag === from);
    const end = journal.entries.findIndex(
      (entry) => entry.tag === beforeCapture,
    );

    expect(end - start).toBe(7);
    for (const { tag } of journal.entries.slice(start + 1, end + 1))
      await applyMainMigration(database.db, tag);
    const discussionId = randomUUID();
    const promptId = randomUUID();
    const oldReply = randomUUID();
    const turnId = randomUUID();

    await database.pool.query(
      "INSERT INTO space_discussions(id,scope_kind,owner_user_id,created_by_user_id,title) VALUES($1,'unbound',$2,$2,'Retained discussion')",
      [discussionId, userId],
    );
    await database.pool.query(
      "INSERT INTO space_discussion_messages(id,discussion_id,seq,role,author_user_id,scope_generation,context_epoch,body) VALUES($1,$2,1,'user',$3,1,1,'Earlier question')",
      [promptId, discussionId, userId],
    );
    await database.pool.query(
      "INSERT INTO space_discussion_turns(id,discussion_id,trigger_message_id,requested_by_user_id,status,scope_generation,context_epoch) VALUES($1,$2,$3,$4,'completed',1,1)",
      [turnId, discussionId, promptId, userId],
    );
    await database.pool.query(
      "INSERT INTO space_discussion_messages(id,discussion_id,seq,role,turn_id,scope_generation,context_epoch,body) VALUES($1,$2,2,'assistant',$3,1,1,'Pre-capture response')",
      [oldReply, discussionId, turnId],
    );
    const remaining = journal.entries.slice(end + 1);

    expect(remaining[0]?.tag).toBe("0427_space_review_hardening");
    for (const { tag } of remaining)
      await database.db.transaction((tx) => applyMainMigration(tx, tag));
    const { listSpaceDiscussionMessages } = await import("../conversations");
    const visible = await listSpaceDiscussionMessages(
      database.db,
      {
        id: userId,
        role: "member",
        accountStatus: "active",
        mustChangePassword: false,
        name: "Legacy reader",
        email: "legacy-owner@example.test",
      },
      discussionId,
    );

    expect(visible.items).toEqual([
      expect.objectContaining({
        id: promptId,
        body: "Earlier question",
        restricted: false,
      }),
      expect.objectContaining({ id: oldReply, body: "", restricted: true }),
    ]);
    expect((await legacy()).rows).toEqual(prior);
    expect(
      (
        await database.pool.query(
          "SELECT space_id, initiative_id FROM task_relations WHERE id = $1",
          [relationId],
        )
      ).rows,
    ).toEqual([{ space_id: null, initiative_id: null }]);
    expect(
      (await database.pool.query("SELECT count(*)::int AS count FROM spaces"))
        .rows,
    ).toEqual([{ count: 0 }]);
    expect(
      (
        await database.pool.query(
          "SELECT count(*)::int AS count FROM space_release_observations",
        )
      ).rows,
    ).toEqual([{ count: 0 }]);
  } finally {
    await database.stop();
  }
}, 120_000);
