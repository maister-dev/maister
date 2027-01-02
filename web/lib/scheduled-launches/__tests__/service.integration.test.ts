import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { buildScheduledLaunchBody } from "@/components/board/launch/launch-pure";
import * as schema from "@/lib/db/schema";
import {
  claimScheduledLaunch,
  createScheduledLaunch,
  dispatchClaimedScheduledLaunch,
  rearmScheduledLaunch,
} from "@/lib/scheduled-launches/service";
import { recordTaskTargetActivity } from "@/lib/social/activity";
import { insertAssignedTask } from "@/test-support/assigned-task";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase<typeof schema>;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

type Seed = {
  flowId: string;
  projectId: string;
  taskId: string;
  userId: string;
};

async function seed(): Promise<Seed> {
  const projectId = randomUUID();
  const flowId = randomUUID();
  const taskId = randomUUID();
  const userId = randomUUID();

  await db.insert(schema.users).values({
    id: userId,
    email: `${userId}@scheduled-launch.test`,
  });
  await db.insert(schema.projects).values({
    id: projectId,
    slug: `scheduled-${projectId.slice(0, 8)}`,
    name: "Scheduled launch test",
    repoPath: `/tmp/scheduled-${projectId}`,
    maisterYamlPath: `/tmp/scheduled-${projectId}/maister.yaml`,
    taskKey: `S${projectId.slice(0, 8)}`.toUpperCase(),
  });
  await db.insert(schema.flows).values({
    id: flowId,
    projectId,
    flowRefId: "maintenance",
    source: "github.com/test/maintenance",
    version: "v1.0.0",
    installedPath: "/tmp/maintenance",
    manifest: { schemaVersion: 1, name: "Maintenance", nodes: [] },
    schemaVersion: 1,
    enablementState: "Enabled",
    trustStatus: "trusted",
  });
  await db.insert(schema.tasks).values({
    id: taskId,
    projectId,
    number: 1,
    title: "Preserve this task snapshot",
    prompt: "scheduled maintenance",
    flowId,
    status: "Backlog",
  });

  return { flowId, projectId, taskId, userId };
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "scheduled_launch_service_test",
  });
  db = testDatabase.db;
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

describe("createScheduledLaunch", () => {
  it("persists an audit-safe pending intent without creating a Run or reservation", async () => {
    const fixture = await seed();
    const request = buildScheduledLaunchBody({
      taskId: fixture.taskId,
      flowId: fixture.flowId,
      runnerId: "",
      initialRunnerId: null,
      baseBranch: "main",
      targetBranch: "main",
      deliveryPolicy: { strategy: "pull_request", push: "never", trigger: "manual", targetBranch: "main" },
      executionPolicy: { preset: "supervised", overrides: { promotion: "auto_on_ready" } },
      disambiguation: "earlier",
      scheduledLocalTime: "2026-06-01T10:15",
      timezone: "Europe/Moscow",
    });
    const created = await createScheduledLaunch({
      ...request,
      projectId: fixture.projectId,
      actorUserId: fixture.userId,
      idempotencyKey: "scheduled-launch-red-contract",
      now: new Date("2026-01-01T00:00:00.000Z"),
      db,
    });

    expect(created.replayed).toBe(false);
    const [schedule] = await db
      .select({ launch: schema.scheduledTaskLaunches.launchRequest })
      .from(schema.scheduledTaskLaunches)
      .where(eq(schema.scheduledTaskLaunches.id, created.intent.id));

    expect(schedule.launch).toMatchObject({
      autoPromote: false,
      deliveryPolicy: { strategy: "pull_request", trigger: "manual" },
      executionPolicy: { overrides: { promotion: "auto_on_ready" } },
    });
    expect(created.intent).toMatchObject({
      projectId: fixture.projectId,
      taskId: fixture.taskId,
      taskKey: `S${fixture.projectId.slice(0, 8)}`.toUpperCase(),
      taskNumber: 1,
      taskTitle: "Preserve this task snapshot",
      state: "Scheduled",
      attemptCount: 0,
    });

    const runs = await db
      .select({ id: schema.runs.id })
      .from(schema.runs)
      .where(eq(schema.runs.taskId, fixture.taskId));
    const reservations = await db
      .select({ id: schema.scheduledTaskLaunchAttempts.id })
      .from(schema.scheduledTaskLaunchAttempts)
      .where(
        eq(
          schema.scheduledTaskLaunchAttempts.scheduledLaunchId,
          created.intent.id,
        ),
      );

    expect(runs).toEqual([]);
    expect(reservations).toEqual([]);
  });

  it("retains the target snapshot after task deletion sets the live FK null", async () => {
    const fixture = await seed();
    const created = await createScheduledLaunch({
      projectId: fixture.projectId,
      taskId: fixture.taskId,
      actorUserId: fixture.userId,
      idempotencyKey: "scheduled-launch-deleted-task",
      scheduledLocalTime: "2026-06-01T10:15",
      timezone: "Europe/Moscow",
      launchRequest: { flowId: fixture.flowId },
      now: new Date("2026-01-01T00:00:00.000Z"),
      db,
    });

    await db.delete(schema.tasks).where(eq(schema.tasks.id, fixture.taskId));

    const rows = await db
      .select({
        taskId: schema.scheduledTaskLaunches.taskId,
        taskKey: schema.scheduledTaskLaunches.taskKey,
        taskNumber: schema.scheduledTaskLaunches.taskNumber,
        taskTitle: schema.scheduledTaskLaunches.taskTitle,
      })
      .from(schema.scheduledTaskLaunches)
      .where(
        and(
          eq(schema.scheduledTaskLaunches.id, created.intent.id),
          eq(schema.scheduledTaskLaunches.projectId, fixture.projectId),
        ),
      );

    expect(rows).toEqual([
      {
        taskId: null,
        taskKey: `S${fixture.projectId.slice(0, 8)}`.toUpperCase(),
        taskNumber: 1,
        taskTitle: "Preserve this task snapshot",
      },
    ]);
  });

  it("DAR-09: refuses create/rearm on an agent-assigned task and settles reassigned tasks (with omitted flowId) to terminal Failed/assignment_changed without launching the agent", async () => {
    const fixture = await seed();
    const agentId = `dar09-${fixture.projectId.slice(0, 8)}:dev`;
    const linkId = randomUUID();

    await db.insert(schema.agents).values({
      id: agentId,
      packageName: `dar09-${fixture.projectId.slice(0, 8)}`,
      versionLabel: "1.0.0",
      origin: "git",
      name: "DAR-09 Dev",
      description: "Assigned agent for DAR-09 test",
      kind: "code_delivery",
      workspace: "worktree",
      mode: "session",
      riskTier: "standard",
      triggers: ["manual"],
      sourcePath: "/tmp/dar09/maister-agents/dev.md",
      enabled: true,
    });
    await db.insert(schema.agentProjectLinks).values({
      id: linkId,
      projectId: fixture.projectId,
      agentId,
      enabled: true,
      taskParticipation: "manual",
    });

    // 1. Refuse createScheduledLaunch when the task is already assigned to a project agent.
    const agentTaskId = randomUUID();

    await insertAssignedTask(db, {
      id: agentTaskId,
      projectId: fixture.projectId,
      number: 2,
      title: "Agent-assigned task",
      prompt: "Cannot schedule one-time Flow launch",
      assignedAgentLinkId: linkId,
      targetRevision: 1,
      targetSource: "explicit",
      status: "Backlog",
    });

    await expect(
      createScheduledLaunch({
        projectId: fixture.projectId,
        taskId: agentTaskId,
        actorUserId: fixture.userId,
        idempotencyKey: `dar09-create-${randomUUID()}`,
        scheduledLocalTime: "2026-06-01T10:15",
        timezone: "UTC",
        launchRequest: {},
        now: new Date("2026-01-01T00:00:00.000Z"),
        db,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "assignment_changed" },
    });

    // 2. Schedule a Flow task with omitted flowId, then reassign it to the agent BEFORE firing.
    const createdBeforeReassign = await createScheduledLaunch({
      projectId: fixture.projectId,
      taskId: fixture.taskId,
      actorUserId: fixture.userId,
      idempotencyKey: `dar09-reassign-before-claim-${randomUUID()}`,
      scheduledLocalTime: "2026-06-01T10:15",
      timezone: "UTC",
      launchRequest: {},
      now: new Date("2026-01-01T00:00:00.000Z"),
      db,
    });

    const reassignToAgent = (taskId: string): Promise<void> =>
      db.transaction(async (tx) => {
        await tx
          .update(schema.tasks)
          .set({
            flowId: null,
            assignedAgentLinkId: linkId,
            targetRevision: 1,
            targetSource: "explicit",
          })
          .where(eq(schema.tasks.id, taskId));
        await recordTaskTargetActivity(tx, {
          projectId: fixture.projectId,
          taskId,
          actor: { type: "system", id: null },
          payload: {
            previousTarget: { kind: "flow", flowId: fixture.flowId },
            nextTarget: { kind: "agent", attachmentId: linkId },
            previousTargetRevision: 0,
            nextTargetRevision: 1,
            targetSource: "explicit",
            viaLegacyFlowId: false,
          },
        });
      });

    // Set attemptNumber=0 explicitly so we verify claim does NOT burn attempts.
    await db.update(schema.tasks).set({ attemptNumber: 0 }).where(eq(schema.tasks.id, fixture.taskId));
    await reassignToAgent(fixture.taskId);

    // Refuse rearmScheduledLaunch on the reassigned task.
    await expect(
      rearmScheduledLaunch({
        projectId: fixture.projectId,
        scheduledLaunchId: createdBeforeReassign.intent.id,
        actorUserId: fixture.userId,
        expectedRevision: createdBeforeReassign.intent.revision,
        scheduledLocalTime: "2026-06-02T10:15",
        timezone: "UTC",
        launchRequest: {},
        now: new Date("2026-01-01T00:00:00.000Z"),
        db,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "assignment_changed" },
    });

    // Claim settles immediately to Failed/assignment_changed without burning attemptNumber or launching.
    await expect(
      claimScheduledLaunch({
        scheduledLaunchId: createdBeforeReassign.intent.id,
        projectId: fixture.projectId,
        source: "tick",
        now: new Date("2026-06-01T10:15:00.000Z"),
        db,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "assignment_changed" },
    });

    const [settledBeforeClaim] = await db
      .select({
        state: schema.scheduledTaskLaunches.state,
        errorCode: schema.scheduledTaskLaunches.errorCode,
        attemptCount: schema.scheduledTaskLaunches.attemptCount,
      })
      .from(schema.scheduledTaskLaunches)
      .where(eq(schema.scheduledTaskLaunches.id, createdBeforeReassign.intent.id));

    expect(settledBeforeClaim).toEqual({
      state: "Failed",
      errorCode: "PRECONDITION",
      attemptCount: 0,
    });
    const failedEventsBeforeClaim = await db
      .select({
        kind: schema.scheduledTaskLaunchEvents.kind,
        errorCode: schema.scheduledTaskLaunchEvents.errorCode,
      })
      .from(schema.scheduledTaskLaunchEvents)
      .where(
        and(
          eq(
            schema.scheduledTaskLaunchEvents.scheduledLaunchId,
            createdBeforeReassign.intent.id,
          ),
          eq(schema.scheduledTaskLaunchEvents.kind, "failed"),
        ),
      );

    expect(failedEventsBeforeClaim).toEqual([
      { kind: "failed", errorCode: "assignment_changed" },
    ]);
    const [taskAfterClaimRefusal] = await db
      .select({ attemptNumber: schema.tasks.attemptNumber })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, fixture.taskId));

    expect(taskAfterClaimRefusal.attemptNumber).toBe(0);

    // 3. Task reassigned AFTER claimScheduledLaunch settles to terminal Failed/assignment_changed on dispatch without launching.
    const flowTask2Id = randomUUID();

    await db.insert(schema.tasks).values({
      id: flowTask2Id,
      projectId: fixture.projectId,
      number: 3,
      title: "Reassigned between claim and dispatch",
      prompt: "Must fail without launching agent",
      flowId: fixture.flowId,
      status: "Backlog",
      attemptNumber: 0,
    });
    const createdAfterClaim = await createScheduledLaunch({
      projectId: fixture.projectId,
      taskId: flowTask2Id,
      actorUserId: fixture.userId,
      idempotencyKey: `dar09-reassign-after-claim-${randomUUID()}`,
      scheduledLocalTime: "2026-06-01T10:15",
      timezone: "UTC",
      launchRequest: {},
      now: new Date("2026-01-01T00:00:00.000Z"),
      db,
    });
    const claimed = await claimScheduledLaunch({
      scheduledLaunchId: createdAfterClaim.intent.id,
      projectId: fixture.projectId,
      source: "tick",
      now: new Date("2026-06-01T10:15:00.000Z"),
      db,
    });

    await reassignToAgent(flowTask2Id);

    const launchSpy = vi.fn();
    const dispatchResult = await dispatchClaimedScheduledLaunch({
      projectId: fixture.projectId,
      claimId: claimed.claimId,
      claimFence: claimed.claimFence,
      reservation: claimed.reservation,
      now: new Date("2026-06-01T10:15:05.000Z"),
      db,
      launch: launchSpy,
    });

    expect(dispatchResult).toEqual({ state: "Failed" });
    expect(launchSpy).not.toHaveBeenCalled();

    const [settledAfterClaim] = await db
      .select({
        state: schema.scheduledTaskLaunches.state,
        errorCode: schema.scheduledTaskLaunches.errorCode,
        nextAttemptAt: schema.scheduledTaskLaunches.nextAttemptAt,
      })
      .from(schema.scheduledTaskLaunches)
      .where(eq(schema.scheduledTaskLaunches.id, createdAfterClaim.intent.id));

    expect(settledAfterClaim).toEqual({
      state: "Failed",
      errorCode: "PRECONDITION",
      nextAttemptAt: null,
    });
    const failedEventsAfterClaim = await db
      .select({ errorCode: schema.scheduledTaskLaunchEvents.errorCode })
      .from(schema.scheduledTaskLaunchEvents)
      .where(
        and(
          eq(
            schema.scheduledTaskLaunchEvents.scheduledLaunchId,
            createdAfterClaim.intent.id,
          ),
          eq(schema.scheduledTaskLaunchEvents.kind, "failed"),
        ),
      );

    expect(failedEventsAfterClaim).toEqual([
      { errorCode: "assignment_changed" },
    ]);
    const launchedRuns = await db
      .select({ id: schema.runs.id })
      .from(schema.runs)
      .where(eq(schema.runs.taskId, flowTask2Id));

    expect(launchedRuns).toEqual([]);
  });
});
