import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import {
  inspectKnowledgeProposal,
  listKnowledgeProposals,
} from "@/lib/brain/knowledge-proposal-read";
import {
  createKnowledgeProposal,
  reviewKnowledgeProposal,
} from "@/lib/brain/knowledge-proposals";
import { contentDigest, sha256 } from "@/lib/evaluations/digest";
import { readScratchEvidence } from "@/lib/knowledge-learning/scratch-evidence";
import {
  seedProject,
  seedScratchRun,
} from "@/test-support/execution-host-seed";
import {
  addProjectMember,
  seedActiveUser,
} from "@/test-support/librarian-seed";
import { startMainAndBrainPostgresTestDb } from "@/test-support/pg-container";

let database: StartedPostgresTestDb;

vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));

beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", "scratch-evidence-integration-fixture");
  database = await startMainAndBrainPostgresTestDb({
    databaseName: "scratch_evidence_guards",
  });
}, 180_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await database?.stop();
});

async function seedConversation() {
  const userId = await seedActiveUser(database.db);
  const projectId = await seedProject(database.db);

  await addProjectMember(database.db, { projectId, userId, role: "owner" });
  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [projectId],
  );
  const { runId } = await seedScratchRun(database.db, {
    projectId,
    createdByUserId: userId,
  });

  return { runId, userId, projectId };
}

async function addMessage(
  runId: string,
  userId: string,
  sequence: number,
  content: string,
) {
  const id = randomUUID();

  await database.pool.query(
    `INSERT INTO run_messages(id,run_id,sequence,role,sender_user_id,content,delivery)
     VALUES($1,$2,$3,'user',$4,$5,'prompted')`,
    [id, runId, sequence, userId, content],
  );

  return {
    id,
    identity: "message:" + id,
    kind: "message",
    digest: sha256(content),
  };
}

it("shows private source evidence without protecting the Run or disclosing it to another project owner", async () => {
  const actor = await seedConversation();
  const anotherUserId = await seedActiveUser(database.db);

  await addProjectMember(database.db, {
    projectId: actor.projectId,
    userId: anotherUserId,
    role: "owner",
  });
  const message = await addMessage(
    actor.runId,
    actor.userId,
    1,
    "Owner evidence.",
  );
  const read = (userId: string, runId: string) =>
    database.db.transaction((tx) =>
      readScratchEvidence(tx, { userId, runId }, "personal", {
        messageId: message.id,
      }),
    );

  expect(await read(actor.userId, actor.runId)).toMatchObject([message]);
  expect(
    (
      await database.pool.query(
        "SELECT personal_memory_protected_at FROM scratch_runs WHERE run_id=$1",
        [actor.runId],
      )
    ).rows[0].personal_memory_protected_at,
  ).toBeNull();
  const unavailable = {
    code: "PRECONDITION",
    details: { reason: "run_unavailable" },
  };

  await expect(read(anotherUserId, actor.runId)).rejects.toMatchObject(
    unavailable,
  );
  await expect(read(actor.userId, randomUUID())).rejects.toMatchObject(
    unavailable,
  );

  await database.pool.query(
    "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",
    [actor.projectId, actor.userId],
  );
  await expect(read(actor.userId, actor.runId)).rejects.toMatchObject(
    unavailable,
  );
});

it("conceals Scratch proposals in list and exact read when any retained evidence is private or malformed", async () => {
  const { projectId, runId, userId } = await seedConversation();
  const privateMessage = await addMessage(
    runId,
    userId,
    1,
    "Private evidence.",
  );

  await database.pool.query(
    "UPDATE scratch_runs SET visibility='project' WHERE run_id=$1",
    [runId],
  );
  const sharedMessage = await addMessage(runId, userId, 2, "Shared evidence.");
  const changedMessage = await addMessage(runId, userId, 3, "Earlier passage.");
  const owner = { kind: "project", projectId } as const;
  const principal = { kind: "user", userId } as const;
  const proposal = await createKnowledgeProposal(database.db, {
    kind: "knowledge_add",
    owner,
    principal,
    idempotencyKey: randomUUID(),
    draft: {
      title: "Capture the verified evidence",
      kind: "lesson",
      assertion: "Keep the signed result with the acceptance record.",
      basis: "inferred",
      evidence: [],
      missingEvidence: [
        {
          state: "unknown",
          reason: "Fixture retains the native evidence receipt.",
        },
      ],
      limitations: [],
    },
  });
  const episodeKey = contentDigest({ runId, source: sharedMessage.identity });

  await database.pool.query(
    `INSERT INTO brain_lesson_extractions(project_id,run_id,episode_key,candidate_slot,proposal_id,state,candidate)
     VALUES($1,$2,$3,0,$4,'ready',$5::jsonb)`,
    [
      projectId,
      runId,
      episodeKey,
      proposal.id,
      JSON.stringify({ evidence: [sharedMessage, changedMessage] }),
    ],
  );
  const read = () =>
    inspectKnowledgeProposal(database.db, principal, proposal.id);
  const list = () =>
    listKnowledgeProposals(database.db, principal, { owner, limit: 20 });
  const excluded = {
    code: "PRECONDITION",
    details: { reason: "knowledge_reference_unavailable" },
  };

  await expect(read()).resolves.toBeDefined();
  expect((await list()).items.map(({ id }) => id)).toContain(proposal.id);

  const { runId: parentId } = await seedScratchRun(database.db, {
    projectId,
    createdByUserId: userId,
  });
  const parentMessage = await addMessage(
    parentId,
    userId,
    1,
    "Starting request.",
  );

  await database.pool.query(
    "INSERT INTO scratch_turn_checkpoints(run_id,source_message_id,ordinal,checkpoint_commit) VALUES($1,$2,1,$3)",
    [parentId, parentMessage.id, "a".repeat(40)],
  );
  await database.pool.query(
    "UPDATE scratch_runs SET branch_source_run_id=$2,branch_source_message_id=$3 WHERE run_id=$1",
    [runId, parentId, parentMessage.id],
  );
  await expect(read()).rejects.toMatchObject(excluded);
  expect((await list()).items.map(({ id }) => id)).not.toContain(proposal.id);
  await expect(
    database.db.transaction((tx) =>
      readScratchEvidence(tx, { userId, runId }, "project", {
        messageId: sharedMessage.id,
      }),
    ),
  ).rejects.toMatchObject({ code: "PRECONDITION" });
  await database.pool.query(
    "UPDATE scratch_runs SET visibility='project' WHERE run_id=$1",
    [parentId],
  );
  await expect(read()).resolves.toBeDefined();

  await database.pool.query("UPDATE run_messages SET content=$2 WHERE id=$1", [
    changedMessage.id,
    "Revised passage.",
  ]);
  for (const evidence of [
    [sharedMessage, changedMessage],
    [sharedMessage, privateMessage],
    [{ kind: "message", identity: privateMessage.identity }, sharedMessage],
    [],
  ]) {
    await database.pool.query(
      "UPDATE brain_lesson_extractions SET candidate=$2::jsonb WHERE proposal_id=$1",
      [proposal.id, JSON.stringify({ evidence })],
    );

    expect((await list()).items.map(({ id }) => id)).not.toContain(proposal.id);
    await expect(read()).rejects.toMatchObject(excluded);
    await expect(
      reviewKnowledgeProposal(database.db, {
        principal,
        proposalId: proposal.id,
        expectedRevision: 1,
        decision: "accept",
        idempotencyKey: randomUUID(),
        reason: "Verify that retained sources still authorize review.",
      }),
    ).rejects.toMatchObject(excluded);
  }
});
