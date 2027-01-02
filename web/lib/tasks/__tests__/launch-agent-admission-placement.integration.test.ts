import type { ProjectAction } from "@/lib/authz";
import type { FakeExecutionHost } from "@/test-support/fake-execution-host";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { NextRequest } from "next/server";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { tasks, taskLaunchIntents, taskLaunchRequests, executionHostProjectReadiness, agentProjectLinks, runs, platformAcpRunners, projects, hitlRequests, workspaces } from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { budgetRestartPreviewSchema } from "@/lib/tasks/launch-budget-restart-contract";
import { previewBudgetRestart } from "@/lib/tasks/launch-budget-restart";
import { taskLaunchBodySchema } from "@/lib/tasks/launch-schema";
import { respondToHitl } from "@/lib/services/hitl";
import { createExecutionHosts } from "@/lib/execution-host";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { acceptInteractiveTaskLaunch, acceptInteractiveHelperAgentTaskLaunch, acceptAutomaticTaskLaunch, taskLaunchSettingsToken, acceptServerTaskLaunch, serverTaskLaunchRequest } from "@/lib/tasks/launch-intent";
import { taskLaunchOptionsSnapshot } from "@/lib/tasks/launch-options";
import { prepareTaskQualification } from "@/lib/tasks/qualification";
import { qualificationFixture } from "@/test-support/task-qualification";
import { tokenTaskLaunchPrincipal } from "@/lib/tasks/launch-token";
import { issueToken } from "@/lib/tokens/issue";
import { GET as taskLaunchOptions } from "@/app/api/task-launch-intents/options/route";
import { TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE } from "@/lib/tasks/launch-v2-receipt";
import { acceptVersionedInteractiveHelperTaskLaunch, acceptVersionedInteractiveTaskLaunch, acceptVersionedTokenTaskLaunch, taskLaunchV2Preview, cancelVersionedInteractiveTaskLaunch } from "@/lib/tasks/launch-v2";
import { reconcilePendingTaskLaunchSources } from "@/lib/tasks/launch-v2-source";
import { prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { insertAssignedTask } from "@/test-support/assigned-task";
import { mkdtempReal } from "@/test-support/worktree-test-root";
import { startMainPostgresTestDb, type StartedPostgresTestDb } from "@/test-support/pg-container";
import { git } from "@/test-support/git-fixture";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";

import {
  seedLaunchAgentAdmissionSuite,
  settleLaunchFixture,
  teardownLaunchAgentAdmissionSuite,
  type LaunchAgentAdmissionContext,
  type LaunchAgentAdmissionFixture,
  assignedNoneHelperRequest as assignedNoneHelperRequestForCtx,
  launchTaskInput as launchTaskInputForCtx,
  request as requestForCtx,
  enableOutboundPlacement as enableOutboundPlacementForCtx,
  assertVersionedRetryEnvelope as assertVersionedRetryEnvelopeForDb,
  assertRetryPromptAcknowledged as assertRetryPromptAcknowledgedForDb,
  assertRemotePromptAcknowledged as assertRemotePromptAcknowledgedForDb,
  attachReportAgent as attachReportAgentForCtx,
  fixedReportTask as fixedReportTaskForCtx,
  boardOptionsContract,
  assignedDeliveryTask as assignedDeliveryTaskForCtx,
} from "./helpers/launch-agent-admission-fixtures";

let database: StartedPostgresTestDb;
let root: string;
let fixture: LaunchAgentAdmissionFixture;
let previousRoot: string | undefined;
let previousRuntimeRoot: string | undefined;
let fake: FakeExecutionHost;

vi.mock("@/lib/authz", async (original) => ({
  ...(await original<typeof import("@/lib/authz")>()),
  requireActiveSession: async () => ({ id: fixture.userId }),
  requireProjectAction: async (projectId: string, action: ProjectAction) => {
    await assertTaskLaunchUserAuthority(
      database.db,
      projectId,
      fixture.userId,
      [action],
    );

    return { role: "admin" };
  },
}));
vi.mock("@/lib/db/client", async (original) => ({
  ...(await original<typeof import("@/lib/db/client")>()),
  getDb: () => database.db,
}));
vi.mock("@/lib/tasks/launch-wake", () => ({
  wakeAcceptedTaskLaunch: vi.fn(),
  wakeTaskLaunchQueue: vi.fn(),
}));

function ctx(): LaunchAgentAdmissionContext {
  return { database, root, fixture, fake };
}

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "task_agent_admission_placement",
  });
  root = await mkdtempReal("task-agent-admission-placement-");
  previousRoot = process.env.MAISTER_WORKTREES_ROOT;
  process.env.MAISTER_WORKTREES_ROOT = path.join(root, "worktrees");
  previousRuntimeRoot = process.env.MAISTER_RUNTIME_ROOT;
  process.env.MAISTER_RUNTIME_ROOT = root;
  ({ fixture, fake } = await seedLaunchAgentAdmissionSuite(database, root));
}, 180_000);

afterEach(async () => {
  await settleLaunchFixture(ctx());
});

afterAll(async () => {
  await teardownLaunchAgentAdmissionSuite(
    { database, root, fake },
    previousRoot,
    previousRuntimeRoot,
  );
});

const assignedNoneHelperRequest = () => assignedNoneHelperRequestForCtx(ctx());
const launchTaskInput = () => launchTaskInputForCtx(ctx());
const request = (workspace: "none" | "repo_read" | "worktree") => requestForCtx(ctx(), workspace);
const enableOutboundPlacement = (resources: AsyncDisposableStack, omitOperations: string[]) => enableOutboundPlacementForCtx(ctx(), resources, omitOperations);
const assertVersionedRetryEnvelope = (intentId: string) => assertVersionedRetryEnvelopeForDb(database, intentId);
const assertRetryPromptAcknowledged = (runId: string, pair: Parameters<typeof assertRetryPromptAcknowledgedForDb>[2]) => assertRetryPromptAcknowledgedForDb(database, runId, pair);
const assertRemotePromptAcknowledged = (runId: string, pair: Parameters<typeof assertRemotePromptAcknowledgedForDb>[2]) => assertRemotePromptAcknowledgedForDb(database, runId, pair);
const attachReportAgent = (workspace: "none" | "repo_read", sourceBranch?: string) => attachReportAgentForCtx(ctx(), workspace, sourceBranch);
const fixedReportTask = () => fixedReportTaskForCtx(ctx());
const assignedDeliveryTask = () => assignedDeliveryTaskForCtx(ctx());

it("refuses a conflicting base before accepting a fixed repo_read source", async () => {
  const { db } = database;
  const { task, agentId, alternateBranch } = await fixedReportTask();
  const taskId = task.id;
  const { GET } = await import("@/app/api/runs/launch-options/route");
  const response = await GET(new NextRequest(`http://localhost/api/runs/launch-options?taskId=${taskId}`));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    defaultBaseBranch: "main", assignedAgent: { baseBranchFixed: true, workspace: "repo_read" },
  });
  const preview = await taskLaunchOptionsSnapshot(db, fixture.projectId, { taskId });
  const principal = await interactiveTaskLaunchPrincipal();
  const submit = (baseBranch: string) => acceptInteractiveTaskLaunch(db, principal, {
    taskId, agentId, workspace: "repo_read", baseBranch,
    expectedTaskRevision: task.revision, expectedTargetRevision: task.targetRevision,
    expectedSettingsToken: preview.settingsToken,
  }, randomUUID());
  await expect(submit(alternateBranch)).rejects.toMatchObject({
    code: "PRECONDITION", details: { reason: "launch_target_unavailable" },
  });
  const accepted = await submit("main");
  expect(accepted.snapshot.baseCommit).toBe(await git(fixture.repo, "rev-parse", "main"));
  expect(await prepareTaskLaunchIntent(db, accepted.intentId)).toMatchObject({ state: "run_bound" });
});

it("refuses a deleted fixed report source even with a valid destination", async () => {
  const { db } = database;
  const source = `report-source-${randomUUID()}`;
  const link = await attachReportAgent("repo_read", source);
  const task = await insertAssignedTask(db, {
    ...(await launchTaskInput()),
    assignedAgentLinkId: link.id, targetRevision: 1, targetSource: "explicit", targetBranch: "main",
  });
  const taskId = task.id;

  await git(fixture.repo, "branch", source, "main");
  const preview = await taskLaunchOptionsSnapshot(db, fixture.projectId, { taskId });
  await git(fixture.repo, "branch", "-d", source);
  const { GET } = await import("@/app/api/runs/launch-options/route");
  const response = await GET(new NextRequest(`http://localhost/api/runs/launch-options?taskId=${taskId}`));
  expect(response.status).toBe(200);
  const options = await response.json();
  const { validate } = await boardOptionsContract();
  expect(validate(options), JSON.stringify(validate.errors)).toBe(true);
  expect(options).toMatchObject({
    defaultBaseBranch: source, defaultTargetBranch: "main",
    branches: expect.arrayContaining(["main"]),
    settingsToken: null,
    launchability: { launchable: false, reason: "launch_target_unavailable" },
  });

  const refusal = { code: "PRECONDITION", details: { reason: "launch_target_unavailable" } };
  await expect(taskLaunchOptionsSnapshot(db, fixture.projectId, { taskId })).rejects.toMatchObject(refusal);
  await expect(acceptInteractiveTaskLaunch(db, await interactiveTaskLaunchPrincipal(), {
    taskId, agentId: link.agentId, workspace: "repo_read",
    expectedTaskRevision: task.revision, expectedTargetRevision: task.targetRevision,
    expectedSettingsToken: preview.settingsToken,
  }, randomUUID())).rejects.toMatchObject(refusal);
});

it.each(["none", "repo_read"] as const)("reports unsupported session resume for a %s primary on both preview surfaces", async (workspace) => {
  const { db } = database;
  const link = await attachReportAgent(workspace);
  const runnerId = randomUUID();
  await db.insert(platformAcpRunners).values(testPlatformRunnerRow(runnerId, "opencode"));
  await db.update(agentProjectLinks).set({ runnerOverrideId: runnerId }).where(eq(agentProjectLinks.id, link.id));
  const { id: taskId } = await insertAssignedTask(db, {
    ...(await launchTaskInput()),
    assignedAgentLinkId: link.id, targetRevision: 1, targetSource: "explicit",
  });
  const { GET } = await import("@/app/api/runs/launch-options/route");
  const response = await GET(new NextRequest(`http://localhost/api/runs/launch-options?taskId=${taskId}`));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    assignedAgent: { workspace, eligible: true, continuationSupport: "resume_unsupported" },
    settingsToken: expect.any(String),
  });
  const preview = await taskLaunchOptionsSnapshot(db, fixture.projectId, { taskId });
  expect(preview.target?.continuationSupport).toMatchObject({
    writableResumeSupported: false, notice: expect.any(String),
  });
});

it("prepares the fixed repo_read source on the selected supervisor only after a matching request", async () => {
  const { db } = database;
  const { task, alternateBranch } = await fixedReportTask();
  await using resources = new AsyncDisposableStack();
  const pair = await enableOutboundPlacement(resources, []);
  const placement = { kind: "pinned", executionHostId: pair.hostId } as const;
  const preview = await taskLaunchV2Preview(db, task.id, { placement });
  const principal = await interactiveTaskLaunchPrincipal();
  const submit = (baseBranch: string) => acceptVersionedInteractiveTaskLaunch(db, principal, {
    taskId: task.id, placement, baseBranch,
    expectedTaskRevision: preview.taskRevision, expectedTargetRevision: preview.targetRevision,
    expectedSettingsToken: preview.settingsToken,
  }, randomUUID());
  await expect(submit(alternateBranch)).rejects.toMatchObject({
    code: "PRECONDITION", details: { reason: "launch_target_unavailable" },
  });
  const receipt = await submit("main");
  expect(receipt.kind).toBe("pendingSource");
  await reconcilePendingTaskLaunchSources(db);
  const bound = await prepareTaskLaunchIntent(db, receipt.requestId);
  if (!bound.runId) throw new Error(`Read-only agent did not bind: ${bound.reason}`);
  await assertRemotePromptAcknowledged(bound.runId, pair);
  const [intent] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, receipt.requestId));
  expect(intent.settingsSnapshot).toMatchObject({
    workspace: "repo_read", baseBranch: "main", baseCommit: await git(fixture.repo, "rev-parse", "main"),
    agentSnapshot: { workspaceRef: "main" },
  });
});

it("keeps outbound helper placement through detailed preview and admission with an unknown local runner", async () => {
  const { db } = database;
  const { taskId, agentId, runnerId } = await request("worktree");
  await using resources = new AsyncDisposableStack();
  const pair = await enableOutboundPlacement(resources, []);
  const [runner] = await db.select().from(platformAcpRunners).where(eq(platformAcpRunners.id, runnerId));
  resources.defer(async () => {
    await db.update(platformAcpRunners).set({ readinessStatus: runner.readinessStatus }).where(eq(platformAcpRunners.id, runnerId));
  });
  await db.update(platformAcpRunners).set({ readinessStatus: "Unknown" }).where(eq(platformAcpRunners.id, runnerId));
  await db.update(projects).set({ executionHostAutoPlacement: false }).where(eq(projects.id, fixture.projectId));
  const selection = { taskId, agentId, runnerId, workspace: "worktree" } as const;
  const principal = await interactiveTaskLaunchPrincipal();

  for (const placement of [{ kind: "pinned", executionHostId: pair.hostId }, { kind: "anyEligible" }] as const) {
    const query = new URLSearchParams({
      ...selection, helper: "1", placement: placement.kind,
      ...(placement.kind === "pinned" ? { executionHostId: placement.executionHostId } : {}),
    });
    const preview = async (accept: string) => {
      const response = await taskLaunchOptions(new Request(`https://maister.test/api/task-launch-intents/options?${query}`, {
        headers: { Accept: accept },
      }));
      const body = await response.json();

      expect(response.status, body.details?.reason).toBe(200);
      return body;
    };
    const compact = await preview(TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE);
    const details = await preview(`${TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE}, application/json`);

    expect(compact.placement).toEqual(placement);
    expect(details).toMatchObject({
      placementV2: placement, settingsToken: compact.settingsToken, taskRevision: compact.taskRevision,
      target: { runnerIds: [runnerId], runners: expect.arrayContaining([expect.objectContaining({ id: runnerId })]) },
    });
    const receipt = await acceptVersionedInteractiveHelperTaskLaunch(db, principal, {
      ...selection, placement, expectedTaskRevision: details.taskRevision, expectedSettingsToken: details.settingsToken,
    }, randomUUID());

    expect(receipt).toMatchObject({ kind: "pendingSource", placement });
    if (placement.kind === "pinned") {
      await cancelVersionedInteractiveTaskLaunch(db, principal, receipt.requestId, receipt.stateVersion, randomUUID());
      continue;
    }
    await reconcilePendingTaskLaunchSources(db);
    const bound = await prepareTaskLaunchIntent(db, receipt.requestId);

    if (!bound.runId) throw new Error(`Outbound helper did not bind: ${bound.reason}`);
    await assertRemotePromptAcknowledged(bound.runId, pair);
    const [intent] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, receipt.requestId));

    expect(intent.preparationIdentity).toMatchObject({ executionHostId: pair.hostId });
  }
});

it("uses the placement catalog when an assigned agent's runner is unknown locally", async () => {
  const db = database.db;
  const { taskId, link } = await assignedDeliveryTask();
  await using resources = new AsyncDisposableStack();
  const pair = await enableOutboundPlacement(resources, []);
  const { taskLaunchPolicyNeutralPreview } = await import("@/lib/tasks/launch-resolution");
  const [runner] = await db.select().from(platformAcpRunners).where(eq(platformAcpRunners.id, fixture.runnerId));

  try {
    await db.update(agentProjectLinks).set({ taskParticipation: "manual" }).where(eq(agentProjectLinks.id, link.id));
    await db.update(platformAcpRunners).set({ readinessStatus: "Unknown" }).where(eq(platformAcpRunners.id, fixture.runnerId));
    for (const placement of [{ kind: "anyEligible" }, { kind: "pinned", executionHostId: pair.hostId }] as const) {
      const preview = await taskLaunchPolicyNeutralPreview(db, taskId, { placement });
      expect(preview.resolvedAgentId).toBe(link.agentId);
      expect(preview.isolationSlots[0]?.runner?.id).toBe(fixture.runnerId);
    }
    await db.update(projects).set({ executionHostAutoPlacement: false }).where(eq(projects.id, fixture.projectId));
    const { GET } = await import("@/app/api/runs/launch-options/route");
    const preview = async (query: Record<string, string>) => {
      const params = new URLSearchParams({ taskId, ...query });
      const response = await GET(new NextRequest(`https://maister.test/api/runs/launch-options?${params}`));
      const options = await response.json();
      expect(response.status, JSON.stringify(options)).toBe(200);
      return options;
    };
    expect(await preview({})).toMatchObject({
      assignedAgent: { eligible: false },
      settingsToken: null,
      enrolledChoices: expect.arrayContaining([expect.objectContaining({ id: pair.hostId })]),
    });
    const placement = { kind: "pinned" as const, executionHostId: pair.hostId };
    const selected = await preview({ executionHostId: pair.hostId, runnerId: fixture.runnerId });
    expect(selected).toMatchObject({
      assignedAgent: { eligible: true, runnerId: fixture.runnerId }, placementV2: placement,
      selectedHostRunner: { id: pair.hostId, readiness: "ready" },
      taskAgents: expect.arrayContaining([expect.objectContaining({ linkId: link.id, eligible: true })]),
      settingsToken: expect.any(String),
    });
    const principal = await interactiveTaskLaunchPrincipal();
    const receipt = await acceptVersionedInteractiveTaskLaunch(db, principal, {
      taskId, placement, runnerId: fixture.runnerId,
      expectedTaskRevision: selected.task.revision, expectedTargetRevision: selected.task.targetRevision,
      expectedSettingsToken: selected.settingsToken,
    }, randomUUID());
    expect(receipt.kind).toBe("pendingSource");
    await cancelVersionedInteractiveTaskLaunch(db, principal, receipt.requestId, receipt.stateVersion, randomUUID());
    await db.update(platformAcpRunners).set({ readinessStatus: "Ready" }).where(eq(platformAcpRunners.id, fixture.runnerId));
    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.update(executionHostProjectReadiness).set({ reason: "git_source_unavailable" })
        .where(eq(executionHostProjectReadiness.hostId, pair.hostId));
    });
    expect(await preview({ executionHostId: pair.hostId })).toMatchObject({
      placementV2: placement,
      selectedHostRunner: { id: pair.hostId, readiness: "git_source_unavailable" },
    });
  } finally {
    await db.update(platformAcpRunners).set({ readinessStatus: runner.readinessStatus }).where(eq(platformAcpRunners.id, fixture.runnerId));
    await db.update(agentProjectLinks).set({ taskParticipation: link.taskParticipation }).where(eq(agentProjectLinks.id, link.id));
  }
});

it("keeps the pinned host during automatic admission when local runner readiness changes", async () => {
  const db = database.db;
  const { projectId, userId, runnerId } = fixture;
  const { taskId, link } = await assignedDeliveryTask();
  const [project] = await db.select().from(projects).where(eq(projects.id, projectId));
  const [runner] = await db.select().from(platformAcpRunners).where(eq(platformAcpRunners.id, runnerId));
  await using resources = new AsyncDisposableStack();
  resources.defer(async () => {
    await db.update(platformAcpRunners).set({ readinessStatus: runner.readinessStatus }).where(eq(platformAcpRunners.id, runnerId));
    await db.update(agentProjectLinks).set({ taskParticipation: link.taskParticipation }).where(eq(agentProjectLinks.id, link.id));
    await db.update(projects).set({ taskQueueSettings: project.taskQueueSettings }).where(eq(projects.id, projectId));
  });
  await db.update(projects).set({ taskQueueSettings: { allowAgentAutoLaunch: true } }).where(eq(projects.id, projectId));
  const [automatic] = await db.update(agentProjectLinks).set({ taskParticipation: "automatic" })
    .where(eq(agentProjectLinks.id, link.id)).returning();
  const assessment = await prepareTaskQualification(db, {
    projectId, taskId, author: { kind: "user", identity: userId, userId },
    request: {
      requestKey: randomUUID(), expectedInputRevision: 1, expectedQualificationRevision: null,
      qualification: qualificationFixture(),
      routing: { targetKind: "agent", attachmentId: link.id, expectedLinkRevision: automatic.linkRevision, enqueue: true },
    },
  });
  await db.transaction(assessment.apply);
  const pair = await enableOutboundPlacement(resources, []);
  await db.update(projects).set({ executionHostAutoPlacement: false }).where(eq(projects.id, projectId));
  await db.update(platformAcpRunners).set({ readinessStatus: "Unknown" }).where(eq(platformAcpRunners.id, runnerId));
  const token = await issueToken({
    projectId, name: "automatic placement", tokenKind: "user", ownerUserId: userId, scopes: ["runs:launch"],
  }, db);
  const principal = await tokenTaskLaunchPrincipal(db, token.secret);
  const placement = { kind: "pinned" as const, executionHostId: pair.hostId };
  const preview = await taskLaunchV2Preview(db, taskId, { placement });
  const receipt = await acceptVersionedTokenTaskLaunch(db, principal, {
    taskId, placement, expectedTaskRevision: preview.taskRevision, expectedTargetRevision: preview.targetRevision,
    expectedSettingsToken: preview.settingsToken,
  }, randomUUID(), async () => {});
  expect(receipt.kind).toBe("pendingSource");
  await reconcilePendingTaskLaunchSources(db);
  const [accepted] = await db.select().from(taskLaunchRequests).where(eq(taskLaunchRequests.id, receipt.requestId));
  expect(accepted, JSON.stringify(accepted.terminalWitness)).toMatchObject({ state: "accepted", policyHostId: pair.hostId });
  const bound = await prepareTaskLaunchIntent(db, receipt.requestId);
  if (!bound.runId) throw new Error(`Pinned agent did not bind: ${bound.reason}`);
  await assertRemotePromptAcknowledged(bound.runId, pair);
  const [intent] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, receipt.requestId));
  expect(intent).toMatchObject({
    preparationIdentity: { executionHostId: pair.hostId },
    dispatchCommittedAt: expect.any(Date),
    dispatchReceipt: { runId: bound.runId, addressedPreparation: { workspaceId: expect.any(String) } },
  });
});

it.each(["legacy", "versioned"])("restarts a real NONE agent through a fresh scoped manual intent without Git or synthetic qualification (%s)", async (placement) => {
  await using resources = new AsyncDisposableStack();
  const previousCap = process.env.MAISTER_MAX_CONCURRENT_AGENTS;
  const sourceController = new AbortController();
  let sourceDrive: Promise<void> | undefined;
  let sourceRunId: string | undefined;

  process.env.MAISTER_MAX_CONCURRENT_AGENTS = "4";
  await database.db
    .update(projects)
    .set({ repoPath: path.join(root, "unavailable-budget-repository") })
    .where(eq(projects.id, fixture.projectId));
  try {
    const body = await assignedNoneHelperRequest();
    const principal = await interactiveTaskLaunchPrincipal();
    const original = await acceptInteractiveHelperAgentTaskLaunch(
      database.db,
      principal,
      body,
      randomUUID(),
    );
    const bound = await prepareTaskLaunchIntent(database.db, original.intentId);

    if (!bound.runId)
      throw new Error(`NONE budget source did not bind: ${bound.reason}`);
    const runId = bound.runId;

    sourceRunId = runId;
    const { tryStartRun } = await import("@/lib/scheduler");
    const { startAgentSession } = await import("@/lib/agents/launch");

    expect((await tryStartRun(runId, { db: database.db })).started).toBe(true);
    fake.setPromptBehavior(() => new Promise(() => {}));
    sourceDrive = startAgentSession(runId, {
      db: database.db,
      signal: sourceController.signal,
    });
    await expect
      .poll(
        () =>
          fake
            .callsOf("sendPrompt")
            .some((call) => call.envelope?.fence.runId === runId),
        { timeout: 10_000 },
      )
      .toBe(true);
    await database.db
      .update(runs)
      .set({ status: "NeedsInput" })
      .where(eq(runs.id, runId));
    const hitlRequestId = randomUUID();

    await database.db.insert(hitlRequests).values({
      id: hitlRequestId,
      runId,
      stepId: "agent",
      kind: "budget_breach",
      prompt: "Decide on the budget",
      schema: {
        kind: "budget_breach",
        scope: "run",
        meter: "tokens",
        current: 120,
        limit: 100,
        decisions: ["raise", "abandon"],
      },
    });
    const firstPreview = await previewBudgetRestart(
      database.db,
      principal,
      runId,
      hitlRequestId,
    );
    expect(budgetRestartPreviewSchema.parse(firstPreview)).toEqual(firstPreview);
    const removeDrift = fake.onCall("checkpointSession", async () => {
      await database.db
        .update(tasks)
        .set({
          prompt: "Updated during checkpoint; requires a new decision",
          revision: sql`${tasks.revision}+1`,
        })
        .where(eq(tasks.id, body.taskId));
    });

    try {
      await expect(
        respondToHitl(
          {
            runId,
            hitlRequestId,
            body: { optionId: "restart", restartLaunch: firstPreview.request },
          },
          { kind: "user", userId: fixture.userId, label: "Fixture user" },
          { db: database.db, restartPrincipal: principal },
        ),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "launch_input_changed" },
      });
    } finally {
      removeDrift();
    }
    const [paused] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, runId));
    const [failedClaim] = await database.db
      .select()
      .from(hitlRequests)
      .where(eq(hitlRequests.id, hitlRequestId));

    expect(["NeedsInput", "NeedsInputIdle"]).toContain(paused.status);
    expect(failedClaim).toMatchObject({
      respondedAt: null,
      response: { stage: "failed", restartLaunch: firstPreview.request },
    });
    expect(
      await database.db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.taskId, body.taskId)),
    ).toHaveLength(1);
    const pair = placement === "versioned" ? await enableOutboundPlacement(resources, ["resolveWorkspaceRevision"]) : null;
    const preview = await previewBudgetRestart(
      database.db,
      principal,
      runId,
      hitlRequestId,
    );

    expect(preview.prompt).toContain("Updated during checkpoint");
    expect(preview.request.expectedTaskRevision).toBe(
      firstPreview.request.expectedTaskRevision + 1,
    );
    const before = fake.callsOf("createSession").length;
    const response = await respondToHitl(
      {
        runId,
        hitlRequestId,
        body: { optionId: "restart", restartLaunch: preview.request },
      },
      { kind: "user", userId: fixture.userId, label: "Fixture user" },
      { db: database.db, restartPrincipal: principal },
    );
    const receipt = await response.json();

    await sourceDrive;

    expect(response.status).toBe(202);
    expect(receipt).toMatchObject({
      state: "restart_queued",
      runStatus: "Failed",
    });
    expect(fake.callsOf("createSession")).toHaveLength(before);
    if (placement === "versioned") await assertVersionedRetryEnvelope(receipt.intentId);
    const successor = await prepareTaskLaunchIntent(
      database.db,
      receipt.intentId,
    );

    if (!successor.runId)
      throw new Error(
        `NONE budget successor did not bind: ${successor.reason}`,
      );
    const [intent] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, receipt.intentId));
    const [next] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, successor.runId));

    expect(intent).toMatchObject({
      basis: { kind: "manual", userId: fixture.userId },
      operation: "retry",
      launchSource: "retry",
      sourceRunId: runId,
      settingsSnapshot: {
        kind: "agent",
        workspace: "none",
        baseCommit: null,
        serverExecution: {
          kind: "budget_restart",
          execution: { agentId: body.agentId },
        },
      },
    });
    expect(next).toMatchObject({
      agentId: body.agentId,
      agentWorkspace: "none",
      deliveryPolicySnapshot: {
        deliveryObligation: paused.deliveryPolicySnapshot?.deliveryObligation,
        targetBranchOrigin: expect.any(String),
        targetBranch: paused.deliveryPolicySnapshot?.targetBranch,
      },
      taskLaunchIntentId: intent.id,
      taskAdmissionSnapshot: {
        version: 2,
        basis: "manual",
        qualificationId: null,
      },
    });
    expect(next.triggerPayload).toMatchObject({
      kind: "budget_restart",
      oldRunId: runId,
      hitlRequestId,
    });
    expect(next.executionRole).toBe("auxiliary");
    if (pair) await assertRetryPromptAcknowledged(next.id, pair);
    else expect(
      await database.db
        .select()
        .from(workspaces)
        .where(eq(workspaces.runId, next.id)),
    ).toHaveLength(0);
  } finally {
    // A failed preview leaves a live budget gate. Release the observer even
    // when the test exits before a successful restart terminalizes its Run.
    sourceController.abort();
    fake.setPromptBehavior(async () => ({
      stopReason: "end_turn",
      meta: null,
    }));
    if (previousCap === undefined)
      delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
    else process.env.MAISTER_MAX_CONCURRENT_AGENTS = previousCap;
    await database.db
      .update(projects)
      .set({ repoPath: fixture.repo })
      .where(eq(projects.id, fixture.projectId));
    if (sourceRunId) {
      const session = await loadActiveRunSession(database.db, sourceRunId);

      if (
        session?.hostSessionId &&
        fake.sessions.get(session.hostSessionId)?.status === "live"
      ) {
        const client = await createExecutionHosts({ db: database.db }).forRun(
          sourceRunId,
          { teardown: true },
        );

        await client.checkpoint(session.hostSessionId);
      }
    }
    await sourceDrive;
  }
});

it("binds a current accepted automatic NONE target with real qualification evidence and no execution SHA", async () => {
  const { prepareTaskQualification } =
    await import("@/lib/tasks/qualification");
  const { qualificationFixture } =
    await import("@/test-support/task-qualification");
  const previousCap = process.env.MAISTER_MAX_CONCURRENT_AGENTS;

  process.env.MAISTER_MAX_CONCURRENT_AGENTS = "8";
  try {
    const body = await request("none");
    const assessment = await prepareTaskQualification(database.db, {
      projectId: fixture.projectId,
      taskId: body.taskId,
      author: {
        kind: "user",
        identity: fixture.userId,
        userId: fixture.userId,
      },
      request: {
        requestKey: randomUUID(),
        expectedInputRevision: 1,
        expectedQualificationRevision: null,
        qualification: qualificationFixture(),
        enqueue: false,
      },
    });

    await database.db.transaction(assessment.apply);
    await database.db
      .update(tasks)
      .set({
        launchMode: "auto",
        launchIntent: "triage_then_launch",
        triageStatus: "triaged",
        triageFlagOrigin: null,
      })
      .where(eq(tasks.id, body.taskId));
    const [task] = await database.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, body.taskId));
    const accepted = await acceptAutomaticTaskLaunch(
      database.db,
      {
        ...body,
        expectedTaskRevision: task.revision,
        expectedSettingsToken: await taskLaunchSettingsToken(
          database.db,
          task.id,
          body,
        ),
      },
      randomUUID(),
    );
    const bound = await prepareTaskLaunchIntent(database.db, accepted.intentId);

    expect(accepted.basis).toBe("automatic");
    expect(accepted.snapshot.baseCommit).toBeNull();
    expect(bound.state).toBe("run_bound");
    const [intent] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, accepted.intentId));
    const [run] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, bound.runId!));

    if (intent.basis.kind !== "automatic")
      throw new Error("Automatic fixture lost its real assessment basis");
    expect(intent.basis.evidenceSha).toMatch(/^[a-f0-9]{40}$/);
    expect(run.taskAdmissionSnapshot).toMatchObject({
      version: 2,
      basis: "automatic",
      mode: "required",
      evidenceSha: intent.basis.evidenceSha,
      qualificationId: intent.basis.qualificationId,
    });
    expect(intent.settingsSnapshot.baseCommit).toBeNull();
  } finally {
    if (previousCap === undefined)
      delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
    else process.env.MAISTER_MAX_CONCURRENT_AGENTS = previousCap;
  }
});

it.each(["legacy", "versioned"])("requires a fresh displayed manual decision for task-bound pre-work retry and binds through the common agent engine (%s)", async (placement) => {
  await using resources = new AsyncDisposableStack();
  const previousCap = process.env.MAISTER_MAX_CONCURRENT_AGENTS;

  process.env.MAISTER_MAX_CONCURRENT_AGENTS = "8";
  try {
    const { getAgentRetryOptions, acceptAgentRetry, getAgentRetryReceipt } =
      await import("@/lib/agents/retry");
    const { prepareUndispatchedAgentFailure } =
      await import("@/lib/agents/finalization");
    const { agentRetryIntents } = await import("@/lib/db/schema");
    const principal = await interactiveTaskLaunchPrincipal();
    const body = await assignedNoneHelperRequest();
    const original = await acceptInteractiveHelperAgentTaskLaunch(
      database.db,
      principal,
      body,
      randomUUID(),
    );
    const bound = await prepareTaskLaunchIntent(database.db, original.intentId);

    if (!bound.runId)
      throw new Error(`Retry source did not bind: ${bound.reason}`);
    const [source] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, bound.runId));
    const terminal = await prepareUndispatchedAgentFailure(source.id, {
      db: database.db,
      expectedAssignmentId: source.executionAssignmentId!,
    });

    await database.db.transaction(terminal.apply);
    const pair = placement === "versioned" ? await enableOutboundPlacement(resources, ["resolveWorkspaceRevision"]) : null;
    const { GET } = await import("@/app/api/runs/[runId]/retry-options/route");
    const { POST } = await import("@/app/api/runs/[runId]/retry/route");
    const params = { params: Promise.resolve({ runId: source.id }) };
    const optionsResponse = await GET(
      new Request(
        `http://local/runs/${source.id}/retry-options?runnerId=${encodeURIComponent(fixture.runnerId)}`,
      ),
      params,
    );
    const options: Awaited<ReturnType<typeof getAgentRetryOptions>> =
      await optionsResponse.json();

    expect(optionsResponse.status).toBe(200);

    expect(options.reason).toBeNull();
    expect(options).toMatchObject({
      eligible: true,
      launchRequest: {
        taskId: body.taskId,
        agentId: body.agentId,
        workspace: "none",
        relaunchOfRunId: source.id,
      },
    });
    if (!options.launchRequest || !options.selectedRunnerId)
      throw new Error("Retry preview omitted canonical request");
    expect(taskLaunchBodySchema.parse(options.launchRequest)).toEqual(
      options.launchRequest,
    );
    const decision = {
      runnerId: options.selectedRunnerId,
      requestKey: randomUUID(),
      previewFingerprint: options.previewFingerprint,
      strategy: options.strategy,
      launchRequest: options.launchRequest,
    };

    await expect(
      acceptAgentRetry(database.db, source.id, fixture.userId, decision),
    ).rejects.toMatchObject({
      details: { reason: "launch_manual_authority_required" },
    });
    const origin = process.env.AUTH_URL ?? "http://local";
    const acceptedResponse = await POST(
      new Request(`${origin}/runs/${source.id}/retry`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify(decision),
      }),
      params,
    );
    const receipt: Awaited<ReturnType<typeof acceptAgentRetry>> =
      await acceptedResponse.json();

    expect(acceptedResponse.status).toBe(202);

    expect(receipt).toMatchObject({
      sourceRunId: source.id,
      runId: null,
      intentState: "accepted",
      cleanup: null,
    });
    expect(
      await database.db
        .select()
        .from(agentRetryIntents)
        .where(eq(agentRetryIntents.sourceRunId, source.id)),
    ).toHaveLength(0);
    const [accepted] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, receipt.retryIntentId));

    expect(accepted).toMatchObject({
      operation: "retry",
      executionWitness: { role: "auxiliary", predecessorRunId: source.id },
      launchSource: "retry",
      basis: { kind: "manual", userId: fixture.userId },
      sourceRunId: source.id,
      settingsSnapshot: {
        workspace: "none",
        serverExecution: {
          kind: "agent_retry",
          execution: { agentId: body.agentId },
        },
      },
    });
    if (placement === "versioned") await assertVersionedRetryEnvelope(accepted.id);
    const successor = await prepareTaskLaunchIntent(database.db, accepted.id);

    expect(successor.state).toBe("run_bound");
    expect(
      (
        await getAgentRetryReceipt(
          database.db,
          source.id,
          accepted.id,
          fixture.userId,
        )
      ).runId,
    ).toBe(successor.runId);
    if (pair) await assertRetryPromptAcknowledged(successor.runId!, pair);
    await database.db
      .update(tasks)
      .set({
        prompt: "Changed after acceptance",
        revision: sql`${tasks.revision}+1`,
      })
      .where(eq(tasks.id, body.taskId));
    const replay = await acceptAgentRetry(
      database.db,
      source.id,
      fixture.userId,
      decision,
      principal,
    );

    expect(replay.retryIntentId).toBe(accepted.id);
    expect(replay.runId).toBe(successor.runId);
    const newer = await getAgentRetryOptions(
      database.db,
      source.id,
      fixture.userId,
    );

    expect(newer.eligible).toBe(false);
    expect(newer.existingIntentId).toBe(accepted.id);
  } finally {
    if (previousCap === undefined)
      delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
    else process.env.MAISTER_MAX_CONCURRENT_AGENTS = previousCap;
  }
});

it("dispatches a qualified domain-event-only NONE agent with its actual stored trigger", async () => {
  const { domainEvents } = await import("@/lib/db/schema");
  const { createStandaloneAgentTaskLaunchSource } =
    await import("@/lib/agents/flow-launch-authority");
  const { prepareTaskQualification } =
    await import("@/lib/tasks/qualification");
  const { qualificationFixture } =
    await import("@/test-support/task-qualification");
  const { tryStartRun } = await import("@/lib/scheduler");
  const { startAgentSession } = await import("@/lib/agents/launch");
  const previousCap = process.env.MAISTER_MAX_CONCURRENT_AGENTS;

  process.env.MAISTER_MAX_CONCURRENT_AGENTS = "32";
  let stop: (() => void) | undefined;

  try {
    const body = await request("none");
    const assessment = await prepareTaskQualification(database.db, {
      projectId: fixture.projectId,
      taskId: body.taskId,
      author: {
        kind: "user",
        identity: fixture.userId,
        userId: fixture.userId,
      },
      request: {
        requestKey: randomUUID(),
        expectedInputRevision: 1,
        expectedQualificationRevision: null,
        qualification: qualificationFixture(),
        enqueue: false,
      },
    });

    await database.db.transaction(assessment.apply);
    const [event] = await database.db
      .insert(domainEvents)
      .values({
        projectId: fixture.projectId,
        taskId: body.taskId,
        kind: "task.created",
        payload: {},
        actorType: "system",
        occurredAt: new Date(),
      })
      .returning();
    const source = await createStandaloneAgentTaskLaunchSource(database.db, {
      agentId: "launch-agents:events",
      projectId: fixture.projectId,
      taskId: body.taskId,
      workspace: "none",
      launchOverrideRunnerId: fixture.runnerId,
      trigger: {
        source: "domain_event",
        eventId: event.id,
        payload: { eventKind: event.kind },
      },
    });
    const launchRequest = await serverTaskLaunchRequest(database.db, source, {
      taskId: body.taskId,
      agentId: "launch-agents:events",
      workspace: "none",
      runnerId: fixture.runnerId,
    });
    const accepted = await acceptServerTaskLaunch(
      database.db,
      source,
      launchRequest,
      randomUUID(),
    );
    const bound = await prepareTaskLaunchIntent(database.db, accepted.intentId);

    expect(accepted.basis).toBe("automatic");
    expect(bound.state).toBe("run_bound");
    expect((await tryStartRun(bound.runId!, { db: database.db })).started).toBe(
      true,
    );
    let witnessed = false;

    stop = fake.onCall("createSession", async () => {
      const [intent] = await database.db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, accepted.intentId));
      const [run] = await database.db
        .select()
        .from(runs)
        .where(eq(runs.id, bound.runId!));

      expect(intent.dispatchCommittedAt).not.toBeNull();
      expect(run).toMatchObject({
        triggerSource: "domain_event",
        triggerEventId: event.id,
        taskAdmissionSnapshot: { version: 2, basis: "automatic" },
      });
      expect(intent.settingsSnapshot).toMatchObject({
        kind: "agent",
        workspace: "none",
        baseCommit: null,
        serverExecution: {
          agentWorkspace: "none",
          execution: { triggerSource: "domain_event" },
        },
      });
      witnessed = true;
    });
    await startAgentSession(bound.runId!, {
      db: database.db,
      executionHosts: await createExecutionHosts({ db: database.db }),
    });
    expect(witnessed).toBe(true);
  } finally {
    stop?.();
    if (previousCap === undefined)
      delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
    else process.env.MAISTER_MAX_CONCURRENT_AGENTS = previousCap;
  }
});
