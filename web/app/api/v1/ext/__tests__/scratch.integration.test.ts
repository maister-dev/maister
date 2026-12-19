import type { Db } from "@/lib/execution-host/db";
import type { ProjectionWorker } from "@/lib/execution-host/events/projection-worker";
import type { RealSupervisor } from "@/test-support/real-supervisor";
import type { SupervisorFaultProxy } from "@/test-support/supervisor-fault-proxy";

import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { eq } from "drizzle-orm";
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
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import {
  startRealSupervisor,
  useRealSupervisorUrl,
} from "@/test-support/real-supervisor";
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
    expect([400, 409, 422]).toContain(
      (await start(token, key, "Ask once", extra)).status,
    );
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
  expect(
    (
      await list(
        request(other, "?limit=1&cursor=" + page.nextCursor),
        context(),
      )
    ).status,
  ).toBe(409);
  await db
    .update(schema.projects)
    .set({ archivedAt: new Date() })
    .where(eq(schema.projects.id, projectId));
  try {
    expect([403, 404, 409]).toContain((await start(token, key)).status);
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
  const {GET:operation}=await import("@/app/api/v1/ext/operations/[operationId]/route");
  const lookup=()=>operation(new NextRequest("http://localhost/api/v1/ext/operations/"+receipt.operationId,{headers:{authorization:"Bearer "+token}}),{params:Promise.resolve({operationId:receipt.operationId})});
  expect((await lookup()).status).toBe(200);
  await db.update(schema.scratchRuns).set({personalMemoryProtectedAt:new Date()}).where(eq(schema.scratchRuns.runId,runId));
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
  await expect.poll(async () => {
    const result = await testDatabase.pool.query(
      "SELECT 1 FROM run_messages m JOIN execution_commands c ON c.run_id=m.run_id WHERE m.run_id=$1 AND m.role='assistant' AND m.content LIKE $2 AND c.kind='session.prompt' AND c.state='accepted'",
      [live, "%" + PRE_HOLD + "%"],
    );

    return result.rowCount;
  }, { timeout: 30000 }).toBe(1);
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
    (await putContent(putReq(secondPat, draft1.uploadId, launchBytes), uploadCtx(draft1.uploadId)))
      .status,
  ).toBe(404);

  // Wrong content-type -> 415, wrong digest -> 422, wrong size -> 422
  expect(
    (
      await putContent(
        putReq(fullToken, draft1.uploadId, launchBytes, "text/plain"),
        uploadCtx(draft1.uploadId),
      )
    ).status,
  ).toBe(415);
  expect(
    (
      await putContent(
        putReq(
          fullToken,
          draft1.uploadId,
          Buffer.alloc(launchBytes.byteLength, 0x42),
        ),
        uploadCtx(draft1.uploadId),
      )
    ).status,
  ).toBe(422);
  expect(
    (
      await putContent(
        putReq(fullToken, draft1.uploadId, Buffer.from("short")),
        uploadCtx(draft1.uploadId),
      )
    ).status,
  ).toBe(422);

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
  const started = await start(fullToken, launchKeyOp, "Inspect attached launch file", {
    inputIds: [sealed1.inputId],
  });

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

  // Inject lost file transfer ACK on Supervisor runtime-object content PUT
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

  let sentMsgId: string | undefined;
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
  if (firstSend.status === 202) {
    sentMsgId = (await firstSend.json()).nativeId;
  } else {
    // Lost transfer ack failed before commit; draft remained sealed and retry succeeds
    expect([409, 502, 503]).toContain(firstSend.status);
    const retrySend = await send(
      request(msgOnlyToken, "/" + runId + "/messages", sendBody, followMsgKey),
      context(runId),
    );

    expect(retrySend.status, await retrySend.clone().text()).toBe(202);
    sentMsgId = (await retrySend.json()).nativeId;
  }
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
  const expLaunch = await start(
    fullToken,
    randomUUID(),
    "Try expired input",
    { inputIds: [expSealed.inputId] },
  );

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
      } as unknown as typeof schema.executionHostObservations.$inferInsert["descriptor"],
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

  expect(withinSingleWindow.status, await withinSingleWindow.clone().text()).toBe(
    200,
  );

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
    const { publishScratchTurnInputCaptureById } =
      await import("@/lib/scratch-runs/input-publication");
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

    // Superseded Host A (epoch 1) CANNOT publish once Replacement Host B (epoch 2) is active!
    const supersededAttempt = await publishScratchTurnInputCaptureById(
      db as unknown as Db,
      captureIdForHostA,
      { client: supersededClient, executionHosts: hosts },
    );

    expect(supersededAttempt.outcome).toBe("skipped");

    // Re-target staged capture to active Replacement Host B (epoch 2) and publish once
    await db
      .update(schema.scratchTurnInputCaptures)
      .set({
        executionAssignmentId: replacementAssignment.id,
        assignmentEpoch: replacementAssignment.epoch,
      })
      .where(eq(schema.scratchTurnInputCaptures.id, captureIdForHostA));

    const pubB = await publishScratchTurnInputCaptureById(
      db as unknown as Db,
      captureIdForHostA,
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
      messageId: replacementMsgId,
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
      messageId: replacementMsgId,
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
        messageId: replacementMsgId,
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
