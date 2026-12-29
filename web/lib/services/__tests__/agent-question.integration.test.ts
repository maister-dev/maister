import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, rename, rm, truncate, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { promisify } from "node:util";

import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { objectDigest } from "../../../../runtime/object-integrity";
import { buildCompiledMcp, connectCompiledMcp } from "../../../../mcp/test-support/compiled-client";

import { agentTaskCompletionPrompt } from "@/lib/agents/launch-contract";
import { lockAgentEventClaim } from "@/lib/agents/event-claims";
import { consumeAgentSession } from "@/lib/agents/session-consumer";
import { recordOwnedAgentPermission } from "@/lib/agents/permission";
import { crashRunningRun, markCheckpointed } from "@/lib/runs/state-transitions";
import { tryStartRun } from "@/lib/scheduler";
import { runPass2, runSweepTick } from "@/lib/runs/keepalive-sweeper";
import { escalateHookTrip } from "@/lib/runs/hook-trip";
import { getHitlInbox, getHitlRequestsForRun, projectQuestionForm } from "@/lib/queries/hitl";
import { getCrossProjectHitlInbox, getPortfolio } from "@/lib/queries/portfolio";
import { projectAssignedQuestionContinuationView } from "@/lib/hitl-assigned-question-view";
import { loadPrimaryContinuationAttention } from "@/lib/run-results/operational-projection";
import { recheckOperationalContinuationRoute } from "@/lib/runs/operational-route";
import { parkRecoverableWritableResumeFailure } from "@/lib/agents/writable-resume-park";
import { verifyAssignedPrimaryResumePreconditions } from "@/lib/agents/writable-resume-verify";
import {
  WRITABLE_RESUME_DEFAULT_MAX_ENTRIES,
  WRITABLE_RESUME_DEFAULT_MAX_FILE_BYTES,
  WRITABLE_RESUME_DEFAULT_MAX_TOTAL_BYTES,
} from "@/lib/agents/writable-resume-snapshot";
import * as resumeVerifier from "@/lib/agents/writable-resume-verify";
import { agentPreparationResourceId } from "@/lib/agents/preparation-resource";
import { taskAgentPreparationWorkspace } from "@/lib/tasks/launch-agent-execution";
import { listAvailableProjectPackageSkills } from "@/lib/capabilities/selected-skills";
import { canonicalSelectedSkillPins } from "@/lib/tasks/agent-attachment-digest";
import { seedReviewSkillPins } from "@/test-support/agent-grants";
import { assertAgentResumeTurn } from "@/lib/execution-host/agent-permission-handoff";
import * as workspacePreparation from "@/lib/execution-host/workspace-preparation";
import { declareExecutionHostLoss } from "@/lib/execution-host/host-loss";
import { declareExecutionHostRegistryWriter } from "@/lib/execution-host/hosts";
import { acknowledgeAgentMessage, admitAgentTurnPrompt } from "@/lib/agents/prompt-owner";
import { claimDelivering, markAccepted, markFailed, markSucceeded } from "@/lib/execution-host/commands";
import { issueOwnedPrompt } from "@/lib/execution-host/ledger";
import { confirmAssignedQuestionPromptAccepted } from "@/lib/services/hitl/assigned-question-state";
import {
  confirmAssignedQuestionSuccessorTransfer,
  endPausedAssignedQuestion,
  resumePausedAssignedQuestion,
} from "@/lib/services/hitl/assigned-question-actions";
import { claimAgentResumeSlot } from "@/lib/services/hitl/resume-slots";
import { dirtyCheckoutDuringHandoff, raceHandoffAtSeedRead } from "@/test-support/handoff-race";
import { addWorktree } from "@/lib/worktree";
import { issueAgentRunToken } from "@/lib/agents/tokens";
import { runWorkspaceGcSweep } from "@/lib/gc/workspace-gc";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import {
  acceptInteractiveHelperAgentTaskLaunch,
  acceptInteractiveTaskLaunch,
  taskLaunchSettingsToken,
} from "@/lib/tasks/launch-intent";
import { prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { cancelInteractiveTaskLaunch } from "@/lib/tasks/launch-cancel";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import * as schema from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { operationalContractFixture } from "@/test-support/operational-agent";
import { testRunnerSnapshot } from "@/lib/__tests__/runner-fixtures";
import { finalizeAgentRun, startAgentSession } from "@/lib/agents/launch";
import * as agentLaunch from "@/lib/agents/launch";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { runReconcileSweep } from "@/lib/reconcile/sweep";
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
  memoryAdminClient,
  type FakeExecutionHost,
} from "@/test-support/fake-execution-host";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { insertAssignedTask } from "@/test-support/assigned-task";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";
import { insertDirectPrimaryAgentRun } from "@/test-support/primary-task-launch";
import { AGENT_TASK_CONTRACT_SHA256, buildAgentTaskContract } from "@/lib/run-results/agent-task-schema";
import { git, initRepo } from "@/test-support/git-fixture";
import { addIgnoredNestedCheckout } from "@/test-support/git-remote-fixture";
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
  it("refuses assigned-only continuation fields before opening a legacy question or stopping its source", async () => {
    const seeded = await seed();
    const executionHosts = await hostsFor(seeded);

    liveSource("supervisor-session-1", seeded);
    for (const continuation of [
      { continuationVersion: 1, continuationDisposition: "record_only" },
      { continuationDisposition: "resume" },
      { continuationInstruction: "Continue with the answer" },
    ] as const) {
      await expect(createOrActivateAgentQuestion(
        { ...input(seeded), requestKey: "non-assigned", ...continuation },
        { db, executionHosts },
      )).rejects.toMatchObject({
        code: "CONFIG", details: { reason: "continuation_requires_assigned_primary" },
      });
    }
    expect(deletedSessions()).toEqual([]);
    expect(await db.select().from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.runId, seeded.runId))).toHaveLength(0);
  });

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

  it("IT-DAC-03: activates only after checkpoint, revokes the token and preserves ownership through late exit and GC", async () => {
    const ctx = await seedLiveAssignedSession({});
    const { seeded, hosts, assignmentId: assignmentId1 } = ctx;

    try {
      if (!ctx.workspace) throw new Error("Assigned worktree missing");
      const workspaceId = ctx.workspace.id;

      // Even a past removal deadline cannot collect a parked primary.
      await db.update(schema.workspaces)
        .set({ scheduledRemovalAt: new Date(Date.now() - 60_000) })
        .where(eq(schema.workspaces.id, workspaceId));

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
      ).rejects.toMatchObject({ code: "CONFLICT" });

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
        supervisorSessionId: ctx.sessionId,
        agentPrompt: {
          version: 1,
          commandId: ctx.commandId,
          turnId: assignmentId1,
          promptOrdinal: 0,
          assignmentId: assignmentId1,
          incarnationId: ctx.incarnationId,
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
    } finally {
      await ctx.cleanup();
    }
  });

  it("accepts a second assigned question only on the new prompt after resuming the first", async () => {
    const ctx = await seedParkedAssignedPrimaryQuestion({ requestedDisposition: "resume" });
    const { seeded, hosts, question: activated1 } = ctx;

    try {
      const answer = await respondToHitl({
        runId: seeded.runId, hitlRequestId: activated1.hitlRequestId,
        body: { response: { target: "staging" }, chosenDisposition: "resume" },
      }, {
        kind: "user", userId: ctx.launchFix.userId, label: "Admin", preauthorizedProjectId: seeded.projectId,
      }, { db, executionHosts: hosts });

      expect(answer.status).toBe(202);
      const claim = await claimAgentResumeSlot(db, seeded.runId, hosts);

      if (claim.outcome !== "claimed" || !claim.assignmentId) throw new Error("Resume was not admitted");
      const [turn] = await db.select().from(schema.agentTurns)
        .where(eq(schema.agentTurns.executionAssignmentId, claim.assignmentId));
      const { ref, commandId } = await issueResumePrompt(ctx, turn);
      const sessionId = `resume-${turn.id}`;

      expect(ref.assignmentEpoch).toBeGreaterThan(ctx.boundAssignment.epoch);
      expect((await markAccepted(db, commandId, 1)).changed).toBe(true);
      expect(await confirmAssignedQuestionPromptAccepted(db, {
        runId: seeded.runId, turnId: turn.id, variant: "resume", commandId,
      })).toBe(1);
      fake.sessions.set(sessionId, {
        sessionId, runId: seeded.runId, stepId: "agent", acpSessionId: seeded.acpSessionId,
        executionWorkspaceId: "ws-source", assignmentEpoch: ref.assignmentEpoch,
        createdByCommandId: "resume", status: "live",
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
      await ctx.cleanup();
    }
  });

  type AssignedSessionOptions = {
    strictTools?: boolean;
    workspace?: "none" | "repo_read" | "worktree";
    dirtyWorktree?: boolean;
    withResumeGrants?: boolean;
    helperQuestion?: string;
    reuse?: {
      launchFix: Awaited<ReturnType<typeof seedTaskLaunchFixture>>;
      agentId: string;
      linkId: string;
      hostId: string;
      hosts: Awaited<ReturnType<typeof fakeExecutionHosts>>["hosts"];
      principal: Awaited<ReturnType<typeof interactiveTaskLaunchPrincipal>>;
      tmpRoot: string;
    };
  };

  async function materializeAssignedWorktree(runId: string) {
    const [workspace] = await db.select().from(schema.workspaces)
      .where(eq(schema.workspaces.runId, runId));
    if (!workspace?.worktreePath || !workspace.branch || !workspace.parentRepoPath || !workspace.baseCommit) {
      throw new Error("Expected an assigned worktree allocation");
    }
    await addWorktree({
      projectRepoPath: workspace.parentRepoPath,
      worktreePath: workspace.worktreePath,
      branch: workspace.branch,
      startPoint: workspace.baseCommit,
    });

    return { ...workspace, worktreePath: workspace.worktreePath };
  }

  async function seedResumeGrants(projectId: string, linkId: string, tmpRoot: string, own: {
    pkgName: string; pkgDir: string; installId: string;
  }) {
    await seedReviewSkillPins(testDatabase, projectId, tmpRoot);
    const ownSkillDir = path.join(own.pkgDir, "skills", "implement");

    await mkdir(ownSkillDir, { recursive: true });
    await writeFile(path.join(ownSkillDir, "SKILL.md"), "# Implement\n");
    await db.insert(schema.capabilityImports).values({
      id: randomUUID(), projectId, packageInstallId: own.installId, capabilityRefId: own.pkgName,
      source: "flow-package", versionTag: "v1", resolvedRevision: "rev-1", manifestDigest: "digest",
      manifest: {}, installedPath: own.pkgDir, setupStatus: "not_required",
      packageStatus: "Installed", trustStatus: "trusted",
    });
    const pins = canonicalSelectedSkillPins(await listAvailableProjectPackageSkills(testDatabase.db, projectId));
    await db.update(schema.agentProjectLinks).set({ selectedSkillPins: pins })
      .where(eq(schema.agentProjectLinks.id, linkId));
    for (const ref of ["design", "review"]) {
      await db.insert(schema.capabilityRecords).values({
        id: randomUUID(), projectId, capabilityRefId: ref, kind: "mcp",
        source: "project", label: ref, agents: ["claude"], enforceability: "enforced",
        material: { transport: "http", url: `https://example.test/${ref}` },
      });
    }
    await db.insert(schema.agentProjectMcpAdditions).values({ linkId, refId: "design" });
  }

  async function seedLiveAssignedSession(options: AssignedSessionOptions) {
    const workspace = options.workspace ?? "worktree";
    const ownsTmp = !options.reuse;
    const tmpRoot = options.reuse?.tmpRoot ?? (await mkdtempReal("dac04-"));
    const worktreesDir = path.join(tmpRoot, "worktrees");
    const runtimeDir = path.join(tmpRoot, "runtime");
    if (ownsTmp) {
      await mkdir(worktreesDir, { recursive: true });
      await mkdir(runtimeDir, { recursive: true });
    }

    const prevWorktreesRoot = process.env.MAISTER_WORKTREES_ROOT;
    const prevRuntimeRoot = process.env.MAISTER_RUNTIME_ROOT;
    if (ownsTmp) {
      process.env.MAISTER_WORKTREES_ROOT = worktreesDir;
      process.env.MAISTER_RUNTIME_ROOT = runtimeDir;
    }

    const cleanup = async () => {
      if (!ownsTmp) return;
      if (prevWorktreesRoot === undefined)
        delete process.env.MAISTER_WORKTREES_ROOT;
      else process.env.MAISTER_WORKTREES_ROOT = prevWorktreesRoot;
      if (prevRuntimeRoot === undefined)
        delete process.env.MAISTER_RUNTIME_ROOT;
      else process.env.MAISTER_RUNTIME_ROOT = prevRuntimeRoot;
      await rm(tmpRoot, { recursive: true, force: true });
    };

    try {
      let launchFix: Awaited<ReturnType<typeof seedTaskLaunchFixture>>;
      let agentId: string;
      let linkId: string;
      let hostId: string;
      let hosts: Awaited<ReturnType<typeof fakeExecutionHosts>>["hosts"];
      let principal: Awaited<ReturnType<typeof interactiveTaskLaunchPrincipal>>;

      if (options.reuse) {
        ({ launchFix, agentId, linkId, hostId, hosts, principal } =
          options.reuse);
      } else {
        launchFix = await seedTaskLaunchFixture(testDatabase, tmpRoot);
        const pkgName = `dac04-pkg-${randomUUID().slice(0, 6)}`;
        const pkgDir = path.join(tmpRoot, pkgName);
        const devDir = path.join(pkgDir, "maister-agents");
        const devPath = path.join(devDir, "dev.md");
        await mkdir(devDir, { recursive: true });
        await writeFile(
          devPath,
          `---\nname: Assigned Primary Dev\n${options.withResumeGrants ? "capability_profile: {mcps: [review]}\n" : ""}description: delivery\nkind: code_delivery\nworkspace: ${workspace}\nmode: session\ntriggers: [manual]\nrisk_tier: read_only\nplatform_mcp: false\n---\nImplement the task.\n`,
        );
        const installId = randomUUID();
        agentId = `${pkgName}:dev`;
        linkId = randomUUID();
        await testDatabase.pool.query(
          "INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status) VALUES($1,'local',$2,'v1','rev-1','{}','digest',$3,'Installed','trusted')",
          [installId, pkgName, pkgDir],
        );
        await testDatabase.pool.query(
          "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES($1,$2,$3,$4)",
          [randomUUID(), launchFix.projectId, installId, pkgName],
        );
        await testDatabase.pool.query(
          "INSERT INTO agents(id,package_name,version_label,origin,name,description,kind,workspace,mode,triggers,risk_tier,source_path,enabled) VALUES($1,$2,'v1','authored','Assigned Primary Dev','delivery','code_delivery',$4,'session','[\"manual\"]','read_only',$3,true)",
          [agentId, pkgName, devPath, workspace],
        );
        await db.insert(schema.agentProjectLinks).values({
          id: linkId,
          projectId: launchFix.projectId,
          agentId,
          enabled: true,
          taskParticipation: "manual",
          ...(options.strictTools && { toolAuthorityOverride: { allowedTools: ["Read"], strictEnforcement: true } }),
        });

        if (options.withResumeGrants)
          await seedResumeGrants(launchFix.projectId, linkId, tmpRoot, { pkgName, pkgDir, installId });
        ({ hostId, hosts } = await fakeExecutionHosts(db, { fake }));
        const [hostRow] = await db
          .select()
          .from(schema.executionHosts)
          .where(eq(schema.executionHosts.id, hostId));
        await db
          .update(schema.executionHosts)
          .set({
            capabilities: {
              ...hostRow.capabilities,
              structuredAskMediaVersion: 2,
              structuredAskFileRunners: ["claude:claude-sonnet-4-6"],
              capabilityEvidence: {
                evidenceVersion: 1,
                sourceMode: "direct",
                bootId: hostRow.lastBootId ?? "fake-boot",
                observedAt: new Date().toISOString(),
              },
            } as never,
          })
          .where(eq(schema.executionHosts.id, hostId));
        activeSessionUserId = launchFix.userId;
        principal = await interactiveTaskLaunchPrincipal();
      }

      const taskId = randomUUID();
      await insertAssignedTask(db, {
        id: taskId,
        projectId: launchFix.projectId,
        number: 40 + Math.floor(Math.random() * 10000),
        title: "Assigned primary task with human question",
        prompt: "Implement the requested task safely",
        status: "Backlog",
        assignedAgentLinkId: linkId,
        targetRevision: 1,
        targetSource: "explicit",
      });

      activeSessionUserId = launchFix.userId;
      let helper: Awaited<ReturnType<typeof activateQuestion>> | undefined;

      if (options.helperQuestion) {
        const target = { agentId, workspace: "worktree" as const };
        const receipt = await acceptInteractiveHelperAgentTaskLaunch(db, principal, {
          taskId, expectedTaskRevision: 0, ...target,
          expectedSettingsToken: await taskLaunchSettingsToken(db, taskId, target),
        }, randomUUID());
        const bound = await prepareTaskLaunchIntent(db, receipt.intentId);
        if (!bound.runId) throw new Error("Missing helper Run");
        const runId = bound.runId;
        const acpSessionId = randomUUID();

        await db.transaction(async (tx) => {
          await declareStageDPlacementWriter(tx);
          await tx.update(schema.runs).set({ status: "Running", currentStepId: "agent" })
            .where(eq(schema.runs.id, runId));
          await tx.update(schema.runSessions).set({ acpSessionId })
            .where(eq(schema.runSessions.runId, runId));
        });
        helper = await activateQuestion({
          projectId: launchFix.projectId, taskId, agentId, runId, acpSessionId,
        }, options.helperQuestion);
      }
      const [task] = await db.select().from(schema.tasks).where(eq(schema.tasks.id, taskId));
      const settingsToken = await taskLaunchSettingsToken(db, taskId);
      const accepted = await acceptInteractiveTaskLaunch(
        db,
        principal,
        {
          taskId,
          expectedTaskRevision: task.revision,
          expectedTargetRevision: 1,
          expectedSettingsToken: settingsToken,
        },
        randomUUID(),
      );
      const prepared = await prepareTaskLaunchIntent(db, accepted.intentId);
      expect(prepared.state).toBe("run_bound");
      const runId = prepared.runId!;

      const [boundIntent] = await db
        .select()
        .from(schema.taskLaunchIntents)
        .where(eq(schema.taskLaunchIntents.id, accepted.intentId));
      const [boundRunRow] = await db
        .select()
        .from(schema.runs)
        .where(eq(schema.runs.id, runId));
      const [boundAssignment] = await db
        .select()
        .from(schema.executionAssignments)
        .where(
          eq(
            schema.executionAssignments.id,
            boundRunRow.executionAssignmentId!,
          ),
        );

      const prepResourceId = await agentPreparationResourceId(await taskAgentPreparationWorkspace(db, boundRunRow));
      await db.transaction(async (tx) => {
        await declareStageDPlacementWriter(tx);
        const prepId = randomUUID();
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
      const sessionId = `sup-primary-${runId.slice(0, 8)}`;
      if (existingRunSession) {
        await db
          .update(schema.runSessions)
          .set({
            executionAssignmentId: boundAssignment.id,
            hostSessionId: sessionId,
            acpSessionId,
            runnerSnapshot: testRunnerSnapshot("claude-code", "claude"),
          })
          .where(eq(schema.runSessions.id, runSessionId));
      } else {
        await db.insert(schema.runSessions).values({
          id: runSessionId,
          runId,
          sessionName: "default",
          executionAssignmentId: boundAssignment.id,
          hostSessionId: sessionId,
          acpSessionId,
          runnerSnapshot: testRunnerSnapshot("claude-code", "claude"),
        });
      }

      const existingWorkspace = workspace === "worktree" ? await materializeAssignedWorktree(runId) : null;
      if (options.dirtyWorktree) {
        if (!existingWorkspace) throw new Error("A dirty checkout requires an assigned worktree");
        await writeFile(
          path.join(existingWorkspace.worktreePath, "uncommitted.txt"),
          "dirty-work",
        );
      }

      const incarnationId = randomUUID();
      const commandId = randomUUID();
      const turnId = boundAssignment.id;
      const [assignedRun] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));

      await db.insert(schema.runSessionIncarnations).values({
        id: incarnationId,
        runId,
        runSessionId,
        executionAssignmentId: boundAssignment.id,
        executionHostId: hostId,
        assignmentEpoch: boundAssignment.epoch,
        hostSessionId: sessionId,
        hostBootId: fake.identity.bootId,
        acpSessionId,
        state: "active",
        origin: "native",
      });

      await db.insert(schema.executionCommands).values({
        id: commandId,
        runId,
        executionHostId: hostId,
        executionAssignmentId: boundAssignment.id,
        assignmentEpoch: boundAssignment.epoch,
        kind: "session.prompt",
        targetSessionId: sessionId,
        state: "accepted",
        maxAttempts: 1,
        logicalOperationKey: `prompt-op-${commandId}`,
        requestSchema: "maister.command.request.v1",
        requestSha256: "a".repeat(64),
        ownerKind: "agent_turn",
        ownerRef: {
          version: 1 as const,
          turnId,
          runId,
          variant: "initial" as const,
          promptOrdinal: 0,
          assignmentId: boundAssignment.id,
          assignmentEpoch: boundAssignment.epoch,
          incarnationId,
          runSessionId,
        },
      });

      await db.insert(schema.agentTurns).values({
        id: turnId,
        runId,
        ordinal: 0,
        variant: "initial",
        logicalKey: "turn-0",
        prompt: agentTaskCompletionPrompt(assignedRun, task.prompt!),
        state: "dispatched",
        executionAssignmentId: boundAssignment.id,
        assignmentEpoch: boundAssignment.epoch,
        runSessionId,
        incarnationId,
        commandId,
      });

      fake.sessions.set(sessionId, {
        sessionId,
        runId,
        stepId: "agent",
        acpSessionId,
        executionWorkspaceId: "ws-source",
        assignmentEpoch: boundAssignment.epoch,
        createdByCommandId: "seed",
        status: "live",
      });

      const seeded: Seed = {
        projectId: launchFix.projectId,
        taskId,
        runId,
        agentId,
        acpSessionId,
      };

      return {
        launchFix,
        seeded,
        helper,
        linkId,
        agentId,
        tmpRoot,
        intentId: accepted.intentId,
        assignmentId: boundAssignment.id,
        hostId,
        hosts,
        commandId,
        incarnationId,
        sessionId,
        boundAssignment,
        principal,
        workspace: existingWorkspace,
        cleanup,
      };
    } catch (error) {
      await cleanup();
      throw error;
    }
  }

  async function settlePausedPrompt(ctx: Awaited<ReturnType<typeof seedLiveAssignedSession>>) {
    const { seeded: { runId }, commandId, hostId, boundAssignment, sessionId, incarnationId } = ctx;
    // Settle the interrupted source prompt with canonical host event ordering
    // on the same stream as the fake host's checkpoint event so
    // `readCheckpointSource` resolves `kind: "ready"`.
    const [checkpointExit] = await db
      .select()
      .from(schema.executionEvents)
      .where(
        and(
          eq(schema.executionEvents.runId, runId),
          eq(schema.executionEvents.eventType, "session.exited"),
        ),
      )
      .orderBy(desc(schema.executionEvents.id))
      .limit(1);
    const terminalEventId = randomUUID();
    const eventStreamId = checkpointExit?.eventStreamId ?? `stream-${hostId}`;
    const streamEvents = await db
      .select({ hostSequence: schema.executionEvents.hostSequence })
      .from(schema.executionEvents)
      .where(eq(schema.executionEvents.eventStreamId, eventStreamId));
    const maxSeq = streamEvents.reduce(
      (acc, row) =>
        row.hostSequence !== null && BigInt(row.hostSequence) > acc
          ? BigInt(row.hostSequence)
          : acc,
      1n,
    );
    const nextHostSeq = maxSeq + 1000n;
    const terminalPayload = {
      commandId,
      kind: "session.prompt",
      phase: "rejected",
      status: "failed",
      error: {
        code: "ACP_PROTOCOL",
        message: "session checkpointed",
        details: { reason: "session_checkpointed" },
      },
    };
    const terminalJson = JSON.stringify(terminalPayload);
    const terminalSha = createHash("sha256").update(terminalJson).digest("hex");
    await db.insert(schema.executionEvents).values({
      id: terminalEventId,
      source: "host",
      sourceKey: `host:${terminalEventId}`,
      runId,
      executionHostId: hostId,
      executionAssignmentId: boundAssignment.id,
      assignmentEpoch: boundAssignment.epoch,
      runSessionIncarnationId: incarnationId,
      hostBootId: fake.identity.bootId,
      hostSessionId: sessionId,
      eventStreamId,
      hostSequence: nextHostSeq,
      envelopeVersion: 1,
      eventType: "session.command",
      payloadSchema: "maister.session.command.v1",
      payload: terminalPayload,
      payloadSha256: terminalSha,
      payloadBytes: Buffer.byteLength(terminalJson),
      occurredAt: new Date(),
      ingestDisposition: "accepted",
    });
    await db
      .update(schema.executionCommands)
      .set({
        state: "failed",
        terminalEventId,
        terminalEvidenceSha256: terminalSha,
        retiredAt: new Date(),
        completedAt: new Date(),
        lastError: {
          code: "ACP_PROTOCOL",
          message: "session checkpointed",
          details: { reason: "session_checkpointed" },
        },
      })
      .where(eq(schema.executionCommands.id, commandId));

    return { eventStreamId, nextHostSeq };
  }

  async function seedParkedAssignedPrimaryQuestion(options: AssignedSessionOptions & {
    requestedDisposition: "resume" | "new_attempt" | "record_only" | "human_choice";
    continuationInstruction?: string;
    structuredAsk?: typeof mediaForm;
  }) {
    const ctx = await seedLiveAssignedSession(options);
    const { seeded, hosts } = ctx;
    const { runId } = seeded;
    try {
      const question = await createOrActivateAgentQuestion(
        {
          ...input(seeded),
          requestKey: `req-${runId.slice(0, 8)}`,
          continuationVersion: 1,
          continuationDisposition: options.requestedDisposition,
          ...(options.continuationInstruction
            ? { continuationInstruction: options.continuationInstruction }
            : {}),
          ...(options.structuredAsk
            ? { schema: options.structuredAsk as never }
            : {}),
        },
        { db, executionHosts: hosts },
      );

      await settlePausedPrompt(ctx);
      return { ...ctx, question };
    } catch (error) {
      await ctx.cleanup();
      throw error;
    }
  }

  async function issueResumePrompt(
    ctx: Awaited<ReturnType<typeof seedLiveAssignedSession>>,
    turn: schema.AgentTurn,
    media?: Awaited<ReturnType<typeof prepareAgentQuestionMedia>>,
  ) {
    const { runId, acpSessionId } = ctx.seeded;
    const client = await ctx.hosts.forRun(runId);
    const session = `resume-${turn.id}`;
    const incarnationId = randomUUID();

    if (!turn.runSessionId) throw new Error("Missing claimed session");
    const ref = {
      version: 1 as const,
      runId,
      variant: "resume" as const,
      turnId: turn.id,
      promptOrdinal: turn.ordinal,
      assignmentId: client.assignment.id,
      assignmentEpoch: client.assignment.epoch,
      runSessionId: turn.runSessionId,
      incarnationId,
    };

    await db.update(schema.runSessionIncarnations)
      .set({ state: "exited", endedAt: new Date() })
      .where(eq(schema.runSessionIncarnations.id, ctx.incarnationId));
    await db.update(schema.runSessions)
      .set({ hostSessionId: session, executionAssignmentId: ref.assignmentId })
      .where(eq(schema.runSessions.id, ref.runSessionId));
    await db.insert(schema.runSessionIncarnations).values({
      id: incarnationId, runId, runSessionId: ref.runSessionId,
      executionAssignmentId: ref.assignmentId, assignmentEpoch: ref.assignmentEpoch,
      executionHostId: client.host.id, hostSessionId: session, hostBootId: fake.identity.bootId,
      acpSessionId, state: "active", origin: "native",
    });
    const { row } = await issueOwnedPrompt(db, {
      assignment: client.assignment,
      host: client.host,
      targetSessionId: session,
      payload: {
        stepId: "agent", prompt: turn.prompt,
        ...(media && { contentBlocks: [
          { type: "text" as const, text: turn.prompt },
          ...media.map(({ objectId, name, mimeType }) => ({ type: "runtime_object" as const, objectId, name, mimeType })),
        ] }),
      },
      maxAttempts: 2,
      admitOwner: (tx) => admitAgentTurnPrompt(tx, client, session, turn.id),
    });

    expect((await claimDelivering(db, row.id, 0)).changed).toBe(true);

    return { ref, commandId: row.id };
  }

  it("publishes a versioned assigned ask over REST with server-owned checkpoint metadata", async () => {
    const ctx = await seedLiveAssignedSession({});
    const { runId, projectId, taskId, agentId } = ctx.seeded;
    try {
      const { POST } = await import("@/app/api/v1/ext/projects/[slug]/tasks/[taskId]/human-asks/route");
      const { secret } = await issueAgentRunToken({ db, runId, projectId, agentId });
      const [project] = await db.select({ slug: schema.projects.slug }).from(schema.projects)
        .where(eq(schema.projects.id, projectId));
      const url = `http://localhost/api/v1/ext/projects/${project.slug}/tasks/${taskId}/human-asks`;
      const submit = (form: unknown) => POST(new NextRequest(url, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
        body: JSON.stringify({ question: "Confirm target", schema: form, requestKey: "rest-ask",
          continuationVersion: 1, continuationDisposition: "human_choice" }),
      }), { params: Promise.resolve({ slug: project.slug, taskId }) });
      const form = input(ctx.seeded).schema;
      expect((await submit({ ...form, parkedWorkspaceSnapshot: { headSha: "forged" } })).status).toBe(422);
      expect((await submit({ ...form, fields: [{ name: "_agentResume", type: "string" }] })).status).toBe(422);
      expect((await submit({ ...form, fields: [{ name: "_delivery", type: "string" }] })).status).toBe(422);
      const response = await submit(form);
      expect(response.status).toBe(201);
      const { hitlRequestId } = await response.json();
      const [stored] = await db.select().from(schema.hitlRequests)
        .where(eq(schema.hitlRequests.id, hitlRequestId));
      expect(stored).toMatchObject({
        runId, assignedQuestionVersion: 1, requestedDisposition: "human_choice", activationState: "active",
        schema: { parkedWorkspaceSnapshot: { headSha: ctx.workspace!.baseCommit } },
      });
    } finally {
      await ctx.cleanup();
    }
  });

  it("promotes a waiting peer immediately after parking an undelivered writable resume", async () => {
    const first = await seedParkedAssignedPrimaryQuestion({ requestedDisposition: "resume" });
    const dispatch = vi.spyOn(agentLaunch, "startAgentSession").mockResolvedValue(undefined);
    const { runId, projectId } = first.seeded;

    try {
      const next = await seedParkedAssignedPrimaryQuestion({ requestedDisposition: "resume", reuse: first });

      await db.update(schema.agentProjectLinks).set({ maxConcurrentRuns: 1 })
        .where(eq(schema.agentProjectLinks.id, first.linkId));
      for (const ctx of [first, next]) {
        const accepted = await respondToHitl({
          runId: ctx.seeded.runId, hitlRequestId: ctx.question.hitlRequestId,
          body: { response: { target: "staging" }, chosenDisposition: "resume" },
        }, {
          kind: "user", userId: first.launchFix.userId, label: "Admin", preauthorizedProjectId: projectId,
        }, { db, executionHosts: first.hosts });

        expect(accepted.status).toBe(202);
      }
      const claimed = await claimAgentResumeSlot(db, runId, first.hosts);

      if (claimed.outcome !== "claimed" || !claimed.assignmentId) throw new Error("Resume not claimed");
      expect((await claimAgentResumeSlot(db, next.seeded.runId, next.hosts)).outcome).not.toBe("claimed");
      const projection = vi.spyOn(runEventWakeBus, "wakeProjection");

      try {
        expect(await parkRecoverableWritableResumeFailure(db, {
          runId, assignmentId: claimed.assignmentId, reason: "resumed_worktree_missing",
        })).toBe(true);
        expect(projection).toHaveBeenCalled();
        const [peer] = await db.select().from(schema.runs).where(eq(schema.runs.id, next.seeded.runId));

        expect(peer.status).toBe("Running");
        await vi.waitFor(() => expect(dispatch).toHaveBeenCalledWith(next.seeded.runId, expect.anything()));
      } finally {
        projection.mockRestore();
      }
    } finally {
      dispatch.mockRestore();
      await first.cleanup();
    }
  });

  it("preserves a legacy declared _delivery field through answer replay and both resume handoffs", async () => {
    const ctx = await seedParkedAssignedPrimaryQuestion({ requestedDisposition: "resume" });
    const { runId, projectId } = ctx.seeded;
    const { hitlRequestId } = ctx.question;
    const answer = () => respondToHitl({
      runId, hitlRequestId,
      body: { response: { target: "staging", _delivery: "customer pickup" }, chosenDisposition: "resume" },
    }, {
      kind: "user", userId: ctx.launchFix.userId, label: "Admin", preauthorizedProjectId: projectId,
    }, { db, executionHosts: ctx.hosts });

    try {
      await expect(answer()).rejects.toMatchObject({ code: "NEEDS_INPUT" });
      // This open declaration predates reservation of the permission key.
      await db.update(schema.hitlRequests).set({
        schema: sql`jsonb_set(${schema.hitlRequests.schema}, '{fields}', (${schema.hitlRequests.schema}->'fields') ||
          '[{"name":"_delivery","type":"string","required":true}]'::jsonb)`,
      }).where(eq(schema.hitlRequests.id, hitlRequestId));
      expect((await answer()).status).toBe(202);
      expect((await claimAgentResumeSlot(db, runId, ctx.hosts)).outcome).toBe("claimed");
      const [turn] = await db.select().from(schema.agentTurns)
        .where(and(eq(schema.agentTurns.runId, runId), eq(schema.agentTurns.variant, "resume")));
      const client = await ctx.hosts.forRun(runId);

      await expect(assertAgentResumeTurn(db, turn, client.assignment)).resolves.toBeUndefined();
      expect(turn.prompt).toContain("customer pickup");
      expect((await answer()).status).toBe(200);
      const [stored] = await db.select().from(schema.hitlRequests)
        .where(eq(schema.hitlRequests.id, hitlRequestId));
      expect(stored.response).toMatchObject({ _delivery: "customer pickup", _agentResume: { inputCommandId: null } });
    } finally {
      await ctx.cleanup();
    }
  });

  async function assignedAnswerReader(ownerUserId: string, runId: string, hitlRequestId: string) {
    const reader = await issueUserAccessToken({
      ownerUserId, name: "Inspect assigned answer", scopes: ["hitl:read"],
    }, db);
    const { GET: readAnswer } = await import("@/app/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/answer/route");

    return async (): Promise<unknown> => {
      const answer = await readAnswer(new NextRequest("http://localhost/answer", {
        headers: { authorization: "Bearer " + reader.secret },
      }), { params: Promise.resolve({ runId, hitlRequestId }) });

      expect(answer.status).toBe(200);
      return answer.json();
    };
  }

  async function portfolioProject(userId: string, projectId: string) {
    const { projects } = await getPortfolio(userId, "admin");

    return projects.find((project) => project.id === projectId);
  }

  it.each([
    { workspace: "none", disposition: "record_only" },
    { workspace: "repo_read", disposition: "new_attempt" },
    { workspace: "worktree", disposition: "record_only" },
  ] as const)("shows $workspace assigned questions on the project card through $disposition recovery", async ({ workspace, disposition }) => {
    const ctx = await seedParkedAssignedPrimaryQuestion({ workspace, requestedDisposition: disposition });
    const { runId, projectId } = ctx.seeded;
    const { hitlRequestId } = ctx.question;
    const { userId } = ctx.launchFix;
    const expectVisible = async () => {
      expect((await getHitlInbox(projectId, { db, viewerUserId: userId })).count).toBe(1);
      expect(await portfolioProject(userId, projectId)).toMatchObject({ pendingHitlCount: 1, need: { runId } });
    };

    try {
      expect(ctx.question.activationState).toBe("active");
      await expectVisible();
      await respondToHitl({
        runId, hitlRequestId, body: { response: { target: "production" }, chosenDisposition: disposition },
      }, { kind: "user", userId, label: "Admin", preauthorizedProjectId: projectId }, { db, executionHosts: ctx.hosts });
      await expectVisible();
      await endPausedAssignedQuestion(db, { runId, projectId, hitlRequestId, actorUserId: userId });
      expect(await portfolioProject(userId, projectId)).toMatchObject({ pendingHitlCount: 0, need: null });
    } finally {
      await ctx.cleanup();
    }
  });

  it.each(["queued", "promoted", "reparked", "expired"] as const)(
    "serializes idle expiry with an assigned Resume (%s)", async (winner) => {
      const ctx = await seedParkedAssignedPrimaryQuestion({ requestedDisposition: "resume" });
      const { runId, projectId } = ctx.seeded;
      const { hitlRequestId } = ctx.question;
      const answer = (connection: typeof db) => respondToHitl({
        runId, hitlRequestId, body: { response: { target: "production" }, chosenDisposition: "resume" },
      }, { kind: "user", userId: ctx.launchFix.userId, label: "Admin", preauthorizedProjectId: projectId },
      { db: connection, executionHosts: ctx.hosts });
      let sweep: Promise<number> | undefined;
      let refused: Promise<void> | undefined;

      try {
        await db.update(schema.runs).set({ checkpointAt: new Date(1) }).where(eq(schema.runs.id, runId));
        await db.transaction(async (tx) => {
          const lock = await tx.execute(sql`SELECT pg_backend_pid() AS pid FROM runs WHERE id=${runId} FOR UPDATE`);
          const waitForContenders = (count: number) => expect.poll(async () => {
            const rows = await testDatabase.pool.query(
              `WITH waiting AS (SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)))
               SELECT pid FROM waiting UNION SELECT a.pid FROM pg_stat_activity a
               JOIN waiting w ON w.pid = ANY(pg_blocking_pids(a.pid))`,
              [lock.rows[0].pid],
            );

            return rows.rows.length;
          }, { timeout: 8_000 }).toBeGreaterThanOrEqual(count);

          sweep = runPass2(db);
          await waitForContenders(1);
          if (winner === "expired") {
            refused = expect(answer(db)).rejects.toMatchObject({ code: "PRECONDITION" });
            await waitForContenders(2);
          } else if (winner === "reparked") {
            // Even another expired checkpoint needs a fresh scan.
            await tx.update(schema.runs).set({ checkpointAt: new Date(2) }).where(eq(schema.runs.id, runId));
          } else {
            expect((await answer(tx)).status).toBe(202);
            if (winner === "promoted")
              expect(await claimAgentResumeSlot(tx, runId, ctx.hosts)).toMatchObject({ outcome: "claimed" });
          }
        });
        expect(await sweep).toBe(winner === "expired" ? 1 : 0);
        await refused;
        const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));
        const [question] = await db.select().from(schema.hitlRequests).where(eq(schema.hitlRequests.id, hitlRequestId));

        if (winner === "expired") {
          expect(run).toMatchObject({ status: "Abandoned", resumeRequestedAt: null });
          expect(question).toMatchObject({ acceptedId: null, supersededAt: expect.any(Date) });
        } else if (winner === "reparked") {
          expect(run).toMatchObject({ status: "NeedsInputIdle", checkpointAt: new Date(2) });
          expect(question).toMatchObject({ acceptedId: null, supersededAt: null });
        } else {
          expect(run).toMatchObject(winner === "queued"
            ? { status: "NeedsInputIdle", resumeRequestedAt: expect.any(Date) }
            : { status: "Running", resumeRequestedAt: null });
          expect(question).toMatchObject({ acceptedId: expect.any(String), continuationOutcome: "queued" });
        }
      } finally {
        await Promise.allSettled([sweep, refused]);
        await ctx.cleanup();
      }
    },
  );

  it("retires a crashed agent credential independently of the replacement attempt", async () => {
    const ctx = await seedLiveAssignedSession({ workspace: "none" });
    const { projectId, runId, agentId, taskId } = ctx.seeded;
    const issue = (owner: string) => issueAgentRunToken({ projectId, runId: owner, agentId, db });
    try {
      const old = await issue(runId);
      expect(await crashRunningRun(runId, "session-crashed", { db })).toEqual({ ok: true });
      await expect(issue(runId)).rejects.toMatchObject({ details: { reason: "token_run_binding_invalid" } });
      const [task] = await db.select().from(schema.tasks).where(eq(schema.tasks.id, taskId));
      const next = await acceptInteractiveTaskLaunch(db, ctx.principal, {
        taskId, expectedTaskRevision: task.revision, expectedTargetRevision: task.targetRevision,
        expectedSettingsToken: await taskLaunchSettingsToken(db, taskId),
      }, randomUUID());
      const replacement = await prepareTaskLaunchIntent(db, next.intentId);
      expect(replacement.state).toBe("run_bound");
      expect(replacement.runId).not.toBe(runId);
      const fresh = await issue(replacement.runId!);
      expect((await crashRunningRun(runId, "session-crashed", { db })).ok).toBe(false);
      const tokens = await db.select().from(schema.projectTokens)
        .where(inArray(schema.projectTokens.id, [old.tokenId, fresh.tokenId]));
      expect(tokens).toEqual(expect.arrayContaining([
        expect.objectContaining({ bound_run_id: runId, revoked_at: expect.any(Date) }),
        expect.objectContaining({ bound_run_id: replacement.runId, revoked_at: null }),
      ]));
    } finally {
      await ctx.cleanup();
    }
  });

  it("settles an assigned Resume when the new session crashes before prompt acceptance", async () => {
    const ctx = await seedParkedAssignedPrimaryQuestion({ requestedDisposition: "resume" });
    const { runId, projectId } = ctx.seeded;
    const { hitlRequestId } = ctx.question;
    const { userId } = ctx.launchFix;

    try {
      await respondToHitl({
        runId, hitlRequestId, body: { response: { target: "production" }, chosenDisposition: "resume" },
      }, { kind: "user", userId, label: "Admin", preauthorizedProjectId: projectId }, { db, executionHosts: ctx.hosts });
      const read = await assignedAnswerReader(userId, runId, hitlRequestId);
      const claim = await claimAgentResumeSlot(db, runId, ctx.hosts);
      if (claim.outcome !== "claimed" || !claim.assignmentId) throw new Error("Missing assigned Resume claim");
      expect(await read()).toMatchObject({ state: "accepted", continuation: "queued", nextAction: "wait" });
      const client = await ctx.hosts.forAssignment({ id: claim.assignmentId });
      const execution = { client, admin: memoryAdminClient(fake) };
      const sessionId = randomUUID();

      fake.pushEvent(sessionId, { type: "session.crashed", sessionId, monotonicId: 1, exitCode: 1, signal: null });
      await consumeAgentSession({ db, execution, runId, sessionId });
      const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));
      expect(run.status).toBe("Crashed");
      expect(await read()).toMatchObject({
        state: "accepted", continuation: "refused", reason: "session_ended", nextAction: "none",
      });
    } finally {
      await ctx.cleanup();
    }
  });

  async function hostQuestionWorkspace(ctx: Awaited<ReturnType<typeof seedLiveAssignedSession>>) {
    const { runId } = ctx.seeded;
    const handle = "ws_" + randomUUID().replaceAll("-", "");
    const head = ctx.workspace!.baseCommit!;
    const headRef = `refs/heads/${ctx.workspace!.branch}`;

    await db.update(schema.workspaces).set({
      ownershipKind: "host_owned", worktreePath: null, parentRepoPath: null,
      executionHostId: ctx.hostId, preparationAssignmentId: ctx.assignmentId,
      executionWorkspaceId: handle, workspaceGeneration: 1, workspaceInputDigest: "a".repeat(64),
    }).where(eq(schema.workspaces.runId, runId));

    return {
      runId, handle, generation: 1, baseCommit: head, files: [],
      restart: { head, checkpointHead: head, headRef, tree: "b".repeat(40), indexDigest: "c".repeat(64) },
    };
  }

  it("blocks the resumed prompt when only the supervisor's nested worktree digest changes", async () => {
    const ctx = await seedLiveAssignedSession({});
    const { runId, projectId } = ctx.seeded;
    const readSummary = vi.spyOn(workspacePreparation, "readAddressedWorkspaceChangeSummary");
    const readStatus = vi.spyOn(workspacePreparation, "readAddressedWorkspaceStatus");

    try {
      const summary = await hostQuestionWorkspace(ctx);
      readStatus.mockResolvedValue({
        headState: "branch", workingTree: "dirty",
        workspace: { handle: summary.handle, generation: 1, mode: "ownWorktree", observedCommit: summary.baseCommit },
      });
      readSummary.mockResolvedValueOnce({ ...summary, restart: { ...summary.restart, nestedDigest: "d".repeat(64) } })
        .mockResolvedValue({ ...summary, restart: { ...summary.restart, nestedDigest: "e".repeat(64) } });
      const { hitlRequestId } = await createOrActivateAgentQuestion({
        ...input(ctx.seeded), continuationVersion: 1, requestKey: "host-nested", continuationDisposition: "resume",
      }, { db, executionHosts: ctx.hosts });
      await settlePausedPrompt(ctx);
      await respondToHitl({
        runId, hitlRequestId, body: { response: { target: "production" }, chosenDisposition: "resume" },
      }, { kind: "user", userId: ctx.launchFix.userId, label: "Admin", preauthorizedProjectId: projectId },
      { db, executionHosts: ctx.hosts });
      const claim = await claimAgentResumeSlot(db, runId, ctx.hosts);
      if (claim.outcome !== "claimed" || !claim.assignmentId) throw new Error("Resume not claimed");
      const [turn] = await db.select().from(schema.agentTurns)
        .where(eq(schema.agentTurns.executionAssignmentId, claim.assignmentId));

      await startAgentSession(runId, {
        db, executionHosts: ctx.hosts, assignmentId: claim.assignmentId, agentTurnId: turn.id,
      });
      const [hitl] = await db.select().from(schema.hitlRequests).where(eq(schema.hitlRequests.id, hitlRequestId));
      expect(hitl).toMatchObject({
        continuationOutcome: "refused", continuationReason: "resumed_worktree_dirty_bytes_changed",
      });
      expect(await db.select().from(schema.executionCommands).where(and(
        eq(schema.executionCommands.executionAssignmentId, claim.assignmentId),
        inArray(schema.executionCommands.kind, ["session.create", "session.prompt"]),
      ))).toEqual([]);
    } finally {
      readSummary.mockRestore();
      readStatus.mockRestore();
      await ctx.cleanup();
    }
  });

  it.each(["file_bytes", "total_bytes", "entries", "git_listing_bytes", "host_summary_bytes", "representation"] as const)(
    "keeps a bounded checkout answerable without granting writable resume (%s)", async (axis) => {
      const ctx = await seedLiveAssignedSession({});
      const { runId, projectId } = ctx.seeded;
      const { userId } = ctx.launchFix;
      const checkout = ctx.workspace!.worktreePath;
      const retained = path.join(checkout, "retained.txt");

      const readSummary = vi.spyOn(workspacePreparation, "readAddressedWorkspaceChangeSummary");
      const activate = () => createOrActivateAgentQuestion({
        ...input(ctx.seeded), continuationVersion: 1, requestKey: "bounded",
        continuationDisposition: "resume",
      }, { db, executionHosts: ctx.hosts });
      try {
        await writeFile(retained, "keep this work");
        if (axis === "representation") {
          // Older hosts supply parent tree and index identity only.
          readSummary.mockResolvedValueOnce(await hostQuestionWorkspace(ctx));
        } else if (axis === "host_summary_bytes") {
          await hostQuestionWorkspace(ctx);
          readSummary.mockRejectedValueOnce(new MaisterError("EXECUTOR_UNAVAILABLE", "Host offline", {
            details: { reason: "host_channel_unavailable" },
          })).mockRejectedValueOnce(new MaisterError("PRECONDITION", "Oversized workspace summary", {
            details: { reason: "workspace_diff_too_large" },
          }));
          await expect(activate()).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });
          const [pending] = await db.select().from(schema.hitlRequests).where(eq(schema.hitlRequests.runId, runId));
          expect(pending.activationState).toBe("pending_termination");
        } else if (axis === "entries" || axis === "git_listing_bytes") {
          const blob = await git(checkout, "hash-object", "-w", retained);
          const files = axis === "entries"
            ? Array.from({ length: WRITABLE_RESUME_DEFAULT_MAX_ENTRIES }, (_, i) => `entry-${i}`)
            : Array.from({ length: 81_000 }, (_, i) => `${i}-${"x".repeat(156)}`);
          const entries = files.map((file) => `100644 ${blob}\t${file}\0`).join("");
          const update = promisify(execFile)("git", ["-C", checkout, "update-index", "-z", "--index-info"]);

          update.child.stdin!.end(entries);
          await update;
          if (axis === "git_listing_bytes") {
            // Clean status, but the staged listing alone exceeds 16 MiB.
            await git(checkout, "add", "retained.txt");
            await git(checkout, "commit", "-qm", "large clean index");
            const skip = promisify(execFile)("git", ["-C", checkout, "update-index", "--skip-worktree", "-z", "--stdin"]);
            skip.child.stdin!.end(files.join("\0") + "\0");
            await skip;
            expect(await git(checkout, "status", "--porcelain=v1")).toBe("");
          }
        } else {
          const maxFile = WRITABLE_RESUME_DEFAULT_MAX_FILE_BYTES;
          const count = axis === "file_bytes" ? 1 : Math.ceil(WRITABLE_RESUME_DEFAULT_MAX_TOTAL_BYTES / maxFile);

          for (let i = 0; i < count; i++) {
            const file = path.join(checkout, `large-${i}.bin`);

            await writeFile(file, "");
            await truncate(file, axis === "file_bytes" ? maxFile + 1 : maxFile);
          }
        }
        const { hitlRequestId, activationState } = await activate();
        expect(activationState).toBe("active");
        expect(await activate()).toMatchObject({ hitlRequestId, activationState: "active", created: false });
        await settlePausedPrompt(ctx);
        const [hitl] = await db.select().from(schema.hitlRequests).where(eq(schema.hitlRequests.id, hitlRequestId));
        expect(hitl.schema).toMatchObject({ parkedWorkspaceSnapshot: { limitAxis: axis, statusDigest: null } });
        const viewer = { db, viewerUserId: userId };
        const reason = "writable_resume_snapshot_limit";
        expect((await getHitlInbox(projectId, viewer)).items).toMatchObject([{
          assignedContinuation: { feasibleDispositions: ["record_only"], blockerReason: reason },
        }]);
        const answer = (chosenDisposition: "resume" | "record_only") => respondToHitl({
          runId, hitlRequestId, body: { response: { target: "production" }, chosenDisposition },
        }, { kind: "user", userId, label: "Admin", preauthorizedProjectId: projectId }, { db, executionHosts: ctx.hosts });
        const operator = { runId, projectId, hitlRequestId, actorUserId: userId };
        await expect(answer("resume")).rejects.toMatchObject({ details: { reason } });
        expect((await answer("record_only")).status).toBe(200);
        expect((await getHitlInbox(projectId, viewer)).items).toMatchObject([{
          assignedContinuation: { canResume: false, canEnd: true, blockerReason: reason },
        }]);
        await expect(resumePausedAssignedQuestion(db, operator)).rejects.toMatchObject({ details: { reason } });
        expect(await claimAgentResumeSlot(db, runId, ctx.hosts)).toMatchObject({ outcome: "noop" });
        expect(await readFile(retained, "utf8")).toBe("keep this work");
        await endPausedAssignedQuestion(db, operator);
        expect((await getHitlInbox(projectId, viewer)).count).toBe(0);
      } finally {
        readSummary.mockRestore();
        await ctx.cleanup();
      }
    },
  );

  async function addIgnoredSubmodule(root: string, checkout: string): Promise<string> {
    const repo = await initRepo(path.join(root, "child"));
    await writeFile(path.join(repo, "README.md"), "base");
    await git(repo, "add", "README.md");
    await git(repo, "commit", "-qm", "base");
    await git(checkout, "-c", "protocol.file.allow=always", "submodule", "add", repo, "child");
    await git(checkout, "commit", "-qm", "add child");
    await git(checkout, "config", "submodule.child.ignore", "dirty");
    return path.join(checkout, "child", "README.md");
  }

  it.each(["child", "grandchild"])("refuses changed tracked submodule bytes despite the project's submodule ignore setting (%s)", async (depth) => {
    const ctx = await seedLiveAssignedSession({});
    const { runId, projectId, acpSessionId } = ctx.seeded;
    const checkout = ctx.workspace!.worktreePath;
    try {
      const file = depth === "child"
        ? await addIgnoredSubmodule(ctx.tmpRoot, checkout)
        : path.join(await addIgnoredNestedCheckout(ctx.tmpRoot, checkout), "tracked.txt");
      await writeFile(file, "in progress");
      if (depth === "grandchild")
        expect(await git(checkout, "status", "--porcelain", "--ignore-submodules=none")).toBe("");
      const { hitlRequestId } = await createOrActivateAgentQuestion({
        ...input(ctx.seeded), continuationVersion: 1, requestKey: "submodule", continuationDisposition: "resume",
      }, { db, executionHosts: ctx.hosts });
      await settlePausedPrompt(ctx);
      await respondToHitl({
        runId, hitlRequestId, body: { response: { target: "production" }, chosenDisposition: "resume" },
      }, { kind: "user", userId: ctx.launchFix.userId, label: "Admin", preauthorizedProjectId: projectId },
      { db, executionHosts: ctx.hosts });
      const claim = await claimAgentResumeSlot(db, runId, ctx.hosts);
      if (claim.outcome !== "claimed" || !claim.assignmentId) throw new Error("resume not claimed");
      const { assignmentId } = claim;
      const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));
      const verify = () => verifyAssignedPrimaryResumePreconditions(db, {
        run: { ...run, acpSessionId, runnerSnapshot: testRunnerSnapshot("claude-code", "claude") },
        assignmentId, addressedWorkspace: undefined,
      });
      await expect(verify()).resolves.toMatchObject({ verifiedHeadSha: await git(checkout, "rev-parse", "HEAD") });
      await writeFile(file, "updated after parking");
      await expect(verify()).rejects.toMatchObject({ details: { reason: "resumed_worktree_dirty_bytes_changed" } });
    } finally {
      await ctx.cleanup();
    }
  });

  it("replays an assigned REST ask after a checkpointed checkout read fails without exposing a premature question", async () => {
    const ctx = await seedLiveAssignedSession({});
    const { runId, projectId, taskId, agentId } = ctx.seeded;
    const worktree = ctx.workspace!.worktreePath!;
    try {
      const { POST } = await import("@/app/api/v1/ext/projects/[slug]/tasks/[taskId]/human-asks/route");
      const { secret } = await issueAgentRunToken({ db, runId, projectId, agentId });
      const [project] = await db.select({ slug: schema.projects.slug }).from(schema.projects)
        .where(eq(schema.projects.id, projectId));
      const url = `http://localhost/api/v1/ext/projects/${project.slug}/tasks/${taskId}/human-asks`;
      const submit = (question: string) => POST(new NextRequest(url, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
        body: JSON.stringify({ question, schema: input(ctx.seeded).schema, requestKey: "replay",
          continuationVersion: 1, continuationDisposition: "resume" }),
      }), { params: Promise.resolve({ slug: project.slug, taskId }) });
      await rename(worktree, worktree + ".offline");
      expect((await submit("Confirm target")).status).toBe(503);
      const [pending] = await db.select().from(schema.hitlRequests)
        .where(eq(schema.hitlRequests.runId, runId));
      expect(pending.activationState).toBe("pending_termination");
      const viewer = { db, viewerUserId: ctx.launchFix.userId };
      expect.soft(await getHitlRequestsForRun(runId, projectId, viewer)).toHaveLength(0);
      expect.soft((await getHitlInbox(projectId, viewer)).count).toBe(0);
      const read = await assignedAnswerReader(ctx.launchFix.userId, runId, pending.id);

      expect.soft(await read()).toEqual({ state: "pending_termination", nextAction: "wait", retryAllowed: false });
      const portfolio = () => portfolioProject(ctx.launchFix.userId, projectId);

      expect.soft(await portfolio()).toMatchObject({ pendingHitlCount: 0, need: null });
      await rename(worktree + ".offline", worktree);
      expect.soft((await submit("Changed payload")).status).toBe(409);
      const replay = await submit("Confirm target");
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({ hitlRequestId: pending.id, activationState: "active" });
      expect(await read()).toMatchObject({ state: "open", nextAction: "open_web" });
      expect(await getHitlRequestsForRun(runId, projectId, viewer)).toMatchObject([{ id: pending.id }]);
      expect((await getHitlInbox(projectId, viewer)).count).toBe(1);
      expect(await portfolio()).toMatchObject({ pendingHitlCount: 1, need: { runId } });
      expect((await finalizeAgentRun(runId, "Abandoned", { db, reason: "user" })).finalized).toBe(true);
      expect(await portfolio()).toMatchObject({ pendingHitlCount: 0, need: null });
      expect(await getHitlRequestsForRun(runId, projectId, viewer)).toHaveLength(0);
      expect(await read()).toMatchObject({ state: "superseded", nextAction: "none" });
    } finally {
      await ctx.cleanup();
    }
  });

  it.each(["pending_termination", "active"])("permits abandonment of a checkpointed assigned ask (%s)", async (state) => {
    const ctx = await seedLiveAssignedSession({});
    const { runId } = ctx.seeded;
    const worktree = ctx.workspace!.worktreePath!;
    try {
      if (state === "pending_termination") await rename(worktree, worktree + ".offline");
      const ask = createOrActivateAgentQuestion({
        ...input(ctx.seeded), continuationVersion: 1, requestKey: "retire-ask",
        continuationDisposition: "resume",
      }, { db, executionHosts: ctx.hosts });
      if (state === "pending_termination")
        await expect(ask).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });
      else
        await expect(ask).resolves.toMatchObject({ activationState: state });
      expect((await finalizeAgentRun(runId, "Abandoned", { db, reason: "user" })).finalized).toBe(true);
      const [closed] = await db.select().from(schema.hitlRequests)
        .where(eq(schema.hitlRequests.runId, runId));
      expect(closed.supersededAt).not.toBeNull();
      expect(closed.respondedAt).toBeNull();
      if (state === "active") {
        const [clarification] = await db.select().from(schema.taskClarifications)
          .where(eq(schema.taskClarifications.sourceHitlRequestId, closed.id));

        expect(clarification).toMatchObject({ status: "cancelled", cancelReason: "session_ended" });
      }
      const [intent] = await db.select().from(schema.taskLaunchIntents)
        .where(eq(schema.taskLaunchIntents.id, ctx.intentId));
      expect(intent.state).toBe("settled");
      expect(await recoverPendingAgentQuestions({ db, executionHosts: ctx.hosts, sessions: [] })).toBe(0);
    } finally {
      await ctx.cleanup();
    }
  });

  it("recovers an addressed question beyond an unavailable page during default host outage", async () => {
    const ctx = await seedLiveAssignedSession({});
    const { runId } = ctx.seeded;
    const worktree = ctx.workspace!.worktreePath;

    try {
      const blocked = await seedUnmeteredPage(ctx, 100);

      await db.insert(schema.hitlRequests).values(blocked.map((row) => ({
        id: row.runId, runId: row.runId, taskId: row.taskId, stepId: "agent", kind: "agent_question" as const,
        activationState: "pending_termination" as const, reTriggerMode: "agent" as const,
        prompt: "Pending", schema: { kind: "agent_question" },
      })));
      await rename(worktree, worktree + ".offline");
      await expect(createOrActivateAgentQuestion({
        ...input(ctx.seeded), continuationVersion: 1, requestKey: "inventory",
        continuationDisposition: "resume",
      }, { db, executionHosts: ctx.hosts })).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });
      await rename(worktree + ".offline", worktree);
      const unavailable = () => { throw new MaisterError("EXECUTOR_UNAVAILABLE", "Host offline"); };
      const inventoryForRun = vi.fn((id: string) =>
        id === runId ? ctx.hosts.inventoryForRun(id) : unavailable());
      const local = vi.fn(unavailable);
      const sweep = () => runReconcileSweep({ db, executionHosts: { ...ctx.hosts, local, inventoryForRun } });

      await sweep();
      expect(local).toHaveBeenCalled();
      expect(inventoryForRun).toHaveBeenCalledTimes(100);
      expect(inventoryForRun).not.toHaveBeenCalledWith(runId);
      await sweep();
      expect(inventoryForRun).toHaveBeenCalledWith(runId);
      const [active] = await db.select().from(schema.hitlRequests).where(eq(schema.hitlRequests.runId, runId));

      expect(active.activationState).toBe("active");
    } finally {
      await ctx.cleanup();
    }
  });

  it("keeps an assigned question pending until its parked checkout is verifiable", async () => {
    const ctx = await seedLiveAssignedSession({});
    const worktree = ctx.workspace!.worktreePath!;
    const ask = {
      ...input(ctx.seeded),
      continuationVersion: 1 as const,
      requestKey: "transient-workspace-read",
      continuationDisposition: "resume" as const,
    };

    try {
      await rename(worktree, worktree + ".offline");
      await expect(createOrActivateAgentQuestion(ask, { db, executionHosts: ctx.hosts }))
        .rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });
      const [pending] = await db.select().from(schema.hitlRequests)
        .where(eq(schema.hitlRequests.runId, ctx.seeded.runId));
      expect(pending.activationState).toBe("pending_termination");
      expect(await db.select().from(schema.assignments)
        .where(eq(schema.assignments.hitlRequestId, pending.id))).toHaveLength(0);
      await rename(worktree + ".offline", worktree);
      await recoverPendingAgentQuestions({ db, executionHosts: ctx.hosts, sessions: [] });
      const [active] = await db.select().from(schema.hitlRequests)
        .where(eq(schema.hitlRequests.id, pending.id));
      expect(active.activationState).toBe("active");
      expect(active.schema).toHaveProperty("parkedWorkspaceSnapshot.headSha", ctx.workspace!.baseCommit);
    } finally {
      await ctx.cleanup();
    }
  });

  async function answeredNewAttempt() {
    const ctx = await seedParkedAssignedPrimaryQuestion({ requestedDisposition: "new_attempt" });
    const { projectId, runId } = ctx.seeded;
    const { hitlRequestId } = ctx.question;

    try {
      await respondToHitl({ runId, hitlRequestId, body: {
        response: { target: "production" }, chosenDisposition: "new_attempt",
      } }, { kind: "user", userId: ctx.launchFix.userId, label: "Admin", preauthorizedProjectId: projectId },
      { db, executionHosts: ctx.hosts });
      const confirmation = { projectId, runId, hitlRequestId, principal: ctx.principal, requestKey: randomUUID() };

      return { ...ctx, confirm: () => confirmAssignedQuestionSuccessorTransfer(db, confirmation) };
    } catch (error) {
      await ctx.cleanup();
      throw error;
    }
  }

  it("retains the New attempt owner until hidden submodule edits are preserved", async () => {
    const ctx = await answeredNewAttempt();
    const { runId } = ctx.seeded;
    const checkout = ctx.workspace!.worktreePath;

    try {
      const file = await addIgnoredSubmodule(ctx.tmpRoot, checkout);
      await writeFile(file, "uncommitted work");
      expect(await git(checkout, "status", "--porcelain=v1")).toBe("");
      await expect(ctx.confirm()).rejects.toMatchObject({
        code: "PRECONDITION", details: { reason: "unpreserved_workspace_changes" },
      });
      const [predecessor] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));

      expect(predecessor.status).toBe("NeedsInputIdle");
      expect(await db.select().from(schema.taskLaunchIntents)
        .where(eq(schema.taskLaunchIntents.sourceRunId, runId))).toHaveLength(0);
      expect(await readFile(file, "utf8")).toBe("uncommitted work");
      await writeFile(file, "base");
      expect((await ctx.confirm()).kind).toBe("transferred");
    } finally {
      await ctx.cleanup();
    }
  });

  it("replays a concurrent New attempt even after its checkout becomes dirty", async () => {
    const ctx = await answeredNewAttempt();

    try {
      const transfer = await raceHandoffAtSeedRead(db, ctx.workspace!.worktreePath!, ctx.confirm);

      expect(transfer.kind).toBe("transferred");
      const successors = await db.select().from(schema.taskLaunchIntents)
        .where(eq(schema.taskLaunchIntents.sourceRunId, ctx.seeded.runId));

      expect(successors.map((row) => row.id)).toEqual([transfer.receipt.intentId]);
    } finally {
      await ctx.cleanup();
    }
  });

  it.each(["task reservation", "workspace", "task row", "project grant", "ACP runner"] as const)("refuses a New attempt when the parked checkout changes during admission (%s)", async (resource) => {
    const ctx = await answeredNewAttempt();
    const { runId, taskId } = ctx.seeded;
    try {
      const pending = dirtyCheckoutDuringHandoff(db, ctx.workspace!.worktreePath!, resource, ctx.confirm);

      await expect(pending).rejects.toMatchObject({
        code: "PRECONDITION", details: { reason: "unpreserved_workspace_changes" },
      });
      const [predecessor] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));

      expect(predecessor.status).toBe("NeedsInputIdle");
      expect(await db.select().from(schema.taskLaunchIntents)
        .where(eq(schema.taskLaunchIntents.sourceRunId, runId))).toHaveLength(0);
    } finally {
      await ctx.cleanup();
    }
  });

  it.each(["abandon-before-confirm", "lost-before-confirm", "cancel-before-bind", "abandon-after-bind", "fail-after-bind"])("settles an undelivered assigned new attempt (%s)", async (stop) => {
    const ctx = await answeredNewAttempt();
    const { runId } = ctx.seeded;
    const { hitlRequestId } = ctx.question;

    try {
      const read = await assignedAnswerReader(ctx.launchFix.userId, runId, hitlRequestId);
      const confirm = async () => {
        const { receipt } = await ctx.confirm();

        expect(receipt.state).toBe("queued");
        expect(await read()).toMatchObject({ state: "accepted", continuation: "queued", nextAction: "wait" });
        return receipt;
      };

      let successorRunId: string | null = null;
      if (stop === "lost-before-confirm") {
        expect(await read()).toMatchObject({ state: "accepted", continuation: "pending", nextAction: "wait" });
        const [host] = await db.select().from(schema.executionHosts).where(eq(schema.executionHosts.id, ctx.hostId));
        const observedBootId = randomUUID();

        await db.transaction(async (tx) => {
          await declareExecutionHostRegistryWriter(tx);
          await tx.update(schema.executionHosts).set({
            capabilities: { ...host.capabilities, workspaceProtocol: [1] },
            readiness: "unavailable", lastBootId: observedBootId,
          }).where(eq(schema.executionHosts.id, ctx.hostId));
        });
        const loss = await declareExecutionHostLoss(db, {
          hostKey: host.hostKey, observedBootId, operatorId: ctx.launchFix.userId,
          isolationEvidenceRef: "test:isolated-host",
        });

        expect(loss.abandonedRuns).toContain(runId);
      } else if (stop === "abandon-before-confirm") {
        expect(await read()).toMatchObject({ state: "accepted", continuation: "pending", nextAction: "wait" });
        expect((await finalizeAgentRun(runId, "Abandoned", {
          db, reason: "user",
          closeAssignments: { kind: "user", actorId: ctx.launchFix.userId, eventKind: "system_closed", reason: "run abandoned" },
        })).finalized).toBe(true);
      } else if (stop === "cancel-before-bind") {
        const receipt = await confirm();

        await cancelInteractiveTaskLaunch(db, ctx.principal, receipt.intentId,
          { expectedStateVersion: receipt.stateVersion }, randomUUID());
      } else {
        const receipt = await confirm();
        const bound = await prepareTaskLaunchIntent(db, receipt.intentId);
        if (!bound.runId) throw new Error("Expected a bound successor");
        successorRunId = bound.runId;
        const terminal = stop === "fail-after-bind" ? "Failed" : "Abandoned";
        if (terminal === "Failed")
          expect((await tryStartRun(successorRunId, { db })).started).toBe(true);
        expect((await finalizeAgentRun(successorRunId, terminal, { db, reason: "before prompt" })).finalized).toBe(true);
      }
      const reason = stop.endsWith("-before-confirm") ? "session_ended" :
        stop === "fail-after-bind" ? "launch_failed" : "launch_cancelled";
      const [settled] = await db.select().from(schema.hitlRequests)
        .where(eq(schema.hitlRequests.id, hitlRequestId));
      expect(settled).toMatchObject({
        response: { target: "production" }, continuationOutcome: "refused",
        continuationReason: reason, successorRunId,
      });
      expect(await read()).toMatchObject({
        state: "accepted", continuation: "refused", reason, nextAction: "none",
      });
    } finally {
      await ctx.cleanup();
    }
  });

  it("keeps a parked primary answerable after an auxiliary agent answers on the same task", async () => {
    const ctx = await seedParkedAssignedPrimaryQuestion({
      requestedDisposition: "record_only", helperQuestion: "Which helper environment?",
    });
    const actor = {
      kind: "user" as const,
      userId: ctx.launchFix.userId,
      label: "Admin",
      preauthorizedProjectId: ctx.seeded.projectId,
    };

    try {
      const { helper } = ctx;
      if (!helper) throw new Error("Missing helper question");
      const response = { target: "staging" };

      expect((await respondToHitl({
        runId: helper.sourceRunId,
        hitlRequestId: helper.hitlRequestId,
        body: { response },
      }, actor, { db, executionHosts: ctx.hosts })).status).toBe(200);
      expect((await respondToHitl({
        runId: ctx.seeded.runId,
        hitlRequestId: ctx.question.hitlRequestId,
        body: { response, chosenDisposition: "record_only" },
      }, actor, { db, executionHosts: ctx.hosts })).status).toBe(200);
    } finally {
      await ctx.cleanup();
    }
  });

  async function requestPrimaryPermission(ctx: Awaited<ReturnType<typeof seedLiveAssignedSession>>) {
    const { runId } = ctx.seeded;
    const owner = await ctx.hosts.forRun(runId);

    await db.update(schema.runSessions).set({ executionAssignmentId: ctx.assignmentId })
      .where(eq(schema.runSessions.runId, runId));
    expect(await recordOwnedAgentPermission(db, owner, {
      type: "session.permission_request", requestId: randomUUID(),
      sessionId: ctx.sessionId, monotonicId: 1, toolCall: { name: "Bash" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    })).toBe(true);

    return owner;
  }

  async function reachBudgetLimit(runId: string): Promise<void> {
    const [metered] = await db.update(schema.runs).set({
      nextExecutionEventSequence: sql`${schema.runs.nextExecutionEventSequence} + 1`,
      executionPolicy: {
        preset: "supervised",
        overrides: { budget: { run: { maxTokens: 500 } }, onBudgetBreach: "terminate_restorable" },
      },
    }).where(eq(schema.runs.id, runId)).returning();
    await db.insert(schema.executionEvents).values({
      id: randomUUID(), source: "manager", sourceKey: `budget:${runId}`, runId,
      eventType: "usage.recorded", payloadSchema: "maister.usage.recorded.v1",
      payload: {
        sessionName: "default", model: "claude-sonnet-4-6", inputTokens: 500, outputTokens: 0,
        cacheReadInputTokens: 0, cacheCreationInputTokens: 0, resumed: false,
      },
      occurredAt: new Date(), receivedAt: new Date(), runSequence: metered.nextExecutionEventSequence - 1n,
      ingestDisposition: "accepted",
    });
  }

  it.each([
    ["none", "permission"], ["repo_read", "permission"], ["worktree", "permission"],
    ["none", "budget_breach"], ["repo_read", "budget_breach"], ["worktree", "budget_breach"],
    ["none", "hook_trip"], ["repo_read", "hook_trip"],
  ] as const)("shows a primary %s agent's %s decision in both Portfolio and Inbox", async (workspace, kind) => {
    const ctx = await seedLiveAssignedSession({ workspace });
    const { runId, projectId } = ctx.seeded;
    const { userId } = ctx.launchFix;

    try {
      if (kind === "permission") {
        await requestPrimaryPermission(ctx);
      } else if (kind === "budget_breach") {
        await reachBudgetLimit(runId);
        expect((await runSweepTick({ db, executionHosts: ctx.hosts })).budgetActedCount).toBe(1);
      } else {
        const owner = await ctx.hosts.forRun(runId);
        const result = await escalateHookTrip({
          db, runId, stepId: "agent", runKind: "agent", rule: "repetition",
          client: owner, supervisorSessionId: ctx.sessionId,
        });

        expect(result.escalated).toBe(true);
      }
      expect((await getHitlInbox(projectId, { db, viewerUserId: userId })).count).toBe(1);
      expect(await portfolioProject(userId, projectId)).toMatchObject({ pendingHitlCount: 1, need: { runId } });
    } finally {
      await ctx.cleanup();
    }
  });

  it("retains an unavailable permission checkpoint while the same sweep expires an unrelated answered Run", async () => {
    const ctx = await seedLiveAssignedSession({});
    const { runId } = ctx.seeded;
    const checkout = ctx.workspace!.worktreePath;

    try {
      const expiring = await seedParkedAssignedPrimaryQuestion({ requestedDisposition: "new_attempt", reuse: ctx });
      const { seeded, question } = expiring;

      await respondToHitl({ runId: seeded.runId, hitlRequestId: question.hitlRequestId, body: {
        response: { target: "production" }, chosenDisposition: "new_attempt",
      } }, { kind: "user", userId: ctx.launchFix.userId, label: "Admin", preauthorizedProjectId: seeded.projectId },
      { db, executionHosts: ctx.hosts });
      await db.update(schema.runs).set({ checkpointAt: new Date(0) }).where(eq(schema.runs.id, seeded.runId));
      const owner = await requestPrimaryPermission(ctx);

      await owner.checkpoint(ctx.sessionId);
      await db.update(schema.runs).set({ keepaliveUntil: new Date(0) }).where(eq(schema.runs.id, runId));
      await rename(checkout, checkout + ".offline");
      const sweep = () => runSweepTick({ db, executionHosts: ctx.hosts });

      expect(await sweep()).toMatchObject({ idledCount: 0, abandonedCount: 1 });
      const read = await assignedAnswerReader(ctx.launchFix.userId, seeded.runId, question.hitlRequestId);

      expect(await read()).toMatchObject({ state: "accepted", continuation: "refused", nextAction: "none" });
      const [assignment] = await db.select().from(schema.executionAssignments)
        .where(eq(schema.executionAssignments.id, ctx.assignmentId));

      expect(assignment.state).toBe("active");
      await rename(checkout + ".offline", checkout);
      expect(await sweep()).toMatchObject({ idledCount: 1, abandonedCount: 0 });
      expect(fake.callsOf("checkpointSession")
        .filter((call) => call.envelope?.fence.runId === runId)).toHaveLength(1);
    } finally {
      await ctx.cleanup();
    }
  });

  async function seedUnmeteredPage(ctx: Awaited<ReturnType<typeof seedLiveAssignedSession>>, size = 50) {
    const { projectId, runnerId, userId } = ctx.launchFix;
    const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, projectId));
    const blocked = Array.from({ length: size }, (_, index) => ({
      runId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      taskId: randomUUID(), number: 20000 + index, assignmentId: randomUUID(),
      sessionId: randomUUID(), hostSessionId: randomUUID(),
    }));
    for (const { runId, taskId, number } of blocked) {
      await insertAssignedTask(db, {
        id: taskId, projectId, number, title: "Blocked checkout", prompt: "Review",
        status: "InFlight", assignedAgentLinkId: ctx.linkId,
        targetRevision: 1, targetSource: "explicit", revision: 1,
      });
      await insertDirectPrimaryAgentRun(testDatabase.pool, {
        status: "Running", projectId, slug: project.slug, taskId, taskNumber: number, runId,
        targetRevision: 1, linkId: ctx.linkId, agentId: ctx.agentId, runnerId, userId,
        workspace: "worktree", contract: buildAgentTaskContract(), contractSha256: AGENT_TASK_CONTRACT_SHA256,
        deliveryPolicySnapshot: {
          strategy: "merge", push: "never", trigger: "manual",
          targetBranch: "main", deliveryObligation: "code_delivery",
        },
      });
    }

    return blocked;
  }

  it.each(["missing checkout", "unavailable expiry owner"] as const)(
    "advances past a full page of stalled permission sessions (%s) and retains every earlier owner", async (cause) => {
    const ctx = await seedLiveAssignedSession({});
    const owner = await requestPrimaryPermission(ctx);

    try {
      if (cause === "missing checkout") await owner.checkpoint(ctx.sessionId);
      else await db.update(schema.runs).set({ keepaliveUntil: new Date(1) }).where(eq(schema.runs.id, ctx.seeded.runId));
      const blocked = await seedUnmeteredPage(ctx);

      await db.transaction(async (tx) => {
        await declareStageDPlacementWriter(tx);
        for (const { runId, assignmentId, sessionId, hostSessionId } of blocked) {
          await tx.insert(schema.executionAssignments).values({
            id: assignmentId, runId, executionHostId: ctx.hostId, epoch: 1, state: "active", placementReason: "resume",
          });
          await tx.update(schema.runs).set({
            status: "NeedsInput", executionAssignmentId: assignmentId,
            ...(cause === "unavailable expiry owner" && {
              keepaliveUntil: new Date(0),
              budgetState: { pauseCheckpoint: {
                permissionExpiry: true, promptCommandId: randomUUID(), checkpointCommandId: randomUUID(),
              } },
            }),
          })
            .where(eq(schema.runs.id, runId));
          await tx.insert(schema.runSessions).values({
            id: sessionId, runId, sessionName: "default", executionAssignmentId: assignmentId, hostSessionId, acpSessionId: randomUUID(),
          });
          await tx.insert(schema.runSessionIncarnations).values({
            id: randomUUID(), runSessionId: sessionId, runId, executionAssignmentId: assignmentId,
            executionHostId: ctx.hostId, assignmentEpoch: 1, hostSessionId,
            state: cause === "missing checkout" ? "checkpointed" : "active", origin: "native",
          });
          await tx.insert(schema.hitlRequests).values({
            id: randomUUID(), runId, stepId: "agent", kind: "permission", prompt: "Approve?",
            schema: { agentPrompt: { assignmentId, commandId: randomUUID() } },
          });
        }
      });

      const hosts = ctx.hosts;
      const forRun = hosts.forRun.bind(hosts);
      const calls = vi.spyOn(hosts, "forRun").mockImplementation(async (runId) => {
        if (blocked.some((entry) => entry.runId === runId))
          throw new MaisterError("EXECUTOR_UNAVAILABLE", "Host offline");
        return forRun(runId);
      });
      const sweep = () => runSweepTick({ db, executionHosts: hosts });
      try {
        expect((await sweep()).idledCount).toBe(0);
        expect((await sweep()).idledCount).toBe(1);
        expect((await sweep()).idledCount).toBe(0);
      } finally {
        calls.mockRestore();
      }
      const [healthy] = await db.select().from(schema.runs).where(eq(schema.runs.id, ctx.seeded.runId));
      expect(healthy.status).toBe("NeedsInputIdle");
      const retained = await db.select({ id: schema.runs.id }).from(schema.runs)
        .innerJoin(schema.executionAssignments, eq(schema.executionAssignments.id, schema.runs.executionAssignmentId))
        .where(and(eq(schema.runs.status, "NeedsInput"), eq(schema.executionAssignments.state, "active")));
      expect(retained.map(({ id }) => id).sort()).toEqual(blocked.map(({ runId }) => runId));
      expect(fake.callsOf("checkpointSession")).toHaveLength(1);
    } finally {
      await ctx.cleanup();
    }
  });

  it("resumes an idle primary permission against its parked worktree and refuses a same-commit branch switch", async () => {
    const ctx = await seedLiveAssignedSession({});
    const { runId, acpSessionId } = ctx.seeded;

    try {
      const owner = await requestPrimaryPermission(ctx);

      await owner.checkpoint(ctx.sessionId);
      expect(await markCheckpointed(runId, { db })).toEqual({ ok: true });
      await settlePausedPrompt(ctx);
      const checkPending = async (count: number) => {
        const { projectId } = ctx.seeded;
        const { userId } = ctx.launchFix;
        const inbox = await getHitlInbox(projectId, { db, viewerUserId: userId });
        const card = await portfolioProject(userId, projectId);

        const global = await getCrossProjectHitlInbox(userId, "admin", { projectIds: [projectId] }, db);

        expect(global.count).toBe(count);
        expect(inbox.count).toBe(count);
        expect(card?.pendingHitlCount).toBe(count);
      };

      await checkPending(1);
      const [pause] = await db.update(schema.hitlRequests)
        .set({ response: { optionId: "allow" } })
        .where(and(eq(schema.hitlRequests.runId, runId), eq(schema.hitlRequests.kind, "permission")))
        .returning();

      expect(pause.schema).toHaveProperty("parkedWorkspaceSnapshot.headSha", ctx.workspace?.baseCommit);
      const claim = await claimAgentResumeSlot(db, runId, ctx.hosts);

      if (claim.outcome !== "claimed" || !claim.assignmentId) throw new Error("permission resume not claimed");
      await checkPending(1);
      const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));
      const verify = () => verifyAssignedPrimaryResumePreconditions(db, {
        run: { ...run, acpSessionId, runnerSnapshot: testRunnerSnapshot("claude-code", "claude") },
        assignmentId: claim.assignmentId!, addressedWorkspace: undefined,
      });

      await expect(verify()).resolves.toMatchObject({ verifiedHeadSha: ctx.workspace?.baseCommit });
      for (const change of [["-c", "unexpected"], ["--detach"]]) {
        await git(ctx.workspace!.worktreePath!, "switch", ...change);
        await expect(verify()).rejects.toMatchObject({
          details: { reason: "resumed_worktree_commit_changed" },
        });
      }
      // A rejected pre-create check has not acknowledged the answer.
      await checkPending(1);
      await db.update(schema.hitlRequests).set({ respondedAt: new Date() })
        .where(eq(schema.hitlRequests.id, pause.id));
      await checkPending(0);
    } finally {
      await ctx.cleanup();
    }
  });

  it.each(["expired session", "fenced assignment"] as const)(
    "settles an acknowledged permission expiry refusal without replay (%s)", async (refusal) => {
      const ctx = await seedLiveAssignedSession({});
      const { runId } = ctx.seeded;
      const sweep = () => runSweepTick({ db, executionHosts: ctx.hosts });

      try {
        await requestPrimaryPermission(ctx);
        await db.update(schema.runs).set({ keepaliveUntil: new Date(0) }).where(eq(schema.runs.id, runId));
        if (refusal === "expired session") fake.sessions.delete(ctx.sessionId);
        else fake.failOnce("checkpointSession", new MaisterError("CONFLICT", "Assignment fenced", {
          details: { reason: "assignment_fenced" },
        }));
        expect((await sweep()).idledCount).toBe(1);
        expect((await sweep()).idledCount).toBe(0);
        const [parked] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));
        const [assignment] = await db.select().from(schema.executionAssignments)
          .where(eq(schema.executionAssignments.id, ctx.assignmentId));

        expect(parked.status).toBe("NeedsInputIdle");
        expect(parked.budgetState?.pauseCheckpoint).toBeUndefined();
        expect(assignment.state).toBe("released");
        expect(fake.callsOf("checkpointSession").filter((call) => call.envelope?.fence.runId === runId))
          .toHaveLength(1);
      } finally {
        await ctx.cleanup();
      }
    },
  );

  it("redrives the retained permission expiry checkpoint once after a lost lease", async () => {
    const ctx = await seedLiveAssignedSession({ dirtyWorktree: true });
    const { runId } = ctx.seeded;
    const sweep = () => runSweepTick({ db, executionHosts: ctx.hosts });
    const read = async () => (await db.select().from(schema.runs).where(eq(schema.runs.id, runId)))[0];

    try {
      await requestPrimaryPermission(ctx);
      await db.update(schema.runs).set({ keepaliveUntil: new Date(0) }).where(eq(schema.runs.id, runId));
      fake.failOnce("checkpointSession", new MaisterError("EXECUTOR_UNAVAILABLE", "Lease lost", {
        details: { reason: "execution_host_lease_unavailable", transport: "not_sent" },
      }));
      expect((await sweep()).idledCount).toBe(0);
      const pending = await read();
      const owner = pending.budgetState?.pauseCheckpoint;

      expect(pending.status).toBe("NeedsInput");
      expect(owner).toMatchObject({ promptCommandId: ctx.commandId, permissionExpiry: true });
      expect((await sweep()).idledCount).toBe(1);
      const parked = await read();

      expect(parked.status).toBe("NeedsInputIdle");
      expect(parked.budgetState?.pauseCheckpoint).toBeUndefined();
      expect(fake.callsOf("checkpointSession")
        .filter((call) => call.envelope?.fence.runId === runId).map((call) => call.envelope?.command.id))
        .toEqual([owner?.checkpointCommandId, owner?.checkpointCommandId]);
      const [question] = await db.select().from(schema.hitlRequests).where(eq(schema.hitlRequests.runId, runId));

      expect(question).toMatchObject({ kind: "permission", supersededAt: null, respondedAt: null });
      expect(question.schema).toHaveProperty("parkedWorkspaceSnapshot.statusDigest");
    } finally {
      await ctx.cleanup();
    }
  });

  it.each(["permission first", "hook first", "permission worker lost"] as const)(
    "shares one checkpoint between permission expiry and guardrail halt (%s)", async (order) => {
      const ctx = await seedLiveAssignedSession({ dirtyWorktree: true });
      const { runId } = ctx.seeded;

      try {
        const owner = await requestPrimaryPermission(ctx);
        const halt = () => escalateHookTrip({
          db, runId, stepId: "agent", runKind: "agent", rule: "repetition",
          toolCall: { title: "Edit\nREADME.md", rawInput: "private tool input" },
          client: owner, supervisorSessionId: ctx.sessionId,
        });
        const sweep = () => runSweepTick({ db, executionHosts: ctx.hosts });

        await db.update(schema.runs).set({ keepaliveUntil: new Date(0) }).where(eq(schema.runs.id, runId));
        if (order === "permission worker lost") {
          fake.failOnce("checkpointSession", new MaisterError("EXECUTOR_UNAVAILABLE", "Lease lost", {
            details: { reason: "execution_host_lease_unavailable", transport: "not_sent" },
          }));
          await sweep();
          await halt();
          await sweep();
        } else {
          let entered = false;
          const stop = fake.onCall("checkpointSession", async () => {
            stop();
            entered = true;
            if (order === "permission first") await halt();
            else await sweep();
          });

          try {
            if (order === "permission first") await sweep();
            else await halt();
          } finally {
            stop();
          }
          expect(entered).toBe(true);
        }
        const commands = fake.callsOf("checkpointSession")
          .filter((call) => call.envelope?.fence.runId === runId).map((call) => call.envelope?.command.id);

        expect(new Set(commands).size).toBe(1);
        const pauses = await db.select().from(schema.hitlRequests).where(eq(schema.hitlRequests.runId, runId));
        const hook = pauses.find((row) => row.kind === "hook_trip");

        expect(hook).toMatchObject({ respondedAt: null, supersededAt: null });
        expect(hook?.prompt).toContain("(last tool: Edit README.md)");
        expect(hook?.schema).toHaveProperty("toolCall", { title: "Edit README.md" });
        expect(pauses.find((row) => row.kind === "permission")?.supersededByHitlRequestId).toBe(hook?.id);
      } finally {
        await ctx.cleanup();
      }
    },
  );

  it.each(["running", "permission", "issued", "lease lost", "failed unsent", "uncertain", "legacy overlap", "ask first"])("recovers the exact budget checkpoint after writable capture fails without stopping a second session (%s)", async (race) => {
    const ctx = await seedLiveAssignedSession({ dirtyWorktree: true });
    const { runId, projectId } = ctx.seeded;
    const checkout = ctx.workspace!.worktreePath;
    const sweep = () => runSweepTick({ db, executionHosts: ctx.hosts });
    const checkpoints = () => fake.callsOf("checkpointSession")
      .filter((call) => call.envelope?.fence.runId === runId);

    try {
      await reachBudgetLimit(runId);
      const ask = () => createOrActivateAgentQuestion({
        ...input(ctx.seeded), continuationVersion: 1, requestKey: "budget-race", continuationDisposition: "resume",
      }, { db, executionHosts: ctx.hosts });
      const persistAsk = async () => {
        fake.failOnce("listSessions", new MaisterError("EXECUTOR_UNAVAILABLE", "Inventory unavailable"));
        await expect(ask()).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });
      };

      if (race === "ask first") {
        // The watchdog already selected Running. Persist a question before
        // it claims that prompt, leaving the same session live.
        const stop = fake.onCall("listSessionsForRun", async () => {
          stop();
          await persistAsk();
        });

        try {
          expect((await sweep()).budgetActedCount).toBe(0);
        } finally {
          stop();
        }
        const [pending] = await db.select().from(schema.hitlRequests).where(eq(schema.hitlRequests.runId, runId));

        expect(pending).toMatchObject({ kind: "agent_question", activationState: "pending_termination" });
        expect(checkpoints()).toHaveLength(0);
        const [waiting] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));

        expect(waiting.budgetState?.pauseCheckpoint).toBeUndefined();
        expect(await ask()).toMatchObject({ hitlRequestId: pending.id, activationState: "active" });
        expect(checkpoints()).toHaveLength(1);
        return;
      }
      const failedAttempts = race === "lease lost" ? 1 : race === "uncertain" ? 3 : 0;
      if (failedAttempts) {
        for (let attempt = 0; attempt < failedAttempts; attempt++)
          fake.failOnce("checkpointSession", new MaisterError("EXECUTOR_UNAVAILABLE", "Delivery interrupted", {
            details: race === "uncertain" ? { transport: "unknown_outcome" }
              : { reason: "execution_host_lease_unavailable", transport: "not_sent" },
          }));
        expect((await sweep()).budgetActedCount).toBe(0);
        const [deferred] = await db.select().from(schema.executionCommands)
          .where(eq(schema.executionCommands.id, checkpoints()[0].envelope!.command.id));

        if (race === "uncertain") {
          expect(deferred.state).toBe("delivering");
          expect(deferred.transportState).not.toBe("not_sent");
        } else expect(deferred).toMatchObject({ state: "queued", transportState: "not_sent" });
        expect(fake.sessions.get(ctx.sessionId)?.status).toBe("live");
        await expect(ask()).rejects.toMatchObject({ code: "CONFLICT", details: { reason: "budget_checkpoint_pending" } });
        expect(checkpoints()).toHaveLength(failedAttempts);
        await requestPrimaryPermission(ctx);
      }
      await rename(checkout, checkout + ".offline");
      // A worker can also stop after its transaction commits but before
      // sending the command. Only that command may be delivered on retry.
      if (race === "issued" || race === "failed unsent" || race === "legacy overlap") {
        if (race === "legacy overlap") await persistAsk();
        const client = race === "legacy overlap"
          ? await ctx.hosts.forRun(runId, { teardown: true })
          : await requestPrimaryPermission(ctx);
        const issued = await db.transaction(async (tx) => {
          const command = await client.prepareQuestionCheckpoint(tx, ctx.sessionId, null);

          await tx.update(schema.runs).set({
            budgetState: {
              pauseCheckpoint: {
                checkpointCommandId: command.commandId,
                promptCommandId: ctx.commandId,
                decision: {
                  mode: "restorable",
                  verdict: { meter: "tokens", scope: "run", rung: "escalate", current: 500, limit: 500 },
                },
              },
            },
          }).where(eq(schema.runs.id, runId));

          return command.commandId;
        });

        if (race === "legacy overlap") {
          expect(await recoverPendingAgentQuestions({ db, executionHosts: ctx.hosts, sessions: [] })).toBe(0);
          expect(checkpoints()).toHaveLength(0);
        }
        if (race === "failed unsent") {
          // Older workers terminalized even a definitive pre-send lease loss.
          expect((await claimDelivering(db, issued, 0)).changed).toBe(true);
          expect((await markFailed(db, issued, 1, {
            code: "EXECUTOR_UNAVAILABLE",
            details: { reason: "execution_host_lease_unavailable", transport: "not_sent" },
          }, { transportState: "not_sent" })).changed).toBe(true);
        }
        expect((await sweep()).budgetActedCount).toBe(0);
        const delivered = checkpoints().map((call) => call.envelope?.command.id);
        if (race !== "failed unsent") expect(delivered).toEqual([issued]);
        else {
          expect(delivered).toEqual([expect.any(String)]);
          expect(delivered[0]).not.toBe(issued);
        }
      }
      const remove = fake.onCall("checkpointSession", async ({ envelope }) => {
        if (race === "permission" && envelope?.fence.runId === runId) await requestPrimaryPermission(ctx);
      });

      try {
        expect((await sweep()).budgetActedCount).toBe(0);
      } finally {
        remove();
      }
      const attempts = failedAttempts + 1;
      expect(checkpoints()).toHaveLength(attempts);
      expect(new Set(checkpoints().map((op) => op.envelope?.command.id)).size).toBe(1);
      const [parked] = await db.select().from(schema.runSessionIncarnations)
        .where(eq(schema.runSessionIncarnations.id, ctx.incarnationId));
      expect(parked.state).toBe("checkpointed");
      const [source] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));

      expect(source.status).toBe(race === "running" ? "Running" : "NeedsInput");
      if (race === "permission") {
        const [permission] = await db.select().from(schema.hitlRequests)
          .where(and(eq(schema.hitlRequests.runId, runId), eq(schema.hitlRequests.kind, "permission")));
        const read = await assignedAnswerReader(ctx.launchFix.userId, runId, permission.id);

        expect(await read()).toEqual({ state: "pending_termination", nextAction: "wait", retryAllowed: false });
        expect(await portfolioProject(ctx.launchFix.userId, projectId)).toMatchObject({
          pendingHitlCount: 0, need: null,
        });
        expect(await getHitlRequestsForRun(runId, projectId, {
          db, viewerUserId: ctx.launchFix.userId,
        })).toHaveLength(0);
        await expect(respondToHitl({
          runId, hitlRequestId: permission.id, body: { optionId: "allow" },
        }, {
          kind: "user", userId: ctx.launchFix.userId, label: "Admin", preauthorizedProjectId: projectId,
        }, { db, executionHosts: ctx.hosts })).rejects.toMatchObject({
          code: "CONFLICT", details: { reason: "not_awaiting_input" },
        });
        const [untouched] = await db.select().from(schema.hitlRequests)
          .where(eq(schema.hitlRequests.id, permission.id));

        expect(untouched.response).toBeNull();
        // The obligation must survive even when a subsequent meter read
        // would no longer select this Run.
        await db.update(schema.runs).set({
          budgetState: sql`jsonb_set(${schema.runs.budgetState}, '{ceilingOverride}', '{"run":{"maxTokens":9999}}'::jsonb)`,
        }).where(eq(schema.runs.id, runId));
      }
      await settlePausedPrompt(ctx);
      await rename(checkout + ".offline", checkout);
      let recovered = 0;
      const older = race === "permission" ? await seedUnmeteredPage(ctx) : [];

      if (race === "permission") {
        await db.update(schema.runs).set({ startedAt: new Date(0) })
          .where(inArray(schema.runs.id, older.map((row) => row.runId)));
        recovered += (await sweep()).budgetActedCount;
      }
      recovered += (await sweep()).budgetActedCount;
      expect(recovered).toBe(1);
      expect((await sweep()).budgetActedCount).toBe(0);
      if (older.length) {
        const active = await db.select({ id: schema.runs.id }).from(schema.runs).where(and(
          inArray(schema.runs.id, older.map((row) => row.runId)),
          eq(schema.runs.status, "Running"),
        ));

        expect(active).toHaveLength(50);
      }
      expect(checkpoints()).toHaveLength(attempts);
      const successful = await db.select({ id: schema.executionCommands.id }).from(schema.executionCommands)
        .where(and(
          eq(schema.executionCommands.runId, runId),
          eq(schema.executionCommands.kind, "session.checkpoint"),
          eq(schema.executionCommands.state, "succeeded"),
        ));
      expect(successful).toEqual([{ id: checkpoints()[0].envelope!.command.id }]);
      const questions = await db.select().from(schema.hitlRequests)
        .where(eq(schema.hitlRequests.runId, runId));
      const pauses = questions.filter((row) => row.kind === "budget_breach");

      expect(pauses).toMatchObject([{
        kind: "budget_breach", respondedAt: null,
        schema: {
          supervisorSessionId: ctx.sessionId,
          agentPrompt: { commandId: ctx.commandId, assignmentId: ctx.assignmentId, incarnationId: ctx.incarnationId },
          parkedWorkspaceSnapshot: { headSha: ctx.workspace!.baseCommit },
        },
      }]);
      expect(questions.filter((row) => row.kind === "permission")).toMatchObject(
        race === "running" || race === "legacy overlap" ? [] : [{ supersededByHitlRequestId: pauses[0].id, respondedAt: null }],
      );
      if (race === "legacy overlap") {
        const [question] = questions.filter((row) => row.kind === "agent_question");
        expect(question).toMatchObject({ supersededByHitlRequestId: pauses[0].id, respondedAt: null });
        const [clarification] = await db.select().from(schema.taskClarifications)
          .where(eq(schema.taskClarifications.sourceHitlRequestId, question.id));

        expect(clarification).toMatchObject({ status: "superseded", supersededByHitlRequestId: pauses[0].id });
      }
      expect(await getHitlRequestsForRun(runId, projectId, { db, viewerUserId: ctx.launchFix.userId })).toHaveLength(1);
    } finally {
      await ctx.cleanup();
    }
  });

  it.each([
    "ordinary", "budget first", "hook first", "hook deferred", "budget in flight",
    "legacy overlap", "legacy resumed", "legacy idle", "legacy running",
  ])(
    "validates the owned guardrail checkpoint on writable hook-trip resume without an agent question (%s)", async (race) => {
    const ctx = await seedLiveAssignedSession({ dirtyWorktree: true });
    const { runId, acpSessionId } = ctx.seeded;
    const sweep = () => runSweepTick({ db, executionHosts: ctx.hosts });
    const checkpoints = () => fake.callsOf("checkpointSession")
      .filter((call) => call.envelope?.fence.runId === runId);
    const readBudget = async () => (await db.select().from(schema.runs).where(eq(schema.runs.id, runId)))[0].budgetState;

    try {
      const owner = await ctx.hosts.forRun(runId);
      let staleOwner: typeof schema.runs.$inferSelect["budgetState"] = null;
      const diagnostics = {
        threshold: 150, countedOperations: 161, turnsSinceProgress: 150, progressResets: 11,
        pendingOperations: 0, ignoredUpdates: 28, progressMode: "investigation" as const,
        stopReason: "no_progress" as const,
        recentOperations: [{
          toolCallId: "call-161", kind: "execute", status: "completed",
          progress: false, reason: "repeated_evidence",
        }],
      };
      const halt = () => escalateHookTrip({
        db, runId, stepId: "agent", runKind: "agent", rule: "no_progress", diagnostics,
        client: owner, supervisorSessionId: ctx.sessionId,
      });

      if (race !== "ordinary") await reachBudgetLimit(runId);
      if (race === "budget in flight") {
        const stop = fake.onCall("checkpointSession", async () => {
          stop();
          expect((await halt()).escalated).toBe(false);
        });

        expect((await sweep()).budgetActedCount).toBe(0);
        await sweep();
      } else if (race === "ordinary" || race === "hook first") {
        if (race === "hook first") {
          const stop = fake.onCall("checkpointSession", async () => {
            stop();
            expect((await sweep()).budgetActedCount).toBe(0);
          });
        }
        expect((await halt()).escalated).toBe(true);
      } else {
        fake.failOnce("checkpointSession", new MaisterError("EXECUTOR_UNAVAILABLE", "Lease lost", {
          details: { reason: "execution_host_lease_unavailable", transport: "not_sent" },
        }));
        if (race === "hook deferred") expect((await halt()).escalated).toBe(false);
        else expect((await sweep()).budgetActedCount).toBe(0);
        const prior = await readBudget();

        expect(prior?.pauseCheckpoint?.checkpointCommandId).toBe(checkpoints()[0].envelope?.command.id);
        if (race === "budget first" || race === "hook deferred") {
          if (race === "budget first") await halt();
          await sweep();
        } else {
          // Reconstruct the overlap from before guardrails joined the checkpoint claim.
          await db.update(schema.runs).set({ budgetState: null }).where(eq(schema.runs.id, runId));
          expect((await halt()).escalated).toBe(true);
          if (race === "legacy idle") expect(await markCheckpointed(runId, { db })).toEqual({ ok: true });
          if (race === "legacy running") staleOwner = prior;
          else await db.update(schema.runs).set({ budgetState: prior }).where(eq(schema.runs.id, runId));
          if (race === "legacy overlap") await sweep();
        }
      }
      if (race !== "legacy resumed" && race !== "legacy idle")
        expect((await readBudget())?.pauseCheckpoint).toBeUndefined();
      expect(new Set(checkpoints().map((call) => call.envelope?.command.id)).size)
        .toBe(race.startsWith("legacy") ? 2 : 1);
      const { eventStreamId, nextHostSeq } = await settlePausedPrompt(ctx);
      for (const [n, type, payload] of [
        [2n, "session.command", { kind: "session.prompt", commandId: ctx.commandId, phase: "accepted" }],
        [1n, "session.hook_trip", { disposition: "halt", rule: "no_progress", diagnostics }],
      ] as const) {
        const id = randomUUID();
        const json = JSON.stringify(payload);
        await db.insert(schema.executionEvents).values({
          id, source: "host", sourceKey: `host:${id}`, runId,
          executionHostId: ctx.hostId, executionAssignmentId: ctx.assignmentId,
          assignmentEpoch: ctx.boundAssignment.epoch, runSessionIncarnationId: ctx.incarnationId,
          hostBootId: fake.identity.bootId, hostSessionId: ctx.sessionId, eventStreamId,
          hostSequence: nextHostSeq - n, envelopeVersion: 1,
          eventType: type, payloadSchema: `maister.${type}.v1`, payload,
          payloadSha256: createHash("sha256").update(json).digest("hex"),
          payloadBytes: Buffer.byteLength(json), occurredAt: new Date(), ingestDisposition: "accepted",
        });
      }
      const [pause] = await db.update(schema.hitlRequests)
        .set({ respondedAt: new Date(), response: { optionId: "resume" } })
        .where(and(eq(schema.hitlRequests.runId, runId), eq(schema.hitlRequests.kind, "hook_trip")))
        .returning();
      expect(pause.schema).toHaveProperty("parkedWorkspaceSnapshot.statusDigest");
      expect(pause.schema).toMatchObject({ diagnostics });
      expect(projectQuestionForm(pause.kind, pause.schema)).not.toHaveProperty("parkedWorkspaceSnapshot");
      const claim = await claimAgentResumeSlot(db, runId, ctx.hosts);
      if (claim.outcome !== "claimed" || !claim.assignmentId) throw new Error("hook resume not claimed");
      const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));
      expect(run.budgetState?.pauseCheckpoint).toBeUndefined();
      if (race.startsWith("legacy") && race !== "legacy running") {
        const [superseded] = await db.select().from(schema.executionCommands)
          .where(eq(schema.executionCommands.id, checkpoints()[0].envelope!.command.id));

        expect(superseded).toMatchObject({ state: "fenced", transportState: "not_sent" });
      }
      const verify = () => verifyAssignedPrimaryResumePreconditions(db, {
        run: { ...run, acpSessionId, runnerSnapshot: testRunnerSnapshot("claude-code", "claude") },
        assignmentId: claim.assignmentId!, addressedWorkspace: undefined,
      });
      await expect(verify()).resolves.toMatchObject({ verifiedHeadSha: ctx.workspace?.baseCommit });
      if (race !== "ordinary") {
        const [turn] = await db.select().from(schema.agentTurns)
          .where(eq(schema.agentTurns.executionAssignmentId, claim.assignmentId));
        const { commandId, ref } = await issueResumePrompt(ctx, turn);
        const sessionId = `resume-${turn.id}`;
        fake.sessions.set(sessionId, {
          sessionId, runId, stepId: "agent", acpSessionId, executionWorkspaceId: "ws-source",
          assignmentEpoch: ref.assignmentEpoch, createdByCommandId: "resume", status: "live",
        });
        if (staleOwner) await db.update(schema.runs).set({ budgetState: staleOwner }).where(eq(schema.runs.id, runId));
        expect((await sweep()).budgetActedCount).toBe(1);
        const [budget] = await db.select().from(schema.hitlRequests)
          .where(and(eq(schema.hitlRequests.runId, runId), eq(schema.hitlRequests.kind, "budget_breach")));

        expect(budget).toMatchObject({
          respondedAt: null, schema: { supervisorSessionId: sessionId, agentPrompt: { commandId, assignmentId: claim.assignmentId } },
        });
        return;
      }
      await writeFile(path.join(ctx.workspace!.worktreePath!, "uncommitted.txt"), "changed");
      await expect(verify()).rejects.toMatchObject({
        details: { reason: "resumed_worktree_dirty_bytes_changed" },
      });
    } finally {
      await ctx.cleanup();
    }
  });

  it("exposes and rearms a blocked primary settlement exactly once under the current observation", async () => {
    const ctx = await seedLiveAssignedSession({});
    const { runId } = ctx.seeded;
    try {
      await db.insert(schema.agentContinuationEpisodes).values({
        runId, logicalKey: `resume:${ctx.assignmentId}`, assignmentId: ctx.assignmentId,
        assignmentEpoch: ctx.boundAssignment.epoch, state: "attention",
        failure: {
          code: "EXECUTOR_UNAVAILABLE", reason: "operational_integrity_refused",
          blockedReason: "session_process_owner_unconfirmed",
        },
      });
      const read = () => loadPrimaryContinuationAttention(db, runId, {
        kind: "user", userId: ctx.launchFix.userId,
      });
      const attention = await read();
      expect(attention).toMatchObject({
        assignmentEpoch: ctx.boundAssignment.epoch,
        blockedReason: "session_process_owner_unconfirmed",
      });
      const retry = (origin: string) => recheckOperationalContinuationRoute(new NextRequest(
        `http://localhost/api/runs/${runId}/operational/continuation/retry`,
        { method: "POST", headers: { origin }, body: JSON.stringify({ observation: attention?.observation }) },
      ), runId);

      expect((await retry("http://cross-origin.invalid")).status).toBe(403);
      expect((await retry("http://localhost")).status).toBe(202);
      expect(await read()).toBeUndefined();
      expect((await retry("http://localhost")).status).toBe(409);
    } finally {
      await ctx.cleanup();
    }
  });

  it("re-parks a strict resume without adapter evidence and delivers the same answer when evidence returns", async () => {
    const checkedAt = new Date().toISOString();
    const smoke = { status: "ok" as const, checkedAt, reason: null, protocolVersion: 1 };
    const evidence = (status: "ok" | "error") => fake.setDiagnostics({
      kind: "ready",
      diagnostics: {
        status: "ready", version: "1", checkedAt, envRefs: [],
        adapters: (["claude", "codex"] as const).map((id) => ({
          id, binary: id, source: "path" as const, path: `/usr/bin/${id}`,
          available: true, version: "0.75.1", error: null,
          smoke: {
            ...smoke, readOnlySession: { ...smoke, probeVersion: 1, staleReason: null },
            capabilityEnforcement: { ...smoke, status },
          },
        })),
      },
    });

    evidence("ok");
    const ctx = await seedParkedAssignedPrimaryQuestion({
      requestedDisposition: "resume", strictTools: true, dirtyWorktree: true,
    });
    const { runId, projectId } = ctx.seeded;
    const { hitlRequestId } = ctx.question;
    const { userId } = ctx.launchFix;
    const claim = async () => {
      const slot = await claimAgentResumeSlot(db, runId, ctx.hosts);
      if (slot.outcome !== "claimed" || !slot.assignmentId) throw new Error("resume not claimed");
      const [turn] = await db.select().from(schema.agentTurns)
        .where(eq(schema.agentTurns.executionAssignmentId, slot.assignmentId));

      return { db, executionHosts: ctx.hosts, assignmentId: slot.assignmentId, agentTurnId: turn.id };
    };
    const readQuestion = async () => (await db.select().from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, hitlRequestId)))[0];
    const controller = new AbortController();
    try {
      await respondToHitl({
        runId, hitlRequestId, body: { response: { target: "production" }, chosenDisposition: "resume" },
      }, { kind: "user", userId, label: "Admin", preauthorizedProjectId: projectId }, { db, executionHosts: ctx.hosts });
      const first = await claim();
      evidence("error");
      await startAgentSession(runId, first);
      const [parked] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));

      expect(parked.status).toBe("NeedsInputIdle");
      expect(await readQuestion()).toMatchObject({
        continuationOutcome: "refused", continuationReason: "resumed_capability_evidence_unavailable",
        response: { target: "production" },
      });
      expect(await db.select().from(schema.executionCommands).where(and(
        eq(schema.executionCommands.executionAssignmentId, first.assignmentId),
        inArray(schema.executionCommands.kind, ["session.create", "session.prompt"]),
      ))).toEqual([]);
      evidence("ok");
      await resumePausedAssignedQuestion(db, { runId, hitlRequestId, projectId, actorUserId: userId });
      const retry = await claim();
      expect(retry.assignmentId).not.toBe(first.assignmentId);
      fake.setStreamEvents(null);
      fake.setPromptBehavior(() => new Promise(() => {}));
      const driving = startAgentSession(runId, { ...retry, signal: controller.signal });

      try {
        await expect.poll(async () => (await readQuestion()).continuationOutcome, { timeout: 12_000 }).toBe("continued");
        const [turn] = await db.select().from(schema.agentTurns).where(eq(schema.agentTurns.id, retry.agentTurnId));
        expect(turn.prompt).toContain("production");
        expect(turn.prompt).toContain(hitlRequestId);
        expect(await readFile(path.join(ctx.workspace!.worktreePath, "uncommitted.txt"), "utf8")).toBe("dirty-work");
      } finally {
        controller.abort();
        await driving;
      }
    } finally {
      await ctx.cleanup();
    }
  });

  it("reclaims the same checkpoint after a pre-dispatch refusal without rewriting a bound successor", async () => {
    const ctx = await seedParkedAssignedPrimaryQuestion({
      requestedDisposition: "human_choice", withResumeGrants: true, dirtyWorktree: true,
    });
    const { runId, projectId } = ctx.seeded;
    const { hitlRequestId } = ctx.question;
    const operator = { projectId, runId, hitlRequestId, actorUserId: ctx.launchFix.userId };
    try {
      const { GET: list } = await import("@/app/api/v1/ext/runs/[runId]/hitl/route");
      const { GET: inbox } = await import("@/app/api/v1/ext/hitl/route");
      const { POST: respond } = await import("@/app/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/respond/route");
      const personal = await issueUserAccessToken({
        ownerUserId: operator.actorUserId, name: "Clarification reviewer",
        scopes: ["hitl:read", "hitl:inbox:read", "hitl:respond:human"],
      }, db);
      const headers = { authorization: `Bearer ${personal.secret}`, "content-type": "application/json" };
      const url = `http://localhost/api/v1/ext/runs/${runId}/hitl`;
      const listed = await list(new NextRequest(url, { headers }), { params: Promise.resolve({ runId }) });
      const overview = await inbox(new NextRequest("http://localhost/api/v1/ext/hitl", { headers }));
      const item = expect.objectContaining({
        hitlRequestId, assignedQuestionVersion: 1, requestedDisposition: "human_choice",
      });
      expect((await listed.json()).hitl).toContainEqual(item);
      expect((await overview.json()).items).toContainEqual(item);
      const forbiddenAttempt = await respond(new NextRequest(`${url}/${hitlRequestId}/respond`, {
        headers, method: "POST",
        body: JSON.stringify({ response: { target: "staging" }, chosenDisposition: "new_attempt" }),
      }), { params: Promise.resolve({ runId, hitlRequestId }) });
      expect(forbiddenAttempt.status).toBe(400);
      const answer = await respond(new NextRequest(`${url}/${hitlRequestId}/respond`, {
        headers, method: "POST",
        body: JSON.stringify({ response: { target: "staging" }, chosenDisposition: "record_only" }),
      }), { params: Promise.resolve({ runId, hitlRequestId }) });
      expect(answer.status).toBe(200);
      const setReviewEndpoint = (url: string) => db.update(schema.capabilityRecords)
        .set({ material: { transport: "http", url } })
        .where(and(
          eq(schema.capabilityRecords.projectId, projectId),
          eq(schema.capabilityRecords.capabilityRefId, "review"),
        ));
      const originalEndpoint = "https://example.test/review";
      const changedEndpoint = "https://example.test/changed";
      await setReviewEndpoint(changedEndpoint);
      await resumePausedAssignedQuestion(db, operator);
      expect(await claimAgentResumeSlot(db, runId, ctx.hosts)).toMatchObject({ outcome: "noop" });
      const [blocked] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));
      expect(blocked.projectAgentProfile?.packageMcpRefs).toContain("review");
      expect(blocked).toMatchObject({ status: "NeedsInputIdle", resumeRequestedAt: null });
      expect(await db.select().from(schema.executionAssignments).where(eq(schema.executionAssignments.runId, runId)))
        .toHaveLength(1);
      const [refusal] = await db.select().from(schema.hitlRequests).where(eq(schema.hitlRequests.id, hitlRequestId));
      expect(refusal).toMatchObject({
        continuationOutcome: "refused", continuationReason: "resumed_link_revoked",
        response: { target: "staging" },
      });
      await setReviewEndpoint(originalEndpoint);
      const claim = async () => {
        await resumePausedAssignedQuestion(db, operator);
        const slot = await claimAgentResumeSlot(db, runId, ctx.hosts);
        if (slot.outcome !== "claimed" || !slot.assignmentId) throw new Error("resume not claimed");
        const [turn] = await db.select().from(schema.agentTurns)
          .where(eq(schema.agentTurns.executionAssignmentId, slot.assignmentId));
        expect(turn.variant).toBe("resume");
        return { assignmentId: slot.assignmentId, turn };
      };
      const first = await claim();
      const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));
      const verify = (assignmentId: string) => verifyAssignedPrimaryResumePreconditions(db, {
        run: { ...run, acpSessionId: ctx.seeded.acpSessionId, runnerSnapshot: testRunnerSnapshot("claude-code", "claude") },
        assignmentId, addressedWorkspace: undefined,
      });
      await expect(verify(first.assignmentId)).resolves.toMatchObject({ verifiedHeadSha: ctx.workspace?.baseCommit });
      await db.delete(schema.agentProjectMcpAdditions).where(eq(schema.agentProjectMcpAdditions.linkId, ctx.linkId));
      await expect(verify(first.assignmentId)).rejects.toMatchObject({ details: { reason: "resumed_link_revoked" } });
      await db.insert(schema.agentProjectMcpAdditions).values({ linkId: ctx.linkId, refId: "design" });

      const pin = run.projectAgentProfile?.selectedSkillPins?.find((entry) => entry.slug === "review");
      const own = run.projectAgentProfile?.selectedSkillPins?.find((entry) => entry.slug === "implement");
      if (!pin || !own) throw new Error("Missing admitted skills");
      expect(own.packageInstallId).toBe(run.projectAgentProfile?.packageInstallId);
      const provider = eq(schema.packageInstalls.id, pin.packageInstallId);
      await db.update(schema.packageInstalls).set({ trustStatus: "untrusted" }).where(provider);
      await expect(verify(first.assignmentId)).rejects.toMatchObject({
        details: { reason: "resumed_link_revoked", grantReason: "selected_skill_untrusted" },
      });
      await db.update(schema.packageInstalls).set({ trustStatus: "trusted" }).where(provider);
      const [removed] = await db.delete(schema.projectPackageAttachments)
        .where(eq(schema.projectPackageAttachments.id, pin.attachmentId)).returning();
      await expect(verify(first.assignmentId)).rejects.toMatchObject({
        details: { reason: "resumed_link_revoked", grantReason: "selected_skill_pin_drift" },
      });
      await db.insert(schema.projectPackageAttachments).values(removed);
      const skillPath = path.join(ctx.tmpRoot, "tools", "skills", "review", "SKILL.md");
      await writeFile(skillPath, "# Changed\n");
      await expect(verify(first.assignmentId)).rejects.toMatchObject({
        details: { reason: "resumed_link_revoked", grantReason: "selected_skill_pin_drift" },
      });
      const expectRecoverableRefusal = async ({ assignmentId, turn }: Awaited<ReturnType<typeof claim>>) => {
        await startAgentSession(runId, { db, executionHosts: ctx.hosts, assignmentId, agentTurnId: turn.id });
        const [parked] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));
        expect(parked.status).toBe("NeedsInputIdle");
        expect(await db.select().from(schema.executionCommands).where(and(
          eq(schema.executionCommands.executionAssignmentId, assignmentId),
          inArray(schema.executionCommands.kind, ["session.create", "session.prompt"]),
        ))).toEqual([]);
        expect(await readFile(path.join(ctx.workspace!.worktreePath, "uncommitted.txt"), "utf8")).toBe("dirty-work");
        const [refused] = await db.select().from(schema.hitlRequests)
          .where(eq(schema.hitlRequests.id, hitlRequestId));
        expect(refused).toMatchObject({
          continuationOutcome: "refused", successorRunId: runId,
          chosenDisposition: "record_only", response: { target: "staging" },
        });
        expect(refused.response).not.toHaveProperty("_agentResume");
        expect(projectAssignedQuestionContinuationView({
          ...refused, runStatus: parked.status, adapter: "claude",
        })).toMatchObject({ blockerReason: "resumed_link_revoked", canResume: true });
        expect(await claimAgentResumeSlot(db, runId, ctx.hosts)).toMatchObject({ outcome: "noop" });
      };
      await expectRecoverableRefusal(first);
      await writeFile(skillPath, "# Review\n");
      const untrusted = await claim();
      const ownProvider = eq(schema.packageInstalls.id, own.packageInstallId);
      await db.update(schema.packageInstalls).set({ trustStatus: "untrusted" }).where(ownProvider);
      await expectRecoverableRefusal(untrusted);
      await db.update(schema.packageInstalls).set({ trustStatus: "trusted" }).where(ownProvider);
      const changed = await claim();
      const ownPath = path.join(ctx.tmpRoot, own.packageName, "skills", own.slug, "SKILL.md");
      await writeFile(ownPath, "# Changed\n");
      await expectRecoverableRefusal(changed);
      await writeFile(ownPath, "# Implement\n");
      const drifted = await claim();
      await setReviewEndpoint(changedEndpoint);
      await expect(verify(drifted.assignmentId)).rejects.toMatchObject({
        details: { reason: "resumed_link_revoked", grantReason: "agent_mcp_target_unavailable" },
      });
      await expectRecoverableRefusal(drifted);
      await setReviewEndpoint(originalEndpoint);

      // Move the same live target between the real workspace check and prompt materialization.
      const late = await claim();
      const preflight = resumeVerifier.verifyAssignedPrimaryResumePreconditions;
      const boundary = vi.spyOn(resumeVerifier, "verifyAssignedPrimaryResumePreconditions")
        .mockImplementationOnce(async (...args) => {
          const verified = await preflight(...args);
          await setReviewEndpoint(changedEndpoint);

          return verified;
        });
      try {
        await expectRecoverableRefusal(late);
        expect(boundary).toHaveBeenCalledOnce();
      } finally {
        boundary.mockRestore();
      }
      await setReviewEndpoint(originalEndpoint);
      const recovered = await claim();
      expect(recovered.assignmentId).not.toBe(first.assignmentId);
      await expect(verify(recovered.assignmentId)).resolves.toMatchObject({ verifiedHeadSha: ctx.workspace?.baseCommit });
      const client = await ctx.hosts.forRun(runId);
      const { commandId } = await issueResumePrompt(ctx, recovered.turn);
      const prompt = { runId, turnId: recovered.turn.id, variant: "resume", commandId };

      expect(await confirmAssignedQuestionPromptAccepted(db, prompt)).toBe(0);
      // Exercise refusal in an isolated transaction, then test admission of the same owned turn.
      const rollback = new Error("discard refusal fixture");

      await expect(db.transaction(async (tx) => {
        const refused = await markFailed(tx, commandId, 1, { code: "HOST_PRESSURE" }, {
          transportState: "acknowledged",
        });

        expect(refused.changed).toBe(true);
        expect(await confirmAssignedQuestionPromptAccepted(tx, prompt)).toBe(0);
        throw rollback;
      })).rejects.toBe(rollback);
      expect((await markAccepted(db, commandId, 1)).changed).toBe(true);
      expect(await confirmAssignedQuestionPromptAccepted(db, { ...prompt, turnId: first.turn.id })).toBe(0);
      expect(await confirmAssignedQuestionPromptAccepted(db, prompt)).toBe(1);
      await expect(assertAgentResumeTurn(db, recovered.turn, client.assignment)).resolves.toBeUndefined();
      await expect(resumePausedAssignedQuestion(db, operator)).rejects.toMatchObject({
        code: "CONFLICT", details: { reason: "checkpoint_already_consumed" },
      });
    } finally {
      await ctx.cleanup();
    }
  });

  it("IT-DAC-04 persists assigned question response, disposition, media, and audit before delivery, distinguishes answer vs new_attempt authority, suppresses clarification_answered double-summon, builds identical continuation prompt, keeps continued unset until confirmed prompt acceptance, and authorizes media for parked source and approved successor", async () => {
    vi.stubEnv("MAISTER_R3_TASK_FILE_QUESTIONS", "1");
    const ctx = await seedParkedAssignedPrimaryQuestion({
      requestedDisposition: "human_choice",
      continuationInstruction:
        "Use the uploaded specification and preserve existing migrations.",
      structuredAsk: mediaForm,
    });
    const ctxNewAttempt = await seedParkedAssignedPrimaryQuestion({
      requestedDisposition: "human_choice",
      continuationInstruction:
        "Start a clean successor attempt using the confirmed human specification.",
      structuredAsk: mediaForm,
      reuse: {
        launchFix: ctx.launchFix,
        agentId: ctx.agentId,
        linkId: ctx.linkId,
        hostId: ctx.hostId,
        hosts: ctx.hosts,
        principal: ctx.principal,
        tmpRoot: ctx.tmpRoot,
      },
    });

    try {
      const { launchFix, seeded, hosts, question } = ctx;
      const responderId = launchFix.userId;

      // 1. Media Consumer #1 + command-authority: responder upload succeeds on parked NeedsInputIdle assigned primary Run.
      const data = Buffer.from("assigned-primary-media-v2", "utf8");
      const sha256 = createHash("sha256").update(data).digest("hex");
      const uploadDecl = {
        name: "spec.txt",
        declaredMediaType: "text/plain",
        byteSize: data.length,
        sha256,
        intentKey: `upload-${randomUUID()}`,
        expectedDraftVersion: 0,
      };
      const owner = {
        runId: seeded.runId,
        requestId: question.hitlRequestId,
        fieldId: "correction",
        userId: responderId,
      };
      const reserved = await reserveStructuredAskUpload(db, owner, uploadDecl);
      expect(reserved.receipt).toMatchObject({ state: "reserved" });
      const sealed = await uploadStructuredAskMedia(
        db,
        owner,
        reserved.receipt.uploadId,
        new Request("https://fixture.local/upload", {
          method: "PUT",
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(data.length),
            "content-digest": objectDigest(sha256),
          },
          body: data,
        }),
        hosts,
      );
      expect(sealed.state).toBe("sealed");
      expect(sealed.attachmentId).toBeTruthy();

      const validResponse = {
        answers: { correction: { attachmentId: sealed.attachmentId! } },
      };

      // 2. Authority distinction: personal hitl:respond:human token CANNOT authorize new_attempt.
      const personalToken = await issueUserAccessToken(
        {
          ownerUserId: responderId,
          name: "Personal HITL responder",
          scopes: [
            "hitl:respond:human",
            "hitl:attachments:upload",
            "runs:media:read",
          ],
        },
        db,
      );
      await expect(
        respondToHitl(
          {
            runId: seeded.runId,
            hitlRequestId: question.hitlRequestId,
            body: {
              response: validResponse,
              chosenDisposition: "new_attempt",
            },
          },
          {
            kind: "user",
            userId: responderId,
            label: "Personal Responder",
            preauthorizedProjectId: seeded.projectId,
            personalTokenId: personalToken.tokenId,
          },
          { db, executionHosts: hosts },
        ),
      ).rejects.toMatchObject({
        code: "UNAUTHORIZED",
        details: { reason: "new_attempt_requires_session_launch_authority" },
      });

      // A viewer/reviewer lacking launchRun cannot authorize new_attempt even via session.
      const reviewerId = randomUUID();
      await db.insert(schema.users).values({
        id: reviewerId,
        email: `reviewer-${reviewerId.slice(0, 6)}@test.local`,
      });
      await db.insert(schema.projectMembers).values({
        projectId: seeded.projectId,
        userId: reviewerId,
        role: "viewer",
      });
      await expect(
        respondToHitl(
          {
            runId: seeded.runId,
            hitlRequestId: question.hitlRequestId,
            body: {
              response: validResponse,
              chosenDisposition: "new_attempt",
            },
          },
          {
            kind: "user",
            userId: reviewerId,
            label: "Viewer Without Launch",
            preauthorizedProjectId: seeded.projectId,
          },
          { db, executionHosts: hosts },
        ),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

      // Missing chosenDisposition when requestedDisposition === "human_choice" is rejected.
      await expect(
        respondToHitl(
          {
            runId: seeded.runId,
            hitlRequestId: question.hitlRequestId,
            body: { response: validResponse },
          },
          {
            kind: "user",
            userId: responderId,
            label: "Admin",
            preauthorizedProjectId: seeded.projectId,
          },
          { db, executionHosts: hosts },
        ),
      ).rejects.toMatchObject({ code: "NEEDS_INPUT" });

      // 3. Answering via personal hitl:respond:human with chosenDisposition="resume"
      //    persists response, chosenDisposition, media claim, and audit BEFORE delivery.
      let auditedStatus: number | null = null;
      const answerRes = await respondToHitl(
        {
          runId: seeded.runId,
          hitlRequestId: question.hitlRequestId,
          body: {
            response: validResponse,
            chosenDisposition: "resume",
          },
        },
        {
          kind: "user",
          userId: responderId,
          label: "Personal Responder",
          preauthorizedProjectId: seeded.projectId,
          personalTokenId: personalToken.tokenId,
        },
        {
          db,
          executionHosts: hosts,
          recordSuccessAudit: async (_tx, statusCode) => {
            auditedStatus = statusCode;
          },
        },
      );
      expect(answerRes.status).toBe(202);
      expect(auditedStatus).toBe(202);

      const [answeredRow] = await db
        .select()
        .from(schema.hitlRequests)
        .where(eq(schema.hitlRequests.id, question.hitlRequestId));
      expect(answeredRow).toMatchObject({
        chosenDisposition: "resume",
        continuationOutcome: "queued",
        successorRunId: seeded.runId,
      });
      const [runAfterAnswer] = await db
        .select({
          status: schema.runs.status,
          resumeRequestedAt: schema.runs.resumeRequestedAt,
        })
        .from(schema.runs)
        .where(eq(schema.runs.id, seeded.runId));
      expect(runAfterAnswer.status).toBe("NeedsInputIdle");
      expect(runAfterAnswer.resumeRequestedAt).not.toBeNull();

      // Idempotent replay succeeds with 200; conflicting disposition throws 409 CONFLICT.
      const replayRes = await respondToHitl(
        {
          runId: seeded.runId,
          hitlRequestId: question.hitlRequestId,
          body: {
            response: validResponse,
            chosenDisposition: "resume",
          },
        },
        {
          kind: "user",
          userId: responderId,
          label: "Personal Responder",
          preauthorizedProjectId: seeded.projectId,
          personalTokenId: personalToken.tokenId,
        },
        { db, executionHosts: hosts },
      );
      expect(replayRes.status).toBe(200);
      expect(await replayRes.json()).toMatchObject({ idempotent: true });

      await expect(
        respondToHitl(
          {
            runId: seeded.runId,
            hitlRequestId: question.hitlRequestId,
            body: {
              response: validResponse,
              chosenDisposition: "record_only",
            },
          },
          {
            kind: "user",
            userId: responderId,
            label: "Personal Responder",
            preauthorizedProjectId: seeded.projectId,
            personalTokenId: personalToken.tokenId,
          },
          { db, executionHosts: hosts },
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      // 4. task.clarification_answered MUST NOT double-summon an agent via triggers.
      const [clarificationEvent] = await db
        .select()
        .from(schema.domainEvents)
        .where(
          and(
            eq(schema.domainEvents.kind, "task.clarification_answered"),
            eq(schema.domainEvents.taskId, seeded.taskId),
          ),
        );
      expect(clarificationEvent).toBeTruthy();
      const spyLaunch = vi.fn();
      const { buildAgentTriggersConsumer } = await import("@/lib/agents/triggers");
      await buildAgentTriggersConsumer({ db, launch: spyLaunch }).handle([
        clarificationEvent,
      ]);
      expect(spyLaunch).not.toHaveBeenCalled();

      // 5. Claim resume slot: identical prompt at BOTH handoff checks, media delivery
      //    authorized for resumed source, and `continued` stays UNSET until prompt acceptance.
      const read = await assignedAnswerReader(responderId, seeded.runId, question.hitlRequestId);
      const blocked = await claimAgentResumeSlot(db, seeded.runId, hosts);

      if (blocked.outcome !== "claimed" || !blocked.assignmentId) throw new Error("Missing initial resume claim");
      const [blockedTurn] = await db.select().from(schema.agentTurns)
        .where(eq(schema.agentTurns.executionAssignmentId, blocked.assignmentId));
      expect(await parkRecoverableWritableResumeFailure(db, {
        runId: seeded.runId, assignmentId: blocked.assignmentId,
        turnId: blockedTurn.id, reason: "resumed_link_revoked",
      })).toBe(true);
      expect.soft(await read()).toMatchObject({
        state: "accepted", continuation: "refused", reason: "resumed_link_revoked",
        fileDelivery: "pending", retryAllowed: false, nextAction: "open_web",
      });
      await resumePausedAssignedQuestion(db, {
        runId: seeded.runId, projectId: seeded.projectId,
        hitlRequestId: question.hitlRequestId, actorUserId: responderId,
      });
      expect(await read()).toMatchObject({ continuation: "queued", fileDelivery: "pending", nextAction: "wait" });
      const claimed = await claimAgentResumeSlot(db, seeded.runId, hosts);
      if (claimed.outcome !== "claimed" || !claimed.assignmentId) throw new Error("Missing retry resume claim");

      const [resumedTurn] = await db
        .select()
        .from(schema.agentTurns)
        .where(
          and(
            eq(schema.agentTurns.runId, seeded.runId),
            eq(schema.agentTurns.variant, "resume"),
            eq(schema.agentTurns.executionAssignmentId, claimed.assignmentId),
          ),
        );
      expect(resumedTurn).toBeTruthy();
      expect(resumedTurn.prompt).toContain(
        "Use the uploaded specification and preserve existing migrations.",
      );
      expect(resumedTurn.prompt).toContain(question.hitlRequestId);
      expect(resumedTurn.prompt).toContain(sealed.attachmentId!);

      const resumedClient = await hosts.forRun(seeded.runId);
      await expect(
        assertAgentResumeTurn(db, resumedTurn, resumedClient.assignment),
      ).resolves.toBeUndefined();

      // `continued` MUST remain unset ("queued") right after slot claim — BEFORE prompt acceptance!
      const [beforePromptAck] = await db
        .select({ continuationOutcome: schema.hitlRequests.continuationOutcome })
        .from(schema.hitlRequests)
        .where(eq(schema.hitlRequests.id, question.hitlRequestId));
      expect(beforePromptAck.continuationOutcome).toBe("queued");

      // Media Consumer #2 delivers exact bytes to the resumed parked source.
      const resumedMedia = await prepareAgentQuestionMedia(db, {
        turn: resumedTurn,
        client: resumedClient,
      });
      expect(resumedMedia).toHaveLength(1);
      expect(resumedMedia![0].sourceRunId).toBe(seeded.runId);
      const { content: resumedBytes } = await readRuntimeObjectContent({
        db,
        runId: seeded.runId,
        objectId: resumedMedia![0].objectId,
      });
      expect(Buffer.from(resumedBytes.bytes)).toEqual(data);

      // Terminal application wins the race with the driver's post-admission callback.
      const { ref, commandId } = await issueResumePrompt(ctx, resumedTurn, resumedMedia);

      expect((await markSucceeded(db, commandId, 1, { stopReason: "end_turn" })).changed).toBe(true);
      await db.transaction((tx) => acknowledgeAgentMessage(tx, ref, commandId));
      const [afterPromptAck] = await db
        .select({
          continuationOutcome: schema.hitlRequests.continuationOutcome,
          deliveryCommandId: schema.hitlRequests.deliveryCommandId,
        })
        .from(schema.hitlRequests)
        .where(eq(schema.hitlRequests.id, question.hitlRequestId));
      expect(afterPromptAck).toEqual({
        continuationOutcome: "continued",
        deliveryCommandId: commandId,
      });
      expect(await read()).toMatchObject({ continuation: "continued", fileDelivery: "delivered", nextAction: "none" });

      // 6. Confirmed new_attempt successor transfer + approved successor media authorization.
      const s2Owner = {
        runId: ctxNewAttempt.seeded.runId,
        requestId: ctxNewAttempt.question.hitlRequestId,
        fieldId: "correction",
        userId: ctxNewAttempt.launchFix.userId,
      };
      const s2Data = Buffer.from("successor-spec-bytes", "utf8");
      const s2Sha = createHash("sha256").update(s2Data).digest("hex");
      const s2Draft = await reserveStructuredAskUpload(db, s2Owner, {
        name: "successor.txt",
        declaredMediaType: "text/plain",
        byteSize: s2Data.length,
        sha256: s2Sha,
        intentKey: `s2-${randomUUID()}`,
        expectedDraftVersion: 0,
      });
      const s2Sealed = await uploadStructuredAskMedia(
        db,
        s2Owner,
        s2Draft.receipt.uploadId,
        new Request("https://fixture.local/upload-s2", {
          method: "PUT",
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(s2Data.length),
            "content-digest": objectDigest(s2Sha),
          },
          body: s2Data,
        }),
        ctxNewAttempt.hosts,
      );
      expect(s2Sealed.state).toBe("sealed");

      const newAttemptAnswer = await respondToHitl(
        {
          runId: ctxNewAttempt.seeded.runId,
          hitlRequestId: ctxNewAttempt.question.hitlRequestId,
          body: {
            response: {
              answers: {
                correction: { attachmentId: s2Sealed.attachmentId! },
              },
            },
            chosenDisposition: "new_attempt",
          },
        },
        {
          kind: "user",
          userId: ctxNewAttempt.launchFix.userId,
          label: "Admin Session",
          preauthorizedProjectId: ctxNewAttempt.seeded.projectId,
        },
        { db, executionHosts: ctxNewAttempt.hosts },
      );
      expect(newAttemptAnswer.status).toBe(202);

      activeSessionUserId = ctxNewAttempt.launchFix.userId;
      const confirmation = {
        projectId: ctxNewAttempt.seeded.projectId,
        runId: ctxNewAttempt.seeded.runId,
        hitlRequestId: ctxNewAttempt.question.hitlRequestId,
        principal: ctxNewAttempt.principal,
        requestKey: `transfer-${randomUUID()}`,
      };
      // A refused Resume before dispatch has consumed neither the checkpoint
      // nor the option to make an explicit transfer using this saved answer.
      await resumePausedAssignedQuestion(db, {
        ...confirmation, actorUserId: ctxNewAttempt.launchFix.userId,
      });
      const trial = await claimAgentResumeSlot(db, confirmation.runId, ctxNewAttempt.hosts);
      if (trial.outcome !== "claimed" || !trial.assignmentId) throw new Error("trial resume not claimed");
      const [trialTurn] = await db.select().from(schema.agentTurns)
        .where(eq(schema.agentTurns.executionAssignmentId, trial.assignmentId));
      expect(await parkRecoverableWritableResumeFailure(db, {
        runId: confirmation.runId, assignmentId: trial.assignmentId,
        turnId: trialTurn.id, reason: "resumed_worktree_dirty_bytes_changed",
      })).toBe(true);
      const [refused] = await db.select().from(schema.hitlRequests)
        .where(eq(schema.hitlRequests.id, confirmation.hitlRequestId));
      expect(refused).toMatchObject({
        chosenDisposition: "new_attempt", continuationOutcome: "refused", successorRunId: null,
      });
      const transfer = await confirmAssignedQuestionSuccessorTransfer(db, confirmation);
      expect(transfer.kind).toBe("transferred");
      expect(transfer.predecessorStatus).toBe("Abandoned");
      await expect(confirmAssignedQuestionSuccessorTransfer(db, confirmation)).resolves.toMatchObject({
        kind: "replayed", receipt: { intentId: transfer.receipt.intentId },
      });

      // Committed transfer rules out BOTH Resume and End actions!
      await expect(
        resumePausedAssignedQuestion(db, {
          projectId: ctxNewAttempt.seeded.projectId,
          runId: ctxNewAttempt.seeded.runId,
          hitlRequestId: ctxNewAttempt.question.hitlRequestId,
          actorUserId: ctxNewAttempt.launchFix.userId,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(
        endPausedAssignedQuestion(db, {
          projectId: ctxNewAttempt.seeded.projectId,
          runId: ctxNewAttempt.seeded.runId,
          hitlRequestId: ctxNewAttempt.question.hitlRequestId,
          actorUserId: ctxNewAttempt.launchFix.userId,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      // Binding the approved successor links successorRunId and authorizes media delivery on turn 0.
      const boundSuccessor = await prepareTaskLaunchIntent(
        db,
        transfer.receipt.intentId,
      );
      expect(boundSuccessor.state).toBe("run_bound");
      const successorRunId = boundSuccessor.runId!;

      const [linkedQ] = await db
        .select({
          successorRunId: schema.hitlRequests.successorRunId,
          continuationOutcome: schema.hitlRequests.continuationOutcome,
        })
        .from(schema.hitlRequests)
        .where(eq(schema.hitlRequests.id, ctxNewAttempt.question.hitlRequestId));
      expect(linkedQ).toEqual({
        successorRunId,
        continuationOutcome: "queued",
      });
      const readTransfer = await assignedAnswerReader(responderId, confirmation.runId, confirmation.hitlRequestId);
      expect(await readTransfer()).toMatchObject({
        state: "accepted", successorRunId, continuation: "queued", nextAction: "wait",
      });

      const successorClient = await ctxNewAttempt.hosts.forRun(successorRunId);
      const [succSession] = await db
        .select({ id: schema.runSessions.id })
        .from(schema.runSessions)
        .where(eq(schema.runSessions.runId, successorRunId));
      const succSessionId = succSession?.id ?? randomUUID();
      if (!succSession) {
        await db.insert(schema.runSessions).values({
          id: succSessionId,
          runId: successorRunId,
          sessionName: "default",
        });
      }
      const [succTurn] = await db
        .insert(schema.agentTurns)
        .values({
          id: successorClient.assignment.id,
          runId: successorRunId,
          ordinal: 0,
          variant: "initial",
          logicalKey: "successor-initial",
          prompt: "Run successor attempt",
          state: "claimed",
          executionAssignmentId: successorClient.assignment.id,
          assignmentEpoch: successorClient.assignment.epoch,
          runSessionId: succSessionId,
        })
        .returning();

      const succMedia = await prepareAgentQuestionMedia(db, {
        turn: succTurn,
        client: successorClient,
      });
      expect(succMedia).toHaveLength(1);
      expect(succMedia![0].sourceRunId).toBe(ctxNewAttempt.seeded.runId);
      const { content: succBytes } = await readRuntimeObjectContent({
        db,
        runId: successorRunId,
        objectId: succMedia![0].objectId,
      });
      expect(Buffer.from(succBytes.bytes)).toEqual(s2Data);
    } finally {
      vi.unstubAllEnvs();
      await ctx.cleanup();
      await ctxNewAttempt.cleanup();
    }
  });

  it("IT-EDGE-DAC-02 suppresses generic worker, C3, permission handoff, and clarification wakes on record_only and unconfirmed new_attempt, clears stale pending wakes, and supports audited Resume and End actions", async () => {
    const ctxRecord = await seedParkedAssignedPrimaryQuestion({
      requestedDisposition: "human_choice",
      continuationInstruction: "Proceed only if explicitly resumed.",
    });
    const ctxEnd = await seedParkedAssignedPrimaryQuestion({
      requestedDisposition: "new_attempt",
      dirtyWorktree: true,
      reuse: {
        launchFix: ctxRecord.launchFix,
        agentId: ctxRecord.agentId,
        linkId: ctxRecord.linkId,
        hostId: ctxRecord.hostId,
        hosts: ctxRecord.hosts,
        principal: ctxRecord.principal,
        tmpRoot: ctxRecord.tmpRoot,
      },
    });

    try {
      // 1. Seed a stale pending wake BEFORE answering record_only.
      await db
        .update(schema.runs)
        .set({ resumeRequestedAt: new Date(Date.now() - 10_000) })
        .where(eq(schema.runs.id, ctxRecord.seeded.runId));

      const recRes = await respondToHitl(
        {
          runId: ctxRecord.seeded.runId,
          hitlRequestId: ctxRecord.question.hitlRequestId,
          body: {
            response: { target: "staging" },
            chosenDisposition: "record_only",
          },
        },
        {
          kind: "user",
          userId: ctxRecord.launchFix.userId,
          label: "Admin",
          preauthorizedProjectId: ctxRecord.seeded.projectId,
        },
        { db, executionHosts: ctxRecord.hosts },
      );
      expect(recRes.status).toBe(200);

      // Stale resumeRequestedAt MUST be cleared immediately.
      const [afterRecord] = await db
        .select({
          status: schema.runs.status,
          resumeRequestedAt: schema.runs.resumeRequestedAt,
        })
        .from(schema.runs)
        .where(eq(schema.runs.id, ctxRecord.seeded.runId));
      expect(afterRecord).toEqual({
        status: "NeedsInputIdle",
        resumeRequestedAt: null,
      });

      // 2. Inject an unrelated stale wake AFTER record_only and verify ALL FOUR
      //    generic consumers suppress it and clear stale resumeRequestedAt.
      const { readAgentPermissionResume } = await import(
        "@/lib/agents/permission-resume"
      );
      const { promoteNextPending } = await import("@/lib/scheduler");
      const { buildAgentTriggersConsumer } = await import("@/lib/agents/triggers");

      // (a) Permission handoff readiness reports suppressed.
      expect(
        await readAgentPermissionResume(db, ctxRecord.seeded.runId),
      ).toMatchObject({ kind: "suppressed" });

      // (b) Directed trigger consumer suppresses task.clarification_answered.
      const [clarEvent] = await db
        .select()
        .from(schema.domainEvents)
        .where(
          and(
            eq(schema.domainEvents.kind, "task.clarification_answered"),
            eq(schema.domainEvents.taskId, ctxRecord.seeded.taskId),
          ),
        );
      const triggerLaunch = vi.fn();
      await buildAgentTriggersConsumer({ db, launch: triggerLaunch }).handle([
        clarEvent,
      ]);
      expect(triggerLaunch).not.toHaveBeenCalled();

      // (c) Direct claimAgentResumeSlot suppresses and clears stale wake.
      await db
        .update(schema.runs)
        .set({ resumeRequestedAt: new Date() })
        .where(eq(schema.runs.id, ctxRecord.seeded.runId));
      expect(
        await claimAgentResumeSlot(db, ctxRecord.seeded.runId, ctxRecord.hosts),
      ).toEqual({ outcome: "noop" });
      const [afterClaimAttempt] = await db
        .select({
          status: schema.runs.status,
          resumeRequestedAt: schema.runs.resumeRequestedAt,
        })
        .from(schema.runs)
        .where(eq(schema.runs.id, ctxRecord.seeded.runId));
      expect(afterClaimAttempt).toEqual({
        status: "NeedsInputIdle",
        resumeRequestedAt: null,
      });

      // (d) C3 scheduler promoteNextPending suppresses and clears stale wake.
      await db
        .update(schema.runs)
        .set({ resumeRequestedAt: new Date() })
        .where(eq(schema.runs.id, ctxRecord.seeded.runId));
      const promoted = await promoteNextPending({ db, pool: "agent" });
      expect(promoted.promotedRunId).toBeNull();
      const [afterC3] = await db
        .select({
          status: schema.runs.status,
          resumeRequestedAt: schema.runs.resumeRequestedAt,
        })
        .from(schema.runs)
        .where(eq(schema.runs.id, ctxRecord.seeded.runId));
      expect(afterC3).toEqual({
        status: "NeedsInputIdle",
        resumeRequestedAt: null,
      });

      // 3. Explicit audited Resume on record_only checkpoint.
      const viewerId = randomUUID();
      await db.insert(schema.users).values({
        id: viewerId,
        email: `viewer-${viewerId.slice(0, 6)}@test.local`,
      });
      await db.insert(schema.projectMembers).values({
        projectId: ctxRecord.seeded.projectId,
        userId: viewerId,
        role: "viewer",
      });
      await expect(
        resumePausedAssignedQuestion(db, {
          projectId: ctxRecord.seeded.projectId,
          runId: ctxRecord.seeded.runId,
          hitlRequestId: ctxRecord.question.hitlRequestId,
          actorUserId: viewerId,
        }),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

      const resumed = await resumePausedAssignedQuestion(db, {
        projectId: ctxRecord.seeded.projectId,
        runId: ctxRecord.seeded.runId,
        hitlRequestId: ctxRecord.question.hitlRequestId,
        actorUserId: ctxRecord.launchFix.userId,
      });
      expect(resumed).toMatchObject({
        runId: ctxRecord.seeded.runId,
        state: "resume-queued",
      });
      const [resumedHitl] = await db
        .select({
          chosenDisposition: schema.hitlRequests.chosenDisposition,
          continuationOutcome: schema.hitlRequests.continuationOutcome,
          successorRunId: schema.hitlRequests.successorRunId,
        })
        .from(schema.hitlRequests)
        .where(eq(schema.hitlRequests.id, ctxRecord.question.hitlRequestId));
      expect(resumedHitl).toEqual({
        chosenDisposition: "record_only",
        continuationOutcome: "queued",
        successorRunId: ctxRecord.seeded.runId,
      });
      expect(
        await readAgentPermissionResume(db, ctxRecord.seeded.runId),
      ).toMatchObject({ kind: "ready" });

      // 4. Unconfirmed new_attempt with dirty unpreserved changes: transfer refused,
      //    generic wakes suppressed, and explicit audited End settles cleanly while
      //    preserving the saved answer.
      await respondToHitl(
        {
          runId: ctxEnd.seeded.runId,
          hitlRequestId: ctxEnd.question.hitlRequestId,
          body: {
            response: { target: "production" },
            chosenDisposition: "new_attempt",
          },
        },
        {
          kind: "user",
          userId: ctxEnd.launchFix.userId,
          label: "Admin",
          preauthorizedProjectId: ctxEnd.seeded.projectId,
        },
        { db, executionHosts: ctxEnd.hosts },
      );

      activeSessionUserId = ctxEnd.launchFix.userId;
      await expect(
        confirmAssignedQuestionSuccessorTransfer(db, {
          projectId: ctxEnd.seeded.projectId,
          runId: ctxEnd.seeded.runId,
          hitlRequestId: ctxEnd.question.hitlRequestId,
          principal: ctxEnd.principal,
          requestKey: `dirty-transfer-${randomUUID()}`,
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "unpreserved_workspace_changes" },
      });

      // Predecessor stayed parked and generic wake is suppressed.
      await db
        .update(schema.runs)
        .set({ resumeRequestedAt: new Date() })
        .where(eq(schema.runs.id, ctxEnd.seeded.runId));
      expect(
        await claimAgentResumeSlot(db, ctxEnd.seeded.runId, ctxEnd.hosts),
      ).toEqual({ outcome: "noop" });

      // Viewer cannot End; authorized operator CAN End.
      const viewerEndId = randomUUID();
      await db.insert(schema.users).values({
        id: viewerEndId,
        email: `viewer-end-${viewerEndId.slice(0, 6)}@test.local`,
      });
      await db.insert(schema.projectMembers).values({
        projectId: ctxEnd.seeded.projectId,
        userId: viewerEndId,
        role: "viewer",
      });
      await expect(
        endPausedAssignedQuestion(db, {
          projectId: ctxEnd.seeded.projectId,
          runId: ctxEnd.seeded.runId,
          hitlRequestId: ctxEnd.question.hitlRequestId,
          actorUserId: viewerEndId,
        }),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

      const ended = await endPausedAssignedQuestion(db, {
        projectId: ctxEnd.seeded.projectId,
        runId: ctxEnd.seeded.runId,
        hitlRequestId: ctxEnd.question.hitlRequestId,
        actorUserId: ctxEnd.launchFix.userId,
      });
      expect(ended).toMatchObject({
        runId: ctxEnd.seeded.runId,
        runStatus: "Abandoned",
      });

      const [endedRun] = await db
        .select({ status: schema.runs.status })
        .from(schema.runs)
        .where(eq(schema.runs.id, ctxEnd.seeded.runId));
      expect(endedRun.status).toBe("Abandoned");
      const [settledIntent] = await db
        .select({
          state: schema.taskLaunchIntents.state,
          terminalOutcome: schema.taskLaunchIntents.terminalOutcome,
        })
        .from(schema.taskLaunchIntents)
        .where(eq(schema.taskLaunchIntents.id, ctxEnd.intentId));
      expect(settledIntent).toEqual({
        state: "settled",
        terminalOutcome: "Abandoned",
      });
      const [preservedAnswer] = await db
        .select({
          response: schema.hitlRequests.response,
          chosenDisposition: schema.hitlRequests.chosenDisposition,
          continuationOutcome: schema.hitlRequests.continuationOutcome,
        })
        .from(schema.hitlRequests)
        .where(eq(schema.hitlRequests.id, ctxEnd.question.hitlRequestId));
      expect(preservedAnswer).toEqual({
        response: { target: "production" },
        chosenDisposition: "new_attempt",
        continuationOutcome: "skipped",
      });
    } finally {
      await ctxRecord.cleanup();
      await ctxEnd.cleanup();
    }
  });
});
