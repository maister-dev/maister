import type { ProjectAction } from "@/lib/authz";
import type { Db } from "@/lib/execution-host/db";
import type { FakeExecutionHost } from "@/test-support/fake-execution-host";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import SwaggerParser from "@apidevtools/swagger-parser";
import Ajv, { type AnySchema } from "ajv";
import { NextRequest } from "next/server";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { tasks, users, taskActivity, taskLaunchIntents, taskLaunchRequests, taskLaunchSourceWaits, executionAssignments, agentProjectLinks, runs, runSessions, projects, agentPreparationOperations, hitlRequests } from "@/lib/db/schema";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { abandonRunInTransaction } from "@/lib/runs/state-transitions";
import { storedDeliveryPolicySchema } from "@/lib/runs/delivery-policy";
import { buildPromotionRequestBody } from "@/lib/runs/promotion-operation";
import { setDefaultTransportForTests } from "@/lib/execution-host/default-transport";
import { driveRemotePreparation } from "@/test-support/remote-agent-case";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { acceptInteractiveTaskLaunch, acceptInteractiveHelperAgentTaskLaunch, acceptAutomaticTaskLaunch, taskLaunchSettingsToken } from "@/lib/tasks/launch-intent";
import { taskLaunchOptionsSnapshot } from "@/lib/tasks/launch-options";
import { replaceInteractiveTaskLaunch } from "@/lib/tasks/launch-replace";
import { assertFrozenTaskAgentCurrent } from "@/lib/tasks/launch-agent-execution";
import * as attachment from "@/lib/tasks/agent-attachment-digest";
import { agentTaskLaunchMetadataToken } from "@/lib/tasks/launch-agent-resolution";
import { assertStoredAgentTriggerLaunchSource } from "@/lib/agents/flow-launch-authority";
import { lockTaskLaunchesForEdit } from "@/lib/tasks/launch-edit";
import { GET as taskLaunchOptions } from "@/app/api/task-launch-intents/options/route";
import { POST as submitLaunchIntent } from "@/app/api/task-launch-intents/route";
import { POST as submitConcurrentLaunch } from "@/app/api/task-launch-intents/concurrent/route";
import { TASK_LAUNCH_V2_MEDIA_TYPE } from "@/lib/tasks/launch-v2-receipt";
import { acceptVersionedInteractiveHelperTaskLaunch, acceptVersionedInteractiveTaskLaunch, taskLaunchV2Preview, cancelVersionedInteractiveTaskLaunch } from "@/lib/tasks/launch-v2";
import { buildTaskLaunchExecutionWitness } from "@/lib/tasks/launch-target-assignment";
import { reconcilePendingTaskLaunchSources } from "@/lib/tasks/launch-v2-source";
import { createOrActivateAgentQuestion, cancelOpenAgentQuestionsForTaskInTransaction } from "@/lib/services/agent-question";
import { prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import * as taskLaunchFirstDispatch from "@/lib/tasks/launch-first-dispatch";
import * as taskAgentDefinition from "@/lib/tasks/launch-agent-definition";
import { insertAssignedTask } from "@/test-support/assigned-task";
import { expectWebPostReceipt } from "@/test-support/web-api-contract";
import { mkdtempReal } from "@/test-support/worktree-test-root";
import { startMainPostgresTestDb, type StartedPostgresTestDb } from "@/test-support/pg-container";
import { git } from "@/test-support/git-fixture";
import { agentWorkdirPath } from "@/lib/agents/workspace-paths";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { ingestRuntimeEvent } from "@/lib/execution-host/events/ingest";
import { tryStartRun } from "@/lib/scheduler";

import {
  seedLaunchAgentAdmissionSuite,
  settleLaunchFixture as settleLaunchFixtureForCtx,
  teardownLaunchAgentAdmissionSuite,
  type LaunchAgentAdmissionContext,
  type LaunchAgentAdmissionFixture,
  projectAgentLaunchPath,
  submitProjectAgent as submitProjectAgentForFixture,
  with0552AttachmentWriter,
  facadeSource0552 as facadeSource0552ForCtx,
  request as requestForCtx,
  enableDirectRunner as enableDirectRunnerForCtx,
  enableOutboundPlacement as enableOutboundPlacementForCtx,
  assertRemotePromptAcknowledged as assertRemotePromptAcknowledgedForDb,
  attachReportAgent as attachReportAgentForCtx,
  boardOptionsContract,
  assignedDeliveryTask as assignedDeliveryTaskForCtx,
  pending0552Launch as pending0552LaunchForCtx,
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

const sourceErrors: string[] = [];

vi.mock("pino", async (original) => {
  const actual = await original<typeof import("pino")>();

  return {
    ...actual,
    default: (...args: Parameters<typeof actual.default>) => {
      const options = args[0];

      if (options && "name" in options && options.name === "task-launch-source") {
        return actual.default({ ...options, level: "error" }, {
          write: (line: string): void => { sourceErrors.push(line); },
        });
      }

      return actual.default(...args);
    },
  };
});

function ctx(): LaunchAgentAdmissionContext {
  return { database, root, fixture, fake };
}

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "task_agent_admission",
  });
  root = await mkdtempReal("task-agent-admission-");
  previousRoot = process.env.MAISTER_WORKTREES_ROOT;
  process.env.MAISTER_WORKTREES_ROOT = path.join(root, "worktrees");
  previousRuntimeRoot = process.env.MAISTER_RUNTIME_ROOT;
  process.env.MAISTER_RUNTIME_ROOT = root;
  ({ fixture, fake } = await seedLaunchAgentAdmissionSuite(database, root));
}, 180_000);

const settleLaunchFixture = () => settleLaunchFixtureForCtx(ctx());

afterEach(settleLaunchFixture);

afterAll(async () => {
  await teardownLaunchAgentAdmissionSuite(
    { database, root, fake },
    previousRoot,
    previousRuntimeRoot,
  );
});

const submitProjectAgent = (agentId: string, payload: unknown, requestKey?: string) => submitProjectAgentForFixture(fixture, agentId, payload, requestKey);
const facadeSource0552 = (taskId: string, project: typeof projects.$inferSelect) => facadeSource0552ForCtx(ctx(), taskId, project);
const request = (workspace: "none" | "repo_read" | "worktree") => requestForCtx(ctx(), workspace);
const enableDirectRunner = () => enableDirectRunnerForCtx(ctx());
const enableOutboundPlacement = (resources: AsyncDisposableStack, omitOperations: string[]) => enableOutboundPlacementForCtx(ctx(), resources, omitOperations);
const assertRemotePromptAcknowledged = (runId: string, pair: Parameters<typeof assertRemotePromptAcknowledgedForDb>[2]) => assertRemotePromptAcknowledgedForDb(database, runId, pair);
const attachReportAgent = (workspace: "none" | "repo_read", sourceBranch?: string) => attachReportAgentForCtx(ctx(), workspace, sourceBranch);
const assignedDeliveryTask = () => assignedDeliveryTaskForCtx(ctx());
const pending0552Launch = (kind: "standalone" | "facade" | "flow") => pending0552LaunchForCtx(ctx(), kind);

it.each(["none", "repo_read", "worktree"] as const)(
  "prepares actual %s workspace and commits its assignment proof before session creation",
  async (workspace) => {
    const db: Db = database.db;
    const body = await request(workspace);
    const receipt = await acceptInteractiveTaskLaunch(
      database.db,
      await interactiveTaskLaunchPrincipal(),
      body,
      randomUUID(),
    );
    const allocationRoot = process.env.MAISTER_WORKTREES_ROOT!;
    if (workspace === "none") {
      const [intent] = await database.db.select().from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, receipt.intentId));
      const rollback = new Error("Restore the accepted delivery policy");
      await expect(db.transaction(async (tx) => {
        await tx.update(projects).set({ deliveryPolicyRestrictions: { allowAutoPush: false } })
          .where(eq(projects.id, fixture.projectId));
        await expect(assertFrozenTaskAgentCurrent(tx, intent)).rejects.toMatchObject({
          details: { reason: "launch_settings_changed" },
        });
        throw rollback;
      })).rejects.toBe(rollback);
    }
    const allocationAlias = path.join(root, `allocation-alias-${randomUUID()}`);

    if (workspace === "none") {
      await mkdir(allocationRoot, { recursive: true });
      await symlink(allocationRoot, allocationAlias, "dir");
      process.env.MAISTER_WORKTREES_ROOT = allocationAlias;
    }
    const bound = await prepareTaskLaunchIntent(
      database.db,
      receipt.intentId,
    ).finally(() => {
      process.env.MAISTER_WORKTREES_ROOT = allocationRoot;
    });

    expect(bound.runId).toBeTruthy();
    const { tryStartRun } = await import("@/lib/scheduler");
    const { startAgentSession } = await import("@/lib/agents/launch");
    const started = await tryStartRun(bound.runId!, { db: database.db });

    expect(started.started).toBe(true);
    let witnessed = false;
    const stop = fake.onCall("createSession", async () => {
      const [intent] = await database.db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, receipt.intentId));

      expect(intent.dispatchCommittedAt).not.toBeNull();
      expect(intent.executionWitness?.role).toBe("auxiliary");
      const locked = await db.transaction((tx) =>
        lockTaskLaunchesForEdit(tx, fixture.projectId, body.taskId),
      );
      expect(locked.hasActivePrimaryOwner).toBe(false);
      expect(intent.dispatchReceipt).toMatchObject({
        runId: bound.runId,
        inputDigest: intent.inputDigest,
        settingsDigest: intent.settingsDigest,
      });
      witnessed = true;
    });

    if (workspace === "none")
      await database.db
        .update(projects)
        .set({ repoPath: path.join(root, "unavailable-repository") })
        .where(eq(projects.id, fixture.projectId));
    try {
      await startAgentSession(bound.runId!, { db: database.db });
    } finally {
      stop();
      if (workspace === "none")
        await database.db
          .update(projects)
          .set({ repoPath: fixture.repo })
          .where(eq(projects.id, fixture.projectId));
    }
    expect(witnessed).toBe(true);
    const [run] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, bound.runId!));

    expect(run.operationalIntegrityBaseline?.resourceKind).toBe(
      workspace === "none"
        ? "plain_directory"
        : workspace === "repo_read"
          ? "shared_repository"
          : "worktree",
    );
    expect(run.operationalIntegrityBaseline?.generation).toBeGreaterThan(0);
  },
);

it("drains an ingested terminal projection before releasing the launch fixture", async () => {
  await fake.waitForCanonicalEvents();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const drainEntered = Promise.withResolvers<void>();
  const deliver = fake.deliverCanonical.bind(fake);
  const drain = fake.waitForCanonicalEvents.bind(fake);
  const host = await database.pool.query<{ id: string }>(
    "SELECT id FROM execution_hosts WHERE host_key=$1",
    [fake.identity.hostKey],
  );
  let terminalSequence: string | undefined;
  let projected = false;
  let settled = false;
  let settling: Promise<void> | undefined;
  let launching: Promise<void> | undefined;
  const failures = new Set<unknown>();
  const deliverySpy = vi
    .spyOn(fake, "deliverCanonical")
    .mockImplementation(async (envelope, ingest) => {
      if (
        envelope.eventType === "session.command" &&
        envelope.payload.phase === "completed" &&
        terminalSequence === undefined
      ) {
        // Ingest is durable and directly bindable before the same event is projected.
        await ingestRuntimeEvent({
          db: database.db,
          executionHostId: host.rows[0]!.id,
          envelope,
        });
        terminalSequence = (
          await database.pool.query<{ sequence: string }>(
            "SELECT run_sequence::text AS sequence FROM execution_events WHERE id=$1",
            [envelope.eventId],
          )
        ).rows[0]!.sequence;
        entered.resolve();
        await release.promise;
        await deliver(envelope, ingest);
        projected = true;

        return;
      }
      await deliver(envelope, ingest);
    });
  const drainSpy = vi
    .spyOn(fake, "waitForCanonicalEvents")
    .mockImplementation(async () => {
      drainEntered.resolve();
      await drain();
    });

  try {
    const receipt = await acceptInteractiveTaskLaunch(
      database.db,
      await interactiveTaskLaunchPrincipal(),
      await request("none"),
      randomUUID(),
    );
    const bound = await prepareTaskLaunchIntent(database.db, receipt.intentId);
    const { tryStartRun } = await import("@/lib/scheduler");
    const { startAgentSession } = await import("@/lib/agents/launch");

    expect((await tryStartRun(bound.runId!, { db: database.db })).started).toBe(
      true,
    );
    launching = startAgentSession(bound.runId!, { db: database.db });
    const launchOutcome = Promise.allSettled([launching]);

    await Promise.race([
      entered.promise,
      launchOutcome.then(([outcome]) => {
        if (outcome?.status === "rejected") throw outcome.reason;

        return entered.promise;
      }),
    ]);
    expect(projected).toBe(false);
    settling = settleLaunchFixture().then(() => {
      settled = true;
    });
    await Promise.race([settling, drainEntered.promise]);
    expect(settled).toBe(false);
    expect(projected).toBe(false);
    release.resolve();
    await settling;
    await launching;
    expect(projected).toBe(true);
    expect(
      (
        await database.pool.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM execution_event_consumers WHERE run_id=$1 AND consumer_name IN ('canonical-prompt-command-v1','canonical-session-lifecycle-v1') AND last_run_sequence >= $2::bigint",
          [bound.runId, terminalSequence],
        )
      ).rows[0]!.count,
    ).toBe(2);
  } catch (error) {
    failures.add(error);
  } finally {
    release.resolve();
    const workOutcomes = await Promise.allSettled([
      settling,
      launching,
      Promise.resolve().then(drain),
    ]);
    const restoreOutcomes = await Promise.allSettled([
      Promise.resolve().then(() => deliverySpy.mockRestore()),
      Promise.resolve().then(() => drainSpy.mockRestore()),
    ]);

    for (const outcome of [...workOutcomes, ...restoreOutcomes])
      if (outcome.status === "rejected") failures.add(outcome.reason);
  }
  if (failures.size === 1) throw [...failures][0];
  if (failures.size > 1)
    throw new AggregateError(
      failures,
      "Launch fixture projection cleanup failed",
    );
});

it("retains a real pre-model filesystem probe failure and creates no session", async () => {
  const body = await request("none");
  const receipt = await acceptInteractiveTaskLaunch(
    database.db,
    await interactiveTaskLaunchPrincipal(),
    body,
    randomUUID(),
  );
  const bound = await prepareTaskLaunchIntent(database.db, receipt.intentId);
  const { tryStartRun } = await import("@/lib/scheduler");
  const { startAgentSession } = await import("@/lib/agents/launch");
  const protectedPath = path.join(
    agentWorkdirPath(fixture.projectId, bound.runId!),
    "unreadable",
  );

  await mkdir(protectedPath, { recursive: true });
  await writeFile(
    path.join(protectedPath, "source.txt"),
    "Fixture content stays private",
  );
  await chmod(protectedPath, 0);
  expect((await tryStartRun(bound.runId!, { db: database.db })).started).toBe(
    true,
  );
  const before = fake.callsOf("createSession").length;

  try {
    await startAgentSession(bound.runId!, { db: database.db });
  } finally {
    await chmod(protectedPath, 0o700);
  }
  const [operation] = await database.db
    .select()
    .from(agentPreparationOperations)
    .where(eq(agentPreparationOperations.runId, bound.runId!));
  const [intent] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, receipt.intentId));

  expect(fake.callsOf("createSession")).toHaveLength(before);
  expect(intent.dispatchCommittedAt).toBeNull();
  expect(operation.failure).toMatchObject({ stage: "baseline" });
  expect(JSON.stringify(operation.failure)).toContain("EACCES");
  expect(JSON.stringify(operation.failure)).not.toContain(
    "Fixture content stays private",
  );
});

it("uses an opaque session decision at the existing standalone agent endpoint and refuses stale or forged boundary metadata", async () => {
  const body = await request("none");
  const { POST } =
    await import("@/app/api/projects/[slug]/agents/[agentId]/launch/route");
  const url = `http://localhost/api/projects/${fixture.projectId}/agents/launch-agents:delivery/launch`;
  const payload = {
    taskId: body.taskId,
    runnerId: body.runnerId,
    workspace: body.workspace,
    expectedTaskRevision: body.expectedTaskRevision,
    expectedSettingsToken: body.expectedSettingsToken,
  };
  const params = {
    params: Promise.resolve({
      slug: fixture.projectId,
      agentId: "launch-agents:delivery",
    }),
  };
  const accepted = await POST(
    new NextRequest(url, {
      method: "POST",
      headers: {
        origin: "http://localhost",
        "content-type": "application/json",
        "Idempotency-Key": randomUUID(),
      },
      body: JSON.stringify(payload),
    }),
    params,
  );

  expect(accepted.status).toBe(202);
  expect(await accepted.json()).toMatchObject({
    basis: "manual",
    taskId: body.taskId,
    snapshot: { kind: "agent", workspace: "none", baseCommit: null },
  });
  const crossOrigin = await POST(
    new NextRequest(url, {
      method: "POST",
      headers: {
        origin: "http://attacker.invalid",
        "content-type": "application/json",
        "Idempotency-Key": randomUUID(),
      },
      body: JSON.stringify(payload),
    }),
    params,
  );

  expect(crossOrigin.status).toBe(403);
  const oldRequest = await POST(
    new NextRequest(url, {
      method: "POST",
      headers: {
        origin: "http://localhost",
        "content-type": "application/json",
      },
      body: JSON.stringify({ taskId: body.taskId }),
    }),
    params,
  );

  expect(oldRequest.status).toBe(400);
  expect(await oldRequest.json()).toMatchObject({
    details: { reason: "launch_request_upgrade_required" },
  });
});

it("rejects ambiguous launch choices before allocation and binds a direct pin to the selected second host", async () => {
  await using resources = new AsyncDisposableStack();
  const { taskId } = await request("none");
  const pair = await enableOutboundPlacement(resources, []);
  const { db } = database;
  // An omitted pin must choose the direct host. Automatic placement could
  // otherwise select the outbound host even if the route lost the selector.
  await db.update(projects).set({ executionHostAutoPlacement: false }).where(eq(projects.id, fixture.projectId));
  const { agentId } = await attachReportAgent("none");
  const placement = { kind: "pinned", executionHostId: pair.hostId };
  const deliveryPolicy = { strategy: "merge", trigger: "manual", push: "never", targetBranch: "main" };
  const allocated = async () => ({
    tasks: await db.$count(tasks, eq(tasks.projectId, fixture.projectId)),
    runs: await db.$count(runs, eq(runs.projectId, fixture.projectId)),
    intents: await db.$count(taskLaunchIntents, eq(taskLaunchIntents.projectId, fixture.projectId)),
    requests: await db.$count(taskLaunchRequests, eq(taskLaunchRequests.projectId, fixture.projectId)),
  });
  const before = await allocated();
  const api = await SwaggerParser.dereference(path.resolve("../docs/api/web.openapi.yaml"));
  const post = api.paths?.[projectAgentLaunchPath]?.post;
  const requestBody = post && "requestBody" in post ? post.requestBody : undefined;
  const schema = requestBody && "content" in requestBody ? requestBody.content["application/json"]?.schema : undefined;

  if (!schema) throw new Error("Missing agent launch request schema");
  const valid = new Ajv({ strict: false, validateFormats: false }).compile(schema as AnySchema);
  const preview = { taskId, expectedTaskRevision: 0, expectedSettingsToken: "token" };

  expect(valid({ placement })).toBe(true);
  expect(valid({ ...preview, executionHostId: pair.hostId, deliveryPolicy })).toBe(true);
  for (const invalid of [
    { executionHostId: pair.hostId }, { deliveryPolicy }, { taskId, deliveryPolicy },
    { taskId, expectedTaskRevision: 0 }, { ...preview, placement, executionHostId: pair.hostId },
  ]) {
    const result = await submitProjectAgent(agentId, invalid);

    expect(result.status, JSON.stringify(invalid)).toBe(422);
    expect(valid(invalid)).toBe(false);
  }
  const oversized = await submitProjectAgent(agentId, { runnerId: "x".repeat(65536) });
  const refused = await oversized.json();

  expect(oversized.status).toBe(413);
  expect(refused).toMatchObject({ details: { reason: "json_body_too_large" } });
  expectWebPostReceipt(projectAgentLaunchPath, oversized, refused);
  expect((await submitProjectAgent("launch-agents:facade", { placement })).status).toBe(422);
  expect(await allocated()).toEqual(before);

  const response = await submitProjectAgent(agentId, { placement });
  const receipt = await response.json();

  expect(response.status, JSON.stringify(receipt)).toBe(202);
  expectWebPostReceipt(projectAgentLaunchPath, response, receipt);
  const [bound] = await db.select({ hostId: executionAssignments.executionHostId }).from(runs)
    .innerJoin(executionAssignments, eq(executionAssignments.id, runs.executionAssignmentId))
    .where(eq(runs.id, receipt.runId));

  expect(bound).toEqual({ hostId: pair.hostId });
  await assertRemotePromptAcknowledged(receipt.runId, pair);
});

it("serializes the attachment wait on a direct one-slot launch with a running sibling", async () => {
  const { db } = database;
  const link = await attachReportAgent("none");
  await db.update(agentProjectLinks).set({ maxConcurrentRuns: 1 }).where(eq(agentProjectLinks.id, link.id));
  await db.insert(runs).values({
    id: randomUUID(), projectId: fixture.projectId, runKind: "agent", agentId: link.agentId,
    agentWorkspace: "none", flowVersion: "agent", status: "Running",
  });
  try {
    const response = await submitProjectAgent(link.agentId, {});
    const receipt = await response.json();

    expect(response.status, JSON.stringify(receipt)).toBe(202);
    expect(receipt).toMatchObject({ status: "Pending", queueReason: "launch_attachment_capacity_wait" });
    expectWebPostReceipt(projectAgentLaunchPath, response, receipt);
  } finally {
    await db.update(runs).set({ status: "Abandoned", endedAt: new Date() }).where(eq(runs.agentId, link.agentId));
  }
});

it.each([
  { version: 1, agentId: "launch-agents:delivery" },
  { version: 2, agentId: "launch-agents:delivery" },
  { version: 2, agentId: "launch-agents:facade" },
])("replays an accepted V$version helper after disabling $agentId under current authority", async ({ version, agentId }) => {
  const { db } = database;
  const { taskId } = await request("worktree");
  const placement = { kind: "anyEligible" as const };
  const selection = { taskId, agentId, ...(agentId === "launch-agents:delivery" ? { workspace: "worktree" as const } : {}) };
  const preview = await taskLaunchOptionsSnapshot(
    db, fixture.projectId, selection, version === 2 ? { placement, activeLaunch: null } : undefined,
    { helperAuxiliary: true, actorId: fixture.userId },
  );
  const key = randomUUID();
  const body = {
    taskId, workspace: selection.workspace,
    expectedTaskRevision: preview.taskRevision, expectedSettingsToken: preview.settingsToken,
    ...(version === 2 ? { placement } : {}),
  };
  const send = (requestKey: string, payload: typeof body) => submitProjectAgent(agentId, payload, requestKey);
  const accepted = await send(key, body);
  const receipt = await accepted.json();
  expect(accepted.status, JSON.stringify(receipt)).toBe(202);
  expectWebPostReceipt(projectAgentLaunchPath, accepted, receipt);
  const link = and(eq(agentProjectLinks.agentId, agentId), eq(agentProjectLinks.projectId, fixture.projectId));
  try {
    await db.update(agentProjectLinks).set({ enabled: false }).where(link);
    const replay = await send(key, body);
    const result = await replay.json();
    expect(replay.status, JSON.stringify(result)).toBe(202);
    expect(result).toEqual(receipt);
    expectWebPostReceipt(projectAgentLaunchPath, replay, result);
    expect(replay.headers.get("Location")).toEqual(accepted.headers.get("Location"));
    const changed = await send(key, { ...body, expectedTaskRevision: preview.taskRevision + 1 });
    expect(changed.status).toBe(409);
    expect(await changed.json()).toMatchObject({ details: { reason: "launch_request_key_conflict" } });
    const fresh = await send(randomUUID(), body);
    expect(fresh.status).toBe(409);
    expect(await fresh.json()).toMatchObject({ code: "PRECONDITION" });
    await db.update(users).set({ accountStatus: "disabled" }).where(eq(users.id, fixture.userId));
    expect((await send(key, body)).status).toBe(403);
  } finally {
    await db.update(users).set({ accountStatus: "active" }).where(eq(users.id, fixture.userId));
    await db.update(agentProjectLinks).set({ enabled: true }).where(link);
    if (version === 2) await cancelVersionedInteractiveTaskLaunch(
      db, await interactiveTaskLaunchPrincipal(), receipt.requestId, receipt.stateVersion, randomUUID(),
    );
  }
});

it("accepts the 0552 helper digest only while every unrecorded setting remains inherited", async () => {
  const db: Db = database.db;
  const body = await request("worktree");
  const accepted = await acceptInteractiveTaskLaunch(db, await interactiveTaskLaunchPrincipal(), body, randomUUID());
  const [intent] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, accepted.intentId));
  const settings = intent.settingsSnapshot;

  if (settings.kind !== "agent" || settings.version !== 2 || !settings.agentSnapshot)
    throw new Error("Expected a frozen standalone helper");
  const [task] = await db.select().from(tasks).where(eq(tasks.id, body.taskId));
  const [project] = await db.select().from(projects).where(eq(projects.id, fixture.projectId));
  const [link] = await db.select().from(agentProjectLinks).where(and(
    eq(agentProjectLinks.agentId, body.agentId), eq(agentProjectLinks.projectId, fixture.projectId),
  ));
  const historical = await facadeSource0552(body.taskId, project);
  const [metadataDigest, attachmentDigest] = await with0552AttachmentWriter(() => Promise.all([
    agentTaskLaunchMetadataToken(db, task, project, body),
    attachment.taskAgentAttachmentDigest(link),
  ]));
  const standalone = {
    ...intent, executionWitness: null, agentLinkId: null,
    settingsSnapshot: {
      ...settings,
      agentSnapshot: { ...settings.agentSnapshot, metadataDigest, attachmentDigest },
    },
  };

  expect(metadataDigest).not.toBe(settings.agentSnapshot.metadataDigest);
  await assertStoredAgentTriggerLaunchSource(db, historical);
  await assertFrozenTaskAgentCurrent(db, standalone);
  const rollback = new Error("Restore the helper links");

  await expect(db.transaction(async (tx) => {
    await tx.update(agentProjectLinks).set({ memoryWritePolicy: "review" })
      .where(eq(agentProjectLinks.projectId, fixture.projectId));
    await expect(assertStoredAgentTriggerLaunchSource(tx, historical)).rejects.toMatchObject({
      details: { reason: "launch_source_changed" },
    });
    await expect(assertFrozenTaskAgentCurrent(tx, standalone)).rejects.toMatchObject({
      details: { reason: "launch_settings_changed" },
    });
    throw rollback;
  })).rejects.toBe(rollback);
});

it.each(["none", "repo_read", "worktree"] as const)(
  "accepts a manual %s agent target without qualification and binds one real agent run",
  async (workspace) => {
    const body = await request(workspace);
    const accepted = await acceptInteractiveTaskLaunch(
      database.db,
      await interactiveTaskLaunchPrincipal(),
      body,
      randomUUID(),
    );

    expect(accepted.basis).toBe("manual");
    expect(accepted.snapshot).toMatchObject({
      kind: "agent",
      workspace,
      flowId: null,
      agentId: body.agentId,
    });
    if (workspace === "none") expect(accepted.snapshot.baseCommit).toBeNull();
    const bound = await prepareTaskLaunchIntent(database.db, accepted.intentId);

    expect(bound.state).toBe("run_bound");
    expect(bound.runId).toBeTruthy();
    const [run] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, bound.runId!));

    expect(run).toMatchObject({
      runKind: "agent",
      agentKind: "code_delivery",
      flowId: null,
      taskLaunchIntentId: accepted.intentId,
      agentWorkspace: workspace,
      deliveryPolicySnapshot: {
        deliveryObligation: workspace === "worktree" ? "code_delivery" : "non_code_report",
      },
      status: "Pending",
      taskAdmissionSnapshot: { version: 2, basis: "manual" },
    });
    const sessions = await database.db
      .select()
      .from(runSessions)
      .where(eq(runSessions.runId, run.id));

    expect(sessions).toHaveLength(1);
    expect(sessions[0].runnerId).toBe(fixture.runnerId);
    expect(
      (await taskAgentDefinition.frozenTaskAgentDefinition(database.db, run))?.parsed.prompt,
    ).toContain("Execute the exact task request");
    expect(
      (await prepareTaskLaunchIntent(database.db, accepted.intentId)).runId,
    ).toBe(run.id);
  },
);

it("admits none without a repository or synthetic SHA, while automatic launch still needs qualification", async () => {
  await database.db
    .update(projects)
    .set({ repoPath: path.join(root, "not-a-repository") })
    .where(eq(projects.id, fixture.projectId));
  try {
    const body = await request("none");
    const accepted = await acceptInteractiveTaskLaunch(
      database.db,
      await interactiveTaskLaunchPrincipal(),
      body,
      randomUUID(),
    );

    expect(accepted.snapshot.baseCommit).toBeNull();
    const [intent] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, accepted.intentId));

    expect(intent.settingsSnapshot.baseCommit).toBeNull();
  } finally {
    await database.db
      .update(projects)
      .set({ repoPath: fixture.repo })
      .where(eq(projects.id, fixture.projectId));
  }
  const other = await request("none");

  await expect(
    acceptAutomaticTaskLaunch(database.db, other, randomUUID()),
  ).rejects.toMatchObject({ details: { reason: "qualification_required" } });
});

it("IT-DTA-06 binds assigned primary agent attempts to InFlight with activity, preserves auxiliary helper launches, fences task-wide question cancellation, and rejects primary questions missing a request key", async () => {
  const db = database.db;
  const principal = await interactiveTaskLaunchPrincipal();

  // Enable manual task participation on launch-agents:delivery for this test, restoring afterward.
  const [deliveryLink] = await db
    .select()
    .from(agentProjectLinks)
    .where(
      and(
        eq(agentProjectLinks.projectId, fixture.projectId),
        eq(agentProjectLinks.agentId, "launch-agents:delivery"),
      ),
    );

  expect(deliveryLink).toBeDefined();

  await db
    .update(agentProjectLinks)
    .set({ taskParticipation: "manual" })
    .where(eq(agentProjectLinks.id, deliveryLink.id));

  try {
    // 1. Create a task assigned exclusively to deliveryLink.
    const primaryTask = await insertAssignedTask(db, {
      id: randomUUID(),
      projectId: fixture.projectId,
      number: 9901,
      title: "Assigned primary binding",
      prompt: "Bind one primary agent attempt",
      flowId: null,
      assignedAgentLinkId: deliveryLink.id,
      targetRevision: 1,
      targetSource: "explicit",
    });

    // Preview discloses P3 human-question continuation support for the selected adapter.
    const preview = await taskLaunchOptionsSnapshot(db, fixture.projectId, {
      taskId: primaryTask.id,
    });
    const previewPolicy = storedDeliveryPolicySchema.parse(
      preview.target?.deliveryPolicy,
    );

    expect(preview.target?.continuationSupport).toEqual({
      humanQuestionsSupported: true,
      writableResumeSupported: true,
      notice: null,
    });

    // 2. Accept and bind the primary agent attempt.
    const primaryReceipt = await acceptInteractiveTaskLaunch(
      db,
      principal,
      {
        taskId: primaryTask.id,
        expectedTaskRevision: primaryTask.revision,
        expectedTargetRevision: primaryTask.targetRevision,
        expectedSettingsToken: preview.settingsToken,
      },
      randomUUID(),
    );

    const boundIntent = await prepareTaskLaunchIntent(
      db,
      primaryReceipt.intentId,
    );

    expect(primaryReceipt.snapshot.deliveryPolicy).toEqual(previewPolicy);
    expect(boundIntent.state).toBe("run_bound");
    expect(boundIntent.runId).toBeTruthy();

    const [storedPrimaryIntent] = await db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, primaryReceipt.intentId));

    const [boundRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, boundIntent.runId!));

    expect(boundRun).toMatchObject({
      id: boundIntent.runId,
      taskId: primaryTask.id,
      taskLaunchIntentId: primaryReceipt.intentId,
      executionRole: "primary",
      primaryAttemptNumber:
        storedPrimaryIntent.preparationIdentity?.taskAttemptNumber,
      executionWitness: storedPrimaryIntent.executionWitness,
    });
    const policy = boundRun.deliveryPolicySnapshot;
    if (!policy) throw new Error("Missing launch policy");
    for (const mode of ["merge", "pull_request"] as const) {
      const body = buildPromotionRequestBody({
        deliveryPolicy: policy,
        mode,
        targetBranch: policy.targetBranch,
        reviewedTargetCommit: "a".repeat(40),
        canPromote: true,
        reviewReady: true,
        diffTruncated: false,
        legacyNeedsRelaunch: false,
      });
      expect(storedDeliveryPolicySchema.parse(body?.deliveryPolicyOverride)).toMatchObject({
        strategy: mode, trigger: "manual", targetBranch: policy.targetBranch,
      });
    }

    // Task transitioned to InFlight and recorded exactly one run_launched activity.
    const [updatedTask] = await db
      .select()
      .from(tasks)
      .where(eq(tasks.id, primaryTask.id));

    expect(updatedTask.status).toBe("InFlight");

    const launchActivities = await db
      .select()
      .from(taskActivity)
      .where(
        and(
          eq(taskActivity.taskId, primaryTask.id),
          eq(taskActivity.eventKind, "run_launched"),
        ),
      );

    expect(launchActivities).toHaveLength(1);
    expect(launchActivities[0].payload).toMatchObject({
      runId: boundRun.id,
      attemptNumber: boundRun.primaryAttemptNumber,
    });

    // 3. Unversioned primary ask without requestKey is refused BEFORE destructive teardown while run stays Running.
    await db
      .update(runs)
      .set({ status: "Running" })
      .where(eq(runs.id, boundRun.id));

    await expect(
      createOrActivateAgentQuestion(
        {
          projectId: fixture.projectId,
          taskId: primaryTask.id,
          sourceRunId: boundRun.id,
          sourceAgentId: "launch-agents:delivery",
          question: "Should I rename the endpoint?",
          schema: {
            kind: "agent_question",
            fields: [{ name: "decision", label: "Decision", type: "text" }],
          } as never,
          reTriggerMode: "agent",
        },
        { db },
      ),
    ).rejects.toMatchObject({
      code: "CONFIG",
      details: { reason: "request_key_required" },
    });

    const [stillRunning] = await db
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, boundRun.id));

    expect(stillRunning.status).toBe("Running");
    const primaryHitls = await db
      .select()
      .from(hitlRequests)
      .where(eq(hitlRequests.runId, boundRun.id));

    expect(primaryHitls).toHaveLength(0);

    // 4. Auxiliary helper launch on a Backlog task stays auxiliary and does NOT advance status or emit run_launched.
    const helperTask = await insertAssignedTask(db, {
      id: randomUUID(),
      projectId: fixture.projectId,
      number: 9902,
      title: "Helper auxiliary task",
      prompt: "Keep task in Backlog for helper launch",
      flowId: null,
      assignedAgentLinkId: deliveryLink.id,
      targetRevision: 1,
      targetSource: "explicit",
    });

    const helperToken = await taskLaunchSettingsToken(db, helperTask.id, {
      agentId: "launch-agents:delivery",
      workspace: "worktree",
    });
    const helperReceipt = await acceptInteractiveHelperAgentTaskLaunch(
      db,
      principal,
      {
        taskId: helperTask.id,
        expectedTaskRevision: helperTask.revision,
        expectedSettingsToken: helperToken,
        agentId: "launch-agents:delivery",
        workspace: "worktree",
      },
      randomUUID(),
    );

    const boundHelper = await prepareTaskLaunchIntent(
      db,
      helperReceipt.intentId,
    );
    const [helperRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, boundHelper.runId!));

    expect(helperRun.executionRole).toBe("auxiliary");
    expect(helperRun.primaryAttemptNumber).toBeNull();

    const [helperTaskAfter] = await db
      .select()
      .from(tasks)
      .where(eq(tasks.id, helperTask.id));

    expect(helperTaskAfter.status).toBe("Backlog");
    const helperActivities = await db
      .select()
      .from(taskActivity)
      .where(
        and(
          eq(taskActivity.taskId, helperTask.id),
          eq(taskActivity.eventKind, "run_launched"),
        ),
      );

    expect(helperActivities).toHaveLength(0);

    // 5. Task-wide question cancellation fence: auxiliary helper never cancels an unrelated primary/other owner's open question.
    const openQuestionId = randomUUID();

    await db.insert(hitlRequests).values({
      id: openQuestionId,
      runId: boundRun.id,
      stepId: "agent",
      taskId: primaryTask.id,
      kind: "agent_question",
      prompt: "Primary open question",
      schema: { kind: "agent_question" },
      reTriggerMode: "agent",
      activationState: "active",
    });

    const cancelledByAux = await db.transaction((tx) =>
      cancelOpenAgentQuestionsForTaskInTransaction(tx as never, {
        taskId: primaryTask.id,
        supersedingRunId: helperRun.id,
        supersedingExecutionRole: "auxiliary",
        supersedingAgentId: "launch-agents:events",
      }),
    );

    expect(cancelledByAux).toBe(0);
    const [stillOpen] = await db
      .select({ supersededAt: hitlRequests.supersededAt })
      .from(hitlRequests)
      .where(eq(hitlRequests.id, openQuestionId));

    expect(stillOpen.supersededAt).toBeNull();

    // Primary successor superseding the prior primary DOES close the superseded primary's open question.
    const cancelledByPrimary = await db.transaction((tx) =>
      cancelOpenAgentQuestionsForTaskInTransaction(tx as never, {
        taskId: primaryTask.id,
        supersedingRunId: boundRun.id,
        supersedingExecutionRole: "primary",
        supersedingAgentId: "launch-agents:delivery",
      }),
    );

    expect(cancelledByPrimary).toBe(1);
  } finally {
    await db
      .update(agentProjectLinks)
      .set({ taskParticipation: "off" })
      .where(eq(agentProjectLinks.id, deliveryLink.id));
  }
});

it("previews attachment branches and execution policy, keeping a disabled target editable without a launch token", async () => {
  const { GET } = await import("@/app/api/runs/launch-options/route");
  const { api, validate } = await boardOptionsContract();
  const { taskId, link } = await assignedDeliveryTask();
  const db = database.db;
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, fixture.projectId));
  const preview = async (previewTaskId: string) => {
    const result = await GET(
      new NextRequest(
        `http://localhost/api/runs/launch-options?taskId=${previewTaskId}`,
      ),
    );
    expect(result.status).toBe(200);
    const options = await result.json();

    expect.soft(validate(options), JSON.stringify(validate.errors)).toBe(true);
    return options;
  };

  try {
    const unconfigured = await request("worktree");

    expect(await preview(unconfigured.taskId)).toMatchObject({
      task: { targetRevision: 0 },
      launchability: { launchable: false, reason: "unconfigured" },
    });
    await db
      .update(projects)
      .set({ executionPolicyDefault: { preset: "assisted" } })
      .where(eq(projects.id, fixture.projectId));
    await db
      .update(agentProjectLinks)
      .set({
        taskParticipation: "manual",
        executionPolicyOverride: { autoApply: "off" },
        branchBase: "develop",
        deliveryPolicyOverride: {
          strategy: "pull_request",
          targetBranch: "release",
        },
      })
      .where(eq(agentProjectLinks.id, link.id));
    expect(await preview(taskId)).toMatchObject({
      assignedAgent: { linkId: link.id, eligible: true },
      defaultBaseBranch: "develop",
      defaultTargetBranch: "release",
      deliveryPolicyDefault: {
        strategy: "pull_request",
        targetBranch: "release",
      },
      executionPolicyDefault: { overrides: { permissions: "ask" } },
      settingsToken: expect.any(String),
    });
    await using resources = new AsyncDisposableStack();
    const pair = await enableOutboundPlacement(resources, []);
    const placement = { kind: "pinned" as const, executionHostId: pair.hostId };
    const settings = await taskLaunchV2Preview(db, taskId, { placement });
    const principal = await interactiveTaskLaunchPrincipal();
    const receipt = await acceptVersionedInteractiveTaskLaunch(db, principal, {
      taskId, placement, expectedTaskRevision: settings.taskRevision, expectedTargetRevision: settings.targetRevision,
      expectedSettingsToken: settings.settingsToken,
    }, randomUUID());
    expect(receipt.kind).toBe("pendingSource");
    await db
      .update(projects)
      .set({ deliveryPolicyRestrictions: { allowedStrategies: ["merge"] } })
      .where(eq(projects.id, fixture.projectId));
    expect(await preview(taskId)).toMatchObject({
      launchability: { launchable: false, reason: "delivery_policy_inconsistent" },
      launchStatus: "launch_pending",
      activeVersionedLaunch: { receipt: { kind: "pendingSource", requestId: receipt.requestId } },
      taskAgents: expect.arrayContaining([expect.objectContaining({ linkId: link.id })]),
      flows: expect.any(Array),
      settingsToken: null,
    });
    await reconcilePendingTaskLaunchSources(db);
    const held = await preview(taskId);
    expect(held).toMatchObject({
      launchStatus: "paused",
      activeVersionedLaunch: { receipt: { kind: "held", requestId: receipt.requestId, reason: "delivery_policy_restricted" } },
      settingsToken: null,
    });
    await cancelVersionedInteractiveTaskLaunch(db, principal, receipt.requestId, held.activeVersionedLaunch.receipt.stateVersion, randomUUID());
    await db
      .update(agentProjectLinks)
      .set({ taskParticipation: "off" })
      .where(eq(agentProjectLinks.id, link.id));
    const disabledOptions = await preview(taskId);
    const origin = process.env.AUTH_URL ?? "http://localhost";
    const optionsPath = "/api/task-launch-intents/options";
    const launchPath = "/api/task-launch-intents";
    const optionsRefusal = await taskLaunchOptions(new Request(`${origin}${optionsPath}?taskId=${taskId}`));
    const concurrentPath = "/api/task-launch-intents/concurrent";
    const submission = (path: string) => new Request(origin + path, {
      method: "POST",
      headers: {
        Origin: origin, Accept: TASK_LAUNCH_V2_MEDIA_TYPE,
        "Content-Type": TASK_LAUNCH_V2_MEDIA_TYPE, "Idempotency-Key": randomUUID(),
      },
      body: JSON.stringify({
        taskId, placement, expectedTaskRevision: settings.taskRevision,
        expectedTargetRevision: settings.targetRevision, expectedSettingsToken: settings.settingsToken,
      }),
    });

    for (const [result, operation] of [
      [optionsRefusal, api.paths?.[optionsPath]?.get],
      [await submitLaunchIntent(submission(launchPath)), api.paths?.[launchPath]?.post],
      [await submitConcurrentLaunch(submission(concurrentPath)), api.paths?.[concurrentPath]?.post],
    ] as const) {
      const body = await result.json();
      expect(result.status).toBe(422);
      expect(body).toMatchObject({ code: "PRECONDITION", details: { reason: "target_ineligible" } });
      const refusal = operation?.responses?.[result.status];
      const definition = refusal && "content" in refusal ? refusal.content?.["application/json"]?.schema : undefined;

      if (!definition) throw new Error(`Undocumented ${result.status} response for ${operation?.operationId}`);
      const check = new Ajv({ strict: false, validateFormats: false, allErrors: true }).compile(definition as AnySchema);

      expect(check(body), JSON.stringify(check.errors)).toBe(true);
    }
    expect(disabledOptions).not.toHaveProperty("activeVersionedLaunch");
    expect(disabledOptions).toMatchObject({
      assignedAgent: { linkId: link.id, eligible: false },
      launchability: { launchable: false, reason: "target_ineligible" },
      flows: expect.any(Array),
      settingsToken: null,
    });
  } finally {
    await db
      .update(projects)
      .set({
        executionPolicyDefault: project.executionPolicyDefault,
        deliveryPolicyRestrictions: project.deliveryPolicyRestrictions,
      })
      .where(eq(projects.id, fixture.projectId));
    await db
      .update(agentProjectLinks)
      .set({
        taskParticipation: link.taskParticipation,
        executionPolicyOverride: link.executionPolicyOverride,
        branchBase: link.branchBase,
        deliveryPolicyOverride: link.deliveryPolicyOverride,
      })
      .where(eq(agentProjectLinks.id, link.id));
  }
});

it("serializes first dispatch with an assignment opt-out before any model command", async () => {
  const { db, pool } = database;
  const { taskId, link } = await assignedDeliveryTask();
  const editor = await pool.connect();

  try {
    await db.update(agentProjectLinks).set({ taskParticipation: "manual" })
      .where(eq(agentProjectLinks.id, link.id));
    const preview = await taskLaunchOptionsSnapshot(db, fixture.projectId, { taskId });
    const receipt = await acceptInteractiveTaskLaunch(
      db, await interactiveTaskLaunchPrincipal(), {
        taskId,
        expectedTaskRevision: preview.taskRevision,
        expectedTargetRevision: 1,
        expectedSettingsToken: preview.settingsToken,
      }, randomUUID(),
    );
    const { runId } = await prepareTaskLaunchIntent(db, receipt.intentId);
    if (!runId) throw new Error("Primary Run was not bound");
    const dispatch = await taskLaunchFirstDispatch.prepareTaskLaunchFirstDispatch(db, runId);
    if (!dispatch) throw new Error("Primary Run has no pending first dispatch");

    await editor.query("BEGIN");
    const [{ pid }] = (await editor.query(
      "UPDATE agent_project_links SET task_participation='off' WHERE id=$1 RETURNING pg_backend_pid() AS pid",
      [link.id],
    )).rows;
    const attempt = db.transaction(dispatch.apply);
    try {
      await expect.poll(async () => (await pool.query(
        "SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND query ILIKE '%agent_project_links%for share%'",
        [pid],
      )).rowCount, { timeout: 5000 }).toBe(1);
      await editor.query("COMMIT");
      await expect(attempt).rejects.toMatchObject({ details: { reason: "target_ineligible" } });
    } catch (error) {
      await editor.query("ROLLBACK");
      await Promise.allSettled([attempt]);
      throw error;
    }
    const [proof] = (await pool.query(
      `SELECT dispatch_committed_at, dispatch_receipt, task_admission_checked_at,
        (SELECT count(*)::int FROM execution_commands WHERE run_id=$1 AND kind IN ('session.create','session.prompt')) AS effects
       FROM task_launch_intents i JOIN runs r ON i.run_id=r.id WHERE r.id=$1`, [runId],
    )).rows;
    expect(proof).toEqual({
      dispatch_committed_at: null, dispatch_receipt: null, task_admission_checked_at: null, effects: 0,
    });
  } finally {
    editor.release();
    await db.update(agentProjectLinks).set({ taskParticipation: link.taskParticipation })
      .where(eq(agentProjectLinks.id, link.id));
  }
});

it("retains the resolved helper role when an ordinary replacement selects a Flow-backed agent", async () => {
  const db = database.db;
  const principal = await interactiveTaskLaunchPrincipal();
  const { taskId } = await request("worktree");
  const selection = { taskId, agentId: "launch-agents:facade" };
  const preview = await taskLaunchOptionsSnapshot(db, fixture.projectId, selection);
  const body = {
    ...selection, expectedTaskRevision: preview.taskRevision, expectedSettingsToken: preview.settingsToken,
  };
  const accepted = await acceptInteractiveTaskLaunch(db, principal, body, randomUUID());
  const replaced = await replaceInteractiveTaskLaunch(db, principal, accepted.intentId, {
    ...body, expectedStateVersion: accepted.stateVersion,
  }, randomUUID());
  const [successor] = await db.select().from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, replaced.intentId));

  expect(successor.executionWitness).toMatchObject({
    role: "auxiliary", targetKind: "flow", flowId: fixture.flowId,
  });
});

it("rejects cross-purpose replay and replaces an auxiliary helper only at its original revision", async () => {
  const { POST } =
    await import("@/app/api/projects/[slug]/agents/[agentId]/launch/route");
  const principal = await interactiveTaskLaunchPrincipal();
  const body = await request("worktree");
  const { agentId, ...payload } = body;
  const key = randomUUID();
  const original = await acceptInteractiveHelperAgentTaskLaunch(
    database.db,
    principal,
    body,
    key,
  );

  await expect(
    acceptInteractiveTaskLaunch(database.db, principal, body, key),
  ).rejects.toMatchObject({
    details: { reason: "launch_request_key_conflict" },
  });
  const replace = (expectedStateVersion: number) =>
    POST(
      new NextRequest(
        `http://localhost/api/projects/${fixture.projectId}/agents/${agentId}/launch`,
        {
          method: "POST",
          headers: {
            origin: "http://localhost",
            "content-type": "application/json",
            "Idempotency-Key": randomUUID(),
          },
          body: JSON.stringify({
            ...payload,
            replacement: { requestId: original.intentId, expectedStateVersion },
          }),
        },
      ),
      { params: Promise.resolve({ slug: fixture.projectId, agentId }) },
    );
  const stale = await replace(original.stateVersion + 1);

  expect(stale.status).toBe(409);
  const replaced = await replace(original.stateVersion);
  const receipt = await replaced.json();

  expect(replaced.status, JSON.stringify(receipt)).toBe(202);
  expect(receipt.intentId).not.toBe(original.intentId);
  const [successor] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, receipt.intentId));

  expect(successor.executionWitness?.role).toBe("auxiliary");
});

it("redacts authored input and nested database errors when promotion fails", async () => {
  const db = database.db;
  const principal = await interactiveTaskLaunchPrincipal();
  const { taskId, agentId } = await request("none");
  const title = "sentinel-private-task-title";
  const prompt = "sentinel-private-task-prompt";

  await db.update(tasks).set({ title, prompt }).where(eq(tasks.id, taskId));
  const selection = { taskId, agentId, workspace: "none" as const, placement: { kind: "anyEligible" as const } };
  const preview = await taskLaunchV2Preview(db, taskId, selection, { helperAuxiliary: true });
  const receipt = await acceptVersionedInteractiveHelperTaskLaunch(db, principal, {
    ...selection, expectedTaskRevision: preview.taskRevision, expectedSettingsToken: preview.settingsToken,
  }, randomUUID());
  const restore = await enableDirectRunner();

  try {
    await database.pool.query("ALTER TABLE task_launch_intents ADD CONSTRAINT task_launch_request_identity CHECK (false) NOT VALID");
    await reconcilePendingTaskLaunchSources(db);
  } finally {
    await database.pool.query("ALTER TABLE task_launch_intents DROP CONSTRAINT task_launch_request_identity");
    await restore();
    await cancelVersionedInteractiveTaskLaunch(db, principal, receipt.requestId, receipt.stateVersion, randomUUID());
  }
  const line = sourceErrors.find((record) => record.includes(receipt.requestId));

  expect(line).toBeDefined();
  expect(line?.includes(title)).toBe(false);
  expect(line?.includes(prompt)).toBe(false);
  expect(JSON.parse(line!)).toMatchObject({
    requestId: receipt.requestId, phase: "pending_source", errorType: "DrizzleQueryError",
    sqlState: "23514", constraint: "task_launch_request_identity",
  });
});

it.each(["agent", "flow"] as const)("preserves %s helper purpose through pending source reconciliation and versioned replay", async (kind) => {
  const db = database.db;
  const principal = await interactiveTaskLaunchPrincipal();
  const { taskId, link } = await assignedDeliveryTask();
  const selection = {
    taskId,
    ...(kind === "agent" ? { agentId: link.agentId, workspace: "none" as const } : { agentId: "launch-agents:facade" }),
    placement: { kind: "anyEligible" as const },
  };
  const preview = await taskLaunchOptionsSnapshot(
    db, fixture.projectId, selection,
    { placement: selection.placement, activeLaunch: null },
    { helperAuxiliary: true, actorId: fixture.userId },
  );
  expect(preview.target?.kind).toBe(kind);
  expect(preview.placementV2).toEqual(selection.placement);
  const body = {
    ...selection,
    expectedTaskRevision: preview.taskRevision,
    expectedSettingsToken: preview.settingsToken,
  };
  const key = randomUUID();
  const accepted = await acceptVersionedInteractiveHelperTaskLaunch(
    db,
    principal,
    body,
    key,
  );

  expect(accepted.kind).toBe("pendingSource");
  await expect(
    acceptVersionedInteractiveTaskLaunch(db, principal, body, key),
  ).rejects.toMatchObject({
    details: { reason: "launch_request_key_conflict" },
  });
  const replacement = await acceptVersionedInteractiveHelperTaskLaunch(
    db,
    principal,
    body,
    randomUUID(),
    {
      requestId: accepted.requestId,
      expectedStateVersion: accepted.stateVersion,
    },
  );

  await reconcilePendingTaskLaunchSources(db);
  const [row] = await db
    .select()
    .from(taskLaunchRequests)
    .where(eq(taskLaunchRequests.id, replacement.requestId));

  expect(row.executionWitness).toMatchObject({
    role: "auxiliary", targetKind: kind, flowId: kind === "flow" ? fixture.flowId : null,
  });
  expect(row.state, JSON.stringify(row.terminalWitness)).toBe("pending_source");
  const [wait] = await db
    .select()
    .from(taskLaunchSourceWaits)
    .where(eq(taskLaunchSourceWaits.requestId, row.id));

  expect(wait).toBeDefined();
  const restoreRunner = await enableDirectRunner();
  try {
    setDefaultTransportForTests({
      ...fake.transport,
      resolveWorkspaceRevision: async (repositoryId, ref) => ({
        repositoryId, ref, commit: await git(fixture.repo, "rev-parse", "--verify", ref),
      }),
    });
    await reconcilePendingTaskLaunchSources(db);
    const [promoted] = await db.select().from(taskLaunchRequests).where(eq(taskLaunchRequests.id, row.id));
    expect(promoted.state, JSON.stringify(promoted.terminalWitness)).toBe("accepted");
    const [intent] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, row.id));
    expect(intent.executionWitness).toEqual(row.executionWitness);
    await cancelVersionedInteractiveTaskLaunch(db, principal, row.id, Number(promoted.stateVersion), randomUUID());
  } finally {
    await restoreRunner();
  }
});

it("dispatches each 0552 pending source exactly once and keeps the original Flow replay identity", async () => {
  const db: Db = database.db;
  const principal = await interactiveTaskLaunchPrincipal();
  await using resources = new AsyncDisposableStack();
  const pair = await enableOutboundPlacement(resources, []);

  for (const kind of ["flow", "standalone", "facade"] as const) {
    const { body, envelope } = await pending0552Launch(kind);
    const id = envelope.id;

    await db.transaction(async (tx) => {
      await declareStageDPlacementWriter(tx);
      await tx.insert(taskLaunchRequests).values(envelope);
    });
    await reconcilePendingTaskLaunchSources(db);
    const [promoted] = await db.select().from(taskLaunchRequests).where(eq(taskLaunchRequests.id, id));

    expect(promoted).toMatchObject({
      state: "accepted", executionWitness: null, requestWitness: envelope.requestWitness,
    });
    const bound = await prepareTaskLaunchIntent(db, id);

    if (!bound.runId) throw new Error(`Historical ${kind} did not bind: ${bound.reason}`);
    const runId = bound.runId;

    if (kind === "standalone") {
      await assertRemotePromptAcknowledged(runId, pair);
    } else {
      await driveRemotePreparation(db, pair, runId, 15_000);
      expect((await tryStartRun(runId, { db })).started).toBe(true);
    }
    const [intent] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, id));

    expect(intent).toMatchObject({
      executionWitness: null, payloadDigest: envelope.payloadDigest, dispatchReceipt: { runId },
    });
    if (kind === "flow") {
      await expect(acceptVersionedInteractiveTaskLaunch(db, principal, body, envelope.requestKey))
        .resolves.toMatchObject({ requestId: id, stateVersion: 1, kind: "pendingSource" });
    }
    await reconcilePendingTaskLaunchSources(db);
    expect(await db.select().from(runs).where(eq(runs.taskLaunchIntentId, id)))
      .toMatchObject([{ id: runId, executionWitness: null, executionRole: kind === "flow" ? null : "auxiliary" }]);
    const [replayed] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, id));

    expect(replayed.dispatchReceipt).toEqual(intent.dispatchReceipt);
    if (kind !== "standalone") await db.transaction((tx) => abandonRunInTransaction(tx, runId));
  }
}, 120_000);

it("holds a 0552 helper after grant changes, changed Flow inputs and mismatched current envelopes", async () => {
  const db: Db = database.db;
  const standalone = await pending0552Launch("standalone");
  const facade = await pending0552Launch("facade");
  const changed = await pending0552Launch("flow");
  const mismatch = await pending0552Launch("flow");
  const mismatched = {
    ...mismatch.envelope,
    executionWitness: buildTaskLaunchExecutionWitness({
      role: "primary", task: { ...mismatch.task, targetRevision: mismatch.task.targetRevision + 1 },
      targetKind: "flow", flowId: fixture.flowId, attachmentId: null, attachmentDigest: null,
      predecessorRunId: randomUUID(),
    }),
  };
  const rows = [standalone.envelope, facade.envelope, changed.envelope, mismatched];
  const links = and(eq(agentProjectLinks.projectId, fixture.projectId),
    inArray(agentProjectLinks.agentId, ["launch-agents:delivery", "launch-agents:facade"]));

  await db.transaction(async (tx) => {
    await declareStageDPlacementWriter(tx);
    await tx.insert(taskLaunchRequests).values(rows);
    await tx.update(tasks).set({ revision: changed.task.revision + 1 }).where(eq(tasks.id, changed.task.id));
    await tx.update(agentProjectLinks).set({ memoryWritePolicy: "review" }).where(links);
  });
  const restore = await enableDirectRunner();

  try {
    setDefaultTransportForTests({
      ...fake.transport,
      resolveWorkspaceRevision: async (repositoryId, ref) => ({
        repositoryId, ref, commit: await git(fixture.repo, "rev-parse", "--verify", ref),
      }),
    });
    await reconcilePendingTaskLaunchSources(db);
    const reasons = ["launch_settings_changed", "launch_source_changed", "launch_input_changed", "launch_settings_changed"];

    for (const [index, row] of rows.entries()) {
      const [held] = await db.select().from(taskLaunchRequests).where(eq(taskLaunchRequests.id, row.id));

      expect(held).toMatchObject({ state: "held", terminalWitness: { reason: reasons[index] } });
      expect(await db.$count(taskLaunchIntents, eq(taskLaunchIntents.id, row.id))).toBe(0);
    }
  } finally {
    await restore();
    await db.update(agentProjectLinks).set({ memoryWritePolicy: "auto" }).where(links);
  }
});
