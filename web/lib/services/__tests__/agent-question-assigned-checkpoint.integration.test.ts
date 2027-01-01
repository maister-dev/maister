import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { consumeAgentSession } from "@/lib/agents/session-consumer";
import { crashRunningRun } from "@/lib/runs/state-transitions";
import { runPass2 } from "@/lib/runs/keepalive-sweeper";
import { getHitlInbox } from "@/lib/queries/hitl";
import { parkRecoverableWritableResumeFailure } from "@/lib/agents/writable-resume-park";
import { assertAgentResumeTurn } from "@/lib/execution-host/agent-permission-handoff";
import { markAccepted } from "@/lib/execution-host/commands";
import { confirmAssignedQuestionPromptAccepted } from "@/lib/services/hitl/assigned-question-state";
import { endPausedAssignedQuestion } from "@/lib/services/hitl/assigned-question-actions";
import { claimAgentResumeSlot } from "@/lib/services/hitl/resume-slots";
import { issueAgentRunToken } from "@/lib/agents/tokens";
import { runWorkspaceGcSweep } from "@/lib/gc/workspace-gc";
import { acceptInteractiveTaskLaunch, taskLaunchSettingsToken } from "@/lib/tasks/launch-intent";
import { prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import * as schema from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import * as agentLaunch from "@/lib/agents/launch";
import { finalizeAgentRun } from "@/lib/agents/launch";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { cancelOpenAgentQuestionsForTaskInTransaction, createOrActivateAgentQuestion, recoverPendingAgentQuestions } from "@/lib/services/agent-question";
import { persistPendingQuestion } from "@/lib/services/agent-question-persist";
import { respondToHitl } from "@/lib/services/hitl";
import { createFakeExecutionHost, memoryAdminClient, type FakeExecutionHost } from "@/test-support/fake-execution-host";
import { startMainPostgresTestDb, type StartedPostgresTestDb } from "@/test-support/pg-container";

import {
  type AgentQuestionTestContext,
  type AssignedSessionOptions,
  type LiveAssignedSession,
  input,
  deletedSessions as deletedSessionsForCtx,
  seedLiveAssignedSession as seedLiveAssignedSessionForCtx,
  settlePausedPrompt,
  seedParkedAssignedPrimaryQuestion as seedParkedAssignedPrimaryQuestionForCtx,
  issueResumePrompt as issueResumePromptForCtx,
  assignedAnswerReader as assignedAnswerReaderForCtx,
  portfolioProject,
} from "./helpers/agent-question-fixtures";

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase<typeof schema>;
let fake: FakeExecutionHost;
let activeSessionUserId = "";
vi.mock("@/lib/db/client", () => ({ getDb: () => db }));
vi.mock("@/lib/authz", async (original) => ({
  ...(await original<typeof import("@/lib/authz")>()),
  requireActiveSession: async () => ({ id: activeSessionUserId }),
}));

function testCtx(): AgentQuestionTestContext {
  return {
    testDatabase,
    db,
    fake,
    setActiveSessionUserId: (userId: string) => {
      activeSessionUserId = userId;
    },
  };
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "agent_question_assigned_checkpoint_test",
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

describe("agent-question assigned checkpoint lifecycle (integration)", () => {
  const deletedSessions = () => deletedSessionsForCtx(testCtx());
  const seedLiveAssignedSession = (options: AssignedSessionOptions) => seedLiveAssignedSessionForCtx(testCtx(), options);
  const seedParkedAssignedPrimaryQuestion = (options: Parameters<typeof seedParkedAssignedPrimaryQuestionForCtx>[1]) => seedParkedAssignedPrimaryQuestionForCtx(testCtx(), options);
  const issueResumePrompt = (sessionCtx: LiveAssignedSession, turn: schema.AgentTurn, media?: Parameters<typeof issueResumePromptForCtx>[3]) => issueResumePromptForCtx(testCtx(), sessionCtx, turn, media);
  const assignedAnswerReader = (ownerUserId: string, runId: string, hitlRequestId: string) => assignedAnswerReaderForCtx(testCtx(), ownerUserId, runId, hitlRequestId);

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
    const ctx = await seedLiveAssignedSession({});
    const { seeded, hosts } = ctx;
    const first = {
      ...input(seeded), requestKey: "turn0-q1", continuationVersion: 1, continuationDisposition: "resume",
    } as const;
    const selected = Promise.withResolvers<void>();
    const resumeRecovery = Promise.withResolvers<void>();
    let recovery: Promise<number> | undefined;

    try {
      await persistPendingQuestion(first, db);
      // A slow inventory call leaves the recovery worker holding Q1's id
      // while another worker checkpoints, answers and resumes that question.
      recovery = recoverPendingAgentQuestions({
        db, sessions: [],
        executionHosts: {
          ...hosts,
          async inventoryForRun(runId) {
            selected.resolve();
            await resumeRecovery.promise;
            return hosts.inventoryForRun(runId);
          },
        },
      });
      await selected.promise;
      const activated1 = await createOrActivateAgentQuestion(first, { db, executionHosts: hosts });
      await settlePausedPrompt(testCtx(), ctx);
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

      resumeRecovery.resolve();
      expect(await recovery).toBe(0);
      expect(fake.callsOf("checkpointSession").map((call) => call.envelope?.fence.assignmentId))
        .toEqual([ctx.assignmentId]);
      expect(fake.sessions.get(sessionId)?.status).toBe("live");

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
      resumeRecovery.resolve();
      await recovery;
      await ctx.cleanup();
    }
  });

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
});
