import type { Db } from "@/lib/execution-host/db";
import type { PreparedTaskDeliveryAdmission } from "@/lib/tasks/qualification-admission";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";
import type { TaskLaunchFixture } from "@/test-support/task-launch-admission";

import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { eq, sql } from "drizzle-orm";
import { expect, vi } from "vitest";

import { pgErrorOf } from "@/lib/db/pg-error";
import {
  agentProjectLinks,
  hitlRequests,
  platformAcpRunners,
  runs,
  taskLaunchIntents,
  tasks,
  workspaces,
} from "@/lib/db/schema";
import { canonicalLifecycleProjector } from "@/lib/execution-host/events/lifecycle-projector";
import { projectExecutionEvents } from "@/lib/execution-host/events/projector";
import { projectCanonicalRuntimeObjects } from "@/lib/execution-host/events/runtime-object-projector";
import { advanceAddressedWorkspaceAdmission } from "@/lib/execution-host/workspace-dispatch";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import {
  acceptAutomaticTaskLaunch,
  acceptInteractiveTaskLaunch,
  taskLaunchSettingsToken,
} from "@/lib/tasks/launch-intent";
import { prepareTaskQualification } from "@/lib/tasks/qualification";
import { prepareTaskDeliveryAdmission } from "@/lib/tasks/qualification-admission";
import { insertAssignedTask } from "@/test-support/assigned-task";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { qualificationFixture } from "@/test-support/task-qualification";

export type MixedLaunch = Readonly<{
  taskId: string;
  legacy: PreparedTaskDeliveryAdmission;
  candidate: typeof taskLaunchIntents.$inferSelect;
}>;

export type LaunchReservationContext = {
  database: StartedPostgresTestDb;
  fixture: TaskLaunchFixture;
  root: string;
  nextSequence: () => number;
};

/** Keep both writers' input authentic; only bypass application checks to exercise the SQL boundary. */
export async function mixedLaunch(
  ctx: LaunchReservationContext,
): Promise<MixedLaunch> {
  const { database, fixture } = ctx;
  const taskId = randomUUID();

  await database.db.insert(tasks).values({
    id: taskId,
    projectId: fixture.projectId,
    number: ctx.nextSequence(),
    title: "Shared launch reservation",
    prompt: "Execute this qualified request",
    flowId: fixture.flowId,
    runnerId: fixture.runnerId,
    launchIntent: "triage_then_launch",
  });
  const qualification = await prepareTaskQualification(database.db, {
    projectId: fixture.projectId,
    taskId,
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
      enqueue: true,
    },
  });

  await database.db.transaction(qualification.apply);
  const [task] = await database.db
    .select()
    .from(tasks)
    .where(eq(tasks.id, taskId));
  const receipt = await acceptAutomaticTaskLaunch(
    database.db,
    {
      taskId,
      expectedTaskRevision: task.revision,
      expectedSettingsToken: await taskLaunchSettingsToken(database.db, taskId),
    },
    randomUUID(),
  );
  const [accepted] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, receipt.intentId));

  await database.db
    .update(taskLaunchIntents)
    .set({ state: "cancelled", stateVersion: accepted.stateVersion + 1 })
    .where(eq(taskLaunchIntents.id, accepted.id));

  return {
    taskId,
    legacy: await prepareTaskDeliveryAdmission(database.db, {
      projectId: fixture.projectId,
      taskId,
    }),
    candidate: { ...accepted, id: randomUUID(), requestKey: randomUUID() },
  };
}

export async function insertLegacyRun(
  fixture: TaskLaunchFixture,
  db: Db,
  launch: MixedLaunch,
): Promise<string> {
  return db.transaction(async (tx) => {
    const snapshot = await launch.legacy.apply(tx);
    const runId = randomUUID();

    await tx.insert(runs).values({
      id: runId,
      projectId: fixture.projectId,
      taskId: launch.taskId,
      runKind: "flow",
      status: "Pending",
      flowId: fixture.flowId,
      flowVersion: "v1",
      taskAdmissionSnapshot: snapshot,
    });

    return runId;
  });
}

export async function expectReservationRefusal(
  operation: Promise<unknown>,
): Promise<void> {
  const outcome = await operation.then(
    () => null,
    (error: unknown) => pgErrorOf(error),
  );

  expect(outcome).toMatchObject({
    code: "23514",
    constraint: "task_launch_shared_reservation",
  });
}

export async function seedParkedAssignedPrimaryAttempt(
  ctx: LaunchReservationContext,
  db: Db,
  tag: string,
  chosenDisposition: "new_attempt" | "resume" = "new_attempt",
): Promise<{
  taskId: string;
  linkId: string;
  agentId: string;
  runId: string;
  intentId: string;
  hitlRequestId: string;
  acceptedAnswerId: string;
  baseCommit: string;
}> {
  const { database, fixture, root } = ctx;

  await fakeExecutionHosts(db);
  await db
    .update(platformAcpRunners)
    .set({
      adapter: "claude",
      capabilityAgent: "claude",
      model: "claude-sonnet-4-6",
      provider: { kind: "anthropic" },
    })
    .where(eq(platformAcpRunners.id, fixture.runnerId));

  const pkgDir = path.join(root, `${tag}-pkg`);

  await mkdir(path.join(pkgDir, "maister-agents"), { recursive: true });
  const devPath = path.join(pkgDir, "maister-agents", "dev.md");

  await writeFile(
    devPath,
    "---\nname: Dev\ndescription: delivery\nkind: code_delivery\nworkspace: worktree\nmode: session\ntriggers: [manual]\nrisk_tier: read_only\nplatform_mcp: false\n---\nImplement the task.\n",
  );
  const installId = randomUUID();
  const agentId = `${tag}-pkg:dev`;
  const linkId = randomUUID();

  await database.pool.query(
    "INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status) VALUES($1,'local',$2,'v1','rev-1','{}','digest',$3,'Installed','trusted')",
    [installId, `${tag}-pkg`, pkgDir],
  );
  await database.pool.query(
    "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES($1,$2,$3,$4)",
    [randomUUID(), fixture.projectId, installId, `${tag}-pkg`],
  );
  await database.pool.query(
    "INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path,enabled) VALUES($1,$2,'v1','authored','Dev','delivery','worktree','session','[\"manual\"]','read_only',$3,true)",
    [agentId, `${tag}-pkg`, devPath],
  );
  await db.insert(agentProjectLinks).values({
    id: linkId,
    agentId,
    projectId: fixture.projectId,
    enabled: true,
    taskParticipation: "manual",
  });

  const taskId = randomUUID();

  await insertAssignedTask(db, {
    id: taskId,
    projectId: fixture.projectId,
    number: ctx.nextSequence(),
    title: `Assigned task ${tag}`,
    prompt: `Deliver ${tag}`,
    assignedAgentLinkId: linkId,
    targetRevision: 1,
    targetSource: "explicit",
  });

  const principal = await interactiveTaskLaunchPrincipal();
  const token = await taskLaunchSettingsToken(db, taskId);
  const receipt = await acceptInteractiveTaskLaunch(
    db,
    principal,
    {
      taskId,
      expectedTaskRevision: 0,
      expectedSettingsToken: token,
      expectedTargetRevision: 1,
    },
    randomUUID(),
  );
  const prepared = await prepareTaskLaunchIntent(db, receipt.intentId);

  expect(prepared.state).toBe("run_bound");
  const runId = prepared.runId!;

  // Park the bound primary run in NeedsInputIdle with an answered assigned question.
  await db
    .update(runs)
    .set({ status: "NeedsInputIdle" })
    .where(eq(runs.id, runId));

  const hitlRequestId = randomUUID();
  const acceptedAnswerId = randomUUID();
  const now = new Date();
  const digest = "a".repeat(64);

  await db.insert(hitlRequests).values({
    id: hitlRequestId,
    runId,
    stepId: "agent",
    kind: "agent_question",
    taskId,
    activationState: "active",
    reTriggerMode: "agent",
    schema: { schemaVersion: 1, fields: [] },
    prompt: "Should I start a clean attempt?",
    assignedQuestionVersion: 1,
    assignedQuestionTurnOrdinal: 1,
    assignedQuestionRequestKey: `req-${tag}`,
    assignedQuestionPayloadDigest: digest,
    requestedDisposition:
      chosenDisposition === "resume" ? "resume" : "human_choice",
    chosenDisposition,
    continuationInstruction: "Carry forward the chosen API shape.",
    response: { answer: "yes" },
    respondedAt: now,
    acceptedId: acceptedAnswerId,
    answerAcceptedAt: now,
  });

  const [intentRow] = await db
    .select({ settingsSnapshot: taskLaunchIntents.settingsSnapshot })
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, receipt.intentId));

  return {
    taskId,
    linkId,
    agentId,
    runId,
    intentId: receipt.intentId,
    hitlRequestId,
    acceptedAnswerId,
    baseCommit: intentRow.settingsSnapshot.baseCommit ?? "",
  };
}

export async function projectOwnedCheckoutEvents(
  db: Db,
  runId: string,
): Promise<number> {
  await projectCanonicalRuntimeObjects({ db, runId });
  const { projected } = await projectExecutionEvents({
    db,
    projector: canonicalLifecycleProjector,
    runId,
  });

  return projected;
}

export async function prepareOwnedCheckout(db: Db, runId: string) {
  return vi.waitFor(
    async () => {
      await advanceAddressedWorkspaceAdmission(db, runId);
      await projectOwnedCheckoutEvents(db, runId);
      const [workspace] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.runId, runId));

      expect(workspace).toMatchObject({
        ownershipKind: "host_owned",
        worktreePath: null,
        executionWorkspaceId: expect.any(String),
        workspaceMaterializationGeneration: 1,
      });

      return workspace;
    },
    { timeout: 10_000 },
  );
}

/** Hold the first transaction until PostgreSQL confirms that the other writer
 * is blocked by it. Probe the remaining locks while both transactions are live. */
export async function contendWithWriter<T>(
  database: StartedPostgresTestDb,
  acquire: (tx: Db) => Promise<void>,
  write: () => Promise<T>,
  probe: (tx: Db) => Promise<void>,
): Promise<T> {
  const db: Db = database.db;
  let pending: Promise<T> | undefined;

  try {
    await db.transaction(async (tx) => {
      await acquire(tx);
      const backend = await tx.execute<{ pid: number }>(
        sql`SELECT pg_backend_pid() AS pid`,
      );
      let finished = false;
      const markFinished = (): void => {
        finished = true;
      };

      pending = write();
      void pending.then(markFinished, markFinished);
      await expect
        .poll(
          async () => {
            if (finished) return "writer settled before contention";
            const waiters = await database.pool.query(
              "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))",
              [backend.rows[0].pid],
            );

            return waiters.rowCount;
          },
          { timeout: 5_000 },
        )
        .toBe(1);
      await probe(tx);
    });
  } catch (error) {
    const [result] = await Promise.allSettled([pending]);

    if (result.status === "rejected")
      throw new AggregateError(
        [error, result.reason],
        "Reservation lock probe and writer failed",
      );
    throw error;
  }
  if (!pending)
    throw new Error("Reservation lock probe did not start its writer");

  return pending;
}
