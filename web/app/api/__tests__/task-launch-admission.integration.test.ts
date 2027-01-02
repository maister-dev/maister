import type { Db } from "@/lib/execution-host/db";
import type { TaskLaunchPlacementPolicy } from "@/lib/tasks/launch-schema";

import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import Ajv from "ajv";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

import launchContract from "../../../../runtime/task-launch-v2.schema.json";
import { POST } from "@/app/api/task-launch-intents/route";
import { POST as CONCURRENT } from "@/app/api/task-launch-intents/concurrent/route";
import { GET as TASK_OPTIONS } from "@/app/api/task-launch-intents/options/route";
import { GET as TOKEN_OPTIONS } from "@/app/api/v1/ext/task-launch-intents/options/route";
import { POST as TOKEN_LAUNCH } from "@/app/api/v1/ext/task-launch-intents/route";
import { issueToken } from "@/lib/tokens/issue";
import { GET as PREVIEW, POST as POST_PREVIEW } from "@/app/api/runs/launch-options/route";
import { GET } from "@/app/api/task-launch-intents/[intentId]/route";
import { POST as CANCEL } from "@/app/api/task-launch-intents/[intentId]/cancel/route";
import { POST as REPLACE } from "@/app/api/task-launch-intents/[intentId]/replace/route";
import { executionHosts, flowRevisions, flows, platformAcpRunners, platformRuntimeSettings, projects, runs, taskLaunchIntents, tasks } from "@/lib/db/schema";
import { declareStageDHostRegistryWriter, declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { ISOLATION_WRITER_CAPABILITY, ISOLATION_WRITER_SETTING } from "@/lib/db/writer-capability";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { manifestDigest } from "@/lib/flows/digest";
import { parseExecutableStoredFlowManifest } from "@/lib/flows/manifest-parser";
import { git, initRepo } from "@/test-support/git-fixture";
import { updateTask } from "@/lib/services/tasks";
import { prepareTaskQualification } from "@/lib/tasks/qualification";
import { qualificationFixture } from "@/test-support/task-qualification";
import * as worktree from "@/lib/worktree";
import { mintAssignment, releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { reserveRunHostCapacity } from "@/lib/execution-host/host-capacity";
import { mintPlacement } from "@/lib/execution-host/placement";
import { dispatchQueuedWorkspaceCommand } from "@/lib/execution-host/workspace-dispatch";
import { reserveHostWorkspace } from "@/lib/execution-host/workspace-preparation";
import { seedProjectRow, seedRun, seedWorkspace } from "@/test-support/execution-host-seed";
import { MaisterError } from "@/lib/errors";
import { taskLaunchSettingsToken } from "@/lib/tasks/launch-intent";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { previewTaskIsolation } from "@/lib/tasks/launch-isolation";
import { prepareTaskLaunchFirstDispatch } from "@/lib/tasks/launch-first-dispatch";
import { takeSchedulerLock } from "@/lib/scheduler";
import { holdQueuedTaskLaunchIntent, prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { taskLaunchErrorResponse } from "@/lib/tasks/launch-http";
import { externalTaskLaunchErrorResponse } from "@/lib/tasks/launch-external";
import { fakeExecutionHosts, type FakeTransport } from "@/test-support/fake-execution-host";
import { readyExecutionHostCapabilities } from "@/test-support/supervisor-health-fixture";
import * as transports from "@/lib/execution-host/default-transport";
import { reconcilePendingTaskLaunchSources } from "@/lib/tasks/launch-v2-source";
import { launchSourceHostIds, readLaunchSourceHost } from "@/lib/tasks/launch-source-authority";
import { claimTaskLaunchIntent, renewTaskLaunchClaim } from "@/lib/tasks/launch-dispatch-claim";
import {
  claimScheduledLaunch, createScheduledLaunch, dispatchClaimedScheduledLaunch,
} from "@/lib/scheduled-launches/service";
import { acceptVersionedInteractiveTaskLaunch, findVersionedScheduledTaskLaunch, taskLaunchV2Preview } from "@/lib/tasks/launch-v2";
import { TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE, TASK_LAUNCH_V2_MEDIA_TYPE, taskLaunchV2ReceiptSchema } from "@/lib/tasks/launch-v2-receipt";
import { loadScheduledTaskLaunchScope } from "@/lib/scheduled-launches/launch-authority";
import { eq, sql } from "drizzle-orm";
import { resetResolverForTests } from "@/lib/execution-host/resolver";
import { startIsolationDatabaseCase } from "@/test-support/isolation-case";
import { ownedTempDirectory } from "@/test-support/worktree-test-root";
import { seedReadyProjectSupervisor } from "@/test-support/retained-outbound-host";
import {
  seedTaskLaunchFixture,
  bindPendingTaskLaunchFixture,
  type TaskLaunchFixture,
} from "@/test-support/task-launch-admission";
import {
  startMainPostgresTestDbTemplate,
  type PostgresTestDbTemplate,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const { setDefaultTransportForTests } = transports;
let template: PostgresTestDbTemplate;
let database: StartedPostgresTestDb;
let root: string;
let fixture: TaskLaunchFixture;
let fixtureHostId: string;
let fixtureTransport: FakeTransport;
let sessionActive = true;
let sessionUserId: string | null = null;
let seq = 0;

// The real Next request lifecycle runs these callbacks in the browser lane.
// Direct handler tests exercise admission without starting autonomous workers.
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));
vi.mock("@/lib/supervisor-client", async (original) => ({
  ...(await original<typeof import("@/lib/supervisor-client")>()),
  checkSupervisorHealth: async () => ({ kind: "available" }),
  listSessions: async () => [],
}));
vi.mock("@/lib/authz", async (original) => ({
  ...(await original<typeof import("@/lib/authz")>()),
  requireActiveSession: async () => {
    if (!sessionActive)
      throw new MaisterError("UNAUTHENTICATED", "Session is required");

    return { id: sessionUserId ?? fixture.userId, role: "admin" };
  },
  requireProjectAction: async () => ({ role: "owner" }),
}));

beforeAll(async () => {
  template = await startMainPostgresTestDbTemplate({
    databaseName: "task_launch_http",
  });
}, 180_000);
afterAll(async () => template?.stop());

beforeEach(async () => {
  const scope = await startIsolationDatabaseCase(template);

  database = scope.database;
  root = await ownedTempDirectory(scope.resources, "task-launch-http-");
  scope.resources.defer(() => {
    vi.unstubAllEnvs();
    setDefaultTransportForTests(null);
    resetResolverForTests();
  });
  sessionActive = true;
  sessionUserId = null;
  seq = 0;
  fixture = await seedTaskLaunchFixture(database, root);
  const { hostId, fake } = await fakeExecutionHosts(database.db);
  fixtureHostId = hostId;
  fixtureTransport = fake.transport;
  vi.stubEnv("MAISTER_WORKTREES_ROOT", path.join(root, "worktrees"));
  vi.stubEnv("MAISTER_RUNTIME_ROOT", path.join(root, "runtime"));
});

async function body() {
  const taskId = randomUUID();

  await database.db.insert(tasks).values({
    id: taskId,
    projectId: fixture.projectId,
    number: ++seq,
    title: "Launch via API",
    prompt: "Private execution input",
    flowId: fixture.flowId,
    runnerId: fixture.runnerId,
  });

  return {
    taskId,
    expectedTaskRevision: 0,
    expectedSettingsToken: await taskLaunchSettingsToken(database.db, taskId),
  };
}

async function healthyDirectCapabilities(host: typeof executionHosts.$inferSelect, runnerId = fixture.runnerId) {
  const [runner] = await database.db.select().from(platformAcpRunners)
    .where(eq(platformAcpRunners.id, runnerId));
  return {
    ...host.capabilities,
    workspaceProtocol: [1],
    directProjectRunners: { checkedAt: new Date().toISOString(), revisions: { [runner.id]: projectRunnerRevision(runner) } },
  };
}

function request(
  payload: unknown,
  key = randomUUID(),
  origin = "http://localhost",
): Request {
  return new Request("http://localhost/api/task-launch-intents", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": key,
      Origin: origin,
    },
    body: JSON.stringify(payload),
  });
}

it("LA10 preview supplies the displayed revision, automatic triage state and existing launch without executing", async () => {
  const input = await body();
  const url = `http://localhost/api/runs/launch-options?taskId=${input.taskId}`;
  const before = await PREVIEW(new NextRequest(url));

  expect(before.status).toBe(200);
  const preview = await before.json();

  expect(preview.task.revision).toBe(input.expectedTaskRevision);
  expect(preview.settingsToken).toBe(input.expectedSettingsToken);
  expect(preview.canManagePackages).toBe(true);
  expect(preview.canCutPackages).toBe(true);
  expect(preview.qualification).toMatchObject({
    required: true,
    freshness: "unassessed",
    blockedReason: "qualification_required",
  });
  expect(preview.activeLaunch).toBeNull();
  const accepted = await (await POST(request(input))).json();
  const after = await (await PREVIEW(new NextRequest(url))).json();

  expect(after.activeLaunch).toEqual(accepted);
  expect(JSON.stringify(after.activeLaunch)).not.toContain(
    "Private execution input",
  );
  const runs = await database.pool.query(
    "SELECT id FROM runs WHERE task_id=$1",
    [input.taskId],
  );

  expect(runs.rows).toEqual([]);
  const malformed = new URL(url);

  malformed.searchParams.set("packageVersions", "{");
  expect((await PREVIEW(new NextRequest(malformed))).status).toBe(422);
  malformed.searchParams.set("packageVersions", '{"package":"adopt"}');
  expect((await PREVIEW(new NextRequest(malformed))).status).toBe(422);
});

it("returns the same policy-bound preview token for an unconfigured board task and V2 options", async () => {
  const taskId = randomUUID();
  await database.db.insert(tasks).values({
    id: taskId, projectId: fixture.projectId, number: ++seq, title: "Choose a Flow", prompt: "Pending setup",
  });
  const query = `taskId=${taskId}&placement=anyEligible`;
  const board = await PREVIEW(new NextRequest(`http://localhost/api/runs/launch-options?${query}`));
  const api = await TASK_OPTIONS(new Request(`http://localhost/api/task-launch-intents/options?${query}`, {
    headers: { accept: "application/vnd.maister.task-launch.v2+json" },
  }));

  expect(board.status).toBe(200);
  expect(api.status).toBe(200);
  const { settingsToken } = await api.json();

  expect(settingsToken).toMatch(/^[a-f0-9]{64}$/u);
  expect(await board.json()).toMatchObject({
    settingsToken, placementV2: { kind: "anyEligible" }, selectedFlowId: "",
    launchability: { launchable: false }, selectedHostRunner: null,
  });
});

it("API-HPL-04 reserves one source-pending automatic task request and replays its versioned receipt", async () => {
  const input = await body();
  const media = "application/vnd.maister.task-launch.v2+json";
  const outcome = await TASK_OPTIONS(new Request(
    `http://localhost/api/task-launch-intents/options?taskId=${input.taskId}&placement=anyEligible`,
    { headers: { accept: media } },
  ));
  expect(outcome.status).toBe(200);
  const { settingsToken } = await outcome.json();
  const key = randomUUID();
  const data = {
    ...input,
    expectedSettingsToken: settingsToken,
    placement: { kind: "anyEligible" },
  };
  const send = (payload: unknown, requestKey = key) => POST(new Request("http://localhost/api/task-launch-intents", {
    method: "POST",
    headers: {
      "Content-Type": media, Accept: media, Origin: "http://localhost", "Idempotency-Key": requestKey,
    },
    body: JSON.stringify(payload),
  }));
  const accepted = await send(data);
  expect(accepted.status).toBe(202);
  expect(accepted.headers.get("content-type")).toContain(media);
  const receipt = await accepted.json();
  expect(receipt).toMatchObject({
    schemaVersion: 2,
    kind: "pendingSource",
    requestId: expect.any(String),
    stateVersion: 1,
    placement: { kind: "anyEligible" },
    reason: "waiting_for_source_verification",
  });
  expect(receipt).not.toHaveProperty("runId");
  expect(receipt).not.toHaveProperty("settingsDigest");
  expect(await (await send(data)).json()).toEqual(receipt);
  expect((await send({ ...data, placement: { kind: "pinned", executionHostId: fixtureHostId } })).status).toBe(409);
  expect((await send(data, randomUUID())).status).toBe(409);
  expect((await POST(request(input))).status).toBe(409);
  const { rows } = await database.pool.query(
    "SELECT id FROM runs WHERE task_id=$1",
    [input.taskId],
  );
  expect(rows).toEqual([]);
  const params = { params: Promise.resolve({ intentId: receipt.requestId }) };
  const url = `http://localhost/api/task-launch-intents/${receipt.requestId}`;
  expect((await GET(new Request(url), params)).status).toBe(406);
  expect(await (await GET(new Request(url, { headers: { Accept: media } }), params)).json()).toEqual(receipt);
  await reconcilePendingTaskLaunchSources(database.db);
  expect(await (await GET(new Request(url, { headers: { Accept: media } }), params)).json()).toEqual(receipt);
  const cancelled = await CANCEL(new Request(url + "/cancel", {
    method: "POST",
    headers: {
      "Content-Type": media, Accept: media, Origin: "http://localhost", "Idempotency-Key": randomUUID(),
    },
    body: JSON.stringify({ expectedStateVersion: 1 }),
  }), params);
  expect(cancelled.status).toBe(200);
  expect(await cancelled.json()).toMatchObject({
    requestId: receipt.requestId, kind: "cancelled", stateVersion: 2,
  });
  expect(await (await send(data)).json()).toEqual(receipt);
  expect(await (await GET(new Request(url, { headers: { Accept: media } }), params)).json()).toMatchObject({
    requestId: receipt.requestId, kind: "cancelled", stateVersion: 2,
  });
  // A restored cancellation needs the original request's role even after
  // its reservation has gone away. A different task cannot claim it.
  const readRole = (taskId: string) => GET(new Request(`${url}?roleForTaskId=${taskId}`, {
    headers: { Accept: TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE },
  }), params);
  const recovered = await readRole(input.taskId);
  expect(await recovered.json()).toMatchObject({ receipt: { requestId: receipt.requestId, kind: "cancelled" } });
  expect(recovered.headers.get("X-Maister-Launch-Role")).toBe("primary");
  expect((await readRole(randomUUID())).headers.has("X-Maister-Launch-Role")).toBe(false);
});

it("IT-EDGE-HPL-11 IT-ONB-11 preserves the concurrent placement and discovers the authorized ordinary request", async () => {
  const db = database.db;
  const media = "application/vnd.maister.task-launch.v2+json";
  const lifecycleMedia = "application/vnd.maister.task-launch.lifecycle.v1+json";
  const ordinary = await body();
  const active = await POST(request(ordinary));
  const activePayload = await active.json();
  expect(active.status, JSON.stringify(activePayload)).toBe(202);
  await bindPendingTaskLaunchFixture(database, activePayload.intentId);
  const other = await body();
  const [host] = await db.select().from(executionHosts).where(eq(executionHosts.id, fixtureHostId));
  const [oldKey, oldUrl, oldCap] = [
    process.env.MAISTER_SELECTED_EXECUTION_HOST_KEY, process.env.MAISTER_SUPERVISOR_URL,
    process.env.MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS,
  ];
  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", host.hostKey);
  vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:1");
  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "2");
  await db.update(executionHosts).set({ capabilities: await healthyDirectCapabilities(host) }).where(eq(executionHosts.id, fixtureHostId));
  let gitBlocked = true;
  setDefaultTransportForTests({
    ...fixtureTransport,
    resolveWorkspaceRevision: async (repositoryId, ref) => {
      if (gitBlocked) throw new MaisterError("EXECUTOR_UNAVAILABLE", "private diagnostic", {
        details: { reason: "source_commit_unavailable" },
      });
      return { repositoryId, ref, commit: await git(fixture.repo, "rev-parse", "--verify", ref) };
    },
  });
  const base = "http://localhost/api/task-launch-intents";
  const options = (taskId: string, accept = media) => TASK_OPTIONS(new Request(
    `${base}/options?taskId=${taskId}&placement=pinned&executionHostId=${fixtureHostId}`, { headers: { accept } },
  ));
  const write = (suffix: string, values: unknown, key: string) => new Request(base + suffix, {
    method: "POST", headers: { "Content-Type": media, Accept: media, Origin: "http://localhost", "Idempotency-Key": key },
    body: JSON.stringify(values),
  });
  async function payload(input: typeof ordinary) {
    const preview = await options(input.taskId);
    expect(preview.status).toBe(200);
    const { settingsToken, taskRevision } = await preview.json();
    return { ...input, expectedTaskRevision: taskRevision, expectedSettingsToken: settingsToken,
      placement: { kind: "pinned", executionHostId: fixtureHostId } };
  }
  const reading = (id: string, accept: string) => GET(new Request(`${base}/${id}`, { headers: { Accept: accept } }),
    { params: Promise.resolve({ intentId: id }) });
  try {
    const forced = await payload(ordinary);
    const forceKey = randomUUID();
    const response = await CONCURRENT(write("/concurrent", forced, forceKey));
    const receipt = await response.json();
    expect(response.status, JSON.stringify(receipt)).toBe(202);
    expect(receipt).toMatchObject({ kind: "pendingSource", placement: forced.placement });
    expect(await (await CONCURRENT(write("/concurrent", forced, forceKey))).json()).toEqual(receipt);
    expect((await POST(write("", forced, forceKey))).status).toBe(409);
    const stream = await reading(receipt.requestId, "text/event-stream");
    const reader = stream.body!.getReader();
    const nextFrame = async () => new TextDecoder().decode((await reader.read()).value);
    try {
      expect(await nextFrame()).toContain("waiting_for_source_verification");
      await reconcilePendingTaskLaunchSources(db);
      const update = await nextFrame();
      expect(update).toContain("git_source_unavailable");
      expect(update).toContain('"stateVersion":' + receipt.stateVersion);
      expect(update).not.toContain("private diagnostic");
    } finally {
      await reader.cancel();
    }
    expect(await (await reading(receipt.requestId, media)).json()).toMatchObject({
      kind: "pendingSource", readinessDetail: "git_source_unavailable",
    });
    expect(await (await CONCURRENT(write("/concurrent", forced, forceKey))).json()).toEqual(receipt);
    gitBlocked = false;
    await reconcilePendingTaskLaunchSources(db);
    const [stored] = (await database.pool.query(`
      SELECT request.reservation_lane, intent.reservation_lane AS intent_lane,
        request.execution_witness->>'role' AS request_role, intent.execution_witness->>'role' AS intent_role
      FROM task_launch_requests request JOIN task_launch_intents intent USING(id) WHERE request.id=$1
    `, [receipt.requestId])).rows;
    expect(stored).toEqual({
      reservation_lane: "concurrent", intent_lane: "concurrent",
      request_role: "primary", intent_role: "primary",
    });
    expect(await claimTaskLaunchIntent(db, receipt.requestId)).toMatchObject({ identity: { executionHostId: fixtureHostId } });
    const forceBound = await (await reading(receipt.requestId, media)).json();
    const forceCancel = await CANCEL(write(`/${receipt.requestId}/cancel`, { expectedStateVersion: forceBound.stateVersion }, randomUUID()),
      { params: Promise.resolve({ intentId: receipt.requestId }) });
    expect(forceCancel.status, await forceCancel.text()).toBe(200);

    const pendingResponse = await POST(write("", await payload(other), randomUUID()));
    const pending = await pendingResponse.json();
    expect(pendingResponse.status).toBe(202);
    expect(await (await options(other.taskId, lifecycleMedia)).json()).toMatchObject({ activeLaunch: pending });
    const outsider = randomUUID();
    await database.pool.query("INSERT INTO users (id,email,role,account_status) VALUES ($1,$2,'member','active')",
      [outsider, `${outsider}@test.local`]);
    sessionUserId = outsider;
    const unauthorized = await options(other.taskId, lifecycleMedia);
    expect(unauthorized.status).toBeGreaterThanOrEqual(400);
    expect(await unauthorized.text()).not.toContain(pending.requestId);
    sessionUserId = null;

    const replaceKey = randomUUID();
    const change = { ...await payload(other), expectedStateVersion: pending.stateVersion };
    const replace = () => REPLACE(write(`/${pending.requestId}/replace`, change, replaceKey),
      { params: Promise.resolve({ intentId: pending.requestId }) });
    const replacement = await replace();
    const successor = await replacement.json();
    expect(replacement.status).toBe(202);
    expect(await (await replace()).json()).toEqual(successor);
    expect(await (await reading(pending.requestId, lifecycleMedia)).json()).toMatchObject({
      receipt: { kind: "replaced", successorRequestId: successor.requestId },
      source: { requestedRef: pending.requestedRef, deadline: pending.deadline },
    });
    expect((await reading(successor.requestId, "application/json")).status).toBe(406);
    await reconcilePendingTaskLaunchSources(db);
    const bound = await bindPendingTaskLaunchFixture(database, successor.requestId);
    await db.transaction(async (tx) => {
      await declareStageDPlacementWriter(tx);
      await tx.update(runs).set({ status: "Abandoned", endedAt: new Date() }).where(eq(runs.id, bound.runId));
    });
    expect(await (await reading(successor.requestId, lifecycleMedia)).json()).toMatchObject({
      receipt: { runId: bound.runId, placement: change.placement },
      settlement: { originalRunId: bound.runId, runId: bound.runId, terminalOutcome: "Abandoned" },
    });
    await db.transaction(async (tx) => {
      await declareStageDPlacementWriter(tx);
      await tx.delete(runs).where(eq(runs.id, bound.runId));
    });
    expect(await (await reading(successor.requestId, lifecycleMedia)).json()).toMatchObject({
      receipt: { runId: null, placement: change.placement },
      settlement: { originalRunId: bound.runId, runId: null, terminalOutcome: "Abandoned" },
    });
    expect(await (await replace()).json()).toEqual(successor);
    expect(await (await options(other.taskId, lifecycleMedia)).json()).toMatchObject({ activeLaunch: null });
    const next = await POST(write("", await payload(other), randomUUID()));
    const nextReceipt = await next.json();
    expect(next.status).toBe(202);
    expect(nextReceipt.requestId).not.toBe(successor.requestId);
    const nextCancel = await CANCEL(write(`/${nextReceipt.requestId}/cancel`, { expectedStateVersion: nextReceipt.stateVersion }, randomUUID()),
      { params: Promise.resolve({ intentId: nextReceipt.requestId }) });
    expect(nextCancel.status, await nextCancel.text()).toBe(200);
  } finally {
    sessionUserId = null;
    setDefaultTransportForTests(fixtureTransport);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", oldKey);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", oldUrl);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", oldCap);
    await db.update(executionHosts).set({ capabilities: host.capabilities }).where(eq(executionHosts.id, fixtureHostId));
  }
});

it("IT-HPL-02 promotes one pending source witness and serializes two claims against a single host slot", async () => {
  const db: Db = database.db;
  const expireClaim = async (intentId: string): Promise<void> => {
    await db.transaction(async (tx) => {
      await declareStageDPlacementWriter(tx);
      await tx.update(taskLaunchIntents)
        .set({ leaseExpiresAt: sql`clock_timestamp() + interval '100 milliseconds'` })
        .where(eq(taskLaunchIntents.id, intentId));
    });
    await database.pool.query("SELECT pg_sleep(0.11)");
  };
  const input = await body();
  const media = "application/vnd.maister.task-launch.v2+json";
  const preview = await TASK_OPTIONS(new Request(
    `http://localhost/api/task-launch-intents/options?taskId=${input.taskId}&placement=anyEligible`,
    { headers: { accept: media } },
  ));
  const { settingsToken } = await preview.json();
  const key = randomUUID();
  const data = { ...input, expectedSettingsToken: settingsToken, placement: { kind: "anyEligible" } };
  const write = (url: string, body: unknown, requestKey: string): Request => new Request(url, {
    method: "POST",
    headers: { "Content-Type": media, Accept: media, Origin: "http://localhost", "Idempotency-Key": requestKey },
    body: JSON.stringify(body),
  });
  const launch = () => POST(write("http://localhost/api/task-launch-intents", data, key));
  const predecessor = await (await launch()).json();
  expect(predecessor.kind).toBe("pendingSource");
  const oldUrlPath = `http://localhost/api/task-launch-intents/${predecessor.requestId}`;
  const oldParams = { params: Promise.resolve({ intentId: predecessor.requestId }) };
  const replaceKey = randomUUID();
  const replacement = () => REPLACE(write(oldUrlPath + "/replace", { ...data, expectedStateVersion: 1 }, replaceKey), oldParams);
  const replacementResponse = await replacement();
  expect(replacementResponse.status).toBe(202);
  const original = await replacementResponse.json();
  expect(original.requestId).not.toBe(predecessor.requestId);
  expect(await (await GET(new Request(oldUrlPath, { headers: { Accept: media } }), oldParams)).json()).toMatchObject({
    kind: "replaced", stateVersion: 2, successorRequestId: original.requestId,
  });
  const [host] = await database.db.select().from(executionHosts).where(eq(executionHosts.id, fixtureHostId));
  const oldKey = process.env.MAISTER_SELECTED_EXECUTION_HOST_KEY;
  const oldUrl = process.env.MAISTER_SUPERVISOR_URL;
  const oldLimit = process.env.MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS;
  const expectedCommit = await git(fixture.repo, "rev-parse", "refs/heads/main");
  const verifiedRefs: string[] = [];
  const sendWorkspacePreparation = vi.fn(async () => {});
  try {
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", host.hostKey);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:1");
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "1");
    const capabilities = await healthyDirectCapabilities(host);
    await database.db.update(executionHosts).set({ capabilities })
      .where(eq(executionHosts.id, fixtureHostId));
    setDefaultTransportForTests({
      ...fixtureTransport,
      diagnostics: async () => ({
        kind: "ready", diagnostics: {
          status: "ready", version: "fixture", checkedAt: new Date().toISOString(), envRefs: [],
          adapters: [{
            id: "codex", binary: "codex", source: "path", path: null, available: true, version: null, error: null,
            smoke: {
              status: "ok", reason: null, checkedAt: null, protocolVersion: null,
              readOnlySession: { status: "not_required", reason: null, checkedAt: null, protocolVersion: null, probeVersion: null, staleReason: null },
              capabilityEnforcement: { status: "pending", reason: null, checkedAt: null, protocolVersion: null },
            },
          }],
        },
      }),
      capabilities: async () => ({ ...readyExecutionHostCapabilities(), workspaceProtocol: [1] }),
      resolveWorkspaceRevision: async (repositoryId, ref) => {
        expect(repositoryId).toBe(fixture.projectId);
        verifiedRefs.push(ref);
        return { repositoryId, ref, commit: await git(fixture.repo, "rev-parse", "--verify", ref) };
      },
      sendWorkspacePreparation,
      getWorkspaceCommandReceipt: async () => null,
    });
    await Promise.all([reconcilePendingTaskLaunchSources(database.db), reconcilePendingTaskLaunchSources(database.db)]);
    const { rows } = await database.pool.query(
      `SELECT req.source_witness, i.settings_snapshot->>'baseCommit' AS frozen_commit
        FROM task_launch_requests req JOIN task_launch_intents i USING (id) WHERE req.id=$1`, [original.requestId],
    );
    expect(rows).toEqual([{
      source_witness: { commit: expectedCommit, hostId: fixtureHostId, sourceRevision: "0", binding: null },
      frozen_commit: expectedCommit,
    }]);
    expect(verifiedRefs).toContain("refs/heads/main");
    const status = await GET(new Request(`http://localhost/api/task-launch-intents/${original.requestId}`, {
      headers: { Accept: media },
    }), { params: Promise.resolve({ intentId: original.requestId }) });
    expect(await status.json()).toMatchObject({ kind: "accepted", requestId: original.requestId,
      intentId: original.requestId, stateVersion: 2, actualExecutionHostId: null, runId: null });
    expect(await (await replacement()).json()).toEqual(original);
    expect(await (await launch()).json()).toEqual(predecessor);

    await db.transaction(async (tx) => {
      await declareStageDPlacementWriter(tx);
      await tx.update(taskLaunchIntents).set({ reason: "runner_smoke_required", stateVersion: sql`${taskLaunchIntents.stateVersion} + 1` })
        .where(eq(taskLaunchIntents.id, original.requestId));
    });
    const queued = await GET(new Request(`http://localhost/api/task-launch-intents/${original.requestId}`, {
      headers: { Accept: media },
    }), { params: Promise.resolve({ intentId: original.requestId }) });
    const receipt = await queued.json();
    expect(receipt).toMatchObject({
      kind: "accepted", queueReason: "launch_runner_readiness_required", readinessDetail: "runner_smoke_required",
    });
    const validate = new Ajv({ strict: false, validateFormats: false }).compile(launchContract.receipt);
    expect(validate(receipt), JSON.stringify(validate.errors)).toBe(true);

    const secondTask = await body();
    const secondPreview = await TASK_OPTIONS(new Request(
      `http://localhost/api/task-launch-intents/options?taskId=${secondTask.taskId}&placement=pinned&executionHostId=${fixtureHostId}`,
      { headers: { accept: media } },
    ));
    const secondPreviewBody = await secondPreview.json();
    expect(secondPreview.status).toBe(200);
    const second = await (await POST(write("http://localhost/api/task-launch-intents", {
      ...secondTask, placement: { kind: "pinned", executionHostId: fixtureHostId },
      expectedSettingsToken: secondPreviewBody.settingsToken,
    }, randomUUID()))).json();
    expect(second.kind).toBe("pendingSource");
    await reconcilePendingTaskLaunchSources(database.db);
    const claimIds = [original.requestId, second.requestId];
    const claims = await Promise.all(claimIds.map((id) => claimTaskLaunchIntent(database.db, id)));
    const winner = claims.find((claim) => claim !== null);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(winner?.identity).toMatchObject({ version: 3, executionHostId: fixtureHostId });
    const otherId = claimIds.find((id) => id !== winner?.intentId);
    const waiting = await GET(new Request(`http://localhost/api/task-launch-intents/${otherId}`, {
      headers: { Accept: media },
    }), { params: Promise.resolve({ intentId: otherId ?? "" }) });
    expect(await waiting.json()).toMatchObject({ kind: "accepted", queueReason: "launch_execution_host_capacity" });
    const debits = await database.pool.query(
      "SELECT host_id, state FROM task_launch_host_reservations WHERE intent_id = ANY($1)", [claimIds],
    );
    expect(debits.rows).toEqual([{ host_id: fixtureHostId, state: "provisional" }]);
    if (!winner) throw new Error("Expected one worker to own the provisional debit");
    await expireClaim(winner.intentId);
    const recovered = await claimTaskLaunchIntent(database.db, winner.intentId);
    expect(recovered?.identity).toEqual(winner.identity);
    expect(recovered?.leaseToken).not.toBe(winner.leaseToken);
    await expect(renewTaskLaunchClaim(database.db, winner)).rejects.toMatchObject({
      details: { reason: "launch_worker_fenced" },
    });
    expect(sendWorkspacePreparation).not.toHaveBeenCalled();
    const winnerUrl = `http://localhost/api/task-launch-intents/${winner?.intentId}`;
    const winnerParams = { params: Promise.resolve({ intentId: winner?.intentId ?? "" }) };
    const bound = await (await GET(new Request(winnerUrl, { headers: { Accept: media } }), winnerParams)).json();
    expect(bound).toMatchObject({ kind: "bound", actualExecutionHostId: fixtureHostId, runId: null });
    const released = await CANCEL(write(winnerUrl + "/cancel", { expectedStateVersion: bound.stateVersion }, randomUUID()), winnerParams);
    expect(released.status).toBe(200);
    const finalDebit = await database.pool.query("SELECT state FROM task_launch_host_reservations WHERE intent_id=$1", [winner?.intentId]);
    expect(finalDebit.rows).toEqual([{ state: "released" }]);
    await expect.poll(async () => (await claimTaskLaunchIntent(database.db, otherId ?? ""))?.identity, { timeout: 4_000, interval: 100 })
      .toMatchObject({ version: 3, executionHostId: fixtureHostId });

    const otherRequest = otherId === original.requestId ? data : {
      ...secondTask, placement: { kind: "pinned", executionHostId: fixtureHostId },
      expectedSettingsToken: secondPreviewBody.settingsToken,
    };
    const otherUrl = `http://localhost/api/task-launch-intents/${otherId}`;
    const otherParams = { params: Promise.resolve({ intentId: otherId ?? "" }) };
    const otherStatus = await (await GET(new Request(otherUrl, { headers: { Accept: media } }), otherParams)).json();
    expect(otherStatus).toMatchObject({ kind: "bound", runId: null });
    const successorKey = randomUUID();
    const replaceBound = () => REPLACE(write(`${otherUrl}/replace`, {
      ...otherRequest, expectedStateVersion: otherStatus.stateVersion,
    }, successorKey), otherParams);
    const replaced = await replaceBound();
    expect(replaced.status).toBe(202);
    const successor = await replaced.json();
    expect(successor).toMatchObject({ kind: "pendingSource", requestId: expect.any(String) });
    expect(await (await replaceBound()).json()).toEqual(successor);
    expect(await (await GET(new Request(otherUrl, { headers: { Accept: media } }), otherParams)).json()).toMatchObject({
      kind: "replaced", successorRequestId: successor.requestId, stateVersion: otherStatus.stateVersion + 1,
    });
    await expect(database.pool.query("SELECT state FROM task_launch_host_reservations WHERE intent_id=$1", [otherId]))
      .resolves.toMatchObject({ rows: [{ state: "released" }] });
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "2");
    const busy = await seedRun(database.db, { projectId: fixture.projectId, runKind: "flow", status: "Running" });
    await db.transaction(async (tx) => {
      await takeSchedulerLock(tx);
      await mintPlacement(tx, { runId: busy, reason: "launch", host: { ...host, capabilities } });
      expect(await reserveRunHostCapacity(tx, busy)).toBeNull();
    });
    await reconcilePendingTaskLaunchSources(database.db);
    const fresh = await claimTaskLaunchIntent(database.db, successor.requestId);
    if (!fresh) throw new Error("Expected a second slot for the successor");
    const runId = fresh.identity.runId;
    await db.transaction(async (tx) => {
      await takeSchedulerLock(tx);
      await seedRun(tx, { id: runId, projectId: fixture.projectId, runKind: "flow", status: "Pending" });
      const assignment = await mintPlacement(tx, { runId, reason: "launch", host });
      await reserveHostWorkspace(tx, { host, assignment }, {
        projectId: fixture.projectId, branch: `maister/${runId}`, baseBranch: "main", baseCommit: expectedCommit,
      }, { mode: "ownWorktree", repositoryId: fixture.projectId, commit: expectedCommit, inputDigest: "a".repeat(64) });
    });
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "1");
    await expect(dispatchQueuedWorkspaceCommand(database.db, { runId })).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE", details: { reason: "launch_execution_host_capacity", runId },
    });
    expect(sendWorkspacePreparation).not.toHaveBeenCalled();
    await db.transaction(async (tx) => {
      await takeSchedulerLock(tx);
      await tx.update(runs).set({ status: "Done" }).where(eq(runs.id, busy));
      await releaseAssignmentForRun(tx, busy, "run_terminal");
    });
    await dispatchQueuedWorkspaceCommand(database.db, { runId });
    expect(sendWorkspacePreparation).toHaveBeenCalledTimes(1);

    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", undefined);
    const uncappedTask = await body();
    const uncappedPreview = await (await TASK_OPTIONS(new Request(
      `http://localhost/api/task-launch-intents/options?taskId=${uncappedTask.taskId}&placement=anyEligible`,
      { headers: { accept: media } },
    ))).json();
    const uncapped = await (await POST(write("http://localhost/api/task-launch-intents", {
      ...uncappedTask, placement: { kind: "anyEligible" }, expectedSettingsToken: uncappedPreview.settingsToken,
    }, randomUUID()))).json();
    expect(uncapped.kind).toBe("pendingSource");
    await reconcilePendingTaskLaunchSources(database.db);
    expect(await claimTaskLaunchIntent(database.db, uncapped.requestId)).toBeNull();
    const uncappedStatus = await GET(new Request(`http://localhost/api/task-launch-intents/${uncapped.requestId}`, {
      headers: { Accept: media },
    }), { params: Promise.resolve({ intentId: uncapped.requestId }) });
    expect(await uncappedStatus.json()).toMatchObject({ kind: "accepted", queueReason: "launch_execution_host_limit_required" });
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "2");
    await expect.poll(async () => (await claimTaskLaunchIntent(database.db, uncapped.requestId))?.intentId,
      { timeout: 6_000, interval: 100 }).toBe(uncapped.requestId);
    await expireClaim(uncapped.requestId);
    await holdQueuedTaskLaunchIntent(db, uncapped.requestId, new MaisterError("PRECONDITION",
      "The approved source changed", { details: { reason: "launch_workspace_changed" } }));
    expect(await (await GET(new Request(`http://localhost/api/task-launch-intents/${uncapped.requestId}`, {
      headers: { Accept: media },
    }), { params: Promise.resolve({ intentId: uncapped.requestId }) })).json()).toMatchObject({ kind: "held" });
    await expect(database.pool.query(
      "SELECT state, assignment_id FROM task_launch_host_reservations WHERE intent_id=$1", [uncapped.requestId],
    )).resolves.toMatchObject({ rows: [{ state: "released", assignment_id: null }] });
    expect(sendWorkspacePreparation).toHaveBeenCalledTimes(1);
  } finally {
    setDefaultTransportForTests(fixtureTransport);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", oldKey);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", oldUrl);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", oldLimit);
    await database.db.update(executionHosts).set({ capabilities: host.capabilities })
      .where(eq(executionHosts.id, fixtureHostId));
  }
});

it("uses the original fixed allocation when an Auto schedule becomes eligible for a host slot", async () => {
  const db = database.db;
  const input = await body();
  const [host] = await db.select().from(executionHosts).where(eq(executionHosts.id, fixtureHostId));
  const oldKey = process.env.MAISTER_SELECTED_EXECUTION_HOST_KEY;
  const oldUrl = process.env.MAISTER_SUPERVISOR_URL;
  const oldLimit = process.env.MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS;
  const commit = await git(fixture.repo, "rev-parse", "refs/heads/main");
  const now = new Date();
  try {
    const qualification = await prepareTaskQualification(db, {
      projectId: fixture.projectId, taskId: input.taskId,
      author: { kind: "user", identity: fixture.userId, userId: fixture.userId },
      request: {
        requestKey: randomUUID(), expectedInputRevision: 1, expectedQualificationRevision: null,
        qualification: qualificationFixture(), enqueue: false,
      },
    });
    await db.transaction(qualification.apply);
    await db.update(projects).set({ executionHostAutoPlacement: true }).where(eq(projects.id, fixture.projectId));
    const scheduled = await createScheduledLaunch({
      projectId: fixture.projectId, taskId: input.taskId, actorUserId: fixture.userId,
      idempotencyKey: randomUUID(), scheduledLocalTime: "2030-06-01T10:15", timezone: "UTC",
      launchRequest: { flowId: fixture.flowId }, now, db,
    });
    const claim = await claimScheduledLaunch({
      scheduledLaunchId: scheduled.intent.id, projectId: fixture.projectId, source: "run_now", now, db,
    });
    expect(await dispatchClaimedScheduledLaunch({ ...claim, projectId: fixture.projectId, db, now }))
      .toEqual({ state: "Dispatching" });
    const { snapshot } = await loadScheduledTaskLaunchScope(db, scheduled.intent.id, claim.reservation.id);
    const read = () => findVersionedScheduledTaskLaunch(db, snapshot, claim.reservation.id);
    const request = await read();
    expect(request).toMatchObject({ kind: "pendingSource", placement: { kind: "anyEligible" } });
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", host.hostKey);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:1");
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "10");
    await db.update(executionHosts).set({ capabilities: await healthyDirectCapabilities(host) })
      .where(eq(executionHosts.id, fixtureHostId));
    setDefaultTransportForTests({
      ...fixtureTransport,
      capabilities: async () => ({ ...readyExecutionHostCapabilities(), workspaceProtocol: [1] }),
      resolveWorkspaceRevision: async (repositoryId, ref) => ({
        repositoryId, ref, commit: await git(fixture.repo, "rev-parse", "--verify", ref),
      }),
    });
    await reconcilePendingTaskLaunchSources(db);
    const accepted = await read();
    expect(accepted).toMatchObject({ kind: "accepted", requestId: request?.requestId, runId: null, actualExecutionHostId: null });
    if (!accepted) throw new Error("Missing accepted schedule receipt");
    const intentId = accepted.requestId;
    const [intent] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, intentId));
    expect(intent.basis).toMatchObject({ kind: "automatic", evidenceSha: commit });
    expect(intent.settingsSnapshot.version === 2 && intent.settingsSnapshot.serverExecution).toEqual(snapshot);
    const allocation = await claimTaskLaunchIntent(db, intentId);
    expect(allocation, JSON.stringify(await read())).toMatchObject({
      identity: {
        runId: claim.reservation.runId, taskAttemptNumber: claim.reservation.taskAttemptNumber,
        branch: claim.reservation.branch, executionHostId: fixtureHostId,
      },
    });
  } finally {
    setDefaultTransportForTests(fixtureTransport);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", oldKey);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", oldUrl);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", oldLimit);
    await db.update(projects).set({ executionHostAutoPlacement: false }).where(eq(projects.id, fixture.projectId));
    await db.update(executionHosts).set({ capabilities: host.capabilities }).where(eq(executionHosts.id, fixtureHostId));
  }
});

it("manual and concurrent previews preserve negative-qualification advice, independent holds and queue pause", async () => {
  const input = await body();
  const db: Db = database.db;
  const qualification = qualificationFixture();
  const prepared = await prepareTaskQualification(db, {
    projectId: fixture.projectId,
    taskId: input.taskId,
    author: {
      kind: "user",
      identity: fixture.userId,
      userId: fixture.userId,
    },
    request: {
      requestKey: randomUUID(),
      expectedInputRevision: 1,
      expectedQualificationRevision: null,
      qualification: {
        ...qualification,
        decision: "needs_review",
        checks: qualification.checks.map((check) =>
          check.dimension === "acceptance"
            ? { ...check, state: "unknown", rationale: "Needs a decision" }
            : check,
        ),
        reasonCodes: ["acceptance_incomplete"],
        nextActions: ["Clarify acceptance before automatic execution"],
      },
      enqueue: false,
    },
  });

  await db.transaction(prepared.apply);
  const before = await database.pool.query(
    "SELECT id,value,publication_state FROM task_qualifications WHERE task_id=$1",
    [input.taskId],
  );
  const preview = async () => {
    const response = await PREVIEW(
      new NextRequest(
        `http://localhost/api/runs/launch-options?taskId=${input.taskId}`,
      ),
    );

    expect(response.status).toBe(200);

    return response.json();
  };
  const advised = await preview();

  expect(advised.qualification).toMatchObject({
    decision: "needs_review",
    freshness: "current",
  });
  expect(advised.launchability).toMatchObject({
    launchable: true,
    reason: "launchable",
  });
  expect(advised.relaunch).toMatchObject({
    launchable: true,
    reason: "launchable",
  });
  for (const origin of ["explicit", "dispatch_failure", "unknown"] as const) {
    await database.pool.query(
      "UPDATE tasks SET triage_status='flagged',triage_flag_origin=$2 WHERE id=$1",
      [input.taskId, origin],
    );
    const held = await preview();

    expect(held.launchability).toMatchObject({
      launchable: false,
      reason: "flagged",
    });
    expect(held.relaunch).toMatchObject({
      launchable: false,
      reason: "flagged",
    });
  }
  await database.pool.query(
    "UPDATE tasks SET triage_status='flagged',triage_flag_origin='qualification',queue_paused=true WHERE id=$1",
    [input.taskId],
  );
  const paused = await preview();

  expect(paused.launchability).toMatchObject({
    launchable: false,
    reason: "queue_paused",
  });
  expect(paused.relaunch).toMatchObject({
    launchable: false,
    reason: "queue_paused",
  });
  expect(
    (
      await database.pool.query(
        "SELECT id,value,publication_state FROM task_qualifications WHERE task_id=$1",
        [input.taskId],
      )
    ).rows,
  ).toEqual(before.rows);
});

it("LA13 accepts a recoverable intent-only response, replays its key, and GET exposes no input or mutation", async () => {
  const input = await body();
  const key = randomUUID();
  const accepted = await POST(request(input, key));

  expect(accepted.status).toBe(202);
  const receipt = await accepted.json();

  expect(receipt).toMatchObject({
    runId: null,
    state: "queued",
    basis: "manual",
  });
  expect(accepted.headers.get("location")).toBe(
    `/api/task-launch-intents/${receipt.intentId}`,
  );
  expect(await (await POST(request(input, key))).json()).toEqual(receipt);
  const before = (
    await database.pool.query(
      "SELECT to_jsonb(i) AS value FROM task_launch_intents i WHERE id=$1",
      [receipt.intentId],
    )
  ).rows[0].value;
  const read = await GET(
    new Request(`http://localhost${accepted.headers.get("location")}`),
    { params: Promise.resolve({ intentId: receipt.intentId }) },
  );

  expect(read.status).toBe(200);
  expect(await read.json()).toEqual(receipt);
  expect(JSON.stringify(receipt)).not.toContain("Private execution input");
  expect(JSON.stringify(receipt)).not.toContain("provider");
  expect(
    (
      await database.pool.query(
        "SELECT to_jsonb(i) AS value FROM task_launch_intents i WHERE id=$1",
        [receipt.intentId],
      )
    ).rows[0].value,
  ).toEqual(before);
  await database.pool.query(
    "UPDATE projects SET archived_at=clock_timestamp() WHERE id=$1",
    [fixture.projectId],
  );
  try {
    const archived = await GET(
      new Request(`http://localhost${accepted.headers.get("location")}`),
      {
        params: Promise.resolve({ intentId: receipt.intentId }),
      },
    );

    expect(archived.status).toBe(200);
    expect(await archived.json()).toEqual(receipt);
  } finally {
    await database.pool.query(
      "UPDATE projects SET archived_at=NULL WHERE id=$1",
      [fixture.projectId],
    );
  }
});

it("PW-05 moves an admitted request to its exact queued Run and keeps its capacity reason", async () => {
  const { getProductWorkOverview } =
    await import("@/lib/product-workspace/work-overview");
  const accepted = await (await POST(request(await body()))).json();
  await database.pool.query(
    "UPDATE task_launch_intents SET reason='launch_execution_host_capacity', state_version=state_version+1 WHERE id=$1",
    [accepted.intentId],
  );

  const before = await getProductWorkOverview(fixture.projectId);
  expect(
    before.intents.find((item) => item.id === accepted.intentId)?.reason,
  ).toBe("launch_execution_host_capacity");
  const { runId } = await bindPendingTaskLaunchFixture(
    database,
    accepted.intentId,
  );

  const after = await getProductWorkOverview(fixture.projectId);
  expect(
    after.intents.find((item) => item.id === accepted.intentId),
  ).toBeUndefined();
  expect(after.pending.find((item) => item.id === runId)).toMatchObject({
    href: `/runs/${runId}`,
    queueReason: "launch_execution_host_capacity",
    host: null,
  });
});

it("LA06 reports the existing request and its basis without accepting a competing decision", async () => {
  const input = await body();
  const accepted = await (await POST(request(input))).json();
  const refused = await POST(request(input));

  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({
    code: "CONFLICT",
    details: {
      reason: "launch_already_reserved",
      existing: { intentId: accepted.intentId, runId: null, basis: "manual" },
    },
  });
  const intents = await database.pool.query(
    "SELECT id,basis->>'kind' AS basis FROM task_launch_intents WHERE task_id=$1",
    [input.taskId],
  );

  expect(intents.rows).toEqual([{ id: accepted.intentId, basis: "manual" }]);
});

it("LA07 authenticates before body parsing and refuses client admission authority fields", async () => {
  const input = await body();

  sessionActive = false;
  expect((await POST(request({ isHuman: true }))).status).toBe(401);
  sessionActive = true;
  const forged = await POST(
    request({
      ...input,
      actorUserId: fixture.userId,
      mode: "manual",
      skipQualification: true,
    }),
  );

  expect(forged.status).toBe(400);
  expect(
    (
      await database.pool.query(
        "SELECT count(*)::int AS n FROM task_launch_intents WHERE task_id=$1",
        [input.taskId],
      )
    ).rows[0].n,
  ).toBe(0);
});

it("LA07 refuses cross-origin session authorization before accepting a launch", async () => {
  const input = await body();
  const response = await POST(
    request(input, randomUUID(), "https://untrusted.invalid"),
  );

  expect(response.status).toBe(403);
  const missingOrigin = request(input);

  missingOrigin.headers.delete("Origin");
  expect((await POST(missingOrigin)).status).toBe(403);
  expect(
    (
      await database.pool.query(
        "SELECT count(*)::int AS n FROM task_launch_intents WHERE task_id=$1",
        [input.taskId],
      )
    ).rows[0].n,
  ).toBe(0);
});

it("LA07 resolves actual HTTP authority independently of the internal bind URL and refuses forged origin forms before effects", async () => {
  const savedAuthUrl = process.env.AUTH_URL;

  type OriginCase = Readonly<{
    name: string;
    url: string;
    host?: string;
    origin?: string;
    authUrl?: string;
    headers?: Readonly<Record<string, string>>;
  }>;
  const publicHttp = "http://127.0.0.1:48000";
  const internalUrl = "http://0.0.0.0:48000/api/task-launch-intents";
  const accepted: readonly OriginCase[] = [
    {
      name: "native custom server",
      url: internalUrl,
      host: "127.0.0.1:48000",
      origin: publicHttp,
    },
    {
      name: "configured HTTPS proxy and Auth.js base path",
      url: internalUrl,
      host: "web.internal:3000",
      origin: "https://public.example",
      authUrl: "https://PUBLIC.example:443/auth/base",
    },
    {
      name: "empty optional config and absent abstract Host",
      url: "http://localhost/api/task-launch-intents",
      origin: "http://localhost",
      authUrl: "",
    },
    {
      name: "IPv6 canonical default port",
      url: internalUrl,
      host: "[0:0:0:0:0:0:0:1]:80",
      origin: "http://[::1]",
    },
    {
      name: "Host default port and case normalization ignores forwarded headers",
      url: "https://0.0.0.0/api/task-launch-intents",
      host: "PUBLIC.example:443",
      origin: "https://public.example",
      headers: {
        "X-Forwarded-Host": "evil.invalid",
        "X-Forwarded-Proto": "http",
        Forwarded: "host=evil.invalid;proto=http",
      },
    },
  ];
  const refused: readonly OriginCase[] = [
    ...[
      undefined,
      "null",
      "http://evil.invalid:48000",
      "https://127.0.0.1:48000",
      "http://127.0.0.1:48001",
      `${publicHttp}/`,
      `${publicHttp}/path`,
      `${publicHttp}?token=do-not-leak`,
      `${publicHttp}#fragment`,
      "http://user:do-not-leak@127.0.0.1:48000",
    ].map((origin) => ({
      name: "invalid client origin",
      url: internalUrl,
      host: "127.0.0.1:48000",
      origin,
    })),
    {
      name: "noncanonical client default port",
      url: internalUrl,
      host: "public.example:80",
      origin: "http://public.example:80",
    },
    {
      name: "cross-site fetch",
      url: internalUrl,
      host: "127.0.0.1:48000",
      origin: publicHttp,
      headers: { "Sec-Fetch-Site": "cross-site" },
    },
    {
      name: "forwarded host cannot authorize another origin",
      url: internalUrl,
      host: "127.0.0.1:48000",
      origin: "https://evil.invalid",
      headers: {
        "X-Forwarded-Host": "evil.invalid",
        "X-Forwarded-Proto": "https",
        Forwarded: "host=evil.invalid;proto=https",
      },
    },
    ...[
      "",
      "user:do-not-leak@public.example",
      "public.example/path",
      "public.example?token=do-not-leak",
      "public.example#fragment",
      "public.example,evil.invalid",
      "public .example",
      "[::1",
      "public.example:70000",
      "public.example\\evil",
    ].map((host) => ({
      name: "present malformed Host",
      url: internalUrl,
      host,
      origin: "https://public.example",
      authUrl: "https://public.example/auth/base",
    })),
    {
      name: "configured origin wins over valid internal Host",
      url: internalUrl,
      host: "web.internal:3000",
      origin: "http://web.internal:3000",
      authUrl: "https://public.example/auth/base",
    },
    ...[
      " ",
      "/relative",
      "ftp://public.example",
      "https://user:do-not-leak@public.example",
      "https://public.example?token=do-not-leak",
      "https://public.example#fragment",
    ].map((authUrl) => ({
      name: "invalid server origin configuration",
      url: internalUrl,
      host: "127.0.0.1:48000",
      origin: publicHttp,
      authUrl,
    })),
  ];
  const send = async (
    testCase: OriginCase,
    input: Awaited<ReturnType<typeof body>>,
  ): Promise<Response> => {
    if (testCase.authUrl === undefined) delete process.env.AUTH_URL;
    else process.env.AUTH_URL = testCase.authUrl;

    return POST(
      new Request(testCase.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": randomUUID(),
          ...(testCase.host === undefined ? {} : { Host: testCase.host }),
          ...(testCase.origin === undefined ? {} : { Origin: testCase.origin }),
          ...testCase.headers,
        },
        body: JSON.stringify(input),
      }),
    );
  };

  try {
    for (const testCase of accepted) {
      const input = await body();
      const response = await send(testCase, input);

      expect(response.status, testCase.name).toBe(202);
      expect(await response.json()).toMatchObject({
        taskId: input.taskId,
        basis: "manual",
        state: "queued",
        runId: null,
      });
    }
    const input = await body();

    for (const testCase of refused) {
      const response = await send(testCase, input);
      const invalidConfig =
        testCase.name === "invalid server origin configuration";
      const result: unknown = await response.json();

      expect(response.status, testCase.name).toBe(invalidConfig ? 400 : 403);
      expect(result, testCase.name).toMatchObject({
        code: invalidConfig ? "CONFIG" : "UNAUTHORIZED",
        details: {
          reason: invalidConfig
            ? "launch_origin_configuration_invalid"
            : "launch_interactive_origin_required",
        },
      });
      expect(JSON.stringify(result)).not.toContain("do-not-leak");
    }
    expect(
      (
        await database.pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM task_launch_intents WHERE task_id=$1",
          [input.taskId],
        )
      ).rows[0]!.n,
    ).toBe(0);
    expect(
      (
        await database.pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM runs WHERE task_id=$1",
          [input.taskId],
        )
      ).rows[0]!.n,
    ).toBe(0);
  } finally {
    if (savedAuthUrl === undefined) delete process.env.AUTH_URL;
    else process.env.AUTH_URL = savedAuthUrl;
  }
});

it("LA07 keeps an intent ID from becoming a readable cross-project capability", async () => {
  const input = await body();
  const accepted = await POST(request(input));
  const receipt = await accepted.json();
  const outsider = randomUUID();

  await database.pool.query(
    "INSERT INTO users(id,email,role,account_status,must_change_password) VALUES($1,$2,'viewer','active',false)",
    [outsider, `${outsider}@test.local`],
  );
  sessionUserId = outsider;
  const response = await GET(
    new Request("http://localhost/api/task-launch-intents/private"),
    { params: Promise.resolve({ intentId: receipt.intentId }) },
  );

  const params = { params: Promise.resolve({ intentId: receipt.intentId }) };

  expect((await POST(request(input))).status).toBe(404);
  expect((await POST(request({ ...input, taskId: randomUUID() }))).status).toBe(
    404,
  );
  expect(
    (
      await CANCEL(
        request({ expectedStateVersion: receipt.stateVersion }),
        params,
      )
    ).status,
  ).toBe(404);
  expect(
    (
      await REPLACE(
        request({ ...input, expectedStateVersion: receipt.stateVersion }),
        params,
      )
    ).status,
  ).toBe(404);

  sessionUserId = null;
  expect(response.status).toBe(404);
  expect(JSON.stringify(await response.json())).not.toContain(
    receipt.settingsDigest,
  );
});

it("LA08/13 cancels accepted work exactly once, replays the cancellation key and releases its ordinary reservation", async () => {
  const input = await body();
  const accepted = await (await POST(request(input))).json();
  const key = randomUUID();
  const cancellation = { expectedStateVersion: accepted.stateVersion };
  const params = { params: Promise.resolve({ intentId: accepted.intentId }) };

  const stale = await CANCEL(
    request({ expectedStateVersion: accepted.stateVersion + 1 }),
    params,
  );

  expect(stale.status).toBe(409);
  vi.stubEnv("MAISTER_UPGRADE_MAINTENANCE", "1");
  let cancelled: Response;

  try {
    cancelled = await CANCEL(request(cancellation, key), params);
  } finally {
    vi.stubEnv("MAISTER_UPGRADE_MAINTENANCE", undefined);
  }

  expect(cancelled.status).toBe(200);
  const receipt = await cancelled.json();

  expect(receipt).toMatchObject({
    intentId: accepted.intentId,
    state: "cancelled",
    stateVersion: 2,
    runId: null,
  });
  expect(
    await (await CANCEL(request(cancellation, key), params)).json(),
  ).toEqual(receipt);
  const readRole = () => GET(new Request(`http://localhost/status?roleForTaskId=${input.taskId}`), params);
  expect((await readRole()).headers.get("X-Maister-Launch-Role")).toBe("primary");
  await database.pool.query(
    "UPDATE users SET account_status='disabled' WHERE id=$1",
    [fixture.userId],
  );
  try {
    expect((await CANCEL(request(cancellation, key), params)).status).toBe(404);
    expect((await readRole()).headers.has("X-Maister-Launch-Role")).toBe(false);
  } finally {
    await database.pool.query(
      "UPDATE users SET account_status='active' WHERE id=$1",
      [fixture.userId],
    );
  }
  expect(
    (await CANCEL(request({ expectedStateVersion: 2 }, key), params)).status,
  ).toBe(409);
  const successor = await POST(request(input));

  expect(successor.status).toBe(202);
  const next = await successor.json();

  expect(next.intentId).not.toBe(accepted.intentId);
  expect(
    (
      await CANCEL(request({ expectedStateVersion: 1 }, key), {
        params: Promise.resolve({ intentId: next.intentId }),
      })
    ).status,
  ).toBe(409);
});

it("LA05/08/13 replaces held work atomically, rolls back a refused replacement and never transfers its old decision", async () => {
  const input = await body();
  const accepted = await (await POST(request(input))).json();

  await updateTask(
    input.taskId,
    fixture.projectId,
    {
      prompt: "A newly authorized task revision",
      expectedRevision: 0,
    },
    database.db,
  );
  const replacement = {
    ...input,
    expectedTaskRevision: 1,
    expectedSettingsToken: await taskLaunchSettingsToken(
      database.db,
      input.taskId,
    ),
    expectedStateVersion: 2,
  };
  const params = { params: Promise.resolve({ intentId: accepted.intentId }) };

  expect(
    (
      await REPLACE(
        request({ ...replacement, expectedTaskRevision: 0 }),
        params,
      )
    ).status,
  ).toBe(409);
  expect(
    (await (await GET(new Request("http://localhost/status"), params)).json())
      .state,
  ).toBe("held");
  const key = randomUUID();
  const response = await REPLACE(request(replacement, key), params);

  expect(response.status).toBe(202);
  const receipt = await response.json();

  expect(receipt).toMatchObject({
    state: "queued",
    taskRevision: 1,
    basis: "manual",
    supersedesIntentId: accepted.intentId,
  });
  expect(receipt.intentId).not.toBe(accepted.intentId);
  expect(
    (await (await GET(new Request("http://localhost/status"), params)).json())
      .state,
  ).toBe("cancelled");
  expect(
    await (await REPLACE(request(replacement, key), params)).json(),
  ).toEqual(receipt);
  expect(
    (
      await REPLACE(
        request({ ...replacement, expectedStateVersion: 3 }, key),
        params,
      )
    ).status,
  ).toBe(409);
});

it("LA08 cancels a bound Pending run through the terminal owner and refuses cancellation after commitment", async () => {
  for (const commitment of [false, true]) {
    const input = await body();
    const accepted = await (await POST(request(input))).json();
    const db: Db = database.db;
    let bound: { runId: string; stateVersion: number };

    if (commitment) {
      const prepared = await prepareTaskLaunchIntent(db, accepted.intentId);

      if (!prepared.runId)
        throw new Error("Expected a real prepared Pending run");
      bound = { runId: prepared.runId, stateVersion: prepared.stateVersion };
    } else {
      bound = await bindPendingTaskLaunchFixture(database, accepted.intentId);
      await db.transaction((tx) =>
        mintAssignment(tx, {
          runId: bound.runId,
          hostId: fixtureHostId,
          reason: "launch",
        }),
      );
      await seedWorkspace(database.db, {
        runId: bound.runId,
        projectId: fixture.projectId,
        worktreePath: path.join(root, `pending-${bound.runId}`),
        parentRepoPath: fixture.repo,
      });
    }
    let expectedStateVersion = bound.stateVersion;

    if (commitment) {
      expectedStateVersion += 1;
      const dispatch = await prepareTaskLaunchFirstDispatch(db, bound.runId);

      if (!dispatch) throw new Error("Expected an undispatched bound fixture");
      await db.transaction(async (tx) => {
        await takeSchedulerLock(tx);
        await dispatch.apply(tx);
      });
    }
    const response = await CANCEL(request({ expectedStateVersion }), {
      params: Promise.resolve({ intentId: accepted.intentId }),
    });

    expect(response.status).toBe(commitment ? 409 : 200);
    const result = await database.pool.query(
      "SELECT status FROM runs WHERE id=$1",
      [bound.runId],
    );

    expect(result.rows[0].status).toBe(commitment ? "Pending" : "Abandoned");
    const events = await database.pool.query(
      "SELECT payload FROM domain_events WHERE run_id=$1 AND kind='run.abandoned'",
      [bound.runId],
    );

    expect(events.rows).toHaveLength(commitment ? 0 : 1);
    const ownership = await database.pool.query(
      `SELECT assignment.state,workspace.scheduled_removal_at
      FROM execution_assignments assignment JOIN workspaces workspace ON workspace.run_id=assignment.run_id
      WHERE assignment.run_id=$1`,
      [bound.runId],
    );

    expect(ownership.rows[0].state).toBe(commitment ? "active" : "released");
    expect(ownership.rows[0].scheduled_removal_at === null).toBe(commitment);
  }
});

it("LA08 leaves cancellation available during slow replacement Git preflight and refuses the cancelled predecessor afterward", async () => {
  const input = await body();
  const accepted = await (await POST(request(input))).json();
  const params = { params: Promise.resolve({ intentId: accepted.intentId }) };
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const listBranches = worktree.listBranches;
  const probe = vi
    .spyOn(worktree, "listBranches")
    .mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;

      return listBranches(...args);
    });
  const replacing = REPLACE(
    request({ ...input, expectedStateVersion: 1 }),
    params,
  );

  await entered.promise;
  const cancelling = CANCEL(request({ expectedStateVersion: 1 }), params);
  let responses: Response[];

  try {
    await expect
      .poll(async () => {
        const status = await database.pool.query(
          "SELECT state FROM task_launch_intents WHERE id=$1",
          [accepted.intentId],
        );

        return status.rows[0].state;
      })
      .toBe("cancelled");
  } finally {
    release.resolve();
    responses = await Promise.all([replacing, cancelling]);
    probe.mockRestore();
  }

  expect(responses[0].status).toBe(409);
  expect(responses[1].status).toBe(200);
  expect(
    (
      await database.pool.query(
        "SELECT count(*)::int AS n FROM task_launch_intents WHERE task_id=$1",
        [input.taskId],
      )
    ).rows[0].n,
  ).toBe(1);
});

it("LA14 unresolved runner refusal identifies the actionable Flow slot without accepting work or exposing task input", async () => {
  const input = await body();

  await database.pool.query(
    "UPDATE platform_acp_runners SET enabled=false WHERE id=$1",
    [fixture.runnerId],
  );
  try {
    const response = await POST(
      request({
        ...input,
        expectedSettingsToken: await taskLaunchSettingsToken(
          database.db,
          input.taskId,
        ),
      }),
    );
    const error = await response.json();

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(error).toMatchObject({
      details: {
        reason: "flow_runner_unresolved",
        slotKey: expect.any(String),
        label: expect.any(String),
      },
    });
    expect(error.message).toMatch(/runner/i);
    expect(JSON.stringify(error)).not.toContain("Private execution input");
    expect(
      (
        await database.pool.query(
          "SELECT id FROM task_launch_intents WHERE task_id=$1",
          [input.taskId],
        )
      ).rows,
    ).toEqual([]);
    expect(
      (
        await database.pool.query("SELECT id FROM runs WHERE task_id=$1", [
          input.taskId,
        ])
      ).rows,
    ).toEqual([]);
  } finally {
    await database.pool.query(
      "UPDATE platform_acp_runners SET enabled=true WHERE id=$1",
      [fixture.runnerId],
    );
  }
});

async function strictEnforcementRequest(nodeId: string) {
  const input = await body();
  const strictFlowId = randomUUID();
  const revisionId = randomUUID();
  const policyRunnerId = randomUUID();
  const manifest = {
    schemaVersion: 1,
    name: "Strict named-session refusal",
    nodes: [
      {
        id: "prepare",
        type: "ai_coding",
        action: { prompt: "Prepare" },
        transitions: { success: nodeId },
      },
      {
        id: nodeId,
        type: "ai_coding",
        session: "policy",
        action: { prompt: "Implement private input" },
        settings: { enforcement: { skills: "strict" } },
        transitions: { success: "done" },
      },
    ],
  };

  await database.db
    .insert(platformAcpRunners)
    .values(
      testPlatformRunnerRow(
        policyRunnerId,
        "claude",
      ) as typeof platformAcpRunners.$inferInsert,
    );
  await database.pool.query(
    "INSERT INTO flow_revisions SELECT (jsonb_populate_record(NULL::flow_revisions,to_jsonb(r)||jsonb_build_object('id',$1::text,'flow_ref_id',$2::text,'manifest',$3::jsonb))).* FROM flow_revisions r WHERE id=(SELECT enabled_revision_id FROM flows WHERE id=$4)",
    [revisionId, strictFlowId, JSON.stringify(manifest), fixture.flowId],
  );
  await database.pool.query(
    "INSERT INTO flows SELECT (jsonb_populate_record(NULL::flows,to_jsonb(f)||jsonb_build_object('id',$1::text,'flow_ref_id',$1::text,'enabled_revision_id',$2::text,'manifest',$3::jsonb))).* FROM flows f WHERE id=$4",
    [strictFlowId, revisionId, JSON.stringify(manifest), fixture.flowId],
  );
  await database.pool.query(
    "INSERT INTO flow_runner_remaps(id,project_id,flow_revision_id,slot_key,mapped_runner_id,status) VALUES($1,$2,$3,'session:policy',$4,'Mapped')",
    [randomUUID(), fixture.projectId, revisionId, policyRunnerId],
  );
  const selection = { flowId: strictFlowId };

  return {
    ...input,
    ...selection,
    expectedSettingsToken: await taskLaunchSettingsToken(
      database.db,
      input.taskId,
      selection,
    ),
  };
}

it("static enforcement rejects the exact named session before accepting a launch or creating Git resources", async () => {
  const input = await strictEnforcementRequest("implement");
  const before = await git(fixture.repo, "worktree", "list", "--porcelain");
  const response = await POST(request(input));
  const refusal = await response.json();

  expect(response.status).toBe(400);
  expect(refusal).toMatchObject({
    code: "CONFIG",
    details: {
      reason: "flow_settings_enforcement_refused",
      nodeId: "implement",
      capabilityClass: "skills",
      capabilityAgent: "claude",
      declared: "strict",
      capability: "instructed",
    },
  });
  expect(JSON.stringify(refusal)).not.toContain("Private execution input");
  const preview = await PREVIEW(
    new NextRequest(
      `http://localhost/api/runs/launch-options?taskId=${input.taskId}&flowId=${input.flowId}`,
    ),
  );
  const options = await preview.json();

  expect(preview.status).toBe(200);
  expect(options.launchability).toMatchObject({
    launchable: false,
    reason: "flow_settings_enforcement_refused",
  });
  expect(options.enforcementRefusal).toEqual(refusal.details);
  for (const table of ["task_launch_intents", "runs"])
    expect(
      (
        await database.pool.query(`SELECT id FROM ${table} WHERE task_id=$1`, [
          input.taskId,
        ])
      ).rows,
    ).toEqual([]);
  expect(await git(fixture.repo, "worktree", "list", "--porcelain")).toBe(
    before,
  );
});

it("unsafe enforcement identities and extra error fields never cross the public refusal boundary", async () => {
  const privateMarker = "private-enforcement-source";

  for (const nodeId of [
    `${privateMarker}\ncontrol`,
    `${privateMarker}-${"x".repeat(256)}`,
  ]) {
    const input = await strictEnforcementRequest(nodeId);
    const response = await POST(request(input));
    const refusal = await response.json();

    expect(response.status).toBe(400);
    expect(refusal).toMatchObject({
      code: "CONFIG",
      details: { reason: "flow_invalid_manifest" },
    });
    expect(refusal.details).not.toHaveProperty("nodeId");
    expect(JSON.stringify(refusal)).not.toContain(privateMarker);
    expect(
      (
        await database.pool.query(
          "SELECT id FROM task_launch_intents WHERE task_id=$1",
          [input.taskId],
        )
      ).rows,
    ).toEqual([]);
    expect(
      (
        await database.pool.query("SELECT id FROM runs WHERE task_id=$1", [
          input.taskId,
        ])
      ).rows,
    ).toEqual([]);
    const preview = await PREVIEW(
      new NextRequest(
        `http://localhost/api/runs/launch-options?taskId=${input.taskId}&flowId=${input.flowId}`,
      ),
    );
    const options = await preview.json();

    expect(preview.status).toBe(200);
    expect(options.launchability).toMatchObject({
      launchable: false,
      reason: "incompatible",
    });
    expect(options.enforcementRefusal).toBeNull();
    expect(JSON.stringify(options)).not.toContain(privateMarker);
  }
  const details = {
    reason: "flow_settings_enforcement_refused",
    nodeId: "implement",
    capabilityClass: "skills",
    capabilityAgent: "claude",
    declared: "strict",
    capability: "instructed",
  };
  const response = taskLaunchErrorResponse(
    new MaisterError("CONFIG", privateMarker, {
      details: { ...details, source: privateMarker },
      cause: new Error(privateMarker),
    }),
  );
  const refusal = await response.json();

  expect(refusal.details).toEqual(details);
  expect(JSON.stringify(refusal)).not.toContain(privateMarker);
  for (const nodeId of [
    `${privateMarker}\ncontrol`,
    `${privateMarker}/source`,
  ]) {
    const external = externalTaskLaunchErrorResponse(
      new MaisterError("EXECUTOR_UNAVAILABLE", privateMarker, {
        details: { ...details, nodeId },
      }),
    );
    const externalRefusal = await external.json();

    expect(external.status).toBe(422);
    expect(externalRefusal).toMatchObject({
      code: "CONFIG",
      details: { reason: "launch_technical_precondition" },
    });
    expect(JSON.stringify(externalRefusal)).not.toContain(privateMarker);
  }
});

async function editIsolationForTest(update: (tx: Pick<Db, "update">) => Promise<unknown>): Promise<void> {
  await database.db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config(${ISOLATION_WRITER_SETTING}, ${ISOLATION_WRITER_CAPABILITY}, true)`);
    await update(tx);
  });
}

it("refuses a V2 reservation after an isolation policy edit or clear changes the preview", async () => {
  const input = await body();
  const media = "application/vnd.maister.task-launch.v2+json";
  const query = `taskId=${input.taskId}&placement=anyEligible`;
  const preview = async () => {
    const response = await TASK_OPTIONS(new Request(`http://localhost/api/task-launch-intents/options?${query}`, {
      headers: { accept: media },
    }));
    expect(response.status).toBe(200);
    return (await response.json()).settingsToken as string;
  };
  const original = await preview();

  await editIsolationForTest((tx) => tx.update(projects).set({ isolationRevision: 1n, isolationPolicy: { network: "none" } })
    .where(eq(projects.id, fixture.projectId)));
  const edited = await preview();
  expect(edited).not.toBe(original);
  await editIsolationForTest((tx) => tx.update(projects).set({ isolationRevision: 2n, isolationPolicy: null })
    .where(eq(projects.id, fixture.projectId)));
  const cleared = await preview();
  expect(cleared).not.toBe(original);
  expect(cleared).not.toBe(edited);

  await editIsolationForTest((tx) => tx.update(platformAcpRunners).set({ isolationRevision: 1n, isolationPolicy: { toolIds: [] } })
    .where(eq(platformAcpRunners.id, fixture.runnerId)));
  const runnerEdited = await preview();
  expect(runnerEdited).not.toBe(cleared);
  await editIsolationForTest((tx) => tx.update(platformAcpRunners).set({ isolationRevision: 2n, isolationPolicy: null })
    .where(eq(platformAcpRunners.id, fixture.runnerId)));
  const runnerCleared = await preview();
  expect(runnerCleared).not.toBe(cleared);
  expect(runnerCleared).not.toBe(runnerEdited);

  await editIsolationForTest((tx) => tx.update(platformRuntimeSettings).set({ isolationRevision: 1n, isolationPolicy: { network: "none" } })
    .where(eq(platformRuntimeSettings.id, "singleton")));
  const platformEdited = await preview();
  expect(platformEdited).not.toBe(runnerCleared);
  await editIsolationForTest((tx) => tx.update(platformRuntimeSettings).set({ isolationRevision: 2n, isolationPolicy: null })
    .where(eq(platformRuntimeSettings.id, "singleton")));
  expect(await preview()).not.toBe(runnerCleared);

  const refused = await POST(new Request("http://localhost/api/task-launch-intents", {
    method: "POST",
    headers: { "Content-Type": media, Accept: media, Origin: "http://localhost", "Idempotency-Key": randomUUID() },
    body: JSON.stringify({ ...input, expectedSettingsToken: original, placement: { kind: "anyEligible" } }),
  }));
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ details: { reason: "launch_settings_changed" } });
  const legacyRefused = await POST(request(input));

  expect(legacyRefused.status).toBe(409);
  expect(await legacyRefused.json()).toMatchObject({ details: { reason: "launch_settings_changed" } });
  const { rows } = await database.pool.query("SELECT id FROM task_launch_requests WHERE task_id = $1", [input.taskId]);
  expect(rows).toEqual([]);
});

it("keeps optional local board preview and submission in sync across activation and drain", async () => {
  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", undefined);
  const endpoint = "http://localhost/api/runs/launch-options";
  const preview = async (taskId: string) => {
    const get = await PREVIEW(new NextRequest(`${endpoint}?taskId=${taskId}`));
    const post = await POST_PREVIEW(new NextRequest(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost" },
      body: JSON.stringify({ taskId }),
    }));

    expect(get.status, await get.clone().text()).toBe(200);
    expect(post.status, await post.clone().text()).toBe(200);
    const options = await get.json();

    expect(options.placementV2).toBeUndefined();
    expect((await post.json()).options).toMatchObject({
      settingsToken: options.settingsToken, isolation: options.isolation,
    });

    return options;
  };

  for (const mode of ["prepare", "active", "drain"] as const) {
    if (mode !== "prepare")
      await editIsolationForTest((tx) => tx.update(platformRuntimeSettings)
        .set({ isolationAdmissionState: mode }).where(eq(platformRuntimeSettings.id, "singleton")));
    const input = await body();
    const options = await preview(input.taskId);

    expect(options.settingsToken).toBe(input.expectedSettingsToken);
    expect(options.isolation.slots).toMatchObject([{ class: "legacy", eligible: true }]);
    const submitted = await POST(request({ ...input, expectedSettingsToken: options.settingsToken }));

    expect(submitted.status, await submitted.clone().text()).toBe(202);
    const [intent] = await database.db.select().from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.taskId, input.taskId));
    expect(intent.isolationCaptureVersion).toBe(mode === "prepare" ? null : 1);
  }

  const blocked = await body();
  await editIsolationForTest((tx) => tx.update(projects).set({
    isolationRevision: 1n, isolationPolicy: { required: true },
  }).where(eq(projects.id, fixture.projectId)));
  for (const mode of ["drain", "active"] as const) {
    await editIsolationForTest((tx) => tx.update(platformRuntimeSettings)
      .set({ isolationAdmissionState: mode }).where(eq(platformRuntimeSettings.id, "singleton")));
    const unavailable = await preview(blocked.taskId);

    expect(unavailable.isolation.slots).toMatchObject([{ class: "isolated", eligible: false }]);
    const refusal = await POST(request({ ...blocked, expectedSettingsToken: unavailable.settingsToken }));
    expect(refusal.status).toBe(409);
    expect(await refusal.json()).toMatchObject({ details: { reason: "launch_isolation_unavailable" } });
  }
  expect(await database.db.select().from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.taskId, blocked.taskId))).toEqual([]);
});

it("keeps both authorized direct Board choices through versioned placement and drops a revoked peer", async () => {
  const { db } = database;
  const [host] = await db.select().from(executionHosts).where(eq(executionHosts.id, fixtureHostId));
  const capabilities = await healthyDirectCapabilities(host);
  const peer = {
    id: randomUUID(), hostKey: `eh_${randomUUID().replaceAll("-", "")}`, displayName: "Second supervisor",
  };

  await db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.update(executionHosts).set({ capabilities }).where(eq(executionHosts.id, host.id));
    await tx.insert(executionHosts).values({
      ...peer, kind: "local_direct", transport: { kind: "local_direct", role: "secondary" },
      capabilities, readiness: "ready", lastBootId: randomUUID(), lastSeenAt: new Date(),
    });
  });
  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", host.hostKey);
  vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:1");
  const allowPeer = (projectIds: string[]) => vi.stubEnv("MAISTER_ADDITIONAL_EXECUTION_HOSTS", JSON.stringify([
    { hostKey: peer.hostKey, displayName: peer.displayName, url: "http://127.0.0.1:2", projectIds },
  ]));
  allowPeer([fixture.projectId]);
  const preview = async (taskId: string, selection = "") => {
    const response = await PREVIEW(new NextRequest(`http://localhost/api/runs/launch-options?taskId=${taskId}${selection}`));

    expect(response.status, await response.clone().text()).toBe(200);

    return response.json();
  };
  const both = [host, peer].map(({ id, displayName }) => ({ id, displayName }));

  for (const mode of ["prepare", "active", "drain"] as const) {
    if (mode !== "prepare")
      await editIsolationForTest((tx) => tx.update(platformRuntimeSettings)
        .set({ isolationAdmissionState: mode }).where(eq(platformRuntimeSettings.id, "singleton")));
    const input = await body();
    const initial = await preview(input.taskId);
    const selected = await preview(input.taskId, `&executionHostId=${peer.id}`);

    for (const options of [initial, selected])
      expect.soft(options.executionHostOptions, mode).toMatchObject({
        defaultExecutionHostId: host.id, hosts: expect.arrayContaining(both),
      });
    if (mode === "prepare") {
      expect(selected.executionHostSelection.effectiveExecutionHostId).toBe(peer.id);
      continue;
    }
    expect(selected.placementV2).toEqual({ kind: "pinned", executionHostId: peer.id });
    const submitted = await POST(new Request("http://localhost/api/task-launch-intents", {
      method: "POST", headers: {
        "Content-Type": TASK_LAUNCH_V2_MEDIA_TYPE, Accept: TASK_LAUNCH_V2_MEDIA_TYPE,
        Origin: "http://localhost", "Idempotency-Key": randomUUID(),
      },
      body: JSON.stringify({ ...input, expectedSettingsToken: selected.settingsToken, placement: selected.placementV2 }),
    }));

    expect(submitted.status, await submitted.clone().text()).toBe(202);
    expect(await submitted.json()).toMatchObject({ kind: "pendingSource", placement: selected.placementV2 });
  }
  const { taskId } = await body();
  const automatic = await preview(taskId, "&placement=anyEligible");

  expect(automatic.placementV2).toEqual({ kind: "anyEligible" });
  expect.soft(automatic.executionHostOptions?.hosts).toEqual(expect.arrayContaining(both));
  allowPeer([]);
  expect((await preview(taskId)).executionHostOptions?.hosts).toEqual([both[0]]);
});

it("projects required isolation as unavailable during drain on the board and V2 previews", async () => {
  const input = await body();
  await editIsolationForTest((tx) => tx.update(platformRuntimeSettings).set({ isolationAdmissionState: "active" })
    .where(eq(platformRuntimeSettings.id, "singleton")));
  await editIsolationForTest((tx) => tx.update(projects).set({
    isolationRevision: sql`${projects.isolationRevision} + 1`, isolationPolicy: { required: true, network: "none" },
  }).where(eq(projects.id, fixture.projectId)));
  await expect(previewTaskIsolation(database.db, {
    projectId: fixture.projectId,
    placement: null,
    slots: Array.from({ length: 65 }, (_, index) => ({ slotKey: `session${index}`, runner: null, workspace: "worktree" as const })),
  })).rejects.toMatchObject({ code: "CONFIG", details: { reason: "launch_request_invalid" } });
  const query = `taskId=${input.taskId}&placement=anyEligible`;
  const media = "application/vnd.maister.task-launch.v2+json";
  const options = () => TASK_OPTIONS(new Request(`http://localhost/api/task-launch-intents/options?${query}`, {
    headers: { accept: media },
  }));
  const withoutAuthority = await options();

  expect(withoutAuthority.status).toBe(200);
  expect(await withoutAuthority.json()).toMatchObject({ isolation: { slots: [{ class: "isolated", eligible: false }] } });
  await editIsolationForTest((tx) => tx.update(platformRuntimeSettings).set({ isolationAdmissionState: "drain" })
    .where(eq(platformRuntimeSettings.id, "singleton")));
  const board = await PREVIEW(new NextRequest(`http://localhost/api/runs/launch-options?${query}`));
  const api = await options();

  expect(board.status).toBe(200);
  expect(api.status).toBe(200);
  const boardPreview = await board.json();
  const apiPreview = await api.json();
  expect(boardPreview.settingsToken).toBe(apiPreview.settingsToken);
  expect(boardPreview.isolation).toEqual(apiPreview.isolation);
  expect(apiPreview.isolation).toEqual({ version: 1, slots: [{
    slotKey: "default", class: "isolated", eligible: false, limitingLayer: "project",
    reason: "launch_isolation_unavailable", action: null,
  }] });
  const denied = await POST(new Request("http://localhost/api/task-launch-intents", {
    method: "POST",
    headers: { "Content-Type": media, Accept: media, Origin: "http://localhost", "Idempotency-Key": randomUUID() },
    body: JSON.stringify({ ...input, expectedSettingsToken: apiPreview.settingsToken, placement: { kind: "anyEligible" } }),
  }));

  expect(denied.status).toBe(409);
  expect(await denied.json()).toMatchObject({ details: { reason: "launch_isolation_unavailable" } });
});

it("IT-ISO-02 and IT-ISO-04 promote the original agent decisions once and refuse stale or over-ceiling admission", async () => {
  const { db, pool } = database;
  const { projectId, runnerId } = fixture;
  const agentId = "offline:delivery";
  const installed = path.join(root, "offline");
  const source = path.join(installed, "maister-agents", "delivery.md");
  const installId = randomUUID();

  await mkdir(path.dirname(source), { recursive: true });
  await writeFile(source, "---\nname: Delivery\ndescription: Offline editor\nkind: code_delivery\nworkspace: worktree\nmode: session\ntriggers: [manual]\nrisk_tier: read_only\nplatform_mcp: false\n---\nEdit the assigned workspace.\n");
  await pool.query(
    "INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status) VALUES($1,'local','offline','v1','offline-revision','{}','digest',$2,'Installed','trusted')",
    [installId, installed],
  );
  await pool.query(
    "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES($1,$2,$3,'offline')",
    [randomUUID(), projectId, installId],
  );
  await pool.query(
    "INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path,enabled) VALUES($1,'offline','v1','authored','Delivery','Offline editor','worktree','session','[\"manual\"]','read_only',$2,true)",
    [agentId, source],
  );
  await pool.query("INSERT INTO agent_project_links(id,agent_id,project_id) VALUES($1,$2,$3)", [randomUUID(), agentId, projectId]);
  const [previousPlatform] = await db.select().from(platformRuntimeSettings)
    .where(eq(platformRuntimeSettings.id, "singleton"));
  await editIsolationForTest((tx) => tx.update(platformRuntimeSettings).set({
    isolationAdmissionState: "active",
    isolationRevision: sql`${platformRuntimeSettings.isolationRevision} + 1`,
    isolationPolicy: { toolIds: ["codex"], limits: { timeoutMs: 120_000 } },
  }).where(eq(platformRuntimeSettings.id, "singleton")));
  // The CLI-only Flow supports legacy placement. Require protection
  // explicitly to exercise refusal on this unqualified direct host.
  await editIsolationForTest((tx) => tx.update(projects).set({
    isolationRevision: 1n, isolationPolicy: { required: true, network: "none" },
  }).where(eq(projects.id, projectId)));
  const [host] = await db.select().from(executionHosts).where(eq(executionHosts.id, fixtureHostId));
  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", host.hostKey);
  vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:1");
  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "2");
  await db.update(executionHosts).set({ capabilities: await healthyDirectCapabilities(host) }).where(eq(executionHosts.id, fixtureHostId));
  setDefaultTransportForTests({
    ...fixtureTransport,
    resolveWorkspaceRevision: async (repositoryId, ref) => ({
      repositoryId, ref, commit: await git(fixture.repo, "rev-parse", "--verify", ref),
    }),
  });
  const actor = await interactiveTaskLaunchPrincipal();
  const reserve = async () => {
    const taskId = randomUUID();
    await db.insert(tasks).values({ id: taskId, projectId, number: ++seq, title: "Agent", prompt: "Edit offline" });
    const target = { taskId, agentId, runnerId, workspace: "worktree" } as const;
    const options = new URLSearchParams(target);
    const response = await TASK_OPTIONS(new Request(`http://localhost/api/task-launch-intents/options?${options}`, {
      headers: { Accept: `${TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE}, application/json` },
    }));

    expect(response.status).toBe(200);
    const preview = await response.json();

    expect(preview).toMatchObject({
      taskId,
      placementV2: { kind: "pinned", executionHostId: fixtureHostId },
      isolation: { slots: [expect.objectContaining({ class: "legacy", eligible: true })] },
      target: { kind: "agent", agentId, workspace: "worktree", runnerIds: [runnerId] },
    });
    const payload = { ...target, placement: preview.placementV2, expectedTaskRevision: preview.taskRevision, expectedSettingsToken: preview.settingsToken };
    const key = randomUUID();
    const submit = async () => {
      const response = await POST(new Request("http://localhost/api/task-launch-intents", {
        method: "POST",
        headers: { Accept: TASK_LAUNCH_V2_MEDIA_TYPE, "Content-Type": TASK_LAUNCH_V2_MEDIA_TYPE, Origin: "http://localhost", "Idempotency-Key": key },
        body: JSON.stringify(payload),
      }));

      expect(response.status).toBe(202);

      return response.json();
    };
    const receipt = await submit();
    const tracked = await TASK_OPTIONS(new Request(`http://localhost/api/task-launch-intents/options?${options}`, {
      headers: { Accept: `${TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE}, application/json` },
    }));

    expect(tracked.status).toBe(200);
    expect(await tracked.json()).toMatchObject({ activeVersionedLaunch: { receipt } });
    const read = async () => (await pool.query(
      `SELECT r.state, r.terminal_witness, r.isolation_capture_version AS reservation,
       r.request_witness->'isolation' AS witness, i.isolation_capture_version AS capture,
       i.settings_snapshot->'sessions'->0->'isolationDecision' AS decision,
       i.settings_snapshot->'isolationWorkspaceDecision' AS workspace,
       public.isolation_json_digest(i.settings_snapshot->'sessions'->0->'isolationDecision') AS digest
       FROM task_launch_requests r LEFT JOIN task_launch_intents i USING(id) WHERE r.id=$1`,
      [receipt.requestId],
    )).rows[0];
    const pending = await read();
    expect(pending).toMatchObject({ state: "pending_source", reservation: 1, witness: { version: 1, workspace: null } });
    expect(preview).not.toHaveProperty("isolationCapture");
    expect(preview).not.toHaveProperty("isolationWitness");
    return { pending, read, receipt, submit };
  };
  try {
    const incomplete = await body();
    const selection = { placement: { kind: "pinned", executionHostId: fixtureHostId } } as const;
    const unsupported = await taskLaunchV2Preview(db, incomplete.taskId, selection);
    await expect(acceptVersionedInteractiveTaskLaunch(db, actor, {
      ...incomplete, ...selection, expectedSettingsToken: unsupported.settingsToken,
    }, randomUUID())).rejects.toMatchObject({ details: { reason: "launch_isolation_unavailable" } });
    expect((await pool.query("SELECT id FROM task_launch_requests WHERE task_id=$1", [incomplete.taskId])).rowCount).toBe(0);
    await editIsolationForTest((tx) => tx.update(projects).set({
      isolationRevision: 2n, isolationPolicy: null,
    }).where(eq(projects.id, projectId)));
    const first = await reserve();
    await reconcilePendingTaskLaunchSources(db);
    const accepted = await first.read();
    expect(accepted).toMatchObject({
      state: "accepted", capture: 1, witness: first.pending.witness, workspace: null,
      decision: {
        version: 1, runnerId, required: false,
        policy: { network: "none", workspace: "worktree", toolIds: [], limits: { timeoutMs: 120_000 } },
      },
    });
    expect(accepted.witness.slots).toEqual([{
      slot: accepted.decision.slot, sourceRevisions: accepted.decision.sourceRevisions, decisionDigest: accepted.digest,
    }]);
    const stale = await reserve();
    const editor = await pool.connect();
    let promotion: Promise<unknown> | undefined;
    try {
      await editor.query("BEGIN");
      const [{ pid }] = (await editor.query("SELECT pg_backend_pid() AS pid")).rows;
      await editor.query(`UPDATE platform_acp_runners SET isolation_revision=isolation_revision+1,
        isolation_policy='{"network":"none"}' WHERE id=$1`, [runnerId]);
      promotion = reconcilePendingTaskLaunchSources(db);
      await expect.poll(async () => (await pool.query(
        "SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND query ILIKE '%platform_acp_runners%for share%'",
        [pid],
      )).rowCount, { timeout: 5000 }).toBe(1);
      await editor.query("COMMIT");
    } catch (error) {
      await editor.query("ROLLBACK");
      throw error;
    } finally {
      editor.release();
      await promotion;
    }
    expect(await stale.read()).toMatchObject({
      state: "held", terminal_witness: { reason: "launch_settings_changed" }, capture: null, witness: stale.pending.witness,
    });
    expect(await first.submit()).toEqual(first.receipt);
    expect(await stale.submit()).toEqual(stale.receipt);
    expect(await first.read()).toEqual(accepted);

    await db.update(projects).set({
      isolationRevision: sql`${projects.isolationRevision} + 1`,
      isolationPolicy: { toolIds: [], limits: { timeoutMs: 60_000 } },
    }).where(eq(projects.id, projectId));
    const tighter = await reserve();
    await reconcilePendingTaskLaunchSources(db);
    const narrowed = await tighter.read();
    expect(narrowed).toMatchObject({
      state: "accepted",
      capture: 1,
      witness: tighter.pending.witness,
      decision: {
        version: 1, runnerId, required: false,
        policy: { network: "none", workspace: "worktree", toolIds: [], limits: { timeoutMs: 60_000 } },
      },
    });
    expect(narrowed.decision.policyDigest).not.toBe(accepted.decision.policyDigest);
    expect(await first.read()).toEqual(accepted);

    const taskId = randomUUID();
    const query = new URLSearchParams({ taskId, agentId, runnerId, workspace: "worktree" });
    const agentOptions = () => TASK_OPTIONS(new Request(`http://localhost/api/task-launch-intents/options?${query}`, {
      headers: { Accept: `${TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE}, application/json` },
    }));

    await db.insert(tasks).values({ id: taskId, projectId, number: ++seq, title: "Protected agent", prompt: "Edit offline" });
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", undefined);
    try {
      const unplaced = await agentOptions();

      expect(unplaced.status).toBe(409);
      expect(await unplaced.json()).toMatchObject({ details: { reason: "host_ineligible" } });
    } finally {
      vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", host.hostKey);
    }
    const target = { taskId, agentId, runnerId, workspace: "worktree", ...selection } as const;
    const beforeCeiling = await taskLaunchV2Preview(db, taskId, target);
    const effects = async () => (await db.execute(sql`SELECT
      (SELECT count(*) FROM task_launch_requests) AS requests,
      (SELECT count(*) FROM task_launch_intents) AS intents,
      (SELECT count(*) FROM execution_host_slot_reservations) AS slots,
      (SELECT count(*) FROM runs) AS runs,
      (SELECT count(*) FROM execution_assignments) AS assignments,
      (SELECT count(*) FROM workspaces) AS workspaces,
      (SELECT count(*) FROM execution_commands) AS commands`)).rows;
    const beforeRefusal = await effects();
    await db.update(projects).set({
      isolationRevision: sql`${projects.isolationRevision} + 1`,
      isolationPolicy: { required: true, workspace: "repo_read" },
    }).where(eq(projects.id, projectId));
    const ceiling = {
      code: "PRECONDITION",
      details: {
        reason: "launch_isolation_access_exceeds_ceiling",
        field: "workspace",
        limitingLayer: "project",
      },
    };
    await expect(taskLaunchV2Preview(db, taskId, target)).rejects.toMatchObject(ceiling);
    await expect(acceptVersionedInteractiveTaskLaunch(db, actor, {
      ...target,
      expectedTaskRevision: beforeCeiling.taskRevision,
      expectedSettingsToken: beforeCeiling.settingsToken,
    }, randomUUID())).rejects.toMatchObject(ceiling);
    expect(await effects()).toEqual(beforeRefusal);

    await db.update(projects).set({
      isolationRevision: sql`${projects.isolationRevision} + 1`,
      isolationPolicy: { required: true, network: "none" },
    }).where(eq(projects.id, projectId));
    const active = await agentOptions();

    expect(active.status).toBe(200);
    const activePreview = await active.json();

    expect(activePreview).toMatchObject({ placementV2: selection.placement, target: { agentId, workspace: "worktree" } });
    await db.update(platformRuntimeSettings).set({ isolationAdmissionState: "drain" }).where(eq(platformRuntimeSettings.id, "singleton"));
    const drained = await agentOptions();

    expect(drained.status).toBe(200);
    const drainedPreview = await drained.json();

    expect(drainedPreview).toMatchObject({ isolation: { slots: [expect.objectContaining({
      class: "isolated", eligible: false, reason: "launch_isolation_unavailable",
    })] } });
    expect(drainedPreview.settingsToken).not.toBe(activePreview.settingsToken);
    const denied = await POST(new Request("http://localhost/api/task-launch-intents", {
      method: "POST",
      headers: { Accept: TASK_LAUNCH_V2_MEDIA_TYPE, "Content-Type": TASK_LAUNCH_V2_MEDIA_TYPE, Origin: "http://localhost", "Idempotency-Key": randomUUID() },
      body: JSON.stringify({
        taskId, agentId, runnerId, workspace: "worktree", placement: activePreview.placementV2,
        expectedTaskRevision: activePreview.taskRevision, expectedSettingsToken: activePreview.settingsToken,
      }),
    }));

    expect(denied.status).toBe(409);
    expect(await denied.json()).toMatchObject({ details: { reason: "launch_settings_changed" } });
    expect((await pool.query("SELECT id FROM task_launch_requests WHERE task_id=$1", [taskId])).rowCount).toBe(0);
  } finally {
    setDefaultTransportForTests(fixtureTransport);
    await editIsolationForTest((tx) => tx.update(platformRuntimeSettings).set({
      isolationRevision: sql`${platformRuntimeSettings.isolationRevision} + 1`,
      isolationPolicy: previousPlatform.isolationPolicy,
    }).where(eq(platformRuntimeSettings.id, "singleton")));
  }
});

async function expectProtectedTokenRefusal(projectId: string, taskId: string, executionHostId: string) {
  const { secret } = await issueToken({
    projectId, name: "Protected Flow preview", scopes: ["runs:launch", "runs:read"],
  }, database.db);
  const endpoint = "http://localhost/api/v1/ext/task-launch-intents";
  const query = new URLSearchParams({ taskId, placement: "pinned", executionHostId });
  const headers = { Authorization: `Bearer ${secret}`, Accept: TASK_LAUNCH_V2_MEDIA_TYPE };
  const options = await TOKEN_OPTIONS(new Request(`${endpoint}/options?${query}`, { headers }));

  expect(options.status, await options.clone().text()).toBe(200);
  const preview = await options.json();
  const denied = await TOKEN_LAUNCH(new Request(endpoint, {
    method: "POST",
    headers: { ...headers, "Content-Type": TASK_LAUNCH_V2_MEDIA_TYPE, "Idempotency-Key": randomUUID() },
    body: JSON.stringify({
      taskId, placement: preview.placement,
      expectedSettingsToken: preview.settingsToken, expectedTaskRevision: preview.taskRevision,
    }),
  }));

  expect(denied.status).toBe(409);
  expect(await denied.json()).toMatchObject({ details: { reason: "launch_isolation_unavailable" } });
  const refusedSlots = [{
    class: "isolated", eligible: false, reason: "launch_isolation_unavailable", action: null,
  }];
  expect(preview.isolation.slots).toMatchObject(refusedSlots);
  const legacy = await TOKEN_OPTIONS(new Request(`${endpoint}/options?taskId=${taskId}`, {
    headers: { Authorization: headers.Authorization },
  }));

  expect(legacy.status).toBe(200);
  expect((await legacy.json()).isolation.slots).toMatchObject(refusedSlots);
  expect((await database.pool.query("SELECT id FROM task_launch_requests WHERE task_id=$1", [taskId])).rows).toEqual([]);
}

it("T16 freezes an offline Flow slot through board preview and source promotion", async () => {
  const { db, pool } = database;
  const repo = await initRepo(path.join(root, "offline-flow-project"));
  const { id: projectId } = await seedProjectRow(db, { repoPath: repo });
  const runnerId = randomUUID();
  await db
    .insert(platformAcpRunners)
    .values(testPlatformRunnerRow(runnerId, "codex"));
  const installed = path.join(root, "offline-repair-flow");
  const asset = path.join(installed, "README.md");
  const manifest = parseExecutableStoredFlowManifest(
    {
      schemaVersion: 1,
      name: "Offline repair",
      compat: { engine_min: "3.18.0" },
      sessions: {
        default: {
          runner: { capability_agent: "codex", permission_policy: "default" },
        },
      },
      ambient_memory_enabled: false,
      nodes: [
        {
          id: "repair",
          type: "ai_coding",
          session: "default",
          action: { prompt: "Repair the assigned checkout" },
          settings: { workspaceAccess: "write", mcps: [] },
          output: {
            produces: [
              {
                id: "offline-edit",
                kind: "generic_file",
                path: "offline-edit.txt",
              },
            ],
            repair: { enabled: true },
          },
          transitions: { success: "done" },
        },
      ],
    },
    {
      code: "CONFIG",
      surface: "launch-service",
      manifestLabel: "offline test fixture",
    },
  );

  await mkdir(installed);
  await writeFile(asset, "Reviewed offline flow\n");
  const install = async (
    manifest: ReturnType<typeof parseExecutableStoredFlowManifest>,
  ) => {
    const flowId = randomUUID();
    const revisionId = randomUUID();

    await db.insert(flowRevisions).values({
      id: revisionId,
      flowRefId: flowId,
      source: "local",
      versionLabel: "v1",
      resolvedRevision: "1".repeat(40),
      manifestDigest: manifestDigest(manifest),
      manifest,
      schemaVersion: 1,
      installedPath: installed,
      packageStatus: "Installed",
      execTrust: "trusted",
      setupStatus: "not_required",
    });
    await db.insert(flows).values({
      id: flowId,
      projectId,
      flowRefId: flowId,
      source: "local",
      version: "v1",
      manifest,
      schemaVersion: 1,
      installedPath: installed,
      enabledRevisionId: revisionId,
      enablementState: "Enabled",
      trustStatus: "trusted",
    });

    return { flowId, revisionId };
  };
  const { flowId, revisionId } = await install(manifest);
  const { flowId: commandFlowId } = await install({
    ...manifest,
    nodes: [
      { ...manifest.nodes[0], transitions: { success: "command" } },
      {
        id: "command",
        type: "cli",
        action: { command: "true" },
        transitions: { success: "done" },
      },
    ],
  });
  await db
    .update(platformRuntimeSettings)
    .set({ isolationAdmissionState: "active" })
    .where(eq(platformRuntimeSettings.id, "singleton"));
  await db
    .update(projects)
    .set({
      isolationRevision: sql`${projects.isolationRevision} + 1`,
      isolationPolicy: {
        required: true,
        network: "none",
        workspace: "worktree",
      },
    })
    .where(eq(projects.id, projectId));
  const [host] = await db
    .select()
    .from(executionHosts)
    .where(eq(executionHosts.id, fixtureHostId));
  if (!host.lastBootId) throw new Error("Missing direct host fixture boot ID");
  const storeId = randomUUID();
  const observedAt = new Date().toISOString();
  const env = {
    MAISTER_SELECTED_EXECUTION_HOST_KEY:
      process.env.MAISTER_SELECTED_EXECUTION_HOST_KEY,
    MAISTER_SUPERVISOR_URL: process.env.MAISTER_SUPERVISOR_URL,
    MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS:
      process.env.MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS,
  };
  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", host.hostKey);
  vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:1");
  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "2");
  await db
    .update(executionHosts)
    .set({
      capabilities: {
        ...(await healthyDirectCapabilities(host, runnerId)),
        workspaceOutputVerification: 1,
        capabilityEvidence: {
          evidenceVersion: 1,
          sourceMode: "direct",
          storeId,
          bootId: host.lastBootId,
          observedAt,
        },
        isolation: {
          version: 1,
          hostKey: host.hostKey,
          storeId,
          bootId: host.lastBootId,
          build: "offline-flow-admission-fixture",
          os: "darwin",
          osVersion: "26.6.2",
          arch: "arm64",
          driver: "darwin_seatbelt",
          driverVersion: "1",
          profiles: [
            {
              workloadClass: "acp_session",
              workspace: "worktree",
              network: "none",
              hardLimits: [],
            },
          ],
        },
      },
    })
    .where(eq(executionHosts.id, fixtureHostId));
  const resolveWorkspaceRevision = vi.fn<
    NonNullable<FakeTransport["resolveWorkspaceRevision"]>
  >(async (repositoryId, ref) => ({
    repositoryId,
    ref,
    commit: await git(repo, "rev-parse", "--verify", ref),
  }));
  setDefaultTransportForTests({
    ...fixtureTransport,
    resolveWorkspaceRevision,
  });
  const base = "http://localhost/api/task-launch-intents";
  const placement = { kind: "pinned", executionHostId: fixtureHostId } as const;
  const previewRequest = async (
    selectedFlow: string,
    policy: TaskLaunchPlacementPolicy = placement,
    saved?: { flowId: string | null; targetRevision: number },
  ) => {
    const taskId = randomUUID();
    await db.insert(tasks).values({
      id: taskId,
      projectId,
      number: ++seq,
      title: "Protected Flow",
      prompt: "Repair offline",
      flowId: saved ? saved.flowId : selectedFlow,
      ...(saved ? { targetRevision: saved.targetRevision, targetSource: "explicit" as const } : {}),
      runnerId,
    });
    const query = new URLSearchParams({ taskId, placement: policy.kind });
    if (saved) query.set("flowId", selectedFlow);
    if (policy.kind === "pinned")
      query.set("executionHostId", policy.executionHostId);
    const options = await TASK_OPTIONS(
      new Request(`${base}/options?${query}`, {
        headers: { Accept: TASK_LAUNCH_V2_MEDIA_TYPE },
      }),
    );
    const preview = await options.json();
    expect(options.status, JSON.stringify(preview)).toBe(200);
    const requestKey = randomUUID();
    const submit = () =>
      POST(
        new Request(base, {
          method: "POST",
          headers: {
            Accept: TASK_LAUNCH_V2_MEDIA_TYPE,
            "Content-Type": TASK_LAUNCH_V2_MEDIA_TYPE,
            Origin: "http://localhost",
            "Idempotency-Key": requestKey,
          },
          body: JSON.stringify({
            taskId,
            placement: policy,
            ...(saved ? { flowId: selectedFlow } : {}),
            expectedTaskRevision: preview.taskRevision,
            expectedSettingsToken: preview.settingsToken,
          }),
        }),
      );

    return { taskId, preview, submit };
  };
  const pendingRequestId = async (post: Response): Promise<string> => {
    const receiptBody: unknown = await post.json();
    expect(post.status, JSON.stringify(receiptBody)).toBe(202);
    const receipt = taskLaunchV2ReceiptSchema.parse(receiptBody);

    if (receipt.kind !== "pendingSource")
      throw new Error("Missing pending Flow launch receipt");
    return receipt.requestId;
  };
  const reserve = async () => {
    const { taskId, preview, submit } = await previewRequest(flowId);
    expect(preview, JSON.stringify(preview)).toMatchObject({
      placement,
      isolation: {
        slots: [{ slotKey: "default", class: "isolated", eligible: true }],
      },
    });
    const board = await PREVIEW(
      new NextRequest(
        `http://localhost/api/runs/launch-options?taskId=${taskId}`,
      ),
    );
    const boardPreview = await board.json();
    expect(board.status, JSON.stringify(boardPreview)).toBe(200);
    expect(boardPreview).toMatchObject({
      placementV2: placement,
      settingsToken: preview.settingsToken,
      isolation: preview.isolation,
    });
    return pendingRequestId(await submit());
  };
  const read = async (requestId: string) =>
    (
      await pool.query(
        `
    SELECT r.state, r.isolation_capture_version AS reservation, r.terminal_witness, r.source_witness,
           r.request_witness->'isolation' AS witness, i.settings_snapshot AS settings,
           i.isolation_capture_version AS capture,
           public.isolation_json_digest(i.settings_snapshot->'sessions'->0->'isolationDecision') AS digest
    FROM task_launch_requests r LEFT JOIN task_launch_intents i USING (id) WHERE r.id=$1
  `,
        [requestId],
      )
    ).rows[0];

  try {
    // A qualified host remains visible during drain, but cannot take new work.
    await editIsolationForTest((tx) => tx.update(platformRuntimeSettings)
      .set({ isolationAdmissionState: "drain" })
      .where(eq(platformRuntimeSettings.id, "singleton")));
    const draining = await previewRequest(flowId);

    expect(draining.preview.isolation.slots).toMatchObject([{
      class: "isolated", eligible: false, reason: "launch_isolation_unavailable",
    }]);
    const drainedSubmission = await draining.submit();

    expect(drainedSubmission.status).toBe(409);
    expect(await drainedSubmission.json()).toMatchObject({
      details: { reason: "launch_isolation_unavailable" },
    });
    await editIsolationForTest((tx) => tx.update(platformRuntimeSettings)
      .set({ isolationAdmissionState: "active" })
      .where(eq(platformRuntimeSettings.id, "singleton")));

    const qualified = await previewRequest(flowId);
    expect(qualified.preview.isolation.slots).toMatchObject([{ class: "isolated", eligible: true }]);
    await expectProtectedTokenRefusal(projectId, qualified.taskId, fixtureHostId);
    const unsupported = await previewRequest(commandFlowId);
    expect(unsupported.preview).toMatchObject({
      isolation: { slots: [{ eligible: false }] },
    });
    const blocked = await unsupported.submit();
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({
      details: { reason: "launch_isolation_unavailable" },
    });
    expect(
      (
        await pool.query(
          "SELECT id FROM task_launch_requests WHERE task_id=$1",
          [unsupported.taskId],
        )
      ).rows,
    ).toEqual([]);

    const stale = await reserve();
    await writeFile(asset, "Changed after preview and reservation\n");
    await reconcilePendingTaskLaunchSources(db);
    expect(await read(stale)).toMatchObject({
      state: "held",
      reservation: 1,
      capture: null,
      terminal_witness: { reason: "launch_settings_changed" },
    });
    expect(resolveWorkspaceRevision).not.toHaveBeenCalled();
    const current = await reserve();
    const pending = await read(current);
    expect(pending).toMatchObject({
      state: "pending_source",
      reservation: 1,
      capture: null,
      witness: { version: 1, workspace: null },
    });
    await reconcilePendingTaskLaunchSources(db);
    expect(resolveWorkspaceRevision).toHaveBeenCalled();
    const accepted = await read(current);
    expect(accepted).toMatchObject({
      state: "accepted",
      capture: 1,
      witness: pending.witness,
      settings: {
        kind: "flow",
        version: 2,
        flowRevisionId: revisionId,
        isolationWorkspaceDecision: null,
        sessions: [
          {
            sessionName: "default",
            runnerId,
            isolationDecision: {
              required: true,
              policy: { workspace: "worktree", network: "none" },
            },
          },
        ],
      },
    });
    expect(accepted.witness.slots).toEqual([
      {
        slot: "default",
        sourceRevisions:
          accepted.settings.sessions[0].isolationDecision.sourceRevisions,
        decisionDigest: accepted.digest,
      },
    ]);

    const automatic = { kind: "anyEligible" } as const;
    await db
      .update(projects)
      .set({ repoUrl: "https://example.test/offline/fixture.git" })
      .where(eq(projects.id, projectId));
    const outbound = await seedReadyProjectSupervisor(db, {
      projectId,
      adminId: fixture.userId,
      runnerId,
      slots: 1,
    });
    expect(await launchSourceHostIds(db, projectId, automatic)).toEqual([
      outbound.hostId,
      fixtureHostId,
    ]);
    expect(
      await readLaunchSourceHost(db, projectId, outbound.hostId),
    ).toMatchObject({
      hostId: outbound.hostId,
      binding: { grantRevision: "1", generation: "1" },
    });
    const auto = await previewRequest(flowId, automatic);
    expect(auto.preview).toMatchObject({
      placement: automatic,
      isolation: {
        slots: [{ slotKey: "default", class: "isolated", eligible: true }],
      },
    });
    const autoId = await pendingRequestId(await auto.submit());
    const sourceTransport = vi.spyOn(transports, "transportForSelectedHostId");
    try {
      await reconcilePendingTaskLaunchSources(db);
      expect(await read(autoId)).toMatchObject({
        state: "accepted",
        capture: 1,
        source_witness: { hostId: fixtureHostId, binding: null },
      });
      expect(sourceTransport.mock.calls.map(([, id]) => id)).toEqual([
        fixtureHostId,
      ]);

      const unqualified = await previewRequest(flowId, automatic);
      const heldId = await pendingRequestId(await unqualified.submit());
      await db
        .update(executionHosts)
        .set({
          capabilities: sql`${executionHosts.capabilities} - 'isolation'`,
        })
        .where(eq(executionHosts.id, fixtureHostId));
      sourceTransport.mockClear();
      await reconcilePendingTaskLaunchSources(db);
      expect(await read(heldId)).toMatchObject({
        state: "held",
        capture: null,
        source_witness: null,
        terminal_witness: { reason: "launch_isolation_unavailable" },
      });
      expect(sourceTransport).not.toHaveBeenCalled();
    } finally {
      sourceTransport.mockRestore();
    }

    // A Flow name is a logical admission key even when the host cannot run a protected ACP process.
    const named = await install(parseExecutableStoredFlowManifest(
      {
        ...manifest,
        sessions: { _review: manifest.sessions!.default },
        nodes: [{ ...manifest.nodes[0], session: "_review" }],
      },
      { code: "CONFIG", surface: "launch-service", manifestLabel: "named Flow fixture" },
    ));
    await db
      .update(projects)
      .set({ isolationRevision: sql`${projects.isolationRevision} + 1`, isolationPolicy: null })
      .where(eq(projects.id, projectId));
    await editIsolationForTest((tx) => tx.update(platformRuntimeSettings)
      .set({ isolationAdmissionState: "drain" })
      .where(eq(platformRuntimeSettings.id, "singleton")));
    const namedSelection = await previewRequest(named.flowId);
    expect(namedSelection.preview.isolation.slots).toMatchObject([
      { slotKey: "_review", class: "legacy", eligible: true },
    ]);
    const namedId = await pendingRequestId(await namedSelection.submit());
    expect(await pendingRequestId(await namedSelection.submit())).toBe(namedId);
    await reconcilePendingTaskLaunchSources(db);
    const namedLaunch = await read(namedId);
    expect(namedLaunch, JSON.stringify(namedLaunch.terminal_witness)).toMatchObject({
      state: "accepted",
      witness: { slots: [{ slot: "_review" }] },
      settings: {
        sessions: [{
          sessionName: "_review",
          isolationDecision: { slot: "_review", required: false },
        }],
      },
    });

    // A one-shot Flow keeps the explicit unassignment. Replacing a saved
    // Flow advances its target revision when the verified source is promoted.
    for (const savedFlowId of [null, commandFlowId]) {
      const selected = await previewRequest(named.flowId, placement, {
        flowId: savedFlowId, targetRevision: 3,
      });
      const id = await pendingRequestId(await selected.submit());
      const targetRevision = savedFlowId === null ? 3 : 4;
      const readWitness = async () => (await pool.query(
        `SELECT r.execution_witness AS request, i.execution_witness AS intent,
                t.flow_id AS flow, t.target_revision AS revision
         FROM task_launch_requests r JOIN tasks t ON t.id = r.task_id
         LEFT JOIN task_launch_intents i ON i.id = r.id WHERE r.id = $1`, [id],
      )).rows[0];
      const pending = await readWitness();
      expect(pending).toMatchObject({
        request: { role: "primary", targetKind: "flow", flowId: named.flowId, targetRevision },
        intent: null, flow: savedFlowId, revision: 3,
      });
      await reconcilePendingTaskLaunchSources(db);
      expect(await readWitness()).toEqual({
        request: pending.request, intent: pending.request,
        flow: savedFlowId === null ? null : named.flowId, revision: targetRevision,
      });
    }
  } finally {
    setDefaultTransportForTests(fixtureTransport);
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    await db
      .update(executionHosts)
      .set({ capabilities: host.capabilities })
      .where(eq(executionHosts.id, fixtureHostId));
  }
});
