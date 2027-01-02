// ADR-121 §3 (T7/T8): priority + advisory-confidence + pause write paths against
// real Postgres. Covers the shared SET/CLEAR mapper from BOTH the human task
// service and the agent triage service, plus the Backlog gate / pause exemption.

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { and, eq, sql } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { PATCH as patchAgent } from "@/app/api/projects/[slug]/agents/[agentId]/route";
import { PATCH as patchSettings } from "@/app/api/projects/[slug]/settings/route";
import { PATCH as patchTask } from "@/app/api/projects/[slug]/tasks/[number]/route";
import { deferQueuedTaskLaunchIntent } from "@/lib/tasks/launch-dispatch-disposition";
import { requestClarification } from "@/lib/tasks/clarification-requests";
import { addProjectMember, seedActiveUser } from "@/test-support/librarian-seed";
import { GET as launchOptions } from "@/app/api/runs/launch-options/route";
import { GET as helperOptions } from "@/app/api/task-launch-intents/options/route";
import { readBindingImpact } from "@/lib/agents/binding-review";
import { attachAgent, detachAgent, updateAgentLink } from "@/lib/agents/project-links";
import { registerPackageAgents } from "@/lib/agents/registry";
import { listAvailableProjectPackageSkills } from "@/lib/capabilities/selected-skills";
import * as fullSchema from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import type { Db } from "@/lib/execution-host/db";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import {
  attachPackage,
  detachPackage,
  installPackageRevision,
} from "@/lib/packages/attach";
import { getBoardData } from "@/lib/queries/board";
import { listProjectTaskTargets } from "@/lib/queries/project-catalog";
import { getWorkTable } from "@/lib/queries/work-table";
import { runAutoLaunchTriagedJob } from "@/lib/scheduler/handlers/auto-launch-triaged";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { acceptedTaskAgentLaunchExecution } from "@/lib/tasks/launch-agent-execution";
import { resolveAgentTaskLaunchSettings } from "@/lib/tasks/launch-agent-resolution";
import { launchAcceptedTaskAgentRun } from "@/lib/agents/launch";
import { defaultTransport, setDefaultTransportForTests } from "@/lib/execution-host/default-transport";
import { reconcilePendingTaskLaunchSources } from "@/lib/tasks/launch-v2-source";
import { TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE } from "@/lib/tasks/launch-v2-receipt";
import { clearC2Claim, countLiveAutoFlowRuns, loadC2CandidateRows } from "@/lib/scheduler/c2-eligibility";
import { claimNextPromotionInTx } from "@/lib/scheduler/promotion-claim";
import { createTask, updateTask } from "@/lib/services/tasks";
import {
  completeTaskFromConfirmedMerge,
  completeTaskInTransaction,
} from "@/lib/services/task-completion";
import { reopenRun } from "@/lib/runs/reopen";
import {
  applyTriageFlag,
  applyTriageVerdict,
  setTaskQueueFields,
} from "@/lib/services/triage";
import { automaticQualificationRequestKey, enqueueQualifiedAutomaticTaskLaunch } from "@/lib/tasks/launch-automatic-enqueue";
import { cancelInteractiveTaskLaunch } from "@/lib/tasks/launch-cancel";
import { abandonRunInTransaction } from "@/lib/runs/state-transitions";
import { asExecutionWorkspaceId } from "@/lib/execution-host/types";
import { readFullyReservedHosts } from "@/lib/execution-host/host-capacity";
import { insertLocalHost, markHostReadiness, retireHost } from "@/lib/execution-host/hosts";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { checkAttachmentCapacityForLinkId } from "@/lib/scheduler/attachment-capacity";
import { countLiveRuns } from "@/lib/scheduler/capacity";
import { checkReleasedAgentResumeGate } from "@/lib/scheduler/agent-resume-gate";
import { tryStartRun } from "@/lib/scheduler/admission";
import { promoteNextPending } from "@/lib/scheduler/promotion-dispatch";
import { driveClaimedTaskLaunchIntent, prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { claimTaskLaunchIntent, lockedTaskLaunchClaim } from "@/lib/tasks/launch-dispatch-claim";
import { taskLaunchOptionsSnapshot } from "@/lib/tasks/launch-options";
import type { TaskLaunchPlacementPolicy } from "@/lib/tasks/launch-schema";
import { replaceInteractiveTaskLaunch, replaceTokenTaskLaunch } from "@/lib/tasks/launch-replace";
import { tokenTaskLaunchPrincipal } from "@/lib/tasks/launch-token";
import { issueToken } from "@/lib/tokens/issue";
import {
  acceptVersionedInteractiveHelperTaskLaunch,
  acceptVersionedInteractiveTaskLaunch,
  acceptVersionedTokenTaskLaunch,
  cancelVersionedInteractiveTaskLaunch,
  taskLaunchV2Preview,
  versionedTaskLaunchForUser,
  versionedTaskLaunchForTokenWrite,
  versionedLaunchPayloadDigest,
} from "@/lib/tasks/launch-v2";
import { canonicalSelectedSkillPins, taskAgentAttachmentDigest } from "@/lib/tasks/agent-attachment-digest";
import {
  AGENT_TASK_CONTRACT_SHA256,
  buildAgentTaskContract,
} from "@/lib/run-results/agent-task-schema";
import { pendingLaunchEnvelope } from "@/lib/tasks/launch-placement-policy";
import { buildTaskLaunchExecutionWitness } from "@/lib/tasks/launch-target-assignment";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { armedAutomaticTaskLaunchBasis } from "@/lib/tasks/launch-automatic";
import {
  acceptInteractiveHelperAgentTaskLaunch,
  acceptInteractiveTaskLaunch,
  acceptTokenTaskLaunch,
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
import { raceInLockOrder } from "@/test-support/fault-barriers";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import {
  bindTaskIntent,
  insertDirectPrimaryAgentRun,
  seedPreparingTaskIntent,
  withTaskLaunchTransaction,
} from "@/test-support/primary-task-launch";
import { qualificationFixture } from "@/test-support/task-qualification";
import { seedTaskLaunchFixture, seedTaskLaunchFlow } from "@/test-support/task-launch-admission";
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

vi.mock("@/lib/authz", async (original) => {
  const actual = await original<typeof import("@/lib/authz")>();

  return {
    ...actual,
    requireActiveSession: async () => ({ id: userId }),
    requireProjectAction: (projectId: string, action: import("@/lib/authz").ProjectAction) =>
      actual.requireProjectActionForUser(userId, projectId, action),
  };
});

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

import { createQueueAutoGateHelpers } from "./helpers/queue-auto-gate-fixtures";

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
  const {
    seedAutomaticAgentFixture,
    submitAgentQualification,
    readLinkRevision,
    readTaskArmState,
  } = createQueueAutoGateHelpers(() => ({
    testDatabase,
    db,
    userId,
    tempRoot,
    supervisor,
  }));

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

    const [{ armedTaskRow, project }] = await testDatabase.db
      .select({ armedTaskRow: fullSchema.tasks, project: fullSchema.projects })
      .from(fullSchema.tasks)
      .innerJoin(fullSchema.projects, eq(fullSchema.projects.id, fullSchema.tasks.projectId))
      .where(eq(fullSchema.tasks.id, armedTask.taskId));
    const launchSettings = {
      ...await resolveAgentTaskLaunchSettings(testDatabase.db, armedTaskRow, project,
        { agentId: allowed.agentId }, { assignedPrimary: true }),
      baseCommit: allowed.baseSha,
    };

    const basis = await armedAutomaticTaskLaunchBasis(
      db as unknown as Db,
      armedTaskRow,
      launchSettings,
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
        launchSettings,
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
        { ...launchSettings, baseBranch: "release" },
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
        launchSettings,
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
        launchSettings,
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
        launchSettings,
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
        launchSettings,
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
});
