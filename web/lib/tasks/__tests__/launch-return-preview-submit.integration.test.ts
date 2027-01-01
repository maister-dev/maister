import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { eq } from "drizzle-orm";
import { after } from "next/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { requireActiveUserById } from "@/lib/authz";
import {
  agents,
  hitlRequests,
  runs,
  taskLaunchIntents,
  taskRelations,
  tasks,
  workspaces,
} from "@/lib/db/schema";
import { getBoardData } from "@/lib/queries/board";
import { loadTaskDetailPageData } from "@/lib/queries/task-detail-page";
import { getWorkTable } from "@/lib/queries/work-table";
import {
  completeTask,
  completeTaskFromConfirmedMerge,
} from "@/lib/services/task-completion";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { cancelInteractiveTaskLaunch } from "@/lib/tasks/launch-cancel";
import { taskLaunchHandoffSettingsPreview } from "@/lib/tasks/launch-intent";
import { verifyPublishedSource } from "@/lib/workbench-git/publication";
import { insertAssignedTask } from "@/test-support/assigned-task";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { addIgnoredNestedCheckout, gitIn } from "@/test-support/git-remote-fixture";
import {
  dirtyCheckoutDuringHandoff,
  raceHandoffAtSeedRead,
} from "@/test-support/handoff-race";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import {
  seedTaskLaunchFixture,
  type TaskLaunchFixture,
} from "@/test-support/task-launch-admission";
import { mkdtempReal } from "@/test-support/worktree-test-root";

import {
  prepareReviewReturn as prepareReviewReturnForCtx,
  seedCorrectionAgent as seedCorrectionAgentForCtx,
  seedPrimaryAgentRunForReturnTest as seedPrimaryAgentRunForReturnTestForCtx,
  setupContinuationFlowManifest,
  type LaunchContinuationContext,
} from "./helpers/launch-continuation-fixtures";
import { createQueueAutoGateHelpers } from "./helpers/queue-auto-gate-fixtures";

let database: StartedPostgresTestDb;
let fixture: TaskLaunchFixture;
let root: string;
let number = 0;
let hostFixture: Awaited<ReturnType<typeof fakeExecutionHosts>>;

vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: vi.fn(),
}));
vi.mock("@/lib/authz", async (original) => {
  const actual = await original<typeof import("@/lib/authz")>();

  return {
    ...actual,
    requireActiveSession: async () => ({ id: fixture.userId, role: "admin" }),
    requireProjectAction: (
      projectId: string,
      action: import("@/lib/authz").ProjectAction,
    ) => actual.requireProjectActionForUser(fixture.userId, projectId, action),
  };
});
vi.mock("@/lib/supervisor-client", async (original) => ({
  ...(await original<typeof import("@/lib/supervisor-client")>()),
  checkSupervisorHealth: async () => ({ kind: "available" }),
  listSessions: async () => [],
}));

function ctx(): LaunchContinuationContext {
  return {
    database,
    fixture,
    root,
    hostFixture,
    nextNumber: () => ++number,
  };
}

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "task_launch_return_preview_submit",
  });
  root = await mkdtempReal("task-launch-return-preview-submit-");
  fixture = await seedTaskLaunchFixture(database, root);
  hostFixture = await fakeExecutionHosts(database.db);
  vi.stubEnv("MAISTER_WORKTREES_ROOT", path.join(root, "worktrees"));
  vi.stubEnv("MAISTER_RUNTIME_ROOT", path.join(root, "runtime"));
  await setupContinuationFlowManifest(database, fixture);
}, 180_000);

afterAll(async () => {
  await database?.stop();
  if (root) await rm(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const seedPrimaryAgentRunForReturnTest = (
  args: Parameters<typeof seedPrimaryAgentRunForReturnTestForCtx>[1],
) => seedPrimaryAgentRunForReturnTestForCtx(ctx(), args);
const seedCorrectionAgent = (runnerOverrideId?: string | null) =>
  seedCorrectionAgentForCtx(ctx(), runnerOverrideId);
const prepareReviewReturn = (
  prepareCheckout?: (worktree: string) => Promise<void>,
) => prepareReviewReturnForCtx(ctx(), prepareCheckout);

it("IT-DAC-07: builds an authorized bounded return preview without mutating state or fabricating a Flow HITL", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { mkdir, writeFile } = await import("node:fs/promises");
  const execFileAsync = promisify(execFile);
  const { createHash } = await import("node:crypto");
  const {
    AGENT_TASK_CONTRACT_SHA256,
    buildAgentTaskContract,
  } = await import("@/lib/run-results/agent-task-schema");
  const { previewAgentTaskReturn, submitAgentTaskReturn } = await import(
    "@/lib/tasks/return-for-corrections"
  );
  const {
    agentProjectLinks,
    packageInstalls,
    projectMembers,
    projectPackageAttachments,
    reviewComments,
    taskComments,
    users,
  } = await import("@/lib/db/schema");

  const pkgDir = path.join(root, `pkg-dac07-${randomUUID().slice(0, 8)}`);
  const agentDir = path.join(pkgDir, "maister-agents");

  await mkdir(agentDir, { recursive: true });
  await writeFile(
    path.join(pkgDir, "maister-package.yaml"),
    "schemaVersion: 1\nname: team-dac07\nversion: 1.0.0\n",
  );
  await writeFile(
    path.join(agentDir, "dev.md"),
    "---\nname: Developer\ndescription: Code dev\nkind: code_delivery\nworkspace: worktree\nmode: session\ntriggers: [manual]\nrisk_tier: standard\nplatform_mcp: false\n---\nDeliver code.\n",
  );
  await writeFile(
    path.join(agentDir, "designer.md"),
    "---\nname: Designer\ndescription: Spec writer\nkind: code_delivery\nworkspace: repo_read\nmode: session\ntriggers: [manual]\nrisk_tier: read_only\nplatform_mcp: false\n---\nDeliver spec.\n",
  );

  const pkgInstallId = randomUUID();
  const pkgName = `team-dac07-${randomUUID().slice(0, 6)}`;
  const devAgentId = `${pkgName}:dev`;
  const designerAgentId = `${pkgName}:designer`;
  const devLinkId = randomUUID();
  const designerLinkId = randomUUID();
  const viewerId = randomUUID();

  await database.db.insert(users).values({
    id: viewerId,
    email: `viewer-dac07-${viewerId.slice(0, 6)}@test.local`,
    role: "viewer",
    accountStatus: "active",
  });
  await database.db.insert(projectMembers).values({
    projectId: fixture.projectId,
    userId: viewerId,
    role: "viewer",
  });
  await database.db.insert(packageInstalls).values({
    id: pkgInstallId,
    sourceUrl: `file://${pkgDir}`,
    name: pkgName,
    versionLabel: "v1.0.0",
    resolvedRevision: "c".repeat(40),
    manifest: { schemaVersion: 1, name: pkgName },
    manifestDigest: "d".repeat(64),
    installedPath: pkgDir,
    packageStatus: "Installed",
    trustStatus: "trusted",
  });
  await database.db.insert(projectPackageAttachments).values({
    id: randomUUID(),
    projectId: fixture.projectId,
    packageInstallId: pkgInstallId,
    packageName: pkgName,
  });
  await database.db.insert(agents).values([
    {
      id: devAgentId,
      packageName: pkgName,
      versionLabel: "v1.0.0",
      origin: "git",
      name: "Developer",
      description: "Code dev",
      workspace: "worktree",
      kind: "code_delivery",
      mode: "session",
      triggers: ["manual"],
      riskTier: "standard",
      sourcePath: path.join(agentDir, "dev.md"),
      enabled: true,
    },
    {
      id: designerAgentId,
      packageName: pkgName,
      versionLabel: "v1.0.0",
      origin: "git",
      name: "Designer",
      description: "Spec writer",
      workspace: "repo_read",
      kind: "code_delivery",
      mode: "session",
      triggers: ["manual"],
      riskTier: "read_only",
      sourcePath: path.join(agentDir, "designer.md"),
      enabled: true,
    },
  ]);
  await database.db.insert(agentProjectLinks).values([
    {
      id: devLinkId,
      projectId: fixture.projectId,
      agentId: devAgentId,
      enabled: true,
      taskParticipation: "manual",
      runnerOverrideId: fixture.runnerId,
    },
    {
      id: designerLinkId,
      projectId: fixture.projectId,
      agentId: designerAgentId,
      enabled: true,
      taskParticipation: "manual",
      runnerOverrideId: fixture.runnerId,
    },
  ]);

  // 1. Seed a delivered Done primary code Run with review & task feedback.
  const taskId = randomUUID();
  const taskNum1 = ++number;
  const headSha = (
    await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: fixture.repo })
  ).stdout.trim();
  const contract = buildAgentTaskContract();

  await insertAssignedTask(database.db, {
    id: taskId,
    projectId: fixture.projectId,
    number: taskNum1,
    title: "Auth middleware",
    prompt: "Implement auth middleware",
    status: "Done",
    revision: 4,
    assignedAgentLinkId: devLinkId,
    targetRevision: 2,
    targetSource: "explicit",
    qualificationInputRevision: 1,
  });
  const { runId } = await seedPrimaryAgentRunForReturnTest({
    taskId,
    taskNumber: taskNum1,
    targetRevision: 2,
    linkId: devLinkId,
    agentId: devAgentId,
    packageInstallId: pkgInstallId,
    packageName: pkgName,
    workspace: "worktree",
    finalStatus: "Done",
    baseCommit: headSha,
    mergeCommitSha: headSha,
    deliveryPolicySnapshot: {
      strategy: "merge",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
      deliveryObligation: "code_delivery",
    },
    contract: contract as unknown as Record<string, unknown>,
    contractSha256: AGENT_TASK_CONTRACT_SHA256,
  });
  await database.db.insert(workspaces).values({
    id: randomUUID(),
    runId,
    projectId: fixture.projectId,
    branch: `maister/${runId}`,
    worktreePath: path.join(root, `wt-done-${runId}`),
    parentRepoPath: fixture.repo,
    baseCommit: headSha,
    targetBranch: "main",
    promotionMode: "local_merge",
    promotionState: "done",
  });
  await database.pool.query(
    `INSERT INTO run_results (
       id, run_id, revision, validity, schema_ref, schema_sha256, schema_version,
       producer_kind, producer_ref, value, value_bytes, engine_version
     ) VALUES (
       $1, $2, 1, 'valid', $3, $4, 1, 'agent_session', $5, $6::jsonb, $7, '3.19.0'
     )`,
    [
      randomUUID(),
      runId,
      contract.schemaRef,
      AGENT_TASK_CONTRACT_SHA256,
      devAgentId,
      JSON.stringify({
        schemaVersion: 1,
        outcome: "complete",
        summary: "Added middleware",
        work: { summary: "Updated auth", changedPaths: ["src/auth.ts"] },
        verification: { reportedChecks: [] },
        limitations: [],
      }),
      160,
    ],
  );

  const commentId1 = randomUUID();
  const commentId2 = randomUUID();

  await database.db.insert(taskComments).values([
    {
      id: commentId1,
      taskId,
      projectId: fixture.projectId,
      actorType: "user",
      actorId: fixture.userId,
      body: "Handle expired refresh tokens explicitly",
    },
    {
      id: commentId2,
      taskId,
      projectId: fixture.projectId,
      actorType: "user",
      actorId: fixture.userId,
      body: "Please also cover missing cookie header",
    },
  ]);

  const principal = await interactiveTaskLaunchPrincipal();
  const preview1 = await previewAgentTaskReturn(database.db, principal, {
    runId,
    feedbackCommentIds: [commentId1, commentId2],
    instructions: "Address both review findings with tests.",
  });

  expect(preview1).toMatchObject({
    runId,
    taskId,
    taskRevision: 4,
    targetRevision: 2,
    attachmentId: devLinkId,
    agentId: devAgentId,
    seedKind: "delivered_base",
    seedReady: true,
    verifiedSeedSha: headSha,
    reopenRequired: true,
    priorResultRevision: 1,
  });
  expect(preview1.feedbackReferences).toHaveLength(2);
  expect(preview1.formattedFeedback).toContain(
    "Handle expired refresh tokens explicitly",
  );
  expect(preview1.formattedFeedback).toContain(
    "Please also cover missing cookie header",
  );
  expect(preview1.previewDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(preview1.configFingerprint).toMatch(/^[a-f0-9]{64}$/);
  await expect(previewAgentTaskReturn(database.db, principal, {
    runId,
    feedbackCommentIds: [commentId1, commentId2],
    instructions: "я".repeat(8192),
  })).rejects.toMatchObject({
    code: "CONFIG", details: { reason: "feedback_too_large" },
  });

  // Zero side effects: no Flow HITL fabricated, no new launch intent created, task still Done.
  const hitls = await database.db
    .select({ id: hitlRequests.id })
    .from(hitlRequests)
    .where(eq(hitlRequests.runId, runId));
  const intents = await database.db
    .select({ id: taskLaunchIntents.id })
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.taskId, taskId));

  expect(hitls).toHaveLength(0);
  expect(intents).toHaveLength(1);

  // Editing a selected comment changes previewDigest.
  await database.db
    .update(taskComments)
    .set({ body: "Handle expired AND revoked refresh tokens explicitly" })
    .where(eq(taskComments.id, commentId1));
  const preview2 = await previewAgentTaskReturn(database.db, principal, {
    runId,
    feedbackCommentIds: [commentId1, commentId2],
    instructions: "Address both review findings with tests.",
  });

  expect(preview2.previewDigest).not.toBe(preview1.previewDigest);

  // Viewer lacks editTask/launchRun/readRepoFiles -> UNAUTHORIZED.
  await expect(
    previewAgentTaskReturn(
      database.db,
      { ...principal, userId: viewerId },
      { runId, feedbackCommentIds: [commentId1], instructions: "Fix" },
    ),
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

  // Revoke access after the first grant and before private feedback is released.
  const feedbackLock = await database.pool.connect();

  try {
    await feedbackLock.query("BEGIN");
    await feedbackLock.query("LOCK TABLE task_comments IN ACCESS EXCLUSIVE MODE");
    const reading = previewAgentTaskReturn(database.db, principal, { runId, feedbackCommentIds: [commentId1] });

    await Promise.race([
      reading.then(() => { throw new Error("Private feedback was not read"); }),
      vi.waitFor(async () => {
        await feedbackLock.query("SELECT pg_stat_clear_snapshot()");
        const waiting = await feedbackLock.query(
          "SELECT pid FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))",
        );

        expect(waiting.rowCount).toBe(1);
      }, { timeout: 5_000 }),
    ]);
    await feedbackLock.query("UPDATE users SET account_status='disabled' WHERE id=$1", [fixture.userId]);
    await feedbackLock.query("COMMIT");
    await expect(reading).rejects.toMatchObject({
      code: "PRECONDITION", message: "Run not found", details: { reason: "run_unavailable" },
    });
  } finally {
    await feedbackLock.query("ROLLBACK");
    feedbackLock.release();
    await database.pool.query("UPDATE users SET account_status='active' WHERE id=$1", [fixture.userId]);
  }

  // 2. Unpublished Review worktree with dirty edits requires preservation; rescue ref makes it ready.
  const reviewTaskId = randomUUID();
  const reviewTaskNum = ++number;

  await insertAssignedTask(database.db, {
    id: reviewTaskId,
    projectId: fixture.projectId,
    number: reviewTaskNum,
    title: "Unpublished review",
    prompt: "Fix bug",
    status: "InFlight",
    revision: 1,
    assignedAgentLinkId: devLinkId,
    targetRevision: 1,
    targetSource: "explicit",
    qualificationInputRevision: 1,
  });
  const { runId: reviewRunId } = await seedPrimaryAgentRunForReturnTest({
    taskId: reviewTaskId,
    taskNumber: reviewTaskNum,
    targetRevision: 1,
    linkId: devLinkId,
    agentId: devAgentId,
    packageInstallId: pkgInstallId,
    packageName: pkgName,
    workspace: "worktree",
    finalStatus: "Review",
    baseCommit: headSha,
    deliveryPolicySnapshot: {
      strategy: "merge",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
      resolvesTask: false,
      deliveryObligation: "code_delivery",
    },
    contract: contract as unknown as Record<string, unknown>,
    contractSha256: AGENT_TASK_CONTRACT_SHA256,
  });
  const reviewWt = path.join(root, `wt-rev-${reviewRunId.slice(0, 8)}`);

  await execFileAsync(
    "git",
    ["worktree", "add", "-b", `maister/${reviewRunId}`, reviewWt, headSha],
    { cwd: fixture.repo },
  );
  await writeFile(path.join(reviewWt, "draft.txt"), "uncommitted change\n");
  await database.db.insert(workspaces).values({
    id: randomUUID(),
    runId: reviewRunId,
    projectId: fixture.projectId,
    branch: `maister/${reviewRunId}`,
    worktreePath: reviewWt,
    parentRepoPath: fixture.repo,
    baseCommit: headSha,
    targetBranch: "main",
    promotionMode: "local_merge",
    promotionState: "none",
  });

  const dirtyPreview = await previewAgentTaskReturn(database.db, principal, {
    runId: reviewRunId,
    instructions: "Continue from unpublished edits",
  });

  expect(dirtyPreview.seedReady).toBe(false);
  expect(dirtyPreview.blockers).toContain("seed_unpreserved");
  expect(dirtyPreview.availableActions).toEqual(
    expect.arrayContaining(["preserve", "inspect"]),
  );

  // Preserve dirty edits into a real rescue commit ref -> preview becomes seedReady.
  await execFileAsync("git", ["add", "draft.txt"], { cwd: reviewWt });
  await execFileAsync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "Preserved draft",
    ],
    { cwd: reviewWt },
  );
  const preservedSha = (
    await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: reviewWt })
  ).stdout.trim();
  const rescueRef = `refs/maister/rescue/${reviewRunId}/1`;

  await execFileAsync("git", ["update-ref", rescueRef, preservedSha], {
    cwd: fixture.repo,
  });
  await database.db
    .update(workspaces)
    .set({
      archivedBranch: rescueRef,
      archivedCommit: preservedSha,
      archivedAt: new Date(),
      preservationOutcome: "snapshot_created",
    })
    .where(eq(workspaces.runId, reviewRunId));

  const preservedPreview = await previewAgentTaskReturn(
    database.db,
    principal,
    {
      runId: reviewRunId,
      instructions: "Continue from preserved edits",
    },
  );

  expect(preservedPreview).toMatchObject({
    seedReady: true,
    seedKind: "preserved_snapshot",
    verifiedSeedSha: preservedSha,
    preservedSnapshotRef: rescueRef,
  });

  await writeFile(path.join(reviewWt, "draft.txt"), "changed after preservation\n");
  const staleRescue = await previewAgentTaskReturn(database.db, principal, {
    runId: reviewRunId,
    instructions: "Check for edits after the snapshot",
  });

  expect(staleRescue.seedReady).toBe(false);
  expect(staleRescue.blockers).toContain("seed_unpreserved");

  // A mutable local rescue ref alone cannot establish the bytes that survived GC.
  await database.db.update(workspaces).set({
    removedAt: new Date(),
    removalKind: "archive",
    archivedCommit: null,
  }).where(eq(workspaces.runId, reviewRunId));
  const feedback = { runId: reviewRunId, instructions: "Correct the reviewed changes" };
  expect(await previewAgentTaskReturn(database.db, principal, feedback)).toMatchObject({
    seedReady: false,
    blockers: expect.arrayContaining(["seed_unpreserved"]),
  });

  // Review opened a PR against release despite the original main launch target.
  const remote = path.join(root, "dac07-origin.git");
  const publishedBranch = "feature/review";
  await gitIn(root, ["init", "--bare", "-b", "main", remote]);
  await gitIn(fixture.repo, ["remote", "add", "origin", remote]);
  try {
    await gitIn(fixture.repo, ["push", "origin", `${headSha}:refs/heads/release`, `${preservedSha}:refs/heads/${publishedBranch}`]);
    await database.db.update(workspaces).set({
      archivedCommit: preservedSha,
      publishedRemote: "origin",
      publishedAt: new Date(),
      publishedBranch,
      branchDelivery: {
        target: null,
        error: null,
        publishedSource: await verifyPublishedSource(fixture.repo, "origin", publishedBranch, preservedSha),
      },
      prUrl: "https://github.com/acme/review/pull/17",
      prNumber: 17,
      prState: "open",
      targetBranch: "release",
    }).where(eq(workspaces.runId, reviewRunId));
    expect(await previewAgentTaskReturn(database.db, principal, feedback)).toMatchObject({
      existingBranchOption: { eligible: true, baseBranch: "release" },
    });
    expect(await previewAgentTaskReturn(database.db, principal, {
      ...feedback,
      continueExistingBranch: true,
    })).toMatchObject({
      destination: { targetBranch: "release" },
      handoffDeliveryPolicy: { strategy: "pull_request", targetBranch: "release" },
      branchContinuation: {
        target: { branch: "release", expectedTargetCommit: headSha },
        predecessor: { pr: { number: 17, baseBranch: "release" } },
      },
    });
    await gitIn(fixture.repo, ["update-ref", "-d", rescueRef]);
    expect(await previewAgentTaskReturn(database.db, principal, {
      ...feedback, continueExistingBranch: true,
    })).toMatchObject({ seedReady: false, blockers: expect.arrayContaining(["seed_unpreserved"]) });

    // Recreate the retained live checkout without an archive. A later clean
    // local commit must invalidate the confirmed public seed.
    await gitIn(reviewWt, ["restore", "draft.txt"]);
    await database.db.update(workspaces).set({
      removedAt: null, removalKind: null, archivedCommit: null, archivedBranch: null,
      archivedAt: null, preservationOutcome: null,
    }).where(eq(workspaces.runId, reviewRunId));
    const continueReview = { ...feedback, continueExistingBranch: true };
    const published = await previewAgentTaskReturn(database.db, principal, continueReview);

    expect(published).toMatchObject({ seedReady: true, verifiedSeedSha: preservedSha });
    // Advance the private checkout after the last preview but before settlement.
    const launch = await import("@/lib/tasks/launch-intent");
    const prepare = launch.prepareInteractiveTaskLaunchHandoff;
    const barrier = vi.spyOn(launch, "prepareInteractiveTaskLaunchHandoff").mockImplementationOnce(async (...args) => {
      const prepared = await prepare(...args);

      expect(prepared).toMatchObject({ resolved: { deliveryPolicy: { resolvesTask: false } } });

      await writeFile(path.join(reviewWt, "draft.txt"), "committed private work\n");
      await gitIn(reviewWt, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-am", "Keep private change"]);

      return prepared;
    });

    try {
      await expect(submitAgentTaskReturn(database.db, principal, {
        ...continueReview,
        expectedPreviewDigest: published.previewDigest,
        expectedTaskRevision: published.taskRevision,
        expectedTargetRevision: published.targetRevision,
      }, randomUUID())).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "return_preview_changed" },
      });
      expect(barrier).toHaveBeenCalledOnce();
    } finally {
      barrier.mockRestore();
    }
    const changed = await previewAgentTaskReturn(database.db, principal, continueReview);

    expect(changed).toMatchObject({ seedReady: false, blockers: expect.arrayContaining(["seed_unpreserved"]) });
    expect(changed.previewDigest).not.toBe(published.previewDigest);
  } finally {
    await gitIn(fixture.repo, ["remote", "remove", "origin"]);
  }

  // 3. Non-code report Run needs retained result only (zero workspace row).
  const reportTaskId = randomUUID();
  const reportTaskNum = ++number;

  await insertAssignedTask(database.db, {
    id: reportTaskId,
    projectId: fixture.projectId,
    number: reportTaskNum,
    title: "Spec review",
    prompt: "Write spec",
    status: "Done",
    revision: 2,
    assignedAgentLinkId: designerLinkId,
    targetRevision: 1,
    targetSource: "explicit",
    qualificationInputRevision: 1,
  });
  const { runId: reportRunId } = await seedPrimaryAgentRunForReturnTest({
    taskId: reportTaskId,
    taskNumber: reportTaskNum,
    targetRevision: 1,
    linkId: designerLinkId,
    agentId: designerAgentId,
    packageInstallId: pkgInstallId,
    packageName: pkgName,
    workspace: "repo_read",
    finalStatus: "Done",
    baseCommit: headSha,
    deliveryPolicySnapshot: {
      strategy: "merge",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
      deliveryObligation: "non_code_report",
    },
    contract: contract as unknown as Record<string, unknown>,
    contractSha256: AGENT_TASK_CONTRACT_SHA256,
  });
  await database.pool.query(
    `INSERT INTO run_results (
       id, run_id, revision, validity, schema_ref, schema_sha256, schema_version,
       producer_kind, producer_ref, value, value_bytes, engine_version
     ) VALUES (
       $1, $2, 1, 'valid', $3, $4, 1, 'agent_session', $5, $6::jsonb, $7, '3.19.0'
     )`,
    [
      randomUUID(),
      reportRunId,
      contract.schemaRef,
      AGENT_TASK_CONTRACT_SHA256,
      designerAgentId,
      JSON.stringify({
        schemaVersion: 1,
        outcome: "complete",
        summary: "Spec v1 complete",
        work: { summary: "Wrote spec", changedPaths: [] },
        verification: { reportedChecks: [] },
        limitations: [],
      }),
      150,
    ],
  );

  const reportPreview = await previewAgentTaskReturn(database.db, principal, {
    runId: reportRunId,
    instructions: "Add migration rollback section.",
  });

  expect(reportPreview).toMatchObject({
    seedReady: true,
    seedKind: "retained_result",
    verifiedSeedSha: null,
    reopenRequired: true,
  });

  // An unaccepted report keeps its task InFlight. A concurrent Return
  // cancelled before binding changes neither task revision nor Run status.
  await database.db.update(tasks).set({ status: "InFlight", revision: 3 }).where(eq(tasks.id, reportTaskId));
  const correction = { runId: reportRunId, instructions: "Clarify rollback." };
  const pending = await previewAgentTaskReturn(database.db, principal, correction);
  const submit = () => submitAgentTaskReturn(database.db, principal, {
    ...correction,
    expectedPreviewDigest: pending.previewDigest,
    expectedTaskRevision: pending.taskRevision,
    expectedTargetRevision: pending.targetRevision,
  }, randomUUID());
  const launch = await import("@/lib/tasks/launch-intent");
  const prepare = launch.prepareInteractiveTaskLaunchHandoff;
  const race = vi.spyOn(launch, "prepareInteractiveTaskLaunchHandoff").mockImplementationOnce(async (...args) => {
    const prepared = await prepare(...args);
    const { receipt } = await submit();

    await cancelInteractiveTaskLaunch(database.db, principal, receipt.intentId, {
      expectedStateVersion: receipt.stateVersion,
    }, randomUUID());

    return prepared;
  });

  try {
    await expect(submit()).rejects.toMatchObject({
      code: "CONFLICT", details: { reason: "not_latest_primary_run" },
    });
    expect(await database.db.select().from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.sourceRunId, reportRunId))).toHaveLength(1);
  } finally {
    race.mockRestore();
  }
}, 60_000);

it("IT-DAC-08: reopens Done once, re-gates dependents and rejects stale or competing returns", async () => {
  const {
    principal, contract, devLinkId, devAgentId, pkgInstallId, pkgName, headSha, AGENT_TASK_CONTRACT_SHA256,
  } = await seedCorrectionAgent();
  const { agentProjectLinks, taskActivity, taskComments } = await import("@/lib/db/schema");
  const {
    previewAgentTaskReturn,
    submitAgentTaskReturn,
  } = await import("@/lib/tasks/return-for-corrections");
  const { getOpenRelationBlockers } = await import("@/lib/social/relations");
  // 1. Done task with a dependent task waiting on it.
  const doneTaskId = randomUUID();
  const dependentTaskId = randomUUID();
  const doneTaskNum = ++number;
  const depTaskNum = ++number;

  await insertAssignedTask(database.db, {
    id: doneTaskId,
    projectId: fixture.projectId,
    number: doneTaskNum,
    title: "Done base task",
    prompt: "Original prompt untouched",
    status: "Done",
    revision: 5,
    assignedAgentLinkId: devLinkId,
    targetRevision: 1,
    targetSource: "explicit",
    qualificationInputRevision: 1,
  });
  await insertAssignedTask(database.db, {
    id: dependentTaskId,
    projectId: fixture.projectId,
    number: depTaskNum,
    title: "Dependent downstream task",
    prompt: "Waits for base",
    status: "Backlog",
    revision: 1,
    assignedAgentLinkId: devLinkId,
    targetRevision: 1,
    targetSource: "explicit",
    qualificationInputRevision: 1,
  });
  await database.db.insert(taskRelations).values({
    id: randomUUID(),
    projectId: fixture.projectId,
    fromTaskId: doneTaskId,
    toTaskId: dependentTaskId,
    kind: "blocks",
    actorType: "user",
    actorId: fixture.userId,
  });
  // Before reopening, dependent task has zero open blockers because doneTask is Done!
  expect(
    (await getOpenRelationBlockers([dependentTaskId], database.db)).get(
      dependentTaskId,
    ) ?? [],
  ).toHaveLength(0);

  const { runId: doneRunId } = await seedPrimaryAgentRunForReturnTest({
    taskId: doneTaskId,
    taskNumber: doneTaskNum,
    targetRevision: 1,
    linkId: devLinkId,
    agentId: devAgentId,
    packageInstallId: pkgInstallId,
    packageName: pkgName,
    workspace: "worktree",
    finalStatus: "Done",
    baseCommit: headSha,
    mergeCommitSha: headSha,
    deliveryPolicySnapshot: {
      strategy: "merge",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
      deliveryObligation: "code_delivery",
    },
    contract: contract as unknown as Record<string, unknown>,
    contractSha256: AGENT_TASK_CONTRACT_SHA256,
  });
  await database.db.insert(workspaces).values({
    id: randomUUID(),
    runId: doneRunId,
    projectId: fixture.projectId,
    branch: `maister/${doneRunId}`,
    worktreePath: path.join(root, `wt-dac08-${doneRunId}`),
    parentRepoPath: fixture.repo,
    baseCommit: headSha,
    targetBranch: "main",
    promotionMode: "local_merge",
    promotionState: "done",
  });
  const completeResult = JSON.stringify({
    schemaVersion: 1, outcome: "complete", summary: "Completed original work",
    work: { summary: "Updated the implementation", changedPaths: ["src/index.ts"] },
    verification: { reportedChecks: [] }, limitations: [],
  });

  await database.pool.query(
    `INSERT INTO run_results (
      id, run_id, revision, validity, schema_ref, schema_sha256, schema_version,
      producer_kind, producer_ref, value, value_bytes, engine_version
    ) VALUES ($1, $2, 1, 'valid', $3, $4, 1, 'agent_session', $5, $6::jsonb, $7, '3.19.0')`,
    [randomUUID(), doneRunId, contract.schemaRef, AGENT_TASK_CONTRACT_SHA256, devAgentId,
      completeResult, Buffer.byteLength(completeResult)],
  );
  await database.db.insert(taskActivity).values({
    id: randomUUID(),
    taskId: doneTaskId,
    projectId: fixture.projectId,
    actorType: "user",
    actorId: fixture.userId,
    eventKind: "task_completed",
    payload: { runId: doneRunId },
  });

  const commentId = randomUUID();

  await database.db.insert(taskComments).values({
    id: commentId,
    taskId: doneTaskId,
    projectId: fixture.projectId,
    actorType: "user",
    actorId: fixture.userId,
    body: "Fix edge case on null input",
  });

  // Preview reports the effective successor policy, including an inherited automatic push.
  await database.db.update(agentProjectLinks).set({
    deliveryPolicyOverride: { strategy: "publish_branch" },
  }).where(eq(agentProjectLinks.id, devLinkId));
  const changedPolicy = await previewAgentTaskReturn(database.db, principal, {
    runId: doneRunId,
    feedbackCommentIds: [commentId],
    instructions: "Add null check",
  });

  expect(changedPolicy.destination).toMatchObject({
    targetBranch: "main", strategy: "publish_branch", trigger: "auto_on_ready", push: "on_success",
  });
  const releaseBranch = `release-${devLinkId}`;

  await gitIn(fixture.repo, ["branch", releaseBranch, headSha]);
  await database.db.update(agentProjectLinks).set({
    deliveryPolicyOverride: { strategy: "pull_request", targetBranch: releaseBranch },
  }).where(eq(agentProjectLinks.id, devLinkId));

  const feedback = {
    runId: doneRunId,
    feedbackCommentIds: [commentId],
    instructions: "Add null check",
  };
  const taskBranch = `task-${doneTaskId}`;

  await gitIn(fixture.repo, ["branch", taskBranch, headSha]);
  await database.db.update(tasks).set({ targetBranch: taskBranch }).where(eq(tasks.id, doneTaskId));
  const explicit = await previewAgentTaskReturn(database.db, principal, feedback);

  expect(explicit.destination).toMatchObject({ strategy: "pull_request", targetBranch: taskBranch });
  await database.db.update(tasks).set({ targetBranch: null }).where(eq(tasks.id, doneTaskId));
  const preview = await previewAgentTaskReturn(database.db, principal, feedback);
  const freshSettings = await taskLaunchHandoffSettingsPreview(database.db, doneTaskId, {
    agentId: devAgentId, relaunchOfRunId: doneRunId, baseCommit: headSha,
  });

  expect(preview.previewDigest).not.toBe(explicit.previewDigest);
  expect(preview.settingsToken).toBe(freshSettings.settingsToken);
  expect(freshSettings.deliveryPolicy).toMatchObject({ targetBranch: releaseBranch, targetBranchOrigin: "link_override" });
  expect(preview.destination).toMatchObject({ strategy: "pull_request", targetBranch: releaseBranch });
  // Missing reopenCompletedTask -> refused cleanly.
  await expect(
    submitAgentTaskReturn(
      database.db,
      principal,
      {
        runId: doneRunId,
        expectedPreviewDigest: preview.previewDigest,
        expectedTaskRevision: preview.taskRevision,
        expectedTargetRevision: preview.targetRevision,
        feedbackCommentIds: [commentId],
        instructions: "Add null check",
        reopenCompletedTask: false,
      },
      randomUUID(),
    ),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "reopen_confirmation_required" },
  });

  // A real preview from before the delivery override changed must be refused.
  await expect(
    submitAgentTaskReturn(
      database.db,
      principal,
      {
        runId: doneRunId,
        expectedPreviewDigest: changedPolicy.previewDigest,
        expectedTaskRevision: preview.taskRevision,
        expectedTargetRevision: preview.targetRevision,
        feedbackCommentIds: [commentId],
        instructions: "Add null check",
        reopenCompletedTask: true,
      },
      randomUUID(),
    ),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    details: { reason: "return_preview_changed" },
  });

  // Valid return reopens Done -> InFlight, re-gates dependent, leaves prior Done Run & receipt immutable.
  const requestKey = randomUUID();
  const submitted = await submitAgentTaskReturn(
    database.db,
    principal,
    {
      runId: doneRunId,
      expectedPreviewDigest: preview.previewDigest,
      expectedTaskRevision: preview.taskRevision,
      expectedTargetRevision: preview.targetRevision,
      feedbackCommentIds: [commentId],
      instructions: "Add null check",
      reopenCompletedTask: true,
    },
    requestKey,
  );

  expect(submitted.kind).toBe("transferred");
  expect(submitted.predecessorStatus).toBe("Done");

  const [reopenedTask] = await database.db
    .select()
    .from(tasks)
    .where(eq(tasks.id, doneTaskId));
  const [priorRun] = await database.db
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, doneRunId));
  const [successorIntent] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, submitted.receipt.intentId));

  expect(reopenedTask.status).toBe("InFlight");
  expect(successorIntent.settingsSnapshot).toMatchObject({
    deliveryPolicy: { targetBranch: releaseBranch, targetBranchOrigin: "link_override" },
    returnContext: { previewDigest: preview.previewDigest },
  });
  expect(reopenedTask.prompt).toBe("Original prompt untouched");
  expect(priorRun.status).toBe("Done");
  const reader = await requireActiveUserById(fixture.userId, database.db);
  const expectReopened = async () => {
    const board = await getBoardData(fixture.projectId, fixture.userId);
    const work = await getWorkTable({ id: fixture.userId, role: "admin" });
    const page = await loadTaskDetailPageData(fixture.projectId, doneTaskNum, reader);

    expect(board.columns.Backlog.backlog.find((task) => task.taskId === doneTaskId))
      .toMatchObject({ runCount: 1 });
    expect(work.rows.find((task) => task.taskId === doneTaskId))
      .toMatchObject({ runId: null, promotedKind: null });
    expect(page?.detail.runs[0]).toMatchObject({ id: doneRunId, status: "Done" });
    expect(page?.detail.latestFlowRun).toBeNull();
    expect(page?.detail.latestAgentReport).toBeNull();

    return page;
  };
  expect((await expectReopened())?.activeLaunchIntent?.state).toBe("queued");
  expect(successorIntent.executionWitness).toMatchObject({
    role: "primary",
    targetKind: "agent",
    attachmentId: devLinkId,
    predecessorRunId: doneRunId,
    predecessorHandoff: {
      version: 1,
      kind: "return_for_corrections",
      predecessorRunId: doneRunId,
      verifiedSeedSha: headSha,
      feedbackIds: [commentId],
      reopenedCompletedTask: true,
    },
  });

  // Dependent task is re-gated!
  expect(
    (await getOpenRelationBlockers([dependentTaskId], database.db)).get(
      dependentTaskId,
    ) ?? [],
  ).toHaveLength(1);

  // Idempotent replay returns identical receipt; competing new requestKey fails CONFLICT!
  const replayed = await submitAgentTaskReturn(
    database.db,
    principal,
    {
      runId: doneRunId,
      expectedPreviewDigest: preview.previewDigest,
      expectedTaskRevision: preview.taskRevision,
      expectedTargetRevision: preview.targetRevision,
      feedbackCommentIds: [commentId],
      instructions: "Add null check",
      reopenCompletedTask: true,
    },
    requestKey,
  );

  expect(replayed.kind).toBe("replayed");
  expect(replayed.receipt.intentId).toBe(submitted.receipt.intentId);

  for (const change of [
    { instructions: "Replace the decision" },
    { expectedTaskRevision: reopenedTask.revision },
    { expectedTargetRevision: preview.targetRevision + 1 },
    { feedbackCommentIds: [] },
    { continueExistingBranch: true },
    { reopenCompletedTask: false },
  ]) {
    await expect(
      submitAgentTaskReturn(
        database.db,
        principal,
        {
          runId: doneRunId,
          expectedPreviewDigest: preview.previewDigest,
          expectedTaskRevision: preview.taskRevision,
          expectedTargetRevision: preview.targetRevision,
          feedbackCommentIds: [commentId],
          instructions: "Add null check",
          reopenCompletedTask: true,
          ...change,
        },
        requestKey,
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "launch_request_key_conflict" },
    });
  }

  await expect(
    submitAgentTaskReturn(
      database.db,
      principal,
      {
        runId: doneRunId,
        expectedPreviewDigest: preview.previewDigest,
        expectedTaskRevision: reopenedTask.revision,
        expectedTargetRevision: preview.targetRevision,
        feedbackCommentIds: [commentId],
        instructions: "Add null check",
        reopenCompletedTask: true,
      },
      randomUUID(),
    ),
  ).rejects.toMatchObject({ code: "CONFLICT" });

  // Cancellation before Run binding cannot resurrect the previous result.
  await cancelInteractiveTaskLaunch(database.db, principal, successorIntent.id, {
    expectedStateVersion: successorIntent.stateVersion,
  }, randomUUID());
  await database.db.update(workspaces).set({
    removedAt: new Date(), removalKind: "archive", archivedCommit: headSha,
  }).where(eq(workspaces.runId, doneRunId));
  expect(await expectReopened()).toMatchObject({ activeLaunchIntent: null, manualLaunchability: "launchable" });
  await expect(completeTask(doneTaskId, fixture.projectId, {
    actor: { type: "user", id: fixture.userId },
  }, database.db)).rejects.toMatchObject({
    code: "CONFLICT", details: { reason: "superseded_by_newer_attempt" },
  });
  await database.db.update(workspaces).set({
    promotionMode: "pull_request", prState: "merged", prNumber: 77,
  }).where(eq(workspaces.runId, doneRunId));
  expect(await database.db.transaction((tx: Db) =>
    completeTaskFromConfirmedMerge(doneTaskId, doneRunId, tx),
  )).toEqual({ kind: "refuse", reason: "superseded_by_newer_attempt" });
  expect((await getOpenRelationBlockers([dependentTaskId], database.db)).get(dependentTaskId)).toHaveLength(1);
  const activity = await database.db.select().from(taskActivity).where(eq(taskActivity.taskId, doneTaskId));

  expect(activity.filter((row) => row.eventKind === "run_launched")).toHaveLength(0);

}, 60_000);

it.each(["registered", "index-only"])("keeps Return custody until ignored nested edits are preserved (%s)", async (kind) => {
  const { statuses, reviewRunId, reviewWt, submit } = await prepareReviewReturn(async (checkout) => {
    await addIgnoredNestedCheckout(root, checkout);
    if (kind === "index-only") {
      // Adding an embedded repository directly leaves a gitlink without a manifest.
      await gitIn(checkout, ["rm", ".gitmodules"]);
      await gitIn(checkout, ["commit", "-qm", "retain only the gitlink"]);
    }
  });
  const leaf = path.join(reviewWt, "child", "leaf");

  await writeFile(path.join(leaf, "tracked.txt"), "unpreserved");
  expect(await gitIn(reviewWt, ["status", "--porcelain"])).toBe("");
  expect(await gitIn(reviewWt, ["status", "--porcelain", "--ignore-submodules=none"])).toBe("");
  expect(await submit()).toMatchObject({ details: { reason: "return_preview_changed" } });
  expect(await database.db.select({ status: runs.status }).from(runs)
    .where(eq(runs.id, reviewRunId))).toEqual([{ status: "Review" }]);
  expect(await database.db.select().from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.sourceRunId, reviewRunId))).toHaveLength(0);
  await gitIn(leaf, ["restore", "tracked.txt"]);
  expect(await submit()).toMatchObject({ kind: "transferred" });
  expect(statuses).toEqual([409, 201]);
}, 60_000);

it.each(["ACP runner", "execution host"] as const)("refuses Return if the reviewed checkout changes while waiting for %s", async (resource) => {
  await using cleanup = new AsyncDisposableStack();
  const { statuses, reviewRunId, reviewWt, submit } = await prepareReviewReturnForCtx(ctx(), async () => {
    if (resource !== "execution host") return;
    const { setUpV2 } = createQueueAutoGateHelpers(() => ({
      db: database.db, testDatabase: database, userId: fixture.userId, tempRoot: root, supervisor: hostFixture,
    }));

    cleanup.defer(() => {
      vi.stubEnv("MAISTER_WORKTREES_ROOT", path.join(root, "worktrees"));
      vi.stubEnv("MAISTER_RUNTIME_ROOT", path.join(root, "runtime"));
    });
    await setUpV2({ ...fixture, repoPath: fixture.repo }, cleanup);
  }, resource === "execution host" ? (id) => `refs/heads/snapshot/${id}` : undefined);
  const refusal = await dirtyCheckoutDuringHandoff(database.db, reviewWt, resource, submit);

  expect(statuses).toEqual([409]);
  expect(refusal).toMatchObject({ details: { reason: "return_preview_changed" } });
  expect(await database.db.select({ status: runs.status }).from(runs)
    .where(eq(runs.id, reviewRunId))).toEqual([{ status: "Review" }]);
  expect(await database.db.select().from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.sourceRunId, reviewRunId))).toHaveLength(0);
}, 60_000);

it("replays a concurrent Return during seed verification and wakes the same queued launch", async () => {
  const { statuses, reviewRunId, reviewWt, submit } = await prepareReviewReturn();
  const wakesBefore = vi.mocked(after).mock.calls.length;
  const revTransfer = await raceHandoffAtSeedRead(database.db, reviewWt, submit);

  expect(statuses).toEqual([201, 200]);
  expect(vi.mocked(after).mock.calls.length - wakesBefore).toBe(2);
  expect(revTransfer.kind).toBe("transferred");
  expect(revTransfer.predecessorStatus).toBe("Abandoned");
  const [supersededRun] = await database.db
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, reviewRunId));

  expect(supersededRun.status).toBe("Abandoned");
}, 60_000);
