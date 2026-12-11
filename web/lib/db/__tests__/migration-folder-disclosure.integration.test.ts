import { randomUUID } from "node:crypto";

import { expect, it } from "vitest";

import { visibleLibrarianTurnSources } from "@/lib/librarian/disclosed-context";
import { listPersonalMemory } from "@/lib/librarian/memory";
import { listSpaceDiscussionMessages } from "@/lib/spaces/conversations";
import { issueSpaceLibrarianTurnToken } from "@/lib/spaces/turn-authority";
import { seedProject, seedRun } from "@/test-support/execution-host-seed";
import {
  seedActiveUser,
  seedLibrarianTurn,
} from "@/test-support/librarian-seed";
import {
  applyMainMigration,
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDbUpTo,
} from "@/test-support/pg-container";

it("conceals identified legacy folder consumers and preserves an independently captured empty listing", async () => {
  const database = await startMainPostgresTestDbUpTo(
    { databaseName: "folder_source_upgrade" },
    "0497_knowledge_persistence_guards",
  );
  const { db, pool } = database;

  try {
    await declareCurrentTestDatabaseWriter(database);
    const userId = await seedActiveUser(db);
    const projectId = await seedProject(db);
    const oldRun = await seedRun(db, { projectId });
    const emptyRun = await seedRun(db, { projectId });
    const oldTurn = await seedLibrarianTurn(db, userId);
    const nextTurn = await seedLibrarianTurn(db, userId);
    const independentTurn = await seedLibrarianTurn(db, userId);
    const pageReaderTurn = await seedLibrarianTurn(db, userId);
    const summary = randomUUID();

    await pool.query(
      `INSERT INTO knowledge_navigation_receipts(run_id,librarian_turn_id,operation,selection,"references") VALUES
        ($1,NULL,'folders','{"path":""}','[]'),($2,NULL,'folders','{"path":"","folderSourcesVersion":1}','[]'),
        (NULL,$3,'folders','{"path":""}','[]'),(NULL,$4,'search','{}','[]')`,
      [oldRun, emptyRun, oldTurn, independentTurn],
    );
    await pool.query(
      `INSERT INTO librarian_messages(id,conversation_id,segment_id,seq,author_kind,body,turn_id)
       SELECT $1,conversation_id,segment_id,1,'librarian','A folder name',id FROM librarian_turns WHERE id=$2`,
      [randomUUID(), oldTurn],
    );
    await pool.query(
      `INSERT INTO librarian_segment_summaries(id,segment_id,revision,from_seq,to_seq,content,forget_generation,history_generation)
       SELECT $1,segment_id,1,1,1,'{}',0,0 FROM librarian_turns WHERE id=$2`,
      [summary, oldTurn],
    );
    await pool.query(
      "UPDATE librarian_context_snapshots SET summary_revisions=jsonb_build_object($1::text,1) WHERE turn_id=$2",
      [summary, nextTurn],
    );
    const directPage = randomUUID();
    const acceptedPage = randomUUID();
    const ownerPage = randomUUID();
    const priorPage = randomUUID();
    const card = randomUUID();

    await pool.query(
      `INSERT INTO librarian_memory_items(id,user_id,kind,content,scope,origin)
       VALUES($1,$4,'fact','Direct copy','general','explicit'),($2,$4,'fact','Reviewed copy','general','accepted_suggestion'),
         ($3,$4,'fact','Owner note','general','explicit')`,
      [directPage, acceptedPage, ownerPage, userId],
    );
    await pool.query(
      "INSERT INTO librarian_memory_item_revisions(item_id,revision,content) SELECT id,1,content FROM librarian_memory_items WHERE user_id=$1",
      [userId],
    );
    await pool.query(
      `INSERT INTO librarian_cards(id,conversation_id,segment_id,kind,status,target,payload,payload_digest,requires_owner,expires_at)
       SELECT $1,conversation_id,segment_id,'memory_suggestion','accepted','{}','{"action":"memory_suggest"}','test',true,now()
       FROM librarian_turns WHERE id=$2`,
      [card, oldTurn],
    );
    await pool.query(
      `INSERT INTO librarian_operations(id,conversation_id,segment_id,turn_id,idempotency_key,kind,request_digest,target,status,result)
       SELECT gen_random_uuid()::text,t.conversation_id,t.segment_id,t.id,o.key,o.kind,'test','{}','succeeded',o.result
       FROM (VALUES
         ($1::text,'remember','memory_remember',jsonb_build_object('statusCode',201,'body',jsonb_build_object('itemId',$2::text))),
         ($1,'propose','card_propose',jsonb_build_object('statusCode',201,'body',jsonb_build_object('cardId',$3::text))),
         ($4,'card:'||$3,'card_decide',jsonb_build_object('statusCode',200,'body',
           jsonb_build_object('cardId',$3,'status','accepted','memoryItemId',$5::text)))
       ) o(turn_id,key,kind,result) JOIN librarian_turns t ON t.id=o.turn_id`,
      [oldTurn, directPage, card, independentTurn, acceptedPage],
    );
    await pool.query(
      "UPDATE librarian_context_snapshots SET memory_item_revisions=jsonb_build_object($1::text,1) WHERE turn_id=$2",
      [acceptedPage, pageReaderTurn],
    );
    await pool.query(
      "UPDATE librarian_context_snapshots SET memory_item_revisions=jsonb_build_object($1::text,3) WHERE turn_id=$2",
      [priorPage, oldTurn],
    );
    const discussionId = randomUUID();
    const trigger = randomUUID();
    const reply = randomUUID();
    const spaceTurn = randomUUID();

    await pool.query(
      "INSERT INTO space_discussions(id,scope_kind,owner_user_id,title) VALUES($1,'unbound',$2,'Review')",
      [discussionId, userId],
    );
    await pool.query(
      `INSERT INTO space_discussion_messages(id,discussion_id,seq,role,author_user_id,turn_id,scope_generation,context_epoch,body)
       VALUES($1,$2,1,'user',$3,NULL,1,1,'Browse folders'),($4,$2,2,'assistant',NULL,$5,1,1,'A folder name')`,
      [trigger, discussionId, userId, reply, spaceTurn],
    );
    await pool.query(
      `INSERT INTO space_discussion_turns(id,discussion_id,trigger_message_id,requested_by_user_id,response_message_id,status,scope_generation,context_epoch)
       VALUES($1,$2,$3,$4,$5,'completed',1,1)`,
      [spaceTurn, discussionId, trigger, userId, reply],
    );
    const token = await issueSpaceLibrarianTurnToken(db, {
      turnId: spaceTurn,
      discussionId,
      ownerUserId: userId,
      expiresAt: new Date(Date.now() + 60_000),
    });

    await pool.query(
      `INSERT INTO token_audit_log(id,token_id,on_behalf_of_user_id,space_discussion_turn_id,actor_label,scope_used,endpoint,method,result,status_code)
       VALUES($1,$2,$3,$4,'Space Librarian','knowledge:read','GET /api/v1/ext/knowledge/folders','GET','ok',200)`,
      [randomUUID(), token.tokenId, userId, spaceTurn],
    );
    await applyMainMigration(db, "0498_retained_personal_read_sources");
    const messages = await listSpaceDiscussionMessages(
      db,
      {
        id: userId,
        role: "member",
        accountStatus: "active",
        mustChangePassword: false,
      },
      discussionId,
    );

    expect(messages.items.find(({ id }) => id === reply)).toMatchObject({
      body: "",
      restricted: true,
    });
    expect(messages.items.find(({ id }) => id === trigger)).toMatchObject({
      body: "Browse folders",
      restricted: false,
    });
    const memory = await listPersonalMemory(userId, db);

    expect(memory.items.find(({ id }) => id === directPage)).toMatchObject({
      content: "",
      excludedReason: "source_unavailable",
    });
    expect(memory.items.find(({ id }) => id === acceptedPage)).toMatchObject({
      content: "",
      excludedReason: "source_unavailable",
    });
    expect(memory.items.find(({ id }) => id === ownerPage)).toMatchObject({
      content: "Owner note",
      excludedReason: null,
    });
    const accepted = await pool.query(
      "SELECT source_refs FROM librarian_memory_items WHERE id=$1",
      [acceptedPage],
    );

    expect(accepted.rows[0].source_refs).toEqual(
      expect.arrayContaining([
        { kind: "unknown_folder_sources", projectId: null, turnId: oldTurn },
        {
          kind: "personal_revision",
          projectId: null,
          itemId: priorPage,
          revision: 3,
        },
      ]),
    );
    expect(
      await visibleLibrarianTurnSources(db, userId, [
        oldTurn,
        nextTurn,
        independentTurn,
        pageReaderTurn,
      ]),
    ).toEqual(
      new Map([
        [oldTurn, null],
        [nextTurn, null],
        [independentTurn, []],
        [pageReaderTurn, null],
      ]),
    );
    const captures = await pool.query<{ id: string; state: string | null }>(
      "SELECT id,knowledge_access->>'state' AS state FROM runs WHERE id=ANY($1)",
      [[oldRun, emptyRun]],
    );

    expect(captures.rows.find(({ id }) => id === oldRun)?.state).toBe(
      "unknown",
    );
    expect(captures.rows.find(({ id }) => id === emptyRun)?.state).not.toBe(
      "unknown",
    );
  } finally {
    await database.stop();
  }
}, 180_000);
