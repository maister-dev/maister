import { randomUUID } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { POST as postHumanAsk } from "@/app/api/v1/ext/projects/[slug]/tasks/[taskId]/human-asks/route";
import { issueAgentRunToken } from "@/lib/agents/tokens";
import * as schema from "@/lib/db/schema";
import {
  DIRECT_TASK_ASSIGNMENT_WRITER_CAPABILITY,
  DIRECT_TASK_ASSIGNMENT_WRITER_SETTING,
} from "@/lib/db/writer-capability";
import {
  AGENT_TASK_CONTRACT_SHA256,
  buildAgentTaskContract,
} from "@/lib/run-results/agent-task-schema";
import { crashRunningRun } from "@/lib/runs/state-transitions";
import { createOrActivateAgentQuestion } from "@/lib/services/agent-question";
import { markBudgetParkedRun } from "@/lib/services/hitl/budget-shared";
import { terminalizeHitlRunFailedInTx } from "@/lib/services/hitl/shared";
import {
  testPlatformRunnerRow,
  testRunnerSnapshot,
} from "@/lib/__tests__/runner-fixtures";
import { insertAssignedTask } from "@/test-support/assigned-task";
import {
  createFakeExecutionHost,
  fakeExecutionHosts,
  type FakeExecutionHost,
} from "@/test-support/fake-execution-host";
import { insertHistoricalPlatformRunner } from "@/test-support/historical-platform-runners";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { insertDirectPrimaryAgentRun } from "@/test-support/primary-task-launch";

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase<typeof schema>;
let fake: FakeExecutionHost;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "assigned_question_recovery_test",
  });
  db = testDatabase.db;
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

beforeEach(async () => {
  await testDatabase.pool.query('TRUNCATE TABLE "projects", "users" CASCADE');
  fake = createFakeExecutionHost();
});

const legacyFormSchema = {
  schemaVersion: 1 as const,
  fields: [
    {
      name: "target",
      type: "enum" as const,
      options: ["staging", "production"],
      required: true,
    },
  ],
};

async function seedPrimaryAgentRun(opts: {
  runStatus: "Running" | "NeedsInput" | "NeedsInputIdle";
}) {
  const userId = randomUUID();
  const projectId = randomUUID();
  const projectSlug = `aq-recovery-${projectId.slice(0, 8)}`;
  const taskId = randomUUID();
  const runnerId = `runner-${randomUUID().slice(0, 8)}`;
  const agentId = `team:worker-${randomUUID().slice(0, 8)}`;
  const linkId = randomUUID();

  await db.insert(schema.users).values({
    id: userId,
    email: `u-${userId.slice(0, 8)}@example.test`,
    name: "Tester",
    role: "admin",
  });
  await db.insert(schema.projects).values({
    id: projectId,
    slug: projectSlug,
    name: "AQ Recovery Project",
    repoPath: `/tmp/${projectSlug}`,
    taskKey: "AQR",
  });
  await insertHistoricalPlatformRunner(
    db,
    testPlatformRunnerRow(runnerId, "claude"),
  );
  await db.insert(schema.agents).values({
    id: agentId,
    packageName: "team",
    versionLabel: "v1.0.0",
    origin: "authored",
    name: "Worker",
    description: "Primary worker",
    workspace: "none",
    mode: "session",
    triggers: [],
    riskTier: "standard",
    sourcePath: "/tmp/worker.md",
  });
  await db.insert(schema.agentProjectLinks).values({
    id: linkId,
    agentId,
    projectId,
    enabled: true,
    runnerOverrideId: runnerId,
    taskParticipation: "manual",
  });
  await insertAssignedTask(db, {
    id: taskId,
    projectId,
    number: 1,
    title: "Assigned recovery task",
    prompt: "Execute carefully",
    assignedAgentLinkId: linkId,
    targetRevision: 1,
  });

  const runId = await insertDirectPrimaryAgentRun(testDatabase.pool, {
    status: "Running",
    projectId,
    slug: projectSlug,
    taskId,
    taskNumber: 1,
    targetRevision: 1,
    linkId,
    agentId,
    runnerId,
    userId,
    workspace: "none",
    deliveryPolicySnapshot: {
      strategy: "publish_branch",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
      deliveryObligation: "non_code_report",
    },
    contract: buildAgentTaskContract(),
    contractSha256: AGENT_TASK_CONTRACT_SHA256,
  });

  await db.insert(schema.runSessions).values({
    id: randomUUID(),
    runId,
    sessionName: "default",
    acpSessionId: randomUUID(),
    runnerSnapshot: testRunnerSnapshot(runnerId, "claude"),
  });

  const issued = await issueAgentRunToken({
    projectId,
    runId,
    agentId,
    db,
  });

  await db
    .update(schema.runs)
    .set({
      ...(opts.runStatus !== "Running" ? { status: opts.runStatus } : {}),
      currentStepId: "step-1",
      resumeRequestedAt: new Date(),
    })
    .where(eq(schema.runs.id, runId));

  return {
    userId,
    projectId,
    projectSlug,
    taskId,
    agentId,
    runId,
    tokenId: issued.tokenId,
    secret: issued.secret,
  };
}

async function seedQuestionsForRun(seeded: {
  projectId: string;
  taskId: string;
  runId: string;
  agentId: string;
}) {
  const pendingAnswerHitlId = randomUUID();
  const openAssignedHitlId = randomUUID();
  const openPermissionHitlId = randomUUID();

  await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT set_config(${DIRECT_TASK_ASSIGNMENT_WRITER_SETTING}, ${DIRECT_TASK_ASSIGNMENT_WRITER_CAPABILITY}, true)`,
    );
    await tx.insert(schema.hitlRequests).values([
      {
        id: pendingAnswerHitlId,
        runId: seeded.runId,
        taskId: seeded.taskId,
        stepId: "step-q1",
        kind: "agent_question",
        prompt: "Answered assigned question awaiting continuation",
        schema: legacyFormSchema,
        activationState: "active",
        reTriggerMode: "agent",
        assignedQuestionVersion: 1,
        assignedQuestionTurnOrdinal: 0,
        assignedQuestionRequestKey: "turn-0",
        assignedQuestionPayloadDigest: "a".repeat(64),
        requestedDisposition: "resume",
        chosenDisposition: "resume",
        continuationOutcome: "queued",
        acceptedId: randomUUID(),
        answerAcceptedAt: new Date(),
        respondedAt: new Date(),
        response: { target: "staging" },
      },
      {
        id: openAssignedHitlId,
        runId: seeded.runId,
        taskId: seeded.taskId,
        stepId: "step-q2",
        kind: "agent_question",
        prompt: "Open unanswered assigned question",
        schema: legacyFormSchema,
        activationState: "active",
        reTriggerMode: "agent",
        assignedQuestionVersion: 1,
        assignedQuestionTurnOrdinal: 1,
        assignedQuestionRequestKey: "turn-1",
        assignedQuestionPayloadDigest: "b".repeat(64),
        requestedDisposition: "resume",
      },
      {
        id: openPermissionHitlId,
        runId: seeded.runId,
        stepId: "step-perm",
        kind: "permission",
        prompt: "Open non-assigned permission checkpoint",
        schema: { kind: "permission" },
      },
    ]);

    await tx.insert(schema.taskClarifications).values({
      id: randomUUID(),
      taskId: seeded.taskId,
      seq: 1,
      originKind: "agent_run",
      originRunId: seeded.runId,
      originAgentId: seeded.agentId,
      reTriggerMode: "agent",
      question: "Open unanswered assigned question",
      questionSchema: legacyFormSchema,
      status: "open",
      sourceHitlRequestId: openAssignedHitlId,
    });
  });

  return { pendingAnswerHitlId, openAssignedHitlId, openPermissionHitlId };
}

async function seedPlainAgentRun() {
  const projectId = randomUUID();
  const projectSlug = `ask-token-${projectId.slice(0, 8)}`;
  const taskId = randomUUID();
  const runId = randomUUID();
  const agentId = `test:ask-${randomUUID().slice(0, 8)}`;

  await db.insert(schema.projects).values({
    id: projectId,
    slug: projectSlug,
    name: "Human Ask Token Audit",
    repoPath: `/tmp/${projectSlug}`,
    taskKey: "HAT",
  });
  await db.insert(schema.tasks).values({
    id: taskId,
    projectId,
    number: 1,
    title: "Clarify deployment",
    prompt: "Ask human",
  });
  await db.insert(schema.agents).values({
    id: agentId,
    packageName: "test",
    versionLabel: "v1.0.0",
    origin: "authored",
    name: "Ask agent",
    description: "Ask agent",
    workspace: "none",
    mode: "session",
    triggers: [],
    riskTier: "standard",
    sourcePath: "/tmp/ask-agent.md",
  });
  await db.insert(schema.runs).values({
    id: runId,
    runKind: "agent",
    projectId,
    taskId,
    agentId,
    status: "Running",
    currentStepId: "agent",
    flowVersion: "agent",
    flowRevision: "manual",
    agentWorkspace: "none",
  });

  const issued = await issueAgentRunToken({
    projectId,
    runId,
    agentId,
    db,
  });

  return {
    projectId,
    projectSlug,
    taskId,
    agentId,
    runId,
    tokenId: issued.tokenId,
    secret: issued.secret,
  };
}

describe("HITL terminal transitions clean up assigned questions and agent tokens", () => {
  it("crashRunningRun settles source question continuations and supersedes open assigned questions on agent runs", async () => {
    const seeded = await seedPrimaryAgentRun({ runStatus: "Running" });
    const questions = await seedQuestionsForRun(seeded);

    const outcome = await crashRunningRun(seeded.runId, "owner-poisoned", {
      db,
    });

    expect(outcome).toEqual({ ok: true });

    const [answered] = await db
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, questions.pendingAnswerHitlId));
    const [openAssigned] = await db
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, questions.openAssignedHitlId));
    const [openPerm] = await db
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, questions.openPermissionHitlId));

    expect(answered.continuationOutcome).toBe("refused");
    expect(answered.continuationReason).toBe("session_ended");
    expect(openAssigned.supersededAt).not.toBeNull();
    expect(openPerm.respondedAt).not.toBeNull();
    const [token] = await db.select().from(schema.projectTokens).where(eq(schema.projectTokens.id, seeded.tokenId));
    expect(token.revoked_at).toBeInstanceOf(Date);
    expect(token.revocation_reason).toBe("revoked");
    expect(await crashRunningRun(seeded.runId, "owner-poisoned", { db })).toEqual({
      ok: false, reason: "status-guard-mismatch",
    });
    const [retired] = await db.select().from(schema.projectTokens).where(eq(schema.projectTokens.id, seeded.tokenId));
    expect(retired.revoked_at).toEqual(token.revoked_at);
  });

  it("terminalizeHitlRunFailedInTx clears run step/resume, closes open HITL rows, settles continuations, supersedes open questions, and revokes agent tokens", async () => {
    const seeded = await seedPrimaryAgentRun({ runStatus: "NeedsInputIdle" });
    const questions = await seedQuestionsForRun(seeded);

    await db.transaction(async (tx) => {
      const row = await terminalizeHitlRunFailedInTx({
        tx,
        runId: seeded.runId,
        flowQuestionCloseReason: "test aborted",
        assignmentCloseReason: "test aborted",
        webhookData: { reason: "test_aborted" },
        domainCause: {
          code: "PRECONDITION",
          reason: "test_aborted",
          source: "hitl",
        },
        domainReason: "test_aborted",
      });

      expect(row?.runKind).toBe("agent");
    });

    const [run] = await db
      .select()
      .from(schema.runs)
      .where(eq(schema.runs.id, seeded.runId));
    const [answered] = await db
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, questions.pendingAnswerHitlId));
    const [openAssigned] = await db
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, questions.openAssignedHitlId));
    const [openPerm] = await db
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, questions.openPermissionHitlId));
    const [token] = await db
      .select()
      .from(schema.projectTokens)
      .where(eq(schema.projectTokens.id, seeded.tokenId));

    expect(run.status).toBe("Failed");
    expect(run.currentStepId).toBeNull();
    expect(run.resumeRequestedAt).toBeNull();
    expect(answered.continuationOutcome).toBe("refused");
    expect(answered.continuationReason).toBe("session_ended");
    expect(openAssigned.supersededAt).not.toBeNull();
    expect(openPerm.respondedAt).not.toBeNull();
    expect(token.revoked_at).not.toBeNull();
  });

  it("markBudgetParkedRun clears run step/resume, closes open HITL rows, settles continuations, supersedes open questions, and revokes agent tokens", async () => {
    const seeded = await seedPrimaryAgentRun({ runStatus: "NeedsInputIdle" });
    const questions = await seedQuestionsForRun(seeded);

    const status = await markBudgetParkedRun({
      db,
      runId: seeded.runId,
      ref: "refs/heads/parked",
    });

    expect(status).toBe("Abandoned");

    const [run] = await db
      .select()
      .from(schema.runs)
      .where(eq(schema.runs.id, seeded.runId));
    const [answered] = await db
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, questions.pendingAnswerHitlId));
    const [openAssigned] = await db
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, questions.openAssignedHitlId));
    const [openPerm] = await db
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, questions.openPermissionHitlId));
    const [token] = await db
      .select()
      .from(schema.projectTokens)
      .where(eq(schema.projectTokens.id, seeded.tokenId));

    expect(run.status).toBe("Abandoned");
    expect(run.currentStepId).toBeNull();
    expect(run.resumeRequestedAt).toBeNull();
    expect(answered.continuationOutcome).toBe("refused");
    expect(answered.continuationReason).toBe("session_ended");
    expect(openAssigned.supersededAt).not.toBeNull();
    expect(openPerm.respondedAt).not.toBeNull();
    expect(token.revoked_at).not.toBeNull();
  });
});

describe("human-asks revoked-token replay refusal and 200/202 token audit", () => {
  it("refuses revoked or expired issuing agent tokens before returning an existing question replay", async () => {
    const seeded = await seedPlainAgentRun();
    const { hosts } = await fakeExecutionHosts(db, {
      fake,
      runId: seeded.runId,
    });

    const created = await createOrActivateAgentQuestion(
      {
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        sourceRunId: seeded.runId,
        sourceAgentId: seeded.agentId,
        sourceTokenId: seeded.tokenId,
        question: "Which target should we pick?",
        schema: legacyFormSchema,
        reTriggerMode: "agent",
      },
      { db, executionHosts: hosts },
    );

    expect(created.activationState).toBe("pending_termination");

    // Revoke the token out-of-band (e.g. concurrent termination/activation).
    await db
      .update(schema.projectTokens)
      .set({ revoked_at: new Date(), revocation_reason: "revoked" })
      .where(eq(schema.projectTokens.id, seeded.tokenId));

    await expect(
      createOrActivateAgentQuestion(
        {
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          sourceRunId: seeded.runId,
          sourceAgentId: seeded.agentId,
          sourceTokenId: seeded.tokenId,
          question: "Which target should we pick?",
          schema: legacyFormSchema,
          reTriggerMode: "agent",
        },
        { db, executionHosts: hosts },
      ),
    ).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
      details: { reason: "token_revoked" },
    });
  });

  it("writes token_audit_log on both 202 pending_termination and 200 active replay responses", async () => {
    const seeded = await seedPlainAgentRun();
    const payload = {
      question: "Confirm deployment mode",
      schema: legacyFormSchema,
      reTriggerMode: "agent",
    };

    const callRoute = () =>
      postHumanAsk(
        new NextRequest(
          `http://localhost/api/v1/ext/projects/${seeded.projectSlug}/tasks/${seeded.taskId}/human-asks`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${seeded.secret}`,
              "content-type": "application/json",
            },
            body: JSON.stringify(payload),
          },
        ),
        {
          params: Promise.resolve({
            slug: seeded.projectSlug,
            taskId: seeded.taskId,
          }),
        },
      );

    // 1. Source run has no bound ACP session yet -> 202 pending_termination.
    const first = await callRoute();
    const firstBody = await first.json();

    expect(first.status, JSON.stringify(firstBody)).toBe(202);
    expect(firstBody.activationState).toBe("pending_termination");

    const auditsAfter202 = await db
      .select()
      .from(schema.tokenAuditLog)
      .where(
        and(
          eq(schema.tokenAuditLog.token_id, seeded.tokenId),
          eq(schema.tokenAuditLog.status_code, 202),
        ),
      );

    expect(auditsAfter202).toHaveLength(1);

    // 2. Mark the question active while keeping the token unrevoked to exercise the 200 replay audit path.
    await db
      .update(schema.hitlRequests)
      .set({ activationState: "active" })
      .where(eq(schema.hitlRequests.id, firstBody.hitlRequestId));

    const replay = await callRoute();
    const replayBody = await replay.json();

    expect(replay.status, JSON.stringify(replayBody)).toBe(200);
    expect(replayBody.activationState).toBe("active");

    const auditsAfter200 = await db
      .select()
      .from(schema.tokenAuditLog)
      .where(
        and(
          eq(schema.tokenAuditLog.token_id, seeded.tokenId),
          eq(schema.tokenAuditLog.status_code, 200),
        ),
      );

    expect(auditsAfter200).toHaveLength(1);
  });
});
