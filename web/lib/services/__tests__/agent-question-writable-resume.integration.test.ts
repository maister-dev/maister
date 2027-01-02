import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, truncate, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { markCheckpointed } from "@/lib/runs/state-transitions";
import { tryStartRun } from "@/lib/scheduler";
import { runSweepTick } from "@/lib/runs/keepalive-sweeper";
import { escalateHookTrip } from "@/lib/runs/hook-trip";
import { getHitlInbox, getHitlRequestsForRun, projectQuestionForm } from "@/lib/queries/hitl";
import { getCrossProjectHitlInbox } from "@/lib/queries/portfolio";
import { projectAssignedQuestionContinuationView } from "@/lib/hitl-assigned-question-view";
import { loadPrimaryContinuationAttention } from "@/lib/run-results/operational-projection";
import { recheckOperationalContinuationRoute } from "@/lib/runs/operational-route";
import * as resumeVerifier from "@/lib/agents/writable-resume-verify";
import { verifyAssignedPrimaryResumePreconditions } from "@/lib/agents/writable-resume-verify";
import { agentPromptOwner } from "@/lib/agents/prompt-owner";
import { setAssignmentWorkspace } from "@/lib/execution-host/assignments";
import { preparePromptOwner } from "@/lib/execution-host/prompt-owners";
import { WRITABLE_RESUME_DEFAULT_MAX_ENTRIES, WRITABLE_RESUME_DEFAULT_MAX_FILE_BYTES, WRITABLE_RESUME_DEFAULT_MAX_TOTAL_BYTES } from "@/lib/agents/writable-resume-snapshot";
import { assertAgentResumeTurn } from "@/lib/execution-host/agent-permission-handoff";
import * as workspacePreparation from "@/lib/execution-host/workspace-preparation";
import { declareExecutionHostLoss } from "@/lib/execution-host/host-loss";
import { declareExecutionHostRegistryWriter } from "@/lib/execution-host/hosts";
import { claimDelivering, markAccepted, markFailed } from "@/lib/execution-host/commands";
import { confirmAssignedQuestionPromptAccepted } from "@/lib/services/hitl/assigned-question-state";
import { endPausedAssignedQuestion, resumePausedAssignedQuestion } from "@/lib/services/hitl/assigned-question-actions";
import { claimAgentResumeSlot } from "@/lib/services/hitl/resume-slots";
import { dirtyCheckoutDuringHandoff, raceHandoffAtSeedRead } from "@/test-support/handoff-race";
import { issueAgentRunToken } from "@/lib/agents/tokens";
import { prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { cancelInteractiveTaskLaunch } from "@/lib/tasks/launch-cancel";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import * as schema from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { testRunnerSnapshot } from "@/lib/__tests__/runner-fixtures";
import { finalizeAgentRun, startAgentSession } from "@/lib/agents/launch";
import { runReconcileSweep } from "@/lib/reconcile/sweep";
import { createOrActivateAgentQuestion, recoverPendingAgentQuestions } from "@/lib/services/agent-question";
import { respondToHitl } from "@/lib/services/hitl";
import { issueUserAccessToken } from "@/lib/tokens/issue";
import { createFakeExecutionHost, type FakeExecutionHost } from "@/test-support/fake-execution-host";
import { startMainPostgresTestDb, type StartedPostgresTestDb } from "@/test-support/pg-container";
import { git } from "@/test-support/git-fixture";
import { addIgnoredNestedCheckout } from "@/test-support/git-remote-fixture";

import {
  type AgentQuestionTestContext,
  type AssignedSessionOptions,
  type LiveAssignedSession,
  input,
  seedLiveAssignedSession as seedLiveAssignedSessionForCtx,
  settlePausedPrompt as settlePausedPromptForCtx,
  seedParkedAssignedPrimaryQuestion as seedParkedAssignedPrimaryQuestionForCtx,
  issueResumePrompt as issueResumePromptForCtx,
  assignedAnswerReader as assignedAnswerReaderForCtx,
  portfolioProject,
  hostQuestionWorkspace as hostQuestionWorkspaceForCtx,
  addIgnoredSubmodule,
  answeredNewAttempt as answeredNewAttemptForCtx,
  requestPrimaryPermission as requestPrimaryPermissionForCtx,
  reachBudgetLimit as reachBudgetLimitForCtx,
  seedUnmeteredPage as seedUnmeteredPageForCtx,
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
    databaseName: "agent_question_writable_resume_test",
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

describe("agent-question writable resume and permission checkpoints (integration)", () => {
  const seedLiveAssignedSession = (options: AssignedSessionOptions) => seedLiveAssignedSessionForCtx(testCtx(), options);
  const settlePausedPrompt = (sessionCtx: LiveAssignedSession) => settlePausedPromptForCtx(testCtx(), sessionCtx);
  const seedParkedAssignedPrimaryQuestion = (options: Parameters<typeof seedParkedAssignedPrimaryQuestionForCtx>[1]) => seedParkedAssignedPrimaryQuestionForCtx(testCtx(), options);
  const issueResumePrompt = (sessionCtx: LiveAssignedSession, turn: schema.AgentTurn, media?: Parameters<typeof issueResumePromptForCtx>[3]) => issueResumePromptForCtx(testCtx(), sessionCtx, turn, media);
  const assignedAnswerReader = (ownerUserId: string, runId: string, hitlRequestId: string) => assignedAnswerReaderForCtx(testCtx(), ownerUserId, runId, hitlRequestId);
  const hostQuestionWorkspace = (sessionCtx: LiveAssignedSession) => hostQuestionWorkspaceForCtx(testCtx(), sessionCtx);
  const answeredNewAttempt = () => answeredNewAttemptForCtx(testCtx());
  const requestPrimaryPermission = (sessionCtx: LiveAssignedSession) => requestPrimaryPermissionForCtx(testCtx(), sessionCtx);
  const reachBudgetLimit = (runId: string) => reachBudgetLimitForCtx(testCtx(), runId);
  const seedUnmeteredPage = (sessionCtx: LiveAssignedSession, size?: number) => seedUnmeteredPageForCtx(testCtx(), sessionCtx, size);

  it.each(["nested worktree digest", "supervisor downgrade"])("blocks the resumed prompt after a change in host proof (%s)", async (change) => {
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
      const current = { ...summary, writableFingerprintVersion: 1 as const };
      const downgraded = change === "supervisor downgrade";
      readSummary.mockResolvedValueOnce(current)
        .mockResolvedValueOnce({ ...summary, restart: { ...summary.restart, writableDigest: "d".repeat(64) } })
        .mockResolvedValueOnce(downgraded ? { ...summary, restart: { ...summary.restart, nestedDigest: null } } : current)
        .mockResolvedValue({ ...summary, restart: { ...summary.restart, writableDigest: "e".repeat(64) } });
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

      if (!downgraded) {
        // A fresh assignment must carry the parked handle before any host reads.
        const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));
        await setAssignmentWorkspace(db, claim.assignmentId, "ws_" + "f".repeat(32));
        await expect(verifyAssignedPrimaryResumePreconditions(db, {
          run: { ...run, acpSessionId: ctx.seeded.acpSessionId, runnerSnapshot: testRunnerSnapshot("claude-code", "claude") },
          assignmentId: claim.assignmentId, addressedWorkspace: { id: ctx.workspace!.id },
        })).rejects.toMatchObject({ details: { reason: "resumed_workspace_generation_changed" } });
        expect(readStatus).not.toHaveBeenCalled();
        await setAssignmentWorkspace(db, claim.assignmentId, summary.handle);
      }
      await startAgentSession(runId, {
        db, executionHosts: ctx.hosts, assignmentId: claim.assignmentId, agentTurnId: turn.id,
      });
      const [hitl] = await db.select().from(schema.hitlRequests).where(eq(schema.hitlRequests.id, hitlRequestId));
      expect(hitl).toMatchObject({
        continuationOutcome: "refused", continuationReason: downgraded
          ? "writable_resume_snapshot_limit" : "resumed_worktree_dirty_bytes_changed",
      });
      expect(readSummary.mock.calls.map((call) => call[2].fingerprint)).toEqual(downgraded
        ? ["current", "writable", "current"]
        : ["current", "writable", "current", "writable"]);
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
          // Older hosts supply parent tree and index identity only, even on branches.
          const summary = await hostQuestionWorkspace(ctx);
          readSummary.mockResolvedValueOnce({ ...summary, restart: { ...summary.restart, headRef: undefined } });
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
    let refusedCheckpoint: string | undefined;
    const checkpoints = () => fake.callsOf("checkpointSession")
      .filter((call) => call.envelope?.fence.runId === runId && call.envelope.command.id !== refusedCheckpoint);

    try {
      if (race === "permission") {
        // This failed ask remains in the audit trail, but cannot own the
        // subsequent checkpoint or block the permission on the same prompt.
        fake.failOnce("checkpointSession", new MaisterError("PRECONDITION", "Checkpoint refused before teardown"));
        await expect(createOrActivateAgentQuestion({
          ...input(ctx.seeded), continuationVersion: 1, requestKey: "refused", continuationDisposition: "resume",
        }, { db, executionHosts: ctx.hosts })).rejects.toMatchObject({ code: "CONFLICT" });
        refusedCheckpoint = checkpoints()[0].envelope!.command.id;
      }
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

  it.each(["adapter evidence", "parent repository"])("re-parks a strict resume without %s and delivers the same answer after recovery", async (missing) => {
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
      const gitDir = path.join(ctx.workspace!.parentRepoPath!, ".git");
      if (missing === "parent repository") await rename(gitDir, gitDir + ".offline");
      else evidence("error");
      try {
        await startAgentSession(runId, first);
      } finally {
        if (missing === "parent repository") await rename(gitDir + ".offline", gitDir);
        else evidence("ok");
      }
      const [parked] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));

      expect(parked.status).toBe("NeedsInputIdle");
      expect(await readQuestion()).toMatchObject({
        continuationOutcome: "refused",
        continuationReason: missing === "parent repository"
          ? "resumed_worktree_missing" : "resumed_capability_evidence_unavailable",
        response: { target: "production" },
      });
      expect(await db.select().from(schema.executionCommands).where(and(
        eq(schema.executionCommands.executionAssignmentId, first.assignmentId),
        inArray(schema.executionCommands.kind, ["session.create", "session.prompt"]),
      ))).toEqual([]);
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

  async function pressurePark(ctx: LiveAssignedSession) {
    const session = fake.sessions.get(ctx.sessionId);

    if (!session) throw new Error("Expected live source session");
    fake.sessions.set(ctx.sessionId, { ...session, status: "exited" });
    await db.update(schema.runSessionIncarnations).set({ state: "checkpointed" })
      .where(eq(schema.runSessionIncarnations.id, ctx.incarnationId));
    await settlePausedPromptForCtx(testCtx(), ctx, "outbox_pressure");
    const [command] = await db.select().from(schema.executionCommands)
      .where(eq(schema.executionCommands.id, ctx.commandId));

    return async () => {
      const prepared = await preparePromptOwner({
        db, registry: new Map([["agent_turn", agentPromptOwner]]), command, signal: AbortSignal.timeout(15_000),
      });

      await db.insert(schema.executionHostPressure).values({ executionHostId: ctx.hostId, pressuredSince: new Date() });
      try {
        expect(await db.transaction(prepared.apply)).toBe("applied");
        await prepared.afterCommit?.();
      } finally {
        await db.delete(schema.executionHostPressure).where(eq(schema.executionHostPressure.executionHostId, ctx.hostId));
      }
    };
  }

  it("blocks an unrepresentable host-pressure park after the checkout becomes readable", async () => {
    const ctx = await seedLiveAssignedSession({ dirtyWorktree: true });
    const { runId } = ctx.seeded;
    const checkout = ctx.workspace!.worktreePath;
    const dirty = path.join(checkout, "uncommitted.txt");

    try {
      const park = await pressurePark(ctx);

      await rename(checkout, checkout + ".offline");
      await expect(park()).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });
      await rename(checkout + ".offline", checkout);
      await truncate(dirty, WRITABLE_RESUME_DEFAULT_MAX_FILE_BYTES + 1);
      await park();
      const [parked] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));

      expect(parked).toMatchObject({ status: "NeedsInputIdle", resumeRequestedAt: null });
      expect(await db.select().from(schema.hitlRequests).where(eq(schema.hitlRequests.runId, runId))).toEqual([]);
      await writeFile(dirty, "changed after park");
      expect(await claimAgentResumeSlot(db, runId, ctx.hosts)).toMatchObject({ outcome: "noop" });
      expect(await db.select().from(schema.executionAssignments).where(eq(schema.executionAssignments.runId, runId)))
        .toMatchObject([{ state: "released", releasedReason: "parked" }]);
      expect(await db.select().from(schema.agentTurns).where(eq(schema.agentTurns.runId, runId)))
        .toMatchObject([{ state: "applied", parkedWorkspaceSnapshot: { limitAxis: "file_bytes", statusDigest: null } }]);
    } finally {
      await ctx.cleanup();
    }
  });

  it("resumes an assigned writable host-pressure park on the exact ACP session without a human grant", async () => {
    const ctx = await seedLiveAssignedSession({ dirtyWorktree: true });
    const { runId, acpSessionId } = ctx.seeded;
    const controller = new AbortController();
    const dirty = path.join(ctx.workspace!.worktreePath, "uncommitted.txt");

    try {
      const park = await pressurePark(ctx);

      await park();
      const [parked] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));

      expect(parked).toMatchObject({ status: "NeedsInputIdle", resumeRequestedAt: expect.any(Date) });
      expect(await db.select().from(schema.hitlRequests).where(eq(schema.hitlRequests.runId, runId))).toEqual([]);
      await expect(testDatabase.pool.query(
        "UPDATE agent_turns SET parked_workspace_snapshot = NULL WHERE command_id = $1",
        [ctx.commandId],
      )).rejects.toMatchObject({ code: "23514", constraint: "agent_turns_parked_workspace_owner" });
      // A detached mount must not consume the original pressure checkpoint or
      // trigger terminal continuation settlement, even on a second refusal.
      const parentGit = path.join(ctx.workspace!.parentRepoPath!, ".git");
      await rename(parentGit, parentGit + ".offline");
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          const failed = await claimAgentResumeSlot(db, runId, ctx.hosts);
          if (failed.outcome !== "claimed" || !failed.assignmentId) throw new Error("Expected retry claim");
          const [blocked] = await db.select().from(schema.agentTurns)
            .where(eq(schema.agentTurns.executionAssignmentId, failed.assignmentId));
          await startAgentSession(runId, {
            db, executionHosts: ctx.hosts, assignmentId: failed.assignmentId, agentTurnId: blocked.id,
          });
          const [retained] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));
          expect(retained).toMatchObject({ status: "NeedsInputIdle", resumeRequestedAt: expect.any(Date) });
          expect(await db.select().from(schema.executionCommands).where(and(
            eq(schema.executionCommands.executionAssignmentId, failed.assignmentId),
            inArray(schema.executionCommands.kind, ["session.create", "session.prompt"]),
          ))).toEqual([]);
          expect(await claimAgentResumeSlot(db, runId, ctx.hosts)).toEqual({ outcome: "queued" });
          await db.update(schema.runs).set({ resumeRequestedAt: new Date(0) }).where(eq(schema.runs.id, runId));
        }
      } finally {
        await rename(parentGit + ".offline", parentGit);
      }
      const slot = await claimAgentResumeSlot(db, runId, ctx.hosts);

      if (slot.outcome !== "claimed" || !slot.assignmentId) throw new Error("Host-pressure resume not admitted");
      const [turn] = await db.select().from(schema.agentTurns)
        .where(eq(schema.agentTurns.executionAssignmentId, slot.assignmentId));
      const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));
      const verify = () => verifyAssignedPrimaryResumePreconditions(db, {
        run: { ...run, acpSessionId, runnerSnapshot: testRunnerSnapshot("claude-code", "claude") },
        assignmentId: slot.assignmentId!, addressedWorkspace: undefined,
      });

      await expect(verify()).resolves.toMatchObject({ verifiedHeadSha: ctx.workspace?.baseCommit });
      await writeFile(dirty, "other-work");
      await expect(verify()).rejects.toMatchObject({ details: { reason: "resumed_worktree_dirty_bytes_changed" } });
      await writeFile(dirty, "dirty-work");
      fake.setStreamEvents(null);
      fake.setPromptBehavior(() => new Promise(() => {}));
      const driving = startAgentSession(runId, {
        db, executionHosts: ctx.hosts, assignmentId: slot.assignmentId, agentTurnId: turn.id, signal: controller.signal,
      });

      try {
        await expect.poll(async () => (await db.select().from(schema.agentTurns)
          .where(eq(schema.agentTurns.id, turn.id)))[0].state, { timeout: 12_000 }).toBe("dispatched");
        expect(fake.callsOf("createSession")).toMatchObject([{ envelope: { payload: { resumeSessionId: acpSessionId } } }]);
        expect(await readFile(dirty, "utf8")).toBe("dirty-work");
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
});
