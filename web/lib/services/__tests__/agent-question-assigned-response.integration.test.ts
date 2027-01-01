import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { objectDigest } from "../../../../runtime/object-integrity";
import { parkRecoverableWritableResumeFailure } from "@/lib/agents/writable-resume-park";
import { assertAgentResumeTurn } from "@/lib/execution-host/agent-permission-handoff";
import { acknowledgeAgentMessage } from "@/lib/agents/prompt-owner";
import { markSucceeded } from "@/lib/execution-host/commands";
import { confirmAssignedQuestionSuccessorTransfer, endPausedAssignedQuestion, resumePausedAssignedQuestion } from "@/lib/services/hitl/assigned-question-actions";
import { claimAgentResumeSlot } from "@/lib/services/hitl/resume-slots";
import { prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import * as schema from "@/lib/db/schema";
import { respondToHitl } from "@/lib/services/hitl";
import { reserveStructuredAskUpload, uploadStructuredAskMedia } from "@/lib/services/structured-ask-uploads";
import { prepareAgentQuestionMedia } from "@/lib/services/agent-question-media";
import { readRuntimeObjectContent } from "@/lib/execution-host/runtime-objects";
import { issueUserAccessToken } from "@/lib/tokens/issue";
import { createFakeExecutionHost, type FakeExecutionHost } from "@/test-support/fake-execution-host";
import { startMainPostgresTestDb, type StartedPostgresTestDb } from "@/test-support/pg-container";

import {
  type AgentQuestionTestContext,
  type LiveAssignedSession,
  mediaForm,
  seedParkedAssignedPrimaryQuestion as seedParkedAssignedPrimaryQuestionForCtx,
  issueResumePrompt as issueResumePromptForCtx,
  assignedAnswerReader as assignedAnswerReaderForCtx,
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
    databaseName: "agent_question_assigned_response_test",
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

describe("agent-question assigned response disposition and wake suppression (integration)", () => {
  const seedParkedAssignedPrimaryQuestion = (options: Parameters<typeof seedParkedAssignedPrimaryQuestionForCtx>[1]) => seedParkedAssignedPrimaryQuestionForCtx(testCtx(), options);
  const issueResumePrompt = (sessionCtx: LiveAssignedSession, turn: schema.AgentTurn, media?: Parameters<typeof issueResumePromptForCtx>[3]) => issueResumePromptForCtx(testCtx(), sessionCtx, turn, media);
  const assignedAnswerReader = (ownerUserId: string, runId: string, hitlRequestId: string) => assignedAnswerReaderForCtx(testCtx(), ownerUserId, runId, hitlRequestId);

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
