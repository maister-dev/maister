import type { Db } from "@/lib/execution-host/db";
import type { ProjectionWorker } from "@/lib/execution-host/events/projection-worker";
import type { RealSupervisor } from "@/test-support/real-supervisor";
import type { SupervisorFaultProxy } from "@/test-support/supervisor-fault-proxy";

import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { and, eq, isNull, sql } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { issueUserAccessToken, issueToken } from "@/lib/tokens/issue";
import * as schema from "@/lib/db/schema";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { canonicalProjectors } from "@/lib/execution-host/events/projection-runtime";
import { startProjectionWorker } from "@/lib/execution-host/events/projection-worker";
import { stopRuntimeEventConsumers } from "@/lib/execution-host/events/consumer";
import { resetRegistrarStateForTests } from "@/lib/execution-host/registrar";
import { resetResolverForTests } from "@/lib/execution-host/resolver";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import {
  startRealSupervisor,
  useRealSupervisorUrl,
} from "@/test-support/real-supervisor";
import { readAcrossWriters } from "@/test-support/fault-barriers";
import { expectExternalPostResponse } from "@/test-support/web-api-contract";
import { startSupervisorFaultProxy } from "@/test-support/supervisor-fault-proxy";

const execFileAsync = promisify(execFile);
const USER_ID = "ext-scratch-user";
const PRE_HOLD = "before the steer";

vi.mock("@/lib/db/client", () => ({
  getDb: () => db,
  closeDb: async () => {},
}));
let runnerId: string;
let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase<typeof schema>;
let supervisor: RealSupervisor;
let proxy: SupervisorFaultProxy;
let worker: ProjectionWorker;
let restoreUrl: () => void = () => {};
let projectId: string;
let logDir: string;
let adapterLog: string;
const savedEnv: Record<string, string | undefined> = {};

function fixtureArgs(extra: string[]): string[] {
  return [
    "--hang",
    "--lines",
    "0",
    "--supports-resume",
    "--controlled-prompt",
    "--controlled-exit",
    "--pre-hold-text",
    PRE_HOLD,
    "--invocation-log",
    adapterLog,
    ...extra,
  ];
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args]);

  return stdout;
}

beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", randomUUID());
  testDatabase = await startMainPostgresTestDb({
    databaseName: "ext_scratch",
  });
  await declareCurrentTestDatabaseWriter(testDatabase);
  db = testDatabase.db;
  logDir = await mkdtemp(join(tmpdir(), "ext-scratch-"));
  adapterLog = join(logDir, "adapter-invocations.ndjson");
  supervisor = await startRealSupervisor({
    // Host refreshes must advertise the same file runner throughout all four turns.
    env: { MAISTER_STRUCTURED_ASK_FILE_RUNNERS: "claude:claude-sonnet-4-6" },
    fixtureArgs: fixtureArgs(["--steering", "--steer-echo"]),
  });
  proxy = await startSupervisorFaultProxy(supervisor.url);
  restoreUrl = useRealSupervisorUrl(proxy.url);
  resetRegistrarStateForTests();
  resetResolverForTests();
  worker = startProjectionWorker({
    db: db as unknown as Db,
    projectors: canonicalProjectors,
  });

  for (const key of [
    "DB_URL",
    "MAISTER_RUNTIME_ROOT",
    "MAISTER_WORKTREES_ROOT",
    "MAISTER_MAX_CONCURRENT_RUNS",
  ])
    savedEnv[key] = process.env[key];
  process.env.DB_URL = testDatabase.container.getConnectionUri();
  process.env.MAISTER_MAX_CONCURRENT_RUNS = "64";
  process.env.MAISTER_RUNTIME_ROOT = join(supervisor.runtimeRoot, "runtime");
  process.env.MAISTER_WORKTREES_ROOT = join(
    supervisor.runtimeRoot,
    "worktrees",
  );

  const repo = await mkdtemp(join(supervisor.runtimeRoot, "repo-"));

  runnerId = randomUUID();

  await execFileAsync("git", ["init", "-q", "-b", "main", repo]);
  await git(repo, "config", "user.email", "t@t.local");
  await git(repo, "config", "user.name", "T");
  await git(repo, "config", "commit.gpgsign", "false");
  await writeFile(join(repo, "base.txt"), "base\n");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-q", "-m", "base");

  projectId = randomUUID();
  await db.insert(schema.users).values({
    id: USER_ID,
    email: `${USER_ID}@maister.local`,
    role: "member",
    accountStatus: "active",
  });
  await db
    .insert(schema.platformAcpRunners)
    .values(
      testPlatformRunnerRow(
        runnerId,
        "claude",
      ) as typeof schema.platformAcpRunners.$inferInsert,
    );
  await db.insert(schema.platformRuntimeSettings).values({
    id: "singleton",
    defaultRunnerId: runnerId,
  });
  await db.insert(schema.projects).values({
    id: projectId,
    slug: `scratch-${projectId.slice(0, 8)}`,
    name: "Scratch steering",
    repoPath: repo,
    taskKey: "SST",
  });
  await db.insert(schema.users).values({
    id: "peer",
    email: "peer@test.local",
    role: "member",
    accountStatus: "active",
  });
  await db.insert(schema.projectMembers).values(
    [USER_ID, "peer"].map((userId) => ({
      projectId,
      userId,
      role: "owner" as const,
    })),
  );
}, 240_000);

afterAll(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.unstubAllEnvs();
  await stopRuntimeEventConsumers();
  restoreUrl();
  await proxy?.close();
  await worker?.stop();
  await supervisor?.kill();
  await testDatabase?.stop();
  await rm(logDir, { recursive: true, force: true });
});

type Invocation = {
  pid: number;
  sessionId: string;
  method: string;
  requestSha256?: string;
  stagedImageSha256?: string;
  outcome?: string;
};

async function invocations(): Promise<Invocation[]> {
  try {
    return (await readFile(adapterLog, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Invocation);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function acpSessionOf(runId: string): Promise<string> {
  let acpSessionId: string | null = null;

  await expect
    .poll(
      async () => {
        const [session] = await db
          .select({ acpSessionId: schema.runSessions.acpSessionId })
          .from(schema.runSessions)
          .where(eq(schema.runSessions.runId, runId));

        acpSessionId = session?.acpSessionId ?? null;

        return acpSessionId;
      },
      { timeout: 30_000, interval: 25 },
    )
    .not.toBeNull();

  return acpSessionId as unknown as string;
}

async function adapterCalls(runId: string, method: string) {
  const acpSessionId = await acpSessionOf(runId);

  return (await invocations()).filter(
    (row) => row.method === method && row.sessionId === acpSessionId,
  );
}

// SIGUSR1 to the adapter holding the run's `n`-th prompt ends that turn.
async function releasePrompt(runId: string, n: number): Promise<void> {
  let prompts: Invocation[] = [];

  await expect
    .poll(
      async () => {
        prompts = await adapterCalls(runId, "session/prompt");

        return prompts.length;
      },
      { timeout: 45_000, interval: 25 },
    )
    .toBeGreaterThanOrEqual(n);
  process.kill(prompts[n - 1].pid, "SIGUSR1");
}

async function dialogStatus(runId: string): Promise<string> {
  const [row] = await db
    .select({ dialogStatus: schema.scratchRuns.dialogStatus })
    .from(schema.scratchRuns)
    .where(eq(schema.scratchRuns.runId, runId));

  return row.dialogStatus;
}

async function awaitDialog(runId: string, status: string): Promise<void> {
  await expect
    .poll(() => dialogStatus(runId), { timeout: 45_000, interval: 50 })
    .toBe(status);
}

const slugOf = () => "scratch-" + projectId.slice(0, 8);
const context = (runId = "") => ({
  params: Promise.resolve({ slug: slugOf(), runId }),
});
const request = (
  secret: string,
  path = "",
  body?: unknown,
  key = randomUUID() as string,
) =>
  new NextRequest(
    "http://localhost/api/v1/ext/projects/" + slugOf() + "/scratch-runs" + path,
    {
      method: body ? "POST" : "GET",
      headers: {
        authorization: "Bearer " + secret,
        ...(body
          ? { "Content-Type": "application/json", "Idempotency-Key": key }
          : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    },
  );
const personal = async (ownerUserId = USER_ID) =>
  (
    await issueUserAccessToken(
      {
        ownerUserId,
        name: randomUUID(),
        scopes: ["scratch:read", "scratch:start"],
      },
      db,
    )
  ).secret;

async function start(
  secret: string,
  key: string,
  message = "Ask once",
  extra: Record<string, unknown> = {},
) {
  const { POST } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/route");

  return POST(
    request(secret, "", { runnerId, message, ...extra }, key),
    context(),
  );
}

it("IT-EXPW-01 launches with a personal token alone and recovers the allocated Run independently of a lost response", async () => {
  const { GET: options } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/options/route");
  const { GET: list } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/route");
  const { GET: get } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/[runId]/route");
  const token = await personal(),
    other = await personal(),
    peer = await personal("peer");
  const key = randomUUID();
  const service = await issueToken(
    { name: "service", projectId, scopes: ["*"] },
    db,
  );

  expect(
    (await options(request(service.secret, "/options"), context())).status,
  ).toBe(403);
  expect(
    await (await options(request(token, "/options"), context())).json(),
  ).toMatchObject({ runnerIds: [runnerId], allowedActions: ["start"] });
  for (const extra of [
    { localPackageId: randomUUID() },
    { launchKey: randomUUID() },
    { visibility: "project" },
    { inputIds: ["invalid"] },
  ]) {
    expect((await start(token, key, "Ask once", extra)).status).toBe(422);
  }
  const first = await start(token, key);

  expect(first.status, await first.clone().text()).toBe(202);
  const receipt = await first.json();
  const runId = receipt.nativeId;

  expect(receipt).toMatchObject({
    nativeKind: "scratch_run",
    status: "accepted",
  });
  expect(await (await start(token, key)).json()).toEqual(receipt);
  expect((await start(token, key, "Other prompt")).status).toBe(409);
  const otherRun = (await (await start(other, key)).json()).nativeId;

  expect(otherRun).toBeTruthy();
  expect(otherRun).not.toBe(runId);
  expect(
    (
      await testDatabase.pool.query(
        "SELECT launch_key,visibility FROM scratch_runs",
      )
    ).rows,
  ).toEqual(Array(2).fill({ launch_key: null, visibility: "private" }));
  expect(
    (
      await testDatabase.pool.query(
        "SELECT id FROM project_tokens WHERE origin_kind='product_scratch'",
      )
    ).rowCount,
  ).toBe(0);
  expect((await get(request(peer, "/" + runId), context(runId))).status).toBe(
    404,
  );
  expect(await (await list(request(peer), context())).json()).toEqual({
    items: [],
  });
  expect(
    await (await get(request(token, "/" + runId), context(runId))).json(),
  ).toMatchObject({ runId, visibility: "private" });
  for (const id of [runId, otherRun]) {
    await releasePrompt(id, 1);
    await awaitDialog(id, "WaitingForUser");
  }
  const read = () => get(request(token, "/" + runId), context(runId));
  const projectWrite = sql`UPDATE projects SET name=name WHERE id=${projectId}`;
  const recovered = await readAcrossWriters(
    db,
    "IT-EXPW-01 recovery",
    [projectWrite],
    read,
  );

  expect(recovered.status).toBe(200);
  expect(await recovered.json()).toMatchObject({
    runId,
    visibility: "private",
  });
  const exhausted = await readAcrossWriters(
    db,
    "IT-EXPW-01 exhaustion",
    [
      projectWrite,
      sql`UPDATE users SET role=role WHERE id=${USER_ID}`,
      sql`UPDATE project_members SET role=role WHERE project_id=${projectId} AND user_id=${USER_ID}`,
    ],
    read,
  );

  expect(exhausted.status).toBe(409);
  expect(await exhausted.json()).toMatchObject({
    code: "CONFLICT",
    details: { reason: "external_resync_required" },
  });
  expect((await read()).status).toBe(200);
  const [local] = await db
    .insert(schema.localPackages)
    .values({
      name: "Local",
      slug: "local",
      workingDir: logDir,
      status: "active",
      createdBy: USER_ID,
    })
    .returning();
  const localId = randomUUID();

  await db.insert(schema.runs).values({
    id: localId,
    runKind: "scratch",
    localPackageId: local.id,
    status: "Running",
    flowVersion: "scratch",
    flowRevision: "manual",
    createdByUserId: USER_ID,
    startedAt: new Date(),
  });
  await db.insert(schema.scratchRuns).values({
    runId: localId,
    localPackageId: local.id,
    name: "local",
    initialPrompt: "local",
    baseBranch: "main",
    baseCommit: "deadbeef",
    createdByUserId: USER_ID,
  });
  expect(
    (await get(request(token, "/" + localId), context(localId))).status,
  ).toBe(404);
  expect(
    (await (await list(request(token), context())).json()).items,
  ).toHaveLength(2);
  const page = await (await list(request(token, "?limit=1"), context())).json();

  expect(page.items).toHaveLength(1);
  expect(page.nextCursor).toBeTruthy();
  const next = await (
    await list(request(token, "?limit=1&cursor=" + page.nextCursor), context())
  ).json();

  expect(next.items[0].runId).not.toBe(page.items[0].runId);
  const foreignPage = await list(
    request(other, "?limit=1&cursor=" + page.nextCursor),
    context(),
  );

  expect(foreignPage.status).toBe(409);
  expect(await foreignPage.json()).toMatchObject({
    details: { reason: "external_resync_required", pageExpired: true },
  });
  await db
    .update(schema.projects)
    .set({ archivedAt: new Date() })
    .where(eq(schema.projects.id, projectId));
  try {
    expect((await start(token, key)).status).toBe(404);
  } finally {
    await db
      .update(schema.projects)
      .set({ archivedAt: null })
      .where(eq(schema.projects.id, projectId));
  }
  // A private memory read seals this dialog even if its retained page is later forgotten.
  await db
    .update(schema.scratchRuns)
    .set({ personalMemoryProtectedAt: new Date() })
    .where(eq(schema.scratchRuns.runId, runId));
  expect((await get(request(token, "/" + runId), context(runId))).status).toBe(
    404,
  );
  expect(
    (await (await list(request(token), context())).json()).items.map(
      (item: { runId: string }) => item.runId,
    ),
  ).toEqual([otherRun]);
}, 120000);

it("IT-EXPW-01 keeps the original allocation when host command registration fails", async () => {
  const token = await personal(),
    key = randomUUID();

  await testDatabase.pool
    .query(`CREATE FUNCTION crash_command() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN RAISE EXCEPTION 'post allocation interrupt'; END; $$;
 CREATE TRIGGER crash_command BEFORE INSERT ON execution_commands FOR EACH ROW EXECUTE FUNCTION crash_command()`);
  try {
    const result = await start(token, key, "Crash before receipt");

    expect(result.status, await result.clone().text()).toBe(202);
    const receipt = await result.json();

    await awaitDialog(receipt.nativeId, "Crashed");
    expect(
      await (await start(token, key, "Crash before receipt")).json(),
    ).toEqual(receipt);
    expect(
      (
        await testDatabase.pool.query(
          "SELECT run_id FROM scratch_runs WHERE initial_prompt='Crash before receipt'",
        )
      ).rows,
    ).toEqual([{ run_id: receipt.nativeId }]);
  } finally {
    await testDatabase.pool.query(
      "DROP TRIGGER crash_command ON execution_commands",
    );
  }
}, 90000);

it("IT-EXPW-02 resumes a held turn, admits a client message once and closes a revoked stream", async () => {
  const { GET: get } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/[runId]/route");
  const { GET: messages, POST: send } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/[runId]/messages/route");
  const { GET: stream } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/[runId]/stream/route");
  const { GET: wait } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/[runId]/wait/route");
  const { runEventWakeBus } =
    await import("@/lib/execution-host/events/run-wake");
  const token = (
    await issueUserAccessToken(
      {
        ownerUserId: USER_ID,
        name: "message",
        scopes: ["scratch:read", "scratch:start", "scratch:message"],
      },
      db,
    )
  ).secret;
  const { nativeId: runId } = await (
    await start(token, randomUUID(), "Holding a turn")
  ).json();
  const ctx = context(runId);
  const path = "/" + runId;
  const read = async () => (await get(request(token, path), ctx)).json();

  await expect
    .poll(async () => (await adapterCalls(runId, "session/prompt")).length, {
      timeout: 30000,
    })
    .toBe(1);
  await awaitDialog(runId, "Running");
  const view = await read();

  expect(view.turnId).toBeTruthy();
  const key = randomUUID();
  const sendMessage = (
    clientMessageId: string,
    message: string,
    turnId = view.turnId,
  ) =>
    send(
      request(
        token,
        path + "/messages",
        { clientMessageId, message, turnId },
        clientMessageId,
      ),
      ctx,
    );

  const { POST: operator } =
    await import("@/app/api/v1/ext/runs/[runId]/operator-message/route");
  const generic = await issueUserAccessToken(
    { ownerUserId: USER_ID, name: "shared", scopes: ["runs:message"] },
    db,
  );
  const previousDrain = process.env.MAISTER_EXTERNAL_WRITE_DRAIN;

  try {
    process.env.MAISTER_EXTERNAL_WRITE_DRAIN = "scratch";
    expect((await sendMessage(randomUUID(), "paused")).status).toBe(503);
    expect(
      (
        await operator(
          new NextRequest(
            "http://localhost/api/v1/ext/runs/" + runId + "/operator-message",
            {
              method: "POST",
              headers: {
                authorization: "Bearer " + generic.secret,
                "content-type": "application/json",
                "idempotency-key": randomUUID(),
              },
              body: JSON.stringify({ message: "paused" }),
            },
          ),
          { params: Promise.resolve({ runId }) },
        )
      ).status,
    ).toBe(503);
    expect((await read()).turnId).toBe(view.turnId);
  } finally {
    if (previousDrain === undefined)
      delete process.env.MAISTER_EXTERNAL_WRITE_DRAIN;
    else process.env.MAISTER_EXTERNAL_WRITE_DRAIN = previousDrain;
  }
  expect((await sendMessage("scratch-ask:spoof", "invalid")).status).toBe(422);
  const stale = await sendMessage(randomUUID(), "stale", randomUUID());

  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({
    details: { reason: "scratch_turn_changed" },
  });
  await testDatabase.pool.query(
    "UPDATE project_members SET role='viewer' WHERE user_id=$1 AND project_id=$2",
    [USER_ID, projectId],
  );
  try {
    expect((await read()).allowedActions).not.toContain("send");
    expect([403, 404]).toContain(
      (await sendMessage(randomUUID(), "viewer")).status,
    );
  } finally {
    await testDatabase.pool.query(
      "UPDATE project_members SET role='owner' WHERE user_id=$1 AND project_id=$2",
      [USER_ID, projectId],
    );
  }
  const connect = async (cursor?: string) => {
    const req = request(token, path + "/stream");

    if (cursor) req.headers.set("Last-Event-ID", cursor);
    const response = await stream(req, ctx);

    expect(response.status).toBe(200);

    return response.body!.getReader();
  };
  const original = await connect();
  const initial = new TextDecoder().decode((await original.read()).value);
  const cursor = initial.match(/^id: (.+)$/m)?.[1];

  expect(cursor).toBeTruthy();
  await original.cancel();
  const quiet = await connect((await read()).cursor);
  const before = Date.now();
  const hello = new TextDecoder().decode((await quiet.read()).value);

  expect(hello).toMatch(/^: ready|^id: /);
  expect(Date.now() - before).toBeLessThan(5000);
  await quiet.cancel();
  const first = await sendMessage(key, "one correction");

  expect(first.status, await first.clone().text()).toBe(202);
  const receipt = await first.json();

  expect(receipt.nativeKind).toBe("scratch_message");
  expect(await (await sendMessage(key, "one correction")).json()).toMatchObject(
    { operationId: receipt.operationId, nativeId: receipt.nativeId },
  );
  expect((await sendMessage(key, "changed")).status).toBe(409);
  const resumed = await connect(cursor);
  const frame = new TextDecoder().decode((await resumed.read()).value);

  expect(frame).toContain('"type":"changed"');
  expect(frame).not.toContain("one correction");
  expect(frame).not.toContain(cursor);
  const changed = await wait(
    request(token, path + "/wait?timeoutSeconds=1&cursor=" + view.cursor),
    ctx,
  );

  expect(await changed.json()).toMatchObject({ turnId: receipt.nativeId });
  const page = await (
    await messages(request(token, path + "/messages?limit=1"), ctx)
  ).json();

  expect(page.nextCursor).toBeTruthy();
  const next = await (
    await messages(
      request(token, path + "/messages?cursor=" + page.nextCursor),
      ctx,
    )
  ).json();

  expect(
    next.items.filter((row: { text: string }) => row.text === "one correction"),
  ).toHaveLength(1);
  expect(
    (
      await testDatabase.pool.query(
        "SELECT count(*)::int AS n FROM run_messages WHERE run_id=$1 AND content='one correction'",
        [runId],
      )
    ).rows[0].n,
  ).toBe(1);
  expect(
    (await messages(request(await personal("peer"), path + "/messages"), ctx))
      .status,
  ).toBe(404);
  // The held native session also subscribes between reads. Check listeners once it settles.
  const pending = resumed.read();

  await testDatabase.pool.query(
    "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",
    [projectId, USER_ID],
  );
  try {
    runEventWakeBus.wake(runId);
    expect((await pending).done).toBe(true);
  } finally {
    await db
      .insert(schema.projectMembers)
      .values({ projectId, userId: USER_ID, role: "owner" });
  }
  await releasePrompt(runId, 1);
  await awaitDialog(runId, "WaitingForUser");
  expect((await adapterCalls(runId, "session/prompt")).length).toBe(1);
  await expect.poll(() => runEventWakeBus.waiterCount(runId)).toBe(0);
  const secondKey = randomUUID();
  const followup = await sendMessage(secondKey, "new turn", receipt.nativeId);

  expect(followup.status, await followup.clone().text()).toBe(202);
  expect(
    (await (await sendMessage(secondKey, "new turn", receipt.nativeId)).json())
      .nativeId,
  ).toBe((await followup.json()).nativeId);
  await releasePrompt(runId, 2);
  await awaitDialog(runId, "WaitingForUser");
  expect((await adapterCalls(runId, "session/prompt")).length).toBe(2);
  const last = (await read()).turnId;
  const failureKey = randomUUID();
  const failed = await sendMessage(failureKey, "adapter exits", last);

  expect(failed.status).toBe(202);
  const failedReceipt = await failed.json();

  await expect
    .poll(async () => (await adapterCalls(runId, "session/prompt")).length, {
      timeout: 30000,
    })
    .toBe(3);
  const [, , attempt] = await adapterCalls(runId, "session/prompt");

  process.kill(attempt.pid, "SIGUSR2");
  const commandState = async () =>
    (
      await testDatabase.pool.query(
        "SELECT state FROM execution_commands WHERE run_id=$1 AND owner_ref->>'messageId'=$2",
        [runId, failedReceipt.nativeId],
      )
    ).rows[0]?.state;

  await expect.poll(commandState, { timeout: 30000 }).toMatch(/failed|fenced/);
  expect(
    await (await sendMessage(failureKey, "adapter exits", last)).json(),
  ).toMatchObject({ nativeId: failedReceipt.nativeId, status: "failed" });
}, 120000);

async function controllerToken() {
  return (
    await issueUserAccessToken(
      {
        ownerUserId: USER_ID,
        name: randomUUID(),
        scopes: [
          "scratch:read",
          "scratch:control",
          "scratch:start",
          "scratch:share",
          "tasks:read",
          "tasks:update",
          "comments:create",
        ],
      },
      db,
    )
  ).secret;
}
it("IT-EXPW-03 protects stop in the service, refuses stale attempts, and branches once from a retained checkpoint", async () => {
  const sourceToken = await personal();
  const { nativeId: runId } = await (
    await start(sourceToken, randomUUID(), "branch origin")
  ).json();
  const { stopScratchWorkbench } = await import("@/lib/scratch-runs/service");

  await releasePrompt(runId, 1);
  await awaitDialog(runId, "WaitingForUser");
  await expect(
    stopScratchWorkbench(runId, { userId: "peer" }),
  ).rejects.toMatchObject({ details: { reason: "run_unavailable" } });
  const { GET: get } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/[runId]/route");
  const token = await controllerToken();
  const { POST: branch } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/[runId]/branch/route");
  const { POST: stop } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/[runId]/stop/route");
  const { POST: discard } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/[runId]/discard/route");
  const path = "/" + runId;
  const ctx = context(runId);
  const read = async () => (await get(request(token, path), ctx)).json();
  const view = await read();
  const guard = { expectedRevision: view.revision, attemptId: view.attemptId };

  expect(
    (
      await stop(
        request(token, path + "/stop", {
          ...guard,
          attemptId: randomUUID(),
          confirm: true,
        }),
        ctx,
      )
    ).status,
  ).toBe(409);
  expect((await stop(request(token, path + "/stop", guard), ctx)).status).toBe(
    422,
  );
  expect(
    (await discard(request(token, path + "/discard", guard), ctx)).status,
  ).toBe(422);
  const key = randomUUID();
  const fork = () =>
    branch(
      request(
        token,
        path + "/branch",
        {
          expectedRevision: view.revision,
          checkpointId: view.turnId,
          message: "alternate",
        },
        key,
      ),
      ctx,
    );
  const [first, concurrent] = await Promise.all([fork(), fork()]);

  expect(first.status, await first.clone().text()).toBe(202);
  const receipt = await first.json();
  const child = receipt.nativeId;

  expect(await concurrent.json()).toEqual(receipt);
  expect(await (await fork()).json()).toEqual(receipt);
  await releasePrompt(child, 1);
  await awaitDialog(child, "WaitingForUser");
  const [row] = await db
    .select()
    .from(schema.scratchRuns)
    .where(eq(schema.scratchRuns.runId, child));

  expect(row.branchSourceRunId).toBe(runId);
  expect(row.launchKey).toBeTruthy();
  expect(row.launchKey).not.toBe(key);
  expect(
    (
      await testDatabase.pool.query(
        "SELECT id FROM project_tokens WHERE bound_run_id=$1 AND origin_kind='product_scratch'",
        [child],
      )
    ).rowCount,
  ).toBe(0);
  const childView = async () =>
    (await get(request(token, "/" + child), context(child))).json();
  const childBefore = await childView();

  await testDatabase.pool.query(
    "UPDATE workspaces SET ownership_kind='host_owned',worktree_path=NULL,parent_repo_path=NULL,execution_host_id=a.execution_host_id,preparation_assignment_id=a.id,workspace_generation=1,workspace_input_digest=repeat('a',64) FROM execution_assignments a WHERE workspaces.run_id=$1 AND a.id=$2",
    [child, childBefore.attemptId],
  );
  const remote = await childView();

  expect(remote.allowedActions).not.toContain("branch");
  expect(
    (
      await branch(
        request(token, "/" + child + "/branch", {
          expectedRevision: remote.revision,
          checkpointId: remote.turnId,
          message: "unsupported",
        }),
        context(child),
      )
    ).status,
  ).toBe(409);
  const stopKey = randomUUID();
  const halt = () =>
    stop(
      request(token, path + "/stop", { ...guard, confirm: true }, stopKey),
      ctx,
    );
  const settled = await halt();

  expect(settled.status, await settled.clone().text()).toBe(200);
  expect(await (await halt()).json()).toEqual(await settled.json());
  const parked = await read();

  expect(parked.status).toBe("Review");
  const remove = await discard(
    request(token, path + "/discard", {
      expectedRevision: parked.revision,
      attemptId: parked.attemptId,
      confirm: true,
    }),
    ctx,
  );

  expect(remove.status, await remove.clone().text()).toBe(200);
  expect((await read()).status).toBe("Abandoned");
  const { GET: operation } =
    await import("@/app/api/v1/ext/operations/[operationId]/route");
  const lookup = () =>
    operation(
      new NextRequest(
        "http://localhost/api/v1/ext/operations/" + receipt.operationId,
        { headers: { authorization: "Bearer " + token } },
      ),
      { params: Promise.resolve({ operationId: receipt.operationId }) },
    );

  expect((await lookup()).status).toBe(200);
  await db
    .update(schema.scratchRuns)
    .set({ personalMemoryProtectedAt: new Date() })
    .where(eq(schema.scratchRuns.runId, runId));
  expect((await lookup()).status).toBe(404);
}, 120000);

it("IT-EXPW-03 fences live interrupt and racing recovery versus discard at the failed attempt", async () => {
  const token = await controllerToken();
  const { GET: get } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/[runId]/route");
  const { POST: interrupt } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/[runId]/interrupt/route");
  const { POST: recover } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/[runId]/recover/route");
  const { POST: discard } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/[runId]/discard/route");
  const create = async (message: string) => {
    const { nativeId } = await (
      await start(token, randomUUID(), message)
    ).json();

    await expect
      .poll(
        async () => (await adapterCalls(nativeId, "session/prompt")).length,
        { timeout: 30000 },
      )
      .toBe(1);

    return nativeId as string;
  };
  const live = await create("cancel active");
  const read = async (runId: string) =>
    (await get(request(token, "/" + runId), context(runId))).json();

  // Wait for both projections that contribute to the reviewed revision.
  await expect
    .poll(
      async () => {
        const result = await testDatabase.pool.query(
          "SELECT 1 FROM run_messages m JOIN execution_commands c ON c.run_id=m.run_id WHERE m.run_id=$1 AND m.role='assistant' AND m.content LIKE $2 AND c.kind='session.prompt' AND c.state='accepted'",
          [live, "%" + PRE_HOLD + "%"],
        );

        return result.rowCount;
      },
      { timeout: 30000 },
    )
    .toBe(1);
  const running = await read(live);
  const cancelKey = randomUUID();
  const cancel = () =>
    interrupt(
      request(
        token,
        "/" + live + "/interrupt",
        { expectedRevision: running.revision, attemptId: running.attemptId },
        cancelKey,
      ),
      context(live),
    );
  const lost = proxy.arm(
    {
      caseId: "scratch-cancel-all-acks",
      method: "POST",
      path: /^\/sessions\/[^/]+\/cancel$/,
    },
    "drop-responses",
  );
  const interrupted = cancel();

  await lost.awaitReached(30000);
  try {
    const pending = await interrupted;

    expect(pending.status, await pending.clone().text()).toBe(202);
    expect(await pending.json()).toMatchObject({ status: "unknown" });
    expect(new Set(lost.observations.map((item) => item.commandId)).size).toBe(
      1,
    );
  } finally {
    lost.release();
  }
  await awaitDialog(live, "WaitingForUser");
  const { appendScratchMessage } = await import("@/lib/scratch-runs/messages");
  const { dispatchQueuedScratchMessages } =
    await import("@/lib/scratch-runs/service");

  await db.transaction((tx) =>
    appendScratchMessage(tx, {
      runId: live,
      role: "user",
      senderUserId: USER_ID,
      content: "next only after cancel",
      delivery: "queued",
    }),
  );
  await expect(dispatchQueuedScratchMessages(db, live)).rejects.toMatchObject({
    details: { reason: "prompt_incarnation_pending" },
  });
  expect(await adapterCalls(live, "session/prompt")).toHaveLength(1);
  const { recoverExecutionCommands } =
    await import("@/lib/execution-host/recovery");

  await recoverExecutionCommands({ db, graceMs: 0 });
  const cancelled = await cancel();

  expect(cancelled.status, await cancelled.clone().text()).toBe(200);
  expect(await cancelled.json()).toMatchObject({ status: "stored" });
  await awaitDialog(live, "WaitingForUser");
  const next = dispatchQueuedScratchMessages(db, live);

  await releasePrompt(live, 2);
  await next;
  const runId = await create("crash active");

  process.kill((await adapterCalls(runId, "session/prompt"))[0].pid, "SIGUSR2");
  await awaitDialog(runId, "Crashed");
  const failed = await read(runId);

  expect(failed.allowedActions).toEqual(
    expect.arrayContaining(["recover", "discard"]),
  );
  const guard = {
    expectedRevision: failed.revision,
    attemptId: failed.attemptId,
  };
  const retry = recover(
    request(token, "/" + runId + "/recover", { ...guard, prompt: "resume" }),
    context(runId),
  );
  const drop = discard(
    request(token, "/" + runId + "/discard", { ...guard, confirm: true }),
    context(runId),
  );

  await expect
    .poll(() => dialogStatus(runId), { timeout: 30000 })
    .not.toBe("Crashed");
  if ((await dialogStatus(runId)) !== "Abandoned")
    await releasePrompt(runId, 2);
  const results = await Promise.all([retry, drop]);
  const statuses = results.map((r) => r.status).sort();

  expect(
    statuses,
    JSON.stringify(await Promise.all(results.map((r) => r.text()))),
  ).toEqual([expect.any(Number), 409]);
  expect([200, 202]).toContain(statuses[0]);
  if (statuses[0] === 202) await awaitDialog(runId, "WaitingForUser");
  const state = await read(runId);

  expect(state.status).toBe(
    statuses[0] === 200 ? "Abandoned" : "WaitingForUser",
  );
  expect(
    (
      await testDatabase.pool.query(
        "SELECT count(*)::int n FROM external_operations WHERE native_receipt_id=$1 AND operation_kind IN ('externalScratchRecover','externalScratchDiscard')",
        [runId],
      )
    ).rows[0].n,
  ).toBe(1);
}, 120000);

it("IT-EXPW-04 reserves, verifies HTTP bytes, launches and sends files with lost-ack recovery, expiry, limits and placement fences", async () => {
  const { POST: reserve } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/inputs/route");
  const { GET: draftStatus } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/inputs/[uploadId]/route");
  const { PUT: putContent } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/inputs/[uploadId]/content/route");
  const { POST: send } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/[runId]/messages/route");
  const { GET: detail } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/[runId]/route");

  const startOnly = (
    await issueUserAccessToken(
      {
        ownerUserId: USER_ID,
        name: randomUUID(),
        scopes: ["scratch:read", "scratch:start"],
      },
      db,
    )
  ).secret;
  const fullToken = (
    await issueUserAccessToken(
      {
        ownerUserId: USER_ID,
        name: randomUUID(),
        scopes: ["scratch:read", "scratch:start", "scratch:message"],
      },
      db,
    )
  ).secret;
  const secondPat = (
    await issueUserAccessToken(
      {
        ownerUserId: USER_ID,
        name: randomUUID(),
        scopes: ["scratch:read", "scratch:start", "scratch:message"],
      },
      db,
    )
  ).secret;
  const msgOnlyToken = (
    await issueUserAccessToken(
      {
        ownerUserId: USER_ID,
        name: randomUUID(),
        scopes: ["scratch:read", "scratch:message"],
      },
      db,
    )
  ).secret;

  const uploadCtx = (uploadId: string) => ({
    params: Promise.resolve({ slug: slugOf(), uploadId }),
  });
  const putReq = (
    secret: string,
    uploadId: string,
    bytes: Uint8Array | Buffer,
    contentType = "application/octet-stream",
  ) =>
    new NextRequest(
      "http://localhost/api/v1/ext/projects/" +
        slugOf() +
        "/scratch-runs/inputs/" +
        encodeURIComponent(uploadId) +
        "/content",
      {
        method: "PUT",
        headers: {
          authorization: "Bearer " + secret,
          "Content-Type": contentType,
        },
        body: Buffer.from(bytes),
      },
    );

  // 1. Scope & global byte limit checks on reserve
  const launchBytes = Buffer.from(
    "EXPW-04 launch attachment payload " + randomUUID(),
    "utf8",
  );
  const launchSha = createHash("sha256").update(launchBytes).digest("hex");

  // scratch:message alone cannot reserve a launch draft (no runId)
  expect(
    (
      await reserve(
        request(msgOnlyToken, "/inputs", {
          name: "launch.txt",
          size: launchBytes.byteLength,
          sha256: launchSha,
          mediaType: "text/plain",
        }),
        context(),
      )
    ).status,
  ).toBe(403);

  // Exceeding 25 MiB global file ceiling returns 413
  const overCap = await reserve(
    request(fullToken, "/inputs", {
      name: "huge.bin",
      size: 25 * 1024 * 1024 + 1,
      sha256: "a".repeat(64),
      mediaType: "application/octet-stream",
    }),
    context(),
  );

  expect(overCap.status, await overCap.clone().text()).toBe(413);
  expect(await overCap.json()).toMatchObject({
    details: { reason: "file_limit_exceeded" },
  });

  // 2. Reserve launch draft idempotently, reject payload mismatch, isolate cross-PAT
  const reserveKey = randomUUID();
  const res1 = await reserve(
    request(
      fullToken,
      "/inputs",
      {
        name: "launch.txt",
        size: launchBytes.byteLength,
        sha256: launchSha,
        mediaType: "text/plain",
      },
      reserveKey,
    ),
    context(),
  );

  expect(res1.status, await res1.clone().text()).toBe(200);
  const draft1 = (await res1.json()) as {
    uploadId: string;
    status: string;
    inputId?: string;
    putPath?: string;
    expiresAt: string;
  };

  expect(draft1.status).toBe("reserved");
  expect(draft1.inputId).toBeUndefined();
  expect(draft1.putPath).toBe(
    "/api/v1/ext/projects/" +
      slugOf() +
      "/scratch-runs/inputs/" +
      draft1.uploadId +
      "/content",
  );

  // Exact retry returns same draft; mismatched payload returns 409
  const res1Replay = await reserve(
    request(
      fullToken,
      "/inputs",
      {
        name: "launch.txt",
        size: launchBytes.byteLength,
        sha256: launchSha,
        mediaType: "text/plain",
      },
      reserveKey,
    ),
    context(),
  );

  expect(res1Replay.status).toBe(200);
  expect((await res1Replay.json()).uploadId).toBe(draft1.uploadId);

  const res1Mismatch = await reserve(
    request(
      fullToken,
      "/inputs",
      {
        name: "other.txt",
        size: launchBytes.byteLength,
        sha256: launchSha,
        mediaType: "text/plain",
      },
      reserveKey,
    ),
    context(),
  );

  expect(res1Mismatch.status).toBe(409);

  // Second PAT of the same user cannot inspect or upload to draft1
  expect(
    (
      await draftStatus(
        request(secondPat, "/inputs/" + draft1.uploadId),
        uploadCtx(draft1.uploadId),
      )
    ).status,
  ).toBe(404);
  expect(
    (
      await putContent(
        putReq(secondPat, draft1.uploadId, launchBytes),
        uploadCtx(draft1.uploadId),
      )
    ).status,
  ).toBe(404);

  // Wrong content-type -> 415, wrong digest -> 400 CONFIG, wrong size -> 400 CONFIG
  expect(
    (
      await putContent(
        putReq(fullToken, draft1.uploadId, launchBytes, "text/plain"),
        uploadCtx(draft1.uploadId),
      )
    ).status,
  ).toBe(415);
  const badDigestRes = await putContent(
    putReq(
      fullToken,
      draft1.uploadId,
      Buffer.alloc(launchBytes.byteLength, 0x42),
    ),
    uploadCtx(draft1.uploadId),
  );

  expect(badDigestRes.status).toBe(400);
  expect(await badDigestRes.json()).toMatchObject({
    code: "CONFIG",
    details: { reason: "upload_digest_mismatch" },
  });
  const badSizeRes = await putContent(
    putReq(fullToken, draft1.uploadId, Buffer.from("short")),
    uploadCtx(draft1.uploadId),
  );

  expect(badSizeRes.status).toBe(400);
  expect(await badSizeRes.json()).toMatchObject({
    code: "CONFIG",
    details: { reason: "upload_size_mismatch" },
  });

  // 3. Seal launch draft with exact bytes over HTTP PUT, verify status and idempotent PUT
  const putOk = await putContent(
    putReq(fullToken, draft1.uploadId, launchBytes),
    uploadCtx(draft1.uploadId),
  );

  expect(putOk.status, await putOk.clone().text()).toBe(200);
  const sealed1 = (await putOk.json()) as {
    uploadId: string;
    status: string;
    inputId?: string;
    putPath?: string;
  };

  expect(sealed1.status).toBe("sealed");
  expect(sealed1.inputId).toBeTruthy();
  expect(sealed1.putPath).toBeUndefined();

  // Repeat PUT is idempotent
  const putRepeat = await putContent(
    putReq(fullToken, draft1.uploadId, launchBytes),
    uploadCtx(draft1.uploadId),
  );

  expect(putRepeat.status).toBe(200);
  expect((await putRepeat.json()).inputId).toBe(sealed1.inputId);

  const statusOk = await draftStatus(
    request(fullToken, "/inputs/" + draft1.uploadId),
    uploadCtx(draft1.uploadId),
  );

  expect(statusOk.status).toBe(200);
  expect(await statusOk.json()).toMatchObject({
    uploadId: draft1.uploadId,
    status: "sealed",
    inputId: sealed1.inputId,
  });

  // Another PAT cannot consume sealed1.inputId (same 422 as missing inputId — zero oracle)
  expect(
    (
      await start(secondPat, randomUUID(), "steal file", {
        inputIds: [sealed1.inputId],
      })
    ).status,
  ).toBe(422);

  // 4. Launch private Scratch Run with sealed1.inputId
  const launchKeyOp = randomUUID();
  const started = await start(
    fullToken,
    launchKeyOp,
    "Inspect attached launch file",
    {
      inputIds: [sealed1.inputId],
    },
  );

  expect(started.status, await started.clone().text()).toBe(202);
  const launchReceipt = (await started.json()) as {
    operationId: string;
    nativeId: string;
  };
  const runId = launchReceipt.nativeId;

  await releasePrompt(runId, 1);
  await awaitDialog(runId, "WaitingForUser");

  // Mutually exclusive native launch keys: launchKey is null, launchRequestId is populated
  const [scratchRow] = await db
    .select({
      launchKey: schema.scratchRuns.launchKey,
      launchRequestId: schema.scratchRuns.launchRequestId,
    })
    .from(schema.scratchRuns)
    .where(eq(schema.scratchRuns.runId, runId));

  expect(scratchRow.launchKey).toBeNull();
  expect(scratchRow.launchRequestId).toBeTruthy();

  // Draft bytes cleared atomically on consumption and verified attachment persisted
  const [draftRow] = await db
    .select({
      consumedAt: schema.externalScratchInputDrafts.consumedAt,
      bytes: schema.externalScratchInputDrafts.bytes,
    })
    .from(schema.externalScratchInputDrafts)
    .where(eq(schema.externalScratchInputDrafts.id, draft1.uploadId));

  expect(draftRow.consumedAt).not.toBeNull();
  expect(draftRow.bytes).toBeNull();

  const launchAttachments = await db
    .select()
    .from(schema.scratchAttachments)
    .where(eq(schema.scratchAttachments.runId, runId));

  expect(launchAttachments).toHaveLength(1);
  expect(launchAttachments[0].sha256).toBe(launchSha);
  expect(launchAttachments[0].runtimeObjectId).toBeTruthy();

  // Exact retry of launch replays original 202 receipt even after draft consumption
  const launchReplay = await start(
    fullToken,
    launchKeyOp,
    "Inspect attached launch file",
    { inputIds: [sealed1.inputId] },
  );

  expect(launchReplay.status).toBe(202);
  expect((await launchReplay.json()).nativeId).toBe(runId);

  // Reusing consumed inputId on a fresh launch fails 409
  const reuseConsumed = await start(
    fullToken,
    randomUUID(),
    "Reuse consumed input",
    { inputIds: [sealed1.inputId] },
  );

  expect(reuseConsumed.status).toBe(409);

  // 5. Follow-up turn with runId-bound draft + lost file transfer ack recovery
  const followBytes = Buffer.from(
    "EXPW-04 follow-up payload " + randomUUID(),
    "utf8",
  );
  const followSha = createHash("sha256").update(followBytes).digest("hex");

  // scratch:start alone cannot reserve a run-bound draft (requires scratch:message)
  expect(
    (
      await reserve(
        request(startOnly, "/inputs", {
          name: "followup.txt",
          size: followBytes.byteLength,
          sha256: followSha,
          mediaType: "text/plain",
          runId,
        }),
        context(),
      )
    ).status,
  ).toBe(403);

  const followRes = await reserve(
    request(msgOnlyToken, "/inputs", {
      name: "followup.txt",
      size: followBytes.byteLength,
      sha256: followSha,
      mediaType: "text/plain",
      runId,
    }),
    context(),
  );

  expect(followRes.status, await followRes.clone().text()).toBe(200);
  const followDraft = (await followRes.json()) as { uploadId: string };
  const followPut = await putContent(
    putReq(msgOnlyToken, followDraft.uploadId, followBytes),
    uploadCtx(followDraft.uploadId),
  );

  expect(followPut.status, await followPut.clone().text()).toBe(200);
  const followSealed = (await followPut.json()) as { inputId: string };

  const viewRes = await detail(
    request(msgOnlyToken, "/" + runId),
    context(runId),
  );
  const { turnId } = (await viewRes.json()) as { turnId: string };

  // Inject deterministic lost file transfer ACK on Supervisor runtime-object content PUT:
  // Supervisor commits the upload and writes its durable command receipt, the proxy drops
  // the HTTP PUT response, and deliverRetained recovers via GET /commands/:id/receipt.
  const droppedUpload = proxy.arm(
    {
      caseId: "IT-EXPW-04-lost-upload-ack",
      method: "PUT",
      path: /^\/runtime-objects\/[^/]+\/content$/,
    },
    "drop-responses",
  );
  const followMsgKey = randomUUID();
  const sendBody = {
    clientMessageId: followMsgKey,
    turnId,
    message: "Review follow-up file",
    inputIds: [followSealed.inputId],
  };

  let firstSend: Response;

  try {
    firstSend = await send(
      request(msgOnlyToken, "/" + runId + "/messages", sendBody, followMsgKey),
      context(runId),
    );
  } finally {
    droppedUpload.release();
  }
  expect(droppedUpload.observations.length).toBeGreaterThanOrEqual(1);
  expect(firstSend.status, await firstSend.clone().text()).toBe(503);
  const retrySend = await send(
    request(msgOnlyToken, "/" + runId + "/messages", sendBody, followMsgKey),
    context(runId),
  );

  expect(retrySend.status, await retrySend.clone().text()).toBe(202);
  const sentMsgId = ((await retrySend.json()) as { nativeId: string }).nativeId;

  await releasePrompt(runId, 2);
  await awaitDialog(runId, "WaitingForUser");

  // Mutually exclusive native message keys: viaOperationId is NULL, SID capture carries requestId
  const [followMsgRow] = await db
    .select({ viaOperationId: schema.runMessages.viaOperationId })
    .from(schema.runMessages)
    .where(eq(schema.runMessages.id, sentMsgId!));

  expect(followMsgRow.viaOperationId).toBeNull();

  const followCaptures = await db
    .select()
    .from(schema.scratchTurnInputCaptures)
    .where(eq(schema.scratchTurnInputCaptures.messageId, sentMsgId!));

  expect(followCaptures).toHaveLength(1);
  expect(followCaptures[0].requestId).toBeTruthy();
  expect(followCaptures[0].state).toBe("published");

  const allAttachments = await db
    .select()
    .from(schema.scratchAttachments)
    .where(eq(schema.scratchAttachments.runId, runId));

  expect(allAttachments.some((a) => a.sha256 === followSha)).toBe(true);

  // 6. Expired staged input refusal
  const expBytes = Buffer.from("expiring payload", "utf8");
  const expSha = createHash("sha256").update(expBytes).digest("hex");
  const expRes = await reserve(
    request(fullToken, "/inputs", {
      name: "expired.txt",
      size: expBytes.byteLength,
      sha256: expSha,
      mediaType: "text/plain",
    }),
    context(),
  );
  const expDraft = (await expRes.json()) as { uploadId: string };
  const expPut = await putContent(
    putReq(fullToken, expDraft.uploadId, expBytes),
    uploadCtx(expDraft.uploadId),
  );
  const expSealed = (await expPut.json()) as { inputId: string };

  await testDatabase.pool.query(
    "UPDATE external_scratch_input_drafts SET expires_at = now() - interval '1 minute' WHERE id = $1",
    [expDraft.uploadId],
  );
  const expStatus = await draftStatus(
    request(fullToken, "/inputs/" + expDraft.uploadId),
    uploadCtx(expDraft.uploadId),
  );

  expect(expStatus.status).toBe(200);
  expect(await expStatus.json()).toMatchObject({
    uploadId: expDraft.uploadId,
    status: "expired",
  });
  expect(
    (
      await putContent(
        putReq(fullToken, expDraft.uploadId, expBytes),
        uploadCtx(expDraft.uploadId),
      )
    ).status,
  ).toBe(409);
  const expLaunch = await start(fullToken, randomUUID(), "Try expired input", {
    inputIds: [expSealed.inputId],
  });

  expect(expLaunch.status).toBe(409);
  expect(await expLaunch.json()).toMatchObject({
    details: { reason: "upload_expired" },
  });

  // 7. Negotiated byte limit exceeded (8 MiB single-window outbound) & unsupported placement refusal
  const outboundHostId = randomUUID();
  const outboundBootId = randomUUID();
  const outboundStoreId = randomUUID();
  const outboundSessionId = randomUUID();
  const outboundAttachmentId = randomUUID();
  const outboundGatewayId = randomUUID();
  const outboundProjectId = randomUUID();
  const outboundSlug = "outbound-" + outboundProjectId.slice(0, 8);

  const { sql: rawSql } = await import("drizzle-orm");
  const { executionProfileDigest } =
    await import("@/lib/execution-host/capability-evidence");
  const outboundObservationId = randomUUID();
  const outboundOps = [
    "reserveRuntimeObject",
    "uploadRuntimeObject",
    "openRuntimeObjectContent",
    "resolveWorkspaceRevision",
  ];
  const outboundDigest = executionProfileDigest({
    generation: BigInt(1),
    mode: "wss",
    effectiveOperations: outboundOps,
  });

  await db.transaction(async (tx) => {
    await tx.execute(
      rawSql`SELECT set_config('maister.stage_d_host_registry_writer', 'v1', true)`,
    );
    await tx.insert(schema.executionHosts).values({
      id: outboundHostId,
      hostKey: "ext-outbound-" + outboundHostId.slice(0, 8),
      displayName: "Single-window Outbound",
      kind: "outbound",
      transport: { kind: "outbound" },
      readiness: "ready",
      lastBootId: outboundBootId,
      capabilities: {
        dataPlane: { runtimeObjects: true },
        multiWindowUploadV2: false,
        capabilityEvidence: {
          evidenceVersion: 1,
          sourceMode: "outbound",
          bootId: outboundBootId,
          storeId: outboundStoreId,
          observationId: outboundObservationId,
          sessionId: outboundSessionId,
          mode: "wss",
          deliveryGeneration: "1",
          credentialGeneration: "1",
          effectiveProfileDigest: outboundDigest,
          observedAt: new Date().toISOString(),
        },
      },
    });
    await tx.insert(schema.executionHostEnrollments).values({
      hostId: outboundHostId,
      instanceId: "inst-" + outboundHostId.slice(0, 8),
      storeId: outboundStoreId,
      ownerUserId: USER_ID,
    });
    await tx.insert(schema.executionHostObservations).values({
      hostId: outboundHostId,
      observationId: outboundObservationId,
      observedAt: new Date(),
      bootId: outboundBootId,
      descriptor: {
        version: 1,
        runners: [],
      } as unknown as (typeof schema.executionHostObservations.$inferInsert)["descriptor"],
    });
    await tx.insert(schema.executionHostCredentials).values({
      id: randomUUID(),
      hostId: outboundHostId,
      generation: BigInt(1),
      publicKey: "test-pub-" + outboundHostId,
      keyFingerprint: createHash("sha256")
        .update("test-pub-" + outboundHostId)
        .digest("hex"),
      state: "active",
    });
    await tx.insert(schema.executionHostDelivery).values({
      hostId: outboundHostId,
      sessionId: outboundSessionId,
      generation: BigInt(1),
      credentialGeneration: BigInt(1),
      bootId: outboundBootId,
      attachmentId: outboundAttachmentId,
      gatewayId: outboundGatewayId,
      mode: "wss",
      attemptId: randomUUID(),
      attemptDigest: createHash("sha256").update(outboundHostId).digest("hex"),
      successorPublicKey: "test-pub-" + outboundHostId,
      effectiveOperations: outboundOps,
      lastContactAt: new Date(),
      expiresAt: new Date(Date.now() + 600_000),
    });
  });
  await db.insert(schema.projects).values({
    id: outboundProjectId,
    slug: outboundSlug,
    name: "Outbound Scratch",
    repoPath: logDir,
    taskKey: "OBS",
    defaultExecutionHostId: outboundHostId,
  });
  await db.insert(schema.projectMembers).values({
    projectId: outboundProjectId,
    userId: USER_ID,
    role: "owner",
  });

  const outboundReq = (body: unknown) =>
    new NextRequest(
      "http://localhost/api/v1/ext/projects/" +
        outboundSlug +
        "/scratch-runs/inputs",
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + fullToken,
          "Content-Type": "application/json",
          "Idempotency-Key": randomUUID(),
        },
        body: JSON.stringify(body),
      },
    );
  const outboundCtx = { params: Promise.resolve({ slug: outboundSlug }) };

  // > 8 MiB on single-window outbound host refused with 413
  const overSingleWindow = await reserve(
    outboundReq({
      name: "nine-meg.bin",
      size: 8 * 1024 * 1024 + 1,
      sha256: "b".repeat(64),
      mediaType: "application/octet-stream",
    }),
    outboundCtx,
  );

  expect(overSingleWindow.status, await overSingleWindow.clone().text()).toBe(
    413,
  );
  expect(await overSingleWindow.json()).toMatchObject({
    details: { reason: "multi_window_upload_unsupported" },
  });

  // <= 8 MiB on same single-window outbound host succeeds
  const withinSingleWindow = await reserve(
    outboundReq({
      name: "small.txt",
      size: 1024,
      sha256: "c".repeat(64),
      mediaType: "text/plain",
    }),
    outboundCtx,
  );

  expect(
    withinSingleWindow.status,
    await withinSingleWindow.clone().text(),
  ).toBe(200);

  // Strip runtime-object operations -> unsupported placement refused explicitly (503)
  await db.transaction(async (tx) => {
    await tx.execute(
      rawSql`SELECT set_config('maister.stage_d_host_registry_writer', 'v1', true)`,
    );
    await tx
      .update(schema.executionHostDelivery)
      .set({ effectiveOperations: ["resolveWorkspaceRevision"] })
      .where(eq(schema.executionHostDelivery.hostId, outboundHostId));
  });
  const unsupportedPlacement = await reserve(
    outboundReq({
      name: "blocked.txt",
      size: 16,
      sha256: "d".repeat(64),
      mediaType: "text/plain",
    }),
    outboundCtx,
  );

  expect(
    unsupportedPlacement.status,
    await unsupportedPlacement.clone().text(),
  ).toBe(503);
  expect(await unsupportedPlacement.json()).toMatchObject({
    details: { reason: "data_plane_unsupported" },
  });
}, 120000);

it("QL-EDGE-EXPW-04 proves replacement-host rebind delivers verified bytes once to replacement supervisor and fences superseded host", async () => {
  const { POST: reserve } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/inputs/route");
  const { PUT: putContent } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/inputs/[uploadId]/content/route");
  const { rebindScratchTurnUploadsForEpoch } =
    await import("@/lib/scratch-runs/epoch-rebind");
  const { createExecutionHosts, mintAssignment } =
    await import("@/lib/execution-host");
  const { readRuntimeObjectContent } =
    await import("@/lib/execution-host/runtime-objects");
  const { ensureAdditionalExecutionDataPlane } =
    await import("@/lib/execution-host/event-plane");
  const { configuredAdditionalExecutionEndpoints } =
    await import("@/lib/execution-host/selected-endpoint");

  const token = (
    await issueUserAccessToken(
      {
        ownerUserId: USER_ID,
        name: randomUUID(),
        scopes: ["scratch:read", "scratch:start", "scratch:message"],
      },
      db,
    )
  ).secret;

  const uniquePayload = Buffer.from(
    "QL-EDGE-EXPW-04-VERIFIED-BYTES-" + randomUUID(),
    "utf8",
  );
  const expectedSha = createHash("sha256").update(uniquePayload).digest("hex");

  // Stage and seal via external API, then launch Scratch Run on primary supervisor (Host A, epoch 1)
  const resDraft = await reserve(
    request(token, "/inputs", {
      name: "evidence.txt",
      size: uniquePayload.byteLength,
      sha256: expectedSha,
      mediaType: "text/plain",
    }),
    context(),
  );

  expect(resDraft.status, await resDraft.clone().text()).toBe(200);
  const { uploadId } = (await resDraft.json()) as { uploadId: string };
  const putRes = await putContent(
    new NextRequest(
      "http://localhost/api/v1/ext/projects/" +
        slugOf() +
        "/scratch-runs/inputs/" +
        encodeURIComponent(uploadId) +
        "/content",
      {
        method: "PUT",
        headers: {
          authorization: "Bearer " + token,
          "Content-Type": "application/octet-stream",
        },
        body: uniquePayload,
      },
    ),
    { params: Promise.resolve({ slug: slugOf(), uploadId }) },
  );

  expect(putRes.status, await putRes.clone().text()).toBe(200);
  const { inputId } = (await putRes.json()) as { inputId: string };

  const started = await start(token, randomUUID(), "Deliver verified bytes", {
    inputIds: [inputId],
  });

  expect(started.status, await started.clone().text()).toBe(202);
  const { nativeId: runId } = (await started.json()) as { nativeId: string };

  await releasePrompt(runId, 1);
  await awaitDialog(runId, "WaitingForUser");

  const [msgRow] = await db
    .select({ id: schema.runMessages.id })
    .from(schema.runMessages)
    .where(eq(schema.runMessages.runId, runId));
  const [attBefore] = await db
    .select()
    .from(schema.scratchAttachments)
    .where(eq(schema.scratchAttachments.runId, runId));

  expect(attBefore.sha256).toBe(expectedSha);
  expect(attBefore.runtimeObjectId).toBeTruthy();

  // Start a second real Supervisor instance (Replacement Host B)
  const replacementKey = "replacement-b-" + randomUUID().slice(0, 8);
  const replacementSupervisor = await startRealSupervisor({
    env: {
      MAISTER_STRUCTURED_ASK_FILE_RUNNERS: "claude:claude-sonnet-4-6",
      MAISTER_EXECUTION_HOST_KEY: replacementKey,
      MAISTER_WORKSPACE_DIRECTORIES: JSON.stringify({
        qualification: logDir,
      }),
    },
    fixtureArgs: fixtureArgs(["--steering", "--steer-echo"]),
  });
  const prevAdditional = process.env.MAISTER_ADDITIONAL_EXECUTION_HOSTS;
  const prevSelected = process.env.MAISTER_SELECTED_EXECUTION_HOST_KEY;
  const hosts = createExecutionHosts({ db: db as unknown as Db });
  // Capture superseded Host A client (epoch 1) BEFORE replacement
  const supersededClient = await hosts.forRun(runId);

  try {
    const healthB = (await (
      await fetch(`${replacementSupervisor.url}/health`)
    ).json()) as { host: { hostKey: string } };
    const actualKeyB = healthB.host.hostKey;

    process.env.MAISTER_SELECTED_EXECUTION_HOST_KEY =
      supersededClient.host.hostKey;
    process.env.MAISTER_ADDITIONAL_EXECUTION_HOSTS = JSON.stringify([
      {
        url: replacementSupervisor.url,
        hostKey: actualKeyB,
        displayName: "Replacement Supervisor B",
      },
    ]);
    const regB = await ensureAdditionalExecutionDataPlane(
      configuredAdditionalExecutionEndpoints()[0],
      { db: db as unknown as Db },
    );

    if (regB.status !== "registered") {
      throw new Error(
        "Replacement supervisor B failed registration: " + JSON.stringify(regB),
      );
    }

    // Mint replacement assignment (epoch 2) on Replacement Host B
    const replacementAssignment = await db.transaction(async (tx) =>
      mintAssignment(tx as unknown as Db, {
        runId,
        hostId: regB.host.id,
        reason: "launch",
      }),
    );

    expect(replacementAssignment.epoch).toBeGreaterThan(
      supersededClient.assignment.epoch,
    );

    const replacementClient = await hosts.forRun(runId);

    // Contrast check 1: cross-host rebind of an already-prompted message on Host A onto Host B is refused
    await expect(
      rebindScratchTurnUploadsForEpoch({
        db: db as unknown as Db,
        runId,
        messageId: msgRow.id,
        client: replacementClient,
        executionHosts: hosts,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // 2. True Cross-Host Replacement (Host A superseded -> Replacement Supervisor B receives staged bytes once):
    // Stage a follow-up turn's verified file into SID capture bound to Host B's replacement epoch,
    // verify Superseded Host A cannot publish it, then publish to Replacement Supervisor B and
    // verify exact byte-for-byte SHA-256 readback directly from Replacement Supervisor B!
    const { appendScratchMessage } =
      await import("@/lib/scratch-runs/messages");
    const { persistScratchTurnInputCaptureInTx } =
      await import("@/lib/scratch-runs/launch-commit");
    const {
      abandonScratchTurnInputCapture,
      publishScratchTurnInputCaptureById,
    } = await import("@/lib/scratch-runs/input-publication");
    const { normalizeScratchTurnInputs } =
      await import("@/lib/scratch-runs/canonical-input");

    const replacementMsgId = randomUUID();
    const replacementPayload = Buffer.from(
      "QL-EDGE-EXPW-04-REPLACEMENT-PAYLOAD-" + randomUUID(),
      "utf8",
    );
    const replacementSha = createHash("sha256")
      .update(replacementPayload)
      .digest("hex");
    const replacementItems = normalizeScratchTurnInputs({
      uploadedFiles: [
        {
          fileName: "replacement-check.txt",
          mimeType: "text/plain",
          byteSize: replacementPayload.byteLength,
          bytes: replacementPayload,
        },
      ],
    });
    const [wsRow] = await db
      .select({ id: schema.workspaces.id })
      .from(schema.workspaces)
      .where(eq(schema.workspaces.runId, runId));

    const persistedForHostA = await db.transaction(async (tx) => {
      await appendScratchMessage(tx as unknown as Db, {
        id: replacementMsgId,
        runId,
        role: "user",
        senderUserId: USER_ID,
        content: "Queued for cross-host replacement",
        delivery: "queued",
      });

      return persistScratchTurnInputCaptureInTx(tx as unknown as Db, {
        runId,
        messageId: replacementMsgId,
        turnScopeKey: `message:${replacementMsgId}`,
        actorUserId: USER_ID,
        executionAssignmentId: supersededClient.assignment.id,
        assignmentEpoch: supersededClient.assignment.epoch,
        workspaceId: wsRow.id,
        requestId: randomUUID(),
        requestDigest: replacementSha,
        items: replacementItems,
        now: new Date(),
      });
    });

    const captureIdForHostA = persistedForHostA.captureId;

    if (!captureIdForHostA) {
      throw new Error("Expected staged captureId");
    }

    // Superseded Host A (epoch 1) CANNOT publish once Replacement Host B (epoch 2) is active,
    // and Replacement Host B also fences the stale Host A capture rather than reusing it silently.
    const supersededAttempt = await publishScratchTurnInputCaptureById(
      db as unknown as Db,
      captureIdForHostA,
      { client: supersededClient, executionHosts: hosts },
    );

    expect(supersededAttempt.outcome).toBe("skipped");
    const staleCrossHostAttempt = await publishScratchTurnInputCaptureById(
      db as unknown as Db,
      captureIdForHostA,
      { client: replacementClient, executionHosts: hosts },
    );

    expect(staleCrossHostAttempt.outcome).toBe("skipped");

    // Cleanly abandon the superseded Host A capture through the production lifecycle helper,
    // then admit and publish the turn on active Replacement Host B (epoch 2) without raw SQL.
    await abandonScratchTurnInputCapture(
      db as unknown as Db,
      captureIdForHostA,
      "abandoned",
      "superseded_host",
      { client: supersededClient },
    );

    const replacementTurnMsgId = randomUUID();
    const persistedForHostB = await db.transaction(async (tx) => {
      await appendScratchMessage(tx as unknown as Db, {
        id: replacementTurnMsgId,
        runId,
        role: "user",
        senderUserId: USER_ID,
        content: "Queued on replacement host B",
        delivery: "queued",
      });

      return persistScratchTurnInputCaptureInTx(tx as unknown as Db, {
        runId,
        messageId: replacementTurnMsgId,
        turnScopeKey: `message:${replacementTurnMsgId}`,
        actorUserId: USER_ID,
        executionAssignmentId: replacementAssignment.id,
        assignmentEpoch: replacementAssignment.epoch,
        workspaceId: wsRow.id,
        requestId: randomUUID(),
        requestDigest: replacementSha,
        items: replacementItems,
        now: new Date(),
      });
    });
    const captureIdForHostB = persistedForHostB.captureId;

    if (!captureIdForHostB) {
      throw new Error("Expected staged captureId for replacement host B");
    }

    const pubB = await publishScratchTurnInputCaptureById(
      db as unknown as Db,
      captureIdForHostB,
      { client: replacementClient, executionHosts: hosts },
    );

    expect(pubB.outcome).toBe("published");
    if (pubB.outcome !== "published") throw new Error("Expected published");
    expect(pubB.uploaded).toHaveLength(1);
    const objectIdOnB = pubB.uploaded[0].objectId;

    const awaitObjectAvailable = async (objectId: string) => {
      await expect
        .poll(
          async () => {
            const [row] = await db
              .select({ state: schema.executionRuntimeObjects.state })
              .from(schema.executionRuntimeObjects)
              .where(eq(schema.executionRuntimeObjects.id, objectId));

            return row?.state ?? null;
          },
          { timeout: 15_000, interval: 25 },
        )
        .toBe("available");
    };

    await awaitObjectAvailable(objectIdOnB);

    // Verify exact byte-for-byte SHA-256 readback directly from Replacement Supervisor B!
    const receivedOnB = await readRuntimeObjectContent({
      db: db as unknown as Db,
      runId,
      objectId: objectIdOnB,
    });

    expect(receivedOnB.object.executionHostId).toBe(regB.host.id);
    expect(
      createHash("sha256").update(receivedOnB.content.bytes).digest("hex"),
    ).toBe(replacementSha);
    expect(receivedOnB.content.bytes.byteLength).toBe(
      replacementPayload.byteLength,
    );

    // Transient staging bytes deleted atomically upon verified publication
    const remainingBytes = await db
      .select()
      .from(schema.scratchTurnInputBytes)
      .where(eq(schema.scratchTurnInputBytes.runId, runId));

    expect(remainingBytes).toHaveLength(0);

    // 3. Same-host epoch bump on Replacement Host B (epoch 2 -> epoch 3) via rebindScratchTurnUploadsForEpoch:
    // proves verified bytes rebind cleanly onto epoch 3 once and epoch 2 is fenced!
    const epoch3 = await db.transaction(async (tx) =>
      mintAssignment(tx as unknown as Db, {
        runId,
        hostId: regB.host.id,
        reason: "launch",
      }),
    );

    expect(epoch3.epoch).toBeGreaterThan(replacementAssignment.epoch);
    const clientB3 = await hosts.forRun(runId);

    const rebound = await rebindScratchTurnUploadsForEpoch({
      db: db as unknown as Db,
      runId,
      messageId: replacementTurnMsgId,
      client: clientB3,
      executionHosts: hosts,
    });

    expect(rebound.reboundObjectIds).toHaveLength(1);
    const objectIdOnB3 = rebound.reboundObjectIds[0];

    await awaitObjectAvailable(objectIdOnB3);

    const receivedOnB3 = await readRuntimeObjectContent({
      db: db as unknown as Db,
      runId,
      objectId: objectIdOnB3,
    });

    expect(receivedOnB3.object.executionHostId).toBe(regB.host.id);
    expect(receivedOnB3.object.assignmentEpoch).toBe(epoch3.epoch);
    expect(
      createHash("sha256").update(receivedOnB3.content.bytes).digest("hex"),
    ).toBe(replacementSha);

    // Idempotent second call on epoch 3 reuses verified object without duplicating
    const reboundAgain = await rebindScratchTurnUploadsForEpoch({
      db: db as unknown as Db,
      runId,
      messageId: replacementTurnMsgId,
      client: clientB3,
      executionHosts: hosts,
    });

    expect(reboundAgain.reboundObjectIds).toHaveLength(0);
    expect(reboundAgain.attachments[0].runtimeObjectId).toBe(objectIdOnB3);

    // Superseded epoch 2 client CANNOT rebind once epoch 3 owns the attachment!
    await expect(
      rebindScratchTurnUploadsForEpoch({
        db: db as unknown as Db,
        runId,
        messageId: replacementTurnMsgId,
        client: replacementClient,
        executionHosts: hosts,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  } finally {
    if (prevSelected === undefined) {
      delete process.env.MAISTER_SELECTED_EXECUTION_HOST_KEY;
    } else {
      process.env.MAISTER_SELECTED_EXECUTION_HOST_KEY = prevSelected;
    }
    if (prevAdditional === undefined) {
      delete process.env.MAISTER_ADDITIONAL_EXECUTION_HOSTS;
    } else {
      process.env.MAISTER_ADDITIONAL_EXECUTION_HOSTS = prevAdditional;
    }
    await replacementSupervisor.kill();
  }
}, 120000);

it("persists expired draft cleanup, sweeps overdue bytea in bounded batches, and enforces quotas, caps, peer isolation, placement and aborted PUT audits", async () => {
  const { POST: reserve } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/inputs/route");
  const { PUT: putContent } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/inputs/[uploadId]/content/route");
  const { sweepExpiredScratchInputDrafts } =
    await import("@/lib/scratch-runs/external-input-sweep");

  const token = (
    await issueUserAccessToken(
      {
        ownerUserId: USER_ID,
        name: randomUUID(),
        scopes: ["scratch:read", "scratch:start", "scratch:message"],
      },
      db,
    )
  ).secret;
  const peerToken = (
    await issueUserAccessToken(
      {
        ownerUserId: "peer",
        name: randomUUID(),
        scopes: ["scratch:read", "scratch:start", "scratch:message"],
      },
      db,
    )
  ).secret;
  const uploadCtx = (uploadId: string) => ({
    params: Promise.resolve({ slug: slugOf(), uploadId }),
  });
  const putReq = (
    secret: string,
    uploadId: string,
    bytes: Uint8Array | Buffer,
  ) =>
    new NextRequest(
      "http://localhost/api/v1/ext/projects/" +
        slugOf() +
        "/scratch-runs/inputs/" +
        encodeURIComponent(uploadId) +
        "/content",
      {
        method: "PUT",
        headers: {
          authorization: "Bearer " + secret,
          "Content-Type": "application/octet-stream",
        },
        body: Buffer.from(bytes),
      },
    );

  // 1. Expired draft PUT /content returns 409 upload_expired AND persists status='expired', bytes=NULL
  const expPayload = Buffer.from("expire-on-put-" + randomUUID(), "utf8");
  const expSha = createHash("sha256").update(expPayload).digest("hex");
  const expDraft = (await (
    await reserve(
      request(token, "/inputs", {
        name: "exp-put.txt",
        size: expPayload.byteLength,
        sha256: expSha,
        mediaType: "text/plain",
      }),
      context(),
    )
  ).json()) as { uploadId: string };

  await putContent(
    putReq(token, expDraft.uploadId, expPayload),
    uploadCtx(expDraft.uploadId),
  );
  await testDatabase.pool.query(
    "UPDATE external_scratch_input_drafts SET expires_at = now() - interval '1 minute' WHERE id = $1",
    [expDraft.uploadId],
  );
  const expiredPut = await putContent(
    putReq(token, expDraft.uploadId, expPayload),
    uploadCtx(expDraft.uploadId),
  );

  expect(expiredPut.status).toBe(409);
  expect(await expiredPut.json()).toMatchObject({
    details: { reason: "upload_expired" },
  });
  const [expiredRow] = await db
    .select({
      status: schema.externalScratchInputDrafts.status,
      bytes: schema.externalScratchInputDrafts.bytes,
    })
    .from(schema.externalScratchInputDrafts)
    .where(eq(schema.externalScratchInputDrafts.id, expDraft.uploadId));

  expect(expiredRow).toEqual({ status: "expired", bytes: null });

  // 2. Bounded sweepExpiredScratchInputDrafts reclaims overdue sealed bytea drafts
  const sweepIds: string[] = [];

  for (let i = 0; i < 2; i++) {
    const buf = Buffer.from(`sweep-me-${i}-${randomUUID()}`, "utf8");
    const sha = createHash("sha256").update(buf).digest("hex");
    const d = (await (
      await reserve(
        request(token, "/inputs", {
          name: `sweep-${i}.txt`,
          size: buf.byteLength,
          sha256: sha,
          mediaType: "text/plain",
        }),
        context(),
      )
    ).json()) as { uploadId: string };

    await putContent(putReq(token, d.uploadId, buf), uploadCtx(d.uploadId));
    sweepIds.push(d.uploadId);
  }
  await testDatabase.pool.query(
    "UPDATE external_scratch_input_drafts SET expires_at = now() - interval '2 minutes' WHERE id = ANY($1::text[])",
    [sweepIds],
  );
  const batch1 = await sweepExpiredScratchInputDrafts(db as unknown as Db, {
    batchSize: 1,
  });

  expect(batch1.expired).toBe(1);
  const batch2 = await sweepExpiredScratchInputDrafts(db as unknown as Db, {
    batchSize: 10,
  });

  expect(batch2.expired).toBeGreaterThanOrEqual(1);
  const sweptRows = await testDatabase.pool.query(
    "SELECT status, bytes IS NULL AS cleared FROM external_scratch_input_drafts WHERE id = ANY($1::text[])",
    [sweepIds],
  );

  expect(sweptRows.rows).toEqual([
    { status: "expired", cleared: true },
    { status: "expired", cleared: true },
  ]);

  // 2b. Prune arm deletes finalized rows older than retentionHours once bytes IS NULL
  await testDatabase.pool.query(
    "UPDATE external_scratch_input_drafts SET updated_at = now() - interval '48 hours' WHERE id = ANY($1::text[])",
    [sweepIds],
  );
  const prunedBatch = await sweepExpiredScratchInputDrafts(db as unknown as Db, {
    batchSize: 10,
    retentionHours: 24,
  });

  expect(prunedBatch.pruned).toBeGreaterThanOrEqual(2);
  expect(
    (
      await testDatabase.pool.query(
        "SELECT id FROM external_scratch_input_drafts WHERE id = ANY($1::text[])",
        [sweepIds],
      )
    ).rowCount,
  ).toBe(0);

  // 3. Unsealed draft consumption -> 409 upload_not_sealed
  const unsealedBuf = Buffer.from("never-uploaded", "utf8");
  const unsealedDraft = (await (
    await reserve(
      request(token, "/inputs", {
        name: "unsealed.txt",
        size: unsealedBuf.byteLength,
        sha256: createHash("sha256").update(unsealedBuf).digest("hex"),
        mediaType: "text/plain",
      }),
      context(),
    )
  ).json()) as { uploadId: string };
  const syntheticInputId = "in_unsealed_" + randomUUID().replaceAll("-", "");

  await testDatabase.pool.query(
    "UPDATE external_scratch_input_drafts SET input_id = $1 WHERE id = $2",
    [syntheticInputId, unsealedDraft.uploadId],
  );
  const unsealedLaunch = await start(token, randomUUID(), "try unsealed", {
    inputIds: [syntheticInputId],
  });

  expect(unsealedLaunch.status, await unsealedLaunch.clone().text()).toBe(409);
  expect(await unsealedLaunch.json()).toMatchObject({
    details: { reason: "upload_not_sealed" },
  });

  // 4. >10 files cap (413) and >100 MiB total turn cap (413)
  const elevenIds = Array.from(
    { length: 11 },
    (_, i) => `in_many_${i}_${randomUUID().slice(0, 8)}`,
  );
  const tooManyFiles = await start(token, randomUUID(), "eleven files", {
    inputIds: elevenIds,
  });

  expect(tooManyFiles.status, await tooManyFiles.clone().text()).toBe(413);
  expect(await tooManyFiles.json()).toMatchObject({
    details: { reason: "file_limit_exceeded" },
  });

  const bigChunk = Buffer.alloc(21 * 1024 * 1024, 0x61);
  const bigSha = createHash("sha256").update(bigChunk).digest("hex");
  const bigInputIds: string[] = [];

  for (let i = 0; i < 5; i++) {
    const r = await reserve(
      request(token, "/inputs", {
        name: `big-${i}.bin`,
        size: bigChunk.byteLength,
        sha256: bigSha,
        mediaType: "application/octet-stream",
      }),
      context(),
    );

    expect(r.status, await r.clone().text()).toBe(200);
    const { uploadId } = (await r.json()) as { uploadId: string };
    const p = await putContent(
      putReq(token, uploadId, bigChunk),
      uploadCtx(uploadId),
    );

    expect(p.status, await p.clone().text()).toBe(200);
    bigInputIds.push(((await p.json()) as { inputId: string }).inputId);
  }
  const overTotalCap = await start(token, randomUUID(), "over 100 MiB", {
    inputIds: bigInputIds,
  });

  expect(overTotalCap.status, await overTotalCap.clone().text()).toBe(413);
  expect(await overTotalCap.json()).toMatchObject({
    details: { reason: "file_limit_exceeded" },
  });
  // Expire those 5 big drafts so they do not occupy quota below
  await testDatabase.pool.query(
    "UPDATE external_scratch_input_drafts SET status = 'expired', bytes = NULL, expires_at = now() - interval '1 minute' WHERE input_id = ANY($1::text[])",
    [bigInputIds],
  );

  // 5. Non-author peer cannot reserve a draft targeting USER_ID's runId (404)
  const ownedStart = await start(token, randomUUID(), "peer isolation target");

  expect(ownedStart.status).toBe(202);
  const { nativeId: ownedRunId } = (await ownedStart.json()) as {
    nativeId: string;
  };

  await releasePrompt(ownedRunId, 1);
  await awaitDialog(ownedRunId, "WaitingForUser");
  const peerReserve = await reserve(
    request(peerToken, "/inputs", {
      name: "peer-probe.txt",
      size: 5,
      sha256: createHash("sha256").update("hello").digest("hex"),
      mediaType: "text/plain",
      runId: ownedRunId,
    }),
    context(),
  );

  expect(peerReserve.status, await peerReserve.clone().text()).toBe(404);

  // 6. Unresolved addressed placement returns 503
  const offlineProjectId = randomUUID();
  const offlineSlug = "offline-placement-" + offlineProjectId.slice(0, 8);
  const offlineHostId = randomUUID();

  await db.transaction(async (tx) => {
    const { declareStageDHostRegistryWriter } =
      await import("@/lib/db/stage-d-writer-capability");

    await declareStageDHostRegistryWriter(tx as unknown as Db);
    await tx.insert(schema.executionHosts).values({
      id: offlineHostId,
      hostKey: "ext-offline-" + offlineHostId.slice(0, 8),
      displayName: "Retired Host",
      kind: "outbound",
      transport: { kind: "outbound" },
      readiness: "unavailable",
      retiredAt: new Date(),
    });
  });
  await db.insert(schema.projects).values({
    id: offlineProjectId,
    slug: offlineSlug,
    name: "Offline Placement Project",
    repoPath: join(logDir, "offline-" + offlineProjectId.slice(0, 8)),
    taskKey: "OFF",
    defaultExecutionHostId: offlineHostId,
  });
  await db.insert(schema.projectMembers).values({
    projectId: offlineProjectId,
    userId: USER_ID,
    role: "owner",
  });
  const unresolvedPlacement = await reserve(
    new NextRequest(
      "http://localhost/api/v1/ext/projects/" +
        offlineSlug +
        "/scratch-runs/inputs",
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          "Content-Type": "application/json",
          "Idempotency-Key": randomUUID(),
        },
        body: JSON.stringify({
          name: "offline.txt",
          size: 5,
          sha256: createHash("sha256").update("hello").digest("hex"),
          mediaType: "text/plain",
        }),
      },
    ),
    { params: Promise.resolve({ slug: offlineSlug }) },
  );

  expect(
    unresolvedPlacement.status,
    await unresolvedPlacement.clone().text(),
  ).toBe(503);

  // 7. Aborted PUT stream returns typed error AND writes a token_audit_log row
  const abortDraft = (await (
    await reserve(
      request(token, "/inputs", {
        name: "aborted.bin",
        size: 1024,
        sha256: "e".repeat(64),
        mediaType: "application/octet-stream",
      }),
      context(),
    )
  ).json()) as { uploadId: string };
  const auditBefore = Number(
    (
      await testDatabase.pool.query(
        "SELECT count(*)::int AS n FROM token_audit_log WHERE endpoint = $1",
        [
          "PUT /api/v1/ext/projects/[slug]/scratch-runs/inputs/[uploadId]/content",
        ],
      )
    ).rows[0].n,
  );
  const brokenStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
      controller.error(new Error("client socket reset"));
    },
  });
  const abortedRes = await putContent(
    new NextRequest(
      "http://localhost/api/v1/ext/projects/" +
        slugOf() +
        "/scratch-runs/inputs/" +
        encodeURIComponent(abortDraft.uploadId) +
        "/content",
      {
        method: "PUT",
        headers: {
          authorization: "Bearer " + token,
          "Content-Type": "application/octet-stream",
        },
        body: brokenStream,
        duplex: "half",
      } as ConstructorParameters<typeof NextRequest>[1],
    ),
    uploadCtx(abortDraft.uploadId),
  );

  expect(abortedRes.status, await abortedRes.clone().text()).toBe(400);
  expect(await abortedRes.json()).toMatchObject({
    code: "CONFIG",
    details: { reason: "transfer_interrupted" },
  });
  const auditAfter = Number(
    (
      await testDatabase.pool.query(
        "SELECT count(*)::int AS n FROM token_audit_log WHERE endpoint = $1",
        [
          "PUT /api/v1/ext/projects/[slug]/scratch-runs/inputs/[uploadId]/content",
        ],
      )
    ).rows[0].n,
  );

  expect(auditAfter).toBe(auditBefore + 1);

  // 8. Active draft quota (32 per token) returns 429 upload_quota_exceeded
  const quotaToken = (
    await issueUserAccessToken(
      {
        ownerUserId: USER_ID,
        name: randomUUID(),
        scopes: ["scratch:read", "scratch:start"],
      },
      db,
    )
  ).secret;

  for (let i = 0; i < 32; i++) {
    const r = await reserve(
      request(quotaToken, "/inputs", {
        name: `q-${i}.txt`,
        size: 4,
        sha256: createHash("sha256").update("abcd").digest("hex"),
        mediaType: "text/plain",
      }),
      context(),
    );

    expect(r.status, await r.clone().text()).toBe(200);
  }
  const overQuota = await reserve(
    request(quotaToken, "/inputs", {
      name: "q-33.txt",
      size: 4,
      sha256: createHash("sha256").update("abcd").digest("hex"),
      mediaType: "text/plain",
    }),
    context(),
  );

  expect(overQuota.status, await overQuota.clone().text()).toBe(429);
  expect(await overQuota.json()).toMatchObject({
    code: "BUDGET_EXCEEDED",
    details: { reason: "upload_quota_exceeded" },
  });

  // 8b. Concurrent reservation race under advisory lock enforces exact 32-draft cap
  await testDatabase.pool.query(
    "DELETE FROM external_scratch_input_drafts WHERE owner_user_id = $1",
    [USER_ID],
  );
  const concurrentQuotaResults = await Promise.all(
    Array.from({ length: 35 }, (_, i) =>
      reserve(
        request(quotaToken, "/inputs", {
          name: `race-${i}.txt`,
          size: 4,
          sha256: createHash("sha256").update("abcd").digest("hex"),
          mediaType: "text/plain",
        }),
        context(),
      ),
    ),
  );
  const okCount = concurrentQuotaResults.filter((r) => r.status === 200).length;
  const limitedCount = concurrentQuotaResults.filter(
    (r) => r.status === 429,
  ).length;

  expect(okCount).toBe(32);
  expect(limitedCount).toBe(3);
}, 120000);

it("serializes concurrent PUT /content and concurrent POST /scratch-runs racing for the same sealed inputId", async () => {
  const { POST: reserve } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/inputs/route");
  const { PUT: putContent } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/inputs/[uploadId]/content/route");

  const token = (
    await issueUserAccessToken(
      {
        ownerUserId: USER_ID,
        name: randomUUID(),
        scopes: ["scratch:read", "scratch:start"],
      },
      db,
    )
  ).secret;
  const payload = Buffer.from(
    "concurrent-seal-and-consume-" + randomUUID(),
    "utf8",
  );
  const sha = createHash("sha256").update(payload).digest("hex");
  const { uploadId } = (await (
    await reserve(
      request(token, "/inputs", {
        name: "race.txt",
        size: payload.byteLength,
        sha256: sha,
        mediaType: "text/plain",
      }),
      context(),
    )
  ).json()) as { uploadId: string };
  const makePut = () =>
    putContent(
      new NextRequest(
        "http://localhost/api/v1/ext/projects/" +
          slugOf() +
          "/scratch-runs/inputs/" +
          encodeURIComponent(uploadId) +
          "/content",
        {
          method: "PUT",
          headers: {
            authorization: "Bearer " + token,
            "Content-Type": "application/octet-stream",
          },
          body: Buffer.from(payload),
        },
      ),
      { params: Promise.resolve({ slug: slugOf(), uploadId }) },
    );

  // Concurrent PUT /content with identical valid bytes -> both succeed with same inputId
  const [putA, putB] = await Promise.all([makePut(), makePut()]);

  expect(putA.status, await putA.clone().text()).toBe(200);
  expect(putB.status, await putB.clone().text()).toBe(200);
  const bodyA = (await putA.json()) as { inputId: string };
  const bodyB = (await putB.json()) as { inputId: string };

  expect(bodyA.inputId).toBe(bodyB.inputId);

  // Concurrent POST /scratch-runs racing for the same sealed inputId -> exactly one 202 and one 409
  const [launchA, launchB] = await Promise.all([
    start(token, randomUUID(), "race launch A", { inputIds: [bodyA.inputId] }),
    start(token, randomUUID(), "race launch B", { inputIds: [bodyA.inputId] }),
  ]);
  const sortedStatuses = [launchA.status, launchB.status].sort();

  expect(sortedStatuses).toEqual([202, 409]);
  const winner = launchA.status === 202 ? launchA : launchB;
  const { nativeId: winnerRunId } = (await winner.json()) as {
    nativeId: string;
  };

  await releasePrompt(winnerRunId, 1);
  await awaitDialog(winnerRunId, "WaitingForUser");
  const attachedRows = await db
    .select()
    .from(schema.scratchAttachments)
    .where(eq(schema.scratchAttachments.sha256, sha));

  expect(attachedRows).toHaveLength(1);
  expect(attachedRows[0].runId).toBe(winnerRunId);
}, 120000);

it("does not replay 202 Accepted when recover rolls back after claiming the run", async () => {
  const token = await controllerToken();
  const { GET: get } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/[runId]/route");
  const { POST: recover } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/[runId]/recover/route");

  const started = await start(
    token,
    randomUUID(),
    "crash before recover rollback",
  );

  expect(started.status).toBe(202);
  const { nativeId: runId } = (await started.json()) as { nativeId: string };

  await expect
    .poll(async () => (await adapterCalls(runId, "session/prompt")).length, {
      timeout: 30000,
    })
    .toBe(1);
  process.kill((await adapterCalls(runId, "session/prompt"))[0].pid, "SIGUSR2");
  await awaitDialog(runId, "Crashed");

  const failed = (await (
    await get(request(token, "/" + runId), context(runId))
  ).json()) as { revision: number; attemptId: string };
  const recoverKey = randomUUID();

  // Force respawnScratchSession to fail after claim + rollback the run to Crashed:
  // remove the managed worktree path on disk? Even cleaner: point workspace.removedAt? No —
  // break session.create with an unrecoverable adapter/config fault? Use vi.spyOn on
  // respawnScratchSession? Better: mark the run's runner unavailable or spy on
  // respawnScratchSession to invoke real rollbackScratchClaim and throw!
  const respawnMod = await import("@/lib/scratch-runs/respawn");
  const { MaisterError } = await import("@/lib/errors");
  const respawnSpy = vi
    .spyOn(respawnMod, "respawnScratchSession")
    .mockImplementationOnce(async (args) => {
      await respawnMod.rollbackScratchClaim(
        args.db as unknown as Db,
        args.runId,
        args.assignmentId,
        args.observed,
        args.releaseReason,
      );
      throw new MaisterError("EXECUTOR_UNAVAILABLE", "forced respawn failure");
    });

  let firstRes: Response;

  try {
    firstRes = await recover(
      request(
        token,
        "/" + runId + "/recover",
        {
          expectedRevision: failed.revision,
          attemptId: failed.attemptId,
          prompt: "try resume",
        },
        recoverKey,
      ),
      context(runId),
    );
  } finally {
    respawnSpy.mockRestore();
  }

  expect(firstRes.status, await firstRes.clone().text()).toBe(503);
  const opRows = await testDatabase.pool.query(
    "SELECT status, http_status FROM external_operations WHERE native_receipt_id = $1 AND operation_kind = 'externalScratchRecover'",
    [runId],
  );

  expect(opRows.rows).toHaveLength(1);
  expect(opRows.rows[0].status).toBe("refused");

  // Replaying the same Idempotency-Key must NOT return 202 Accepted
  const replayRes = await recover(
    request(
      token,
      "/" + runId + "/recover",
      {
        expectedRevision: failed.revision,
        attemptId: failed.attemptId,
        prompt: "try resume",
      },
      recoverKey,
    ),
    context(runId),
  );

  expect(replayRes.status).not.toBe(202);
  expect(await replayRes.json()).toMatchObject({ status: "refused" });
}, 120000);

it("reconcileScratchReceipt stays unknown during in-flight recover and settles refused after rollback", async () => {
  const { GET: getOp } =
    await import("@/app/api/v1/ext/operations/[operationId]/route");
  const { secret: token, tokenId } = await issueUserAccessToken(
    {
      ownerUserId: USER_ID,
      name: randomUUID(),
      scopes: ["scratch:read", "scratch:start", "scratch:control"],
    },
    db,
  );
  const started = await start(token, randomUUID(), "reconcile recover");

  expect(started.status).toBe(202);
  const { nativeId: runId } = (await started.json()) as { nativeId: string };

  await releasePrompt(runId, 1);
  await awaitDialog(runId, "WaitingForUser");
  const {
    rows: [priorAssignment],
  } = await testDatabase.pool.query<{
    id: string;
    execution_host_id: string;
    epoch: number;
    placement_reason: string;
  }>(
    `SELECT ea.id, ea.execution_host_id, ea.epoch, ea.placement_reason
     FROM runs r
     JOIN execution_assignments ea ON ea.id = r.execution_assignment_id
     WHERE r.id = $1`,
    [runId],
  );

  // Simulate an in-flight recover receipt: the prior assignment was superseded
  // and a new active assignment was minted with runs.status = 'Running', before
  // session.create succeeds (no run_session or succeeded session.create yet).
  const operationId = randomUUID();
  const newAssignmentId = randomUUID();

  await db.transaction(async (tx) => {
    await tx.execute(
      sql`SET LOCAL maister.execution_host_registry_writer = 'v2'`,
    );
    await tx.execute(
      sql`UPDATE execution_assignments
          SET state = 'superseded', ended_at = now(), updated_at = now()
          WHERE id = ${priorAssignment.id}`,
    );
    await tx.execute(
      sql`INSERT INTO execution_assignments(
            id, run_id, execution_host_id, epoch, state, placement_reason
          ) VALUES (
            ${newAssignmentId}, ${runId}, ${priorAssignment.execution_host_id},
            ${priorAssignment.epoch + 1}, 'active', ${priorAssignment.placement_reason}
          )`,
    );
    await tx
      .update(schema.runs)
      .set({ status: "Running", executionAssignmentId: newAssignmentId })
      .where(eq(schema.runs.id, runId));
  });
  await testDatabase.pool.query(
    `INSERT INTO external_operations(
      id, integration_scope_key, operation_kind, operation_version, destination_key,
      idempotency_key, request_digest, actor_user_id, project_id,
      status, http_status, native_receipt_kind, native_receipt_id, projection, expires_at
    ) VALUES (
      $1, $2, 'externalScratchRecover', 1, $3,
      $4, $5, $6, $7,
      'unknown', 202, 'scratch_run', $8, $9::jsonb, NULL
    )`,
    [
      operationId,
      `token:${tokenId}`,
      `/api/v1/ext/projects/${slugOf()}/scratch-runs/${runId}/recover`,
      `v1:${"a".repeat(64)}`,
      "b".repeat(64),
      USER_ID,
      projectId,
      runId,
      JSON.stringify({ status: "unknown", controlAttempt: priorAssignment.id }),
    ],
  );

  const readOp = () =>
    getOp(
      new NextRequest(
        `http://localhost/api/v1/ext/operations/${operationId}`,
        { headers: { authorization: "Bearer " + token } },
      ),
      { params: Promise.resolve({ operationId }) },
    );

  const inFlightRes = await readOp();

  expect(inFlightRes.status, await inFlightRes.clone().text()).toBe(200);
  expect(await inFlightRes.json()).toMatchObject({
    operationId,
    status: "unknown",
  });

  // After recover rollback releases the new assignment with scratch_recover_rollback
  // and restores the run to Crashed, reconcileScratchReceipt settles to refused.
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`SET LOCAL maister.execution_host_registry_writer = 'v2'`,
    );
    await tx.execute(
      sql`UPDATE execution_assignments
          SET state = 'released', released_reason = 'scratch_recover_rollback', ended_at = now(), updated_at = now()
          WHERE id = ${newAssignmentId}`,
    );
    await tx
      .update(schema.runs)
      .set({ status: "Crashed" })
      .where(eq(schema.runs.id, runId));
  });
  const rolledBackRes = await readOp();

  expect(rolledBackRes.status, await rolledBackRes.clone().text()).toBe(200);
  expect(await rolledBackRes.json()).toMatchObject({
    operationId,
    status: "refused",
  });
}, 120000);

it("IT-EDGE-ISO-21 refuses a new unqualified Scratch allocation and retains the exact external replay", async () => {
  const { secret: token, tokenId } = await issueUserAccessToken(
    {
      ownerUserId: USER_ID,
      name: randomUUID(),
      scopes: ["scratch:read", "scratch:start", "scratch:control"],
    },
    db,
  );
  const { GET: get } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/[runId]/route");
  const { POST: recover } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/[runId]/recover/route");
  const { POST: branch } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/[runId]/branch/route");
  const { POST: reserve } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/inputs/route");
  const { PUT: putContent } =
    await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/inputs/[uploadId]/content/route");
  const bytes = Buffer.from("Keep the approved bytes sealed");
  const draft = await reserve(
    request(token, "/inputs", {
      name: "retained.txt",
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      mediaType: "text/plain",
    }),
    context(),
  );
  expect(draft.status).toBe(200);
  const { uploadId } = await draft.json();
  const sealed = await putContent(
    new NextRequest(
      `http://localhost/api/v1/ext/projects/${slugOf()}/scratch-runs/inputs/${uploadId}/content`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${token}`,
          "Content-Type": "application/octet-stream",
        },
        body: bytes,
      },
    ),
    { params: Promise.resolve({ slug: slugOf(), uploadId }) },
  );
  expect(sealed.status).toBe(200);
  const { inputId } = await sealed.json();
  const key = randomUUID();
  const first = await start(token, key, "Retain this Scratch request");

  expect(first.status, await first.clone().text()).toBe(202);
  const receipt = await first.json();
  const runId = receipt.nativeId as string;
  await releasePrompt(runId, 1);
  await awaitDialog(runId, "WaitingForUser");
  const recoveryStart = await start(
    token,
    randomUUID(),
    "Existing Scratch recovery source",
  );
  expect(recoveryStart.status).toBe(202);
  const failedId = (await recoveryStart.json()).nativeId as string;
  await expect
    .poll(async () => (await adapterCalls(failedId, "session/prompt")).length, {
      timeout: 30_000,
    })
    .toBe(1);
  const [ownedPrompt] = await adapterCalls(failedId, "session/prompt");
  process.kill(ownedPrompt.pid, "SIGUSR2");
  await awaitDialog(failedId, "Crashed");
  const failed = await (
    await get(request(token, "/" + failedId), context(failedId))
  ).json();
  expect(failed.allowedActions).toContain("recover");

  const operations = () =>
    db
      .select({
        id: schema.externalOperations.id,
        runId: schema.externalOperations.nativeReceiptId,
        key: schema.externalOperations.idempotencyKey,
      })
      .from(schema.externalOperations)
      .where(eq(schema.externalOperations.projectId, projectId))
      .orderBy(schema.externalOperations.id);
  const projectRuns = () =>
    db
      .select({
        id: schema.runs.id,
        assignmentId: schema.runs.executionAssignmentId,
      })
      .from(schema.runs)
      .where(eq(schema.runs.projectId, projectId))
      .orderBy(schema.runs.id);
  const hostCommands = () =>
    db
      .select({ id: schema.executionCommands.id })
      .from(schema.executionCommands)
      .orderBy(schema.executionCommands.id);
  const before = {
    operations: await operations(),
    runs: await projectRuns(),
    commands: await hostCommands(),
  };

  const [baseline] = await db
    .select()
    .from(schema.platformRuntimeSettings)
    .where(eq(schema.platformRuntimeSettings.id, "singleton"));
  await db
    .update(schema.platformRuntimeSettings)
    .set({ isolationAdmissionState: "active" })
    .where(eq(schema.platformRuntimeSettings.id, "singleton"));
  await db
    .update(schema.projects)
    .set({
      isolationRevision: sql`${schema.projects.isolationRevision} + 1`,
      isolationPolicy: { required: true, network: "none" },
    })
    .where(eq(schema.projects.id, projectId));
  try {
    const replay = await start(token, key, "Retain this Scratch request");
    expect(replay.status).toBe(202);
    expect(await replay.json()).toEqual(receipt);
    const changed = await start(token, key, "Other content must conflict");
    expect(changed.status).toBe(409);
    expect(await changed.json()).toMatchObject({
      details: { reason: "idempotency_payload_mismatch" },
    });

    const denied = await start(
      token,
      randomUUID(),
      "Requires a qualifying isolated Scratch host",
      {
        inputIds: [inputId],
      },
    );
    expect(denied.status, await denied.clone().text()).toBe(409);
    await expectExternalPostResponse(
      "/api/v1/ext/projects/{slug}/scratch-runs",
      denied,
    );
    expect(await denied.json()).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "launch_isolation_unavailable" },
    });
    const view = await (
      await get(request(token, "/" + runId), context(runId))
    ).json();
    expect(view.allowedActions).toContain("branch");
    const deniedBranch = await branch(
      request(token, "/" + runId + "/branch", {
        expectedRevision: view.revision,
        checkpointId: view.turnId,
        message: "Requires qualifying isolated branch",
      }),
      context(runId),
    );
    expect(deniedBranch.status, await deniedBranch.clone().text()).toBe(409);
    await expectExternalPostResponse(
      "/api/v1/ext/projects/{slug}/scratch-runs/{runId}/branch",
      deniedBranch,
    );
    expect(await deniedBranch.json()).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "launch_isolation_unavailable" },
    });

    const deniedRecovery = await recover(
      request(token, "/" + failedId + "/recover", {
        expectedRevision: failed.revision,
        attemptId: failed.attemptId,
        prompt: "Requires fresh protected admission",
      }),
      context(failedId),
    );
    expect(deniedRecovery.status, await deniedRecovery.clone().text()).toBe(
      409,
    );
    await expectExternalPostResponse(
      "/api/v1/ext/projects/{slug}/scratch-runs/{runId}/recover",
      deniedRecovery,
    );
    expect(await deniedRecovery.json()).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "launch_isolation_unavailable" },
    });
    expect(
      await (
        await get(request(token, "/" + failedId), context(failedId))
      ).json(),
    ).toMatchObject({
      runId: failedId,
      attemptId: failed.attemptId,
      status: "Crashed",
    });
    expect({
      operations: await operations(),
      runs: await projectRuns(),
      commands: await hostCommands(),
    }).toEqual(before);
    const [retained] = await db
      .select()
      .from(schema.externalScratchInputDrafts)
      .where(eq(schema.externalScratchInputDrafts.id, uploadId));
    expect(retained).toMatchObject({
      status: "sealed",
      consumedAt: null,
      bytes,
    });

    await db
      .update(schema.projectTokens)
      .set({ revoked_at: new Date() })
      .where(eq(schema.projectTokens.id, tokenId));
    expect(
      (await start(token, key, "Retain this Scratch request")).status,
    ).toBe(401);
  } finally {
    await db
      .update(schema.projects)
      .set({
        isolationRevision: sql`${schema.projects.isolationRevision} + 1`,
        isolationPolicy: null,
      })
      .where(eq(schema.projects.id, projectId));
    // The one-way writer floor is reset by recreating the disposable fixture row.
    await db.transaction(async (tx) => {
      await tx.execute(sql`TRUNCATE platform_runtime_settings`);
      await tx.insert(schema.platformRuntimeSettings).values(baseline);
    });
  }
});

it(
  "IT-EDGE-ISO-21 enforces Scratch replacement epoch-rebind fences, SHA-256 readback, pre-checkout isolation refusal, and zero process or ACP transfer on a real host",
  async () => {
    const { mintAssignment } = await import(
      "@/lib/execution-host/assignments"
    );
    const { appendScratchMessage } = await import(
      "@/lib/scratch-runs/messages"
    );
    const { rebindScratchTurnUploadsForEpoch } = await import(
      "@/lib/scratch-runs/epoch-rebind"
    );
    const { createExecutionHosts } = await import(
      "@/lib/execution-host/client"
    );
    const { readRuntimeObjectContent } = await import(
      "@/lib/execution-host/runtime-objects"
    );
    const { POST: reserve } = await import(
      "@/app/api/v1/ext/projects/[slug]/scratch-runs/inputs/route"
    );
    const { PUT: putContent } = await import(
      "@/app/api/v1/ext/projects/[slug]/scratch-runs/inputs/[uploadId]/content/route"
    );

    const { secret: token } = await issueUserAccessToken(
      {
        ownerUserId: USER_ID,
        name: randomUUID(),
        scopes: ["scratch:read", "scratch:start", "scratch:control"],
      },
      db,
    );

    const payload = Buffer.from(
      `epoch-rebind-verified-${randomUUID()}`,
      "utf8",
    );
    const expectedSha = createHash("sha256").update(payload).digest("hex");
    const draftRes = await reserve(
      request(token, "/inputs", {
        name: "rebind-proof.txt",
        size: payload.byteLength,
        sha256: expectedSha,
        mediaType: "text/plain",
      }),
      context(),
    );

    expect(draftRes.status, await draftRes.clone().text()).toBe(200);
    const { uploadId } = (await draftRes.json()) as { uploadId: string };
    const putRes = await putContent(
      new NextRequest(
        `http://localhost/api/v1/ext/projects/${slugOf()}/scratch-runs/inputs/${uploadId}/content`,
        {
          method: "PUT",
          headers: {
            authorization: `Bearer ${token}`,
            "Content-Type": "application/octet-stream",
          },
          body: payload,
        },
      ),
      { params: Promise.resolve({ slug: slugOf(), uploadId }) },
    );

    expect(putRes.status, await putRes.clone().text()).toBe(200);
    const { inputId } = (await putRes.json()) as { inputId: string };

    const startRes = await start(token, randomUUID(), "Initial epoch turn", {
      inputIds: [inputId],
    });

    expect(startRes.status, await startRes.clone().text()).toBe(202);
    const { nativeId: runId } = (await startRes.json()) as {
      nativeId: string;
    };

    await releasePrompt(runId, 1);
    await awaitDialog(runId, "WaitingForUser");

    const [runRow] = await db
      .select()
      .from(schema.runs)
      .where(eq(schema.runs.id, runId));

    expect(runRow.executionAssignmentId).toBeTruthy();
    const epoch1Id = runRow.executionAssignmentId!;
    const [epoch1Assignment] = await db
      .select()
      .from(schema.executionAssignments)
      .where(eq(schema.executionAssignments.id, epoch1Id));

    expect(epoch1Assignment.epoch).toBe(1);
    const [wsRow] = await db
      .select()
      .from(schema.workspaces)
      .where(eq(schema.workspaces.runId, runId));

    expect(wsRow).toBeTruthy();

    const [completedMsg] = await db
      .select()
      .from(schema.runMessages)
      .where(eq(schema.runMessages.runId, runId));
    const [origAttachment] = await db
      .select()
      .from(schema.scratchAttachments)
      .where(eq(schema.scratchAttachments.runId, runId));

    expect(origAttachment?.runtimeObjectId).toBeTruthy();
    const epoch1ObjId = origAttachment.runtimeObjectId!;

    // Fence epoch 1 & mint replacement epoch 2 assignment on the same Run.
    const epoch2Assignment = await db.transaction(async (tx) =>
      mintAssignment(tx as unknown as Db, {
        runId,
        hostId: epoch1Assignment.executionHostId,
        reason: "launch",
      }),
    );
    const epoch2Id = epoch2Assignment.id;

    expect(epoch2Assignment.epoch).toBe(2);

    // Queue a fresh unsent message targeting epoch1ObjId for replacement transfer.
    const rebindMessageId = randomUUID();
    const rebindAttachmentId = randomUUID();

    await db.transaction(async (tx) => {
      await appendScratchMessage(tx as unknown as Db, {
        id: rebindMessageId,
        runId,
        role: "user",
        senderUserId: USER_ID,
        content: "Resumed replacement turn",
        delivery: "queued",
      });
    });
    await db.insert(schema.scratchAttachments).values({
      id: rebindAttachmentId,
      runId,
      messageId: rebindMessageId,
      kind: origAttachment.kind,
      label: origAttachment.label,
      value: epoch1ObjId,
      ordinal: 0,
      runtimeObjectId: epoch1ObjId,
      fileName: origAttachment.fileName,
      mimeType: origAttachment.mimeType,
      byteSize: payload.byteLength,
      sha256: expectedSha,
    });

    const hostsApi = createExecutionHosts({ db: db as unknown as Db });
    const oldClient = await hostsApi.forAssignment({ id: epoch1Id });
    const newClient = await hostsApi.forAssignment({ id: epoch2Id });

    // 1. Downgraded / revoked sender grant is refused before any transfer.
    await db
      .update(schema.projectMembers)
      .set({ role: "viewer" })
      .where(
        and(
          eq(schema.projectMembers.projectId, projectId),
          eq(schema.projectMembers.userId, USER_ID),
        ),
      );
    try {
      await expect(
        rebindScratchTurnUploadsForEpoch({
          db: db as unknown as Db,
          runId,
          messageId: rebindMessageId,
          client: newClient,
          executionHosts: hostsApi,
        }),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    } finally {
      await db
        .update(schema.projectMembers)
        .set({ role: "owner" })
        .where(
          and(
            eq(schema.projectMembers.projectId, projectId),
            eq(schema.projectMembers.userId, USER_ID),
          ),
        );
    }

    // 2. Completed / sent turn refuses with unsafe_to_retry.
    await expect(
      rebindScratchTurnUploadsForEpoch({
        db: db as unknown as Db,
        runId,
        messageId: completedMsg.id,
        client: newClient,
        executionHosts: hostsApi,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "unsafe_to_retry" },
    });

    // Confirm zero epoch-2 objects were created by any of the refusals above.
    expect(
      await db
        .select({ id: schema.executionRuntimeObjects.id })
        .from(schema.executionRuntimeObjects)
        .where(
          and(
            eq(schema.executionRuntimeObjects.runId, runId),
            eq(schema.executionRuntimeObjects.assignmentEpoch, 2),
          ),
        ),
    ).toEqual([]);

    // 3. Approved replacement republishes only authorized input, verifies SHA-256 readback,
    // preserves Run & message identity, and transfers zero process / ACP handle / prompt continuation.
    const rebound = await rebindScratchTurnUploadsForEpoch({
      db: db as unknown as Db,
      runId,
      messageId: rebindMessageId,
      client: newClient,
      executionHosts: hostsApi,
    });

    expect(rebound.reboundObjectIds).toHaveLength(1);
    const targetObjId = rebound.reboundObjectIds[0]!;

    expect(targetObjId).not.toBe(epoch1ObjId);
    await expect
      .poll(
        async () => {
          const [row] = await db
            .select()
            .from(schema.executionRuntimeObjects)
            .where(eq(schema.executionRuntimeObjects.id, targetObjId));

          return row;
        },
        { timeout: 10000, interval: 100 },
      )
      .toMatchObject({
        runId,
        executionAssignmentId: epoch2Id,
        assignmentEpoch: 2,
        state: "available",
        sha256: expectedSha,
      });
    const readback = await readRuntimeObjectContent({
      db: db as unknown as Db,
      runId,
      objectId: targetObjId,
    });
    const readbackSha = createHash("sha256")
      .update(readback.content.bytes)
      .digest("hex");

    expect(readbackSha).toBe(expectedSha);

    // Idempotent second call on epoch 2 reuses verified object without duplicating.
    const reboundReplay = await rebindScratchTurnUploadsForEpoch({
      db: db as unknown as Db,
      runId,
      messageId: rebindMessageId,
      client: newClient,
      executionHosts: hostsApi,
    });

    expect(reboundReplay.reboundObjectIds).toEqual([]);
    expect(reboundReplay.attachments[0]?.runtimeObjectId).toBe(targetObjId);

    // 4. Old epoch client is fenced cleanly once replacement epoch 2 owns the attachment.
    await expect(
      rebindScratchTurnUploadsForEpoch({
        db: db as unknown as Db,
        runId,
        messageId: rebindMessageId,
        client: oldClient,
        executionHosts: hostsApi,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const [updatedRun] = await db
      .select({ id: schema.runs.id, assignmentId: schema.runs.executionAssignmentId })
      .from(schema.runs)
      .where(eq(schema.runs.id, runId));

    expect(updatedRun).toEqual({ id: runId, assignmentId: epoch2Id });
    expect(
      await db
        .select()
        .from(schema.runSessionIncarnations)
        .where(eq(schema.runSessionIncarnations.executionAssignmentId, epoch2Id)),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(schema.executionCommands)
        .where(
          and(
            eq(schema.executionCommands.runId, runId),
            eq(schema.executionCommands.assignmentEpoch, 2),
          ),
        ),
    ).toSatisfy((rows: Array<{ kind: string }>) =>
      rows.every(
        (cmd) =>
          cmd.kind !== "session.create" && cmd.kind !== "session.prompt",
      ),
    );

    // 6. Real host pre-checkout refusal under required isolation.
    const { mkdtemp: mkdtempFs, mkdir: mkdirFs, realpath: realpathFs } =
      await import("node:fs/promises");
    const bootHostForPlatform = async (
      hostRoot: string,
      hostRunnerId: string,
      hostRepo: string,
    ): Promise<{
      url: string;
      capability: { hostKey: string; bootId: string; storeId: string };
      launches: () => number;
      stop: () => Promise<void>;
    }> => {
      if (process.platform === "darwin") {
        const nativeHostModule = fileURLToPath(
          new URL(
            "../../../../../test-support/darwin-isolation/host.mts",
            import.meta.url,
          ),
        );
        const { bootNativeHost } = (await import(
          /* @vite-ignore */ nativeHostModule
        )) as {
          bootNativeHost: (
            root: string,
            runnerId: string,
          ) => Promise<{
            url: string;
            capability: { hostKey: string; bootId: string; storeId: string };
            launches: () => number;
            stop: () => Promise<void>;
          }>;
        };

        return bootNativeHost(hostRoot, hostRunnerId);
      }
      const { startRealSupervisor } = await import(
        "@/test-support/real-supervisor"
      );
      const stateDir = join(hostRoot, "db");
      const sup = await startRealSupervisor({
        runtimeRoot: join(hostRoot, "runtime"),
        stateDir,
        workspaceRoots: [join(hostRoot, "worktrees"), hostRepo],
        fixtureAdapters: ["codex"],
      });
      const capResponse = await fetch(new URL("/capabilities", sup.url), {
        headers: { "x-maister-capability-profile": "2" },
      });

      expect(capResponse.ok).toBe(true);
      const capabilities = (await capResponse.json()) as {
        identity: { hostKey: string; bootId: string; storeId: string };
      };

      expect(capabilities.identity).toMatchObject({
        hostKey: expect.any(String),
        bootId: expect.any(String),
        storeId: expect.any(String),
      });
      const stateDbPath = join(stateDir, "state.sqlite");

      return {
        url: sup.url,
        capability: capabilities.identity,
        launches: () => {
          const hostDb = new DatabaseSync(stateDbPath, { readOnly: true });

          try {
            const row = hostDb
              .prepare(
                "SELECT COUNT(*) AS count FROM command_receipts WHERE kind IN ('session.create', 'workspace.run') AND phase IN ('accepted', 'completed')",
              )
              .get() as { count: number };

            return Number(row.count);
          } finally {
            hostDb.close();
          }
        },
        stop: () => sup.stop(),
      };
    };
    const { ensurePrimaryExecutionDataPlane } = await import(
      "@/lib/execution-host/event-plane"
    );
    const { declareExecutionHostRegistryWriter } = await import(
      "@/lib/db/stage-d-writer-capability"
    );
    const { projectRunnerRevision } = await import(
      "@/lib/acp-runners/readiness"
    );
    const { initRepo } = await import("@/test-support/git-fixture");

    const nativeRoot = await realpathFs(
      await mkdtempFs("/tmp/ms-scratch-t33."),
    );
    const nativeRunnerId = randomUUID();
    const nativeRepo = await initRepo(join(nativeRoot, "repo"));

    await mkdirFs(join(nativeRoot, "worktrees"), { recursive: true });
    await mkdirFs(join(nativeRoot, "runtime"), { recursive: true });

    const [baselineSettings] = await db
      .select()
      .from(schema.platformRuntimeSettings)
      .where(eq(schema.platformRuntimeSettings.id, "singleton"));
    const [baselineProject] = await db
      .select({
        defaultExecutionHostId: schema.projects.defaultExecutionHostId,
        defaultRunnerId: schema.projects.defaultRunnerId,
        isolationRevision: schema.projects.isolationRevision,
        isolationPolicy: schema.projects.isolationPolicy,
      })
      .from(schema.projects)
      .where(eq(schema.projects.id, projectId));

    vi.stubEnv("DB_URL", testDatabase.container.getConnectionUri());
    vi.stubEnv(
      "MAISTER_WORKSPACE_REPOSITORIES",
      JSON.stringify({ [projectId]: nativeRepo }),
    );
    vi.stubEnv("MAISTER_WORKTREES_ROOT", join(nativeRoot, "worktrees"));
    vi.stubEnv("MAISTER_RUNTIME_ROOT", join(nativeRoot, "runtime"));

    const nativeHost = await bootHostForPlatform(
      nativeRoot,
      nativeRunnerId,
      nativeRepo,
    );
    const nativeWorker = startProjectionWorker({
      db: db as unknown as Db,
      projectors: canonicalProjectors,
    });

    try {
      resetRegistrarStateForTests();
      resetResolverForTests();
      vi.stubEnv(
        "MAISTER_SELECTED_EXECUTION_HOST_KEY",
        nativeHost.capability.hostKey,
      );
      vi.stubEnv("MAISTER_SUPERVISOR_URL", nativeHost.url);

      await db
        .insert(schema.platformAcpRunners)
        .values(
          testPlatformRunnerRow(
            nativeRunnerId,
            "codex",
          ) as typeof schema.platformAcpRunners.$inferInsert,
        );
      await db.transaction(async (tx) => {
        await declareExecutionHostRegistryWriter(tx as unknown as Db);
        await tx
          .update(schema.executionHosts)
          .set({ retiredAt: new Date() })
          .where(
            and(
              eq(schema.executionHosts.kind, "local_direct"),
              isNull(schema.executionHosts.retiredAt),
            ),
          );
      });

      const registered = await ensurePrimaryExecutionDataPlane({
        db: db as unknown as Db,
        refreshDirectRunners: false,
      });

      expect(registered.status).toBe("registered");
      if (registered.status !== "registered")
        throw new Error("Expected native host registration");
      const [nativeRunner] = await db
        .select()
        .from(schema.platformAcpRunners)
        .where(eq(schema.platformAcpRunners.id, nativeRunnerId));

      await db.transaction(async (tx) => {
        await declareExecutionHostRegistryWriter(tx as unknown as Db);
        await tx
          .update(schema.executionHosts)
          .set({
            capabilities: {
              ...registered.host.capabilities,
              directProjectRunners: {
                checkedAt: new Date().toISOString(),
                revisions: {
                  [nativeRunner.id]: projectRunnerRevision(nativeRunner),
                },
              },
            },
          })
          .where(eq(schema.executionHosts.id, registered.host.id));
      });
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL maister.isolation_writer = 'v1'`);
        await tx
          .update(schema.platformRuntimeSettings)
          .set({
            isolationAdmissionState: "active",
            defaultRunnerId: nativeRunnerId,
          })
          .where(eq(schema.platformRuntimeSettings.id, "singleton"));
        await tx
          .update(schema.projects)
          .set({
            defaultExecutionHostId: registered.host.id,
            defaultRunnerId: nativeRunnerId,
            isolationRevision: sql`${schema.projects.isolationRevision} + 1`,
            isolationPolicy: { required: true, network: "none" },
          })
          .where(eq(schema.projects.id, projectId));
      });

      const deniedNative = await start(
        token,
        randomUUID(),
        "Pre-checkout refused on Darwin host",
      );

      expect(deniedNative.status).toBe(409);
      expect(await deniedNative.json()).toMatchObject({
        code: "PRECONDITION",
        details: { reason: "launch_isolation_unavailable" },
      });
      expect(nativeHost.launches()).toBe(0);
    } finally {
      await stopRuntimeEventConsumers().catch(() => {});
      await nativeWorker.stop().catch(() => {});
      await nativeHost.stop().catch(() => {});
      resetRegistrarStateForTests();
      resetResolverForTests();
      try {
        await db.transaction(async (tx) => {
          const [cur] = await tx
            .select({
              isolationRevision: schema.projects.isolationRevision,
              isolationPolicy: schema.projects.isolationPolicy,
            })
            .from(schema.projects)
            .where(eq(schema.projects.id, projectId));

          await tx.execute(sql`SET LOCAL maister.isolation_writer = 'v1'`);
          await tx
            .update(schema.projects)
            .set({
              defaultExecutionHostId: baselineProject.defaultExecutionHostId,
              defaultRunnerId: baselineProject.defaultRunnerId,
              ...(cur && cur.isolationPolicy !== null
                ? {
                    isolationRevision: cur.isolationRevision + 1n,
                    isolationPolicy: null,
                  }
                : {}),
            })
            .where(eq(schema.projects.id, projectId));
          if (baselineSettings.isolationAdmissionState !== "active") {
            await tx.execute(sql`TRUNCATE platform_runtime_settings`);
            await tx
              .insert(schema.platformRuntimeSettings)
              .values(baselineSettings);
          }
        });
      } finally {
        vi.unstubAllEnvs();
        await rm(nativeRoot, { recursive: true, force: true }).catch(() => {});
      }
    }
  },
  90_000,
);
