import type { Db } from "@/lib/execution-host/db";
import type { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";
import type { TaskLaunchFixture } from "@/test-support/task-launch-admission";

import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { expect } from "vitest";

import {
  agents,
  flowRevisions,
  flows,
  hitlRequests,
  runs,
  runSessionIncarnations,
  runSessions,
  tasks,
  workspaces,
} from "@/lib/db/schema";
import { resumeCrashedRun } from "@/lib/runs/recover";
import { crashRunningRun } from "@/lib/runs/state-transitions";
import { takeSchedulerLock } from "@/lib/scheduler";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { interactiveTaskLaunchRecoveryAuthority } from "@/lib/tasks/launch-continuation";
import { prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { prepareTaskLaunchFirstDispatch } from "@/lib/tasks/launch-first-dispatch";
import {
  acceptInteractiveTaskLaunch,
  taskLaunchSettingsToken,
} from "@/lib/tasks/launch-intent";
import { resolveWorkspacePublishName } from "@/lib/workbench-git/publication";
import { loadGitState } from "@/lib/workbench-git/read-model";
import { insertAssignedTask } from "@/test-support/assigned-task";
import { commitFile, gitIn } from "@/test-support/git-remote-fixture";
import {
  seedBoundPrimaryAgentRun,
  withTaskLaunchTransaction,
} from "@/test-support/primary-task-launch";
import { bindPendingTaskLaunchFixture } from "@/test-support/task-launch-admission";

export type LaunchContinuationContext = {
  database: StartedPostgresTestDb;
  fixture: TaskLaunchFixture;
  root: string;
  hostFixture: Awaited<ReturnType<typeof fakeExecutionHosts>>;
  nextNumber: () => number;
};

export async function setupContinuationFlowManifest(
  database: StartedPostgresTestDb,
  fixture: TaskLaunchFixture,
): Promise<void> {
  const manifest = {
    schemaVersion: 1,
    name: "Continuation",
    nodes: [
      {
        id: "check",
        type: "check",
        action: { command: "true" },
        retry_safe: true,
        transitions: { success: "done" },
      },
    ],
  };
  const [flow] = await database.db
    .select()
    .from(flows)
    .where(eq(flows.id, fixture.flowId));

  if (!flow.enabledRevisionId)
    throw new Error("Continuation fixture has no revision");
  await database.db
    .update(flowRevisions)
    .set({ manifest })
    .where(eq(flowRevisions.id, flow.enabledRevisionId));
  await database.db
    .update(flows)
    .set({ manifest })
    .where(eq(flows.id, flow.id));
}

export async function pendingRun(ctx: LaunchContinuationContext): Promise<{
  stateVersion: number;
  taskId: string;
  intentId: string;
  runId: string;
}> {
  const { database, fixture } = ctx;
  const taskId = randomUUID();

  await database.db.insert(tasks).values({
    id: taskId,
    projectId: fixture.projectId,
    number: ctx.nextNumber(),
    title: "Recover frozen input",
    prompt: "Original committed prompt",
    flowId: fixture.flowId,
    runnerId: fixture.runnerId,
  });
  const accepted = await acceptInteractiveTaskLaunch(
    database.db,
    await interactiveTaskLaunchPrincipal(),
    {
      taskId,
      expectedTaskRevision: 0,
      expectedSettingsToken: await taskLaunchSettingsToken(database.db, taskId),
    },
    randomUUID(),
  );
  const prepared = await prepareTaskLaunchIntent(
    database.db,
    accepted.intentId,
  );

  if (!prepared.runId)
    throw new Error(`Run preparation failed: ${prepared.reason}`);

  return {
    taskId,
    intentId: accepted.intentId,
    runId: prepared.runId,
    stateVersion: prepared.stateVersion,
  };
}

export async function committedRun(
  ctx: LaunchContinuationContext,
): Promise<{ taskId: string; intentId: string; runId: string }> {
  const { database } = ctx;
  const { runId, taskId, intentId } = await pendingRun(ctx);
  const dispatch = await prepareTaskLaunchFirstDispatch(database.db, runId);

  if (!dispatch) throw new Error("Expected the first dispatch witness");
  await database.db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
    await dispatch.apply(tx as unknown as Db);
    await tx
      .update(runs)
      .set({ status: "Running", currentStepId: "check" })
      .where(eq(runs.id, runId));
  });

  return { taskId, intentId, runId };
}

export async function committedCrash(
  ctx: LaunchContinuationContext,
): Promise<Awaited<ReturnType<typeof committedRun>>> {
  const source = await committedRun(ctx);

  await crashRunningRun(source.runId, "agent-session-gone", {
    db: ctx.database.db,
  });

  return source;
}

export async function budgetSource(ctx: LaunchContinuationContext): Promise<{
  taskId: string;
  intentId: string;
  runId: string;
  hitlRequestId: string;
}> {
  const { database, hostFixture } = ctx;
  const source = await committedCrash(ctx);

  await resumeCrashedRun(source.runId, {
    db: database.db,
    executionHosts: hostFixture.hosts,
    runFlow: async () => {},
    recoveryAuthority: interactiveTaskLaunchRecoveryAuthority(
      await interactiveTaskLaunchPrincipal(),
    ),
  });
  await database.db
    .update(runs)
    .set({ status: "NeedsInput" })
    .where(eq(runs.id, source.runId));
  const hitlRequestId = randomUUID();

  await database.db.insert(hitlRequests).values({
    id: hitlRequestId,
    runId: source.runId,
    stepId: "check",
    kind: "budget_breach",
    prompt: "Budget requires a decision",
    schema: {
      kind: "budget_breach",
      scope: "run",
      meter: "tokens",
      current: 120,
      limit: 100,
      decisions: ["raise", "abandon"],
    },
  });

  return { ...source, hitlRequestId };
}

export async function bindBudgetSession(
  ctx: LaunchContinuationContext,
  runId: string,
) {
  const { database, hostFixture } = ctx;
  const db = database.db;
  const sessionId = randomUUID();
  const acpSessionId = randomUUID();
  const client = await hostFixture.hosts.forRun(runId, { teardown: true });
  const { assignment } = client;
  const [session] = await db
    .update(runSessions)
    .set({
      hostSessionId: sessionId,
      acpSessionId,
      executionAssignmentId: assignment.id,
    })
    .where(eq(runSessions.runId, runId))
    .returning();

  await db.insert(runSessionIncarnations).values({
    id: randomUUID(),
    runId,
    runSessionId: session.id,
    acpSessionId,
    executionAssignmentId: assignment.id,
    executionHostId: assignment.executionHostId,
    assignmentEpoch: assignment.epoch,
    hostSessionId: sessionId,
    hostBootId: hostFixture.fake.identity.bootId,
    state: "active",
    origin: "native",
  });
  hostFixture.fake.sessions.set(sessionId, {
    sessionId,
    runId,
    stepId: "check",
    acpSessionId,
    executionWorkspaceId: "workspace",
    assignmentEpoch: assignment.epoch,
    createdByCommandId: randomUUID(),
    status: "live",
  });

  return { sessionId, client };
}

export async function pendingSource(
  ctx: LaunchContinuationContext,
  initialRunContext?: Parameters<typeof bindPendingTaskLaunchFixture>[2],
): Promise<{ taskId: string; sourceRunId: string; projectId: string }> {
  const { database, fixture } = ctx;
  const taskId = randomUUID();

  await database.db.insert(tasks).values({
    id: taskId,
    projectId: fixture.projectId,
    number: ctx.nextNumber(),
    title: "Fresh retry",
    prompt: "Original frozen source",
    flowId: fixture.flowId,
    runnerId: fixture.runnerId,
  });
  const accepted = await acceptInteractiveTaskLaunch(
    database.db,
    await interactiveTaskLaunchPrincipal(),
    {
      taskId,
      expectedTaskRevision: 0,
      expectedSettingsToken: await taskLaunchSettingsToken(database.db, taskId),
    },
    randomUUID(),
  );
  const bound = await bindPendingTaskLaunchFixture(
    database,
    accepted.intentId,
    initialRunContext,
  );

  return { taskId, sourceRunId: bound.runId, projectId: fixture.projectId };
}

export async function seedPrimaryAgentRunForReturnTest(
  ctx: LaunchContinuationContext,
  args: {
    runId?: string;
    taskId: string;
    taskNumber: number;
    targetRevision: number;
    linkId: string;
    agentId: string;
    packageInstallId: string;
    packageName: string;
    workspace: "worktree" | "repo_read" | "none";
    finalStatus: "Review" | "Done";
    baseCommit: string | null;
    mergeCommitSha?: string | null;
    deliveryPolicySnapshot: Record<string, unknown>;
    contract: Record<string, unknown>;
    contractSha256: string;
    predecessorRunId?: string | null;
  },
): Promise<{ runId: string; intentId: string }> {
  const { database, fixture, root } = ctx;
  const { createHash } = await import("node:crypto");
  const runId = args.runId ?? randomUUID();
  const intentId = randomUUID();
  const defSha = "e".repeat(64);
  const digest = createHash("sha256").update(runId).digest("hex");
  const [taskMeta] = await database.db
    .select({
      title: tasks.title,
      prompt: tasks.prompt,
      revision: tasks.revision,
    })
    .from(tasks)
    .where(eq(tasks.id, args.taskId));
  const witness = {
    version: 1,
    role: "primary",
    targetKind: "agent",
    flowId: null,
    attachmentId: args.linkId,
    targetRevision: args.targetRevision,
    inputRevision: 1,
    attachmentDigest: digest,
    resultContractSha256: args.contractSha256,
    predecessorRunId: args.predecessorRunId ?? null,
  };
  const settingsSnapshot = {
    version: 2,
    kind: "agent",
    flowId: null,
    flowRefId: null,
    flowRevisionId: null,
    packageInstallId: args.packageInstallId,
    agentId: args.agentId,
    definitionSha256: defSha,
    workspace: args.workspace,
    baseBranch: "main",
    baseCommit: args.workspace === "none" ? null : args.baseCommit,
    targetBranch: "main",
    promotionMode: "local_merge",
    capabilityResolutionDigest: digest,
    resolvedCapabilitySet: null,
    taskSettingsDigest: digest,
    resolutionToken: digest,
    sessions: [
      {
        sessionName: "default",
        runnerId: fixture.runnerId,
        runnerSnapshot: {
          id: fixture.runnerId,
          adapter: "claude",
          capabilityAgent: "claude",
          model: "sonnet",
        },
        runnerConfigDigest: digest,
      },
    ],
    autoPromote: false,
    executionPolicy: { preset: "supervised" },
    deliveryPolicy: args.deliveryPolicySnapshot,
  };
  const inputSnapshot = {
    version: 2,
    projectId: fixture.projectId,
    taskId: args.taskId,
    number: args.taskNumber,
    title: taskMeta.title,
    prompt: taskMeta.prompt,
    statementRevision: null,
    sourceVersion: null,
    target: "main",
    deliveryTarget: "main",
    clarifications: [],
  };
  const prepIdentity = {
    version: 2,
    kind: "agent",
    runId,
    taskAttemptNumber: 1,
    workspace: args.workspace,
    branch: args.workspace === "worktree" ? `maister/${runId}` : null,
    parentRepoPath: args.workspace === "none" ? null : fixture.repo,
    worktreePath: path.join(root, `wt-seed-${runId.slice(0, 8)}`),
    runtimePath: path.join(root, `rt-seed-${runId.slice(0, 8)}`),
    resourceId: digest,
    incarnationId: randomUUID(),
    baseCommit: args.workspace === "none" ? null : args.baseCommit,
    inputDigest: digest,
    settingsDigest: digest,
  };

  await withTaskLaunchTransaction(database.pool, async (client) => {
    await seedBoundPrimaryAgentRun(client, {
      intentId,
      userId: fixture.userId,
      requestKey: `rk-${runId}`,
      taskRevision: taskMeta.revision,
      digest,
      inputSnapshot,
      settingsSnapshot,
      witness,
      preparationIdentity: prepIdentity,
      packageName: args.packageName,
      contract: args.contract,
      mergeCommitSha: args.mergeCommitSha,
      deliveryPolicySnapshot: args.deliveryPolicySnapshot,
    });
    await client.query(
      `UPDATE runs SET status = $2, review_entered_at = now(), ended_at = CASE WHEN $2 = 'Done' THEN now() ELSE NULL END WHERE id = $1`,
      [runId, args.finalStatus],
    );
    if (args.finalStatus === "Done") {
      await client.query(
        `UPDATE task_launch_intents SET state = 'settled', state_version = 4, terminal_outcome = 'Done' WHERE id = $1`,
        [intentId],
      );
    }
  });

  return { runId, intentId };
}

export async function seedCorrectionAgent(
  ctx: LaunchContinuationContext,
  runnerOverrideId: string | null = ctx.fixture.runnerId,
) {
  const { database, fixture, root } = ctx;
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { mkdir, writeFile: writeFileFs } = await import("node:fs/promises");
  const execFileAsync = promisify(execFile);
  const { AGENT_TASK_CONTRACT_SHA256, buildAgentTaskContract } = await import(
    "@/lib/run-results/agent-task-schema"
  );
  const { agentProjectLinks, packageInstalls, projectPackageAttachments } =
    await import("@/lib/db/schema");

  const pkgDir = path.join(root, `pkg-dac08-${randomUUID().slice(0, 8)}`);
  const agentDir = path.join(pkgDir, "maister-agents");

  await mkdir(agentDir, { recursive: true });
  await writeFileFs(
    path.join(pkgDir, "maister-package.yaml"),
    "schemaVersion: 1\nname: team-dac08\nversion: 1.0.0\n",
  );
  await writeFileFs(
    path.join(agentDir, "dev.md"),
    "---\nname: Developer\ndescription: Code dev\nkind: code_delivery\nworkspace: worktree\nmode: session\ntriggers: [manual]\nrisk_tier: standard\nplatform_mcp: false\n---\nDeliver code.\n",
  );

  const pkgInstallId = randomUUID();
  const pkgName = `team-dac08-${randomUUID().slice(0, 6)}`;
  const devAgentId = `${pkgName}:dev`;
  const devLinkId = randomUUID();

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
  await database.db.insert(agents).values({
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
  });
  await database.db.insert(agentProjectLinks).values({
    id: devLinkId,
    projectId: fixture.projectId,
    agentId: devAgentId,
    enabled: true,
    taskParticipation: "manual",
    runnerOverrideId,
  });

  const headSha = (
    await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: fixture.repo })
  ).stdout.trim();
  const contract = buildAgentTaskContract();
  const principal = await interactiveTaskLaunchPrincipal();

  return {
    principal,
    contract,
    devLinkId,
    devAgentId,
    pkgInstallId,
    pkgName,
    headSha,
    AGENT_TASK_CONTRACT_SHA256,
  };
}

export async function prepareReviewReturn(
  ctx: LaunchContinuationContext,
  prepareCheckout?: (worktree: string) => Promise<void>,
  snapshotRef: (runId: string) => string = (id) => `refs/maister/rescue/${id}/1`,
) {
  const { database, fixture, root } = ctx;
  const {
    principal,
    contract,
    devLinkId,
    devAgentId,
    pkgInstallId,
    pkgName,
    headSha,
    AGENT_TASK_CONTRACT_SHA256,
  } = await seedCorrectionAgent(ctx);
  const { previewAgentTaskReturn } = await import(
    "@/lib/tasks/return-for-corrections"
  );
  const { POST } = await import("@/app/api/runs/[runId]/return/route");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFileAsync = promisify(execFile);
  const reviewTaskId = randomUUID();
  const revTaskNum = ctx.nextNumber();

  await insertAssignedTask(database.db, {
    id: reviewTaskId,
    projectId: fixture.projectId,
    number: revTaskNum,
    title: "Review task",
    prompt: "Implement step 1",
    status: "InFlight",
    revision: 1,
    assignedAgentLinkId: devLinkId,
    targetRevision: 1,
    targetSource: "explicit",
    qualificationInputRevision: 1,
  });
  const { runId: reviewRunId } = await seedPrimaryAgentRunForReturnTest(ctx, {
    taskId: reviewTaskId,
    taskNumber: revTaskNum,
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
      deliveryObligation: "code_delivery",
    },
    contract: contract as unknown as Record<string, unknown>,
    contractSha256: AGENT_TASK_CONTRACT_SHA256,
  });
  const reviewWt = path.join(root, `wt-dac08-rev-${reviewRunId.slice(0, 8)}`);

  await execFileAsync(
    "git",
    ["worktree", "add", "-b", `maister/${reviewRunId}`, reviewWt, headSha],
    { cwd: fixture.repo },
  );
  await prepareCheckout?.(reviewWt);
  await writeFile(path.join(reviewWt, "step1.txt"), "initial attempt\n");
  await execFileAsync("git", ["add", "step1.txt"], { cwd: reviewWt });
  await execFileAsync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "Attempt 1 work",
    ],
    { cwd: reviewWt },
  );
  const revSha = (
    await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: reviewWt })
  ).stdout.trim();
  const revRescue = snapshotRef(reviewRunId);

  await execFileAsync("git", ["update-ref", revRescue, revSha], {
    cwd: fixture.repo,
  });
  await database.db.insert(workspaces).values({
    id: randomUUID(),
    runId: reviewRunId,
    projectId: fixture.projectId,
    branch: `maister/${reviewRunId}`,
    worktreePath: reviewWt,
    parentRepoPath: fixture.repo,
    baseCommit: headSha,
    archivedBranch: revRescue,
    archivedCommit: revSha,
    archivedAt: new Date(),
    preservationOutcome: "snapshot_created",
    targetBranch: "main",
    promotionMode: "local_merge",
    promotionState: "none",
  });

  const revPreview = await previewAgentTaskReturn(database.db, principal, {
    runId: reviewRunId,
    instructions: "Refine step 1 before merging",
  });
  const reviewKey = randomUUID();
  const { host, origin } = new URL(process.env.AUTH_URL || "http://localhost");
  const body = JSON.stringify({
    expectedPreviewDigest: revPreview.previewDigest,
    expectedTaskRevision: revPreview.taskRevision,
    expectedTargetRevision: revPreview.targetRevision,
    instructions: "Refine step 1 before merging",
  });
  const statuses: number[] = [];
  const submit = async () => {
    const response = await POST(
      new NextRequest(`${origin}/api/runs/${reviewRunId}/return`, {
        method: "POST",
        body,
        headers: {
          host,
          origin,
          "idempotency-key": reviewKey,
          "content-type": "application/json",
        },
      }),
      { params: Promise.resolve({ runId: reviewRunId }) },
    );

    statuses.push(response.status);

    return response.json();
  };

  return { statuses, reviewRunId, reviewWt, submit };
}

export async function prepareCorrectionSource(ctx: LaunchContinuationContext) {
  const { database, fixture, root } = ctx;
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFileAsync = promisify(execFile);
  const { previewAgentTaskReturn, submitAgentTaskReturn } = await import(
    "@/lib/tasks/return-for-corrections"
  );
  const {
    principal,
    contract,
    devLinkId,
    devAgentId,
    pkgInstallId,
    pkgName,
    headSha,
    AGENT_TASK_CONTRACT_SHA256,
  } = await seedCorrectionAgent(ctx);

  // 1. Seed preserved snapshot ref and remove original worktree -> successor still reconstructs fresh isolated worktree from preserved commit!
  const taskId = randomUUID();
  const taskNum9 = ctx.nextNumber();

  await insertAssignedTask(database.db, {
    id: taskId,
    projectId: fixture.projectId,
    number: taskNum9,
    title: "Preserved reconstruct",
    prompt: "Base task prompt",
    status: "InFlight",
    revision: 1,
    assignedAgentLinkId: devLinkId,
    targetRevision: 1,
    targetSource: "explicit",
    qualificationInputRevision: 1,
  });
  const { runId: predRunId } = await seedPrimaryAgentRunForReturnTest(ctx, {
    taskId,
    taskNumber: taskNum9,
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
      deliveryObligation: "code_delivery",
    },
    contract: contract as unknown as Record<string, unknown>,
    contractSha256: AGENT_TASK_CONTRACT_SHA256,
  });
  const predWt = path.join(root, `wt-dac09-pred-${predRunId.slice(0, 8)}`);

  await execFileAsync(
    "git",
    ["worktree", "add", "-b", `maister/${predRunId}`, predWt, headSha],
    { cwd: fixture.repo },
  );
  await writeFile(
    path.join(predWt, "preserved-fix.txt"),
    "preserved payload from attempt 1\n",
  );
  await execFileAsync("git", ["add", "preserved-fix.txt"], { cwd: predWt });
  await execFileAsync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "Preserved unpublished work",
    ],
    { cwd: predWt },
  );
  const preservedSha = (
    await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: predWt })
  ).stdout.trim();
  const rescueRef = `refs/maister/rescue/${predRunId}/1`;

  await execFileAsync("git", ["update-ref", rescueRef, preservedSha], {
    cwd: fixture.repo,
  });
  // Remove original worktree to prove successor reconstructs independently from preserved ref!
  await execFileAsync("git", ["worktree", "remove", "--force", predWt], {
    cwd: fixture.repo,
  });
  await database.db.insert(workspaces).values({
    id: randomUUID(),
    runId: predRunId,
    projectId: fixture.projectId,
    branch: `maister/${predRunId}`,
    worktreePath: predWt,
    parentRepoPath: fixture.repo,
    baseCommit: headSha,
    archivedBranch: rescueRef,
    archivedCommit: preservedSha,
    archivedAt: new Date(),
    preservationOutcome: "snapshot_created",
    removalKind: "archive",
    removedAt: new Date(),
    targetBranch: "main",
    promotionMode: "local_merge",
    promotionState: "none",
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
      predRunId,
      contract.schemaRef,
      AGENT_TASK_CONTRACT_SHA256,
      devAgentId,
      JSON.stringify({
        schemaVersion: 1,
        outcome: "complete",
        summary: "Draft fix implemented",
        work: {
          summary: "Added preserved-fix.txt",
          changedPaths: ["preserved-fix.txt"],
        },
        verification: { reportedChecks: [] },
        limitations: [],
      }),
      180,
    ],
  );

  const preview = await previewAgentTaskReturn(database.db, principal, {
    runId: predRunId,
    instructions: "Complete edge-case handling on preserved-fix.txt",
  });
  const submit = () =>
    submitAgentTaskReturn(
      database.db,
      principal,
      {
        runId: predRunId,
        expectedPreviewDigest: preview.previewDigest,
        expectedTaskRevision: preview.taskRevision,
        expectedTargetRevision: preview.targetRevision,
        instructions: "Complete edge-case handling on preserved-fix.txt",
      },
      randomUUID(),
    );

  return {
    submit,
    predRunId,
    predWt,
    taskId,
    taskNum9,
    pkgInstallId,
    pkgName,
    devLinkId,
    devAgentId,
    headSha,
    preservedSha,
    principal,
    contract,
  };
}

export async function prepareFreshCorrection(ctx: LaunchContinuationContext) {
  const { database, fixture, root } = ctx;
  const { loadApprovedReturnForCorrectionsPromptBlock } = await import(
    "@/lib/tasks/return-for-corrections"
  );
  const {
    submit,
    predRunId,
    predWt,
    taskId,
    taskNum9,
    pkgInstallId,
    pkgName,
    devLinkId,
    devAgentId,
    headSha,
    preservedSha,
    principal,
    contract,
  } = await prepareCorrectionSource(ctx);
  const transferred = await submit();
  const prepared = await prepareTaskLaunchIntent(
    database.db,
    transferred.receipt.intentId,
  );

  const { verifyAcceptedWorktreeCheckout } = await import(
    "@/lib/agents/session-workspace-prep"
  );
  const { projects: projectsTable } = await import("@/lib/db/schema");
  const [projectRow] = await database.db
    .select()
    .from(projectsTable)
    .where(eq(projectsTable.id, fixture.projectId));

  expect(prepared.runId).toBeTruthy();
  const succRunId = prepared.runId!;
  const [succRun] = await database.db
    .select()
    .from(runs)
    .where(eq(runs.id, succRunId));
  const [succWorkspace] = await database.db
    .select()
    .from(workspaces)
    .where(eq(workspaces.runId, succRunId));

  expect(succWorkspace.worktreePath).not.toBe(predWt);
  expect(succWorkspace.baseCommit).toBe(preservedSha);

  // Materialize isolated worktree through the real production checkout path!
  const materializedCommit = await verifyAcceptedWorktreeCheckout({
    db: database.db,
    run: {
      ...succRun,
      acpSessionId: null,
      runnerSnapshot: null,
      runnerId: fixture.runnerId,
      capabilityAgent: "claude",
      runnerResolutionTier: null,
    },
    runId: succRunId,
    cwd: succWorkspace.worktreePath!,
    project: projectRow,
    retryRecipe: null,
    preparation: null,
    preparationCommit: null,
  });

  expect(materializedCommit).toBe(preservedSha);
  const succHead = await gitIn(succWorkspace.worktreePath!, [
    "rev-parse",
    "HEAD",
  ]);

  expect(succHead).toBe(preservedSha);
  expect(
    await readFile(
      path.join(succWorkspace.worktreePath!, "preserved-fix.txt"),
      "utf8",
    ),
  ).toBe("preserved payload from attempt 1\n");

  // Prompt block carries bounded predecessor context without mutating task.prompt.
  const promptBlock = await loadApprovedReturnForCorrectionsPromptBlock(
    database.db,
    succRun,
  );

  expect(promptBlock).toContain("Draft fix implemented");
  expect(promptBlock).toContain(
    "Complete edge-case handling on preserved-fix.txt",
  );
  await expect(
    database.db.transaction(async (tx: Db) => {
      await tx
        .update(projectsTable)
        .set({ archivedAt: new Date() })
        .where(eq(projectsTable.id, fixture.projectId));

      return loadApprovedReturnForCorrectionsPromptBlock(tx, succRun);
    }),
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

  // A fresh correction starts at the old public head but has no permission
  // to advance it. Use the same task, template and repository for both Runs.
  const remote = path.join(root, `dac09-${succRunId}.git`);
  const predecessorBranch = resolveWorkspacePublishName({
    runId: predRunId,
    remote: "origin",
    requested: null,
    workspace: { branch: `maister/${predRunId}` },
    project: projectRow,
    task: { number: taskNum9, title: "Preserved reconstruct" },
    upstream: null,
  }).name;

  await gitIn(root, ["init", "--bare", "-b", "main", remote]);
  await gitIn(fixture.repo, ["remote", "add", "origin", remote]);
  try {
    await gitIn(fixture.repo, [
      "push",
      "origin",
      `${headSha}:refs/heads/main`,
      `${preservedSha}:refs/heads/${predecessorBranch}`,
    ]);
    const candidate = await commitFile(
      succWorkspace.worktreePath!,
      "correction.txt",
      "fix",
      "Review correction",
    );

    await database.db
      .update(runs)
      .set({
        status: "Review",
        promotionHold: null,
        reviewEnteredAt: new Date(),
        deliveryPolicySnapshot: {
          strategy: "publish_branch",
          push: "on_success",
          trigger: "auto_on_ready",
          targetBranch: "main",
          deliveryObligation: "code_delivery",
        },
      })
      .where(eq(runs.id, succRunId));
    await database.pool.query(
      `INSERT INTO run_results (
         id, run_id, revision, validity, schema_ref, schema_sha256, schema_version,
         producer_kind, producer_ref, value, value_bytes, engine_version
       ) SELECT $1, $2, revision, validity, schema_ref, schema_sha256, schema_version,
                producer_kind, producer_ref, value, value_bytes, engine_version
         FROM run_results WHERE run_id = $3`,
      [randomUUID(), succRunId, predRunId],
    );
    const state = await loadGitState({
      db: database.db,
      runId: succRunId,
      viewerUserId: fixture.userId,
      origin: "http://localhost",
    });

    expect(state.suggestedPublicBranch).toBe(
      `${predecessorBranch}-${succRunId.slice(0, 8)}`,
    );

    return {
      succRunId,
      succWorkspace,
      predRunId,
      taskId,
      predecessorBranch,
      candidate,
      remote,
      state,
      pkgInstallId,
      pkgName,
      devLinkId,
      devAgentId,
      headSha,
      preservedSha,
      principal,
      contract,
    };
  } catch (error) {
    await gitIn(fixture.repo, ["remote", "remove", "origin"]);
    throw error;
  }
}
