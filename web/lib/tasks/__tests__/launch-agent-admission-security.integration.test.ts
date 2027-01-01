import type { ProjectAction } from "@/lib/authz";
import type { Db } from "@/lib/execution-host/db";
import { type FakeExecutionHost, scriptAgentTurn } from "@/test-support/fake-execution-host";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { tasks, taskLaunchIntents, agentProjectLinks, runs, runSessions, agentPreparationOperations, workspaces } from "@/lib/db/schema";
import { readLocalOperationalBaselineCwd } from "@/lib/agents/operational-baseline";
import { createPlanAgentTaskLaunchSource } from "@/lib/domain-events/plan-launch-authority";
import { createDelegatedTaskLaunchSource } from "@/lib/orchestrator/delegated-launch-authority";
import { delegationLaunchOperation, delegationPlanRevision } from "@/lib/orchestrator/launch-operation";
import { issueOrchestratorRunToken } from "@/lib/agents/tokens";
import { establishExecutionChildAdmission } from "@/lib/tasks/qualification-admission";
import { addTaskRelation } from "@/lib/social/relations";
import { abandonRunInTransaction } from "@/lib/runs/state-transitions";
import { createExecutionHosts } from "@/lib/execution-host";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { acceptInteractiveTaskLaunch, taskLaunchSettingsToken, acceptServerTaskLaunch, serverTaskLaunchRequest } from "@/lib/tasks/launch-intent";
import { taskLaunchOptionsSnapshot } from "@/lib/tasks/launch-options";
import { tokenTaskLaunchPrincipal } from "@/lib/tasks/launch-token";
import { prepareTaskLaunchIntent, dispatchBoundTaskLaunchIntent, reconcileTaskLaunchIntents } from "@/lib/tasks/launch-dispatch";
import * as taskLaunchClaims from "@/lib/tasks/launch-dispatch-claim";
import * as taskLaunchFirstDispatch from "@/lib/tasks/launch-first-dispatch";
import { insertAssignedTask } from "@/test-support/assigned-task";
import { mkdtempReal } from "@/test-support/worktree-test-root";
import { startMainPostgresTestDb, type StartedPostgresTestDb } from "@/test-support/pg-container";
import { git } from "@/test-support/git-fixture";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { tryStartRun } from "@/lib/scheduler";
import { assertAcceptedTaskLaunchServerSource } from "@/lib/tasks/launch-server-source";
import { takeSchedulerLock } from "@/lib/scheduler/lock";

import {
  seedLaunchAgentAdmissionSuite,
  settleLaunchFixture,
  teardownLaunchAgentAdmissionSuite,
  type LaunchAgentAdmissionContext,
  type LaunchAgentAdmissionFixture,
  with0552AttachmentWriter,
  request as requestForCtx,
  runningExecutionParentFixture as runningExecutionParentFixtureForCtx,
  acceptedAgentExecutionChildFixture as acceptedAgentExecutionChildFixtureForCtx,
  queuedReservedAgentFixture as queuedReservedAgentFixtureForCtx,
} from "./helpers/launch-agent-admission-fixtures";

const missingAgentAsset = vi.hoisted(() => ({
  source: "",
  package: "",
  capturedDefinition: false,
  onDefinitionRead: undefined as (() => Promise<void>) | undefined,
}));

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();

  return {
    ...fs,
    readFile: async (...args: Parameters<typeof fs.readFile>) => {
      if (String(args[0]).endsWith("/maister-agents/delivery.md") && args[1] === "utf8")
        await missingAgentAsset.onDefinitionRead?.();
      if (
        (String(args[0]) === missingAgentAsset.source ||
          (missingAgentAsset.capturedDefinition &&
            String(args[0]).includes("accepted-agent-captures/") &&
            String(args[0]).endsWith("/source/maister-agents/delivery.md"))) &&
        args[1] === "utf8"
      )
        await fs.rename(String(args[0]), `${String(args[0])}-missing`);

      return fs.readFile(...args);
    },
    cp: async (...args: Parameters<typeof fs.cp>): Promise<void> => {
      if (String(args[0]) === missingAgentAsset.package)
        await fs.rename(
          missingAgentAsset.package,
          `${missingAgentAsset.package}-missing`,
        );
      await fs.cp(...args);
    },
  };
});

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
    databaseName: "task_agent_admission_security",
  });
  root = await mkdtempReal("task-agent-admission-security-");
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

const request = (workspace: "none" | "repo_read" | "worktree") => requestForCtx(ctx(), workspace);
const runningExecutionParentFixture = () => runningExecutionParentFixtureForCtx(ctx());
const acceptedAgentExecutionChildFixture = () => acceptedAgentExecutionChildFixtureForCtx(ctx());
const queuedReservedAgentFixture = (triggerSource: "cron" | "domain_event") => queuedReservedAgentFixtureForCtx(ctx(), triggerSource);

it("refuses a symlinked agent capture ancestor before any outside write or model command", async () => {
  const { access, readdir, rename, symlink, unlink } =
    await import("node:fs/promises");
  const { captureTaskAgentPackage } =
    await import("@/lib/tasks/launch-agent-definition");
  const previousCap = process.env.MAISTER_MAX_CONCURRENT_AGENTS;
  const outside = await mkdtempReal("agent-capture-outside-");
  const originalOutsideEntries = await readdir(outside);
  const captureRoot = path.join(root, ".maister", "accepted-agent-captures");
  const savedRoot = `${captureRoot}-${randomUUID()}`;

  process.env.MAISTER_MAX_CONCURRENT_AGENTS = "8";
  await mkdir(captureRoot, { recursive: true });
  await rename(captureRoot, savedRoot);
  await symlink(outside, captureRoot);
  try {
    const body = await request("none");
    const accepted = await acceptInteractiveTaskLaunch(
      database.db,
      await interactiveTaskLaunchPrincipal(),
      body,
      randomUUID(),
    );
    const bound = await prepareTaskLaunchIntent(database.db, accepted.intentId);

    if (!bound.runId)
      throw new Error(
        `Capture containment fixture did not bind: ${bound.reason}`,
      );
    const [run] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, bound.runId));

    await expect(
      captureTaskAgentPackage(database.db, run),
    ).rejects.toMatchObject({ code: "CONFIG" });
    await expect(
      captureTaskAgentPackage(database.db, { ...run, id: "../outside" }),
    ).rejects.toMatchObject({
      details: { reason: "launch_capture_path_invalid" },
    });
    expect(await readdir(outside)).toEqual(originalOutsideEntries);
    await expect(access(path.join(outside, run.id))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const commands = await database.pool.query(
      "SELECT count(*)::int n FROM execution_commands WHERE run_id=$1 AND kind IN ('session.create','session.prompt')",
      [run.id],
    );

    expect(commands.rows[0].n).toBe(0);
  } finally {
    await unlink(captureRoot);
    await rename(savedRoot, captureRoot);
    await rm(outside, { recursive: true, force: true });
    if (previousCap === undefined)
      delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
    else process.env.MAISTER_MAX_CONCURRENT_AGENTS = previousCap;
  }
});

it("uses a fresh private taskless Flow carrier and refuses its later edited input at dispatch", async () => {
  const { launchAgentRun } = await import("@/lib/agents/launch");
  const { tryStartRun } = await import("@/lib/scheduler");
  const { assertTaskAdmissionForDispatch } =
    await import("@/lib/tasks/qualification-admission");
  const { createTasklessAgentFlowCarrier } =
    await import("@/lib/agents/carrier-launch-authority");
  const { loadAgentContext } = await import("@/lib/agents/launch");
  const previousCap = process.env.MAISTER_MAX_CONCURRENT_RUNS;

  process.env.MAISTER_MAX_CONCURRENT_RUNS = "1";
  try {
    const body = await request("worktree");
    const selection = { flowId: fixture.flowId, runnerId: fixture.runnerId };
    const blocker = await acceptInteractiveTaskLaunch(
      database.db,
      await interactiveTaskLaunchPrincipal(),
      {
        taskId: body.taskId,
        ...selection,
        expectedTaskRevision: body.expectedTaskRevision,
        expectedSettingsToken: await taskLaunchSettingsToken(
          database.db,
          body.taskId,
          selection,
        ),
      },
      randomUUID(),
    );
    const blockedRun = await prepareTaskLaunchIntent(
      database.db,
      blocker.intentId,
    );

    expect(blockedRun.state).toBe("run_bound");
    expect(
      (await tryStartRun(blockedRun.runId!, { db: database.db })).started,
    ).toBe(true);
    const original = {
      agentId: "launch-agents:facade",
      projectId: fixture.projectId,
      trigger: { source: "manual" as const },
      db: database.db,
    };
    const launched = await launchAgentRun(original);

    if ("deduped" in launched || "queued" in launched)
      throw new Error(
        "Fresh taskless carrier did not return its immediate private allocation",
      );
    expect(launched.status).toBe("Pending");
    const [run] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, launched.runId));
    const [task] = await database.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, run.taskId!));

    expect(task).toMatchObject({
      agentId: "launch-agents:facade",
      createdByUserId: null,
      qualificationMode: "required",
      currentQualificationId: null,
      revision: 0,
    });
    expect(run.taskAdmissionSnapshot).toMatchObject({
      version: 1,
      mode: "legacy",
      qualificationId: null,
      carrier: {
        agentId: "launch-agents:facade",
        inputSnapshot: {
          version: 2,
          taskId: task.id,
          prompt: "Follow the exact task.\n",
        },
      },
    });
    const historical = await with0552AttachmentWriter(() => launchAgentRun(original));

    if ("deduped" in historical || "queued" in historical)
      throw new Error("Expected an independent taskless carrier");
    expect(historical.status).toBe("Pending");
    await assertTaskAdmissionForDispatch(database.db, historical.runId);
    const [verified] = await database.db.select({ checkedAt: runs.taskAdmissionCheckedAt })
      .from(runs).where(eq(runs.id, historical.runId));

    expect(verified.checkedAt).toBeInstanceOf(Date);
    const context = await loadAgentContext(database.db, original);

    await expect(
      createTasklessAgentFlowCarrier(
        database.db,
        context,
        { ...original, taskId: task.id },
        fixture.flowId,
      ),
    ).rejects.toMatchObject({
      details: { reason: "agent_carrier_scope_changed" },
    });
    await database.db
      .update(tasks)
      .set({
        prompt: "A future request is a separate decision",
        revision: sql`${tasks.revision}+1`,
      })
      .where(eq(tasks.id, task.id));
    await expect(
      assertTaskAdmissionForDispatch(database.db, run.id),
    ).rejects.toMatchObject({
      details: { reason: "agent_carrier_scope_changed" },
    });
    const commands = await database.pool.query(
      "SELECT count(*)::int n FROM execution_commands WHERE run_id=$1 AND kind IN ('session.create','session.prompt')",
      [run.id],
    );

    expect(commands.rows[0].n).toBe(0);
  } finally {
    if (previousCap === undefined)
      delete process.env.MAISTER_MAX_CONCURRENT_RUNS;
    else process.env.MAISTER_MAX_CONCURRENT_RUNS = previousCap;
  }
});

it("retains the accepted agent runner provenance when the engine injects its frozen runner", async () => {
  const previousCap = process.env.MAISTER_MAX_CONCURRENT_AGENTS;

  process.env.MAISTER_MAX_CONCURRENT_AGENTS = "32";
  try {
    const body = await request("none");
    const { runnerId: _runnerId, ...selection } = body;
    const accepted = await acceptInteractiveTaskLaunch(
      database.db,
      await interactiveTaskLaunchPrincipal(),
      {
        ...selection,
        expectedSettingsToken: await taskLaunchSettingsToken(
          database.db,
          body.taskId,
          selection,
        ),
      },
      randomUUID(),
    );
    const bound = await prepareTaskLaunchIntent(database.db, accepted.intentId);

    expect(bound.state).toBe("run_bound");
    const [intent] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, accepted.intentId));
    const [session] = await database.db
      .select()
      .from(runSessions)
      .where(eq(runSessions.runId, bound.runId!));

    expect(intent.settingsSnapshot.sessions[0]).toMatchObject({
      runnerId: fixture.runnerId,
      runnerResolutionTier: "platformDefault",
    });
    expect(session).toMatchObject({
      runnerId: fixture.runnerId,
      runnerResolutionTier: "platformDefault",
      resolutionSource: "platformDefault",
    });
  } finally {
    if (previousCap === undefined)
      delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
    else process.env.MAISTER_MAX_CONCURRENT_AGENTS = previousCap;
  }
});

it.each(["execution_plan", "delegated_child"] as const)(
  "revalidates a pre-override %s Flow agent source without accepting policy changes",
  async (kind) => {
    const { parent, parentTaskId } = await runningExecutionParentFixture();
    const { taskId } = await request("worktree");
    const db: Db = database.db;
    const { projectId } = fixture;
    const parentRunId = parent.runId!;
    const agentId = "launch-agents:facade";
    const token = await issueOrchestratorRunToken({ projectId, runId: parentRunId, db });
    const operationKey = randomUUID();
    const body = {
      target: { agentId }, mode: "task" as const,
      title: "Agent request", prompt: "Implement this exact task",
    };
    const operation = delegationLaunchOperation("delegate", token.tokenId, parentRunId, operationKey, body);

    await addTaskRelation({
      projectId, fromTaskId: parentTaskId, toTaskId: taskId, kind: "parent_of",
      actor: { type: "system", id: null },
    }, db);
    await db.transaction(async (tx) => {
      await tx.update(tasks).set({ delegationSpec: { agentId } }).where(eq(tasks.id, taskId));
      await establishExecutionChildAdmission(tx, {
        projectId, parentRunId, childTaskId: taskId, planRevision: delegationPlanRevision(operation),
      });
      await tx.update(tasks).set({ launchMode: kind === "execution_plan" ? "auto" : "manual" })
        .where(eq(tasks.id, taskId));
    });

    const source = kind === "execution_plan"
      ? await createPlanAgentTaskLaunchSource(db, projectId, taskId)
      : await createDelegatedTaskLaunchSource(db, await tokenTaskLaunchPrincipal(db, token.secret),
          projectId, taskId, body, operationKey);
    const { agentDeliveryPolicyOverride, ...execution } = source.snapshot.execution;
    const legacy = { ...source.snapshot, execution };

    expect(agentDeliveryPolicyOverride).toBeNull();
    const historicalSource = { ...source, snapshot: legacy };
    const accepted = await acceptServerTaskLaunch(db, historicalSource,
      await serverTaskLaunchRequest(db, historicalSource, { taskId, agentId }), operationKey);
    const bound = await prepareTaskLaunchIntent(db, accepted.intentId);

    expect(bound.state).toBe("run_bound");
    expect((await tryStartRun(bound.runId!, { db })).started).toBe(true);
    onTestFinished(async () => {
      await db.transaction((tx) => abandonRunInTransaction(tx, bound.runId!));
    });
    const link = and(eq(agentProjectLinks.projectId, projectId), eq(agentProjectLinks.agentId, agentId));

    try {
      await db.update(agentProjectLinks).set({ deliveryPolicyOverride: { strategy: "pull_request" } }).where(link);
      await expect(assertAcceptedTaskLaunchServerSource(db, accepted.intentId)).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: kind === "execution_plan" ? "plan_launch_source_changed" : "delegation_launch_source_changed" },
      });
    } finally {
      await db.update(agentProjectLinks).set({ deliveryPolicyOverride: null }).where(link);
    }
  },
);

it("binds an admitted NONE execution child with parent lineage without counting its own preparing reservation twice", async () => {
  const previousAgents = process.env.MAISTER_MAX_CONCURRENT_AGENTS;
  const previousFlows = process.env.MAISTER_MAX_CONCURRENT_RUNS;
  const previousFanout = process.env.MAISTER_MAX_ORCHESTRATOR_FANOUT;

  process.env.MAISTER_MAX_CONCURRENT_AGENTS = "32";
  process.env.MAISTER_MAX_CONCURRENT_RUNS = "12";
  process.env.MAISTER_MAX_ORCHESTRATOR_FANOUT = "1";
  try {
    const { parent, accepted } = await acceptedAgentExecutionChildFixture();
    const bound = await prepareTaskLaunchIntent(database.db, accepted.intentId);

    expect(accepted.basis).toBe("execution_child");
    expect(bound.state).toBe("run_bound");
    const [run] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, bound.runId!));

    expect(run).toMatchObject({
      parentRunId: parent.runId,
      rootRunId: parent.runId,
      launchMode: "auto",
      taskAdmissionSnapshot: {
        version: 2,
        basis: "execution_child",
        parent: { parentRunId: parent.runId },
      },
    });
    expect(
      await database.db
        .select()
        .from(runs)
        .where(eq(runs.parentRunId, parent.runId!)),
    ).toHaveLength(1);
  } finally {
    if (previousAgents === undefined)
      delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
    else process.env.MAISTER_MAX_CONCURRENT_AGENTS = previousAgents;
    if (previousFlows === undefined)
      delete process.env.MAISTER_MAX_CONCURRENT_RUNS;
    else process.env.MAISTER_MAX_CONCURRENT_RUNS = previousFlows;
    if (previousFanout === undefined)
      delete process.env.MAISTER_MAX_ORCHESTRATOR_FANOUT;
    else process.env.MAISTER_MAX_ORCHESTRATOR_FANOUT = previousFanout;
  }
});

it.each([
  { change: "proof_changed", phase: "queued" },
  { change: "parent_terminal", phase: "queued" },
  { change: "proof_changed", phase: "bound" },
  { change: "parent_terminal", phase: "bound" },
] as const)(
  "holds a $phase agent child after $change without changing its frozen basis or dispatching the model",
  async ({ change, phase }) => {
    const previousAgents = process.env.MAISTER_MAX_CONCURRENT_AGENTS;
    const previousFlows = process.env.MAISTER_MAX_CONCURRENT_RUNS;
    const previousFanout = process.env.MAISTER_MAX_ORCHESTRATOR_FANOUT;

    process.env.MAISTER_MAX_CONCURRENT_AGENTS = "32";
    process.env.MAISTER_MAX_CONCURRENT_RUNS = "12";
    process.env.MAISTER_MAX_ORCHESTRATOR_FANOUT = "1";
    try {
      const { parent, child, accepted } =
        await acceptedAgentExecutionChildFixture();
      const [before] = await database.db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, accepted.intentId));
      const [originalTask] = await database.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, child.taskId));

      if (phase === "bound") {
        const bound = await prepareTaskLaunchIntent(
          database.db,
          accepted.intentId,
        );

        expect(bound.state).toBe("run_bound");
      }
      if (change === "proof_changed") {
        await database.db.transaction((tx) =>
          establishExecutionChildAdmission(
            tx as unknown as import("@/lib/execution-host/db").Db,
            {
              projectId: fixture.projectId,
              parentRunId: parent.runId!,
              childTaskId: child.taskId,
              planRevision: "agent-child-fixture-v2",
            },
          ),
        );
        const [changedTask] = await database.db
          .select()
          .from(tasks)
          .where(eq(tasks.id, child.taskId));

        expect(changedTask.prompt).toBe(originalTask.prompt);
        expect(changedTask.revision).toBe(originalTask.revision);
        expect(changedTask.qualificationInputRevision).toBe(
          originalTask.qualificationInputRevision,
        );
      } else
        await database.db
          .update(runs)
          .set({ status: "Abandoned", endedAt: new Date() })
          .where(eq(runs.id, parent.runId!));
      if (phase === "bound") {
        const { dispatchBoundTaskLaunchIntent } =
          await import("@/lib/tasks/launch-dispatch");

        await dispatchBoundTaskLaunchIntent(database.db, accepted.intentId);
      } else await prepareTaskLaunchIntent(database.db, accepted.intentId);
      const [after] = await database.db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, accepted.intentId));

      expect(after).toMatchObject({
        state: "held",
        reason:
          change === "proof_changed"
            ? "qualification_child_stale"
            : "qualification_parent_unavailable",
      });
      expect(after.basis).toEqual(before.basis);
      expect(after.inputSnapshot).toEqual(before.inputSnapshot);
      expect(after.settingsSnapshot).toEqual(before.settingsSnapshot);
      const commands = await database.pool.query(
        "SELECT count(*)::int n FROM execution_commands WHERE run_id=$1 AND kind IN ('session.create','session.prompt')",
        [after.preparationIdentity?.runId ?? after.runId],
      );

      expect(commands.rows[0].n).toBe(0);
    } finally {
      if (previousAgents === undefined)
        delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
      else process.env.MAISTER_MAX_CONCURRENT_AGENTS = previousAgents;
      if (previousFlows === undefined)
        delete process.env.MAISTER_MAX_CONCURRENT_RUNS;
      else process.env.MAISTER_MAX_CONCURRENT_RUNS = previousFlows;
      if (previousFanout === undefined)
        delete process.env.MAISTER_MAX_ORCHESTRATOR_FANOUT;
      else process.env.MAISTER_MAX_ORCHESTRATOR_FANOUT = previousFanout;
    }
  },
);

it.each([
  {
    agentId: "launch-agents:delivery",
    workspace: "none" as const,
    kind: "agent",
  },
  { agentId: "launch-agents:facade", kind: "flow" },
])(
  "queues the public $kind task agent through automatic admission instead of impersonating a manual decision",
  async (target) => {
    const { launchAgentRun } = await import("@/lib/agents/launch");
    const { prepareTaskQualification } =
      await import("@/lib/tasks/qualification");
    const { qualificationFixture } =
      await import("@/test-support/task-qualification");
    const body = await request("none");
    const launchInput = {
      agentId: target.agentId,
      projectId: fixture.projectId,
      taskId: body.taskId,
      ...(target.workspace ? { workspace: target.workspace } : {}),
      trigger: { source: "manual" as const },
      db: database.db,
    };

    await expect(launchAgentRun(launchInput)).rejects.toMatchObject({
      details: { reason: "qualification_required" },
    });
    expect(
      await database.db.select().from(runs).where(eq(runs.taskId, body.taskId)),
    ).toHaveLength(0);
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
    const first = await launchAgentRun(launchInput);

    if (!("queued" in first))
      throw new Error("Public task agent bypassed durable intent admission");
    expect(first.receipt).toMatchObject({
      basis: "automatic",
      state: "queued",
      runId: null,
      snapshot: { kind: target.kind },
    });
    const replay = await launchAgentRun(launchInput);

    expect(replay).toEqual(first);
    const [intent] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, first.receipt.intentId));

    expect(intent).toMatchObject({
      principalKind: "system",
      actorUserId: null,
      basis: { kind: "automatic" },
    });
    expect(
      await database.db.select().from(runs).where(eq(runs.taskId, body.taskId)),
    ).toHaveLength(0);
  },
);

it("prepares and reuses the actual writable shared child tree while retaining its original seed after both HEADs advance", async () => {
  const { launchAgentRun, startAgentSession } =
    await import("@/lib/agents/launch");
  const { findSharedTreeWorkspace } = await import("@/lib/runs/shared-tree");
  const { resolveBaseCommit } = await import("@/lib/worktree");
  const { commitWorktreeFile } = await import("@/test-support/git-remote-fixture");
  const { stat, readFile } = await import("node:fs/promises");
  const { tryStartRun } = await import("@/lib/scheduler");
  const previousAgents = process.env.MAISTER_MAX_CONCURRENT_AGENTS;
  const previousFlows = process.env.MAISTER_MAX_CONCURRENT_RUNS;
  const previousFanout = process.env.MAISTER_MAX_ORCHESTRATOR_FANOUT;

  process.env.MAISTER_MAX_CONCURRENT_AGENTS = "32";
  process.env.MAISTER_MAX_CONCURRENT_RUNS = "12";
  process.env.MAISTER_MAX_ORCHESTRATOR_FANOUT = "4";
  try {
    // An extra queued sibling would be promoted by the first child's slot release.
    const { parent, parentTaskId } = await runningExecutionParentFixture();
    const createSharedChild = async () => {
      const child = await request("none");

      await addTaskRelation(
        {
          projectId: fixture.projectId,
          fromTaskId: parentTaskId,
          toTaskId: child.taskId,
          kind: "parent_of",
          actor: { type: "system", id: null },
        },
        database.db,
      );
      await database.db.transaction((tx) =>
        establishExecutionChildAdmission(
          tx as unknown as import("@/lib/execution-host/db").Db,
          {
            projectId: fixture.projectId,
            parentRunId: parent.runId!,
            childTaskId: child.taskId,
            planRevision: "shared-child-plan-v1",
          },
        ),
      );
      const result = await launchAgentRun({
        agentId: "launch-agents:events",
        projectId: fixture.projectId,
        taskId: child.taskId,
        workspace: "worktree",
        workspaceMode: "shared",
        parentRunId: parent.runId!,
        rootRunId: parent.runId!,
        trigger: { source: "domain_event" },
        db: database.db,
      });

      if (!("queued" in result))
        throw new Error("Shared child did not enter durable admission");
      const bound = await prepareTaskLaunchIntent(
        database.db,
        result.receipt.intentId,
      );

      expect(bound.state).toBe("run_bound");

      return { receipt: result.receipt, runId: bound.runId! };
    };
    const first = await createSharedChild();

    expect((await tryStartRun(first.runId, { db: database.db })).started).toBe(
      true,
    );
    await startAgentSession(first.runId, {
      db: database.db,
      executionHosts: await createExecutionHosts({ db: database.db }),
    });
    await fake.waitForCanonicalEvents();
    const owner = await findSharedTreeWorkspace(database.db, parent.runId!);

    if (!owner)
      throw new Error("Shared allocator did not persist the root workspace");
    const [workspace] = await database.db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, owner.id));
    if (!workspace?.worktreePath) throw new Error("Expected a local fixture worktree");
    const inode = (await stat(workspace.worktreePath)).ino;
    const marker = path.join(workspace.worktreePath, "shared-owner-proof.txt");

    await writeFile(marker, "Retain the existing shared root bytes\n");
    await commitWorktreeFile({
      repo: workspace.worktreePath,
      file: "shared-owner-proof.txt",
      message: "Shared child proof",
    });
    const sharedHead = await resolveBaseCommit({
      projectRepoPath: workspace.worktreePath,
      baseRef: "HEAD",
    });

    await writeFile(
      path.join(fixture.repo, "later-main-proof.txt"),
      "A later main revision\n",
    );
    await commitWorktreeFile({
      repo: fixture.repo,
      file: "later-main-proof.txt",
      message: "Later main proof",
    });
    const mainHead = await resolveBaseCommit({
      projectRepoPath: fixture.repo,
      baseRef: "HEAD",
    });

    expect(sharedHead).not.toBe(workspace.baseCommit);
    expect(mainHead).not.toBe(workspace.baseCommit);
    const second = await createSharedChild();
    const [secondIntent] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, second.receipt.intentId));

    expect(secondIntent.settingsSnapshot).toMatchObject({
      baseCommit: workspace.baseCommit,
      agentSnapshot: {
        sharedRoot: {
          workspaceId: workspace.id,
          baseCommit: workspace.baseCommit,
        },
      },
    });
    expect(
      await database.db
        .select()
        .from(workspaces)
        .where(eq(workspaces.runId, second.runId)),
    ).toHaveLength(0);
    expect((await tryStartRun(second.runId, { db: database.db })).started).toBe(
      true,
    );
    await startAgentSession(second.runId, {
      db: database.db,
      executionHosts: await createExecutionHosts({ db: database.db }),
    });
    await fake.waitForCanonicalEvents();
    const [secondRun] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, second.runId));
    const [secondPrepared] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, second.receipt.intentId));

    const [preparationDiagnostic] = await database.db
      .select({ failure: agentPreparationOperations.failure })
      .from(agentPreparationOperations)
      .where(eq(agentPreparationOperations.runId, second.runId));

    expect(
      secondPrepared.dispatchCommittedAt,
      JSON.stringify(preparationDiagnostic?.failure),
    ).not.toBeNull();
    expect(
      readLocalOperationalBaselineCwd(secondRun.operationalIntegrityBaseline),
    ).toBe(
      workspace.worktreePath,
    );
    expect((await stat(workspace.worktreePath)).ino).toBe(inode);
    expect(await readFile(marker, "utf8")).toBe(
      "Retain the existing shared root bytes\n",
    );
    expect(
      await resolveBaseCommit({
        projectRepoPath: workspace.worktreePath,
        baseRef: "HEAD",
      }),
    ).toBe(sharedHead);
    expect(
      (await findSharedTreeWorkspace(database.db, parent.runId!))?.id,
    ).toBe(workspace.id);
  } finally {
    if (previousAgents === undefined)
      delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
    else process.env.MAISTER_MAX_CONCURRENT_AGENTS = previousAgents;
    if (previousFlows === undefined)
      delete process.env.MAISTER_MAX_CONCURRENT_RUNS;
    else process.env.MAISTER_MAX_CONCURRENT_RUNS = previousFlows;
    if (previousFanout === undefined)
      delete process.env.MAISTER_MAX_ORCHESTRATOR_FANOUT;
    else process.env.MAISTER_MAX_ORCHESTRATOR_FANOUT = previousFanout;
  }
});

it.each(["cron", "domain_event"] as const)(
  "hands the actual %s reservation to the accepted intent before the producer claim expires",
  async (triggerSource) => {
    const { agentTriggerAttempts } = await import("@/lib/db/schema");
    const { launchAgentRun } = await import("@/lib/agents/launch");
    const previousCap = process.env.MAISTER_MAX_CONCURRENT_AGENTS;

    process.env.MAISTER_MAX_CONCURRENT_AGENTS = "32";
    try {
      const { body, attempt, input, launched, claimedAt } =
        await queuedReservedAgentFixture(triggerSource);
      const [acknowledged] = await database.db
        .select()
        .from(agentTriggerAttempts)
        .where(eq(agentTriggerAttempts.id, attempt.id));

      expect(acknowledged).toMatchObject({
        outcome: "queued",
        runId: null,
        originalRunId: null,
      });
      expect(acknowledged.settledAt).not.toBeNull();
      await database.db
        .update(agentTriggerAttempts)
        .set({ dueAt: new Date(claimedAt.getTime() - 60_000) })
        .where(eq(agentTriggerAttempts.id, attempt.id));
      expect(await launchAgentRun(input)).toEqual(launched);
      const bound = await prepareTaskLaunchIntent(
        database.db,
        launched.receipt.intentId,
      );

      expect(bound).toMatchObject({
        state: "run_bound",
        runId: attempt.reservedRunId,
      });
      const [receipt] = await database.db
        .select()
        .from(agentTriggerAttempts)
        .where(eq(agentTriggerAttempts.id, attempt.id));

      expect(receipt).toMatchObject({
        outcome: "queued",
        runId: attempt.reservedRunId,
        originalRunId: attempt.reservedRunId,
      });
      expect(
        await database.db
          .select()
          .from(runs)
          .where(eq(runs.taskId, body.taskId)),
      ).toHaveLength(1);
    } finally {
      if (previousCap === undefined)
        delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
      else process.env.MAISTER_MAX_CONCURRENT_AGENTS = previousCap;
    }
  },
);

it.each(["held", "cancelled"] as const)(
  "projects current %s intent ownership for an acknowledged trigger with no Run",
  async (state) => {
    const { getAgentAttemptHistory } =
      await import("@/lib/agents/activity-queries");
    const { cancelInteractiveTaskLaunch } =
      await import("@/lib/tasks/launch-cancel");
    const { agentTriggerAttempts } = await import("@/lib/db/schema");
    const previousCap = process.env.MAISTER_MAX_CONCURRENT_AGENTS;

    process.env.MAISTER_MAX_CONCURRENT_AGENTS = "32";
    try {
      const { body, agentId, attempt, launched } =
        await queuedReservedAgentFixture("domain_event");

      if (state === "held") {
        await database.db
          .update(tasks)
          .set({
            prompt: "A changed request must be reviewed",
            revision: sql`${tasks.revision}+1`,
          })
          .where(eq(tasks.id, body.taskId));
        expect(
          (
            await prepareTaskLaunchIntent(
              database.db,
              launched.receipt.intentId,
            )
          ).state,
        ).toBe("held");
      } else
        await cancelInteractiveTaskLaunch(
          database.db,
          await interactiveTaskLaunchPrincipal(),
          launched.receipt.intentId,
          { expectedStateVersion: launched.receipt.stateVersion },
          randomUUID(),
        );
      const history = await getAgentAttemptHistory(database.db, {
        projectId: fixture.projectId,
        agentId,
        limit: 100,
      });
      const projected = history.items.find(
        (item) => item.attemptId === attempt.id,
      );
      const [trigger] = await database.db
        .select()
        .from(agentTriggerAttempts)
        .where(eq(agentTriggerAttempts.id, attempt.id));

      expect(projected).toMatchObject({
        outcome: "queued",
        runId: null,
        launchIntent: {
          intentId: launched.receipt.intentId,
          taskId: body.taskId,
          state,
        },
      });
      expect(projected?.launchIntent?.taskNumber).toBeGreaterThan(0);
      expect(trigger.outcome).toBe("queued");
      expect(
        await database.db
          .select()
          .from(runs)
          .where(eq(runs.taskId, body.taskId)),
      ).toHaveLength(0);
    } finally {
      if (previousCap === undefined)
        delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
      else process.env.MAISTER_MAX_CONCURRENT_AGENTS = previousCap;
    }
  },
);

it("holds a queued bearer standalone agent when its automatic arm is withdrawn", async () => {
  const { prepareTaskQualification } =
    await import("@/lib/tasks/qualification");
  const { qualificationFixture } =
    await import("@/test-support/task-qualification");
  const { issueToken } = await import("@/lib/tokens/issue");
  const { tokenTaskLaunchPrincipal } = await import("@/lib/tasks/launch-token");
  const { acceptTokenTaskLaunch } = await import("@/lib/tasks/launch-intent");
  const body = await request("none");
  const assessment = await prepareTaskQualification(database.db, {
    projectId: fixture.projectId,
    taskId: body.taskId,
    author: { kind: "user", identity: fixture.userId, userId: fixture.userId },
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
  const token = await issueToken(
    {
      projectId: fixture.projectId,
      name: "agent automatic arm",
      tokenKind: "user",
      ownerUserId: fixture.userId,
      scopes: ["runs:launch"],
    },
    database.db,
  );
  const principal = await tokenTaskLaunchPrincipal(database.db, token.secret);
  const accepted = await acceptTokenTaskLaunch(
    database.db,
    principal,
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

  expect(accepted).toMatchObject({
    state: "queued",
    runId: null,
    basis: "automatic",
  });
  await database.db
    .update(tasks)
    .set({ launchMode: null })
    .where(eq(tasks.id, task.id));
  const blocked = await prepareTaskLaunchIntent(database.db, accepted.intentId);

  expect(blocked).toMatchObject({
    state: "held",
    runId: null,
    reason: "launch_automation_not_armed",
  });
  expect(
    await database.db.select().from(runs).where(eq(runs.taskId, task.id)),
  ).toHaveLength(0);
  const commands = await database.pool.query<{ n: number }>(
    "SELECT count(*)::int n FROM execution_commands WHERE run_id IN (SELECT id FROM runs WHERE task_id=$1)",
    [task.id],
  );

  expect(commands.rows[0].n).toBe(0);
});

it.each([
  "queued_claim",
  "scheduler_claim",
  "preparation_binding",
  "first_dispatch",
  "agent_dispatch",
] as const)(
  "retains accepted child identity and budget across transient parent contention at %s",
  async (phase) => {
    const previousAgents = process.env.MAISTER_MAX_CONCURRENT_AGENTS;
    const previousFlows = process.env.MAISTER_MAX_CONCURRENT_RUNS;

    process.env.MAISTER_MAX_CONCURRENT_AGENTS = "32";
    process.env.MAISTER_MAX_CONCURRENT_RUNS = "32";
    const writer = await database.pool.connect();
    let writerLocked = false;
    let stopWorker: (() => Promise<void>) | undefined;
    const restoreSpies: (() => void)[] = [];

    try {
      const { parent, accepted } = await acceptedAgentExecutionChildFixture();
      const [original] = await database.db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, accepted.intentId));
      const lockParent = async (): Promise<void> => {
        await writer.query("BEGIN");
        await writer.query(
          "SELECT id FROM runs WHERE id=$1 FOR NO KEY UPDATE",
          [parent.runId],
        );
        writerLocked = true;
      };
      const { promoteNextPending, tryStartRun } =
        await import("@/lib/scheduler");
      const { startAgentSession } = await import("@/lib/agents/launch");

      if (phase === "preparation_binding") {
        const claim = taskLaunchClaims.claimTaskLaunchIntent;
        const spy = vi
          .spyOn(taskLaunchClaims, "claimTaskLaunchIntent")
          .mockImplementation(async (...args) => {
            const result = await claim(...args);

            if (args[1] === accepted.intentId) await lockParent();

            return result;
          });

        restoreSpies.push(() => spy.mockRestore());
        await prepareTaskLaunchIntent(database.db, accepted.intentId);
      } else if (phase === "queued_claim" || phase === "scheduler_claim") {
        await lockParent();
        if (phase === "queued_claim")
          await prepareTaskLaunchIntent(database.db, accepted.intentId);
        else await promoteNextPending({ db: database.db, pool: "agent" });
      } else {
        const bound = await prepareTaskLaunchIntent(
          database.db,
          accepted.intentId,
        );

        expect(bound.state).toBe("run_bound");
        if (phase === "first_dispatch") {
          await lockParent();
          await dispatchBoundTaskLaunchIntent(database.db, accepted.intentId);
        } else {
          expect(
            (await tryStartRun(bound.runId!, { db: database.db })).started,
          ).toBe(true);
          const commit =
            taskLaunchFirstDispatch.commitTaskAgentLaunchFirstDispatch;
          const spy = vi
            .spyOn(
              taskLaunchFirstDispatch,
              "commitTaskAgentLaunchFirstDispatch",
            )
            .mockImplementation(async (...args) => {
              if (args[1].runId === bound.runId) await lockParent();
              await commit(...args);
            });

          restoreSpies.push(() => spy.mockRestore());
          await startAgentSession(bound.runId!, { db: database.db });
        }
      }
      for (const restore of restoreSpies.splice(0)) restore();
      const [deferred] = await database.db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, accepted.intentId));

      expect(deferred).toMatchObject({
        state:
          phase === "first_dispatch" || phase === "agent_dispatch"
            ? "run_bound"
            : "queued",
        attempts: original.attempts,
        basis: original.basis,
        inputDigest: original.inputDigest,
        settingsDigest: original.settingsDigest,
        cleanupState: null,
        dispatchCommittedAt: null,
      });
      expect(deferred.dueAt).not.toBeNull();
      expect(
        (
          await database.pool.query(
            "SELECT count(*)::int AS count FROM execution_commands WHERE run_id=$1 AND kind IN ('session.create','session.prompt')",
            [deferred.runId],
          )
        ).rows[0].count,
      ).toBe(0);
      if (phase === "agent_dispatch") {
        expect(
          (
            await database.pool.query("SELECT status FROM runs WHERE id=$1", [
              deferred.runId,
            ])
          ).rows[0].status,
        ).toBe("Running");
        expect(
          (
            await database.pool.query(
              "SELECT count(*)::int AS count FROM agent_preparation_operations WHERE run_id=$1 AND failure IS NOT NULL",
              [deferred.runId],
            )
          ).rows[0].count,
        ).toBe(0);
      }
      await writer.query("ROLLBACK");
      writerLocked = false;
      await database.db
        .update(taskLaunchIntents)
        .set({ dueAt: new Date(0) })
        .where(eq(taskLaunchIntents.id, accepted.intentId));

      if (phase === "agent_dispatch") {
        const { startAgentContinuationWorker } =
          await import("@/lib/agents/continuation-worker");
        const worker = startAgentContinuationWorker({ db: database.db });

        stopWorker = worker.stop;
      } else await reconcileTaskLaunchIntents(database.db);
      await expect
        .poll(
          async () => {
            const [recovered] = await database.db
              .select()
              .from(taskLaunchIntents)
              .where(eq(taskLaunchIntents.id, accepted.intentId));

            return recovered.dispatchCommittedAt;
          },
          { timeout: 10000 },
        )
        .not.toBeNull();
      const [recovered] = await database.db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, accepted.intentId));

      expect(recovered).toMatchObject({
        attempts: original.attempts,
        basis: original.basis,
        ...(deferred.preparationIdentity
          ? { preparationIdentity: deferred.preparationIdentity }
          : {}),
        ...(deferred.originalRunId
          ? { originalRunId: deferred.originalRunId }
          : {}),
      });
      await expect
        .poll(
          async () =>
            (
              await database.pool.query(
                "SELECT count(*)::int AS count FROM execution_commands WHERE run_id=$1 AND kind='session.prompt'",
                [recovered.runId],
              )
            ).rows[0].count,
          { timeout: 10000 },
        )
        .toBe(1);
      expect(
        (
          await database.pool.query(
            "SELECT count(*)::int AS count FROM execution_commands WHERE run_id=$1 AND kind='session.create'",
            [recovered.runId],
          )
        ).rows[0].count,
      ).toBe(1);
    } finally {
      for (const restore of restoreSpies) restore();
      if (writerLocked) await writer.query("ROLLBACK");
      writer.release();
      await stopWorker?.();
      if (previousAgents === undefined)
        delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
      else process.env.MAISTER_MAX_CONCURRENT_AGENTS = previousAgents;
      if (previousFlows === undefined)
        delete process.env.MAISTER_MAX_CONCURRENT_RUNS;
      else process.env.MAISTER_MAX_CONCURRENT_RUNS = previousFlows;
    }
  },
);

it("IT-DAD-08 publishes an assigned primary's approved branch from admission through finalization", async () => {
  const { db } = database;
  const { tryStartRun } = await import("@/lib/scheduler");
  const { startAgentSession } = await import("@/lib/agents/launch");
  const remote = path.join(root, "publication.git");
  const [link] = await db.select().from(agentProjectLinks).where(and(
    eq(agentProjectLinks.projectId, fixture.projectId),
    eq(agentProjectLinks.agentId, "launch-agents:delivery"),
  ));
  await git(root, "init", "--bare", remote);
  await git(fixture.repo, "remote", "add", "origin", remote);
  try {
    await db.update(agentProjectLinks).set({
      taskParticipation: "manual",
      deliveryPolicyOverride: {
        strategy: "publish_branch", push: "on_success", trigger: "auto_on_ready",
      },
    }).where(eq(agentProjectLinks.id, link.id));
    const task = await insertAssignedTask(db, {
      id: randomUUID(),
      projectId: fixture.projectId,
      number: 9950,
      title: "Authorized branch publication",
      prompt: "Publish a reviewed change",
      assignedAgentLinkId: link.id,
      targetRevision: 1,
      targetSource: "explicit",
    });
    const preview = await taskLaunchOptionsSnapshot(db, fixture.projectId, { taskId: task.id });
    const { resolveTaskLaunchConfig } = await import("@/lib/runs/task-launch-config");

    expect(await resolveTaskLaunchConfig(task.id)).toMatchObject({
      assignedAgent: { eligible: true, workspace: "worktree" },
      deliveryPolicy: { strategy: "publish_branch", push: "on_success", trigger: "auto_on_ready" },
    });
    expect(preview.target?.autoPromote).toBe(true);
    let definitionReads = 0;
    missingAgentAsset.onDefinitionRead = async () => {
      // Another connection must be able to schedule during filesystem I/O.
      await db.transaction(async (tx) => {
        await tx.execute(sql`set local lock_timeout = '1s'`);
        await takeSchedulerLock(tx);
      });
      definitionReads++;
    };
    const receipt = await acceptInteractiveTaskLaunch(
      db, await interactiveTaskLaunchPrincipal(), {
        taskId: task.id,
        autoPromote: true,
        expectedTaskRevision: task.revision,
        expectedTargetRevision: task.targetRevision,
        expectedSettingsToken: preview.settingsToken,
      }, randomUUID(),
    );
    const { runId } = await prepareTaskLaunchIntent(db, receipt.intentId);
    if (!runId) throw new Error("Primary publication Run was not bound");
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run.deliveryPolicySnapshot).toMatchObject({
      strategy: "publish_branch", trigger: "auto_on_ready",
    });
    expect(run.promotionHold).toBeNull();
    expect(run.createdByUserId).toBe(fixture.userId);
    const output = {
      schemaVersion: 1,
      outcome: "complete",
      summary: "Published a file",
      work: { summary: "Added publication test file" },
      verification: { reportedChecks: [{ name: "file check", status: "passed" }] },
      limitations: [],
    };
    scriptAgentTurn(fake, {
      text: "```json maister:output\n" + JSON.stringify(output) + "\n```",
      onPrompt: async () => {
        const [workspace] = await db.select().from(workspaces).where(eq(workspaces.runId, runId));
        if (!workspace?.worktreePath) throw new Error("Worktree missing for publication");
        await writeFile(path.join(workspace.worktreePath, "reviewed.txt"), "approved\n");
        await git(workspace.worktreePath, "add", "reviewed.txt");
        await git(workspace.worktreePath, "commit", "-m", "publish approved change");
        return { stopReason: "end_turn", meta: null };
      },
    });
    expect((await tryStartRun(runId, { db })).started).toBe(true);
    await startAgentSession(runId, { db });
    await fake.waitForCanonicalEvents();
    expect(definitionReads).toBeGreaterThan(0);
    const [delivered] = await db.select().from(workspaces).where(eq(workspaces.runId, runId));
    expect(delivered).toMatchObject({ promotionState: "done", promotionMode: "publish_branch" });
    expect(await git(remote, "show", `refs/heads/${delivered.publishedBranch}:reviewed.txt`)).toBe("approved");
    expect(await git(remote, "branch", "--list", "main")).toBe("");
  } finally {
    missingAgentAsset.onDefinitionRead = undefined;
    scriptAgentTurn(fake);
    await db.update(agentProjectLinks).set({
      taskParticipation: link.taskParticipation, deliveryPolicyOverride: link.deliveryPolicyOverride,
    }).where(eq(agentProjectLinks.id, link.id));
    await git(fixture.repo, "remote", "remove", "origin");
  }
});
