import type { ProjectAction } from "@/lib/authz";
import type { FakeExecutionHost } from "@/test-support/fake-execution-host";
import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { NextRequest } from "next/server";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { tasks, taskLaunchIntents, taskLaunchRequests, executionCommands, agentProjectLinks, runs, platformRuntimeSettings, projects, workspaces } from "@/lib/db/schema";
import { readBindingImpact } from "@/lib/agents/binding-review";
import { updateAgentLink } from "@/lib/agents/project-links";
import { deliverRunIfAutoReady } from "@/lib/runs/auto-delivery";
import { seedProjectRunnerReadiness } from "@/test-support/retained-outbound-host";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { acceptInteractiveTaskLaunch, acceptInteractiveHelperAgentTaskLaunch } from "@/lib/tasks/launch-intent";
import { taskLaunchOptionsSnapshot } from "@/lib/tasks/launch-options";
import { GET as taskLaunchOptions } from "@/app/api/task-launch-intents/options/route";
import { TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE } from "@/lib/tasks/launch-v2-receipt";
import { acceptVersionedInteractiveTaskLaunch, cancelVersionedInteractiveTaskLaunch } from "@/lib/tasks/launch-v2";
import { prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import * as taskLaunchFirstDispatch from "@/lib/tasks/launch-first-dispatch";
import * as taskAgentDefinition from "@/lib/tasks/launch-agent-definition";
import { taskLaunchErrorResponse } from "@/lib/tasks/launch-http";
import { insertAssignedTask } from "@/test-support/assigned-task";
import { mkdtempReal } from "@/test-support/worktree-test-root";
import { startMainPostgresTestDb, type StartedPostgresTestDb } from "@/test-support/pg-container";
import { git } from "@/test-support/git-fixture";
import { sourceLocatorDigest } from "@/lib/project-source";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { cancelInteractiveTaskLaunch } from "@/lib/tasks/launch-cancel";
import { captureOperationalBaseline, captureOperationalGeneration } from "@/lib/agents/operational-integrity";
import { taskAgentPreparationWorkspace } from "@/lib/tasks/launch-agent-execution";
import { loadTaskLaunchIntegrityLimit } from "@/lib/tasks/launch-events";
import { updateIntegritySettings } from "@/lib/workspace-integrity/settings";

import {
  seedLaunchAgentAdmissionSuite,
  settleLaunchFixture,
  teardownLaunchAgentAdmissionSuite,
  type LaunchAgentAdmissionContext,
  type LaunchAgentAdmissionFixture,
  submitProjectAgent as submitProjectAgentForFixture,
  launchTaskInput as launchTaskInputForCtx,
  request as requestForCtx,
  enableOutboundPlacement as enableOutboundPlacementForCtx,
  attachReportAgent as attachReportAgentForCtx,
  assignedDeliveryTask as assignedDeliveryTaskForCtx,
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
    databaseName: "task_agent_admission_delivery",
  });
  root = await mkdtempReal("task-agent-admission-delivery-");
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

const submitProjectAgent = (agentId: string, payload: unknown, requestKey?: string) => submitProjectAgentForFixture(fixture, agentId, payload, requestKey);
const launchTaskInput = () => launchTaskInputForCtx(ctx());
const request = (workspace: "none" | "repo_read" | "worktree") => requestForCtx(ctx(), workspace);
const enableOutboundPlacement = (resources: AsyncDisposableStack, omitOperations: string[]) => enableOutboundPlacementForCtx(ctx(), resources, omitOperations);
const attachReportAgent = (workspace: "none" | "repo_read", sourceBranch?: string) => attachReportAgentForCtx(ctx(), workspace, sourceBranch);
const assignedDeliveryTask = () => assignedDeliveryTaskForCtx(ctx());

it.each(["manual", "auto_on_ready"] as const)("records a task-bound Flow-driving agent as a manual source-backed Flow intent with the reviewed attachment policy (%s)", async (trigger) => {
  const { taskId } = await assignedDeliveryTask();
  const { db } = database;
  const link = { projectId: fixture.projectId, agentId: "launch-agents:facade" };
  const [defaults] = await db.select({ executionPolicyDefault: projects.executionPolicyDefault })
    .from(projects).where(eq(projects.id, fixture.projectId));
  await db.update(projects).set({
    executionPolicyDefault: { preset: "supervised", overrides: { promotion: "auto_on_ready" } },
  }).where(eq(projects.id, fixture.projectId));
  onTestFinished(async () => {
    await db.update(projects).set(defaults).where(eq(projects.id, fixture.projectId));
  });
  const automatic = trigger === "auto_on_ready";
  const policy = {
    targetBranch: automatic ? "release/v3" : "release/v2",
    strategy: "pull_request",
    ...(automatic ? { trigger } : {}),
  } as const;
  const update = async (deliveryPolicyOverride: typeof policy | null): Promise<void> =>
    updateAgentLink({
      ...link,
      review: (await readBindingImpact(db, link)).guard,
      patch: { deliveryPolicyOverride },
    }, db);
  await git(fixture.repo, "branch", policy.targetBranch, "main");
  await update(policy);
  onTestFinished(() => update(null));
  const query = new URLSearchParams({ taskId, agentId: link.agentId, helper: "1" });
  const options = await taskLaunchOptions(new Request(`http://localhost/api/task-launch-intents/options?${query}`, {
    headers: { Accept: `${TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE}, application/json` },
  }));
  const preview = await options.json();
  expect(options.status, JSON.stringify(preview)).toBe(200);
  expect(preview.target).toMatchObject({
    kind: "flow", flowId: fixture.flowId, targetBranch: policy.targetBranch,
    deliveryPolicy: { ...policy, trigger, push: "never" },
    autoPromote: automatic,
  });
  expect(preview.placementV2).toBeUndefined();
  const { POST } =
    await import("@/app/api/projects/[slug]/agents/[agentId]/launch/route");
  const response = await POST(
    new NextRequest(
      `http://localhost/api/projects/${fixture.projectId}/agents/launch-agents:facade/launch`,
      {
        method: "POST",
        headers: {
          origin: "http://localhost",
          "content-type": "application/json",
          "Idempotency-Key": randomUUID(),
        },
        body: JSON.stringify({
          taskId,
          expectedTaskRevision: preview.taskRevision,
          expectedSettingsToken: preview.settingsToken,
        }),
      },
    ),
    {
      params: Promise.resolve({
        slug: fixture.projectId,
        agentId: "launch-agents:facade",
      }),
    },
  );

  expect(response.status).toBe(202);
  const receipt = await response.json();
  const [intent] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, receipt.intentId));

  expect(intent.basis).toMatchObject({
    kind: "manual",
    userId: fixture.userId,
  });
  expect(intent.executionWitness).toMatchObject({
    role: "auxiliary", targetKind: "flow", flowId: fixture.flowId,
  });
  expect(intent.settingsSnapshot).toMatchObject({
    kind: "flow",
    flowId: fixture.flowId,
    targetBranch: policy.targetBranch,
    deliveryPolicy: { ...preview.target.deliveryPolicy, targetBranchOrigin: "link_override" },
    serverExecution: {
      kind: "agent_trigger",
      execution: {
        agentId: "launch-agents:facade",
        agentPolicyOverlay: { autoApply: "permissions" },
        agentDeliveryPolicyOverride: policy,
      },
    },
  });
  const bound = await prepareTaskLaunchIntent(db, receipt.intentId);
  expect(bound.state).toBe("run_bound");
  const [run] = await db.select({
    targetBranch: workspaces.targetBranch,
    deliveryPolicySnapshot: runs.deliveryPolicySnapshot,
  }).from(runs).innerJoin(workspaces, eq(workspaces.runId, runs.id)).where(eq(runs.id, bound.runId!));
  expect(run).toMatchObject({
    targetBranch: policy.targetBranch,
    deliveryPolicySnapshot: { ...preview.target.deliveryPolicy, targetBranchOrigin: "link_override" },
  });
  expect(intent.settingsSnapshot).toMatchObject({ autoPromote: automatic });
  const restore = new Error("restore the pending helper for teardown");
  await expect(db.transaction(async (tx) => {
    const [review] = await tx.update(runs).set({ status: "Review" }).where(eq(runs.id, bound.runId!))
      .returning({ hold: runs.promotionHold });
    const promote = vi.fn();

    await deliverRunIfAutoReady(bound.runId!, tx, promote);
    if (automatic) {
      expect(review.hold).toBeNull();
      expect(promote).toHaveBeenCalledExactlyOnceWith(bound.runId,
        { targetBranch: policy.targetBranch, autoOnReady: true }, expect.anything(), tx);
    } else {
      expect(review.hold).toMatchObject({ source: "launch" });
      expect(promote).not.toHaveBeenCalled();
    }
    throw restore;
  })).rejects.toBe(restore);
});

it.each(["manual", "auto_on_ready"] as const)("freezes the selected %s PR trigger and dispatches only approved assigned agent delivery", async (trigger) => {
  const { GET } = await import("@/app/api/runs/launch-options/route");
  const { db } = database;
  const { taskId, link } = await assignedDeliveryTask();
  const automatic = trigger === "auto_on_ready";
  const inherited = automatic ? "manual" : "auto_on_ready";
  const policy = { strategy: "pull_request", push: "never", targetBranch: null } as const;
  await db.update(agentProjectLinks).set({
    taskParticipation: "manual", deliveryPolicyOverride: { ...policy, trigger: inherited },
  }).where(eq(agentProjectLinks.id, link.id));
  onTestFinished(async () => {
    await db.update(agentProjectLinks).set({
      taskParticipation: link.taskParticipation, deliveryPolicyOverride: link.deliveryPolicyOverride,
    }).where(eq(agentProjectLinks.id, link.id));
  });
  const options = await GET(new NextRequest(`http://localhost/api/runs/launch-options?taskId=${taskId}`));
  const preview = await options.json();
  expect(preview).toMatchObject({
    assignedAgent: { automaticDeliverySupported: true },
    deliveryPolicyDefault: { strategy: "pull_request", trigger: inherited },
  });
  const receipt = await acceptInteractiveTaskLaunch(db, await interactiveTaskLaunchPrincipal(), {
    taskId, expectedTaskRevision: preview.task.revision, expectedTargetRevision: preview.task.targetRevision,
    expectedSettingsToken: preview.settingsToken, deliveryPolicy: { ...policy, trigger }, autoPromote: automatic,
  }, randomUUID());
  const [intent] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, receipt.intentId));
  expect(intent.settingsSnapshot).toMatchObject({
    autoPromote: automatic, deliveryPolicy: { strategy: "pull_request", trigger },
  });
  const { runId } = await prepareTaskLaunchIntent(db, receipt.intentId);
  if (!runId) throw new Error("Expected a bound assigned-agent Run");
  const restore = new Error("Restore pending agent for teardown");
  await expect(db.transaction(async (tx) => {
    const [review] = await tx.update(runs).set({ status: "Review" }).where(eq(runs.id, runId)).returning();
    const promote = vi.fn();
    await deliverRunIfAutoReady(runId, tx, promote);
    expect(review.deliveryPolicySnapshot).toMatchObject({ strategy: "pull_request", trigger });
    expect(review.promotionHold).toEqual(automatic ? null : expect.objectContaining({ source: "launch" }));
    expect(promote).toHaveBeenCalledTimes(automatic ? 1 : 0);
    throw restore;
  })).rejects.toBe(restore);
});

it("round-trips inherited remote assigned agent policies as manual and refuses explicit automation before reservation", async () => {
  const { GET } = await import("@/app/api/runs/launch-options/route");
  const { db } = database;
  const projectId = randomUUID();
  const repoUrl = "https://git.example.test/team/remote.git";
  await db.insert(projects).values({
    id: projectId, slug: projectId, name: "Remote agent delivery", taskKey: "RMD",
    sourceKind: "remote", repoUrl, repoPath: null, maisterYamlPath: null,
    sourceLocatorDigest: sourceLocatorDigest(repoUrl), executionHostAutoPlacement: true,
  });
  await database.pool.query(
    `INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name)
     SELECT $1,$2,package_install_id,package_name FROM project_package_attachments
     WHERE project_id=$3 AND package_name='launch-agents'`, [randomUUID(), projectId, fixture.projectId],
  );
  const linkId = randomUUID();
  await db.insert(agentProjectLinks).values({
    id: linkId, projectId, agentId: "launch-agents:delivery", taskParticipation: "manual",
  });
  await using resources = new AsyncDisposableStack();
  const pair = await enableOutboundPlacement(resources, []);
  await seedProjectRunnerReadiness(db, {
    projectId, hostId: pair.hostId, adminId: fixture.userId, runnerId: fixture.runnerId,
  });
  const principal = await interactiveTaskLaunchPrincipal();
  for (const strategy of ["pull_request", "publish_branch"] as const) {
    const taskId = randomUUID();
    const automatic = { strategy, push: "on_success", trigger: "auto_on_ready", targetBranch: null } as const;
    await db.update(agentProjectLinks).set({ deliveryPolicyOverride: automatic }).where(eq(agentProjectLinks.id, linkId));
    await insertAssignedTask(db, {
      id: taskId, projectId, number: strategy === "pull_request" ? 1 : 2, title: strategy, prompt: strategy,
      assignedAgentLinkId: linkId, targetRevision: 1, targetSource: "explicit",
    });
    const options = await GET(new NextRequest(`https://maister.test/api/runs/launch-options?taskId=${taskId}&executionHostId=${pair.hostId}`));
    const preview = await options.json();
    expect(preview).toMatchObject({
      assignedAgent: { automaticDeliverySupported: false, eligible: true },
      deliveryPolicyDefault: { strategy, push: "on_success", trigger: "manual" },
      settingsToken: expect.any(String),
    });
    const body = {
      taskId, expectedTaskRevision: preview.task.revision, expectedTargetRevision: preview.task.targetRevision,
      expectedSettingsToken: preview.settingsToken, placement: preview.placementV2,
    };
    await expect(acceptVersionedInteractiveTaskLaunch(db, principal, {
      ...body, deliveryPolicy: automatic, autoPromote: true,
    }, randomUUID())).rejects.toMatchObject({ details: { reason: "delivery_policy_inconsistent" } });
    const receipt = await acceptVersionedInteractiveTaskLaunch(db, principal, {
      ...body, deliveryPolicy: preview.deliveryPolicyDefault, autoPromote: false,
    }, randomUUID());
    expect(receipt.kind).toBe("pendingSource");
    await cancelVersionedInteractiveTaskLaunch(db, principal, receipt.requestId, receipt.stateVersion, randomUUID());
  }
});

it("retains the real workspace limit for a recovered bound launch until the held revision changes", async () => {
  const db = database.db;
  const accepted = await acceptInteractiveTaskLaunch(
    db,
    await interactiveTaskLaunchPrincipal(),
    await request("none"),
    randomUUID(),
  );
  const bound = await prepareTaskLaunchIntent(db, accepted.intentId);
  const [run] = await db.select().from(runs).where(eq(runs.id, bound.runId!));
  const { cwd, repoPath, projectSlug } = await taskAgentPreparationWorkspace(
    db,
    run,
  );
  const bytes = 1048577;

  await mkdir(cwd, { recursive: true });
  await writeFile(path.join(cwd, "large-source"), Buffer.alloc(bytes));
  const baseline = await captureOperationalGeneration(
    db,
    cwd,
    await captureOperationalBaseline(db, cwd, "plain_directory"),
    [],
  );

  await db
    .update(runs)
    .set({
      operationalIntegrityBaseline: {
        ...baseline,
        owner: { cwd, repoPath, projectSlug },
      },
    })
    .where(eq(runs.id, run.id));
  await db
    .update(taskLaunchIntents)
    .set({
      state: "queued",
      dueAt: new Date(0),
      stateVersion: sql`${taskLaunchIntents.stateVersion} + 1`,
    })
    .where(eq(taskLaunchIntents.id, accepted.intentId));
  const [seeded] = await db
    .insert(platformRuntimeSettings)
    .values({
      id: "singleton",
      defaultRunnerId: fixture.runnerId,
    })
    .onConflictDoNothing()
    .returning({ id: platformRuntimeSettings.id });
  let heldRevision: number;

  try {
    await updateIntegritySettings(db, { maxSizeMiB: 1 }, "test");
    const held = await prepareTaskLaunchIntent(db, accepted.intentId);

    expect(held).toMatchObject({
      runId: run.id,
      state: "held",
      reason: "launch_agent_integrity_refused",
    });
    heldRevision = held.stateVersion;
  } finally {
    if (seeded)
      await db
        .delete(platformRuntimeSettings)
        .where(eq(platformRuntimeSettings.id, seeded.id));
    else await updateIntegritySettings(db, { maxSizeMiB: null }, "test");
  }
  expect(await loadTaskLaunchIntegrityLimit(db, run.id)).toMatchObject({
    stage: "dispatch",
    resource: "primary",
    limitAxis: "bytes",
    observed: bytes,
    maximum: 1048576,
    unit: "B",
  });
  await cancelInteractiveTaskLaunch(
    db,
    await interactiveTaskLaunchPrincipal(),
    accepted.intentId,
    { expectedStateVersion: heldRevision },
    randomUUID(),
  );
  expect(await loadTaskLaunchIntegrityLimit(db, run.id)).toBeUndefined();
});

it("retains a first-dispatch limit in the terminal cause of a Running delivery agent", async () => {
  const db = database.db;
  const accepted = await acceptInteractiveTaskLaunch(
    db,
    await interactiveTaskLaunchPrincipal(),
    await request("none"),
    randomUUID(),
  );
  const bound = await prepareTaskLaunchIntent(db, accepted.intentId);
  const [run] = await db.select().from(runs).where(eq(runs.id, bound.runId!));
  const { cwd } = await taskAgentPreparationWorkspace(db, run);

  await mkdir(cwd, { recursive: true });
  await writeFile(path.join(cwd, "large-source"), Buffer.alloc(1048577));
  const { tryStartRun } = await import("@/lib/scheduler");
  const { startAgentSession } = await import("@/lib/agents/launch");
  const { loadRunTerminalCause } = await import("@/lib/runs/terminal-cause");

  expect((await tryStartRun(run.id, { db })).started).toBe(true);
  const [seeded] = await db
    .insert(platformRuntimeSettings)
    .values({
      id: "singleton",
      defaultRunnerId: fixture.runnerId,
    })
    .onConflictDoNothing()
    .returning({ id: platformRuntimeSettings.id });
  const commit = taskLaunchFirstDispatch.commitTaskAgentLaunchFirstDispatch;
  const check = vi
    .spyOn(taskLaunchFirstDispatch, "commitTaskAgentLaunchFirstDispatch")
    .mockImplementationOnce(async (...args) => {
      await updateIntegritySettings(db, { maxSizeMiB: 1 }, "test");
      try {
        return await commit(...args);
      } finally {
        await updateIntegritySettings(db, { maxSizeMiB: null }, "test");
      }
    });
  const creates = fake.callsOf("createSession").length;

  try {
    await startAgentSession(run.id, { db });
  } finally {
    check.mockRestore();
    if (seeded)
      await db
        .delete(platformRuntimeSettings)
        .where(eq(platformRuntimeSettings.id, seeded.id));
  }
  const [settled] = await db.select().from(runs).where(eq(runs.id, run.id));

  expect(settled.status).toBe("Failed");
  expect(fake.callsOf("createSession")).toHaveLength(creates);
  expect(await loadRunTerminalCause(db, run.id, settled.status)).toMatchObject({
    reason: "launch_agent_integrity_refused",
    integrityLimit: { stage: "dispatch", limitAxis: "bytes", maximum: 1048576 },
  });
});

it("fails an initial primary dispatch when the frozen definition disappears before spawn", async () => {
  const db = database.db;
  const { taskId, link } = await assignedDeliveryTask();
  const { tryStartRun } = await import("@/lib/scheduler");
  const { startAgentSession } = await import("@/lib/agents/launch");
  const source = path.join(root, "package", "maister-agents", "delivery.md");

  await db.update(agentProjectLinks).set({ taskParticipation: "manual" }).where(eq(agentProjectLinks.id, link.id));
  try {
    const preview = await taskLaunchOptionsSnapshot(db, fixture.projectId, { taskId });
    const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
    const accepted = await acceptInteractiveTaskLaunch(db, await interactiveTaskLaunchPrincipal(), {
      taskId, expectedTaskRevision: task.revision, expectedTargetRevision: task.targetRevision,
      expectedSettingsToken: preview.settingsToken,
    }, randomUUID());
    const { runId } = await prepareTaskLaunchIntent(db, accepted.intentId);
    if (!runId) throw new Error("Expected a bound primary attempt");
    expect((await tryStartRun(runId, { db })).started).toBe(true);
    // Lose the provider after admission checks, at the exact read used by Resume.
    const load = taskAgentDefinition.frozenTaskAgentDefinition;
    const reader = vi.spyOn(taskAgentDefinition, "frozenTaskAgentDefinition")
      .mockImplementationOnce(async (...args) => {
        await rename(source, source + ".missing");
        try {
          return await load(...args);
        } finally {
          await rename(source + ".missing", source);
        }
      });
    try {
      await startAgentSession(runId, { db });
      expect(reader).toHaveBeenCalledOnce();
    } finally {
      reader.mockRestore();
    }
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run).toMatchObject({ status: "Failed", executionRole: "primary" });
    expect(await db.select().from(executionCommands).where(and(
      eq(executionCommands.runId, runId), inArray(executionCommands.kind, ["session.create", "session.prompt"]),
    ))).toEqual([]);
  } finally {
    await db.update(agentProjectLinks).set({ taskParticipation: link.taskParticipation })
      .where(eq(agentProjectLinks.id, link.id));
  }
});

it.each(["package", "definition", "capture", "captured_definition"] as const)(
  "refuses a missing accepted agent %s with a safe typed cause",
  async (stage) => {
    const body = await request("none");
    const accepted = await acceptInteractiveTaskLaunch(
      database.db,
      await interactiveTaskLaunchPrincipal(),
      body,
      randomUUID(),
    );
    const bound = await prepareTaskLaunchIntent(database.db, accepted.intentId);
    const [run] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, bound.runId!));
    const installedPath = path.join(root, "package");
    let error: unknown;

    const sourcePath = path.join(
      installedPath,
      "maister-agents",
      "delivery.md",
    );

    if (stage === "package")
      await rename(installedPath, `${installedPath}-missing`);
    if (stage === "definition") missingAgentAsset.source = sourcePath;
    if (stage === "capture") missingAgentAsset.package = installedPath;
    if (stage === "captured_definition")
      missingAgentAsset.capturedDefinition = true;
    try {
      if (stage === "capture" || stage === "captured_definition")
        await taskAgentDefinition.captureTaskAgentPackage(database.db, run);
      else await taskAgentDefinition.frozenTaskAgentDefinition(database.db, run);
    } catch (failure) {
      error = failure;
    } finally {
      missingAgentAsset.source = "";
      missingAgentAsset.package = "";
      missingAgentAsset.capturedDefinition = false;
      const removedPath = stage === "definition" ? sourcePath : installedPath;

      if (stage !== "captured_definition")
        await rename(`${removedPath}-missing`, removedPath);
    }
    expect(error).toMatchObject({
      code: "PRECONDITION",
      details: {
        reason:
          stage === "definition" || stage === "captured_definition"
            ? "launch_agent_definition_changed"
            : "launch_agent_package_changed",
      },
      cause: { code: "ENOENT" },
    });
    const response = taskLaunchErrorResponse(error);
    const responseBody = await response.text();

    expect(response.status).toBe(409);
    expect(responseBody).not.toContain(installedPath);
    expect(responseBody).not.toContain("ENOENT");
    expect(
      (await database.db.select().from(runs).where(eq(runs.id, run.id)))[0]
        .status,
    ).toBe("Pending");
    const commands = await database.pool.query<{ n: number }>(
      "SELECT count(*)::int n FROM execution_commands WHERE run_id=$1 AND kind IN ('session.create','session.prompt')",
      [run.id],
    );

    expect(commands.rows[0].n).toBe(0);
  },
);

it.each(["none", "repo_read"] as const)("refuses explicit Git delivery on a %s helper before reserving work", async (workspace) => {
  const { db } = database;
  const { agentId, ...body } = await request(workspace);
  const deliveryPolicy = {
    strategy: "publish_branch", push: "on_success", trigger: "auto_on_ready", targetBranch: null,
  } as const;
  const response = await submitProjectAgent(agentId, { ...body, deliveryPolicy });

  expect(response.status).toBe(422);
  expect(await response.json()).toMatchObject({ details: { reason: "delivery_policy_inconsistent" } });
  await expect(taskLaunchOptionsSnapshot(db, fixture.projectId, {
    agentId, taskId: body.taskId, workspace, deliveryPolicy,
  }, undefined, { helperAuxiliary: true })).rejects.toMatchObject({
    details: { reason: "delivery_policy_inconsistent" },
  });
  expect(await db.$count(taskLaunchRequests, eq(taskLaunchRequests.taskId, body.taskId))).toBe(0);
  expect(await db.$count(taskLaunchIntents, eq(taskLaunchIntents.taskId, body.taskId))).toBe(0);
});

it("preserves the publication selected for a writable helper on a report attachment", async () => {
  const { db } = database;
  const { taskId } = await request("none");
  const { agentId } = await attachReportAgent("none");
  const selection = {
    agentId, taskId, workspace: "worktree",
    deliveryPolicy: { strategy: "publish_branch", push: "on_success", trigger: "auto_on_ready", targetBranch: null },
  } as const;
  const preview = await taskLaunchOptionsSnapshot(db, fixture.projectId, selection, undefined, { helperAuxiliary: true });
  expect(preview.target?.deliveryPolicy).toMatchObject({ strategy: "publish_branch", trigger: "auto_on_ready" });
  const accepted = await acceptInteractiveHelperAgentTaskLaunch(db, await interactiveTaskLaunchPrincipal(), {
    ...selection, expectedTaskRevision: preview.taskRevision, expectedSettingsToken: preview.settingsToken,
  }, randomUUID());
  const bound = await prepareTaskLaunchIntent(db, accepted.intentId);
  expect(bound.state).toBe("run_bound");
  const [run] = await db.select().from(runs).where(eq(runs.id, bound.runId!));
  expect(run).toMatchObject({
    executionRole: "auxiliary", agentWorkspace: "worktree",
    deliveryPolicySnapshot: { ...preview.target?.deliveryPolicy, deliveryObligation: "code_delivery" },
  });
});

it("keeps assigned reports manual under an automatic project merge policy", async () => {
  const { taskLaunchPolicyNeutralPreview } = await import("@/lib/tasks/launch-resolution");
  const link = await attachReportAgent("none");
  const task = await insertAssignedTask(database.db, {
    ...(await launchTaskInput()),
    assignedAgentLinkId: link.id, targetRevision: 1, targetSource: "explicit",
    promotionMode: "pull_request", executionPolicy: { preset: "unattended" },
  });
  const taskId = task.id;
  const [project] = await database.db.select().from(projects).where(eq(projects.id, fixture.projectId));
  try {
    await database.db.update(projects).set({
      deliveryPolicyDefault: { strategy: "merge", push: "never", trigger: "auto_on_ready", targetBranch: "release" },
    }).where(eq(projects.id, fixture.projectId));
    const { PATCH } = await import("@/app/api/projects/[slug]/tasks/[number]/route");
    const { GET } = await import("@/app/api/runs/launch-options/route");
    const edited = await PATCH(new NextRequest(
      `http://localhost/api/projects/${project.slug}/tasks/${task.number}`,
      {
        method: "PATCH",
        headers: { Origin: "http://localhost", "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Review report scope", prompt: task.prompt, priority: task.priority,
          runnerId: null, expectedRevision: task.revision,
        }),
      },
    ), { params: Promise.resolve({ slug: project.slug, number: String(task.number) }) });
    expect(edited.status).toBe(200);
    const response = await GET(new NextRequest(`http://localhost/api/runs/launch-options?taskId=${taskId}`));
    expect(response.status).toBe(200);
    const session = await response.json();
    expect(session).toMatchObject({
      assignedAgent: { workspace: "none", eligible: true },
      deliveryPolicyDefault: { trigger: "manual", push: "never" },
      executionPolicyDefault: { preset: "supervised" },
    });
    const preview = await taskLaunchPolicyNeutralPreview(database.db, taskId, {});
    expect(preview.resolvedAgentDeliveryPolicy).toMatchObject({
      strategy: "merge", trigger: "manual", push: "never", deliveryObligation: "non_code_report",
      targetBranch: "release", targetBranchOrigin: "project_default",
    });
    const accepted = await acceptInteractiveTaskLaunch(database.db, await interactiveTaskLaunchPrincipal(), {
      taskId, expectedTaskRevision: session.task.revision, expectedTargetRevision: session.task.targetRevision,
      expectedSettingsToken: session.settingsToken,
    }, randomUUID());
    const [intent] = await database.db.select().from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, accepted.intentId));
    expect(intent.settingsSnapshot).toMatchObject({
      workspace: "none", executionPolicy: session.executionPolicyDefault,
      deliveryPolicy: { ...session.deliveryPolicyDefault, deliveryObligation: "non_code_report" },
    });
  } finally {
    await database.db.update(projects).set({ deliveryPolicyDefault: project.deliveryPolicyDefault })
      .where(eq(projects.id, fixture.projectId));
  }
});

it("defers terminal cleanup while an accepted baseline owner is active and fences its late publication", async () => {
  const previousCap = process.env.MAISTER_MAX_CONCURRENT_AGENTS;
  const { access } = await import("node:fs/promises");
  const { openAgentPreparation } =
    await import("@/lib/agents/preparation-workspace");
  const { captureOperationalBaseline } =
    await import("@/lib/agents/operational-integrity");
  const { taskAgentPreparationWorkspace } =
    await import("@/lib/tasks/launch-agent-execution");
  const { prepareAgentRunFinalization } =
    await import("@/lib/agents/finalization");
  const { runPlainAgentDirectoryGcSweep } =
    await import("@/lib/gc/plain-agent-directory-gc");
  const { tryStartRun } = await import("@/lib/scheduler");
  const { addDetachedWorktree } = await import("@/lib/worktree");
  const { runContextMountGcSweep } = await import("@/lib/gc/context-mount-gc");
  const { releaseRunContextMounts } =
    await import("@/lib/context-mounts/terminal");

  process.env.MAISTER_MAX_CONCURRENT_AGENTS = "8";
  let owner: Awaited<ReturnType<typeof openAgentPreparation>> | null = null;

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
      throw new Error(`Accepted cleanup fixture did not bind: ${bound.reason}`);
    expect((await tryStartRun(bound.runId, { db: database.db })).started).toBe(
      true,
    );
    const [run] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, bound.runId));
    const descriptor = await taskAgentPreparationWorkspace(database.db, run);
    const marker = path.join(descriptor.cwd, "owned-baseline-input.txt");

    await mkdir(descriptor.cwd, { recursive: true });
    await writeFile(marker, "Preserve this while preparation owns it");
    const mountPath = path.join(
      root,
      ".maister",
      fixture.projectId,
      "runs",
      run.id,
      "context",
      fixture.projectId,
    );

    await mkdir(path.dirname(mountPath), { recursive: true });
    await addDetachedWorktree({
      projectRepoPath: fixture.repo,
      worktreePath: mountPath,
      committish: "HEAD",
    });
    await database.db
      .update(runs)
      .set({
        contextMounts: [
          {
            projectId: fixture.projectId,
            slug: fixture.projectId,
            repoPath: fixture.repo,
            mountPath,
            committish: "HEAD",
          },
        ],
      })
      .where(eq(runs.id, run.id));
    owner = await openAgentPreparation(database.db, {
      runId: run.id,
      assignmentId: run.executionAssignmentId!,
      ...descriptor,
    });
    const baseline = await owner.runEffect(() =>
      captureOperationalBaseline(
        database.db as unknown as import("@/lib/execution-host/db").Db,
        descriptor.cwd,
        descriptor.resourceKind,
      ),
    );
    const terminal = await prepareAgentRunFinalization(run.id, "Abandoned", {
      db: database.db,
      expectedAssignmentId: run.executionAssignmentId!,
    });
    const terminalResult = await database.db.transaction(terminal.apply);

    expect(terminalResult.finalized).toBe(true);
    await terminal.afterCommit(terminalResult);
    const busySweep = await runPlainAgentDirectoryGcSweep({
      candidates: [
        {
          runId: run.id,
          projectSlug: fixture.projectId,
          status: "Abandoned",
          taskLaunchIntentId: accepted.intentId,
        },
      ],
    });

    expect(busySweep.failed).toBe(1);
    await expect(
      releaseRunContextMounts({ runId: run.id, db: database.db }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const busyMountSweep = await runContextMountGcSweep({
      db: database.db,
      root,
    });

    expect(busyMountSweep.failed).toBeGreaterThanOrEqual(1);
    await expect(access(mountPath)).resolves.toBeUndefined();
    await expect(access(marker)).resolves.toBeUndefined();
    await expect(
      owner.publishBaseline({
        ...baseline,
        owner: {
          cwd: descriptor.cwd,
          repoPath: descriptor.repoPath,
          projectSlug: descriptor.projectSlug,
        },
      }),
    ).rejects.toMatchObject({ details: { reason: "assignment_fenced" } });
    await owner.release();
    owner = null;
    const completedSweep = await runPlainAgentDirectoryGcSweep({
      candidates: [
        {
          runId: run.id,
          projectSlug: fixture.projectId,
          status: "Abandoned",
          taskLaunchIntentId: accepted.intentId,
        },
      ],
    });

    expect(completedSweep.removed).toBe(1);
    const completedMountSweep = await runContextMountGcSweep({
      db: database.db,
      root,
      now: () => new Date(Date.now() + 120_000),
    });

    expect(completedMountSweep.removed).toBeGreaterThanOrEqual(1);
    await expect(access(mountPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
    const commands = await database.pool.query(
      "SELECT count(*)::int n FROM execution_commands WHERE run_id=$1 AND kind IN ('session.create','session.prompt')",
      [run.id],
    );

    expect(commands.rows[0].n).toBe(0);
  } finally {
    await owner?.release();
    if (previousCap === undefined)
      delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
    else process.env.MAISTER_MAX_CONCURRENT_AGENTS = previousCap;
  }
});
