import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { expect, it } from "vitest";

import { contentDigest, sha256 } from "@/lib/evaluations/digest";
import {
  librarianSummaryReceiptId,
  readLibrarianMemorySources,
} from "@/lib/librarian/disclosed-context";
import { personalMemoryDependenciesReadable } from "@/lib/personal-memory/dependencies";
import { seedProject, seedRun } from "@/test-support/execution-host-seed";
import {
  addProjectMember,
  seedActiveUser,
  seedLibrarianTurn,
} from "@/test-support/librarian-seed";
import {
  applyMainMigration,
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDbUpTo,
} from "@/test-support/pg-container";

it("preserves a verified owner's passage and conceals predecessor lessons with incomplete source history", async () => {
  const database = await startMainPostgresTestDbUpTo(
    { databaseName: "personal_scratch_lineage_upgrade" },
    "0498_knowledge_persistence_guards",
  );
  const { db, pool } = database;

  try {
    await declareCurrentTestDatabaseWriter(database);
    const userId = await seedActiveUser(db);
    const projectId = await seedProject(db);

    await addProjectMember(db, { projectId, userId, role: "member" });
    const runId = await seedRun(db, {
      runKind: "scratch",
      projectId,
      createdByUserId: userId,
    });

    await pool.query(
      `INSERT INTO scratch_runs(run_id,project_id,initial_prompt,base_branch,base_commit,created_by_user_id,visibility)
       VALUES($1,$2,'Report','main','abc1234',$3,'private')`,
      [runId, projectId, userId],
    );
    const sourceId = randomUUID();

    await pool.query(
      "INSERT INTO librarian_memory_items(id,user_id,kind,content,scope,origin) VALUES($1,$2,'fact','Original','general','explicit')",
      [sourceId, userId],
    );
    await pool.query(
      "INSERT INTO librarian_memory_item_revisions(item_id,revision,content) VALUES($1,1,'Original')",
      [sourceId],
    );
    await pool.query(
      `INSERT INTO librarian_memory_read_receipts(user_id,consumer_kind,consumer_id,turn_id,item_id,revision,forget_generation)
       VALUES($1,'scratch',$2,$3,$4,1,0)`,
      [userId, runId, randomUUID(), sourceId],
    );

    const seedPublished = async (
      role: "user" | "assistant",
      content: string,
    ) => {
      const messageId = randomUUID();
      const itemId = randomUUID();
      const key = contentDigest({ runId, identity: "message:" + messageId });
      const digest = sha256(content);

      await pool.query(
        "INSERT INTO run_messages(id,run_id,sequence,role,content,sender_user_id) VALUES($1,$2,$3,$4,$5,$6)",
        [
          messageId,
          runId,
          role === "user" ? 1 : 2,
          role,
          content,
          role === "user" ? userId : null,
        ],
      );
      await pool.query(
        `INSERT INTO librarian_memory_items(id,user_id,kind,content,scope,origin,source_refs)
         VALUES($1,$2,'fact',$3,'general','explicit',$4)`,
        [
          itemId,
          userId,
          content,
          JSON.stringify([
            { scratchRunId: runId, evidenceKey: key, digest, projectId },
          ]),
        ],
      );
      await pool.query(
        "INSERT INTO librarian_memory_item_revisions(item_id,revision,content) VALUES($1,1,$2)",
        [itemId, content],
      );
      await pool.query(
        `INSERT INTO librarian_scratch_lesson_receipts(user_id,episode_key,candidate_slot,source_run_id,published_item_id,candidate)
         VALUES($1,$2,0,$3,$4,$5)`,
        [
          userId,
          key,
          runId,
          itemId,
          JSON.stringify({
            source: { kind: "message", key, id: messageId, digest },
          }),
        ],
      );

      return itemId;
    };
    const humanId = await seedPublished("user", "Show status first.");
    const derivedId = await seedPublished(
      "assistant",
      "Apply the recalled preference.",
    );
    const firstTurn = await seedLibrarianTurn(db, userId);
    const laterTurn = await seedLibrarianTurn(db, userId);
    const summaryId = randomUUID();

    await pool.query(
      "UPDATE librarian_context_snapshots SET memory_item_revisions=$2 WHERE turn_id=$1",
      [firstTurn, JSON.stringify({ [derivedId]: 1 })],
    );
    await pool.query(
      `INSERT INTO librarian_messages(id,conversation_id,segment_id,seq,author_kind,body,turn_id)
       SELECT $2,conversation_id,segment_id,1,'librarian','Answer based on the recalled page',id FROM librarian_turns WHERE id=$1`,
      [firstTurn, randomUUID()],
    );
    await pool.query(
      `INSERT INTO librarian_segment_summaries(id,segment_id,revision,from_seq,to_seq,content,forget_generation,history_generation)
       SELECT $2,segment_id,1,1,1,'{"decisions":[],"proposals":[],"uncertainties":[]}',0,0 FROM librarian_turns WHERE id=$1`,
      [firstTurn, summaryId],
    );
    await pool.query(
      "UPDATE librarian_context_snapshots SET summary_revisions=$2 WHERE turn_id=$1",
      [laterTurn, JSON.stringify({ [summaryId]: 1 })],
    );

    await applyMainMigration(db, "0499_retained_personal_read_sources");
    const historical = [
      firstTurn,
      librarianSummaryReceiptId(summaryId),
      laterTurn,
    ];
    const permitted = await readLibrarianMemorySources(db, userId, historical);

    expect(historical.map((consumer) => permitted.get(consumer))).toEqual([
      null,
      null,
      null,
    ]);
    const grants = await db.execute(sql`
      SELECT i.id,${personalMemoryDependenciesReadable(sql`i.source_refs`, sql`i.user_id`)} AS readable,i.source_refs
      FROM librarian_memory_items i WHERE i.id IN (${humanId},${derivedId})
    `);

    expect(grants.rows.find((row) => row.id === humanId)).toMatchObject({
      readable: true,
    });
    expect(grants.rows.find((row) => row.id === derivedId)).toMatchObject({
      readable: false,
      source_refs: expect.arrayContaining([
        {
          kind: "personal_revision",
          projectId: null,
          itemId: sourceId,
          revision: 1,
        },
      ]),
    });
  } finally {
    await database.stop();
  }
}, 180_000);
