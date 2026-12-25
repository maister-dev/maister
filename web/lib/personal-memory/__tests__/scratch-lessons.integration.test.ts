import type { Server } from "node:http";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

import AdmZip from "adm-zip";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";

import { parseAgentMemoryMutation } from "@/lib/agent-memory-vault/commands";
import { agentMemoryVaultLimits } from "@/lib/agent-memory-vault/limits";
import { applyVaultMutation } from "@/lib/agent-memory-vault/store";
import { fakeEmbeddingClient } from "@/lib/brain/__tests__/helpers";
import { retainedRestrictions } from "@/lib/brain/ambient-evidence";
import { pgVectorRecallRanker } from "@/lib/brain/recall-ranker";
import { retain } from "@/lib/brain/retain";
import {
  claimAssignment,
  completeAssignment,
  createAssignment,
  ensureUserActor,
} from "@/lib/assignments/service";
import { inspectKnowledgeProposal } from "@/lib/brain/knowledge-proposal-read";
import {
  createKnowledgeProposal,
  reviewKnowledgeProposal,
} from "@/lib/brain/knowledge-proposals";
import {
  applyWorkspaceSnapshot,
  exportWorkspaceSnapshot,
  previewWorkspaceSnapshot,
} from "@/lib/brain/knowledge-snapshot";
import { getKnowledgeWitnessContent } from "@/lib/brain/knowledge-witnesses";
import {
  dispatchDomainEvents,
  ensureConsumerRows,
} from "@/lib/domain-events/dispatch";
import { memoryHarvestConsumer } from "@/lib/domain-events/memory-harvest";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { sha256 } from "@/lib/evaluations/digest";
import {
  createGateResult,
  markGateFailed,
  markGatePassed,
} from "@/lib/flows/graph/gate-store";
import { claimTakeover, recordTakeoverReturn } from "@/lib/flows/graph/ledger";
import {
  previewTaskRunLessons,
  readAuthorizedTaskEvidence,
  submitTaskRunLessons,
} from "@/lib/knowledge-learning/project-lessons";
import { decideLibrarianCard } from "@/lib/librarian/card-decisions";
import { retrieveLibrarianContext } from "@/lib/librarian/retrieval";
import {
  openPersonalMemoryPage,
  searchPersonalMemoryPages,
} from "@/lib/personal-memory/page-reader";
import {
  editPersonalMemory,
  forgetPersonalMemory,
  listPersonalMemory,
  memoryContentDigest,
  rememberPersonalMemory,
} from "@/lib/librarian/memory";
import {
  inspectPersonalScratchLesson,
  listPrivateScratchLessonCards,
  previewPersonalScratchLessons,
  runPrivateScratchLessonSweep,
  submitPersonalScratchLessons,
} from "@/lib/personal-memory/scratch-lessons";
import { updateScratchRunVisibility } from "@/lib/scratch-runs/visibility-service";
import {
  seedProject,
  seedRun,
  seedScratchRun,
} from "@/test-support/execution-host-seed";
import {
  addProjectMember,
  seedActiveUser,
} from "@/test-support/librarian-seed";
import { startMainAndBrainPostgresTestDb } from "@/test-support/pg-container";

let instance: StartedPostgresTestDb;
let provider: Server;
let providerCalls = 0;
const providerHolds = new Map<
  string,
  { started: () => void; release: Promise<void> }
>();

vi.mock("@/lib/db/client", () => ({ getDb: () => instance.db }));

beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", "scratch-lessons-fixture-secret");
  instance = await startMainAndBrainPostgresTestDb({
    databaseName: "personal_scratch_lessons",
  });
  provider = createServer(async (req, res) => {
    providerCalls++;
    const chunks: Uint8Array[] = [];

    for await (const chunk of req) chunks.push(chunk);
    const request = z
      .object({ messages: z.array(z.object({ content: z.string() })).min(1) })
      .parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    const packet = z
      .array(z.object({ identity: z.string(), excerpt: z.string() }))
      .parse(
        JSON.parse(request.messages.at(-1)!.content.split("\n\n").at(-1)!),
      );
    const hold = providerHolds.get(packet[0]!.identity);

    if (hold) {
      providerHolds.delete(packet[0]!.identity);
      hold.started();
      await hold.release;
    }
    if (packet[0]!.excerpt.includes("Fixture provider rejects this request")) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Fixture rejected input" } }));

      return;
    }
    const decision = {
      title: "Concise check results",
      markdown: packet[0]!.excerpt,
      evidence: [
        packet[0]!.excerpt.includes("Unverifiable fixture decision")
          ? "unavailable-source"
          : packet[0]!.identity,
      ],
    };

    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify(decision) } }],
      }),
    );
  }).listen(0, "127.0.0.1");
  await once(provider, "listening");
  const address = provider.address();

  if (!address || typeof address === "string")
    throw new Error("The local lesson provider did not listen");
  const endpoint = `http://127.0.0.1:${address.port}/v1`;

  await instance.pool.query(
    `INSERT INTO platform_runtime_settings(id, embedding_base_url,embedding_model,embedding_dimensions,distill_base_url,distill_model)
     VALUES('singleton',$1,'embedding-fixture',3,$1,'lesson-fixture')`,
    [endpoint],
  );
}, 180_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  try {
    if (provider)
      await new Promise<void>((resolve, reject) =>
        provider.close((error) => (error ? reject(error) : resolve())),
      );
  } finally {
    await instance?.stop();
  }
});

async function addPrivatePreference(
  projectId: string,
  userId: string,
  content: string,
) {
  const { runId } = await seedScratchRun(instance.db, {
    projectId,
    createdByUserId: userId,
  });
  const messageId = randomUUID();

  await instance.pool.query(
    "INSERT INTO run_messages(id,run_id,sequence,role,sender_user_id,content,delivery) VALUES($1,$2,1,'user',$3,$4,'prompted')",
    [messageId, runId, userId, content],
  );
  await instance.pool.query(
    "UPDATE scratch_runs SET dialog_status='Review' WHERE run_id=$1",
    [runId],
  );

  return { runId, userId, messageId };
}

async function seedTaskLessonRun(userId: string) {
  const projectId = await seedProject(instance.db);
  const taskId = randomUUID();
  const runId = await seedRun(instance.db, {
    projectId,
    runKind: "flow",
    createdByUserId: userId,
    status: "Failed",
  });

  await addProjectMember(instance.db, { projectId, userId, role: "owner" });
  await instance.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [projectId],
  );
  await instance.pool.query(
    "INSERT INTO tasks(id,project_id,number,title,prompt) VALUES($1,$2,1,'Qualify task evidence','Check the review decision')",
    [taskId, projectId],
  );
  await instance.pool.query("UPDATE runs SET task_id=$2 WHERE id=$1", [
    runId,
    taskId,
  ]);

  return { projectId, taskId, runId, userId };
}

it("fences exact task lesson witnesses and review after an inherited vault source grant is revoked", async () => {
  const author = await seedActiveUser(instance.db);
  const reviewer = await seedActiveUser(instance.db);
  const actor = await seedTaskLessonRun(author);
  const vaultProjectId = await seedProject(instance.db);
  const agentId = `fixture:${randomUUID()}`;
  const vaultId = randomUUID();
  const passage = "Base incident handoff on the verified retry decision.";

  for (const userId of [author, reviewer])
    await addProjectMember(instance.db, {
      projectId: vaultProjectId,
      userId,
      role: "owner",
    });
  await addProjectMember(instance.db, {
    projectId: actor.projectId,
    userId: reviewer,
    role: "owner",
  });

  await instance.pool.query(
    `INSERT INTO agents (id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path)
    VALUES($1,'fixture','v1','git',$1,'Lesson vault fixture','none','session','["manual"]','read_only','/tmp/lesson-agent.md')`,
    [agentId],
  );
  await instance.pool.query(
    `INSERT INTO agent_project_links (id,agent_id,project_id,enabled,memory_enabled,can_read_brain)
    VALUES($1,$2,$3,true,true,true)`,
    [randomUUID(), agentId, vaultProjectId],
  );
  await instance.pool.query(
    "INSERT INTO agent_memory_vaults (id,agent_id,project_id) VALUES($1,$2,$3)",
    [vaultId, agentId, vaultProjectId],
  );
  await instance.pool.query(
    "INSERT INTO agent_memory_cutover (singleton,generation) VALUES(true,1) ON CONFLICT DO NOTHING",
  );

  const note = await applyVaultMutation(
    instance.db,
    parseAgentMemoryMutation({
      command: "create",
      path: "/memories/incident.md",
      file_text: passage,
      ifRevisionId: null,
      ifHash: null,
      requestKey: randomUUID(),
    }),
    async () => ({
      vaultId,
      principalKey: `user:${author}`,
      actor: { kind: "human", userId: author },
      sourceProjectIds: [vaultProjectId],
      sourceRestrictions: [],
      writeAdmission: "apply",
      canRead: async () => true,
      capture: async () => {},
    }),
    agentMemoryVaultLimits({}),
  );

  if (note.status !== "applied" || !note.affected[0]?.hash)
    throw new Error("Expected an applied vault revision");

  const { noteId, revisionId, hash } = note.affected[0];

  await instance.pool.query(
    `INSERT INTO agent_memory_injections (
    id,vault_id,run_id,session_key,protocol_version,protocol_sha256,tree,descriptor_digest,rendered_chars,
    application_state,application_receipt_id,index_note_id,index_revision_id)
    VALUES($1,$2,$3,'lesson-session','1',$4,$5,$4,64,'applied',$6,$7,$8)`,
    [
      randomUUID(),
      vaultId,
      actor.runId,
      sha256("lesson fixture"),
      {
        references: [
          {
            kind: "agent_vault_revision_v1",
            vaultId,
            noteId,
            revisionId,
            contentSha256: hash,
          },
        ],
      },
      randomUUID(),
      noteId,
      revisionId,
    ],
  );
  await instance.pool.query(
    `INSERT INTO run_messages(id,run_id,sequence,role,sender_user_id,content,delivery)
    VALUES($1,$2,1,'user',$3,$4,'prompted')`,
    [randomUUID(), actor.runId, author, passage],
  );

  const preview = await previewTaskRunLessons(instance.db, actor);
  const candidateId = z.string().parse(preview.candidates[0]?.candidateId);
  const receipt = await submitTaskRunLessons(instance.db, actor, {
    previewToken: z.string().parse(preview.previewToken),
    idempotencyKey: randomUUID(),
    selected: [{ candidateId }],
  });
  const proposalId = z.string().parse(receipt.items[0]?.reviewId);
  const principal = { kind: "user", userId: reviewer } as const;
  const witness = await instance.pool.query<{ id: string }>(
    `SELECT draft->'evidence'->0->'reference'->>'id' AS id
    FROM brain_proposals WHERE id=$1`,
    [proposalId],
  );
  const witnessId = z.string().parse(witness.rows[0]?.id);

  await expect(
    inspectKnowledgeProposal(instance.db, principal, proposalId),
  ).resolves.toBeDefined();
  await expect(
    getKnowledgeWitnessContent(instance.db, principal, witnessId),
  ).resolves.toContain(passage);
  await instance.pool.query(
    "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",
    [vaultProjectId, reviewer],
  );

  await expect(
    getKnowledgeWitnessContent(instance.db, principal, witnessId),
  ).rejects.toMatchObject({
    details: { reason: "knowledge_reference_unavailable" },
  });
  await expect(
    inspectKnowledgeProposal(instance.db, principal, proposalId),
  ).rejects.toMatchObject({
    details: { reason: "knowledge_reference_unavailable" },
  });
  await expect(
    reviewKnowledgeProposal(instance.db, {
      proposalId,
      principal,
      expectedRevision: 1,
      decision: "accept",
      reason: "Review guarded source",
      idempotencyKey: randomUUID(),
    }),
  ).rejects.toMatchObject({
    details: { reason: "knowledge_reference_unavailable" },
  });
});

it("advances task harvest to the next project after a Run loses a source grant", async () => {
  const userId = await seedActiveUser(instance.db);
  const withheld = await seedTaskLessonRun(userId);
  const eligible = await seedTaskLessonRun(userId);
  const sourceProject = await seedProject(instance.db);
  const consumers = [memoryHarvestConsumer];

  await addProjectMember(instance.db, {
    projectId: sourceProject,
    userId,
    role: "member",
  });
  await instance.pool.query("UPDATE runs SET knowledge_access=$2 WHERE id=$1", [
    withheld.runId,
    {
      schemaVersion: 2,
      state: "complete",
      generation: 1,
      restrictions: [{ kind: "project_visibility", projectId: sourceProject }],
    },
  ]);
  await ensureConsumerRows(instance.db, consumers);
  for (const { projectId, runId, taskId } of [withheld, eligible]) {
    await instance.pool.query(
      "UPDATE projects SET lesson_suggestion_generation=$2,lesson_suggestion_enabled_at=now() WHERE id=$1",
      [projectId, randomUUID()],
    );
    await instance.pool.query(
      "INSERT INTO run_messages(id,run_id,sequence,role,sender_user_id,content,delivery) VALUES($1,$2,1,'user',$3,$4,'prompted')",
      [
        randomUUID(),
        runId,
        userId,
        "Include the relevant check result in the handoff.",
      ],
    );
    // The application clock may trail the database that committed the opt-in.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - 60_000 });
    try {
      await emitDomainEvent({
        db: instance.db,
        kind: "run.failed",
        projectId,
        runId,
        taskId,
        actor: { type: "system", id: null },
        parentRunId: null,
        cause: { code: null, reason: "fixture_failed", source: "operator" },
        payload: { runId, taskId, runKind: "flow", flowId: null },
      });
    } finally {
      vi.useRealTimers();
    }
  }
  await instance.pool.query(
    "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",
    [sourceProject, userId],
  );
  await expect(
    previewTaskRunLessons(instance.db, withheld),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "knowledge_reference_unavailable" },
  });

  const result = await dispatchDomainEvents({ db: instance.db, consumers });

  expect(result).toMatchObject({ failures: 0, totalDispatched: 2 });
  const published = await instance.pool.query(
    "SELECT DISTINCT run_id FROM brain_lesson_extractions WHERE run_id=ANY($1::text[]) AND proposal_id IS NOT NULL",
    [[withheld.runId, eligible.runId]],
  );

  expect(published.rows).toEqual([{ run_id: eligible.runId }]);
});

it("selects late native rework and a corrected passing gate as one episode and opens evidence beyond the packet", async () => {
  const userId = await seedActiveUser(instance.db);
  const actor = await seedTaskLessonRun(userId);
  const { runId, projectId, taskId } = actor;
  const firstMessage = randomUUID();
  const failedAttempt = randomUUID();
  const correctedAttempt = randomUUID();
  const nodeId = "implement";
  const baseRef = "a".repeat(40);
  const headRef = "b".repeat(40);

  await instance.pool.query(
    `INSERT INTO run_messages(id,run_id,sequence,role,sender_user_id,content,delivery,created_at)
    SELECT CASE WHEN n=1 THEN $1 ELSE gen_random_uuid()::text END,$2,n,'user',$3,'Routine conversation ' || n,'prompted',
      '2026-01-01T12:00:00Z'::timestamptz + n * interval '1 second' FROM generate_series(1,15) AS n`,
    [firstMessage, runId, userId],
  );
  await instance.pool.query(
    `INSERT INTO node_attempts(id,run_id,node_id,node_type,attempt,status,completion_git_anchor)
    VALUES($1,$2,$3,'cli',1,'Failed',jsonb_build_object('head',$4::text,'base',$4::text,'state','verified'))`,
    [failedAttempt, runId, nodeId, baseRef],
  );
  const failed = await createGateResult({
    db: instance.db,
    runId,
    nodeAttemptId: failedAttempt,
    gateId: "parity",
    kind: "command_check",
    mode: "blocking",
  });

  await markGateFailed(failed.id, undefined, instance.db);
  const ownerActor = await ensureUserActor({
    db: instance.db,
    projectId,
    userId,
  });
  const { takeover, assignment } = await instance.db.transaction(async (db) => {
    const takeover = await claimTakeover({
      runId,
      nodeId,
      userId,
      nodeType: "cli",
      decision: "failed_rework_claim",
      claimHeadSha: baseRef,
      db,
    });
    const assignment = await createAssignment({
      db,
      projectId,
      runId,
      taskId,
      nodeId,
      nodeAttemptId: takeover.id,
      actionKind: "manual_takeover",
      title: "Rework claim",
      createdByActorId: ownerActor.id,
    });

    await claimAssignment({
      db,
      assignmentId: assignment.id,
      actorId: ownerActor.id,
    });
    await emitDomainEvent({
      db,
      kind: "run.rework_claimed",
      projectId,
      taskId,
      runId,
      actor: { type: "user", id: userId },
      payload: {
        runId,
        ownerUserId: userId,
        originStatus: "Failed",
        anchorNodeId: nodeId,
        anchorNodeType: "cli",
        reentryNodeId: nodeId,
      },
    });

    return { takeover, assignment };
  });

  await instance.db.transaction(async (db) => {
    await recordTakeoverReturn({
      db,
      runId,
      nodeId,
      baseRef,
      returnedCommits: headRef,
      returnedDiff: "fixture diff",
      status: "Succeeded",
    });
    await completeAssignment({
      db,
      assignmentId: assignment.id,
      actorId: ownerActor.id,
      eventKind: "returned",
      payload: {
        nodeId,
        nodeAttemptId: takeover.id,
        originStatus: "Failed",
        returnMode: "restart_node",
        source: "local",
        reentryNode: nodeId,
        baseRef,
        headRef,
        returnedCommitCount: 1,
        fastForwarded: false,
      },
    });
    await emitDomainEvent({
      db,
      kind: "run.rework_returned",
      projectId,
      taskId,
      runId,
      actor: { type: "user", id: userId },
      payload: {
        runId,
        ownerUserId: userId,
        originStatus: "Failed",
        returnMode: "restart_node",
        source: "local",
        reentryNodeId: nodeId,
        returnedCommitCount: 1,
        fastForwarded: false,
      },
    });
  });
  await instance.pool.query(
    `INSERT INTO node_attempts(id,run_id,node_id,node_type,attempt,status,completion_git_anchor)
    VALUES($1,$2,$3,'cli',3,'Succeeded',jsonb_build_object('head',$4::text,'base',$5::text,'state','verified'))`,
    [correctedAttempt, runId, nodeId, headRef, baseRef],
  );
  const passed = await createGateResult({
    db: instance.db,
    runId,
    nodeAttemptId: correctedAttempt,
    gateId: "parity",
    kind: "command_check",
    mode: "blocking",
  });

  await markGatePassed(passed.id, undefined, instance.db);
  const preview = await previewTaskRunLessons(instance.db, actor);
  const episodes = preview.candidates.filter(({ evidence }) =>
    evidence.some(
      ({ anchor, excerpt }) =>
        anchor === `check:${failed.id}` ||
        excerpt.includes('"kind": "run.rework_'),
    ),
  );
  const fallback = await readAuthorizedTaskEvidence(instance.db, {
    runId,
    userId,
    evidenceId: `message:${firstMessage}`,
  });

  expect(episodes).toHaveLength(1);
  expect(episodes[0]?.evidence).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        anchor: `check:${failed.id}`,
        excerpt: expect.stringContaining('"outcome": "verified"'),
      }),
      expect.objectContaining({ anchor: `attempt:${correctedAttempt}` }),
      expect.objectContaining({ anchor: `check:${passed.id}` }),
      expect.objectContaining({
        excerpt: expect.stringContaining('"kind": "run.rework_claimed"'),
      }),
      expect.objectContaining({
        excerpt: expect.stringContaining('"kind": "run.rework_returned"'),
      }),
      expect.objectContaining({
        excerpt: expect.stringContaining(`"headRef": "${headRef}"`),
      }),
    ]),
  );
  expect(fallback?.identity).toBe(`message:${firstMessage}`);
});

it("IT-KW-11 preserves the owner-only Scratch source, converges manual and automatic candidates, and suppresses replay after Forget", async () => {
  const userId = await seedActiveUser(instance.db);
  const otherId = await seedActiveUser(instance.db);
  const projectId = await seedProject(instance.db);

  await addProjectMember(instance.db, { projectId, userId, role: "member" });
  await addProjectMember(instance.db, {
    projectId,
    userId: otherId,
    role: "member",
  });

  const manual = await addPrivatePreference(
    projectId,
    userId,
    "Keep acceptance reports to one paragraph per failing check.",
  );

  expect(await runPrivateScratchLessonSweep(instance.db)).toBe(0);
  const preview = await previewPersonalScratchLessons(instance.db, manual, {
    selection: "completed_run",
  });

  expect(preview.outcome).toBe("ready");
  const entry = preview.candidates[0]!;

  expect(entry.evidence[0]!.anchor).toBe("message:" + manual.messageId);
  expect(
    (
      await instance.pool.query(
        "SELECT personal_memory_protected_at FROM scratch_runs WHERE run_id=$1",
        [manual.runId],
      )
    ).rows[0].personal_memory_protected_at,
  ).not.toBeNull();
  await expect(
    previewPersonalScratchLessons(
      instance.db,
      { ...manual, userId: otherId },
      { selection: "completed_run" },
    ),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "run_unavailable" },
  });

  const input = {
    previewToken: z.string().parse(preview.previewToken),
    idempotencyKey: randomUUID(),
    selected: [{ candidateId: entry.candidateId }],
  };
  const submitted = await submitPersonalScratchLessons(
    instance.db,
    manual,
    input,
  );
  const cardId = submitted.items[0]!.reviewId;

  expect(
    (
      await instance.pool.query(
        "SELECT segment_id,source_scratch_run_id,target_memory_revision FROM librarian_cards WHERE id=$1",
        [cardId],
      )
    ).rows,
  ).toEqual([
    {
      segment_id: null,
      source_scratch_run_id: manual.runId,
      target_memory_revision: null,
    },
  ]);
  expect(
    (
      await instance.pool.query(
        "SELECT id FROM librarian_turns WHERE conversation_id=(SELECT id FROM librarian_conversations WHERE user_id=$1)",
        [userId],
      )
    ).rows,
  ).toEqual([]);
  const decision = {
    cardId,
    user: { id: userId, role: "member" },
    decision: "accept" as const,
    edits: { candidateVersion: 1 },
  };
  const published = await decideLibrarianCard(decision, instance.db);

  expect(await decideLibrarianCard(decision, instance.db)).toEqual(published);
  await expect(
    decideLibrarianCard(
      {
        ...decision,
        edits: { candidateVersion: 1, content: "A different review decision" },
      },
      instance.db,
    ),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  const itemId = z.string().parse(published.body.memoryItemId);

  expect(
    (await listPersonalMemory(userId, instance.db)).items.map(
      (item) => item.id,
    ),
  ).toEqual([itemId]);
  expect((await listPersonalMemory(otherId, instance.db)).items).toEqual([]);
  await forgetPersonalMemory(userId, itemId, instance.db);
  const forgotten = await previewPersonalScratchLessons(instance.db, manual, {
    messageId: manual.messageId,
  });

  expect(forgotten.outcome).toBe("insufficient_evidence");
  expect((await listPersonalMemory(userId, instance.db)).items).toEqual([]);
  expect(
    (
      await instance.pool.query(
        "SELECT candidate FROM librarian_scratch_lesson_receipts WHERE published_item_id=$1",
        [itemId],
      )
    ).rows,
  ).toEqual([{ candidate: null }]);

  await instance.pool.query(
    "UPDATE librarian_conversations SET personal_lesson_generation=$1,personal_lesson_enabled_at=now() WHERE user_id=$2",
    [randomUUID(), userId],
  );
  const automatic = await addPrivatePreference(
    projectId,
    userId,
    "Prefer the shortest reproducible example for planning decisions.",
  );
  const previously = providerCalls;

  expect(await runPrivateScratchLessonSweep(instance.db)).toBe(1);
  expect(
    (
      await instance.pool.query(
        "SELECT personal_memory_protected_at FROM scratch_runs WHERE run_id=$1",
        [automatic.runId],
      )
    ).rows,
  ).toEqual([{ personal_memory_protected_at: null }]);
  const original = (
    await instance.pool.query(
      "SELECT id FROM librarian_cards WHERE source_scratch_run_id=$1",
      [automatic.runId],
    )
  ).rows[0].id;

  expect(
    await inspectPersonalScratchLesson(instance.db, automatic, original),
  ).toMatchObject({ id: original });
  expect(
    (
      await instance.pool.query(
        "SELECT personal_memory_protected_at FROM scratch_runs WHERE run_id=$1",
        [automatic.runId],
      )
    ).rows,
  ).toEqual([{ personal_memory_protected_at: null }]);
  const repeated = await previewPersonalScratchLessons(instance.db, automatic, {
    messageId: automatic.messageId,
  });

  expect(providerCalls).toBe(previously + 1);
  const repeat = await submitPersonalScratchLessons(instance.db, automatic, {
    previewToken: z.string().parse(repeated.previewToken),
    idempotencyKey: randomUUID(),
    selected: [{ candidateId: repeated.candidates[0]!.candidateId }],
  });

  expect(repeat.items).toMatchObject([{ reviewId: original, reused: true }]);
});

it("binds personal lesson submission keys and releases cards whose target is forgotten", async () => {
  const userId = await seedActiveUser(instance.db);
  const projectId = await seedProject(instance.db);

  await addProjectMember(instance.db, { projectId, userId, role: "member" });
  const targetId = await rememberPersonalMemory(
    userId,
    {
      kind: "preference",
      scope: "general",
      content: "An existing unrelated memory.",
    },
    instance.db,
  );
  const actor = await addPrivatePreference(
    projectId,
    userId,
    "Use the replay-safe planning preference.",
  );
  const preview = await previewPersonalScratchLessons(instance.db, actor, {
    messageId: actor.messageId,
  });
  const selection = { candidateId: preview.candidates[0]!.candidateId };
  const input = {
    previewToken: z.string().parse(preview.previewToken),
    idempotencyKey: randomUUID(),
    selected: [
      {
        ...selection,
        target: { kind: "personal" as const, id: targetId, revision: 1 },
      },
    ],
  };
  const [submitted, replayed] = await Promise.all([
    submitPersonalScratchLessons(instance.db, actor, input),
    submitPersonalScratchLessons(instance.db, actor, input),
  ]);
  const reviewId = submitted.items[0]!.reviewId;

  expect(replayed.items[0]?.reviewId).toBe(reviewId);
  expect(
    [submitted.items[0]?.reused, replayed.items[0]?.reused].sort(),
  ).toEqual([false, true]);
  await expect(
    submitPersonalScratchLessons(instance.db, actor, {
      ...input,
      selected: [
        { ...input.selected[0]!, editedTitle: "Different submitted title" },
      ],
    }),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    details: { reason: "idempotency_payload_mismatch" },
  });
  await expect(
    submitPersonalScratchLessons(instance.db, actor, {
      ...input,
      idempotencyKey: randomUUID(),
      selected: [selection],
    }),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    details: { reason: "stale_lesson_preview" },
  });
  await forgetPersonalMemory(userId, targetId, instance.db);
  const [expired] = (
    await instance.pool.query(
      "SELECT status FROM librarian_cards WHERE id=$1",
      [submitted.items[0]!.reviewId],
    )
  ).rows;

  expect(expired).toEqual({ status: "expired" });
  const retargeted = await submitPersonalScratchLessons(instance.db, actor, {
    ...input,
    idempotencyKey: randomUUID(),
    selected: [selection],
  });

  expect(retargeted.items[0]).toMatchObject({
    reused: false,
    status: "pending",
  });
  expect(retargeted.items[0]!.reviewId).not.toBe(submitted.items[0]!.reviewId);
});

it("protects and leases explicit private extraction before provider dispatch and retains a dismissed review on replay", async () => {
  const userId = await seedActiveUser(instance.db);
  const projectId = await seedProject(instance.db);

  await addProjectMember(instance.db, { projectId, userId, role: "member" });
  const actor = await addPrivatePreference(
    projectId,
    userId,
    "Prefer one validation run for each corrected build.",
  );
  const selection = { messageId: actor.messageId };
  const source = "message:" + actor.messageId;
  const start = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const previous = providerCalls;

  providerHolds.set(source, {
    started: start.resolve,
    release: release.promise,
  });
  const first = previewPersonalScratchLessons(instance.db, actor, selection);
  const settled = Promise.allSettled([first]);

  try {
    await Promise.race([
      start.promise,
      first.then(() => {
        throw new Error(
          "The first extraction finished before reaching the provider hold",
        );
      }),
    ]);
    await expect(
      updateScratchRunVisibility({
        db: instance.db,
        runId: actor.runId,
        viewerUserId: userId,
        visibility: "project",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "scratch_personal_memory_protected" },
    });
    await expect(
      previewPersonalScratchLessons(instance.db, actor, selection),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "stale_lesson_preview" },
    });
    expect(providerCalls).toBe(previous + 1);
  } finally {
    providerHolds.delete(source);
    release.resolve();
    await settled;
  }
  const preview = await first;
  const candidateId = z.string().parse(preview.candidates[0]?.candidateId);
  const input = {
    previewToken: z.string().parse(preview.previewToken),
    idempotencyKey: randomUUID(),
    selected: [{ candidateId }],
  };
  const submitted = await submitPersonalScratchLessons(
    instance.db,
    actor,
    input,
  );
  const cardId = z.string().parse(submitted.items[0]?.reviewId);
  const rejection = {
    cardId,
    user: { id: userId, role: "member" },
    decision: "reject" as const,
    edits: { candidateVersion: 1 },
  };
  const rejected = await decideLibrarianCard(rejection, instance.db);

  expect(rejected.body).toMatchObject({ cardId, status: "rejected" });
  expect(await decideLibrarianCard(rejection, instance.db)).toEqual(rejected);
  await expect(
    decideLibrarianCard({ ...rejection, decision: "accept" }, instance.db),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    details: { reason: "stale_lesson_preview" },
  });
  const repeated = await previewPersonalScratchLessons(
    instance.db,
    actor,
    selection,
  );
  const replay = await submitPersonalScratchLessons(instance.db, actor, {
    ...input,
    previewToken: z.string().parse(repeated.previewToken),
    idempotencyKey: randomUUID(),
  });

  expect(replay.items).toMatchObject([
    { reviewId: cardId, reused: true, status: "rejected" },
  ]);
  expect(await listPrivateScratchLessonCards(instance.db, userId)).toEqual([]);
  expect((await listPersonalMemory(userId, instance.db)).items).toEqual([]);

  const sharedFirst = await addPrivatePreference(
    projectId,
    userId,
    "Keep the validation summary available.",
  );

  await expect(
    updateScratchRunVisibility({
      db: instance.db,
      runId: sharedFirst.runId,
      viewerUserId: userId,
      visibility: "project",
    }),
  ).resolves.toMatchObject({ visibility: "project" });
  await expect(
    previewPersonalScratchLessons(instance.db, sharedFirst, {
      messageId: sharedFirst.messageId,
    }),
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  expect(providerCalls).toBe(previous + 1);
});

it("keeps private assistant lessons bound to the exact personal revisions they used", async () => {
  const { db, pool } = instance;
  const userId = await seedActiveUser(db);
  const projectId = await seedProject(db);

  await addProjectMember(db, { projectId, userId, role: "member" });
  const sourceId = await rememberPersonalMemory(
    userId,
    {
      kind: "preference",
      scope: "general",
      content: "Use one row per review outcome.",
    },
    db,
  );
  const publishDerived = async (readId: string, result: string) => {
    const actor = await addPrivatePreference(
      projectId,
      userId,
      "Summarize the example.",
    );
    const messageId = randomUUID();

    await pool.query(
      "UPDATE scratch_runs SET personal_memory_protected_at=now(),lesson_sources_from_launch=true WHERE run_id=$1",
      [actor.runId],
    );
    await pool.query(
      `INSERT INTO librarian_memory_read_receipts (user_id,consumer_kind,consumer_id,turn_id,item_id,revision,forget_generation)
       VALUES ($1,'scratch',$2,$3,$4,1,0)`,
      [userId, actor.runId, randomUUID(), readId],
    );
    await pool.query(
      `INSERT INTO run_messages(id,run_id,sequence,role,content) VALUES($1,$2,2,'assistant',$3)`,
      [messageId, actor.runId, result],
    );
    const preview = await previewPersonalScratchLessons(db, actor, {
      messageId,
    });

    expect(preview.outcome).toBe("ready");
    const submitted = await submitPersonalScratchLessons(db, actor, {
      previewToken: z.string().parse(preview.previewToken),
      idempotencyKey: randomUUID(),
      selected: [{ candidateId: preview.candidates[0]!.candidateId }],
    });
    const accepted = await decideLibrarianCard(
      {
        cardId: submitted.items[0]!.reviewId,
        user: { id: userId, role: "member" },
        decision: "accept",
        edits: { candidateVersion: 1 },
      },
      db,
    );

    return {
      itemId: z.string().parse(accepted.body.memoryItemId),
      messageId,
      result,
    };
  };
  const first = await publishDerived(
    sourceId,
    "List affected release checks as separate rows.",
  );
  const { itemId: second } = await publishDerived(
    first.itemId,
    "Each failing migration gets a row in release review.",
  );
  const read = () => openPersonalMemoryPage(db, userId, { itemId: second });
  const ambient = (forgetGeneration: number) =>
    retrieveLibrarianContext(db, {
      ownerId: userId,
      segmentId: randomUUID(),
      beforeSeq: 0n,
      forgetGeneration,
      historyGeneration: 0,
      useMemory: true,
      includeWorkspaceKnowledge: false,
    });

  await expect(read()).resolves.toMatchObject({ itemId: second, revision: 1 });
  expect((await ambient(0)).memoryItems.map((page) => page.id)).toContain(
    second,
  );

  await pool.query(
    "UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2",
    [projectId, userId],
  );
  await expect(read()).rejects.toMatchObject({
    details: { reason: "not_found" },
  });
  await pool.query(
    "UPDATE project_members SET role='member' WHERE project_id=$1 AND user_id=$2",
    [projectId, userId],
  );
  await expect(read()).resolves.toMatchObject({ itemId: second });
  await pool.query(
    "UPDATE run_messages SET content='Revised source passage' WHERE id=$1",
    [first.messageId],
  );
  await expect(read()).rejects.toMatchObject({
    details: { reason: "not_found" },
  });
  await pool.query("UPDATE run_messages SET content=$2 WHERE id=$1", [
    first.messageId,
    first.result,
  ]);
  await expect(read()).resolves.toMatchObject({ itemId: second });
  await forgetPersonalMemory(userId, sourceId, db);
  await expect(read()).rejects.toMatchObject({
    details: { reason: "not_found" },
  });
  expect((await searchPersonalMemoryPages(db, userId, {})).items).toEqual([]);
  expect((await ambient(1)).memoryItems).toEqual([]);
  expect(
    (await listPersonalMemory(userId, db)).items.every(
      (item) => item.content === "",
    ),
  ).toBe(true);
});

it("updates an existing personal lesson and preserves an intervening change on a stale review", async () => {
  const userId = await seedActiveUser(instance.db);
  const projectId = await seedProject(instance.db);

  await addProjectMember(instance.db, { projectId, userId, role: "member" });
  const itemId = await rememberPersonalMemory(
    userId,
    {
      kind: "preference",
      scope: "general",
      content: "The initial reporting rule.",
    },
    instance.db,
  );

  async function propose(content: string, revision: number) {
    const actor = await addPrivatePreference(projectId, userId, content);
    const preview = await previewPersonalScratchLessons(instance.db, actor, {
      messageId: actor.messageId,
    });
    const { items } = await submitPersonalScratchLessons(instance.db, actor, {
      previewToken: z.string().parse(preview.previewToken),
      idempotencyKey: randomUUID(),
      selected: [
        {
          candidateId: z.string().parse(preview.candidates[0]?.candidateId),
          target: { kind: "personal", id: itemId, revision },
        },
      ],
    });

    return {
      cardId: z.string().parse(items[0]?.reviewId),
      user: { id: userId, role: "member" },
      decision: "accept" as const,
      edits: { candidateVersion: 1 },
    };
  }

  const first = await propose("Record the exact published check reference.", 1);
  const accepted = await decideLibrarianCard(first, instance.db);

  expect(accepted.body).toMatchObject({
    memoryItemId: itemId,
    revision: 2,
    status: "accepted",
  });
  const staleReview = await propose(
    "Replace the check reference with a summary.",
    2,
  );

  await editPersonalMemory(
    userId,
    itemId,
    {
      expectedRevision: 2,
      content: "Keep the exact check reference with its revision.",
    },
    instance.db,
  );
  await expect(
    decideLibrarianCard(staleReview, instance.db),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    details: { reason: "stale_lesson_preview" },
  });
  const refreshedReview = {
    ...staleReview,
    edits: {
      ...staleReview.edits,
      target: { kind: "personal" as const, id: itemId, revision: 3 },
      content: "Keep the revision and add a concise check summary.",
    },
  };
  const refreshed = await decideLibrarianCard(refreshedReview, instance.db);

  expect(refreshed.body).toMatchObject({
    memoryItemId: itemId,
    revision: 4,
    status: "accepted",
  });
  expect(await decideLibrarianCard(refreshedReview, instance.db)).toEqual(
    refreshed,
  );
  await expect(
    decideLibrarianCard(
      {
        ...refreshedReview,
        edits: {
          ...refreshedReview.edits,
          target: { ...refreshedReview.edits.target, revision: 2 },
        },
      },
      instance.db,
    ),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    details: { reason: "stale_lesson_preview" },
  });
  const revisions = await instance.pool.query(
    "SELECT revision,content FROM librarian_memory_item_revisions WHERE item_id=$1 ORDER BY revision",
    [itemId],
  );

  expect(revisions.rows.slice(1)).toEqual([
    { revision: 2, content: "Record the exact published check reference." },
    {
      revision: 3,
      content: "Keep the exact check reference with its revision.",
    },
    { revision: 4, content: refreshedReview.edits.content },
  ]);
});

it("conceals a revoked personal update target across existing and invalid revisions", async () => {
  const userId = await seedActiveUser(instance.db);
  const projectId = await seedProject(instance.db);
  const targetProjectId = await seedProject(instance.db);

  await addProjectMember(instance.db, { projectId, userId, role: "member" });
  await addProjectMember(instance.db, {
    projectId: targetProjectId,
    userId,
    role: "member",
  });
  const projectSlug = z
    .string()
    .parse(
      (
        await instance.pool.query("SELECT slug FROM projects WHERE id=$1", [
          targetProjectId,
        ])
      ).rows[0]?.slug,
    );
  const itemId = await rememberPersonalMemory(
    userId,
    {
      kind: "preference",
      scope: "project",
      projectSlug,
      content: "My project-specific reporting rule.",
    },
    instance.db,
  );
  const actor = await addPrivatePreference(
    projectId,
    userId,
    "Use concise status links in project reports.",
  );
  const preview = await previewPersonalScratchLessons(instance.db, actor, {
    messageId: actor.messageId,
  });

  await instance.pool.query(
    "DELETE FROM project_members WHERE user_id=$1 AND project_id=$2",
    [userId, targetProjectId],
  );
  for (const revision of [1, 2]) {
    await expect(
      submitPersonalScratchLessons(instance.db, actor, {
        previewToken: z.string().parse(preview.previewToken),
        idempotencyKey: randomUUID(),
        selected: [
          {
            candidateId: preview.candidates[0]!.candidateId,
            target: { kind: "personal", id: itemId, revision },
          },
        ],
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "not_found" },
    });
  }
});

it("keeps private Scratch lesson failures out of the sweep backlog and exposes a retryable 503", async () => {
  const projectId = await seedProject(instance.db);
  const userId = await seedActiveUser(instance.db);

  await addProjectMember(instance.db, { projectId, userId, role: "member" });
  await instance.pool.query(
    "INSERT INTO librarian_conversations(id,user_id,personal_lesson_generation,personal_lesson_enabled_at) VALUES($1,$2,$3,now())",
    [randomUUID(), userId, randomUUID()],
  );
  const first = await addPrivatePreference(
    projectId,
    userId,
    "Fixture provider rejects this request for the first Run.",
  );
  const second = await addPrivatePreference(
    projectId,
    userId,
    "Fixture provider rejects this request for the second Run.",
  );
  const third = await addPrivatePreference(
    projectId,
    userId,
    "A healthy owner lesson behind the two failing Runs.",
  );
  const previous = providerCalls;

  await instance.pool.query(
    "UPDATE platform_runtime_settings SET distill_model=NULL WHERE id='singleton'",
  );
  try {
    expect(await runPrivateScratchLessonSweep(instance.db)).toBe(0);
    expect(providerCalls).toBe(previous);
    await expect(
      previewPersonalScratchLessons(instance.db, first, {
        messageId: first.messageId,
      }),
    ).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });
    expect(providerCalls).toBe(previous);
    expect(
      (
        await instance.pool.query(
          "SELECT personal_lesson_retry_at,personal_memory_protected_at FROM scratch_runs WHERE run_id=$1",
          [first.runId],
        )
      ).rows,
    ).toEqual([
      { personal_lesson_retry_at: null, personal_memory_protected_at: null },
    ]);
  } finally {
    await instance.pool.query(
      "UPDATE platform_runtime_settings SET distill_model='lesson-fixture' WHERE id='singleton'",
    );
  }
  expect(await runPrivateScratchLessonSweep(instance.db)).toBe(0);
  expect(await runPrivateScratchLessonSweep(instance.db)).toBe(1);
  expect(
    (
      await instance.pool.query(
        `SELECT s.run_id,c.status FROM scratch_runs s
     LEFT JOIN librarian_cards c ON c.source_scratch_run_id=s.run_id
     WHERE s.run_id=ANY($1::text[]) AND s.personal_memory_protected_at IS NULL
       AND (s.personal_lesson_retry_at>now() OR s.personal_lesson_processed_at IS NOT NULL)`,
        [[first.runId, second.runId, third.runId]],
      )
    ).rows,
  ).toEqual(
    expect.arrayContaining([
      { run_id: first.runId, status: null },
      { run_id: second.runId, status: null },
      { run_id: third.runId, status: "pending" },
    ]),
  );
  await instance.pool.query(
    "UPDATE scratch_runs SET personal_lesson_processed_at=now() WHERE run_id=ANY($1::text[])",
    [[first.runId, second.runId]],
  );
  const beforeExplicitRetry = providerCalls;

  await expect(
    previewPersonalScratchLessons(instance.db, first, {
      messageId: first.messageId,
    }),
  ).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });
  expect(providerCalls).toBe(beforeExplicitRetry + 1);
  await expect(
    updateScratchRunVisibility({
      db: instance.db,
      runId: first.runId,
      viewerUserId: userId,
      visibility: "project",
    }),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    details: { reason: "scratch_personal_memory_protected" },
  });
});

it("settles a tombstoned private lesson without stopping the next owner’s suggestion", async () => {
  const projectId = await seedProject(instance.db);
  const previousOwner = await seedActiveUser(instance.db);
  const nextOwner = await seedActiveUser(instance.db);
  const forgotten = "This preference was already forgotten before generation.";
  const runs = [];

  for (const [userId, message] of [
    [previousOwner, forgotten],
    [nextOwner, "Retain this unrelated preference from the next owner."],
  ] as const) {
    await addProjectMember(instance.db, { projectId, userId, role: "member" });
    await instance.pool.query(
      "INSERT INTO librarian_conversations(id,user_id,personal_lesson_generation,personal_lesson_enabled_at) VALUES($1,$2,$3,now())",
      [randomUUID(), userId, randomUUID()],
    );
    runs.push(await addPrivatePreference(projectId, userId, message));
  }
  await instance.pool.query(
    "INSERT INTO librarian_memory_tombstones(user_id,content_digest) VALUES($1,$2)",
    [previousOwner, memoryContentDigest(forgotten)],
  );

  expect(await runPrivateScratchLessonSweep(instance.db)).toBe(2);
  expect(
    (
      await instance.pool.query(
        "SELECT source_scratch_run_id FROM librarian_cards WHERE source_scratch_run_id=ANY($1::text[])",
        [runs.map(({ runId }) => runId)],
      )
    ).rows,
  ).toEqual([{ source_scratch_run_id: runs[1]!.runId }]);
  expect(
    (
      await instance.pool.query(
        "SELECT candidate,suppressed_at IS NOT NULL AS suppressed FROM librarian_scratch_lesson_receipts WHERE source_run_id=$1",
        [runs[0]!.runId],
      )
    ).rows,
  ).toEqual([{ candidate: null, suppressed: true }]);
  expect(await runPrivateScratchLessonSweep(instance.db)).toBe(0);
});

it("IT-KW-05 extracts an answered choice from a historical failed task Run and reuses its proposal", async () => {
  const { createDirectKnowledgeRecord, updateDirectKnowledgeRecord } =
    await import("@/lib/brain/knowledge-direct");
  const {
    previewTaskRunLessons,
    submitTaskRunLessons,
    suggestLessonsFromFinishedTaskRun,
  } = await import("@/lib/knowledge-learning/project-lessons");
  const { seedRun } = await import("@/test-support/execution-host-seed");
  const userId = await seedActiveUser(instance.db, { role: "admin" });
  const projectId = await seedProject(instance.db);

  await instance.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [projectId],
  );
  const owner = { kind: "project" as const, projectId };
  const principal = { kind: "user" as const, userId };
  const { record } = await createDirectKnowledgeRecord(instance.db, principal, {
    owner,
    kind: "lesson",
    title: "Concise check results",
    content: "Report check results in the project language.",
    idempotencyKey: randomUUID(),
  });
  const taskId = randomUUID();

  await instance.pool.query(
    "INSERT INTO tasks (id,project_id,number,title,prompt) VALUES($1,$2,1,'Review checks','Record the check status')",
    [taskId, projectId],
  );
  const runId = await seedRun(instance.db, {
    projectId,
    createdByUserId: userId,
    runKind: "agent",
    status: "Failed",
  });

  await instance.pool.query("UPDATE runs SET task_id=$1 WHERE id=$2", [
    taskId,
    runId,
  ]);
  const decisionId = randomUUID();
  const reviewTipSha = "9".repeat(40);

  await instance.pool.query(
    `INSERT INTO hitl_requests
      (id,run_id,step_id,kind,prompt,schema,response,answer_attribution,responded_at,additional_note,review_tip_sha)
     VALUES($1,$2,'review','form','How should failed checks display?',$3::jsonb,$4::jsonb,$5::jsonb,now(),'Reviewers need one line per failure.',$6)`,
    [
      decisionId,
      runId,
      JSON.stringify({ options: ["full log", "summary"] }),
      JSON.stringify("summary"),
      JSON.stringify({
        version: 1,
        answeredVia: "session",
        ownerUserId: userId,
      }),
      reviewTipSha,
    ],
  );
  const commentId = randomUUID();

  await instance.pool.query(
    `INSERT INTO review_comments(id,run_id,hitl_request_id,node_id,gate_attempt,author_user_id,author_label,file_path,side,line,line_content,body)
     VALUES($1,$2,$3,'review',1,$4,'Reviewer','src/checks.ts','new',18,'return failure;','Keep the recorded failure reason available.')`,
    [commentId, runId, decisionId, userId],
  );
  const gateMessageId = randomUUID();
  const gateReplyId = randomUUID();
  const failedGateMessageId = randomUUID();

  await instance.pool.query(
    `INSERT INTO gate_chat_messages(id,run_id,hitl_request_id,node_id,gate_attempt,role,author_user_id,author_label,body,seq)
     VALUES ($4,$1,$2,'review',1,'user',$3,'Reviewer','Keep the original wording during handoff.',1),
       ($5,$1,$2,'review',1,'agent',NULL,'Agent','I can keep it.',2),
       ($6,$1,$2,'review',1,'user',$3,'Reviewer','This prompt failed to complete.',3)`,
    [
      runId,
      decisionId,
      userId,
      gateMessageId,
      gateReplyId,
      failedGateMessageId,
    ],
  );
  await instance.pool.query(
    `INSERT INTO gate_chat_turns(id,run_id,hitl_request_id,user_message_id,agent_message_id,state,completed_at,error_code)
     VALUES ($3,$1,$2,$5,$6,'completed',now(),NULL),
       ($4,$1,$2,$7,NULL,'failed',now(),'adapter_unavailable')`,
    [
      runId,
      decisionId,
      randomUUID(),
      randomUUID(),
      gateMessageId,
      gateReplyId,
      failedGateMessageId,
    ],
  );
  const actor = { runId, userId };
  const preview = await previewTaskRunLessons(instance.db, actor);

  expect(preview.outcome).toBe("ready");
  const choice = preview.candidates[0]!;

  expect(choice.target).toMatchObject({ id: record.id, revision: 1 });
  expect(choice.evidence[0]).toMatchObject({
    kind: "choice",
    anchor: "choice:" + decisionId,
  });
  expect(choice.evidence[0]!.excerpt).toContain(
    '"acceptedResponse": "summary"',
  );
  expect(choice.evidence[0]!.excerpt).toContain(
    "Reviewers need one line per failure.",
  );
  expect(choice.evidence).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        anchor: "comment:" + commentId,
        excerpt: expect.stringContaining('"path": "src/checks.ts"'),
      }),
      expect.objectContaining({
        anchor: "comment:" + gateMessageId,
        excerpt: expect.stringContaining(
          "Keep the original wording during handoff.",
        ),
      }),
    ]),
  );
  const gateEvidence = await readAuthorizedTaskEvidence(instance.db, {
    ...actor,
    evidenceId: "comment:" + gateMessageId,
  });

  const retainedComment = choice.evidence.find(
    ({ anchor }) => anchor === "comment:" + gateMessageId,
  );

  expect(gateEvidence).toMatchObject({
    href: retainedComment?.href,
    excerpt: retainedComment?.excerpt,
  });
  expect(JSON.parse(z.string().parse(gateEvidence?.excerpt))).toMatchObject({
    actorId: userId,
    visit: 1,
    turnState: "completed",
    anchor: {
      hitlRequestId: decisionId,
      nodeId: "review",
      revision: reviewTipSha,
      sequence: 1,
    },
  });
  const anchors = choice.evidence.map(({ anchor }) => anchor);

  expect(anchors).not.toContain("comment:" + gateReplyId);
  const failedComment = choice.evidence.find(
    ({ anchor }) => anchor === "comment:" + failedGateMessageId,
  );

  expect(JSON.parse(z.string().parse(failedComment?.excerpt))).toMatchObject({
    actorId: userId,
    body: "This prompt failed to complete.",
    turnState: "failed",
    turnError: "adapter_unavailable",
  });
  const input = {
    previewToken: z.string().parse(preview.previewToken),
    idempotencyKey: randomUUID(),
    selected: [{ candidateId: choice.candidateId }],
  };

  await updateDirectKnowledgeRecord(instance.db, principal, record.id, {
    expectedRevision: 1,
    content: "Branch failures also need the provider's exact classification.",
    reason: "Keep the other reporter's edit in the review.",
    idempotencyKey: randomUUID(),
  });
  await expect(
    submitTaskRunLessons(instance.db, actor, input),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  const refreshed = await previewTaskRunLessons(instance.db, actor);

  expect(refreshed.candidates[0]).toMatchObject({
    candidateId: choice.candidateId,
    candidateVersion: choice.candidateVersion + 1,
    target: { id: record.id, revision: 2 },
  });
  await expect(
    submitTaskRunLessons(instance.db, actor, input),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  const updatedInput = {
    ...input,
    previewToken: z.string().parse(refreshed.previewToken),
  };
  const submitted = await submitTaskRunLessons(
    instance.db,
    actor,
    updatedInput,
  );

  expect(submitted.items).toMatchObject([{ reused: false, status: "pending" }]);
  const repeated = await submitTaskRunLessons(instance.db, actor, {
    ...updatedInput,
    idempotencyKey: randomUUID(),
  });

  expect(repeated.items).toMatchObject([
    { reused: true, reviewId: submitted.items[0]!.reviewId },
  ]);
  const { emitDomainEvent } = await import("@/lib/domain-events/outbox");

  await instance.pool.query(
    "UPDATE projects SET lesson_suggestion_generation=$1,lesson_suggestion_enabled_at=now() WHERE id=$2",
    [randomUUID(), projectId],
  );
  const previous = providerCalls;

  await suggestLessonsFromFinishedTaskRun(instance.db, runId);
  expect(providerCalls).toBe(previous);

  const newRun = await seedRun(instance.db, {
    projectId,
    createdByUserId: userId,
    runKind: "agent",
    status: "Failed",
  });

  await instance.pool.query("UPDATE runs SET task_id=$1 WHERE id=$2", [
    taskId,
    newRun,
  ]);
  await instance.pool.query(
    `INSERT INTO hitl_requests(id,run_id,step_id,kind,prompt,schema,response,answer_attribution,responded_at,additional_note)
      SELECT $1,$2,step_id,kind,prompt,schema,response,answer_attribution,now(),additional_note FROM hitl_requests WHERE id=$3`,
    [randomUUID(), newRun, decisionId],
  );
  const unsupportedMessageId = randomUUID();

  await instance.pool.query(
    "INSERT INTO run_messages(id,run_id,sequence,role,sender_user_id,content,delivery) VALUES($1,$2,1,'user',$3,'Unverifiable fixture decision','prompted')",
    [unsupportedMessageId, newRun, userId],
  );
  await emitDomainEvent({
    db: instance.db,
    kind: "run.failed",
    projectId,
    runId: newRun,
    taskId,
    actor: { type: "system", id: null },
    parentRunId: null,
    cause: { code: null, reason: "fixture_failed", source: "operator" },
    payload: { runId: newRun, taskId, runKind: "agent", flowId: null },
  });
  await instance.pool.query(
    "UPDATE projects SET brain_enabled=false WHERE id=$1",
    [projectId],
  );
  await suggestLessonsFromFinishedTaskRun(instance.db, newRun);
  expect(providerCalls).toBe(previous);
  await instance.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [projectId],
  );
  await suggestLessonsFromFinishedTaskRun(instance.db, newRun);
  expect(providerCalls).toBe(previous + 3);
  expect(
    (
      await instance.pool.query(
        `SELECT state,proposal_id,lease_token,lease_until FROM brain_lesson_extractions
         WHERE run_id=$1 AND candidate->'evidence'->0->>'identity'=$2`,
        [newRun, "message:" + unsupportedMessageId],
      )
    ).rows,
  ).toEqual([
    {
      state: "insufficient",
      proposal_id: null,
      lease_token: null,
      lease_until: null,
    },
  ]);
  const current = await previewTaskRunLessons(instance.db, {
    runId: newRun,
    userId,
  });
  const saved = await submitTaskRunLessons(
    instance.db,
    { runId: newRun, userId },
    {
      previewToken: z.string().parse(current.previewToken),
      idempotencyKey: randomUUID(),
      selected: [{ candidateId: current.candidates[0]!.candidateId }],
    },
  );

  expect(saved.items).toMatchObject([{ reused: true, status: "pending" }]);
  expect(providerCalls).toBe(previous + 3);
});

it("KW-05 keeps manual returns and automatic rechecks retraceable from a lesson preview", async () => {
  const { previewTaskRunLessons, readAuthorizedTaskEvidence } =
    await import("@/lib/knowledge-learning/project-lessons");
  const { seedRun } = await import("@/test-support/execution-host-seed");
  const userId = await seedActiveUser(instance.db, { role: "admin" });
  const projectId = await seedProject(instance.db);
  const taskId = randomUUID();

  await instance.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [projectId],
  );
  await instance.pool.query(
    "INSERT INTO tasks(id,project_id,number,title,prompt) VALUES($1,$2,1,'Rework checks','Record the correction')",
    [taskId, projectId],
  );
  const runId = await seedRun(instance.db, {
    projectId,
    createdByUserId: userId,
    runKind: "agent",
    status: "Failed",
  });

  await instance.pool.query("UPDATE runs SET task_id=$1 WHERE id=$2", [
    taskId,
    runId,
  ]);
  const manualId = randomUUID();
  const manualBefore = randomUUID();
  const manualAfter = randomUUID();
  const gateBefore = randomUUID();
  const gateAfter = randomUUID();
  const failedCheck = randomUUID();
  const passedCheck = randomUUID();
  const oldHead = "a".repeat(40);
  const newHead = "b".repeat(40);

  await instance.pool.query(
    `INSERT INTO node_attempts(id,run_id,node_id,node_type,attempt,status,started_at,completion_git_anchor) VALUES
     ($2,$1,'manual','cli',1,'Reworked','2026-01-01T12:00:00Z',NULL),
     ($3,$1,'manual','cli',2,'Failed','2026-01-01T12:02:00Z',NULL),
     ($4,$1,'automatic','cli',1,'Reworked','2026-01-01T12:03:00Z',jsonb_build_object('head',$6::text,'base',$6::text,'state','verified')),
     ($5,$1,'automatic','cli',2,'Succeeded','2026-01-01T12:05:00Z',jsonb_build_object('head',$7::text,'base',$6::text,'state','verified'))`,
    [runId, manualBefore, manualAfter, gateBefore, gateAfter, oldHead, newHead],
  );
  await instance.pool.query(
    `INSERT INTO hitl_requests(id,run_id,step_id,kind,prompt,decision,responded_at,answer_attribution,rework_target,additional_note)
     VALUES($1,$2,'review','human','Review the changes','rework','2026-01-01T12:01:00Z',jsonb_build_object('version',1,'answeredVia','session','ownerUserId',$3::text),'manual','Preserve the original label.')`,
    [manualId, runId, userId],
  );
  await instance.pool.query(
    `INSERT INTO gate_results(id,run_id,node_attempt_id,gate_id,kind,status,created_at,verdict) VALUES
     ($2,$1,$4,'parity','command_check','failed','2026-01-01T12:04:00Z',jsonb_build_object('reason','Labels differ')),
     ($3,$1,$5,'parity','command_check','passed','2026-01-01T12:06:00Z',jsonb_build_object('commitSha',$6::text))`,
    [runId, failedCheck, passedCheck, gateBefore, gateAfter, newHead],
  );
  await instance.pool.query(
    `INSERT INTO review_comments(id,run_id,hitl_request_id,node_id,gate_attempt,author_user_id,author_label,file_path,side,line,line_content,body,created_at)
     SELECT gen_random_uuid()::text,$1,$2,'review',1,$3,'Reviewer','src/checks.ts','new',18,'return failure;','More discussion of the label',
       '2026-01-01T12:01:00Z'::timestamptz + seq * interval '1 millisecond'
     FROM generate_series(1,64) seq`,
    [runId, manualId, userId],
  );
  const preview = await previewTaskRunLessons(instance.db, { runId, userId });

  expect(preview.candidates).toHaveLength(2);
  const [manual, automatic] = preview.candidates;

  expect(
    manual!.evidence
      .filter(({ kind }) => kind === "attempt")
      .map(({ anchor }) => anchor),
  ).toEqual([`attempt:${manualId}`, `attempt:${manualAfter}`]);
  expect(manual!.evidence).toHaveLength(12);
  expect(manual!.evidence[0]!.excerpt).toContain('"outcome": "unresolved"');
  expect(manual!.evidence[0]!.excerpt).toContain(
    `"affectedAttempt": "${manualBefore}"`,
  );
  expect(automatic!.evidence.map(({ anchor }) => anchor)).toEqual([
    `check:${failedCheck}`,
    `attempt:${gateAfter}`,
    `check:${passedCheck}`,
  ]);
  expect(automatic!.evidence[0]!.excerpt).toContain('"outcome": "verified"');
  for (const entry of preview.candidates.flatMap(({ evidence }) => evidence)) {
    const exact = await readAuthorizedTaskEvidence(instance.db, {
      runId,
      userId,
      evidenceId: entry.anchor,
    });

    expect(exact).toMatchObject({ identity: entry.anchor, href: entry.href });
  }
});

it("KW-06 admits only project-emitted Scratch evidence and rechecks visibility before publishing", async () => {
  const { previewTaskRunLessons, submitTaskRunLessons } =
    await import("@/lib/knowledge-learning/project-lessons");
  const { reviewKnowledgeProposal } =
    await import("@/lib/brain/knowledge-proposals");
  const { getKnowledgeRecord } = await import("@/lib/brain/knowledge-records");
  const { findAmbientKnowledgeCandidates } =
    await import("@/lib/brain/knowledge-search");
  const { listKnowledgeWitnesses } =
    await import("@/lib/brain/knowledge-witnesses");
  const { retainSourceCapture } =
    await import("@/lib/brain/knowledge-source-capture");
  const userId = await seedActiveUser(instance.db, { role: "admin" });
  const projectId = await seedProject(instance.db);

  await instance.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [projectId],
  );
  const { runId } = await seedScratchRun(instance.db, {
    projectId,
    createdByUserId: userId,
  });

  async function message(sequence: number, content: string) {
    const id = randomUUID();

    await instance.pool.query(
      "INSERT INTO run_messages(id,run_id,sequence,role,sender_user_id,content,delivery) VALUES($1,$2,$3,'user',$4,$5,'prompted')",
      [id, runId, sequence, userId, content],
    );

    return id;
  }
  const privateId = await message(
    1,
    "Private preferences should stay within the original audience.",
  );

  await instance.pool.query(
    "UPDATE scratch_runs SET visibility='project' WHERE run_id=$1",
    [runId],
  );
  const sharedId = await message(
    2,
    "The verified review link belongs with its status.",
  );
  const actor = { runId, userId };

  expect(
    (
      await previewTaskRunLessons(instance.db, {
        ...actor,
        scratch: { messageId: privateId },
      })
    ).outcome,
  ).toBe("insufficient_evidence");
  const preview = await previewTaskRunLessons(instance.db, {
    ...actor,
    scratch: { messageId: sharedId },
  });
  const payload = {
    previewToken: z.string().parse(preview.previewToken),
    idempotencyKey: randomUUID(),
    selected: [{ candidateId: preview.candidates[0]!.candidateId }],
  };
  const receipt = await submitTaskRunLessons(
    instance.db,
    actor,
    payload,
    "scratch",
  );
  const proposalId = receipt.items[0]!.reviewId;
  const principal = { kind: "user" as const, userId };
  const readerId = await seedActiveUser(instance.db);

  await addProjectMember(instance.db, {
    projectId,
    userId: readerId,
    role: "member",
  });
  const reader = { kind: "user" as const, userId: readerId };
  const evidence = await instance.pool.query(
    `SELECT w.id,w.capture_locator->>'content' AS content FROM brain_proposals p
     JOIN brain_evidence_witnesses w ON w.id=p.draft->'evidence'->0->'reference'->>'id' WHERE p.id=$1`,
    [proposalId],
  );
  const witnessId = z.string().parse(evidence.rows[0]?.id);
  const owner = { kind: "project" as const, projectId };
  const legacy = await instance.db.transaction((tx) =>
    retainSourceCapture(tx, {
      actor: { kind: "user", id: userId, runId: null, attemptId: null },
      restrictions: [owner],
      content: {
        owner,
        title: "Run evidence · message",
        content: z.string().parse(evidence.rows[0]?.content),
        idempotencyKey: randomUUID(),
      },
    }),
  );

  await instance.pool.query(
    `WITH historical AS (
      INSERT INTO brain_proposals
      SELECT (jsonb_populate_record(NULL::brain_proposals, to_jsonb(p) || jsonb_build_object(
        'id',$2::text,'submission_key',$2::text,'request_digest',$4::text,'cluster_hash',NULL,
        'draft',jsonb_set(p.draft,'{evidence}', $3::jsonb)
      ))).* FROM brain_proposals p WHERE p.id=$1 RETURNING id
    ) INSERT INTO brain_lesson_extractions(project_id,run_id,episode_key,candidate_slot,proposal_id,state,candidate)
      SELECT c.project_id,c.run_id,$4,0,historical.id,c.state,c.candidate
      FROM brain_lesson_extractions c CROSS JOIN historical WHERE c.proposal_id=$1`,
    [
      proposalId,
      randomUUID(),
      JSON.stringify([
        {
          relation: "derived_from",
          reference: { kind: "witness", id: legacy.witnessId },
        },
      ]),
      sha256(legacy.witnessId),
    ],
  );
  const chooseWitness = () =>
    listKnowledgeWitnesses(instance.db, reader, { owner, q: witnessId });
  const review = {
    principal,
    proposalId,
    decision: "accept" as const,
    idempotencyKey: randomUUID(),
    expectedRevision: 1,
    reason: "Reviewed source eligibility",
  };
  const changeVisibility = (visibility: "project" | "private") =>
    instance.pool.query(
      "UPDATE scratch_runs SET visibility=$2 WHERE run_id=$1",
      [runId, visibility],
    );

  await expect(
    getKnowledgeWitnessContent(instance.db, reader, witnessId),
  ).resolves.toContain("The verified review link belongs with its status.");
  await expect(
    getKnowledgeWitnessContent(instance.db, reader, legacy.witnessId),
  ).resolves.toContain("The verified review link belongs with its status.");
  await expect(chooseWitness()).resolves.toMatchObject([{ id: witnessId }]);

  await changeVisibility("private");
  await expect(
    reviewKnowledgeProposal(instance.db, review),
  ).rejects.toMatchObject({
    details: { reason: "knowledge_reference_unavailable" },
  });
  await expect(
    getKnowledgeWitnessContent(instance.db, reader, witnessId),
  ).rejects.toMatchObject({
    details: { reason: "knowledge_reference_unavailable" },
  });
  await expect(
    getKnowledgeWitnessContent(instance.db, reader, legacy.witnessId),
  ).rejects.toMatchObject({
    details: { reason: "knowledge_reference_unavailable" },
  });
  await expect(chooseWitness()).resolves.toEqual([]);

  await changeVisibility("project");
  const accepted = await reviewKnowledgeProposal(instance.db, review);
  const recordId = z.string().parse(accepted.acceptedRecordId);
  const search = () =>
    findAmbientKnowledgeCandidates(
      instance.db,
      reader,
      { owner, q: "verified review link", limit: 20 },
      { embedding: null, statementTimeoutMs: 5000 },
    );

  expect((await search()).page.items.map(({ id }) => id)).toContain(recordId);
  const { updateDirectKnowledgeRecord } =
    await import("@/lib/brain/knowledge-direct");
  const edited = await updateDirectKnowledgeRecord(
    instance.db,
    principal,
    recordId,
    {
      expectedRevision: 1,
      path: "Delivery/Status",
      content: "Keep the verified review link beside the status.",
      reason: "Clarify the wording",
      idempotencyKey: randomUUID(),
    },
  );
  const zip = new AdmZip(
    await exportWorkspaceSnapshot(
      instance.db,
      principal,
      { projectId, recordIds: [recordId], folderPaths: [] },
      "https://maister.test",
    ),
  );
  const member = "Delivery/Status.md";

  zip.updateFile(
    member,
    Buffer.from(zip.readAsText(member) + "\nInclude its date."),
  );
  const incoming = { projectId, archive: zip.toBuffer() };
  const { previewToken } = await previewWorkspaceSnapshot(
    instance.db,
    principal,
    incoming,
  );
  const imported = await applyWorkspaceSnapshot(instance.db, principal, {
    ...incoming,
    previewToken,
    resolutions: {},
    idempotencyKey: randomUUID(),
  });

  expect(imported.items).toMatchObject([
    { id: recordId, revision: edited.record.revision + 1 },
  ]);
  const importedHead = await getKnowledgeRecord(instance.db, reader, {
    recordId,
  });

  expect(importedHead.evidence).toEqual([]);
  expect((await search()).page.items.map(({ id }) => id)).toContain(recordId);
  const projectRecall = () =>
    pgVectorRecallRanker.rank(instance.db, {
      projectId,
      queryText: "verified review link",
      queryEmbedding: null,
      model: null,
      dimensions: null,
      limit: 20,
    });
  const replay = () =>
    instance.db.transaction((tx) =>
      retainedRestrictions(
        {
          db: tx,
          anchor: { surface: "flow", projectId, runId, nodeAttemptId: null },
          actor: { type: "system", id: runId },
          queryText: "verified review link",
          projectScopes: [{ projectId }],
        },
        {
          tier: "owned",
          scope: "project",
          ownerId: projectId,
          revision: edited.record.revision,
          itemId: recordId,
          recordId,
          itemKey: recordId,
          statusBadge: "note",
          kind: "lesson",
          title: edited.record.title,
          excerpt: edited.record.assertion,
          sourceLabel: null,
          score: 1,
        },
      ),
    );

  await expect(replay()).resolves.toContainEqual({ kind: "record", recordId });

  await changeVisibility("private");
  for (const revision of [
    edited.record.revision,
    imported.items[0]!.revision,
  ]) {
    await expect(
      getKnowledgeRecord(instance.db, reader, { recordId, revision }),
    ).rejects.toMatchObject({
      details: { reason: "knowledge_reference_unavailable" },
    });
  }
  expect((await search()).page.items.map(({ id }) => id)).not.toContain(
    recordId,
  );
  expect((await projectRecall()).map(({ id }) => id)).not.toContain(recordId);
  await expect(replay()).rejects.toMatchObject({
    details: { reason: "knowledge_reference_unavailable" },
  });
  const sameContent = {
    title: importedHead.title,
    kind: importedHead.kind,
    assertion: importedHead.assertion,
    basis: "inferred" as const,
    limitations: [],
    missingEvidence: [],
    evidence: [],
  };
  const duplicate = await createKnowledgeProposal(instance.db, {
    kind: "knowledge_add",
    owner,
    principal,
    draft: sameContent,
    idempotencyKey: randomUUID(),
  });

  await expect(
    reviewKnowledgeProposal(instance.db, {
      ...review,
      proposalId: duplicate.id,
      idempotencyKey: randomUUID(),
    }),
  ).rejects.toMatchObject({
    details: { reason: "knowledge_reference_unavailable" },
  });
  const independent = await retain(
    projectId,
    { kind: "lesson", content: importedHead.assertion },
    {},
    { db: instance.db, client: fakeEmbeddingClient({ dimensions: 3 }) },
  );

  expect(independent.itemId).not.toBeNull();
  expect(independent.itemId).not.toBe(recordId);
  await changeVisibility("project");
  const correction = await createKnowledgeProposal(instance.db, {
    kind: "knowledge_correct",
    owner,
    principal,
    targetRecordId: recordId,
    expectedRecordRevision: importedHead.revision,
    draft: {
      ...sameContent,
      assertion: "Record the verified review link and its date.",
    },
    idempotencyKey: randomUUID(),
  });

  await expect(
    reviewKnowledgeProposal(instance.db, {
      ...review,
      proposalId: correction.id,
      idempotencyKey: randomUUID(),
    }),
  ).resolves.toMatchObject({
    acceptedRecordId: recordId,
    acceptedRecordRevision: importedHead.revision + 1,
  });
  await instance.pool.query("UPDATE run_messages SET content=$2 WHERE id=$1", [
    sharedId,
    "The original feedback has changed.",
  ]);
  await expect(
    getKnowledgeRecord(instance.db, reader, { recordId }),
  ).rejects.toMatchObject({
    details: { reason: "knowledge_reference_unavailable" },
  });
  expect((await search()).page.items.map(({ id }) => id)).not.toContain(
    recordId,
  );
});

it("retains the resolved authority of Scratch ambient evidence in each lesson audience", async () => {
  const userId = await seedActiveUser(instance.db);
  const projectId = await seedProject(instance.db);
  const sourceProjectId = await seedProject(instance.db);
  const sourceId = randomUUID();
  const chunkId = randomUUID();

  await addProjectMember(instance.db, { projectId, userId, role: "owner" });
  await addProjectMember(instance.db, {
    projectId: sourceProjectId,
    userId,
    role: "member",
  });
  await instance.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=ANY($1::text[])",
    [[projectId, sourceProjectId]],
  );
  await instance.pool.query(
    "INSERT INTO brain_sources(id,project_id,kind,path,chunker_id,chunker_version) VALUES($1,$2,'markdown','release-policy.md','md','1')",
    [sourceId, sourceProjectId],
  );
  const content = "Check the retained release result before reporting success.";

  await instance.pool.query(
    `INSERT INTO brain_chunks(id,source_id,project_id,stable_id,kind,title,path,content,source_range,content_hash)
     VALUES($1,$2,$3,$1,'heading','Release policy','release-policy.md',$4,'{"startLine":1,"endLine":2}',$5)`,
    [chunkId, sourceId, sourceProjectId, content, sha256(content)],
  );

  async function addDerivedMessage(visibility: "private" | "project") {
    const { runId } = await seedScratchRun(instance.db, {
      projectId,
      createdByUserId: userId,
      visibility,
    });
    const messageId = randomUUID();

    await instance.pool.query(
      `UPDATE runs SET knowledge_access='{"schemaVersion":2,"state":"complete","generation":1,"restrictions":[]}' WHERE id=$1`,
      [runId],
    );
    await instance.pool.query(
      "UPDATE scratch_runs SET lesson_sources_from_launch=true,ambient_sources=$2::jsonb WHERE run_id=$1",
      [
        runId,
        JSON.stringify([
          { tier: "indexed", projectId: sourceProjectId, chunkId },
        ]),
      ],
    );
    await instance.pool.query(
      "INSERT INTO run_messages(id,run_id,sequence,role,content) VALUES($1,$2,1,'assistant',$3)",
      [messageId, runId, content],
    );

    return { runId, userId, messageId };
  }

  const privateSource = await addDerivedMessage("private");

  await expect(
    previewPersonalScratchLessons(instance.db, privateSource, {
      messageId: privateSource.messageId,
    }),
  ).resolves.toMatchObject({
    outcome: "insufficient_evidence",
    candidates: [],
  });

  const sharedSource = await addDerivedMessage("project");
  const preview = await previewTaskRunLessons(instance.db, {
    ...sharedSource,
    scratch: { messageId: sharedSource.messageId },
  });
  const receipt = await submitTaskRunLessons(
    instance.db,
    sharedSource,
    {
      previewToken: z.string().parse(preview.previewToken),
      idempotencyKey: randomUUID(),
      selected: [
        { candidateId: z.string().parse(preview.candidates[0]?.candidateId) },
      ],
    },
    "scratch",
  );
  const proposalId = z.string().parse(receipt.items[0]?.reviewId);
  const principal = { kind: "user" as const, userId };
  const witness = await instance.pool.query<{ id: string }>(
    "SELECT draft->'evidence'->0->'reference'->>'id' AS id FROM brain_proposals WHERE id=$1",
    [proposalId],
  );
  const witnessId = z.string().parse(witness.rows[0]?.id);

  await expect(
    getKnowledgeWitnessContent(instance.db, principal, witnessId),
  ).resolves.toContain(content);
  await instance.pool.query(
    "DELETE FROM project_members WHERE user_id=$1 AND project_id=$2",
    [userId, sourceProjectId],
  );
  for (const read of [
    () => getKnowledgeWitnessContent(instance.db, principal, witnessId),
    () => inspectKnowledgeProposal(instance.db, principal, proposalId),
  ]) {
    await expect(read()).rejects.toMatchObject({
      details: { reason: "knowledge_reference_unavailable" },
    });
  }
});
