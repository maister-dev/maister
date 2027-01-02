import type { StartedPostgresTestDb } from "./pg-container";
import type { Db } from "@/lib/execution-host/db";
import type { ChangeOwner } from "@/lib/agent-conversations/change-contract";
import type { ConversationScope } from "@/lib/agent-conversations/inputs";

import { randomUUID } from "node:crypto";

export async function seedHistoricalThread(database: StartedPostgresTestDb) {
  const db: Db = database.db;
  const { pool } = database;
  const { seedCompletedAgentAttempt } =
    await import("@/test-support/agent-completion");
  const { privateSessionFixture, commitConversationWrite } =
    await import("@/test-support/project-agent-conversation");
  const { assembleCompletedEvidence } =
    await import("@/lib/agent-conversations/evidence");
  const { selectedKnowledge } =
    await import("@/lib/agent-conversations/knowledge-context");
  const { insertPrivateTurn } = await import("@/lib/agent-conversations/store");
  const anchor = await seedCompletedAgentAttempt(database);
  const { projectId, agentId, userId, taskId, runId } = anchor;
  const fixture = await privateSessionFixture(database, {
    ...anchor,
    snapshot: {
      version: 1,
      agentId,
      packageName: agentId.split(":")[0],
      packageInstallId: "pkg-1",
      definitionSha256: "a".repeat(64),
      displayName: "Designer",
      packageVersion: "v1",
      packageRevision: "commit-1",
    },
  });
  const hitlId = randomUUID();

  await pool.query(
    `INSERT INTO hitl_requests
    (id,run_id,step_id,kind,prompt,schema,response,answer_attribution,responded_at,additional_note)
    VALUES($1,$2,'review','form','Approve?','{}','"yes"',$3,now(),'PRIVATE one-off exception')`,
    [
      hitlId,
      runId,
      { version: 1, answeredVia: "session", ownerUserId: userId },
    ],
  );
  const { manifest, sources } = await assembleCompletedEvidence(db, anchor);
  const result = sources.find((source) => source.kind === "result");

  if (!result) throw new Error("Expected a retained result");
  const actor = { userId, projectId, agentId };
  const openThread = async (
    memory?: Extract<ConversationScope, { kind: "memory" }>,
  ): Promise<ChangeOwner> => {
    const context = memory
      ? await db.transaction((tx) =>
          selectedKnowledge(
            tx,
            { ...actor, agentLinkId: fixture.linkId },
            memory,
          ),
        )
      : { manifest };
    const { conversationId, runId: turnId } = await db.transaction((tx) =>
      insertPrivateTurn(tx, {
        ownerUserId: userId,
        projectId,
        sourceAgentId: agentId,
        agentLinkId: fixture.linkId,
        activity: fixture.snapshot,
        profile: anchor.primary.projectAgentProfile,
        configuration: null,
        resolution: {
          runnerId: fixture.runner.id,
          runnerSnapshot: fixture.runner,
          capabilityAgent: "codex",
          runnerResolutionTier: "platformDefault",
          isolationDecision: fixture.capture.slots[0],
        },
        receipt: { key: randomUUID(), digest: "a".repeat(64) },
        envelope: {
          version: 1,
          kind: "new",
          question: "PRIVATE reason?",
          scope: memory ?? { kind: "completed_attempt", taskId, runId },
          references: [],
        },
        manifest: context.manifest,
      }),
    );

    await commitConversationWrite(database, async (client) => {
      await client.query("UPDATE runs SET status='Running' WHERE id=$1", [
        turnId,
      ]);
      await client.query(
        "UPDATE project_agent_conversation_turns SET disposition='running',exec_deadline_at=now()+interval '2 minutes' WHERE run_id=$1",
        [turnId],
      );
      await client.query("UPDATE runs SET status='Done' WHERE id=$1", [turnId]);
      await client.query(
        `UPDATE project_agent_conversation_turns SET disposition='answered',answer_payload=$2,
        settled_at=now(),released_at=now() WHERE run_id=$1`,
        [
          turnId,
          {
            version: 1,
            facts: [],
            rationale: [],
            interpretations: [],
            suggestions: [],
            generalAdvice: null,
            clarification: null,
            missingEvidence: ["No recorded reason"],
          },
        ],
      );
    });
    return { ...actor, conversationId, turnId };
  };
  const owner = await openThread();
  const { conversationId, turnId } = owner;

  return {
    db,
    anchor,
    fixture,
    hitlId,
    sources,
    result,
    owner,
    openThread,
    actor,
    sourceHandles: [result.handle],
    conversationId,
    turnId,
    ...actor,
    taskId,
    runId,
  };
}

export async function seedReviewableTurn(database: StartedPostgresTestDb) {
  const seeded = await seedHistoricalThread(database);

  await database.pool.query(
    "UPDATE project_members SET role='admin' WHERE user_id=$1 AND project_id=$2",
    [seeded.userId, seeded.projectId],
  );
  await database.pool.query(
    "INSERT INTO agent_memory_cutover(generation) VALUES (1) ON CONFLICT DO NOTHING",
  );
  await database.pool.query(
    "UPDATE agent_project_links SET memory_enabled=true,memory_write_policy='auto' WHERE id=$1",
    [seeded.fixture.linkId],
  );

  return seeded;
}
