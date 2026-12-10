import type { Server } from "node:http";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";

import { decideLibrarianCard } from "@/lib/librarian/card-decisions";
import {
  forgetPersonalMemory,
  listPersonalMemory,
} from "@/lib/librarian/memory";
import {
  previewPersonalScratchLessons,
  runPrivateScratchLessonSweep,
  submitPersonalScratchLessons,
} from "@/lib/personal-memory/scratch-lessons";
import {
  seedProject,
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
    const decision = {
      title: "Concise check results",
      markdown: packet[0]!.excerpt,
      evidence: [packet[0]!.identity],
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
  if (provider)
    await new Promise<void>((resolve, reject) =>
      provider.close((error) => (error ? reject(error) : resolve())),
    );
  await instance?.stop();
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

it("KW-11 preserves the owner-only Scratch source, converges manual and automatic candidates, and suppresses replay after Forget", async () => {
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
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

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
  const original = (
    await instance.pool.query(
      "SELECT id FROM librarian_cards WHERE source_scratch_run_id=$1",
      [automatic.runId],
    )
  ).rows[0].id;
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

it("KW-05 extracts an answered choice from a historical failed task Run and reuses its proposal", async () => {
  const { createDirectKnowledgeRecord } =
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

  await instance.pool.query(
    `INSERT INTO hitl_requests
      (id,run_id,step_id,kind,prompt,schema,response,answer_attribution,responded_at,additional_note)
     VALUES($1,$2,'review','form','How should failed checks display?',$3::jsonb,$4::jsonb,$5::jsonb,now(),'Reviewers need one line per failure.')`,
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
    ],
  );
  const commentId = randomUUID();

  await instance.pool.query(
    `INSERT INTO review_comments(id,run_id,hitl_request_id,node_id,gate_attempt,author_user_id,author_label,file_path,side,line,line_content,body)
     VALUES($1,$2,$3,'review',1,$4,'Reviewer','src/checks.ts','new',18,'return failure;','Keep the recorded failure reason available.')`,
    [commentId, runId, decisionId, userId],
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
    ]),
  );
  const input = {
    previewToken: z.string().parse(preview.previewToken),
    idempotencyKey: randomUUID(),
    selected: [{ candidateId: choice.candidateId }],
  };
  const submitted = await submitTaskRunLessons(instance.db, actor, input);

  expect(submitted.items).toMatchObject([{ reused: false, status: "pending" }]);
  const repeated = await submitTaskRunLessons(instance.db, actor, {
    ...input,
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
  await suggestLessonsFromFinishedTaskRun(instance.db, newRun);
  expect(providerCalls).toBe(previous + 1);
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
  expect(providerCalls).toBe(previous + 1);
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
  const preview = await previewTaskRunLessons(instance.db, { runId, userId });

  expect(preview.candidates).toHaveLength(2);
  const [manual, automatic] = preview.candidates;

  expect(manual!.evidence.map(({ anchor }) => anchor)).toEqual([
    `attempt:${manualId}`,
    `attempt:${manualAfter}`,
  ]);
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

  await instance.pool.query(
    "UPDATE scratch_runs SET visibility='private' WHERE run_id=$1",
    [runId],
  );
  await expect(
    reviewKnowledgeProposal(instance.db, {
      principal,
      proposalId,
      decision: "accept",
      idempotencyKey: randomUUID(),
      expectedRevision: 1,
      reason: "Reviewed source eligibility",
    }),
  ).rejects.toMatchObject({
    details: { reason: "knowledge_reference_unavailable" },
  });
});
