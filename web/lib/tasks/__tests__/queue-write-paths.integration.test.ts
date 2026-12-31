// ADR-121 §3 (T7/T8): priority + advisory-confidence + pause write paths against
// real Postgres. Covers the shared SET/CLEAR mapper from BOTH the human task
// service and the agent triage service, plus the Backlog gate / pause exemption.

import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { and, eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { readBindingImpact } from "@/lib/agents/binding-review";
import { attachAgent, updateAgentLink } from "@/lib/agents/project-links";
import { registerPackageAgents } from "@/lib/agents/registry";
import * as fullSchema from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import type { Db } from "@/lib/execution-host/db";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { attachPackage, installPackageRevision } from "@/lib/packages/attach";
import { getBoardData } from "@/lib/queries/board";
import { listProjectTaskTargets } from "@/lib/queries/project-catalog";
import { getWorkTable } from "@/lib/queries/work-table";
import { runAutoLaunchTriagedJob } from "@/lib/scheduler/handlers/auto-launch-triaged";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { setDefaultTransportForTests } from "@/lib/execution-host/default-transport";
import { reconcilePendingTaskLaunchSources } from "@/lib/tasks/launch-v2-source";
import { loadC2CandidateRows } from "@/lib/scheduler/c2-eligibility";
import { createTask, updateTask } from "@/lib/services/tasks";
import {
  applyTriageFlag,
  applyTriageVerdict,
  setTaskQueueFields,
} from "@/lib/services/triage";
import { automaticQualificationRequestKey, enqueueQualifiedAutomaticTaskLaunch } from "@/lib/tasks/launch-automatic-enqueue";
import { cancelInteractiveTaskLaunch } from "@/lib/tasks/launch-cancel";
import { prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { claimTaskLaunchIntent, lockedTaskLaunchClaim } from "@/lib/tasks/launch-dispatch-claim";
import { taskLaunchOptionsSnapshot } from "@/lib/tasks/launch-options";
import { replaceInteractiveTaskLaunch } from "@/lib/tasks/launch-replace";
import {
  acceptVersionedInteractiveTaskLaunch,
  cancelVersionedInteractiveTaskLaunch,
  versionedLaunchPayloadDigest,
} from "@/lib/tasks/launch-v2";
import { taskAgentAttachmentDigest } from "@/lib/tasks/agent-attachment-digest";
import { AGENT_TASK_CONTRACT_SHA256 } from "@/lib/run-results/agent-task-schema";
import { pendingLaunchEnvelope } from "@/lib/tasks/launch-placement-policy";
import { buildTaskLaunchExecutionWitness } from "@/lib/tasks/launch-target-assignment";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { armedAutomaticTaskLaunchBasis } from "@/lib/tasks/launch-automatic";
import {
  acceptInteractiveHelperAgentTaskLaunch,
  acceptInteractiveTaskLaunch,
  taskLaunchSettingsToken,
} from "@/lib/tasks/launch-intent";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import {
  loadTaskQualificationInput,
  prepareTaskQualification,
} from "@/lib/tasks/qualification";
import { automaticAgentTargetEligibilityPredicate, automaticArmStateSql } from "@/lib/tasks/qualification-predicates";
import { requestTaskRequalificationIfCurrent } from "@/lib/tasks/qualification-requalification";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { git, initRepo } from "@/test-support/git-fixture";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { qualificationFixture } from "@/test-support/task-qualification";
import { mkdtempReal } from "@/test-support/worktree-test-root";

const schema = fullSchema as unknown as Record<string, any>;
const { tasks } = schema;

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;
let userId: string;
let tempRoot: string;
let supervisor: Awaited<ReturnType<typeof fakeExecutionHosts>>;

vi.mock("@/lib/db/client", async (original) => ({
  ...(await original<typeof import("@/lib/db/client")>()),
  getDb: () => testDatabase.db,
}));

vi.mock("@/lib/authz", async (original) => ({
  ...(await original<typeof import("@/lib/authz")>()),
  requireActiveSession: async () => ({ id: userId }),
}));

let seq = 0;

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "maister_queue_write_test",
  });

  db = testDatabase.db;
  tempRoot = await mkdtempReal("queue-write-paths-");
  supervisor = await fakeExecutionHosts(testDatabase.db);

  userId = randomUUID();
  await db.insert(schema.users).values({
    id: userId,
    email: `qw-${userId.slice(0, 8)}@example.test`,
    role: "admin",
    accountStatus: "active",
  });
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
});

async function seedTask(
  status: "Backlog" | "InFlight" = "Backlog",
): Promise<{ projectId: string; taskId: string }> {
  const projectId = randomUUID();
  const taskId = randomUUID();
  const slug = `qw-${projectId.slice(0, 8)}`;

  await db.insert(schema.projects).values({
    id: projectId,
    slug,
    name: `QW ${slug}`,
    repoPath: `/tmp/${slug}`,
    taskKey: `Q${projectId.slice(0, 8)}`.toUpperCase(),
  });

  seq += 1;
  await db.insert(schema.tasks).values({
    id: taskId,
    projectId,
    number: seq,
    title: "t",
    prompt: "p",
    status,
  });

  return { projectId, taskId };
}

async function readTask(
  taskId: string,
  projectId: string,
): Promise<{
  priority: string;
  triageConfidence: string | null;
  queuePaused: boolean;
  triageStatus: string | null;
}> {
  const rows = await db
    .select({
      priority: tasks.priority,
      triageConfidence: tasks.triageConfidence,
      queuePaused: tasks.queuePaused,
      triageStatus: tasks.triageStatus,
    })
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId)));

  return rows[0] as any;
}

const ACTOR = (id: string) => ({ type: "user" as const, id });

describe("ADR-121 human write path (updateTask)", () => {
  it("round-trips priority + confidence: SET → CLEAR → re-SET", async () => {
    const { projectId, taskId } = await seedTask();

    await updateTask(
      taskId,
      projectId,
      { priority: "high", triageConfidence: 0.5 },
      db,
    );
    let row = await readTask(taskId, projectId);

    expect(row.priority).toBe("high");
    expect(Number(row.triageConfidence)).toBe(0.5);

    // CLEAR: priority → 'normal', confidence → NULL.
    await updateTask(
      taskId,
      projectId,
      { priority: null, triageConfidence: null },
      db,
    );
    row = await readTask(taskId, projectId);
    expect(row.priority).toBe("normal");
    expect(row.triageConfidence).toBeNull();

    // re-SET.
    await updateTask(taskId, projectId, { priority: "urgent" }, db);
    row = await readTask(taskId, projectId);
    expect(row.priority).toBe("urgent");
  });

  it("writes queuePaused and exempts it from the Backlog gate (INV-10)", async () => {
    const backlog = await seedTask("Backlog");

    await updateTask(
      backlog.taskId,
      backlog.projectId,
      { queuePaused: true },
      db,
    );
    expect(
      (await readTask(backlog.taskId, backlog.projectId)).queuePaused,
    ).toBe(true);

    const inflight = await seedTask("InFlight");

    // Pause works while InFlight (dequeue a resume / stop auto-relaunch).
    await updateTask(
      inflight.taskId,
      inflight.projectId,
      { queuePaused: true },
      db,
    );
    expect(
      (await readTask(inflight.taskId, inflight.projectId)).queuePaused,
    ).toBe(true);

    // ...but a config field (priority) on an InFlight task is refused.
    try {
      await updateTask(
        inflight.taskId,
        inflight.projectId,
        { priority: "high" },
        db,
      );
      throw new Error("expected PRECONDITION");
    } catch (err) {
      expect(isMaisterError(err)).toBe(true);
      expect((err as { code: string }).code).toBe("PRECONDITION");
    }
  });
});

describe("ADR-121 agent write path (triage service)", () => {
  it("applyTriageVerdict sets priority+confidence alongside the verdict (triaged)", async () => {
    const { projectId, taskId } = await seedTask();

    await db.transaction(async (tx) => {
      await applyTriageVerdict(tx as any, {
        taskId,
        projectId,
        verdict: {},
        actor: ACTOR(userId),
        queueFields: { priority: "urgent", triageConfidence: 0.9 },
      });
    });

    const row = await readTask(taskId, projectId);

    expect(row.priority).toBe("urgent");
    expect(Number(row.triageConfidence)).toBe(0.9);
    expect(row.triageStatus).toBe("triaged");
  });

  it("applyTriageFlag accepts priority alongside a flag (F6 independence)", async () => {
    const { projectId, taskId } = await seedTask();

    await db.transaction(async (tx) => {
      await applyTriageFlag(tx as any, {
        taskId,
        projectId,
        actor: ACTOR(userId),
        queueFields: { priority: "low" },
      });
    });

    const row = await readTask(taskId, projectId);

    expect(row.priority).toBe("low");
    expect(row.triageStatus).toBe("flagged");
  });

  it("setTaskQueueFields is a pure update — no triage stamp", async () => {
    const { projectId, taskId } = await seedTask();

    await db.transaction(async (tx) => {
      await setTaskQueueFields(tx as any, {
        taskId,
        projectId,
        actor: ACTOR(userId),
        queueFields: { priority: "high", triageConfidence: 0.25 },
      });
    });

    const row = await readTask(taskId, projectId);

    expect(row.priority).toBe("high");
    expect(Number(row.triageConfidence)).toBe(0.25);
    expect(row.triageStatus).toBeNull();
  });
});

describe("joint authorization gate for automatic direct-agent work", () => {
  async function seedAutomaticAgentFixture(
    taskQueueSettings: {
      edgeDrain?: boolean;
      maxInFlightAuto?: number;
      allowAgentAutoLaunch?: boolean;
    } | null,
  ) {
    const projectId = randomUUID();
    const slug = `dar06-${projectId.slice(0, 8)}`;
    const repoPath = await initRepo(path.join(tempRoot, slug));
    const baseSha = await git(repoPath, "rev-parse", "HEAD");

    const runnerId = `runner-${projectId.slice(0, 8)}`;
    await db
      .insert(schema.platformAcpRunners)
      .values(testPlatformRunnerRow(runnerId, "claude"));
    await testDatabase.pool.query(
      "INSERT INTO platform_runtime_settings(id, default_runner_id) VALUES ('singleton', $1) ON CONFLICT (id) DO UPDATE SET default_runner_id = $1",
      [runnerId],
    );
    await db.insert(schema.projects).values({
      id: projectId,
      slug,
      name: `DAR06 ${slug}`,
      repoPath,
      taskKey: `D${projectId.slice(0, 7)}`.toUpperCase(),
      defaultRunnerId: runnerId,
      taskQualificationBaseline: "required",
      taskQualificationOverride: "required",
      taskQueueSettings,
    });
    await db.insert(schema.projectMembers).values({
      id: randomUUID(),
      projectId,
      userId,
      role: "owner",
    });

    const pkgName = `dar06-team-${projectId.slice(0, 6)}`;
    const pkgDir = path.join(tempRoot, `pkg-${projectId.slice(0, 8)}`);
    await mkdir(path.join(pkgDir, "maister-agents"), { recursive: true });
    await writeFile(
      path.join(pkgDir, "maister-package.yaml"),
      `schemaVersion: 1\nname: ${pkgName}\ncompat:\n  engine_min: "3.19.0"\n`,
      "utf8",
    );
    await writeFile(
      path.join(pkgDir, "maister-agents", "dev.md"),
      [
        "---",
        "name: Developer",
        "description: Direct task implementation agent",
        "kind: code_delivery",
        "mode: session",
        "workspace: worktree",
        "triggers: [manual]",
        "risk_tier: standard",
        "route_when: Suitable for scoped implementation tasks.",
        "---",
        "Implement the assigned task carefully.",
      ].join("\n"),
      "utf8",
    );

    const installed = await installPackageRevision({
      source: pkgDir,
      version: `${pkgName}/v1.0.0`,
      trustStatus: "trusted",
      db: db as unknown as Db,
    });
    await attachPackage({
      db: db as unknown as Db,
      projectId,
      projectSlug: slug,
      packageInstallId: installed.id,
      workspaceRoot: tempRoot,
    });
    await registerPackageAgents(installed.id, db as unknown as Db);

    const agentId = `${pkgName}:dev`;
    const review = (
      await readBindingImpact(db as unknown as Db, { projectId, agentId })
    ).guard;
    const { linkId } = await attachAgent(
      {
        projectId,
        agentId,
        review,
        enabled: true,
        taskParticipation: "manual",
      },
      db as unknown as Db,
    );

    return {
      projectId,
      slug,
      repoPath,
      baseSha,
      runnerId,
      agentId,
      linkId,
      packageInstallId: installed.id,
    };
  }

  async function submitAgentQualification(args: {
    projectId: string;
    taskId: string;
    linkId: string;
    expectedLinkRevision: number;
    enqueue: boolean;
  }) {
    const input = await loadTaskQualificationInput(
      db as unknown as Db,
      args.projectId,
      args.taskId,
    );
    const prepared = await prepareTaskQualification(db as unknown as Db, {
      projectId: args.projectId,
      taskId: args.taskId,
      author: { kind: "user", identity: `user:${userId}`, userId },
      request: {
        expectedInputRevision: input.inputRevision,
        expectedQualificationRevision: input.currentQualificationRevision,
        requestKey: randomUUID(),
        qualification: qualificationFixture(),
        routing: {
          targetKind: "agent",
          attachmentId: args.linkId,
          expectedLinkRevision: args.expectedLinkRevision,
          enqueue: args.enqueue,
        },
      },
    });

    return db.transaction(async (tx) => prepared.apply(tx as unknown as Db));
  }

  async function readLinkRevision(linkId: string): Promise<number> {
    const [row] = await db
      .select({ linkRevision: schema.agentProjectLinks.linkRevision })
      .from(schema.agentProjectLinks)
      .where(eq(schema.agentProjectLinks.id, linkId));

    return Number(row.linkRevision);
  }

  async function readTaskArmState(taskId: string) {
    const [row] = await db
      .select({
        launchMode: tasks.launchMode,
        launchArmedAt: tasks.launchArmedAt,
        assignedAgentLinkId: tasks.assignedAgentLinkId,
        triageStatus: tasks.triageStatus,
        launchIntent: tasks.launchIntent,
        queuePaused: tasks.queuePaused,
      })
      .from(tasks)
      .where(eq(tasks.id, taskId));

    return row;
  }

  it("IT-DAR-06: enforces the 2x3 project/link matrix, never infers from edgeDrain or triageConfidence, and preserves ADR-200 manual launch", async () => {
    // 1. Project allowAgentAutoLaunch=false with edgeDrain=true + link=automatic ->
    //    project denial reduces permitted participation to manual and prevents auto-arming.
    const denied = await seedAutomaticAgentFixture({ edgeDrain: true });
    const deniedReview = (
      await readBindingImpact(db as unknown as Db, {
        projectId: denied.projectId,
        agentId: denied.agentId,
      })
    ).guard;

    await updateAgentLink(
      {
        projectId: denied.projectId,
        agentId: denied.agentId,
        review: deniedReview,
        patch: { taskParticipation: "automatic" },
      },
      db as unknown as Db,
    );
    const deniedCatalog = await listProjectTaskTargets(
      denied.projectId,
      db as unknown as Db,
    );

    expect(deniedCatalog.agents).toHaveLength(1);
    expect(deniedCatalog.agents[0]?.taskParticipation).toBe("manual");

    const deniedTask = await createTask(
      {
        title: "Denied by project setting",
        prompt: "Must stay manual",
      },
      { projectId: denied.projectId },
      db as unknown as Db,
    );
    await updateTask(
      deniedTask.taskId,
      denied.projectId,
      { triageConfidence: 0.99 },
      db,
    );
    await submitAgentQualification({
      projectId: denied.projectId,
      taskId: deniedTask.taskId,
      linkId: denied.linkId,
      expectedLinkRevision: await readLinkRevision(denied.linkId),
      enqueue: true,
    });
    expect(await readTaskArmState(deniedTask.taskId)).toMatchObject({
      assignedAgentLinkId: denied.linkId,
      triageStatus: "triaged",
      launchMode: null,
      launchArmedAt: null,
    });

    // Enabling allowAgentAutoLaunch later NEVER retroactively arms the waiting task.
    await db
      .update(schema.projects)
      .set({
        taskQueueSettings: { edgeDrain: true, allowAgentAutoLaunch: true },
      })
      .where(eq(schema.projects.id, denied.projectId));
    expect(await readTaskArmState(deniedTask.taskId)).toMatchObject({
      launchMode: null,
      launchArmedAt: null,
    });

    // 2. Project allowAgentAutoLaunch=true across link participation {off, manual, automatic}
    const allowed = await seedAutomaticAgentFixture({
      edgeDrain: false,
      allowAgentAutoLaunch: true,
    });

    // 2a. link=manual -> assignable, NEVER armed even with enqueue=true + confidence=0.99
    const manualTask = await createTask(
      {
        title: "Manual link task",
        prompt: "Link is manual only",
      },
      { projectId: allowed.projectId },
      db as unknown as Db,
    );
    await updateTask(
      manualTask.taskId,
      allowed.projectId,
      { triageConfidence: 0.99 },
      db,
    );
    await submitAgentQualification({
      projectId: allowed.projectId,
      taskId: manualTask.taskId,
      linkId: allowed.linkId,
      expectedLinkRevision: await readLinkRevision(allowed.linkId),
      enqueue: true,
    });
    expect(await readTaskArmState(manualTask.taskId)).toMatchObject({
      assignedAgentLinkId: allowed.linkId,
      launchMode: null,
      launchArmedAt: null,
    });

    // Upgrading link to automatic NEVER retroactively arms manualTask.
    const autoReview = (
      await readBindingImpact(db as unknown as Db, {
        projectId: allowed.projectId,
        agentId: allowed.agentId,
      })
    ).guard;
    await updateAgentLink(
      {
        projectId: allowed.projectId,
        agentId: allowed.agentId,
        review: autoReview,
        patch: { taskParticipation: "automatic" },
      },
      db as unknown as Db,
    );
    expect(await readTaskArmState(manualTask.taskId)).toMatchObject({
      launchMode: null,
      launchArmedAt: null,
    });

    const allowedCatalog = await listProjectTaskTargets(
      allowed.projectId,
      db as unknown as Db,
    );
    expect(allowedCatalog.agents[0]?.taskParticipation).toBe("automatic");

    // 2b. Explicit intent 'none' and 'triage_only' NEVER arm; enqueue=false NEVER arms.
    for (const intent of ["none", "triage_only"] as const) {
      const blockedIntentTask = await createTask(
        {
          title: `Intent ${intent}`,
          prompt: "Must not auto-arm",
        },
        { projectId: allowed.projectId },
        db as unknown as Db,
      );
      await db
        .update(tasks)
        .set({ launchIntent: intent })
        .where(eq(tasks.id, blockedIntentTask.taskId));
      await submitAgentQualification({
        projectId: allowed.projectId,
        taskId: blockedIntentTask.taskId,
        linkId: allowed.linkId,
        expectedLinkRevision: await readLinkRevision(allowed.linkId),
        enqueue: true,
      });
      expect(await readTaskArmState(blockedIntentTask.taskId)).toMatchObject({
        assignedAgentLinkId: allowed.linkId,
        launchIntent: intent,
        launchMode: null,
        launchArmedAt: null,
      });
    }

    const noEnqueueTask = await createTask(
      {
        title: "No enqueue",
        prompt: "High confidence without enqueue",
      },
      { projectId: allowed.projectId },
      db as unknown as Db,
    );
    await updateTask(
      noEnqueueTask.taskId,
      allowed.projectId,
      { triageConfidence: 0.99 },
      db,
    );
    await submitAgentQualification({
      projectId: allowed.projectId,
      taskId: noEnqueueTask.taskId,
      linkId: allowed.linkId,
      expectedLinkRevision: await readLinkRevision(allowed.linkId),
      enqueue: false,
    });
    expect(await readTaskArmState(noEnqueueTask.taskId)).toMatchObject({
      assignedAgentLinkId: allowed.linkId,
      launchMode: null,
      launchArmedAt: null,
    });

    const completedTask = await createTask(
      { title: "Previously launched", prompt: "Terminal with a retained arm" },
      { projectId: allowed.projectId },
      db as unknown as Db,
    );
    await submitAgentQualification({
      projectId: allowed.projectId,
      taskId: completedTask.taskId,
      linkId: allowed.linkId,
      expectedLinkRevision: await readLinkRevision(allowed.linkId),
      enqueue: true,
    });
    await db
      .update(tasks)
      .set({ status: "Done" })
      .where(eq(tasks.id, completedTask.taskId));

    // 2c. All 5 conditions met -> arms launch_mode='auto' + launch_armed_at,
    //     passes SQL predicate AND armedAutomaticTaskLaunchBasis!
    const armedTask = await createTask(
      {
        title: "Fully armed task",
        prompt: "All five conditions satisfied",
      },
      { projectId: allowed.projectId },
      db as unknown as Db,
    );
    await submitAgentQualification({
      projectId: allowed.projectId,
      taskId: armedTask.taskId,
      linkId: allowed.linkId,
      expectedLinkRevision: await readLinkRevision(allowed.linkId),
      enqueue: true,
    });
    const armedState = await readTaskArmState(armedTask.taskId);
    expect(armedState.launchMode).toBe("auto");
    expect(armedState.launchArmedAt).toBeInstanceOf(Date);

    const eligibleRows = await db
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          eq(tasks.id, armedTask.taskId),
          automaticAgentTargetEligibilityPredicate(),
        ),
      );
    expect(eligibleRows.map((r) => r.id)).toEqual([armedTask.taskId]);

    const [armedTaskRowRaw] = await db
      .select()
      .from(tasks)
      .where(eq(tasks.id, armedTask.taskId));
    const armedTaskRow =
      armedTaskRowRaw as typeof fullSchema.tasks.$inferSelect;
    const fakeSettings = {
      workspace: "worktree",
      baseBranch: "main",
      baseCommit: allowed.baseSha,
    } as any;

    const basis = await armedAutomaticTaskLaunchBasis(
      db as unknown as Db,
      armedTaskRow,
      fakeSettings,
      allowed.baseSha,
    );
    expect(basis.kind).toBe("automatic");
    expect(basis.evidenceSha).toBe(allowed.baseSha);

    // Completed tasks must not fill the first page, even with a large valid cap.
    await db
      .update(schema.projects)
      .set({
        taskQueueSettings: {
          edgeDrain: true,
          allowAgentAutoLaunch: true,
          maxInFlightAuto: 2_147_483_648,
        },
      })
      .where(eq(schema.projects.id, allowed.projectId));
    const candidates = await loadC2CandidateRows(db, "agent", {
      filterSchedulableCapacity: true,
      limit: 1,
    });
    expect(candidates.map((row) => row.taskId)).toEqual([armedTask.taskId]);

    // Prove that the capacity selector really applies the pre-limit predicate.
    await db.update(schema.projects).set({
      taskQueueSettings: { edgeDrain: false, allowAgentAutoLaunch: true },
    }).where(eq(schema.projects.id, allowed.projectId));
    expect(await loadC2CandidateRows(db, "agent", {
      filterSchedulableCapacity: true, limit: 1,
    })).toEqual([]);
    expect((await loadC2CandidateRows(db, "agent", { limit: 1 }))[0].taskId)
      .toBe(armedTask.taskId);
    await db.update(schema.projects).set({
      taskQueueSettings: { edgeDrain: true, allowAgentAutoLaunch: true },
    }).where(eq(schema.projects.id, allowed.projectId));

    // 3. Pre-effect rechecks: SHA, branch, pause, open clarification, blocking relation,
    //    untrusted package, and project opt-out all refuse before effect.
    await expect(
      armedAutomaticTaskLaunchBasis(
        db as unknown as Db,
        armedTaskRow,
        fakeSettings,
        "0".repeat(40),
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "qualification_evidence_stale" },
    });

    await expect(
      armedAutomaticTaskLaunchBasis(
        db as unknown as Db,
        armedTaskRow,
        { ...fakeSettings, baseBranch: "release" },
        allowed.baseSha,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "qualification_evidence_stale" },
    });

    await expect(
      armedAutomaticTaskLaunchBasis(
        db as unknown as Db,
        { ...armedTaskRow, queuePaused: true },
        fakeSettings,
        allowed.baseSha,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "queue_paused" },
    });

    // Open blocking clarification refuses (also triggers qualification invalidation)
    const clarificationTask = await createTask(
      {
        title: "Clarification blocked task",
        prompt: "Needs answer before auto launch",
      },
      { projectId: allowed.projectId },
      db as unknown as Db,
    );
    await submitAgentQualification({
      projectId: allowed.projectId,
      taskId: clarificationTask.taskId,
      linkId: allowed.linkId,
      expectedLinkRevision: await readLinkRevision(allowed.linkId),
      enqueue: true,
    });
    const [clarificationTaskRowRaw] = await db
      .select()
      .from(tasks)
      .where(eq(tasks.id, clarificationTask.taskId));
    const clarificationTaskRow =
      clarificationTaskRowRaw as typeof fullSchema.tasks.$inferSelect;
    const clarificationId = randomUUID();
    await db.insert(schema.taskClarifications).values({
      id: clarificationId,
      taskId: clarificationTask.taskId,
      seq: 1,
      originKind: "user",
      requesterUserId: userId,
      recipientUserId: userId,
      reason: "Clarify API contract",
      answerFormat: "text",
      question: "Which API version?",
      reTriggerMode: "none",
      blocking: true,
      status: "open",
    });
    await expect(
      armedAutomaticTaskLaunchBasis(
        db as unknown as Db,
        clarificationTaskRow,
        fakeSettings,
        allowed.baseSha,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "clarification_pending" },
    });
    await db
      .delete(schema.taskClarifications)
      .where(eq(schema.taskClarifications.id, clarificationId));

    // Open blocking relation refuses
    const blockerTask = await createTask(
      { title: "Upstream blocker", prompt: "Finish first" },
      { projectId: allowed.projectId },
      db as unknown as Db,
    );
    const relationId = randomUUID();
    await db.insert(schema.taskRelations).values({
      id: relationId,
      projectId: allowed.projectId,
      fromTaskId: blockerTask.taskId,
      toTaskId: armedTask.taskId,
      kind: "blocks",
      actorType: "user",
      actorId: userId,
    });
    await expect(
      armedAutomaticTaskLaunchBasis(
        db as unknown as Db,
        armedTaskRow,
        fakeSettings,
        allowed.baseSha,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "blocked" },
    });
    await db
      .delete(schema.taskRelations)
      .where(eq(schema.taskRelations.id, relationId));

    // Untrusted package refuses
    await db
      .update(schema.packageInstalls)
      .set({ trustStatus: "untrusted" })
      .where(eq(schema.packageInstalls.id, allowed.packageInstallId));
    await expect(
      armedAutomaticTaskLaunchBasis(
        db as unknown as Db,
        armedTaskRow,
        fakeSettings,
        allowed.baseSha,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "target_ineligible" },
    });
    await db
      .update(schema.packageInstalls)
      .set({ trustStatus: "trusted" })
      .where(eq(schema.packageInstalls.id, allowed.packageInstallId));

    // 4. Downgrading link participation disarms waiting armed tasks (no delayed dispatch on re-enable)
    const downgradeReview = (
      await readBindingImpact(db as unknown as Db, {
        projectId: allowed.projectId,
        agentId: allowed.agentId,
      })
    ).guard;
    await updateAgentLink(
      {
        projectId: allowed.projectId,
        agentId: allowed.agentId,
        review: downgradeReview,
        patch: { taskParticipation: "manual" },
      },
      db as unknown as Db,
    );
    expect(await readTaskArmState(armedTask.taskId)).toMatchObject({
      launchMode: null,
      launchArmedAt: null,
    });

    // Re-enabling automatic does NOT restore the old arm!
    const reEnableReview = (
      await readBindingImpact(db as unknown as Db, {
        projectId: allowed.projectId,
        agentId: allowed.agentId,
      })
    ).guard;
    await updateAgentLink(
      {
        projectId: allowed.projectId,
        agentId: allowed.agentId,
        review: reEnableReview,
        patch: { taskParticipation: "automatic" },
      },
      db as unknown as Db,
    );
    expect(await readTaskArmState(armedTask.taskId)).toMatchObject({
      launchMode: null,
      launchArmedAt: null,
    });

    // 5. ADR-200 manual qualification exception preserved: a human can still manually launch
    //    an assigned task with NO qualification when allowAgentAutoLaunch=false.
    const manualOnlyProj = await seedAutomaticAgentFixture({
      edgeDrain: true,
      allowAgentAutoLaunch: false,
    });
    const unqualifiedTask = await createTask(
      {
        title: "Unqualified manual launch",
        prompt: "Human invokes Launch directly",
        executionTarget: { kind: "agent", attachmentId: manualOnlyProj.linkId },
      },
      { projectId: manualOnlyProj.projectId },
      db as unknown as Db,
    );
    const [unqRow] = await db
      .select()
      .from(tasks)
      .where(eq(tasks.id, unqualifiedTask.taskId));
    const token = await taskLaunchSettingsToken(
      db as unknown as Db,
      unqualifiedTask.taskId,
    );
    const principal = await interactiveTaskLaunchPrincipal();
    const receipt = await acceptInteractiveTaskLaunch(
      db as unknown as Db,
      principal,
      {
        taskId: unqualifiedTask.taskId,
        expectedTaskRevision: unqRow.revision,
        expectedSettingsToken: token,
        expectedTargetRevision: unqRow.targetRevision,
      },
      `manual-dar06-${randomUUID()}`,
    );
    expect(receipt.intentId).toBeTruthy();
  }, 120_000);

  it("projects the reserved automatic launch until cancellation and still selects the next armed agent", async () => {
    const client = testDatabase.db;
    const fixture = await seedAutomaticAgentFixture({ edgeDrain: true, allowAgentAutoLaunch: true });
    const { projectId, agentId, linkId } = fixture;
    const review = (await readBindingImpact(client, { projectId, agentId })).guard;
    await updateAgentLink({
      projectId, agentId, review, patch: { taskParticipation: "automatic" },
    }, client);
    const arm = async (title: string) => {
      const task = await createTask({ title, prompt: title }, { projectId }, client);
      await submitAgentQualification({
        projectId, linkId, taskId: task.taskId,
        expectedLinkRevision: await readLinkRevision(linkId), enqueue: true,
      });
      const [armed] = await client.select().from(fullSchema.tasks)
        .where(eq(fullSchema.tasks.id, task.taskId));

      if (!armed?.currentQualificationId) throw new Error("Missing automatic qualification");

      return {
        taskId: task.taskId,
        armed,
        key: automaticQualificationRequestKey({
          qualificationId: armed.currentQualificationId,
          attemptNumber: armed.attemptNumber, targetRevision: armed.targetRevision,
        }),
      };
    };
    const first = await arm("Cancel before first claim");
    const next = await arm("Do not starve this agent");
    const candidates = async () => (await loadC2CandidateRows(client, "agent"))
      .filter((row) => row.projectId === projectId).map((row) => row.taskId);

    expect(await candidates()).toEqual([first.taskId, next.taskId]);
    const requestId = randomUUID();
    await client.transaction(async (tx) => {
      await declareStageDPlacementWriter(tx);
      const [link] = await tx.select().from(fullSchema.agentProjectLinks)
        .where(eq(fullSchema.agentProjectLinks.id, linkId));
      const requestWitness = { taskRevision: first.armed.revision, requestedRef: "main", sourceRevision: "1" };
      const envelope = await pendingLaunchEnvelope(tx, { kind: "anyEligible" }, {
        id: requestId, projectId, taskId: first.taskId, requestKey: first.key,
        principalKind: "system", principalId: "scheduler", operation: "launch",
        reservationLane: "ordinary", requestWitness,
        payloadDigest: versionedLaunchPayloadDigest(requestWitness, "ordinary"),
        executionWitness: buildTaskLaunchExecutionWitness({
          role: "primary", targetKind: "agent", task: first.armed,
          attachmentId: linkId, flowId: null, attachmentDigest: taskAgentAttachmentDigest(link),
          resultContractSha256: AGENT_TASK_CONTRACT_SHA256,
        }),
      });
      await tx.insert(fullSchema.taskLaunchRequests).values(envelope);
    });
    expect(await candidates()).toEqual([next.taskId]);
    const expectLaunchStatus = async (expected: "automatic_queued" | "paused" | "assigned_manual_start") => {
      const board = await getBoardData(projectId, userId);
      const work = await getWorkTable({ id: userId, role: "admin" });

      expect(board.columns.Backlog.backlog.find((task) => task.taskId === first.taskId)?.launchStatus)
        .toBe(expected);
      expect(work.rows.find((task) => task.taskId === first.taskId)?.launchStatus).toBe(expected);
    };
    await expectLaunchStatus("automatic_queued");
    await client.transaction(async (tx) => {
      await declareStageDPlacementWriter(tx);
      await tx.update(fullSchema.taskLaunchRequests).set({
        state: "held", stateVersion: 2n, terminalWitness: { reason: "launch_source_unavailable" },
      }).where(eq(fullSchema.taskLaunchRequests.id, requestId));
    });
    await expectLaunchStatus("paused");
    const cancelled = await cancelVersionedInteractiveTaskLaunch(
      client, await interactiveTaskLaunchPrincipal(), requestId, 2, randomUUID(),
    );
    expect(cancelled?.kind).toBe("cancelled");
    await expectLaunchStatus("assigned_manual_start");
    expect(await candidates()).toEqual([next.taskId]);
    // Legacy project admission persists an intent even when no V2 source
    // envelope is required. Cancelling it must consume exactly this key.
    const queued = await enqueueQualifiedAutomaticTaskLaunch(client, next.taskId);
    if (!queued || !("stateVersion" in queued)) throw new Error("Expected immediate intent");
    await cancelInteractiveTaskLaunch(
      client, await interactiveTaskLaunchPrincipal(), queued.intentId,
      { expectedStateVersion: queued.stateVersion }, randomUUID(),
    );
    expect(await candidates()).toEqual([]);

    const [projection] = await client.select({ state: automaticArmStateSql() })
      .from(fullSchema.tasks).where(eq(fullSchema.tasks.id, next.taskId));
    expect(projection.state).toBe("consumed");

    for (const version of [1, 2]) {
      await using cleanup = new AsyncDisposableStack();
      const preparing = await arm(`Cancel V${version} during preparation`);
      if (version === 2) {
        const { host, fake } = supervisor;
        const [runner] = await client.select().from(fullSchema.platformAcpRunners)
          .where(eq(fullSchema.platformAcpRunners.id, fixture.runnerId));
        vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", host.hostKey);
        vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:1");
        vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "2");
        cleanup.defer(async () => {
          vi.unstubAllEnvs();
          setDefaultTransportForTests(fake.transport);
          await client.update(fullSchema.executionHosts).set({ capabilities: host.capabilities })
            .where(eq(fullSchema.executionHosts.id, host.id));
          await client.update(fullSchema.projects).set({ executionHostAutoPlacement: false })
            .where(eq(fullSchema.projects.id, projectId));
        });
        await client.update(fullSchema.executionHosts).set({ capabilities: {
          ...host.capabilities, workspaceProtocol: [1],
          directProjectRunners: {
            checkedAt: new Date().toISOString(), revisions: { [runner.id]: projectRunnerRevision(runner) },
          },
        } }).where(eq(fullSchema.executionHosts.id, host.id));
        await client.update(fullSchema.projects).set({ executionHostAutoPlacement: true })
          .where(eq(fullSchema.projects.id, projectId));
        setDefaultTransportForTests({
          ...fake.transport,
          capabilities: async (opts) => {
            const current = await fake.transport.capabilities(opts);
            if (!current) throw new Error("Missing fixture capabilities");
            return { ...current, eventStream: true, asyncPrompt: true, runtimeObjects: true, workspaceProtocol: [1] };
          },
          resolveWorkspaceRevision: async (repositoryId, ref, pinnedCommit) => ({
            repositoryId, ref, commit: await git(fixture.repoPath, "rev-parse", "--verify", ref),
            pinnedCommit: pinnedCommit && await git(fixture.repoPath, "rev-parse", "--verify", pinnedCommit),
          }),
        });
      }
      const prepare = async (taskId: string) => {
        const accepted = await enqueueQualifiedAutomaticTaskLaunch(client, taskId);

        if (!accepted) throw new Error("Expected acceptance before preparation");
        if (version === 2) await reconcilePendingTaskLaunchSources(client);
        const claim = await claimTaskLaunchIntent(client, accepted.intentId);

        if (!claim) throw new Error(`Expected an active V${version} preparation lease`);
        const [intent] = await client.select().from(fullSchema.taskLaunchIntents)
          .where(eq(fullSchema.taskLaunchIntents.id, claim.intentId));

        expect(intent.state).toBe("preparing");
        if (version === 1) return { id: intent.id, expectedStateVersion: intent.stateVersion, claim };
        const [envelope] = await client.select().from(fullSchema.taskLaunchRequests)
          .where(eq(fullSchema.taskLaunchRequests.id, intent.id));

        expect(envelope).toMatchObject({ policyVersion: 2, state: "accepted" });
        return { id: intent.id, expectedStateVersion: Number(envelope.stateVersion) + intent.stateVersion - 1, claim };
      };
      const intent = await prepare(preparing.taskId);
      const principal = await interactiveTaskLaunchPrincipal();
      if (version === 2) {
        await cancelVersionedInteractiveTaskLaunch(client, principal, intent.id, intent.expectedStateVersion, randomUUID());
      } else {
        await cancelInteractiveTaskLaunch(client, principal, intent.id,
          { expectedStateVersion: intent.expectedStateVersion }, randomUUID());
      }
      expect(await candidates()).toEqual([]);
      await runAutoLaunchTriagedJob({ db: client });
      await runAutoLaunchTriagedJob({ db: client });
      expect(await client.select({ state: fullSchema.taskLaunchIntents.state }).from(fullSchema.taskLaunchIntents)
        .where(eq(fullSchema.taskLaunchIntents.taskId, preparing.taskId))).toEqual([{ state: "cancelled" }]);
      expect(await enqueueQualifiedAutomaticTaskLaunch(client, preparing.taskId)).toBeNull();

      const { taskId, armed } = await arm(`Replace V${version} during preparation`);
      const prior = await prepare(taskId);
      const placement = { kind: "pinned" as const, executionHostId: supervisor.host.id };
      const preview = () => taskLaunchOptionsSnapshot(client, projectId, { taskId },
        version === 2 ? { placement, activeLaunch: null } : undefined, { actorId: userId });
      const key = randomUUID();
      const replace = async (options: Awaited<ReturnType<typeof preview>>) => {
        const request = {
          taskId, expectedTaskRevision: options.taskRevision,
          expectedTargetRevision: armed.targetRevision, expectedSettingsToken: options.settingsToken,
        };

        if (version === 1) {
          const receipt = await replaceInteractiveTaskLaunch(client, principal, prior.id, {
            ...request, expectedStateVersion: prior.expectedStateVersion,
          }, key);

          return receipt.intentId;
        }
        const receipt = await acceptVersionedInteractiveTaskLaunch(client, principal,
          { ...request, placement }, key, { requestId: prior.id, expectedStateVersion: prior.expectedStateVersion });

        return receipt.requestId;
      };
      const stale = await preview();
      await client.update(fullSchema.tasks).set({ priority: "high", revision: armed.revision + 1 })
        .where(eq(fullSchema.tasks.id, taskId));
      await expect(replace(stale)).rejects.toMatchObject({ details: { reason: "launch_input_changed" } });
      const options = await preview();
      const successor = await replace(options);

      if (version === 2) await reconcilePendingTaskLaunchSources(client);
      expect(await replace(options)).toBe(successor);
      await expect(lockedTaskLaunchClaim(client, prior.claim))
        .rejects.toMatchObject({ details: { reason: "launch_worker_fenced" } });
      const owners = await client.select({
        id: fullSchema.taskLaunchIntents.id, state: fullSchema.taskLaunchIntents.state,
      }).from(fullSchema.taskLaunchIntents).where(eq(fullSchema.taskLaunchIntents.taskId, taskId));

      expect(owners).toHaveLength(2);
      expect(owners).toEqual(expect.arrayContaining([
        { id: prior.id, state: "cancelled" }, { id: successor, state: "queued" },
      ]));
      const bound = await prepareTaskLaunchIntent(client, successor);
      expect(bound, JSON.stringify(bound)).toMatchObject({ state: "run_bound", runId: expect.any(String) });
      const taskRuns = await client.select({ id: fullSchema.runs.id }).from(fullSchema.runs)
        .where(eq(fullSchema.runs.taskId, taskId));
      expect(taskRuns).toEqual([{ id: bound.runId }]);
      if (version === 1)
        await cancelInteractiveTaskLaunch(client, principal, successor,
          { expectedStateVersion: bound.stateVersion }, randomUUID());
      expect(await candidates()).toEqual([]);
    }

    // Allocating an auxiliary attempt must not create a new automatic arm.
    const selection = { agentId, workspace: "worktree" as const };
    const principal = await interactiveTaskLaunchPrincipal();
    const helper = await acceptInteractiveHelperAgentTaskLaunch(client, principal, {
      ...selection, taskId: next.taskId, expectedTaskRevision: next.armed.revision,
      expectedSettingsToken: await taskLaunchSettingsToken(client, next.taskId, selection),
    }, randomUUID());
    const allocation = await claimTaskLaunchIntent(client, helper.intentId);
    expect(allocation?.identity.taskAttemptNumber).toBe(next.armed.attemptNumber + 1);
    const [current] = await client.select().from(fullSchema.taskLaunchIntents)
      .where(eq(fullSchema.taskLaunchIntents.id, helper.intentId));
    await cancelInteractiveTaskLaunch(client, principal, helper.intentId,
      { expectedStateVersion: current.stateVersion }, randomUUID());
    expect(await candidates()).toEqual([]);
    expect(await enqueueQualifiedAutomaticTaskLaunch(client, next.taskId)).toBeNull();

    // A deferred source refusal must not invalidate another attempt that
    // still uses the same accepted qualification, input and target.
    const witness = {
      projectId,
      taskId: next.taskId,
      qualificationId: next.armed.currentQualificationId!,
      inputRevision: next.armed.qualificationInputRevision,
      targetRevision: next.armed.targetRevision,
      attemptNumber: next.armed.attemptNumber,
    };
    const newAttempt = witness.attemptNumber + 1;
    expect(await requestTaskRequalificationIfCurrent(client, witness)).toBe(false);
    expect(await requestTaskRequalificationIfCurrent(client, {
      ...witness, attemptNumber: newAttempt,
    })).toBe(true);
  });
});
