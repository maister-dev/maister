import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";

import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { createHitlAssignmentForRun } from "@/lib/assignments/service";
import { assignments, hitlRequests, nodeAttempts, runs } from "@/lib/db/schema";
import { cascadeAbandonRunTree } from "@/lib/orchestrator/cascade";
import { getActivityFeed } from "@/lib/queries/activity";
import { closeCrashedNodeAttempts } from "@/lib/runs/crash-recover";
import { reconcileClosedFlowNodeQuestions } from "@/lib/runs/flow-question-lifecycle";
import { runPass2 } from "@/lib/runs/keepalive-sweeper";
import {
  crashRunningRun,
  crashWaitingOnChildren,
  markAbandoned,
} from "@/lib/runs/state-transitions";
import { stopWorkbenchRun } from "@/lib/workbench-lifecycle/service";
import {
  seedProject,
  seedRun,
  seedWorkspace,
} from "@/test-support/execution-host-seed";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { seedHistoricalAssignment } from "@/test-support/historical-host-workspace";
import { upgradeMainTestDb } from "@/test-support/migration-upgrade";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
  startMainPostgresTestDbUpTo,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let testDatabase: StartedPostgresTestDb;
let db: Db;

vi.mock("@/lib/db/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/client")>()),
  getDb: () => db,
}));
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  requireActiveSession: async () => ({
    id: "lifecycle-operator",
    role: "admin",
  }),
  requireProjectAction: async () => undefined,
}));

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "flow_node_question_lifecycle",
  });
  db = testDatabase.db;
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

const seedLegacyWorkspace: typeof seedWorkspace = async (db, input) => {
  const id = randomUUID();
  const branch = input.branch ?? `maister/eh-${id.slice(0, 8)}`;

  // The 0406 workspace table predates the handoff columns in the current schema.
  await db.execute(sql`
    INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path)
    VALUES (${id}, ${input.runId}, ${input.projectId}, ${branch},
            ${input.worktreePath}, ${input.parentRepoPath})
  `);

  return id;
};

type QuestionRows = Readonly<{
  attempt: typeof nodeAttempts.$inferInsert;
  question: typeof hitlRequests.$inferInsert;
}>;

async function insertCurrentQuestion(
  db: Db,
  { attempt, question }: QuestionRows,
): Promise<void> {
  await db.insert(nodeAttempts).values(attempt);
  await db.insert(hitlRequests).values(question);
}

// A current Drizzle insert names columns introduced after the 0406 cutoff,
// including the two output-repair fields added by 0544.
async function insert0406Question(
  db: Db,
  { attempt, question }: QuestionRows,
): Promise<void> {
  await db.execute(sql`
    INSERT INTO node_attempts(id,run_id,node_id,node_type,status,attempt,execution_assignment_id,action_prompt_ordinal,action_resume)
    VALUES(${attempt.id},${attempt.runId},${attempt.nodeId},${attempt.nodeType},${attempt.status},${attempt.attempt},
      ${attempt.executionAssignmentId},${attempt.actionPromptOrdinal},${JSON.stringify(attempt.actionResume)}::jsonb)
  `);
  await db.execute(sql`
    INSERT INTO hitl_requests(id,run_id,step_id,kind,prompt,activation_state,flow_node_attempt_id,flow_request_key,schema)
    VALUES(${question.id},${question.runId},${question.stepId},${question.kind},${question.prompt},${question.activationState},
      ${question.flowNodeAttemptId},${question.flowRequestKey},${JSON.stringify(question.schema)}::jsonb)
  `);
}

const currentSchema = {
  writeWorkspace: seedWorkspace,
  writeQuestion: insertCurrentQuestion,
  async writeAssignment(db: Db, runId: string): Promise<string> {
    const { assignment } = await fakeExecutionHosts(db, { runId });

    if (!assignment) throw new Error("Expected a parked Run assignment");

    return assignment.id;
  },
};
const schema0406 = {
  writeWorkspace: seedLegacyWorkspace,
  writeQuestion: insert0406Question,
  async writeAssignment(db: Db, runId: string): Promise<string> {
    // The 0406 Run predates the private conversation guard in mintAssignment.
    const { hostId } = await fakeExecutionHosts(db);
    const assignment = await db.transaction((tx) =>
      seedHistoricalAssignment(tx, { runId, hostId }),
    );

    return assignment.id;
  },
};

async function seedParkedQuestion(
  db: StartedPostgresTestDb["db"],
  { writeWorkspace, writeQuestion, writeAssignment } = currentSchema,
) {
  const projectId = await seedProject(db);
  const runId = await seedRun(db, {
    projectId,
    runKind: "flow",
    status: "NeedsInputIdle",
  });

  await writeWorkspace(db, {
    runId,
    projectId,
    parentRepoPath: "/tmp/flow-question-test",
    worktreePath: `/tmp/flow-question-test/${runId}`,
  });
  const assignmentId = await writeAssignment(db, runId);
  const attemptId = randomUUID();
  const questionId = randomUUID();

  const attempt: typeof nodeAttempts.$inferInsert = {
    id: attemptId,
    runId,
    nodeId: "design",
    nodeType: "ai_coding",
    status: "NeedsInput",
    attempt: 1,
    executionAssignmentId: assignmentId,
    actionPromptOrdinal: 1,
    actionResume: {
      version: 1,
      kind: "node_question",
      questionId,
      checkpointCommandId: "fixture-checkpoint",
      sourceCommandId: "fixture-prompt",
      sourceAssignmentId: assignmentId,
      assignmentId,
      sourceIncarnationId: "fixture-incarnation",
      promptOrdinal: 1,
      resumeSessionId: "fixture-acp-session",
    },
  };
  const question: typeof hitlRequests.$inferInsert = {
    id: questionId,
    runId,
    stepId: "design",
    kind: "agent_question",
    prompt: "Which path?",
    activationState: "active",
    flowNodeAttemptId: attemptId,
    flowRequestKey: "choose-path",
    schema: {
      schemaVersion: 1,
      fields: [{ name: "path", type: "string", required: true }],
      flowQuestion: {
        nodeAttemptId: attemptId,
        promptOrdinal: 0,
        commandId: "fixture-prompt",
        assignmentId,
        incarnationId: "fixture-incarnation",
      },
      supervisorSessionId: "fixture-host-session",
      tokenId: "fixture-token",
      requestDigest: "a".repeat(64),
    },
  };

  await writeQuestion(db, { attempt, question });
  const work = await createHitlAssignmentForRun({
    db,
    runId,
    stepId: "design",
    hitlRequestId: questionId,
    actionKind: "agent_question",
    title: "Which path?",
    roleRefs: [],
  });

  return { projectId, runId, attemptId, questionId, workId: work.id };
}

it.each([
  "crash",
  "waiting-crash",
  "ttl",
  "abandon",
  "cascade",
  "stop",
] as const)(
  "IT-EDGE-ASK-03 closes an unanswered node question and its Inbox work through %s",
  async (operation) => {
    const { projectId, runId, attemptId, questionId, workId } =
      await seedParkedQuestion(testDatabase.db);

    switch (operation) {
      case "crash":
        await expect(
          crashRunningRun(runId, "agent-session-gone", {
            db,
            fromStatuses: ["NeedsInputIdle"],
          }),
        ).resolves.toMatchObject({ ok: true });
        expect(
          await closeCrashedNodeAttempts(db, { runId, nodeId: "design" }),
        ).toEqual([attemptId]);
        break;
      case "waiting-crash":
        await db
          .update(runs)
          .set({ status: "WaitingOnChildren" })
          .where(eq(runs.id, runId));
        await expect(
          crashWaitingOnChildren(runId, "agent-session-gone", { db }),
        ).resolves.toMatchObject({ ok: true });
        break;
      case "ttl":
        await db
          .update(runs)
          .set({ checkpointAt: new Date(0) })
          .where(eq(runs.id, runId));
        await expect(runPass2(db)).resolves.toBe(1);
        break;
      case "abandon":
        await expect(markAbandoned(runId, { db })).resolves.toMatchObject({
          ok: true,
        });
        break;
      case "cascade": {
        const parent = await seedRun(testDatabase.db, {
          projectId,
          runKind: "flow",
          status: "WaitingOnChildren",
        });

        await db
          .update(runs)
          .set({ parentRunId: parent, rootRunId: parent })
          .where(eq(runs.id, runId));
        await expect(
          cascadeAbandonRunTree(parent, null, "user_stopped", { db }),
        ).resolves.toMatchObject({ cascadedRunIds: [runId] });
        break;
      }
      case "stop":
        expect(await getActivityFeed(projectId)).toContainEqual(
          expect.objectContaining({ id: `hitl-${questionId}` }),
        );
        await expect(stopWorkbenchRun(runId)).resolves.toMatchObject({
          ok: true,
          runStatus: "Review",
        });
        expect(await getActivityFeed(projectId)).not.toContainEqual(
          expect.objectContaining({ id: `hitl-${questionId}` }),
        );
        break;
    }

    const [row] = await db
      .select()
      .from(hitlRequests)
      .where(eq(hitlRequests.id, questionId));
    const [inbox] = await db
      .select()
      .from(assignments)
      .where(eq(assignments.id, workId));

    expect(row).toMatchObject({
      supersededAt: expect.any(Date),
      response: null,
      respondedAt: null,
      supersededByRunId: null,
      supersededByHitlRequestId: null,
      flowAnswerAcceptedAt: null,
    });
    expect(inbox.status).toBe("cancelled");
  },
);

it("retries a failed closure without rolling back an independent Run in the same sweep", async () => {
  const blocked = await seedParkedQuestion(testDatabase.db);
  const healthy = await seedParkedQuestion(testDatabase.db);
  const questionIds = [blocked.questionId, healthy.questionId];

  await db
    .update(runs)
    .set({ status: "Failed", endedAt: new Date(0) })
    .where(eq(runs.id, blocked.runId));
  await db
    .update(runs)
    .set({ status: "Failed", endedAt: new Date(1) })
    .where(eq(runs.id, healthy.runId));
  await db
    .update(hitlRequests)
    .set({ prompt: "Force test closure failure" })
    .where(eq(hitlRequests.id, blocked.questionId));

  await db.execute(sql`
    CREATE FUNCTION test_refuse_question_closure() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'test closure failure'; END; $$`);
  await db.execute(sql`
    CREATE TRIGGER test_refuse_question_closure BEFORE UPDATE OF superseded_at ON hitl_requests
    FOR EACH ROW WHEN (OLD.prompt = 'Force test closure failure')
    EXECUTE FUNCTION test_refuse_question_closure()`);

  try {
    await reconcileClosedFlowNodeQuestions(db);
    const rows = await db
      .select()
      .from(hitlRequests)
      .where(inArray(hitlRequests.id, questionIds));

    expect(rows.find((row) => row.id === blocked.questionId)).toMatchObject({
      supersededAt: null,
      flowReconciledAt: expect.any(Date),
    });
    expect(
      rows.find((row) => row.id === healthy.questionId)?.supersededAt,
    ).toBeInstanceOf(Date);
  } finally {
    await db.execute(
      sql`DROP TRIGGER test_refuse_question_closure ON hitl_requests`,
    );
    await db.execute(sql`DROP FUNCTION test_refuse_question_closure()`);
  }

  await reconcileClosedFlowNodeQuestions(db);
  const [deferred] = await db
    .select()
    .from(hitlRequests)
    .where(eq(hitlRequests.id, blocked.questionId));

  expect(deferred.supersededAt).toBeNull();
  await db
    .update(hitlRequests)
    .set({ flowReconciledAt: new Date(0) })
    .where(eq(hitlRequests.id, blocked.questionId));
  await reconcileClosedFlowNodeQuestions(db);
  const [recovered] = await db
    .select()
    .from(assignments)
    .where(eq(assignments.id, blocked.workId));

  expect(recovered.status).toBe("cancelled");
});

it("IT-EDGE-ASK-05 repairs a pre-upgrade orphan while retaining the task-question invariant", async () => {
  const cutoff = "0406_flow_node_questions";
  const prior = await startMainPostgresTestDbUpTo(
    {
      databaseName: "flow_node_question_closure_upgrade",
    },
    cutoff,
  );

  try {
    await declareCurrentTestDatabaseWriter(prior);
    const { projectId, runId, questionId, workId } = await seedParkedQuestion(
      prior.db,
      schema0406,
    );
    const taskId = randomUUID();
    const legacyQuestionId = randomUUID();

    await prior.db
      .execute(sql`INSERT INTO tasks(id,project_id,number,title,prompt)
      VALUES(${taskId},${projectId},1,'Request','Review')`);
    await prior.db
      .execute(sql`INSERT INTO hitl_requests(id,run_id,step_id,kind,prompt,schema,task_id,activation_state,retrigger_mode)
      VALUES (${legacyQuestionId},${runId},'previous','agent_question','Keep waiting','{}',${taskId},'active','agent')`);
    // This is the exact orphan old Stop/Abandon could have left before the upgrade.
    await prior.db
      .update(runs)
      .set({ status: "Abandoned", endedAt: new Date() })
      .where(eq(runs.id, runId));
    const close = (id: string) =>
      prior.db
        .update(hitlRequests)
        .set({ supersededAt: new Date() })
        .where(eq(hitlRequests.id, id));

    await expect(close(questionId)).rejects.toMatchObject({
      cause: {
        code: "23514",
        constraint: "hitl_requests_agent_question_supersession_check",
      },
    });
    await upgradeMainTestDb(prior, cutoff);
    await reconcileClosedFlowNodeQuestions(prior.db);

    expect(
      (
        await prior.db
          .select()
          .from(hitlRequests)
          .where(eq(hitlRequests.id, questionId))
      )[0],
    ).toMatchObject({
      supersededAt: expect.any(Date),
      respondedAt: null,
    });
    expect(
      (
        await prior.db
          .select()
          .from(assignments)
          .where(eq(assignments.id, workId))
      )[0].status,
    ).toBe("cancelled");
    await expect(close(legacyQuestionId)).rejects.toMatchObject({
      cause: {
        code: "23514",
        constraint: "hitl_requests_agent_question_supersession_check",
      },
    });
  } finally {
    await prior.stop();
  }
});
