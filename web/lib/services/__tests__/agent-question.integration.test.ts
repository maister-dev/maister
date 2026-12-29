import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";

import { and, desc, eq, gt } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { objectDigest } from "../../../../runtime/object-integrity";
import { buildCompiledMcp, connectCompiledMcp } from "../../../../mcp/test-support/compiled-client";

import { lockAgentEventClaim } from "@/lib/agents/event-claims";
import { issueAgentRunToken } from "@/lib/agents/tokens";
import { runWorkspaceGcSweep } from "@/lib/gc/workspace-gc";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import {
  acceptInteractiveTaskLaunch,
  taskLaunchSettingsToken,
} from "@/lib/tasks/launch-intent";
import { prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import * as schema from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { operationalContractFixture } from "@/test-support/operational-agent";
import { testRunnerSnapshot } from "@/lib/__tests__/runner-fixtures";
import { finalizeAgentRun } from "@/lib/agents/launch";
import {
  cancelOpenAgentQuestionsForTask,
  cancelOpenAgentQuestionsForTaskInTransaction,
  createOrActivateAgentQuestion,
  recoverPendingAgentQuestions,
} from "@/lib/services/agent-question";
import { respondToHitl } from "@/lib/services/hitl";
import {
  reserveStructuredAskUpload,
  uploadStructuredAskMedia,
} from "@/lib/services/structured-ask-uploads";
import { prepareAgentQuestionMedia } from "@/lib/services/agent-question-media";
import { readRuntimeObjectContent } from "@/lib/execution-host/runtime-objects";
import { issueUserAccessToken } from "@/lib/tokens/issue";
import { mediaStructuredAskDeclarationSchema } from "@/lib/structured-ask";
import { validateHitlResponse } from "@/lib/flows/hitl-validate";
import {
  createFakeExecutionHost,
  fakeExecutionHosts,
  fencedError,
  type FakeExecutionHost,
} from "@/test-support/fake-execution-host";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";
import { mkdtempReal } from "@/test-support/worktree-test-root";

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase<typeof schema>;
let fake: FakeExecutionHost;
let activeSessionUserId = "";
vi.mock("@/lib/db/client", () => ({ getDb: () => db }));
vi.mock("@/lib/authz", async (original) => ({
  ...(await original<typeof import("@/lib/authz")>()),
  requireActiveSession: async () => ({ id: activeSessionUserId }),
}));

type Seed = {
  projectId: string;
  taskId: string;
  runId: string;
  agentId: string;
  acpSessionId: string;
};

const mediaForm = {
  kind: "structured_ask",
  version: 2,
  sections: [{ title: "Review", questions: [
    { id: "correction", type: "file", label: "Correction", required: true },
  ] }],
} as const;

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "agent_question_service_test",
  });
  db = testDatabase.db;
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

beforeEach(async () => {
  await testDatabase.pool.query('TRUNCATE TABLE "projects" CASCADE');
  // ADR-166: a fresh fake local host per case — the source session is torn
  // down through the client bound to the source run's assignment.
  fake = createFakeExecutionHost();
});

async function seed(options: { agentId?: string } = {}): Promise<Seed> {
  const projectId = randomUUID();
  const taskId = randomUUID();
  const runId = randomUUID();
  const agentId = options.agentId ?? `test:${randomUUID().slice(0, 8)}`;
  const acpSessionId = randomUUID();

  await db.insert(schema.projects).values({
    id: projectId,
    slug: `human-ask-${projectId.slice(0, 8)}`,
    name: "Human ask",
    repoPath: `/tmp/${projectId}`,
    taskKey: "ASK",
  });
  await db.insert(schema.tasks).values({
    id: taskId,
    projectId,
    number: 1,
    title: "Clarify target",
    prompt: "Deploy the service",
  });
  await db.insert(schema.agents).values({
    id: agentId,
    packageName: "test",
    versionLabel: "v1",
    origin: "authored",
    name: "Test agent",
    description: "Test agent",
    workspace: "none",
    mode: "session",
    triggers: [],
    riskTier: "standard",
    sourcePath: "/tmp/test-agent.md",
  }).onConflictDoNothing({ target: schema.agents.id });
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
  await db.insert(schema.runSessions).values({
    id: randomUUID(),
    runId,
    sessionName: "default",
    acpSessionId,
    runnerSnapshot: testRunnerSnapshot("claude-code", "claude"),
  });

  return { projectId, taskId, runId, agentId, acpSessionId };
}

function input(seed: Seed) {
  return {
    projectId: seed.projectId,
    taskId: seed.taskId,
    sourceRunId: seed.runId,
    sourceAgentId: seed.agentId,
    question: "Which deployment target should be used?",
    schema: {
      schemaVersion: 1,
      fields: [
        {
          name: "target",
          type: "enum" as const,
          required: true,
          options: ["staging", "production"],
        },
      ],
    },
    reTriggerMode: "agent" as const,
  };
}

// The fake registered as THE local host, with the run's `launch` assignment
// minted so the teardown binds the way a driven run's would.
async function hostsFor(seed: Pick<Seed, "runId">) {
  const { hosts } = await fakeExecutionHosts(db, { fake, runId: seed.runId });

  return hosts;
}

// A live supervisor session for the seeded source run, as its driver left it.
function liveSource(
  sessionId: string,
  seed: Seed,
  acpSessionId: string = seed.acpSessionId,
): void {
  fake.sessions.set(sessionId, {
    sessionId,
    runId: seed.runId,
    stepId: "agent",
    acpSessionId,
    executionWorkspaceId: "ws-source",
    assignmentEpoch: 1,
    createdByCommandId: "seed",
    status: "live",
  });
}

function deletedSessions(): string[] {
  return fake.callsOf("deleteSession").map((call) => call.args[0] as string);
}

async function activateQuestion(seed: Seed, question = input(seed).question) {
  return await createOrActivateAgentQuestion(
    { ...input(seed), question },
    { db, executionHosts: await hostsFor(seed) },
  );
}

async function createSiblingQuestion(seed: Seed, question: string) {
  const runId = randomUUID();
  const acpSessionId = randomUUID();

  await db.insert(schema.runs).values({
    id: runId,
    runKind: "agent",
    projectId: seed.projectId,
    taskId: seed.taskId,
    agentId: seed.agentId,
    status: "Running",
    currentStepId: "agent",
    flowVersion: "agent",
    flowRevision: "manual",
    agentWorkspace: "none",
  });
  await db.insert(schema.runSessions).values({
    id: randomUUID(),
    runId,
    sessionName: "default",
    acpSessionId,
    runnerSnapshot: testRunnerSnapshot("claude-code", "claude"),
  });

  return await activateQuestion({ ...seed, runId, acpSessionId }, question);
}

async function seedHumanUser(userId: string): Promise<void> {
  await db.insert(schema.users).values({
    id: userId,
    name: "Human responder",
    email: `${userId}@example.test`,
    accountStatus: "active",
  });
}

/**
 * The events ONE action wrote, not every event on the task.
 *
 * Creating the question is itself a decision opening now — `createHitlRequest`
 * is the single writer of `hitl_requests` and emits `run.needs_input` in the
 * same transaction (ADR-169 amendment) — so a task-wide `toEqual` compares the
 * ANSWER's events against the creation's too. Snapshot the high-water mark
 * before the act and read past it; that keeps these assertions exact without
 * making them re-list every kind the bus grows later.
 */
async function maxEventId(): Promise<number> {
  const [row] = await db
    .select({ id: schema.domainEvents.id })
    .from(schema.domainEvents)
    .orderBy(desc(schema.domainEvents.id))
    .limit(1);

  return row?.id ?? 0;
}

describe("agent-question lifecycle (ADR-136, integration)", () => {
  it("persists intent, terminates the source, then atomically activates one assignment", async () => {
    const seeded = await seed();
    const hosts = await hostsFor(seeded);

    liveSource("supervisor-session-1", seeded);

    const result = await createOrActivateAgentQuestion(input(seeded), {
      db,
      executionHosts: hosts,
    });

    expect(result.activationState).toBe("active");
    expect(result.created).toBe(true);
    expect(deletedSessions()).toEqual(["supervisor-session-1"]);
    // ADR-166: the teardown is a fenced `session.delete` under the source
    // run's assignment.
    expect(fake.callsOf("deleteSession")[0]?.envelope).toMatchObject({
      command: { kind: "session.delete" },
      fence: { runId: seeded.runId, assignmentEpoch: 1 },
    });

    const [source] = await db
      .select({ status: schema.runs.status })
      .from(schema.runs)
      .where(eq(schema.runs.id, seeded.runId));
    const [request] = await db
      .select({
        activationState: schema.hitlRequests.activationState,
        taskId: schema.hitlRequests.taskId,
      })
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, result.hitlRequestId));
    const [clarification] = await db
      .select({
        seq: schema.taskClarifications.seq,
        sourceHitlRequestId: schema.taskClarifications.sourceHitlRequestId,
      })
      .from(schema.taskClarifications)
      .where(eq(schema.taskClarifications.taskId, seeded.taskId));
    const [assignment] = await db
      .select({
        status: schema.assignments.status,
        actionKind: schema.assignments.actionKind,
      })
      .from(schema.assignments)
      .where(eq(schema.assignments.hitlRequestId, result.hitlRequestId));

    expect(source?.status).toBe("Done");
    expect(request).toEqual({
      activationState: "active",
      taskId: seeded.taskId,
    });
    expect(clarification).toEqual({
      seq: 1,
      sourceHitlRequestId: result.hitlRequestId,
    });
    expect(assignment).toEqual({
      status: "open",
      actionKind: "agent_question",
    });
  });

  it("retries a durable pending ask after a retryable supervisor error without a duplicate row", async () => {
    const seeded = await seed();
    const hosts = await hostsFor(seeded);

    fake.failOnce(
      "listSessions",
      new MaisterError("EXECUTOR_UNAVAILABLE", "supervisor offline"),
    );
    await expect(
      createOrActivateAgentQuestion(input(seeded), {
        db,
        executionHosts: hosts,
      }),
    ).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });

    const [pending] = await db
      .select({
        id: schema.hitlRequests.id,
        activationState: schema.hitlRequests.activationState,
      })
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.runId, seeded.runId));

    expect(pending?.activationState).toBe("pending_termination");

    liveSource("supervisor-session-2", seeded);
    const replay = await createOrActivateAgentQuestion(input(seeded), {
      db,
      executionHosts: hosts,
    });

    expect(replay).toMatchObject({
      hitlRequestId: pending?.id,
      activationState: "active",
      created: false,
    });
    expect(deletedSessions()).toEqual(["supervisor-session-2"]);
    const rows = await db
      .select({ id: schema.hitlRequests.id })
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.runId, seeded.runId));

    expect(rows).toHaveLength(1);
    await expect(
      createOrActivateAgentQuestion(
        { ...input(seeded), question: "Use staging or production?" },
        { db, executionHosts: hosts },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("activates when the listed source session exits before its delete request", async () => {
    const seeded = await seed();
    const hosts = await hostsFor(seeded);

    liveSource("supervisor-session-gone", seeded);
    // The session exits between the list and the delete: the host answers
    // `gone` and the ask still activates.
    fake.onCall("deleteSession", () => {
      fake.sessions.delete("supervisor-session-gone");
    });

    const result = await createOrActivateAgentQuestion(input(seeded), {
      db,
      executionHosts: hosts,
    });

    expect(result.activationState).toBe("active");
    const [source] = await db
      .select({ status: schema.runs.status })
      .from(schema.runs)
      .where(eq(schema.runs.id, seeded.runId));

    expect(source?.status).toBe("Done");
  });

  it("keeps the intent pending when source deletion is temporarily unavailable", async () => {
    const seeded = await seed();
    const hosts = await hostsFor(seeded);

    liveSource("supervisor-session-retry", seeded);
    fake.failOnce(
      "deleteSession",
      new MaisterError("EXECUTOR_UNAVAILABLE", "supervisor restart"),
    );

    await expect(
      createOrActivateAgentQuestion(input(seeded), {
        db,
        executionHosts: hosts,
      }),
    ).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });

    const [request] = await db
      .select({ activationState: schema.hitlRequests.activationState })
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.runId, seeded.runId));

    expect(request?.activationState).toBe("pending_termination");
  });

  it("fails a source-session identity mismatch without exposing an Inbox assignment", async () => {
    const seeded = await seed();
    const hosts = await hostsFor(seeded);

    liveSource("supervisor-session-mismatch", seeded, randomUUID());

    await expect(
      createOrActivateAgentQuestion(input(seeded), {
        db,
        executionHosts: hosts,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(deletedSessions()).toEqual([]);

    const [request] = await db
      .select({ activationState: schema.hitlRequests.activationState })
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.runId, seeded.runId));
    const assignments = await db
      .select({ id: schema.assignments.id })
      .from(schema.assignments)
      .where(eq(schema.assignments.runId, seeded.runId));

    expect(request?.activationState).toBe("failed");
    expect(assignments).toEqual([]);
  });

  it("normalizes a source crash after durable intent into the human-ask Done outcome", async () => {
    const seeded = await seed();
    const hosts = await hostsFor(seeded);

    fake.failOnce(
      "listSessions",
      new MaisterError("EXECUTOR_UNAVAILABLE", "supervisor offline"),
    );
    await expect(
      createOrActivateAgentQuestion(input(seeded), {
        db,
        executionHosts: hosts,
      }),
    ).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });
    await db
      .update(schema.runs)
      .set({ status: "Crashed", endedAt: new Date() })
      .where(eq(schema.runs.id, seeded.runId));

    const result = await createOrActivateAgentQuestion(input(seeded), {
      db,
      executionHosts: hosts,
    });

    const [source] = await db
      .select({ status: schema.runs.status })
      .from(schema.runs)
      .where(eq(schema.runs.id, seeded.runId));

    expect(result.activationState).toBe("active");
    expect(source?.status).toBe("Done");
  });

  it("defers generic terminal finalization until the pending human ask owns Done", async () => {
    const seeded = await seed();
    const hosts = await hostsFor(seeded);

    fake.failOnce(
      "listSessions",
      new MaisterError("EXECUTOR_UNAVAILABLE", "supervisor offline"),
    );
    await expect(
      createOrActivateAgentQuestion(input(seeded), {
        db,
        executionHosts: hosts,
      }),
    ).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });

    await expect(
      finalizeAgentRun(seeded.runId, "Crashed", {
        db,
        reason: "supervisor reported session crash",
      }),
    ).resolves.toEqual({ finalized: false });

    const [deferredSource] = await db
      .select({ status: schema.runs.status })
      .from(schema.runs)
      .where(eq(schema.runs.id, seeded.runId));

    expect(deferredSource?.status).toBe("Running");

    const activated = await createOrActivateAgentQuestion(input(seeded), {
      db,
      executionHosts: hosts,
    });
    const [source] = await db
      .select({ status: schema.runs.status })
      .from(schema.runs)
      .where(eq(schema.runs.id, seeded.runId));

    expect(activated.activationState).toBe("active");
    expect(source?.status).toBe("Done");
  });

  it("supersedes every still-open sibling and its assignment only after a successor run exists", async () => {
    const seeded = await seed();
    const hosts = await hostsFor(seeded);
    const created = await createOrActivateAgentQuestion(input(seeded), {
      db,
      executionHosts: hosts,
    });
    const successorRunId = randomUUID();
    const operationalRunId = randomUUID();
    const operationalQuestionId = randomUUID();

    await db.insert(schema.runs).values({
      id: operationalRunId,
      runKind: "agent",
      agentKind: "operational",
      resultContract: operationalContractFixture("none"),
      agentWorkspace: "none",
      projectId: seeded.projectId,
      taskId: seeded.taskId,
      agentId: seeded.agentId,
      status: "NeedsInputIdle",
      currentStepId: "agent",
      flowVersion: "agent",
    });
    await db.insert(schema.hitlRequests).values({
      id: operationalQuestionId,
      runId: operationalRunId,
      taskId: seeded.taskId,
      stepId: "agent",
      kind: "agent_question",
      activationState: "active",
      reTriggerMode: "agent",
      prompt: "Confirm an independent operation",
      schema: input(seeded).schema,
    });

    await db.insert(schema.runs).values({
      id: successorRunId,
      runKind: "agent",
      projectId: seeded.projectId,
      taskId: seeded.taskId,
      agentId: seeded.agentId,
      status: "Pending",
      currentStepId: "agent",
      flowVersion: "agent",
      flowRevision: "manual",
      agentWorkspace: "none",
    });

    expect(
      await cancelOpenAgentQuestionsForTask({
        db,
        taskId: seeded.taskId,
        supersedingRunId: successorRunId,
      }),
    ).toBe(1);
    expect(
      await cancelOpenAgentQuestionsForTask({
        db,
        taskId: seeded.taskId,
        supersedingRunId: successorRunId,
      }),
    ).toBe(0);

    const [request] = await db
      .select({ supersededByRunId: schema.hitlRequests.supersededByRunId })
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, created.hitlRequestId));
    const [clarification] = await db
      .select({
        supersededByRunId: schema.taskClarifications.supersededByRunId,
      })
      .from(schema.taskClarifications)
      .where(
        eq(
          schema.taskClarifications.sourceHitlRequestId,
          created.hitlRequestId,
        ),
      );
    const [assignment] = await db
      .select({ status: schema.assignments.status })
      .from(schema.assignments)
      .where(eq(schema.assignments.hitlRequestId, created.hitlRequestId));

    expect(request?.supersededByRunId).toBe(successorRunId);
    expect(clarification?.supersededByRunId).toBe(successorRunId);
    expect(assignment?.status).toBe("cancelled");
    const [independent] = await db
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, operationalQuestionId));

    expect(independent.supersededAt).toBeNull();
    expect(
      (
        await db
          .select()
          .from(schema.runs)
          .where(eq(schema.runs.id, operationalRunId))
      )[0].status,
    ).toBe("NeedsInputIdle");
  });

  it("serializes a human answer and successor supersession into one terminal winner", async () => {
    const seeded = await seed();
    const question = await activateQuestion(seeded);
    const successorRunId = randomUUID();
    const actor = {
      kind: "user" as const,
      userId: "answer-launch-racer",
      label: "Human responder",
      preauthorizedProjectId: seeded.projectId,
    };

    await seedHumanUser(actor.userId);
    await db.insert(schema.runs).values({
      id: successorRunId,
      runKind: "agent",
      projectId: seeded.projectId,
      taskId: seeded.taskId,
      agentId: seeded.agentId,
      status: "Pending",
      currentStepId: "agent",
      flowVersion: "agent",
      flowRevision: "manual",
      agentWorkspace: "none",
    });

    const [answer, supersession] = await Promise.allSettled([
      respondToHitl(
        {
          runId: seeded.runId,
          hitlRequestId: question.hitlRequestId,
          body: { response: { target: "staging" } },
        },
        actor,
        { db },
      ),
      db.transaction(
        async (tx) =>
          await cancelOpenAgentQuestionsForTaskInTransaction(tx, {
            taskId: seeded.taskId,
            supersedingRunId: successorRunId,
          }),
      ),
    ]);

    const answerWon =
      answer.status === "fulfilled" && answer.value.status === 200;
    const supersessionWon =
      supersession.status === "fulfilled" && supersession.value === 1;

    expect(answerWon || supersessionWon).toBe(true);
    expect(answerWon && supersessionWon).toBe(false);

    const [request] = await db
      .select({
        respondedAt: schema.hitlRequests.respondedAt,
        supersededAt: schema.hitlRequests.supersededAt,
      })
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, question.hitlRequestId));
    const [assignment] = await db
      .select({ status: schema.assignments.status })
      .from(schema.assignments)
      .where(eq(schema.assignments.hitlRequestId, question.hitlRequestId));

    expect(request?.respondedAt !== null).toBe(answerWon);
    expect(request?.supersededAt !== null).toBe(supersessionWon);
    expect(assignment?.status).toBe(answerWon ? "completed" : "cancelled");
  });

  it("recovers a pending ask after the source naturally exits without another MCP call", async () => {
    const seeded = await seed();
    const hosts = await hostsFor(seeded);

    fake.failOnce(
      "listSessions",
      new MaisterError("EXECUTOR_UNAVAILABLE", "supervisor offline"),
    );
    await expect(
      createOrActivateAgentQuestion(input(seeded), {
        db,
        executionHosts: hosts,
      }),
    ).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });
    await db
      .update(schema.runs)
      .set({ status: "Done", endedAt: new Date() })
      .where(eq(schema.runs.id, seeded.runId));
    await db
      .update(schema.runSessions)
      .set({ acpSessionId: null })
      .where(eq(schema.runSessions.runId, seeded.runId));

    expect(
      await recoverPendingAgentQuestions({
        db,
        sessions: [],
        executionHosts: hosts,
      }),
    ).toBe(1);

    const [request] = await db
      .select({ activationState: schema.hitlRequests.activationState })
      .from(schema.hitlRequests)
      .where(and(eq(schema.hitlRequests.runId, seeded.runId)));

    expect(request?.activationState).toBe("active");
  });

  it("recovers after source termination succeeded but the activation transaction rolled back", async () => {
    const seeded = await seed();
    const hosts = await hostsFor(seeded);

    liveSource("supervisor-session-rollback", seeded);

    await expect(
      createOrActivateAgentQuestion(input(seeded), {
        db,
        executionHosts: hosts,
        recordSuccessAudit: async () => {
          throw new Error("forced activation transaction rollback");
        },
      }),
    ).rejects.toThrow("forced activation transaction rollback");

    const [pending] = await db
      .select({ activationState: schema.hitlRequests.activationState })
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.runId, seeded.runId));
    const [runningSource] = await db
      .select({ status: schema.runs.status })
      .from(schema.runs)
      .where(eq(schema.runs.id, seeded.runId));

    expect(deletedSessions()).toEqual(["supervisor-session-rollback"]);
    expect(pending?.activationState).toBe("pending_termination");
    expect(runningSource?.status).toBe("Running");
    expect(
      await recoverPendingAgentQuestions({
        db,
        sessions: [],
        executionHosts: hosts,
      }),
    ).toBe(1);

    const [recovered] = await db
      .select({ activationState: schema.hitlRequests.activationState })
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.runId, seeded.runId));

    expect(recovered?.activationState).toBe("active");
  });

  it("marks the request terminally failed after a non-retryable supervisor refusal", async () => {
    const seeded = await seed();
    const hosts = await hostsFor(seeded);

    liveSource("supervisor-session-refused", seeded);
    fake.failOnce(
      "deleteSession",
      new MaisterError("ACP_PROTOCOL", "supervisor rejected deletion"),
    );

    await expect(
      createOrActivateAgentQuestion(input(seeded), {
        db,
        executionHosts: hosts,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const [failed] = await db
      .select({ activationState: schema.hitlRequests.activationState })
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.runId, seeded.runId));

    expect(failed?.activationState).toBe("failed");
  });

  // ADR-166 E-EH-11: a fenced source teardown belongs to a superseded
  // generation — the ask stays pending (never `failed`) for the driver that
  // owns the run.
  it("keeps the request pending after a fenced source-session teardown", async () => {
    const seeded = await seed();
    const hosts = await hostsFor(seeded);

    liveSource("supervisor-session-fenced", seeded);
    fake.failOnce("deleteSession", fencedError(seeded.runId, 1));

    await expect(
      createOrActivateAgentQuestion(input(seeded), {
        db,
        executionHosts: hosts,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "assignment_fenced" },
    });

    const [pending] = await db
      .select({ activationState: schema.hitlRequests.activationState })
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.runId, seeded.runId));

    expect(pending?.activationState).toBe("pending_termination");
  });

  it("refuses a generic agent attempting the triager-only re-trigger mode", async () => {
    const seeded = await seed();
    const hosts = await hostsFor(seeded);

    await expect(
      createOrActivateAgentQuestion(
        { ...input(seeded), reTriggerMode: "triage" },
        { db, executionHosts: hosts },
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("accepts a custom answer atomically, supersedes siblings, emits one directed event, and replays safely", async () => {
    const seeded = await seed();
    const winner = await activateQuestion(seeded);
    const sibling = await createSiblingQuestion(
      seeded,
      "Which region should receive the deployment?",
    );
    const response = {
      target:
        "Нужно доработать доску: конфигурировать фильтры и сортировку прямо на доске с разными параметрами.",
    };
    let auditCount = 0;
    const actor = {
      kind: "user" as const,
      userId: `human-ask-responder-${randomUUID()}`,
      label: "Human responder",
      preauthorizedProjectId: seeded.projectId,
    };

    await seedHumanUser(actor.userId);
    await db
      .update(schema.runs)
      .set({ status: "Crashed", endedAt: new Date() })
      .where(eq(schema.runs.id, seeded.runId));

    const beforeAnswer = await maxEventId();

    expect(validateHitlResponse(response, input(seeded).schema)).toMatchObject({
      ok: false,
    });
    const first = await respondToHitl(
      {
        runId: seeded.runId,
        hitlRequestId: winner.hitlRequestId,
        body: { response },
      },
      actor,
      {
        db,
        recordSuccessAudit: async () => {
          auditCount += 1;
        },
      },
    );

    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true, runStatus: "Done" });

    const [answered] = await db
      .select({
        response: schema.hitlRequests.response,
        respondedAt: schema.hitlRequests.respondedAt,
      })
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, winner.hitlRequestId));
    const [answeredClarification] = await db
      .select({
        answer: schema.taskClarifications.answer,
        answeredByUserId: schema.taskClarifications.answeredByUserId,
      })
      .from(schema.taskClarifications)
      .where(
        eq(schema.taskClarifications.sourceHitlRequestId, winner.hitlRequestId),
      );
    const [superseded] = await db
      .select({
        supersededByHitlRequestId:
          schema.hitlRequests.supersededByHitlRequestId,
      })
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, sibling.hitlRequestId));
    const assignmentRows = await db
      .select({
        hitlRequestId: schema.assignments.hitlRequestId,
        status: schema.assignments.status,
      })
      .from(schema.assignments)
      .where(
        and(
          eq(schema.assignments.projectId, seeded.projectId),
          eq(schema.assignments.actionKind, "agent_question"),
        ),
      );
    const events = await db
      .select({
        kind: schema.domainEvents.kind,
        payload: schema.domainEvents.payload,
      })
      .from(schema.domainEvents)
      .where(
        and(
          eq(schema.domainEvents.taskId, seeded.taskId),
          gt(schema.domainEvents.id, beforeAnswer),
        ),
      );
    const [source] = await db
      .select({ status: schema.runs.status })
      .from(schema.runs)
      .where(eq(schema.runs.id, seeded.runId));

    expect(answered).toMatchObject({
      response,
      respondedAt: expect.any(Date),
    });
    expect(answeredClarification).toEqual({
      answer: response,
      answeredByUserId: actor.userId,
    });
    expect(superseded?.supersededByHitlRequestId).toBe(winner.hitlRequestId);
    expect(assignmentRows).toEqual(
      expect.arrayContaining([
        { hitlRequestId: winner.hitlRequestId, status: "completed" },
        { hitlRequestId: sibling.hitlRequestId, status: "cancelled" },
      ]),
    );
    expect(events).toEqual([
      {
        kind: "task.clarification_answered",
        payload: {
          clarificationId: expect.any(String),
          hitlRequestId: winner.hitlRequestId,
          originKind: "agent_run",
          reTriggerMode: "agent",
          requestingAgentId: seeded.agentId,
        },
      },
    ]);
    expect(auditCount).toBe(1);
    expect(source?.status).toBe("Done");

    const [directed] = await db.select().from(schema.domainEvents).where(and(
      eq(schema.domainEvents.kind, "task.clarification_answered"), eq(schema.domainEvents.taskId, seeded.taskId),
    ));
    const { buildAgentTriggersConsumer } = await import("@/lib/agents/triggers");
    const consumer = buildAgentTriggersConsumer({ db });
    await consumer.handle([directed]);
    const [refusal] = await db.select().from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, winner.hitlRequestId));
    expect(refusal).toMatchObject({
      retriggerEventId: directed.id, continuationOutcome: "refused",
      continuationReason: "requester_not_eligible", successorRunId: null,
    });
    const replay = await respondToHitl(
      {
        runId: seeded.runId,
        hitlRequestId: winner.hitlRequestId,
        body: { response },
      },
      actor,
      {
        db,
        recordSuccessAudit: async () => {
          auditCount += 1;
        },
      },
    );

    expect(await replay.json()).toEqual({
      ok: true,
      runStatus: "Done",
      idempotent: true,
    });
    expect(auditCount).toBe(2);
    await expect(
      respondToHitl(
        {
          runId: seeded.runId,
          hitlRequestId: winner.hitlRequestId,
          body: { response: { target: "production" } },
        },
        actor,
        { db },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it.each([
    {},
    { target: "" },
    { target: "   " },
    { target: 42 },
    { matrix: [[{ answer: "   " }]] },
  ])(
    "does not complete an empty or wrongly typed clarification answer %j",
    async (response) => {
      const seeded = await seed();
      const question =
        "matrix" in response
          ? await createOrActivateAgentQuestion(
              {
                ...input(seeded),
                schema: {
                  schemaVersion: 1,
                  fields: [
                    {
                      name: "matrix",
                      type: "array",
                      required: true,
                      items: {
                        type: "array",
                        items: {
                          type: "object",
                          fields: [
                            { name: "answer", type: "string", required: true },
                          ],
                        },
                      },
                    },
                  ],
                },
              },
              { db, executionHosts: await hostsFor(seeded) },
            )
          : await activateQuestion(seeded);
      const actor = {
        kind: "user" as const,
        userId: `invalid-human-ask-responder-${randomUUID()}`,
        label: "Human responder",
        preauthorizedProjectId: seeded.projectId,
      };

      await seedHumanUser(actor.userId);
      const beforeAnswer = await maxEventId();

      await expect(
        respondToHitl(
          {
            runId: seeded.runId,
            hitlRequestId: question.hitlRequestId,
            body: { response },
          },
          actor,
          { db },
        ),
      ).rejects.toMatchObject({
        code: "NEEDS_INPUT",
        ...("matrix" in response
          ? {
              details: {
                reason: "agent_question_answer_empty",
                field: "matrix[0][0].answer",
              },
            }
          : {}),
      });
      const [request] = await db
        .select()
        .from(schema.hitlRequests)
        .where(eq(schema.hitlRequests.id, question.hitlRequestId));
      const [clarification] = await db
        .select()
        .from(schema.taskClarifications)
        .where(
          eq(
            schema.taskClarifications.sourceHitlRequestId,
            question.hitlRequestId,
          ),
        );
      const events = await db
        .select()
        .from(schema.domainEvents)
        .where(
          and(
            eq(schema.domainEvents.taskId, seeded.taskId),
            gt(schema.domainEvents.id, beforeAnswer),
          ),
        );

      expect(request.respondedAt).toBeNull();
      expect(request.response).toBeNull();
      expect(clarification.answeredAt).toBeNull();
      expect(clarification.answer).toBeNull();
      expect(events).toHaveLength(0);
    },
  );

  it("rolls back the answer, assignment, and event when its audit write fails", async () => {
    const seeded = await seed();
    const question = await activateQuestion(seeded);
    const actor = {
      kind: "user" as const,
      userId: "audit-failure-responder",
      label: "Human responder",
      preauthorizedProjectId: seeded.projectId,
    };

    await seedHumanUser(actor.userId);

    const beforeAnswer = await maxEventId();

    await expect(
      respondToHitl(
        {
          runId: seeded.runId,
          hitlRequestId: question.hitlRequestId,
          body: { response: { target: "staging" } },
        },
        actor,
        {
          db,
          recordSuccessAudit: async () => {
            throw new Error("forced answer audit rollback");
          },
        },
      ),
    ).rejects.toThrow("forced answer audit rollback");

    const [request] = await db
      .select({
        response: schema.hitlRequests.response,
        respondedAt: schema.hitlRequests.respondedAt,
      })
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, question.hitlRequestId));
    const [clarification] = await db
      .select({
        answer: schema.taskClarifications.answer,
        answeredAt: schema.taskClarifications.answeredAt,
      })
      .from(schema.taskClarifications)
      .where(
        eq(
          schema.taskClarifications.sourceHitlRequestId,
          question.hitlRequestId,
        ),
      );
    const [assignment] = await db
      .select({ status: schema.assignments.status })
      .from(schema.assignments)
      .where(eq(schema.assignments.hitlRequestId, question.hitlRequestId));
    const events = await db
      .select({ id: schema.domainEvents.id })
      .from(schema.domainEvents)
      .where(
        and(
          eq(schema.domainEvents.taskId, seeded.taskId),
          gt(schema.domainEvents.id, beforeAnswer),
        ),
      );

    expect(request).toEqual({ response: null, respondedAt: null });
    expect(clarification).toEqual({ answer: null, answeredAt: null });
    expect(assignment?.status).toBe("open");
    expect(events).toEqual([]);
  });

  it("IT-MQ-09 rejects a task clarification answer whose file has no sealed draft", async () => {
    const seeded = await seed();
    const question = await activateQuestion(seeded);
    const userId = "media-task-responder";
    await seedHumanUser(userId);
    await db.update(schema.hitlRequests).set({ schema: { structuredAsk: mediaForm } })
      .where(eq(schema.hitlRequests.id, question.hitlRequestId));

    await expect(respondToHitl({
      runId: seeded.runId,
      hitlRequestId: question.hitlRequestId,
      body: { response: { answers: { correction: { attachmentId: randomUUID() } } } },
    }, {
      kind: "user", userId, label: "Reviewer", preauthorizedProjectId: seeded.projectId,
    }, { db })).rejects.toMatchObject({ details: { reason: "upload_unavailable" } });
    const [unchanged] = await db.select({
      response: schema.hitlRequests.response,
      respondedAt: schema.hitlRequests.respondedAt,
    }).from(schema.hitlRequests).where(eq(schema.hitlRequests.id, question.hitlRequestId));
    expect(unchanged).toEqual({ response: null, respondedAt: null });
  });

  async function verifyTaskQuestionMedia(mode: "agent" | "triage", personal: boolean) {
    const targetKind = mode === "triage" ? "task.triage_requeued" : "task.clarification_answered";
    const seeded = await seed(mode === "triage" ? { agentId: "core:triager" } : {});
    const { hosts, hostId } = await fakeExecutionHosts(db, { fake, runId: seeded.runId });
    const [host] = await db.select().from(schema.executionHosts).where(eq(schema.executionHosts.id, hostId));
    await db.update(schema.executionHosts).set({
      capabilities: {
        ...host.capabilities,
        structuredAskMediaVersion: 2,
        structuredAskFileRunners: ["claude:claude-sonnet-4-6"],
        capabilityEvidence: {
          evidenceVersion: 1,
          sourceMode: "direct",
          bootId: host.lastBootId ?? "fake-boot",
          observedAt: new Date().toISOString(),
        },
      },
    }).where(eq(schema.executionHosts.id, hostId));
    vi.stubEnv("MAISTER_R3_TASK_FILE_QUESTIONS", "1");
    try {
      const question = await createOrActivateAgentQuestion({
        ...input(seeded),
        schema: mediaStructuredAskDeclarationSchema.parse(personal ? {
          ...mediaForm,
          sections: [{ title: "Review", questions: [
            { ...mediaForm.sections[0].questions[0], id: "file_" + randomUUID().slice(0, 8) },
            { id: "task_" + randomUUID().slice(0, 8), type: "lookup", label: "Task", required: true,
              mode: "single", source: { kind: "server", catalog: "tasks" } },
          ] }],
        } : mediaForm),
        reTriggerMode: mode,
      }, { db, executionHosts: hosts });
      expect(question.activationState).toBe("active");
      const userId = `media-${mode}-${randomUUID()}`;
      await seedHumanUser(userId);
      await db.insert(schema.projectMembers).values({
        id: randomUUID(), projectId: seeded.projectId, userId, role: "member",
      });
      const data = Buffer.from(mode === "triage"
        ? "<!doctype html><p>" + "Use the reviewed layout. ".repeat(4_000) + "</p>"
        : '{"correction":"Use the reviewed layout"}');
      const sha256 = createHash("sha256").update(data).digest("hex");
      const declaration = {
        intentKey: "sample", expectedDraftVersion: 0, name: mode === "triage" ? "correction.html" : "correction.json",
        byteSize: data.length, sha256, declaredMediaType: mode === "triage" ? "text/html" : "application/json",
      };
      const uploadOptions = {
          method: "PUT", body: new Uint8Array(data),
          headers: { "content-type": "application/octet-stream", "content-digest": objectDigest(sha256) },
      };
      if (personal) {
        const uploads = await import("@/app/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/fields/[fieldId]/uploads/[[...tail]]/route");
        const attachments = await import("@/app/api/v1/ext/runs/[runId]/attachments/route");
        const attachment = await import("@/app/api/v1/ext/runs/[runId]/attachments/[attachmentId]/[[...tail]]/route");
        const answer = await import("@/app/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/respond/route");
        const writable = await issueUserAccessToken({
          ownerUserId: userId, name: "Reviewer media",
          scopes: ["hitl:read", "tasks:read", "runs:media:read", "hitl:attachments:upload", "hitl:respond:human"],
        }, db);
        const wildcard = await issueUserAccessToken({ ownerUserId: userId, name: "Reviewer wildcard", scopes: ["*"] }, db);
        const runId = seeded.runId;
        const headers = { authorization: `Bearer ${writable.secret}` };
        const { GET: questions } = await import("@/app/api/v1/ext/runs/[runId]/hitl/route");
        const { GET: options } = await import("@/app/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/lookup/[questionId]/route");
        const url = `http://localhost/api/v1/ext/runs/${runId}/hitl`;
        const response = await questions(new NextRequest(url, { headers }), { params: Promise.resolve({ runId }) });
        expect(response.status, await response.clone().text()).toBe(200);
        const [{ hitlRequestId, structuredAsk, fields }] = (await response.json()).hitl;
        expect(structuredAsk.version).toBe(2);
        const [file, lookup] = structuredAsk.sections[0].questions;
        expect(file).toMatchObject({ type: "file", required: true });
        expect(fields).toEqual([{
          fieldId: file.id, maxBytes: 8388608, requiredGrants: ["hitl:attachments:upload", "hitl:respond:human"],
          statusPath: `/api/v1/ext/runs/${runId}/hitl/${hitlRequestId}/fields/${file.id}/uploads`,
        }]);
        expect(lookup).toMatchObject({ type: "lookup", required: true });
        const choices = await options(new NextRequest(`${url}/${hitlRequestId}/lookup/${lookup.id}`, { headers }),
          { params: Promise.resolve({ runId, hitlRequestId, questionId: lookup.id }) });
        expect(choices.status).toBe(200);
        const [choice] = (await choices.json()).items;
        expect(choice.id).toBe(seeded.taskId);
        const select = { runId, hitlRequestId, fieldId: file.id };
        const reserve = (secret: string, value: unknown) => uploads.POST(
          new NextRequest("http://localhost/uploads", {
            method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
            body: JSON.stringify(value),
          }), { params: Promise.resolve(select) },
        );
        expect((await reserve(wildcard.secret, declaration)).status).toBe(403);
        expect((await reserve(writable.secret, { ...declaration, byteSize: 8388609 })).status).toBe(413);
        const discard = await reserve(writable.secret, { ...declaration, intentKey: "discard" });
        expect(discard.status, await discard.clone().text()).toBe(201);
        const first = await discard.json();
        const cancel = (uploadId: string, version: number, secret = writable.secret) => uploads.DELETE(
          new NextRequest("http://localhost/uploads/" + uploadId + "?expectedDraftVersion=" + version, {
            method: "DELETE", headers: { authorization: "Bearer " + secret },
          }), { params: Promise.resolve({ ...select, tail: [uploadId] }) },
        );
        expect((await cancel(first.uploadId, first.draftVersion, wildcard.secret)).status).toBe(403);
        expect((await cancel(first.uploadId, first.draftVersion)).status).toBe(204);
        const current = await uploads.GET(new NextRequest("http://localhost" + fields[0].statusPath, { headers }),
          { params: Promise.resolve(select) });
        const empty = await current.json();
        expect(empty.state).toBe("empty");
        const reserved = await reserve(writable.secret, { ...declaration, expectedDraftVersion: empty.draftVersion });
        expect(reserved.status, JSON.stringify(await reserved.clone().json())).toBe(201);
        const draft = await reserved.json();
        const uploaded = await uploads.PUT(new NextRequest("http://localhost/uploads/content", {
          ...uploadOptions, headers: { ...uploadOptions.headers, ...headers },
        }), { params: Promise.resolve({ ...select, tail: [draft.uploadId, "content"] }) });
        expect(uploaded.status, JSON.stringify(await uploaded.clone().json())).toBe(200);
        // Recover after a lost PUT response using only the reservation identity.
        const status = (fieldId: string) => uploads.GET(new NextRequest("http://localhost/uploads/" + draft.uploadId, { headers }),
          { params: Promise.resolve({ ...select, fieldId, tail: [draft.uploadId] }) });
        expect((await status(lookup.id)).status).toBe(404);
        const sealed = await (await status(file.id)).json();
        expect(sealed.state).toBe("sealed");
        const list = () => attachments.GET(new Request("http://localhost/attachments", { headers }),
          { params: Promise.resolve({ runId }) });
        expect(await (await list()).json()).toEqual({ items: [], nextCursor: null });
        const submit = (taskId = choice.id) => answer.POST(new NextRequest("http://localhost/respond", {
          method: "POST", headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ response: { answers: {
            [file.id]: { attachmentId: sealed.attachmentId }, [lookup.id]: taskId,
          } } }),
        }), { params: Promise.resolve({ runId, hitlRequestId }) });
        vi.stubEnv("MAISTER_HUMAN_HITL_SESSION_ONLY", "true");
        const denied = await submit();
        expect(denied.status).toBe(403);
        expect(await denied.json()).toMatchObject({ details: { reason: "human_hitl_session_only" } });
        vi.stubEnv("MAISTER_HUMAN_HITL_SESSION_ONLY", "false");
        const staleChoice = await submit(randomUUID());
        expect(staleChoice.status).toBe(422);
        expect(await staleChoice.json()).toMatchObject({ details: { reason: "structured_ask_option_unavailable" } });
        const [accepted, staleCancel] = await Promise.all([
          submit(), cancel(draft.uploadId, first.draftVersion),
        ]);
        expect([404, 409]).toContain(staleCancel.status);
        expect(accepted.status, JSON.stringify(await accepted.clone().json())).toBe(200);
        vi.stubEnv("MAISTER_HUMAN_HITL_SESSION_ONLY", "true");
        expect((await submit()).status).toBe(200);
        const meta = await (await list()).json();
        expect(meta.items).toMatchObject([{ attachmentId: sealed.attachmentId, name: declaration.name, sha256 }]);
        const payload = await attachment.GET(new Request("http://localhost/content", { headers }), {
          params: Promise.resolve({ runId, attachmentId: sealed.attachmentId, tail: ["representations", "original"] }),
        });
        expect(payload.status).toBe(200);
        expect(Buffer.from(await payload.arrayBuffer())).toEqual(data);
        const noMedia = await attachment.GET(new Request("http://localhost/content", {
          headers: { authorization: "Bearer " + wildcard.secret },
        }), { params: Promise.resolve({ runId, attachmentId: sealed.attachmentId, tail: ["representations", "original"] }) });
        expect(noMedia.status).toBe(403);
        await buildCompiledMcp();
        const api = createServer(async (incoming, outgoing) => {
          const url = new URL(incoming.url ?? "/", "http://127.0.0.1");
          const base = `/api/v1/ext/runs/${runId}/attachments`;
          const forwarded = new Request(url, {
            headers: { authorization: incoming.headers.authorization ?? "" },
          });
          const result = incoming.method !== "GET" ? new Response(null, { status: 405 })
            : url.pathname === base ? await attachments.GET(forwarded, { params: Promise.resolve({ runId }) })
            : url.pathname === `${base}/${sealed.attachmentId}` ? await attachment.GET(forwarded, {
              params: Promise.resolve({ runId, attachmentId: sealed.attachmentId }),
            }) : new Response(null, { status: 404 });
          outgoing.writeHead(result.status, Object.fromEntries(result.headers));
          outgoing.end(await result.text());
        });
        api.listen(0, "127.0.0.1");
        await once(api, "listening");
        try {
          const address = api.address();
          if (!address || typeof address === "string") throw new Error("Expected MCP bridge address");
          const session = await connectCompiledMcp({ baseUrl: `http://127.0.0.1:${address.port}`, token: writable.secret });
          try {
            const listing = await session.client.callTool({ name: "run_media_list", arguments: { runId } });
            expect(listing).toMatchObject({ content: [{ type: "text", text: expect.stringContaining(sha256) }] });
            const selected = await session.client.callTool({
              name: "run_media_get", arguments: { runId, attachmentId: sealed.attachmentId },
            });
            expect(selected).toMatchObject({ content: [{ type: "text", text: expect.stringContaining(declaration.name) }] });
          } finally {
            await session.close();
          }
        } finally {
          await new Promise<void>((resolve, reject) => api.close((error) => error ? reject(error) : resolve()));
        }
        const [record] = await db.select().from(schema.hitlRequests).where(eq(schema.hitlRequests.id, hitlRequestId));
        expect(record.answerAttribution).toMatchObject({ answeredVia: "personal_token", tokenId: writable.tokenId });
        await db.insert(schema.taskClarifications).values({
          taskId: seeded.taskId, seq: 2, originKind: "user", reTriggerMode: "none",
          requesterUserId: userId, recipientUserId: userId, question: "Which version?",
          reason: "Confirm the version", answerFormat: "text", blocking: false,
          status: "answered", answeredByUserId: userId, answeredAt: new Date(), answer: "Version two",
        });
        const reader = await issueUserAccessToken({
          ownerUserId: userId, name: "Task reader", scopes: ["tasks:read"],
        }, db);
        const { GET: listClarifications } = await import("@/app/api/v1/ext/projects/[slug]/tasks/[taskId]/clarifications/route");
        const slug = "human-ask-" + seeded.projectId.slice(0, 8);
        const page = await listClarifications(new NextRequest(
          `http://localhost/api/v1/ext/projects/${slug}/tasks/${seeded.taskId}/clarifications`,
          { headers: { authorization: "Bearer " + reader.secret } },
        ), { params: Promise.resolve({ slug, taskId: seeded.taskId }) });
        expect(page.status).toBe(200);
        const clarificationPage = await page.json();
        expect(clarificationPage.items).toMatchObject([
          { originKind: "agent_run", answer: { answers: {} } },
          { originKind: "user", answer: "Version two" },
        ]);
        expect(JSON.stringify(clarificationPage)).not.toContain(sealed.attachmentId);
      } else {
        const owner = { runId: seeded.runId, requestId: question.hitlRequestId, fieldId: "correction", userId };
        const draft = await reserveStructuredAskUpload(db, owner, declaration);
        expect(draft.receipt).toMatchObject({ state: "reserved" });
        const sealed = await uploadStructuredAskMedia(db, owner, draft.receipt.uploadId,
          new Request("https://fixture.local/upload", uploadOptions), hosts);
        expect(sealed.state).toBe("sealed");
        if (!sealed.attachmentId) throw new Error("No publication receipt");
        if (mode === "triage") {
          const [publication] = await db.select().from(schema.mediaPublications)
            .where(eq(schema.mediaPublications.id, sealed.attachmentId));
          expect(publication).toMatchObject({ sha256, verifiedMediaType: "application/octet-stream" });
        }
        await respondToHitl({
          runId: seeded.runId, hitlRequestId: question.hitlRequestId,
          body: { response: { answers: { correction: { attachmentId: sealed.attachmentId } } } },
        }, { kind: "user", userId, label: "Reviewer", preauthorizedProjectId: seeded.projectId }, { db });
      }
      const [event] = await db.select().from(schema.domainEvents)
        .where(and(eq(schema.domainEvents.kind, targetKind), eq(schema.domainEvents.taskId, seeded.taskId)));
      expect(event.payload.hitlRequestId).toBe(question.hitlRequestId);
      const destination = randomUUID();

      await db.transaction(async (tx) => {
        const claim = await lockAgentEventClaim(tx, {
          projectId: seeded.projectId,
          agentId: seeded.agentId,
          trigger: { source: "domain_event", eventId: event.id },
        });

        await tx.insert(schema.runs).values({
          agentEventClaimId: claim!.id,
          id: destination,
          runKind: "agent",
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          agentId: seeded.agentId,
          status: "Pending",
          triggerSource: "domain_event",
          agentKind: mode === "triage" ? "operational" : null,
          agentWorkspace: mode === "triage" ? "none" : null,
          resultContract:
            mode === "triage" ? operationalContractFixture("none") : null,
          triggerEventId: event.id,
          flowVersion: "agent",
          flowRevision: "manual",
        });
      });
      // The original consumer stopped after the launch committed. Redelivery must
      // recognize the exact successor even when its agent is no longer enabled.
      const { buildAgentTriggersConsumer } = await import("@/lib/agents/triggers");
      const consumer = buildAgentTriggersConsumer({ db });
      await consumer.handle([event]);
      const [queued] = await db.select().from(schema.hitlRequests)
        .where(eq(schema.hitlRequests.id, question.hitlRequestId));
      expect(queued).toMatchObject({ continuationOutcome: "queued", successorRunId: destination });
      await db.update(schema.runs).set({ status: "Running" }).where(eq(schema.runs.id, destination));
      // Acknowledged events are not guaranteed a second delivery.
      if (personal) {
        const reader = await issueUserAccessToken({ ownerUserId: userId, name: "Inspect handoff", scopes: ["hitl:read"] }, db);
        const { GET: readAnswer } = await import("@/app/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/answer/route");
        const receipt = await readAnswer(new NextRequest("http://localhost/answer", {
          headers: { authorization: "Bearer " + reader.secret },
        }), { params: Promise.resolve({ runId: seeded.runId, hitlRequestId: question.hitlRequestId }) });
        expect(receipt.status, await receipt.clone().text()).toBe(200);
        expect(await receipt.json()).toMatchObject({
          state: "accepted", channel: "personal", continuation: "continued", successorRunId: destination,
        });
      }
      await consumer.handle([event]);
      const [receipt] = await db.select().from(schema.hitlRequests)
        .where(eq(schema.hitlRequests.id, question.hitlRequestId));
      expect(receipt).toMatchObject({
        retriggerEventId: event.id, continuationOutcome: "continued", successorRunId: destination,
      });
      const [session] = await db.insert(schema.runSessions).values({
        id: randomUUID(), runId: destination, sessionName: "default",
      }).returning();
      const receiving = await fakeExecutionHosts(db, { fake, runId: destination });
      const client = await receiving.hosts.forRun(destination);
      const [turn] = await db.insert(schema.agentTurns).values({
        id: client.assignment.id, runId: destination, ordinal: 0, variant: "initial",
        logicalKey: "directed-clarification", prompt: "Use the accepted response",
        state: "claimed", executionAssignmentId: client.assignment.id,
        assignmentEpoch: client.assignment.epoch, runSessionId: session.id,
      }).returning();
      const resources = await prepareAgentQuestionMedia(db, { turn, client });
      expect(resources).toHaveLength(1);
      expect(resources?.[0].sourceRunId).toBe(seeded.runId);
      const { content } = await readRuntimeObjectContent({
        db, runId: destination, objectId: resources![0].objectId,
      });
      expect(Buffer.from(content.bytes)).toEqual(data);
      await db.delete(schema.projectMembers).where(eq(schema.projectMembers.userId, userId));
      await expect(prepareAgentQuestionMedia(db, { turn, client })).rejects.toMatchObject({
        details: { reason: "answer_media_delivery_unavailable" },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  }

  it("IT-MQ-09 sends exact bytes to the directed task successor", () => verifyTaskQuestionMedia("agent", false));
  it("sends exact bytes to the directed triage successor", () => verifyTaskQuestionMedia("triage", false));
  it("IT-EXTH-02 / IT-MQ-12 personal REST and MCP discover and deliver the exact file", () => verifyTaskQuestionMedia("agent", true));

  it("requeues a triager clarification through the triage event only", async () => {
    const seeded = await seed({ agentId: "core:triager" });
    const question = await createOrActivateAgentQuestion(
      { ...input(seeded), reTriggerMode: "triage" },
      { db, executionHosts: await hostsFor(seeded) },
    );

    await seedHumanUser("triage-responder");

    const beforeAnswer = await maxEventId();

    await respondToHitl(
      {
        runId: seeded.runId,
        hitlRequestId: question.hitlRequestId,
        body: { response: { target: "production" } },
      },
      {
        kind: "user",
        userId: "triage-responder",
        label: "Human responder",
        preauthorizedProjectId: seeded.projectId,
      },
      { db },
    );

    const events = await db
      .select({
        kind: schema.domainEvents.kind,
        payload: schema.domainEvents.payload,
      })
      .from(schema.domainEvents)
      .where(
        and(
          eq(schema.domainEvents.taskId, seeded.taskId),
          gt(schema.domainEvents.id, beforeAnswer),
        ),
      )
      .orderBy(schema.domainEvents.id);

    expect(events.map(({ kind }) => ({ kind }))).toEqual([
      { kind: "task.qualification_changed" },
      { kind: "task.triage_requeued" },
      { kind: "task.clarification_answered" },
    ]);
    const [task] = await db
      .select({ inputRevision: schema.tasks.qualificationInputRevision })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, seeded.taskId));

    expect(events[0].payload).toEqual({
      projectId: seeded.projectId,
      taskId: seeded.taskId,
      inputRevision: task.inputRevision,
      qualificationRevision: null,
    });
  });

  it("IT-DAC-03: parks assigned primary runs only after confirmed checkpoint, revokes token before activation, guards against late exit/GC/sibling cancellation, and supports round 2", async () => {
    const tmpRoot = await mkdtempReal("agent-question-dac03-");
    const prevWorktreesRoot = process.env.MAISTER_WORKTREES_ROOT;
    const prevRuntimeRoot = process.env.MAISTER_RUNTIME_ROOT;
    const worktreesDir = path.join(tmpRoot, "worktrees");
    await mkdir(worktreesDir, { recursive: true });
    process.env.MAISTER_WORKTREES_ROOT = worktreesDir;
    process.env.MAISTER_RUNTIME_ROOT = tmpRoot;

    try {
      const launchFix = await seedTaskLaunchFixture(testDatabase, tmpRoot);
      activeSessionUserId = launchFix.userId;
      await db
        .update(schema.platformAcpRunners)
        .set({
          adapter: "claude",
          capabilityAgent: "claude",
          model: "claude-sonnet-4-6",
          provider: { kind: "anthropic" },
        })
        .where(eq(schema.platformAcpRunners.id, launchFix.runnerId));

      const pkgDir = path.join(tmpRoot, "dac03-pkg");
      await mkdir(path.join(pkgDir, "maister-agents"), { recursive: true });
      const devPath = path.join(pkgDir, "maister-agents", "dev.md");
      await writeFile(
        devPath,
        "---\nname: Dev\ndescription: delivery\nkind: code_delivery\nworkspace: worktree\nmode: session\ntriggers: [manual]\nrisk_tier: read_only\nplatform_mcp: false\n---\nImplement the task.\n",
      );
      const installId = randomUUID();
      const agentId = "dac03-pkg:dev";
      const linkId = randomUUID();

      await testDatabase.pool.query(
        "INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status) VALUES($1,'local','dac03-pkg','v1','rev-1','{}','digest',$2,'Installed','trusted')",
        [installId, pkgDir],
      );
      await testDatabase.pool.query(
        "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES($1,$2,$3,'dac03-pkg')",
        [randomUUID(), launchFix.projectId, installId],
      );
      await testDatabase.pool.query(
        "INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path,enabled) VALUES($1,'dac03-pkg','v1','authored','Dev','delivery','worktree','session','[\"manual\"]','read_only',$2,true)",
        [agentId, devPath],
      );
      await db.insert(schema.agentProjectLinks).values({
        id: linkId,
        agentId,
        projectId: launchFix.projectId,
        enabled: true,
        taskParticipation: "manual",
      });

      const taskId = randomUUID();
      await db.insert(schema.tasks).values({
        id: taskId,
        projectId: launchFix.projectId,
        number: 1,
        title: "Clarify target",
        prompt: "Deploy the service",
        assignedAgentLinkId: linkId,
        targetRevision: 1,
        targetSource: "explicit",
      });

      const { hosts, hostId } = await fakeExecutionHosts(db, { fake });
      const principal = await interactiveTaskLaunchPrincipal();
      const settingsToken = await taskLaunchSettingsToken(db, taskId);
      const receipt = await acceptInteractiveTaskLaunch(
        db,
        principal,
        {
          taskId,
          expectedTaskRevision: 0,
          expectedSettingsToken: settingsToken,
          expectedTargetRevision: 1,
        },
        randomUUID(),
      );
      const bound = await prepareTaskLaunchIntent(db, receipt.intentId);
      expect(bound.state).toBe("run_bound");
      const runId = bound.runId!;

      // Record first-dispatch receipt on the bound intent (as startAgentSession does)
      // and move the authentic primary Run to Running with a run_session and worktree workspace.
      await db.transaction(async (tx) => {
        await declareStageDPlacementWriter(tx);
        const [boundIntent] = await tx
          .select()
          .from(schema.taskLaunchIntents)
          .where(eq(schema.taskLaunchIntents.id, receipt.intentId));
        const [boundRunRow] = await tx
          .select({ executionAssignmentId: schema.runs.executionAssignmentId })
          .from(schema.runs)
          .where(eq(schema.runs.id, runId));
        const [boundAssignment] = await tx
          .select()
          .from(schema.executionAssignments)
          .where(
            eq(
              schema.executionAssignments.id,
              boundRunRow.executionAssignmentId!,
            ),
          );
        const prepId = randomUUID();
        const prepResourceId = createHash("sha256").update(runId).digest("hex");
        const prepIncarnation = randomUUID();
        const committedAt = new Date();
        await tx
          .update(schema.runs)
          .set({
            status: "Running",
            currentStepId: "agent",
            operationalIntegrityBaseline: {
              version: 1,
              generation: 1,
              source: [],
              platform: [],
            } as never,
          })
          .where(eq(schema.runs.id, runId));
        await tx.insert(schema.agentPreparationOperations).values({
          id: prepId,
          runId,
          assignmentId: boundAssignment.id,
          assignmentEpoch: boundAssignment.epoch,
          resourceId: prepResourceId,
          incarnation: prepIncarnation,
          phase: "materialized",
          leaseExpiresAt: new Date(Date.now() + 60_000),
          generation: 1,
        });
        await tx
          .update(schema.taskLaunchIntents)
          .set({
            dispatchCommittedAt: committedAt,
            dispatchReceipt: {
              version: 1,
              runId,
              assignmentId: boundAssignment.id,
              assignmentEpoch: boundAssignment.epoch,
              inputDigest: boundIntent.inputDigest,
              settingsDigest: boundIntent.settingsDigest,
              committedAt: committedAt.toISOString(),
              preparation: {
                id: prepId,
                resourceId: prepResourceId,
                incarnation: prepIncarnation,
                generation: 1,
                baselineDigest: "b".repeat(64),
                materializationDigest: "c".repeat(64),
              },
            },
            stateVersion: boundIntent.stateVersion + 1,
            updatedAt: committedAt,
          })
          .where(eq(schema.taskLaunchIntents.id, boundIntent.id));
      });

      const acpSessionId = randomUUID();
      const [existingRunSession] = await db
        .select({ id: schema.runSessions.id })
        .from(schema.runSessions)
        .where(eq(schema.runSessions.runId, runId));
      const runSessionId = existingRunSession?.id ?? randomUUID();
      if (existingRunSession) {
        await db
          .update(schema.runSessions)
          .set({
            acpSessionId,
            runnerSnapshot: testRunnerSnapshot("claude-code", "claude"),
          })
          .where(eq(schema.runSessions.id, runSessionId));
      } else {
        await db.insert(schema.runSessions).values({
          id: runSessionId,
          runId,
          sessionName: "default",
          acpSessionId,
          runnerSnapshot: testRunnerSnapshot("claude-code", "claude"),
        });
      }

      const workspaceId = randomUUID();
      await db.insert(schema.workspaces).values({
        id: workspaceId,
        projectId: launchFix.projectId,
        runId,
        branch: `maister/${runId.slice(0, 8)}`,
        targetBranch: "main",
        worktreePath: path.join(worktreesDir, runId),
        parentRepoPath: launchFix.repo,
        // Even with a past scheduledRemovalAt, a parked NeedsInputIdle run must NEVER be GC'd.
        scheduledRemovalAt: new Date(Date.now() - 60_000),
      });

      const seeded: Seed = {
        projectId: launchFix.projectId,
        taskId,
        runId,
        agentId,
        acpSessionId,
      };

      const setupOwnedTurn = async (params: {
        sessionId: string;
        ordinal: number;
        variant: "initial" | "resume";
        assignmentId: string;
        assignmentEpoch: number;
        runSessionId: string;
        acpSessionId: string;
      }) => {
        const incarnationId = randomUUID();
        const commandId = randomUUID();
        const turnId =
          params.variant === "initial" ? params.assignmentId : randomUUID();

        await db
          .update(schema.runSessions)
          .set({
            hostSessionId: params.sessionId,
            acpSessionId: params.acpSessionId,
          })
          .where(eq(schema.runSessions.id, params.runSessionId));

        await db.insert(schema.runSessionIncarnations).values({
          id: incarnationId,
          runId: seeded.runId,
          runSessionId: params.runSessionId,
          executionAssignmentId: params.assignmentId,
          executionHostId: hostId,
          assignmentEpoch: params.assignmentEpoch,
          hostSessionId: params.sessionId,
          hostBootId: fake.identity.bootId,
          acpSessionId: params.acpSessionId,
          state: "active",
          origin: "native",
        });

        const ownerRef =
          params.variant === "initial"
            ? {
                version: 1 as const,
                turnId,
                runId: seeded.runId,
                variant: "initial" as const,
                promptOrdinal: params.ordinal,
                assignmentId: params.assignmentId,
                assignmentEpoch: params.assignmentEpoch,
                incarnationId,
                runSessionId: params.runSessionId,
              }
            : {
                version: 1 as const,
                turnId,
                runId: seeded.runId,
                variant: "resume" as const,
                promptOrdinal: params.ordinal,
                assignmentId: params.assignmentId,
                assignmentEpoch: params.assignmentEpoch,
                incarnationId,
                runSessionId: params.runSessionId,
              };

        await db.insert(schema.executionCommands).values({
          id: commandId,
          runId: seeded.runId,
          executionHostId: hostId,
          executionAssignmentId: params.assignmentId,
          assignmentEpoch: params.assignmentEpoch,
          kind: "session.prompt",
          targetSessionId: params.sessionId,
          state: "accepted",
          maxAttempts: 1,
          logicalOperationKey: `prompt-op-${commandId}`,
          requestSchema: "maister.command.request.v1",
          requestSha256: "a".repeat(64),
          ownerKind: "agent_turn",
          ownerRef,
        });

        await db.insert(schema.agentTurns).values({
          id: turnId,
          runId: seeded.runId,
          ordinal: params.ordinal,
          variant: params.variant,
          logicalKey: `turn-${params.ordinal}`,
          prompt: "Implement the assigned task",
          state: "dispatched",
          executionAssignmentId: params.assignmentId,
          assignmentEpoch: params.assignmentEpoch,
          runSessionId: params.runSessionId,
          incarnationId,
          commandId,
        });

        fake.sessions.set(params.sessionId, {
          sessionId: params.sessionId,
          runId: seeded.runId,
          stepId: "agent",
          acpSessionId: params.acpSessionId,
          executionWorkspaceId: "ws-source",
          assignmentEpoch: params.assignmentEpoch,
          createdByCommandId: "seed",
          status: "live",
        });

        return { incarnationId, commandId, turnId };
      };

      const [runAfterHost] = await db
        .select({ executionAssignmentId: schema.runs.executionAssignmentId })
        .from(schema.runs)
        .where(eq(schema.runs.id, seeded.runId));
      const assignmentId1 = runAfterHost.executionAssignmentId!;
      const [assignmentRow1] = await db
        .select({ epoch: schema.executionAssignments.epoch })
        .from(schema.executionAssignments)
        .where(eq(schema.executionAssignments.id, assignmentId1));

      const turn0 = await setupOwnedTurn({
        sessionId: "sup-primary-1",
        ordinal: 0,
        variant: "initial",
        assignmentId: assignmentId1,
        assignmentEpoch: assignmentRow1.epoch,
        runSessionId,
        acpSessionId: seeded.acpSessionId,
      });

      const token1 = await issueAgentRunToken({
        db,
        runId: seeded.runId,
        projectId: seeded.projectId,
        agentId: seeded.agentId,
      });

      // 1. Pre-teardown checkpoint refusal preserves the live Running session and
      //    marks only the pending question failed without revoking the token.
      fake.failOnce(
        "checkpointSession",
        new MaisterError("PRECONDITION", "adapter refused checkpoint pre-teardown"),
      );
      await expect(
        createOrActivateAgentQuestion(
          {
            ...input(seeded),
            requestKey: "turn0-refused",
            continuationVersion: 1,
            continuationDisposition: "resume",
            continuationInstruction: "Continue with the staging config.",
          },
          { db, executionHosts: hosts },
        ),
      ).rejects.toThrow();

      const [afterRefusalRun] = await db
        .select({ status: schema.runs.status })
        .from(schema.runs)
        .where(eq(schema.runs.id, seeded.runId));
      expect(afterRefusalRun.status).toBe("Running");

      const [failedAsk] = await db
        .select({ activationState: schema.hitlRequests.activationState })
        .from(schema.hitlRequests)
        .where(
          and(
            eq(schema.hitlRequests.runId, seeded.runId),
            eq(schema.hitlRequests.assignedQuestionRequestKey, "turn0-refused"),
          ),
        );
      expect(failedAsk.activationState).toBe("failed");

      const [tokenAfterRefusal] = await db
        .select({ revokedAt: schema.projectTokens.revoked_at })
        .from(schema.projectTokens)
        .where(eq(schema.projectTokens.id, token1.tokenId));
      expect(tokenAfterRefusal.revokedAt).toBeNull();

      // 2. Retryable/ambiguous failure (EXECUTOR_UNAVAILABLE) leaves owner parked/pending
      //    without false activation or token revocation, and conflicting payload fails.
      fake.failOnce(
        "checkpointSession",
        new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "supervisor temporarily unreachable",
        ),
      );
      const round1Input = {
        ...input(seeded),
        requestKey: "turn0-q1",
        continuationVersion: 1 as const,
        continuationDisposition: "resume" as const,
        continuationInstruction: "Use the operator-selected environment.",
      };
      await expect(
        createOrActivateAgentQuestion(round1Input, { db, executionHosts: hosts }),
      ).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });

      const [pendingRun] = await db
        .select({ status: schema.runs.status })
        .from(schema.runs)
        .where(eq(schema.runs.id, seeded.runId));
      expect(pendingRun.status).toBe("NeedsInput");

      const [pendingAsk] = await db
        .select({
          id: schema.hitlRequests.id,
          activationState: schema.hitlRequests.activationState,
          assignedQuestionTurnOrdinal:
            schema.hitlRequests.assignedQuestionTurnOrdinal,
          requestedDisposition: schema.hitlRequests.requestedDisposition,
          continuationInstruction: schema.hitlRequests.continuationInstruction,
          schema: schema.hitlRequests.schema,
        })
        .from(schema.hitlRequests)
        .where(
          and(
            eq(schema.hitlRequests.runId, seeded.runId),
            eq(schema.hitlRequests.assignedQuestionRequestKey, "turn0-q1"),
          ),
        );
      expect(pendingAsk.activationState).toBe("pending_termination");
      expect(pendingAsk.assignedQuestionTurnOrdinal).toBe(0);
      expect(pendingAsk.requestedDisposition).toBe("resume");
      expect(pendingAsk.continuationInstruction).toBe(
        "Use the operator-selected environment.",
      );
      expect(pendingAsk.schema).toMatchObject({
        supervisorSessionId: "sup-primary-1",
        agentPrompt: {
          version: 1,
          commandId: turn0.commandId,
          turnId: turn0.turnId,
          promptOrdinal: 0,
          assignmentId: assignmentId1,
          incarnationId: turn0.incarnationId,
        },
      });

      // Different payload on the same requestKey is a CONFLICT.
      await expect(
        createOrActivateAgentQuestion(
          { ...round1Input, question: "A different question on the same key?" },
          { db, executionHosts: hosts },
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      // Late exit/finalization is BLOCKED while pending checkpoint activation.
      const lateDuringPending = await finalizeAgentRun(seeded.runId, "Crashed", {
        db,
        executionHosts: hosts,
        reason: "late_exit",
      });
      expect(lateDuringPending.finalized).toBe(false);

      // 3. Confirmed checkpoint: replay identical ask ->
      //    checkpoints on original host, publishes canonical checkpoint exit via fake sink,
      //    revokes token before activation, parks in NeedsInputIdle,
      //    activates once with one assignment, and never calls deleteSession.
      const activated1 = await createOrActivateAgentQuestion(round1Input, {
        db,
        executionHosts: hosts,
      });
      expect(activated1.hitlRequestId).toBe(pendingAsk.id);
      expect(activated1.activationState).toBe("active");
      expect(deletedSessions()).toEqual([]);
      expect(fake.callsOf("checkpointSession").length).toBeGreaterThanOrEqual(1);

      const [parkedRun] = await db
        .select({ status: schema.runs.status })
        .from(schema.runs)
        .where(eq(schema.runs.id, seeded.runId));
      expect(parkedRun.status).toBe("NeedsInputIdle");

      const [releasedAssignment] = await db
        .select({
          state: schema.executionAssignments.state,
          releasedReason: schema.executionAssignments.releasedReason,
        })
        .from(schema.executionAssignments)
        .where(eq(schema.executionAssignments.id, assignmentId1));
      expect(releasedAssignment).toEqual({
        state: "released",
        releasedReason: "checkpointed",
      });

      const [revokedToken] = await db
        .select({ revokedAt: schema.projectTokens.revoked_at })
        .from(schema.projectTokens)
        .where(eq(schema.projectTokens.id, token1.tokenId));
      expect(revokedToken.revokedAt).not.toBeNull();

      const activeAssignments = await db
        .select()
        .from(schema.assignments)
        .where(eq(schema.assignments.hitlRequestId, activated1.hitlRequestId));
      expect(activeAssignments).toHaveLength(1);

      // Late exit/finalization and workspace GC are BLOCKED on the parked primary Run.
      const lateWhileParked = await finalizeAgentRun(seeded.runId, "Crashed", {
        db,
        executionHosts: hosts,
        reason: "late_supervisor_exit",
      });
      expect(lateWhileParked.finalized).toBe(false);
      const gcSummary = await runWorkspaceGcSweep({ db });
      expect(gcSummary.scanned).toBe(0);
      expect(gcSummary.pruned).toBe(0);
      const [wsAfterGc] = await db
        .select({ removedAt: schema.workspaces.removedAt })
        .from(schema.workspaces)
        .where(eq(schema.workspaces.id, workspaceId));
      expect(wsAfterGc.removedAt).toBeNull();

      // 4. Sibling cancellation: an auxiliary helper launch does NOT supersede
      //    the parked primary Run's open assigned question.
      const auxRunId = randomUUID();
      const cancelledByAux = await db.transaction((tx) =>
        cancelOpenAgentQuestionsForTaskInTransaction(tx, {
          taskId: seeded.taskId,
          supersedingRunId: auxRunId,
          supersedingExecutionRole: "auxiliary",
          supersedingAgentId: "team:helper",
        }),
      );
      expect(cancelledByAux).toBe(0);
      const [stillOpenAfterAux] = await db
        .select({ supersededAt: schema.hitlRequests.supersededAt })
        .from(schema.hitlRequests)
        .where(eq(schema.hitlRequests.id, activated1.hitlRequestId));
      expect(stillOpenAfterAux.supersededAt).toBeNull();

      // 5. Round 2: after round 1 is answered and Run resumes on turn ordinal 1
      //    with a new assignment epoch, a second assigned question succeeds cleanly!
      const answeredAt = new Date();
      await db
        .update(schema.hitlRequests)
        .set({
          response: { target: "staging" },
          respondedAt: answeredAt,
          chosenDisposition: "resume",
        })
        .where(eq(schema.hitlRequests.id, activated1.hitlRequestId));

      const assignmentId2 = randomUUID();
      const nextEpoch = assignmentRow1.epoch + 1;
      await db.insert(schema.executionAssignments).values({
        id: assignmentId2,
        runId: seeded.runId,
        executionHostId: hostId,
        epoch: nextEpoch,
        state: "active",
        placementReason: "resume",
      });
      await db
        .update(schema.runs)
        .set({
          status: "Running",
          executionAssignmentId: assignmentId2,
        })
        .where(eq(schema.runs.id, seeded.runId));

      // Retire round-1 checkpointed incarnation and turn as resume opens round-2.
      await db
        .update(schema.runSessionIncarnations)
        .set({ state: "exited", endedAt: new Date() })
        .where(eq(schema.runSessionIncarnations.id, turn0.incarnationId));
      await db
        .update(schema.agentTurns)
        .set({ state: "applied", completedAt: new Date() })
        .where(eq(schema.agentTurns.id, turn0.turnId));

      await setupOwnedTurn({
        sessionId: "sup-primary-2",
        ordinal: 1,
        variant: "resume",
        assignmentId: assignmentId2,
        assignmentEpoch: nextEpoch,
        runSessionId,
        acpSessionId: seeded.acpSessionId,
      });

      const activated2 = await createOrActivateAgentQuestion(
        {
          ...input(seeded),
          question: "Should I also update the migration docs?",
          requestKey: "turn1-q2",
          continuationVersion: 1,
          continuationDisposition: "human_choice",
        },
        { db, executionHosts: hosts },
      );
      expect(activated2.hitlRequestId).not.toBe(activated1.hitlRequestId);
      expect(activated2.activationState).toBe("active");

      const [round2Row] = await db
        .select({
          assignedQuestionTurnOrdinal:
            schema.hitlRequests.assignedQuestionTurnOrdinal,
          requestedDisposition: schema.hitlRequests.requestedDisposition,
        })
        .from(schema.hitlRequests)
        .where(eq(schema.hitlRequests.id, activated2.hitlRequestId));
      expect(round2Row).toEqual({
        assignedQuestionTurnOrdinal: 1,
        requestedDisposition: "human_choice",
      });
    } finally {
      if (prevWorktreesRoot === undefined)
        delete process.env.MAISTER_WORKTREES_ROOT;
      else process.env.MAISTER_WORKTREES_ROOT = prevWorktreesRoot;
      if (prevRuntimeRoot === undefined)
        delete process.env.MAISTER_RUNTIME_ROOT;
      else process.env.MAISTER_RUNTIME_ROOT = prevRuntimeRoot;
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
