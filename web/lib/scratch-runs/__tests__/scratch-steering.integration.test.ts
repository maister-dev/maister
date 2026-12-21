// ADR-182 Phase 4 (T4.1–T4.4): a scratch dialog accepts a message while its
// agent is busy — steered into the running turn when the session advertised
// steering, queued for the next turn otherwise — against a real Postgres and a
// REAL supervisor. The mock adapter holds every prompt until SIGUSR1
// (`--controlled-prompt`) after emitting assistant text (`--pre-hold-text`),
// so the tests decide when a turn ends; steer requests pass through the fault
// proxy so a test can hold one while the turn moves on.

import type { Db } from "@/lib/execution-host/db";
import type { ProjectionWorker } from "@/lib/execution-host/events/projection-worker";
import type { RealSupervisor } from "@/test-support/real-supervisor";
import type { ScratchLaunchInput } from "@/lib/scratch-runs/types";
import type { SupervisorFaultProxy } from "@/test-support/supervisor-fault-proxy";

import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { and, asc, eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { NextRequest } from "next/server";
import sharp from "sharp";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

import * as schema from "@/lib/db/schema";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { issueLibrarianTurnToken } from "@/lib/librarian/authority";
import { canonicalProjectors } from "@/lib/execution-host/events/projection-runtime";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { defaultTransport } from "@/lib/execution-host/default-transport";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";
import { appendRunMessage } from "@/lib/execution-host/events/run-message-store";
import { captureScratchCheckpoint } from "@/lib/flows/graph/workspace-checkpoint";
import { readScratchCheckpointHistory } from "@/lib/scratch-runs/turn-checkpoint";
import { appendScratchMessage } from "@/lib/scratch-runs/messages";
import { readOffPageScratchAsk } from "@/lib/scratch-runs/off-page-ask";
import { startProjectionWorker } from "@/lib/execution-host/events/projection-worker";
import { stopRuntimeEventConsumers } from "@/lib/execution-host/events/consumer";
import { resetRegistrarStateForTests } from "@/lib/execution-host/registrar";
import { resetResolverForTests } from "@/lib/execution-host/resolver";
import { seedLibrarianTurn } from "@/test-support/librarian-seed";
import { issueLivePreviewCapture } from "@/lib/product-workspace/live-preview-capture";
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
const USER_ID = "scratch-steering-user";
const PRE_HOLD = "before the steer";

vi.mock("@/lib/db/client", () => ({
  getDb: () => db,
  closeDb: async () => {},
}));
const MOCK_SESSION_USER = {
  id: USER_ID,
  email: "scratch@test",
  role: "admin" as const,
  accountStatus: "active" as const,
  mustChangePassword: false,
};

vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  requireActiveSession: vi.fn(async () => MOCK_SESSION_USER),
  requireProjectAction: vi.fn(async () => ({
    user: MOCK_SESSION_USER,
    role: "owner" as const,
  })),
  requireProjectActionForUser: vi.fn(async () => ({
    user: MOCK_SESSION_USER,
    role: "owner" as const,
  })),
}));

type Service = typeof import("@/lib/scratch-runs/service");

let service: Service;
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
  testDatabase = await startMainPostgresTestDb({
    databaseName: "scratch_steering",
  });
  db = testDatabase.db;
  logDir = await mkdtemp(join(tmpdir(), "scratch-steering-"));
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
  service = await import("@/lib/scratch-runs/service");
  for (const key of [
    "DB_URL",
    "MAISTER_RUNTIME_ROOT",
    "MAISTER_WORKTREES_ROOT",
    "MAISTER_MAX_CONCURRENT_RUNS",
  ])
    savedEnv[key] = process.env[key];
  process.env.DB_URL = testDatabase.container.getConnectionUri();
  // Every test leaves its dialog open (a live run): the file outgrows the
  // default cap of 6.
  process.env.MAISTER_MAX_CONCURRENT_RUNS = "64";
  process.env.MAISTER_RUNTIME_ROOT = join(supervisor.runtimeRoot, "runtime");
  process.env.MAISTER_WORKTREES_ROOT = join(
    supervisor.runtimeRoot,
    "worktrees",
  );

  const repo = await mkdtemp(join(supervisor.runtimeRoot, "repo-"));
  const runnerId = randomUUID();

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
}, 240_000);

afterAll(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await stopRuntimeEventConsumers();
  restoreUrl();
  await proxy?.close();
  await worker?.stop();
  await supervisor?.kill();
  await testDatabase?.stop();
  await rm(logDir, { recursive: true, force: true });
});

async function restartSupervisor(extra: string[]): Promise<void> {
  supervisor = await supervisor.restart({
    port: supervisor.port,
    fixtureArgs: fixtureArgs(extra),
  });
  resetRegistrarStateForTests();
  resetResolverForTests();
}

function launchBody(prompt: string): ScratchLaunchInput {
  return {
    projectId,
    baseBranch: "main",
    prompt,
    reasoningEffort: "high",
    attachments: [],
  };
}

// The launch awaits its own first turn, which the adapter holds: run it in
// the background and hand back the run id as soon as the run exists.
async function launchHeld(
  prompt: string,
  input?: Pick<ScratchLaunchInput, "launchKey" | "productSource">,
): Promise<{
  runId: string;
  done: Promise<unknown>;
}> {
  const staged = service.launchScratchRunStaged({
    body: { ...launchBody(prompt), ...input },
    userId: USER_ID,
  });
  let runId: string | null = null;
  const done = (async () => {
    for (;;) {
      const step = await staged.next();

      if (step.done) return step.value;
    }
  })();

  await expect
    .poll(
      async () => {
        const rows = await db
          .select({ id: schema.runs.id })
          .from(schema.runs)
          .where(
            and(
              eq(schema.runs.projectId, projectId),
              eq(schema.runs.runKind, "scratch"),
            ),
          );

        runId =
          rows.map((run) => run.id).find((id) => !launched.has(id)) ?? null;

        return runId;
      },
      { timeout: 30_000, interval: 25 },
    )
    .not.toBeNull();
  launched.add(runId as unknown as string);

  return { runId: runId as unknown as string, done };
}

const launched = new Set<string>();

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
  } catch {
    return [];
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

async function prompts(runId: string) {
  return db
    .select()
    .from(schema.executionCommands)
    .where(
      and(
        eq(schema.executionCommands.runId, runId),
        eq(schema.executionCommands.kind, "session.prompt"),
      ),
    )
    .orderBy(asc(schema.executionCommands.createdAt));
}

async function steers(runId: string) {
  return db
    .select()
    .from(schema.executionCommands)
    .where(
      and(
        eq(schema.executionCommands.runId, runId),
        eq(schema.executionCommands.kind, "session.steer"),
      ),
    );
}

async function userRows(runId: string) {
  return db
    .select()
    .from(schema.runMessages)
    .where(
      and(
        eq(schema.runMessages.runId, runId),
        eq(schema.runMessages.role, "user"),
      ),
    )
    .orderBy(asc(schema.runMessages.sequence));
}

async function row(messageId: string) {
  const [message] = await db
    .select()
    .from(schema.runMessages)
    .where(eq(schema.runMessages.id, messageId));

  return message;
}

// The first turn is running and its text before the hold is projected: the
// operator has seen it when they type.
async function runningTurn(runId: string): Promise<void> {
  await expect
    .poll(async () => (await prompts(runId)).map((command) => command.state), {
      timeout: 45_000,
      interval: 25,
    })
    .toEqual(["accepted"]);
  await expect
    .poll(async () => (await adapterCalls(runId, "session/prompt")).length, {
      timeout: 15_000,
      interval: 25,
    })
    .toBe(1);
  await expect
    .poll(
      async () =>
        (
          await db
            .select({ id: schema.runMessages.id })
            .from(schema.runMessages)
            .where(
              and(
                eq(schema.runMessages.runId, runId),
                eq(schema.runMessages.role, "assistant"),
                eq(schema.runMessages.content, PRE_HOLD),
              ),
            )
        ).length,
      { timeout: 15_000, interval: 25 },
    )
    .toBe(1);
}

async function dialog(runId: string): Promise<Array<[string, string]>> {
  const rows = await db
    .select()
    .from(schema.runMessages)
    .where(eq(schema.runMessages.runId, runId))
    .orderBy(asc(schema.runMessages.sequence));

  return rows
    .filter(
      (message) => message.role === "user" || message.role === "assistant",
    )
    .map((message) => [message.role, message.content]);
}

function send(runId: string, content: string) {
  return service.sendScratchUserMessage({
    runId,
    body: { content, attachments: [] },
  });
}

// A proxy rule that matches only this run's steers, so a rule a failed test
// left armed cannot capture the next test's steer.
async function steerPath(runId: string): Promise<RegExp> {
  let hostSessionId: string | null = null;

  await expect
    .poll(
      async () => {
        const [session] = await db
          .select({ hostSessionId: schema.runSessions.hostSessionId })
          .from(schema.runSessions)
          .where(eq(schema.runSessions.runId, runId));

        hostSessionId = session?.hostSessionId ?? null;

        return hostSessionId;
      },
      { timeout: 30_000, interval: 25 },
    )
    .not.toBeNull();

  return new RegExp(`^/sessions/${hostSessionId}/steer$`);
}

// A manager that dies in its retry backoff: the wait never ends, so nothing
// after an unknown outcome runs in this process.
function managerDyingInBackoff() {
  return createExecutionHosts({
    db: db as unknown as Db,
    sleep: () => new Promise<void>(() => {}),
  });
}

function recover() {
  return recoverExecutionCommands({
    db: db as unknown as Db,
    transport: defaultTransport(),
    graceMs: 0,
  });
}

describe("scratch message while the agent is busy — steering session (ADR-182)", () => {
  it("IT-PVE-07 QL-PVE-08 retains the exact confirmed PNG through the native Scratch upload after workspace cleanup", async () => {
    const [membership] = await db
      .insert(schema.projectMembers)
      .values({ id: randomUUID(), projectId, userId: USER_ID, role: "member" })
      .onConflictDoNothing()
      .returning();
    const formerKey = process.env.MAISTER_LIVE_PREVIEW_CONTROL_KEY;

    process.env.MAISTER_LIVE_PREVIEW_CONTROL_KEY =
      "scratch-live-preview-fixture-control-key-1234567";
    try {
      const { runId, done } = await launchHeld("review a captured frame");

      await runningTurn(runId);
      const png = await sharp({
        create: { width: 320, height: 320, channels: 3, background: "#5865ab" },
      })
        .png()
        .toBuffer();
      const capture = {
        kind: "live_preview_frame" as const,
        leaseId: randomUUID(),
        sessionId: randomUUID(),
        frameId: randomUUID(),
        viewport: { width: 320, height: 320 },
        sha256: createHash("sha256").update(png).digest("hex"),
      };
      const receipt = issueLivePreviewCapture({
        runId,
        userId: USER_ID,
        capture,
      });
      const { POST: sendMessage } =
        await import("@/app/api/scratch-runs/[runId]/messages/route");
      const { GET: readCapture } =
        await import("@/app/api/scratch-runs/[runId]/captures/[captureId]/route");
      const { POST: discard } =
        await import("@/app/api/scratch-runs/[runId]/discard/route");
      const sendFrame = (bytes: Uint8Array<ArrayBuffer>) => {
        const body = new FormData();

        body.set(
          "payload",
          JSON.stringify({ content: "Keep this review draft" }),
        );
        body.append(
          "files",
          new File([bytes], "live-preview.png", { type: "image/png" }),
        );
        body.set("livePreviewCapture.0", receipt);

        return sendMessage(
          new NextRequest(
            `http://localhost/api/scratch-runs/${runId}/messages`,
            {
              method: "POST",
              headers: { origin: "http://localhost" },
              body,
            },
          ),
          { params: Promise.resolve({ runId }) },
        );
      };
      const before = await userRows(runId);

      expect((await sendFrame(new Uint8Array(png.subarray(1)))).status).toBe(
        409,
      );
      expect(await userRows(runId)).toEqual(before);
      const response = await sendFrame(new Uint8Array(png));

      expect(response.status, await response.clone().text()).toBe(202);
      const { messageId } = await response.json();
      const [attachment] = await db
        .select()
        .from(schema.scratchAttachments)
        .where(eq(schema.scratchAttachments.messageId, messageId));

      expect(attachment).toMatchObject({
        sourceProvenance: capture,
        sha256: capture.sha256,
      });
      expect((await row(messageId)).content).toBe("Keep this review draft");
      await releasePrompt(runId, 1);
      await done;
      await awaitDialog(runId, "WaitingForUser");
      const [sourceWorkspace] = await db
        .select()
        .from(schema.workspaces)
        .where(eq(schema.workspaces.runId, runId));
      const checkpointRefs = () =>
        git(
          sourceWorkspace.parentRepoPath!,
          "for-each-ref",
          "--format=%(refname)",
          "refs/maister/checkpoints/" + runId,
        );

      expect((await checkpointRefs()).trim().split("\n")).toEqual([
        "refs/maister/checkpoints/" + runId + "/" + before[0].id,
      ]);
      const discarded = await discard(
        new Request(`http://localhost/api/scratch-runs/${runId}/discard`, {
          method: "POST",
          headers: { origin: "http://localhost" },
        }),
        { params: Promise.resolve({ runId }) },
      );

      expect(discarded.status, await discarded.clone().text()).toBe(200);
      expect(await discarded.json()).toMatchObject({ workspaceRemoved: true });
      expect(await checkpointRefs()).toBe("");
      const open = (suffix = "") =>
        readCapture(
          new Request(
            `http://localhost/api/scratch-runs/${runId}/captures/${attachment.id}${suffix}`,
          ),
          { params: Promise.resolve({ runId, captureId: attachment.id }) },
        );
      const retained = await open();

      expect(
        retained.status,
        await retained
          .clone()
          .text()
          .then((body) => (retained.ok ? "" : body)),
      ).toBe(200);
      expect(Buffer.from(await retained.arrayBuffer())).toEqual(png);
      expect(
        (await open("?view=original")).headers.get("content-disposition"),
      ).toContain("attachment");

      const peer = {
        ...MOCK_SESSION_USER,
        id: randomUUID(),
        email: `scratch-capture-${randomUUID()}@example.test`,
        role: "member" as const,
      };

      await db.insert(schema.users).values(peer);
      await db
        .insert(schema.projectMembers)
        .values({ projectId, userId: peer.id, role: "member" });
      const { requireActiveSession } = await import("@/lib/authz");
      const { updateScratchRunVisibility } =
        await import("@/lib/scratch-runs/visibility-service");
      const readAsPeer = () => {
        vi.mocked(requireActiveSession).mockResolvedValueOnce(peer);

        return open();
      };
      const setVisibility = (visibility: "project" | "private") =>
        updateScratchRunVisibility({
          db,
          runId,
          viewerUserId: USER_ID,
          visibility,
        });

      try {
        expect((await readAsPeer()).status).toBe(404);
        await setVisibility("project");
        const shared = await readAsPeer();

        expect(shared.status).toBe(200);
        expect(Buffer.from(await shared.arrayBuffer())).toEqual(png);
        await setVisibility("private");
        expect((await readAsPeer()).status).toBe(404);
      } finally {
        await db.delete(schema.users).where(eq(schema.users.id, peer.id));
      }

      await db
        .delete(schema.projectMembers)
        .where(
          and(
            eq(schema.projectMembers.projectId, projectId),
            eq(schema.projectMembers.userId, USER_ID),
          ),
        );
      expect((await open()).status).toBe(404);
    } finally {
      if (formerKey === undefined)
        delete process.env.MAISTER_LIVE_PREVIEW_CONTROL_KEY;
      else process.env.MAISTER_LIVE_PREVIEW_CONTROL_KEY = formerKey;
      if (membership)
        await db
          .delete(schema.projectMembers)
          .where(eq(schema.projectMembers.id, membership.id));
    }
  }, 90_000);

  it("IT-LOP-10: the librarian operator route delivers a scratch message once", async () => {
    const [membership] = await db
      .insert(schema.projectMembers)
      .values({ projectId, userId: USER_ID, role: "member" })
      .onConflictDoNothing()
      .returning();

    if (membership)
      onTestFinished(async () => {
        await db
          .delete(schema.projectMembers)
          .where(eq(schema.projectMembers.id, membership.id));
      });
    const { runId, done } = await launchHeld("operator message one");

    await runningTurn(runId);
    const turnId = await seedLibrarianTurn(
      db as unknown as NodePgDatabase,
      USER_ID,
    );
    const token = await issueLibrarianTurnToken(
      {
        ownerUserId: USER_ID,
        turnId,
        scopes: ["runs:message"],
        expiresAt: new Date(Date.now() + 60_000),
      },
      db,
    );
    const { POST } =
      await import("@/app/api/v1/ext/runs/[runId]/operator-message/route");
    const request = () =>
      new NextRequest(
        `http://localhost/api/v1/ext/runs/${runId}/operator-message`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token.secret}`,
            "content-type": "application/json",
            "idempotency-key": `operator-${runId}`,
          },
          body: JSON.stringify({ message: "operator message two" }),
        },
      );

    try {
      const first = await POST(request(), {
        params: Promise.resolve({ runId }),
      });
      const firstBody = await first.json();
      const replay = await POST(request(), {
        params: Promise.resolve({ runId }),
      });

      expect(first.status).toBe(202);
      expect(firstBody).toMatchObject({ runId, outcome: "delivered" });
      expect(await replay.json()).toEqual(firstBody);
      const messages = await db
        .select()
        .from(schema.runMessages)
        .where(
          and(
            eq(schema.runMessages.runId, runId),
            eq(schema.runMessages.content, "operator message two"),
          ),
        );

      expect(messages).toHaveLength(1);
      expect(messages[0].viaOperationId).toBeTruthy();
    } finally {
      await releasePrompt(runId, 1);
      await done;
    }
  }, 120_000);

  it("IT-EXTI-06: a project user operator route delivers a scratch message once", async () => {
    const [membership] = await db
      .insert(schema.projectMembers)
      .values({ projectId, userId: USER_ID, role: "member" })
      .onConflictDoNothing()
      .returning();

    if (membership)
      onTestFinished(async () => {
        await db
          .delete(schema.projectMembers)
          .where(eq(schema.projectMembers.id, membership.id));
      });
    const { runId, done } = await launchHeld("operator message one");

    await runningTurn(runId);
    const { issueToken: issuePublicToken } = await import("@/lib/tokens/issue");
    const token = await issuePublicToken(
      {
        ownerUserId: USER_ID,
        projectId,
        tokenKind: "user",
        name: "scratch operator",
        scopes: ["runs:message"],
      },
      db,
    );
    const { POST } =
      await import("@/app/api/v1/ext/runs/[runId]/operator-message/route");
    const request = () =>
      new NextRequest(
        `http://localhost/api/v1/ext/runs/${runId}/operator-message`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token.secret}`,
            "content-type": "application/json",
            "idempotency-key": `scratch-ask:${runId}`,
          },
          body: JSON.stringify({ message: "operator message two" }),
        },
      );

    try {
      const first = await POST(request(), {
        params: Promise.resolve({ runId }),
      });
      const firstBody = await first.json();
      const replay = await POST(request(), {
        params: Promise.resolve({ runId }),
      });

      expect(first.status).toBe(202);
      expect(firstBody).toMatchObject({ runId, outcome: "delivered" });
      expect(await replay.json()).toEqual(firstBody);
      const messages = await db
        .select()
        .from(schema.runMessages)
        .where(
          and(
            eq(schema.runMessages.runId, runId),
            eq(schema.runMessages.content, "operator message two"),
          ),
        );

      expect(messages).toHaveLength(1);
      expect(messages[0].viaOperationId).toMatch(/^ext:[0-9a-f]{64}$/);
      expect(first.headers.get("X-Maister-Operation-Id")).toBeTruthy();
      expect(replay.headers.get("X-Maister-Operation-Id")).toBe(
        first.headers.get("X-Maister-Operation-Id"),
      );
    } finally {
      await releasePrompt(runId, 1);
      await done;
    }
  }, 120_000);

  it("IT-MP-02 publishes a Scratch screenshot through its native turn grant", async () => {
    const { productScratchFacade } =
      await import("@/lib/product-workspace/scratch-publication-capability");
    const { scratchQuestionFacade } =
      await import("@/lib/scratch-runs/question-facade");
    const { verifyToken } = await import("@/lib/tokens/verify");
    const { GET: sources } =
      await import("@/app/api/v1/ext/runs/[runId]/attachments/sources/route");
    const { POST: publish } =
      await import("@/app/api/v1/ext/runs/[runId]/attachments/route");
    const { GET: status } =
      await import("@/app/api/v1/ext/runs/[runId]/attachments/intents/[intentKey]/route");
    const { POST: openQuestion } =
      await import("@/app/api/v1/ext/scratch/human-asks/route");
    const [member] = await db
      .insert(schema.projectMembers)
      .values({ id: randomUUID(), projectId, userId: USER_ID, role: "member" })
      .onConflictDoNothing()
      .returning();

    if (member)
      onTestFinished(async () => {
        await db
          .delete(schema.projectMembers)
          .where(eq(schema.projectMembers.id, member.id));
      });
    const { runId, done } = await launchHeld(
      "Capture the proposed checkout screen",
      { launchKey: randomUUID() },
    );

    try {
      await runningTurn(runId);
      const executionDb = db as unknown as Db;
      const { client } = await createExecutionHosts({
        db: executionDb,
      }).executionFor(runId);
      const facade = await productScratchFacade(executionDb, client);
      const token = facade?.env?.MAISTER_PROJECT_TOKEN;

      if (!token)
        throw new Error(
          "The Scratch facade did not issue publication authority",
        );
      expect(facade.env?.MAISTER_RUN_ATTACHMENT_PUBLISH).toBe("1");
      expect((await verifyToken(token, executionDb)).scopes).toContain(
        "run_attachment:publish",
      );

      const [workspace] = await db
        .select()
        .from(schema.workspaces)
        .where(eq(schema.workspaces.runId, runId));

      if (!workspace.worktreePath)
        throw new Error("The Scratch fixture requires a shared worktree");
      const png = await sharp({
        create: { width: 12, height: 12, channels: 3, background: "#2563eb" },
      })
        .png()
        .toBuffer();
      const screenshot = join(workspace.worktreePath, "layout.png");

      await writeFile(screenshot, png);
      await git(workspace.worktreePath, "add", "--", "layout.png");
      await writeFile(screenshot, await sharp(png).negate().png().toBuffer());
      const origin = "http://localhost:3000";
      const url = `${origin}/api/v1/ext/runs/${runId}/attachments`;
      const headers = {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      };
      const sourcesResponse = await sources(
        new Request(`${url}/sources`, { headers }),
        { params: Promise.resolve({ runId }) },
      );

      expect(sourcesResponse.status, await sourcesResponse.clone().text()).toBe(
        200,
      );
      const page = await sourcesResponse.json();

      expect(page).toMatchObject({
        workspaceId: workspace.id,
        sourceWitness: expect.stringMatching(/^[a-f0-9]{64}$/),
        indexWitness: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      const intentKey = "scratch-layout";
      const opened = await publish(
        new Request(url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            intentKey,
            name: "layout.png",
            source: {
              kind: "workspace_capture",
              workspaceId: workspace.id,
              path: "layout.png",
              side: "index",
              witness: page.indexWitness,
            },
          }),
        }),
        { params: Promise.resolve({ runId }) },
      );

      expect([201, 202], await opened.clone().text()).toContain(opened.status);
      const accepted = await opened.json();
      const readPublication = async () => {
        const response = await status(
          new Request(`${url}/intents/${intentKey}`, { headers }),
          { params: Promise.resolve({ runId, intentKey }) },
        );

        return {
          status: response.status,
          state: (await response.json()).state,
        };
      };

      // A 202 acknowledges the intent before the host has sealed its bytes.
      await expect
        .poll(readPublication, { timeout: 10_000 })
        .toEqual({ status: 200, state: "sealed" });
      const [attachment] = await db
        .select()
        .from(schema.mediaPublications)
        .where(eq(schema.mediaPublications.id, accepted.intentId));

      expect(attachment).toMatchObject({
        state: "available",
        verifiedMediaType: "image/png",
        sha256: createHash("sha256").update(png).digest("hex"),
      });
      const questionFacade = await scratchQuestionFacade(
        executionDb,
        client,
        null,
      );
      const askToken = questionFacade?.env?.MAISTER_PROJECT_TOKEN;

      if (!askToken)
        throw new Error("The Scratch facade did not issue question authority");
      const ask = await openQuestion(
        new NextRequest(`${origin}/api/v1/ext/scratch/human-asks`, {
          method: "POST",
          headers: { ...headers, Authorization: `Bearer ${askToken}` },
          body: JSON.stringify({
            requestKey: "scratch-review-layout",
            question: "Can we ship this layout?",
            schema: {
              kind: "structured_ask",
              version: 2,
              sections: [
                {
                  title: "Review",
                  questions: [
                    {
                      id: "approve",
                      label: "Approve",
                      type: "boolean",
                      required: true,
                      attachments: [
                        {
                          kind: "run_attachment",
                          attachmentId: accepted.intentId,
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          }),
        }),
      );

      expect(ask.status, await ask.clone().text()).toBe(202);
      const { questionId } = await ask.json();

      expect(
        await db
          .select({ publicationId: schema.hitlMediaUses.publicationId })
          .from(schema.hitlMediaUses)
          .where(eq(schema.hitlMediaUses.requestId, questionId)),
      ).toEqual([{ publicationId: accepted.intentId }]);
    } finally {
      await releasePrompt(runId, 1);
      await done;
    }
  }, 90_000);

  it("PW-09 accepts one element comment via the native scratch owner and links its successor to v1", async () => {
    const { publishViaProductMcp } =
      await import("@/test-support/product-artifact-mcp");
    const { sendProductFeedback } =
      await import("@/lib/product-workspace/artifact-feedback");
    const { publishProductArtifact, readProductPublication } =
      await import("@/lib/product-workspace/artifact-publication");
    const { authorizeProductPublisher } =
      await import("@/lib/product-workspace/artifact-publisher");
    const { productScratchFacade } =
      await import("@/lib/product-workspace/scratch-publication-capability");
    const { verifyToken } = await import("@/lib/tokens/verify");

    await db
      .insert(schema.projectMembers)
      .values({ id: randomUUID(), projectId, userId: USER_ID, role: "member" });
    const { runId, done } = await launchHeld(
      "Build an accessible pricing sketch",
      { launchKey: randomUUID() },
    );

    await runningTurn(runId);
    const executionDb = db as unknown as Db;
    const { client } = await createExecutionHosts({
      db: executionDb,
    }).executionFor(runId);
    const server = await productScratchFacade(executionDb, client);

    if (!server?.env?.MAISTER_PROJECT_TOKEN)
      throw new Error("The scratch facade did not issue publication authority");
    const actor = await verifyToken(
      server.env.MAISTER_PROJECT_TOKEN,
      executionDb,
    );
    const initial = await authorizeProductPublisher(executionDb, actor, runId);
    const v1 = {
      version: 1 as const,
      intentKey: randomUUID(),
      turnId: "current",
      title: "Pricing",
      html: "<button>Buy</button>",
    };
    const { version: _version, turnId: _turn, ...toolInput } = v1;
    const toolReply = await publishViaProductMcp(
      server.env.MAISTER_PROJECT_TOKEN,
      { runId, ...toolInput },
    );

    await expect
      .poll(
        async () =>
          (await readProductPublication(executionDb, initial, v1.intentKey))
            ?.state,
        { timeout: 15_000 },
      )
      .toBe("sealed");
    const first = await readProductPublication(
      executionDb,
      initial,
      v1.intentKey,
    );

    if (first?.state !== "sealed")
      throw new Error("First result wasn't sealed");
    expect(toolReply).toMatchObject({ intentId: first.intentId });
    const [firstRevision] = await db
      .select()
      .from(schema.productArtifactRevisions)
      .where(eq(schema.productArtifactRevisions.id, first.revisionId));
    const abandonedId = randomUUID();

    await db.insert(schema.productArtifactRevisions).values({
      ...firstRevision,
      id: abandonedId,
      revision: 2,
      predecessorId: firstRevision.id,
      intentKey: randomUUID(),
      objectId: randomUUID(),
      artifactId: null,
    });
    await releasePrompt(runId, 1);
    await done;
    await awaitDialog(runId, "WaitingForUser");

    const feedback = {
      intentKey: randomUUID(),
      revisionId: first.revisionId,
      targetId: "1",
      comment: "Call this Continue",
    };

    await expect(
      sendProductFeedback(runId, { ...feedback, targetId: "99" }),
    ).rejects.toMatchObject({ code: "CONFIG" });

    const sending = sendProductFeedback(runId, feedback);

    await expect
      .poll(async () => (await adapterCalls(runId, "session/prompt")).length, {
        timeout: 20_000,
      })
      .toBe(2);
    const replay = await sendProductFeedback(runId, feedback);
    const second = await authorizeProductPublisher(executionDb, actor, runId);

    expect(second.turnId).toBe(replay.messageId);
    expect(second.turnId).not.toBe(initial.turnId);
    expect(second.assignmentId).toBe(initial.assignmentId);
    expect(second.assignmentEpoch).toBe(initial.assignmentEpoch);
    await expect(
      publishProductArtifact(executionDb, second, {
        ...v1,
        intentKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const v2 = {
      ...v1,
      intentKey: randomUUID(),
      resultId: first.resultId,
      expectedRevisionId: first.revisionId,
      html: "<button>Continue</button>",
    };

    await publishProductArtifact(executionDb, second, v2);
    await expect
      .poll(
        async () =>
          (await readProductPublication(executionDb, second, v2.intentKey))
            ?.state,
        { timeout: 15_000 },
      )
      .toBe("sealed");
    const [retired, successor] = await db
      .select()
      .from(schema.productArtifactRevisions)
      .where(
        eq(schema.productArtifactRevisions.resultId, firstRevision.resultId),
      )
      .orderBy(asc(schema.productArtifactRevisions.revision))
      .then((rows) => rows.slice(1));

    expect(retired).toMatchObject({
      id: abandonedId,
      revision: 2,
      abandonedAt: expect.any(Date),
      artifactId: null,
    });
    expect(successor).toMatchObject({
      revision: 3,
      predecessorId: firstRevision.id,
      artifactId: expect.any(String),
    });
    await releasePrompt(runId, 2);
    expect((await sending).messageId).toBe(replay.messageId);
    expect(
      (await userRows(runId)).filter((message) =>
        message.content.includes(feedback.comment),
      ),
    ).toHaveLength(1);
    await expect(
      sendProductFeedback(runId, { ...feedback, intentKey: randomUUID() }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "superseded_preview" },
    });
    const followup = await launchHeld("Explore a separate treatment", {
      launchKey: randomUUID(),
      productSource: { revisionId: first.revisionId, targetId: "1" },
    });

    await runningTurn(followup.runId);
    expect(await adapterCalls(followup.runId, "session/prompt")).toMatchObject([
      {
        lastTextBlockSha256: createHash("sha256").update(v1.html).digest("hex"),
      },
    ]);
    const [related] = await db
      .select({ source: schema.scratchRuns.productSource })
      .from(schema.scratchRuns)
      .where(eq(schema.scratchRuns.runId, followup.runId));

    expect(related.source).toEqual({
      runId,
      revisionId: first.revisionId,
      digest: first.digest,
      targetId: "1",
      targetLabel: "Buy",
    });
    const { assertRunKnowledgeDisclosure, protectRunKnowledgeStream } =
      await import("@/lib/brain/knowledge-run-disclosure");

    await assertRunKnowledgeDisclosure(
      executionDb,
      { kind: "user", userId: USER_ID },
      followup.runId,
    );
    await releasePrompt(followup.runId, 1);
    await followup.done;
    const reader = (
      await protectRunKnowledgeStream(
        executionDb,
        { kind: "user", userId: USER_ID },
        followup.runId,
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(Uint8Array.of(1));
            controller.enqueue(Uint8Array.of(2));
            controller.close();
          },
        }),
      )
    ).getReader();

    expect(await reader.read()).toEqual({
      value: Uint8Array.of(1),
      done: false,
    });
    const revokedBeforeDispatch = service.launchScratchRunStaged({
      userId: USER_ID,
      body: {
        ...launchBody("Keep this draft"),
        launchKey: randomUUID(),
        productSource: { revisionId: first.revisionId, targetId: "1" },
      },
    });
    let ready = await revokedBeforeDispatch.next();

    while (!ready.done && ready.value.stage !== "session_ready")
      ready = await revokedBeforeDispatch.next();
    if (ready.done || !ready.value.runId)
      throw new Error("Follow-up did not reach the native prompt boundary");
    const refusedRunId = ready.value.runId;
    const refusedAcpSession = await acpSessionOf(refusedRunId);

    launched.add(refusedRunId);
    await db
      .update(schema.productArtifactRevisions)
      .set({ artifactId: null })
      .where(eq(schema.productArtifactRevisions.id, first.revisionId));
    await expect(
      assertRunKnowledgeDisclosure(
        executionDb,
        { kind: "user", userId: USER_ID },
        followup.runId,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "knowledge_reference_unavailable" },
    });
    await expect(reader.read()).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "knowledge_reference_unavailable" },
    });
    await expect(revokedBeforeDispatch.next()).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "knowledge_reference_unavailable" },
    });
    expect(
      (await invocations()).filter(
        ({ method, sessionId }) =>
          method === "session/prompt" && sessionId === refusedAcpSession,
      ),
    ).toHaveLength(0);
    expect(await userRows(refusedRunId)).toContainEqual(
      expect.objectContaining({ content: "Keep this draft" }),
    );
  }, 120_000);

  it("S4a: steers into the running turn; the dialog stays Running; the reply follows the steered row", async () => {
    const { runId, done } = await launchHeld("message one");

    await runningTurn(runId);
    const response = await send(runId, "message two");

    expect(response).toMatchObject({
      ok: true,
      delivery: "steered",
      dialogStatus: "Running",
    });
    expect(response.stopReason).toBeUndefined();
    const steered = await row(response.messageId);
    const [steer] = await steers(runId);

    expect(steered).toMatchObject({
      delivery: "steered",
      steerCommandId: steer.id,
    });
    expect(steer.state).toBe("succeeded");
    expect(await dialogStatus(runId)).toBe("Running");

    await releasePrompt(runId, 1);
    await done;
    await awaitDialog(runId, "WaitingForUser");
    expect(await dialog(runId)).toEqual([
      ["user", "message one"],
      ["assistant", PRE_HOLD],
      ["user", "message two"],
      ["assistant", expect.stringContaining("steered:message two")],
    ]);
    // `--steer-echo` echoed the steer as a user chunk: still one user row.
    expect(
      (await userRows(runId)).filter(
        (message) => message.content === "message two",
      ),
    ).toHaveLength(1);
    expect(await adapterCalls(runId, "session/prompt")).toHaveLength(1);
  }, 120_000);

  it("S5-scratch: a refused steer flips back to queued and is dispatched exactly once", async () => {
    const { runId, done } = await launchHeld("message one");

    await runningTurn(runId);
    const barrier = proxy.arm(
      {
        caseId: `scratch-refusal-${runId}`,
        method: "POST",
        path: await steerPath(runId),
      },
      "hold-request",
    );
    const sending = send(runId, "late message");

    try {
      await barrier.awaitReached();
      // The turn ends while the steer is in flight: the WaitingForUser
      // commit's dispatcher finds nothing queued (the row is still `steered`).
      await releasePrompt(runId, 1);
      await done;
      await awaitDialog(runId, "WaitingForUser");
    } finally {
      barrier.release();
    }
    const response = await sending;

    expect(response).toMatchObject({ delivery: "queued" });
    // The conversion wakes the dispatcher: the row becomes the next prompt.
    await releasePrompt(runId, 2);
    await expect
      .poll(async () => (await row(response.messageId)).delivery, {
        timeout: 45_000,
        interval: 50,
      })
      .toBe("prompted");
    await awaitDialog(runId, "WaitingForUser");
    expect(await adapterCalls(runId, "session/prompt")).toHaveLength(2);
    expect(await adapterCalls(runId, "_session/steering")).toHaveLength(0);
    const [refused] = await steers(runId);

    expect(refused.state).toBe("failed");
    const { operatorDelivery } = await import("@/lib/tokens/operator-delivery");

    expect(
      await operatorDelivery(
        db as unknown as Db,
        "scratch_message",
        response.messageId,
        USER_ID,
        projectId,
      ),
    ).toBe("delivered");
    expect(refused.lastError).toMatchObject({
      details: { reason: "steer_no_active_turn" },
    });
    expect(
      (await prompts(runId)).map((command) => command.applicationState),
    ).toEqual(["applied", "applied"]);
  }, 150_000);

  it("T4.4: two concurrent sends while running serialize on the run row — consecutive rows, both steered", async () => {
    const { runId, done } = await launchHeld("message one");

    await runningTurn(runId);
    const trigger = `scratch_send_race_${runId.replaceAll("-", "")}`;
    const lockKey = Math.floor(Math.random() * 2_000_000_000) + 1;
    const lock = await testDatabase.pool.connect();
    let results: Array<Awaited<ReturnType<typeof send>>> = [];

    try {
      await lock.query("SELECT pg_advisory_lock(260928, $1)", [lockKey]);
      // The first sender parks while inserting its row, holding the run and
      // scratch rows; the second must wait for them, not race the sequence.
      await testDatabase.pool.query(
        `CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.run_id = '${runId}' AND NEW.role = 'user' AND NEW.delivery = 'steered' THEN PERFORM pg_advisory_xact_lock(260928, ${lockKey}); END IF; RETURN NEW; END $$`,
      );
      await testDatabase.pool.query(
        `CREATE TRIGGER ${trigger} BEFORE INSERT ON run_messages FOR EACH ROW EXECUTE FUNCTION ${trigger}()`,
      );
      const first = send(runId, "race one");

      await expect
        .poll(
          async () =>
            (
              await testDatabase.pool.query<{ count: number }>(
                "SELECT count(*)::int AS count FROM pg_locks WHERE locktype = 'advisory' AND classid = 260928 AND objid = $1 AND NOT granted",
                [lockKey],
              )
            ).rows[0].count,
          { timeout: 30_000, interval: 25 },
        )
        .toBe(1);
      const second = send(runId, "race two");

      await expect
        .poll(
          async () =>
            (
              await testDatabase.pool.query<{ count: number }>(
                `SELECT count(*)::int AS count FROM pg_stat_activity loser
                 WHERE loser.wait_event_type = 'Lock'
                   AND EXISTS (SELECT 1 FROM pg_locks winner
                     WHERE winner.locktype = 'advisory' AND winner.classid = 260928
                       AND winner.objid = $1 AND NOT winner.granted
                       AND winner.pid = ANY (pg_blocking_pids(loser.pid)))`,
                [lockKey],
              )
            ).rows[0].count,
          { timeout: 30_000, interval: 25 },
        )
        .toBe(1);
      await lock.query("SELECT pg_advisory_unlock_all()");
      results = await Promise.all([first, second]);
    } finally {
      await lock.query("SELECT pg_advisory_unlock_all()");
      lock.release();
      await testDatabase.pool.query(
        `DROP TRIGGER IF EXISTS ${trigger} ON run_messages`,
      );
      await testDatabase.pool.query(`DROP FUNCTION IF EXISTS ${trigger}()`);
    }

    expect(results.map((result) => result.delivery)).toEqual([
      "steered",
      "steered",
    ]);
    expect(results[1].sequence).toBe(results[0].sequence + 1);
    await releasePrompt(runId, 1);
    await done;
    await awaitDialog(runId, "WaitingForUser");
    expect(
      (await adapterCalls(runId, "_session/steering")).map(
        (call) => call.outcome,
      ),
    ).toEqual(["injected", "injected"]);
  }, 120_000);
});

describe("scratch steer with a lost answer (ADR-182 exactly-once)", () => {
  it("answers an unknown steer outcome as steered, converts nothing, and the receipt fold applies it once", async () => {
    const { runId, done } = await launchHeld("message one");

    await runningTurn(runId);
    const lost = proxy.arm(
      {
        caseId: `scratch-lost-answers-${runId}`,
        method: "POST",
        path: await steerPath(runId),
      },
      "drop-responses",
    );
    let response: Awaited<ReturnType<typeof send>>;

    try {
      // Every attempt reaches the host; every answer is lost.
      response = await send(runId, "message two");
      expect(lost.observations).toHaveLength(3);
    } finally {
      lost.release();
    }
    expect(response).toMatchObject({
      delivery: "steered",
      dialogStatus: "Running",
    });
    const [pending] = await steers(runId);

    expect(pending.state).toBe("delivering");
    expect((await row(response.messageId)).delivery).toBe("steered");

    await recover();
    const [folded] = await steers(runId);

    expect(folded.state).toBe("succeeded");
    expect((await row(response.messageId)).delivery).toBe("steered");
    await releasePrompt(runId, 1);
    await done;
    await awaitDialog(runId, "WaitingForUser");
    expect(await adapterCalls(runId, "_session/steering")).toHaveLength(1);
    expect(await adapterCalls(runId, "session/prompt")).toHaveLength(1);
  }, 150_000);

  it("reconciles a steer whose answer was lost and whose manager died before the retry from its receipt — never re-queued", async () => {
    const { runId, done } = await launchHeld("message one");

    await runningTurn(runId);
    const lost = proxy.arm(
      {
        caseId: `scratch-dead-manager-${runId}`,
        method: "POST",
        path: await steerPath(runId),
      },
      "hold-response",
    );

    void service
      .sendScratchUserMessage({
        runId,
        body: { content: "message two", attachments: [] },
        executionHosts: managerDyingInBackoff(),
      })
      .catch(() => undefined);
    try {
      await lost.awaitReached();
    } finally {
      if (lost.observations.length > 0) lost.cut();
    }
    // The first attempt injected; its answer is gone and the manager is dead
    // in the backoff, leaving the command re-queued with one attempt.
    await expect
      .poll(async () => (await steers(runId))[0]?.state, {
        timeout: 30_000,
        interval: 25,
      })
      .toBe("queued");
    expect((await steers(runId))[0].attempts).toBe(1);

    await recover();
    const [settled] = await steers(runId);
    const [steered] = (await userRows(runId)).filter(
      (message) => message.content === "message two",
    );

    expect(settled.state).toBe("succeeded");
    expect(steered.delivery).toBe("steered");
    await releasePrompt(runId, 1);
    await done;
    await awaitDialog(runId, "WaitingForUser");
    expect(await adapterCalls(runId, "_session/steering")).toHaveLength(1);
    expect(await adapterCalls(runId, "session/prompt")).toHaveLength(1);
  }, 150_000);

  it("a refusal folded by recovery re-queues the message and wakes the queue although the dialog is already waiting", async () => {
    const { runId, done } = await launchHeld("message one");

    await runningTurn(runId);
    const path = await steerPath(runId);
    const held = proxy.arm(
      { caseId: `scratch-held-${runId}`, method: "POST", path },
      "hold-request",
    );
    const lost = proxy.arm(
      { caseId: `scratch-refusal-lost-${runId}`, method: "POST", path },
      "drop-responses",
    );

    void service
      .sendScratchUserMessage({
        runId,
        body: { content: "late message", attachments: [] },
        executionHosts: managerDyingInBackoff(),
      })
      .catch(() => undefined);
    let released = false;

    try {
      await held.awaitReached();
      // The turn ends first: its completion finds nothing queued.
      await releasePrompt(runId, 1);
      await done;
      await awaitDialog(runId, "WaitingForUser");
      held.release();
      released = true;
      // The host refuses (the parent is over); the answer is lost and the
      // manager dies in the backoff.
      await expect
        .poll(() => lost.observations.length, { timeout: 30_000 })
        .toBe(1);
    } finally {
      // Only a reached rule can be disposed; an unreached one fails the
      // drain check, which is the point.
      if (!released && held.observations.length > 0) held.cut();
      if (lost.observations.length > 0) lost.release();
    }
    await expect
      .poll(async () => (await steers(runId))[0]?.state, {
        timeout: 30_000,
        interval: 25,
      })
      .toBe("queued");

    await recover();
    const [refused] = await steers(runId);
    const [late] = (await userRows(runId)).filter(
      (message) => message.content === "late message",
    );

    expect(refused.state).toBe("failed");
    await expect
      .poll(async () => (await row(late.id)).delivery, {
        timeout: 45_000,
        interval: 50,
      })
      .toBe("prompted");
    await releasePrompt(runId, 2);
    await awaitDialog(runId, "WaitingForUser");
    expect(await adapterCalls(runId, "session/prompt")).toHaveLength(2);
    expect(await adapterCalls(runId, "_session/steering")).toHaveLength(0);
  }, 180_000);
});

describe("scratch message while the agent is busy — no steering (ADR-182 S4b)", () => {
  beforeAll(async () => {
    await restartSupervisor([]);
  }, 120_000);

  it("S4b: queues while running and dispatches FIFO when each turn ends, detached from the ending turn", async () => {
    const { runId, done } = await launchHeld("message one");

    await runningTurn(runId);
    const second = await send(runId, "message two");

    expect(second).toMatchObject({
      delivery: "queued",
      dialogStatus: "Running",
    });
    expect((await row(second.messageId)).delivery).toBe("queued");
    expect(await steers(runId)).toHaveLength(0);

    await releasePrompt(runId, 1);
    await done;
    // Turn 1's application committed and returned while turn 2 — dispatched
    // from its afterCommit — is still running on the host (C27).
    await expect
      .poll(
        async () =>
          (await prompts(runId)).map((command) => [
            command.state,
            command.applicationState,
          ]),
        { timeout: 45_000, interval: 50 },
      )
      .toEqual([
        ["succeeded", "applied"],
        ["accepted", "pending"],
      ]);
    expect((await prompts(runId))[0].completionAppliedAt).not.toBeNull();
    expect((await row(second.messageId)).delivery).toBe("prompted");
    expect(await dialogStatus(runId)).toBe("Running");

    const third = await send(runId, "message three");

    expect(third).toMatchObject({ delivery: "queued" });
    await releasePrompt(runId, 2);
    await expect
      .poll(async () => (await row(third.messageId)).delivery, {
        timeout: 45_000,
        interval: 50,
      })
      .toBe("prompted");
    await releasePrompt(runId, 3);
    await awaitDialog(runId, "WaitingForUser");
    expect(
      (await prompts(runId)).map((command) => command.applicationState),
    ).toEqual(["applied", "applied", "applied"]);
    expect(
      (await userRows(runId)).map((message) => [
        message.content,
        message.delivery,
      ]),
    ).toEqual([
      ["message one", null],
      ["message two", "prompted"],
      ["message three", "prompted"],
    ]);
  }, 180_000);

  it("Stop while running: the interrupted turn ends and the queued message is dispatched", async () => {
    const { runId, done } = await launchHeld("message one");

    await runningTurn(runId);
    const queued = await send(runId, "after the stop");

    expect(queued).toMatchObject({ delivery: "queued" });
    expect(
      await service.interruptScratchRun(runId, { userId: USER_ID }, { db }),
    ).toMatchObject({
      cancelled: true,
    });
    await done.catch(() => undefined);
    await expect
      .poll(async () => (await row(queued.messageId)).delivery, {
        timeout: 45_000,
        interval: 50,
      })
      .toBe("prompted");
    await releasePrompt(runId, 2);
    await awaitDialog(runId, "WaitingForUser");
    expect(await adapterCalls(runId, "session/prompt")).toHaveLength(2);
  }, 150_000);

  it("T4.4: concurrent dispatchers serialize on the run row; exactly one sends", async () => {
    const { runId, done } = await launchHeld("message one");

    await runningTurn(runId);
    const queued = await send(runId, "one dispatch only");
    const trigger = `scratch_dispatch_${runId.replaceAll("-", "")}`;
    const lockKey = Math.floor(Math.random() * 2_000_000_000) + 1;
    const lock = await testDatabase.pool.connect();
    const racers: Array<Promise<{ dispatched: boolean }>> = [];
    let primaryError: unknown;

    try {
      await lock.query("SELECT pg_advisory_lock(260926, $1)", [lockKey]);
      // The winner blocks inside its transaction at the CAS, holding the run
      // and scratch rows; every other dispatcher waits for the run row.
      await testDatabase.pool.query(
        `CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.run_id = '${runId}' AND OLD.delivery = 'queued' AND NEW.delivery = 'prompted' THEN PERFORM pg_advisory_xact_lock(260926, ${lockKey}); END IF; RETURN NEW; END $$`,
      );
      await testDatabase.pool.query(
        `CREATE TRIGGER ${trigger} BEFORE UPDATE ON run_messages FOR EACH ROW EXECUTE FUNCTION ${trigger}()`,
      );
      // Ending turn 1 wakes its afterCommit dispatcher; two more race it.
      await releasePrompt(runId, 1);
      await done;
      await expect
        .poll(
          async () =>
            (
              await testDatabase.pool.query<{ count: number }>(
                "SELECT count(*)::int AS count FROM pg_locks WHERE locktype = 'advisory' AND classid = 260926 AND objid = $1 AND NOT granted",
                [lockKey],
              )
            ).rows[0].count,
          { timeout: 30_000, interval: 25 },
        )
        .toBe(1);
      racers.push(
        service.dispatchQueuedScratchMessages(db, runId),
        service.dispatchQueuedScratchMessages(db, runId),
      );
      await expect
        .poll(
          async () =>
            (
              await testDatabase.pool.query<{ count: number }>(
                `SELECT count(*)::int AS count FROM pg_stat_activity
                 WHERE wait_event_type = 'Lock'
                   AND query ILIKE 'SELECT id FROM runs WHERE id = %FOR NO KEY UPDATE'`,
              )
            ).rows[0].count,
          { timeout: 30_000, interval: 25 },
        )
        .toBe(2);
      await lock.query("SELECT pg_advisory_unlock_all()");
      // Both find the dialog no longer waiting once the winner has claimed.
      expect(await Promise.all(racers)).toEqual([
        { dispatched: false, skipped: "not_waiting" },
        { dispatched: false, skipped: "not_waiting" },
      ]);
    } catch (error) {
      primaryError = error;
      throw error;
    } finally {
      await lock.query("SELECT pg_advisory_unlock_all()");
      const settled = await Promise.allSettled(racers);

      lock.release();
      await testDatabase.pool.query(
        `DROP TRIGGER IF EXISTS ${trigger} ON run_messages`,
      );
      await testDatabase.pool.query(`DROP FUNCTION IF EXISTS ${trigger}()`);
      const errors: unknown[] = settled.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );

      if (errors.length > 0)
        throw new AggregateError(errors, "scratch dispatch racers failed", {
          cause: primaryError,
        });
    }
    await releasePrompt(runId, 2);
    await awaitDialog(runId, "WaitingForUser");
    expect((await row(queued.messageId)).delivery).toBe("prompted");
    expect(await adapterCalls(runId, "session/prompt")).toHaveLength(2);
  }, 150_000);

  it("dispatches queued messages FIFO and freezes each pre-turn workspace and history", async () => {
    const { runId, done } = await launchHeld("message one");

    await runningTurn(runId);
    const second = await send(runId, "message two");
    const third = await send(runId, "message three");

    expect([second.delivery, third.delivery]).toEqual(["queued", "queued"]);
    const [workspace] = await db
      .select()
      .from(schema.workspaces)
      .where(eq(schema.workspaces.runId, runId));
    const cwd = workspace.worktreePath!;
    const stagedPath = join(cwd, "base.txt");
    const head = await git(cwd, "rev-parse", "HEAD");

    await writeFile(stagedPath, "staged before second");
    await git(cwd, "add", "base.txt");
    await writeFile(stagedPath, "working before second");
    const tool = await db.transaction((tx) =>
      appendRunMessage(tx, {
        runId,
        nodeAttemptId: null,
        role: "tool",
        content: "earlier tool result",
      }),
    );
    const checkpoints = () =>
      db
        .select()
        .from(schema.scratchTurnCheckpoints)
        .where(eq(schema.scratchTurnCheckpoints.runId, runId))
        .orderBy(asc(schema.scratchTurnCheckpoints.ordinal));

    expect(await checkpoints()).toHaveLength(1);
    await releasePrompt(runId, 1);
    await done;
    await expect
      .poll(async () => (await row(second.messageId)).delivery, {
        timeout: 45_000,
        interval: 50,
      })
      .toBe("prompted");
    expect((await row(third.messageId)).delivery).toBe("queued");
    // The queue claim precedes prompt admission. By the time the adapter
    // receives the second prompt, its checkpoint must already be durable.
    await expect
      .poll(async () => (await adapterCalls(runId, "session/prompt")).length, {
        timeout: 45_000,
        interval: 25,
      })
      .toBe(2);
    const retained = await checkpoints();

    expect(retained).toHaveLength(2);
    const secondSnapshot = retained[1];

    expect(secondSnapshot.sourceMessageId).toBe(second.messageId);
    expect(
      await git(cwd, "show", secondSnapshot.checkpointCommit + ":base.txt"),
    ).toBe("working before second");
    expect(await git(cwd, "show", ":base.txt")).toBe("staged before second");
    expect(await git(cwd, "rev-parse", "HEAD")).toBe(head);
    const secondHistory = () =>
      readScratchCheckpointHistory(db, {
        runId,
        sourceMessageId: second.messageId,
      });
    const beforeSecond = await secondHistory();

    expect(
      beforeSecond.some((entry) => entry.content === "earlier tool result"),
    ).toBe(true);
    expect(
      beforeSecond
        .filter((entry) => entry.role === "user")
        .map((entry) => entry.content),
    ).toEqual(["message one"]);
    await db
      .update(schema.runMessages)
      .set({ content: "revised tool result" })
      .where(
        and(
          eq(schema.runMessages.runId, runId),
          eq(schema.runMessages.sequence, tool.sequence),
        ),
      );
    await writeFile(stagedPath, "working before third");
    expect(
      await captureScratchCheckpoint({
        worktreePath: cwd,
        projectRepoPath: workspace.parentRepoPath!,
        branch: workspace.branch!,
        runId,
        messageId: second.messageId,
      }),
    ).toBe(secondSnapshot.checkpointCommit);
    await releasePrompt(runId, 2);
    await expect
      .poll(async () => (await row(third.messageId)).delivery, {
        timeout: 45_000,
        interval: 50,
      })
      .toBe("prompted");
    await releasePrompt(runId, 3);
    await awaitDialog(runId, "WaitingForUser");
    const all = await checkpoints();

    expect(all.map((ck) => ck.sourceMessageId)).toEqual(
      (await userRows(runId)).map((m) => m.id),
    );
    const beforeThird = await readScratchCheckpointHistory(db, {
      runId,
      sourceMessageId: third.messageId,
    });

    expect(
      beforeThird
        .filter((entry) => entry.role === "user")
        .map((entry) => entry.content),
    ).toEqual(["message one", "message two"]);
    expect(
      beforeThird.findIndex((entry) => entry.content === "revised tool result"),
    ).toBeLessThan(
      beforeThird.findIndex((entry) => entry.id === second.messageId),
    );
    expect(
      beforeThird.find((entry) => entry.sequence === tool.sequence)?.content,
    ).toBe("revised tool result");
    expect(await git(cwd, "show", all[2].checkpointCommit + ":base.txt")).toBe(
      "working before third",
    );
    expect(await secondHistory()).toEqual(beforeSecond);
    // IT-EXPW-02: user C was already stored when prompt B produced its text.
    const [membership] = await db
      .insert(schema.projectMembers)
      .values({ projectId, userId: USER_ID, role: "member" })
      .onConflictDoNothing()
      .returning();

    if (membership)
      onTestFinished(async () => {
        await db
          .delete(schema.projectMembers)
          .where(eq(schema.projectMembers.id, membership.id));
      });
    const { issueUserAccessToken } = await import("@/lib/tokens/issue");
    const token = await issueUserAccessToken(
      { ownerUserId: USER_ID, name: "turn replay", scopes: ["scratch:read"] },
      db,
    );
    const { GET: transcript } =
      await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/[runId]/messages/route");
    const slug = `scratch-${projectId.slice(0, 8)}`;
    const page = await transcript(
      new NextRequest(
        `http://localhost/api/v1/ext/projects/${slug}/scratch-runs/${runId}/messages`,
        {
          headers: { authorization: "Bearer " + token.secret },
        },
      ),
      { params: Promise.resolve({ slug, runId }) },
    );

    expect(page.status, await page.clone().text()).toBe(200);
    const entries = (await page.json()).items as {
      role: string;
      turnId?: string;
      text: string;
    }[];

    expect(
      entries
        .filter(
          (entry) =>
            entry.role === "assistant" && entry.text?.includes(PRE_HOLD),
        )
        .map((entry) => entry.turnId),
    ).toEqual(all.map((ck) => ck.sourceMessageId));
    // Prompt 1 is the launch turn; the queued messages follow oldest first.
    expect(
      (await prompts(runId))
        .slice(1)
        .map(
          (command) => (command.ownerRef as { messageId?: string }).messageId,
        ),
    ).toEqual([second.messageId, third.messageId]);
  }, 180_000);

  it("A4 state: a send from WaitingForUser joins the queue behind a message stranded there and sends it first", async () => {
    const { runId, done } = await launchHeld("message one");

    await runningTurn(runId);
    await releasePrompt(runId, 1);
    await done;
    await awaitDialog(runId, "WaitingForUser");
    // The state a process death between a turn's completion commit and its
    // detached dispatch leaves behind (ADR-182 open item A4).
    const strandedId = randomUUID();

    await db.transaction((tx) =>
      appendScratchMessage(tx as never, {
        id: strandedId,
        runId,
        role: "user",
        content: "stranded",
        delivery: "queued",
      }),
    );
    const next = await send(runId, "next");

    expect(next).toMatchObject({ delivery: "queued" });
    await releasePrompt(runId, 2);
    await releasePrompt(runId, 3);
    await awaitDialog(runId, "WaitingForUser");
    expect(
      (await userRows(runId)).map((message) => [
        message.content,
        message.delivery,
      ]),
    ).toEqual([
      ["message one", null],
      ["stranded", "prompted"],
      ["next", "prompted"],
    ]);
    expect(
      (await prompts(runId))
        .slice(1)
        .map(
          (command) => (command.ownerRef as { messageId?: string }).messageId,
        ),
    ).toEqual([strandedId, next.messageId]);
  }, 180_000);

  it("IT-EXTH-08 / R1-11 parks consecutive Scratch asks and IT-MQ-03 / IT-MQ-04 / IT-EDGE-MQ-01 stage, claim and authorize an exact answer file", async () => {
    const { generateToken } = await import("@/lib/tokens/secret");
    const { issueToken } = await import("@/lib/tokens/issue");
    const { POST: ask } =
      await import("@/app/api/v1/ext/scratch/human-asks/route");
    const { answerScratchQuestion } =
      await import("@/lib/scratch-runs/structured-question");
    const { SCRATCH_QUESTION_SCOPE, SCRATCH_QUESTION_PREFIX } =
      await import("@/lib/scratch-runs/structured-ask-contract");

    await db
      .insert(schema.projectMembers)
      .values({ projectId, userId: USER_ID, role: "member" })
      .onConflictDoNothing();
    const { runId, done } = await launchHeld(
      "Clarify two sequential decisions",
    );

    await runningTurn(runId);
    await expect
      .poll(async () => (await prompts(runId)).at(-1)?.state, {
        timeout: 30000,
      })
      .toBe("accepted");
    const firstPrompt = (await prompts(runId)).at(-1)!;
    const issuer = generateToken();

    await db.insert(schema.projectTokens).values({
      id: randomUUID(),
      project_id: projectId,
      owner_user_id: USER_ID,
      token_kind: "project",
      prefix: issuer.prefix,
      token_hash: issuer.hash,
      scopes: [SCRATCH_QUESTION_SCOPE],
      name:
        SCRATCH_QUESTION_PREFIX +
        [
          runId,
          firstPrompt.executionAssignmentId,
          firstPrompt.assignmentEpoch,
        ].join(":"),
      expires_at: new Date(Date.now() + 300000),
    });
    const personal = await issueToken(
      {
        projectId: null,
        ownerUserId: USER_ID,
        tokenKind: "user",
        name: "R1 personal responder",
        scopes: [
          "hitl:respond:human",
          "hitl:read",
          "hitl:inbox:read",
          "tasks:read",
          "scratch:read",
        ],
      },
      db,
    );
    const askRound = (
      requestKey: string,
      credential = issuer.secret,
      media = false,
    ) =>
      ask(
        new NextRequest("http://localhost/api/v1/ext/scratch/human-asks", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer " + credential,
          },
          body: JSON.stringify({
            requestKey,
            question: "Proceed with " + requestKey + "?",
            schema: {
              kind: "structured_ask",
              version: media ? 2 : 1,
              sections: [
                {
                  title: "Launch",
                  questions: [
                    {
                      id: "approve",
                      type: "boolean",
                      label: "Approve?",
                      required: true,
                    },
                    {
                      id: "related",
                      type: "lookup",
                      label: "Related task",
                      mode: "single",
                      required: false,
                      source: { kind: "server", catalog: "tasks" },
                    },
                    ...(media
                      ? [
                          {
                            id: "correction",
                            type: "image",
                            label: "Correction",
                            required: requestKey === "second",
                          },
                          {
                            id: "notes",
                            type: "file",
                            label: "Notes",
                            required: false,
                          },
                        ]
                      : []),
                  ],
                },
              ],
            },
          }),
        }),
      );

    expect((await askRound("first", personal.secret)).status).toBe(403);
    const initial = await askRound("first");

    expect(initial.status, await initial.clone().text()).toBe(202);
    const { questionId } = await initial.json();

    expect(await (await askRound("first")).json()).toMatchObject({
      questionId,
      state: "checkpoint_pending",
    });
    const { GET: pendingInbox } = await import("@/app/api/v1/ext/hitl/route");
    const beforeReady = await pendingInbox(
      new NextRequest("http://localhost/api/v1/ext/hitl", {
        headers: { authorization: "Bearer " + personal.secret },
      }),
    );

    expect(beforeReady.status).toBe(200);
    expect(await beforeReady.text()).not.toContain(questionId);
    await releasePrompt(runId, 1);
    await done;
    await awaitDialog(runId, "NeedsInput");
    const [opened] = await db
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, questionId));

    expect(opened.scratchQuestionSource?.commandId).toBe(firstPrompt.id);
    const { GET: runQuestions } =
      await import("@/app/api/v1/ext/runs/[runId]/hitl/route");
    const { GET: inbox } = await import("@/app/api/v1/ext/hitl/route");
    const headers = { authorization: "Bearer " + personal.secret };
    const runResponse = await runQuestions(
      new NextRequest(`http://localhost/api/v1/ext/runs/${runId}/hitl`, {
        headers,
      }),
      { params: Promise.resolve({ runId }) },
    );

    expect(runResponse.status).toBe(200);
    expect((await runResponse.json()).hitl).toContainEqual(
      expect.objectContaining({ hitlRequestId: questionId }),
    );
    const { updateScratchRunVisibility } =
      await import("@/lib/scratch-runs/visibility-service");
    const peer = {
      ...MOCK_SESSION_USER,
      id: randomUUID(),
      email: randomUUID() + "@example.test",
    };

    await db.insert(schema.users).values(peer);
    await db
      .insert(schema.projectMembers)
      .values({ projectId, userId: peer.id, role: "member" });
    const peerToken = await issueToken(
      {
        name: "shared peer",
        tokenKind: "user",
        projectId: null,
        ownerUserId: peer.id,
        scopes: ["hitl:read", "hitl:inbox:read", "tasks:read"],
      },
      db,
    );
    const boundOwner = await issueToken(
      {
        name: "project-scoped owner",
        tokenKind: "user",
        projectId,
        ownerUserId: USER_ID,
        scopes: ["hitl:read"],
      },
      db,
    );
    const serviceToken = await issueToken(
      { name: "shared service", projectId, scopes: ["hitl:read"] },
      db,
    );
    const { GET: options } =
      await import("@/app/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/lookup/[questionId]/route");
    const lookup = (secret: string) =>
      options(
        new NextRequest(
          `http://localhost/api/v1/ext/runs/${runId}/hitl/${questionId}/lookup/related`,
          { headers: { authorization: "Bearer " + secret } },
        ),
        {
          params: Promise.resolve({
            runId,
            hitlRequestId: questionId,
            questionId: "related",
          }),
        },
      );

    expect((await lookup(personal.secret)).status).toBe(200);
    await updateScratchRunVisibility({
      db,
      runId,
      viewerUserId: USER_ID,
      visibility: "project",
    });
    try {
      expect((await lookup(peerToken.secret)).status).toBe(404);
      for (const token of [peerToken, serviceToken, boundOwner]) {
        const query = (suffix: string) =>
          runQuestions(
            new NextRequest(
              `http://localhost/api/v1/ext/runs/${runId}/hitl${suffix}`,
              {
                headers: { authorization: "Bearer " + token.secret },
              },
            ),
            { params: Promise.resolve({ runId }) },
          );
        const peerRead = await query("");

        expect([200, 404]).toContain(peerRead.status);
        expect(await peerRead.text()).not.toContain(questionId);
        expect((await query("?schemaRequestId=" + questionId)).status).toBe(
          404,
        );
      }
    } finally {
      await updateScratchRunVisibility({
        db,
        runId,
        viewerUserId: USER_ID,
        visibility: "private",
      });
    }
    await db
      .update(schema.runs)
      .set({ status: "Failed" })
      .where(eq(schema.runs.id, runId));
    expect((await lookup(personal.secret)).status).toBe(404);
    await db
      .update(schema.runs)
      .set({ status: "NeedsInput" })
      .where(eq(schema.runs.id, runId));
    const page = await inbox(
      new NextRequest("http://localhost/api/v1/ext/hitl", { headers }),
    );

    expect(page.status).toBe(200);
    expect((await page.json()).items).toContainEqual(
      expect.objectContaining({ runId, hitlRequestId: questionId }),
    );
    vi.stubEnv("AUTH_SECRET", randomUUID());
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const { GET: scratchGet } =
      await import("@/app/api/v1/ext/projects/[slug]/scratch-runs/[runId]/route");
    const slug = `scratch-${projectId.slice(0, 8)}`;
    const readPointer = async () =>
      (
        await scratchGet(
          new NextRequest(
            `http://localhost/api/v1/ext/projects/${slug}/scratch-runs/${runId}`,
            { headers },
          ),
          { params: Promise.resolve({ slug, runId }) },
        )
      ).json();

    expect(await readPointer()).toMatchObject({
      hitlPath: `/api/v1/ext/runs/${runId}/hitl`,
    });
    const pinned = await readOffPageScratchAsk(db, USER_ID, runId, []);

    expect(pinned).toMatchObject({
      role: "system",
      content: "{}",
      structuredAsk: {
        id: questionId,
        closed: false,
        prompt: "Proceed with first?",
      },
    });
    expect(
      await readOffPageScratchAsk(db, USER_ID, runId, [pinned!.id]),
    ).toBeNull();
    const answer = {
      runId,
      questionId,
      userId: USER_ID,
      personalTokenId: personal.tokenId,
      response: { answers: { approve: false } },
      additionalNote: "Apply the second round.",
    };
    const [first, replay] = await Promise.all([
      answerScratchQuestion(db, answer),
      answerScratchQuestion(db, answer),
    ]);

    expect(first.state).toBe("accepted");
    expect(replay.state).toBe("accepted");
    expect(await readPointer()).not.toHaveProperty("hitlPath");
    expect(await readOffPageScratchAsk(db, USER_ID, runId, [])).toBeNull();
    const [answerMessage] = await db
      .select()
      .from(schema.runMessages)
      .where(
        eq(schema.runMessages.viaOperationId, "scratch-ask:" + questionId),
      );

    expect(answerMessage.content).toContain(answer.additionalNote);
    const deliveryFault = proxy.arm(
      {
        caseId: "r1-scratch-answer-delivery-" + runId,
        method: "POST",
        path: /^\/sessions\/[^/]+\/prompts$/,
      },
      "hold-request",
    );

    try {
      service.wakeQueuedScratchDispatch(db, runId);
      await deliveryFault.awaitReached();
      expect(await answerScratchQuestion(db, answer)).toMatchObject({
        state: "accepted",
        status: 202,
      });
      expect(await adapterCalls(runId, "session/prompt")).toHaveLength(1);
    } finally {
      deliveryFault.release();
    }
    await expect
      .poll(async () => (await adapterCalls(runId, "session/prompt")).length, {
        timeout: 30000,
      })
      .toBe(2);
    const [assignment] = await db
      .select()
      .from(schema.executionAssignments)
      .where(
        eq(schema.executionAssignments.id, firstPrompt.executionAssignmentId!),
      );
    const [host] = await db
      .select()
      .from(schema.executionHosts)
      .where(eq(schema.executionHosts.id, assignment.executionHostId));

    expect(host.capabilities).toMatchObject({
      structuredAskMediaVersion: 2,
      structuredAskFileRunners: ["claude:claude-sonnet-4-6"],
    });
    const next = await askRound("second", issuer.secret, true);

    expect(next.status, await next.clone().text()).toBe(202);
    const nextId = (await next.json()).questionId;

    expect(nextId).not.toBe(questionId);
    await releasePrompt(runId, 2);
    await awaitDialog(runId, "NeedsInput");
    const [delivered] = await db
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, questionId));

    expect(delivered).toMatchObject({
      respondedAt: expect.any(Date),
      additionalNote: answer.additionalNote,
      answerAttribution: {
        answeredVia: "personal_token",
        tokenId: personal.tokenId,
        ownerUserId: USER_ID,
      },
    });
    expect(
      (await prompts(runId)).filter(
        (item) =>
          (item.ownerRef as { messageId?: string }).messageId ===
          answerMessage.id,
      ),
    ).toHaveLength(1);
    await expect(
      answerScratchQuestion(db, {
        runId,
        questionId: nextId,
        userId: USER_ID,
        response: {
          answers: {
            approve: false,
            correction: { attachmentId: randomUUID() },
          },
        },
      }),
    ).rejects.toMatchObject({
      code: "NEEDS_INPUT",
      details: { reason: "upload_unavailable" },
    });
    for (const answers of [
      { approve: false },
      { approve: false, correction: "correction.png" },
    ]) {
      await expect(
        answerScratchQuestion(db, {
          runId,
          questionId: nextId,
          userId: USER_ID,
          response: { answers },
        }),
      ).rejects.toMatchObject({ code: "NEEDS_INPUT" });
    }
    const [secondQuestion] = await db
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, nextId));

    expect(secondQuestion.response).toBeNull();
    const { POST: reserve, GET: restore } =
      await import("@/app/api/runs/[runId]/hitl/[hitlRequestId]/fields/[fieldId]/uploads/route");
    const { PUT: upload } =
      await import("@/app/api/runs/[runId]/hitl/[hitlRequestId]/fields/[fieldId]/uploads/[uploadId]/content/route");
    const { DELETE: remove } =
      await import("@/app/api/runs/[runId]/hitl/[hitlRequestId]/fields/[fieldId]/uploads/[uploadId]/route");
    const path = { runId, hitlRequestId: nextId, fieldId: "correction" };
    const origin = "http://localhost";
    const draftUrl = `${origin}/api/runs/${runId}/hitl/${nextId}/fields/correction/uploads`;
    const image = await readFile(
      new URL("../../../app/apple-icon.png", import.meta.url),
    );
    const sha256 = createHash("sha256").update(image).digest("hex");
    const request = {
      intentKey: "correction",
      expectedDraftVersion: 0,
      name: "correction.png",
      byteSize: image.length,
      sha256,
      declaredMediaType: "image/png",
    };
    const notePath = { ...path, fieldId: "notes" };
    const noteUrl = draftUrl.replace("/correction/", "/notes/");
    const noteDraft = await reserve(
      new Request(noteUrl, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ ...request, intentKey: "expiring-note" }),
      }),
      { params: Promise.resolve(notePath) },
    );

    expect(noteDraft.status).toBe(201);
    const { uploadId: expiredDraft } = await noteDraft.json();
    const bodyStarted = Promise.withResolvers<void>();
    const continueBody = Promise.withResolvers<void>();
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          bodyStarted.resolve();
          await continueBody.promise;
          controller.enqueue(new Uint8Array(image));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const uploadInput: RequestInit & { duplex: "half" } = {
      method: "PUT",
      duplex: "half",
      body,
      headers: {
        origin,
        "content-type": "application/octet-stream",
        "content-digest": `sha-256=:${Buffer.from(sha256, "hex").toString("base64")}:`,
      },
    };
    const expiring = upload(
      new Request(`${noteUrl}/${expiredDraft}/content`, uploadInput),
      { params: Promise.resolve({ ...notePath, uploadId: expiredDraft }) },
    );

    try {
      await Promise.race([
        bodyStarted.promise,
        expiring.then(() => {
          throw new Error("The body never opened");
        }),
      ]);
      await db
        .update(schema.hitlMediaUploads)
        .set({ expiresAt: new Date(0) })
        .where(eq(schema.hitlMediaUploads.id, expiredDraft));
    } finally {
      continueBody.resolve();
    }
    const expired = await expiring;

    expect(expired.status, await expired.clone().text()).toBe(410);
    expect(await expired.json()).toMatchObject({
      details: { reason: "stage_expired" },
    });
    const [cleared] = await db
      .select({ lease: schema.hitlMediaUploads.ingressUntil })
      .from(schema.hitlMediaUploads)
      .where(eq(schema.hitlMediaUploads.id, expiredDraft));

    expect(cleared).toEqual({ lease: null });

    const reserveDraft = (body = request) =>
      reserve(
        new Request(draftUrl, {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        { params: Promise.resolve(path) },
      );
    const reserved = await reserveDraft();

    expect(reserved.status, await reserved.clone().text()).toBe(201);
    const { uploadId: abandonedDraft } = await reserved.json();

    expect((await reserveDraft()).status).toBe(200);
    expect(
      (await reserveDraft({ ...request, name: "unequal.png" })).status,
    ).toBe(409);
    expect(
      await (
        await restore(new Request(draftUrl), { params: Promise.resolve(path) })
      ).json(),
    ).toMatchObject({
      uploadId: abandonedDraft,
      draftVersion: 1,
      state: "reserved",
    });
    const [otherResponder] = await db
      .insert(schema.users)
      .values({
        email: `${randomUUID()}@example.test`,
        accountStatus: "active",
      })
      .returning();

    await db.insert(schema.projectMembers).values({
      projectId,
      userId: otherResponder.id,
      role: "member",
    });
    const { reserveStructuredAskUpload } =
      await import("@/lib/services/structured-ask-uploads");

    await expect(
      reserveStructuredAskUpload(
        db,
        {
          runId,
          requestId: nextId,
          fieldId: "correction",
          userId: otherResponder.id,
        },
        request,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "upload_unavailable" },
    });
    const put = (bytes: Buffer, stageId: string) =>
      upload(
        new Request(`${draftUrl}/${stageId}/content`, {
          method: "PUT",
          headers: {
            origin,
            "content-type": "application/octet-stream",
            "content-digest": `sha-256=:${Buffer.from(sha256, "hex").toString("base64")}:`,
          },
          body: new Uint8Array(bytes),
        }),
        { params: Promise.resolve({ ...path, uploadId: stageId }) },
      );
    const delayedSeal = proxy.arm(
      {
        caseId: "r3-scratch-delayed-seal-" + runId,
        method: "PUT",
        path: /^\/runtime-objects\/[^/]+\/content$/,
      },
      "hold-response",
    );
    const lateUpload = put(image, abandonedDraft);
    const replacements = await (async () => {
      try {
        await delayedSeal.awaitReached();
        const parallel = await put(
          image.subarray(0, image.length - 1),
          abandonedDraft,
        );

        expect(parallel.status).toBe(409);
        expect(await parallel.json()).toMatchObject({
          details: { reason: "upload_in_progress" },
        });

        return await Promise.all(
          ["replace-a", "replace-b"].map((intentKey) =>
            reserveDraft({ ...request, intentKey, expectedDraftVersion: 1 }),
          ),
        );
      } finally {
        delayedSeal.release();
      }
    })();

    expect((await lateUpload).status).toBe(409);
    expect(replacements.map((entry) => entry.status).sort()).toEqual([
      201, 409,
    ]);
    const replacement = replacements.find((entry) => entry.status === 201)!;
    const { uploadId } = await replacement.json();

    expect(
      await (
        await remove(
          new Request(`${draftUrl}/${abandonedDraft}?expectedDraftVersion=1`, {
            method: "DELETE",
            headers: { origin },
          }),
          { params: Promise.resolve({ ...path, uploadId: abandonedDraft }) },
        )
      ).status,
    ).toBe(409);
    expect((await put(image, abandonedDraft)).status).toBe(409);
    expect(
      (await put(Buffer.alloc(8 * 1024 * 1024 + 1), uploadId)).status,
    ).toBe(413);
    expect(
      (await put(image.subarray(0, image.length - 1), uploadId)).status,
    ).toBe(409);
    // A new request can recover the same reserved bytes after a Web process loses its lease.
    await db
      .update(schema.hitlMediaUploads)
      .set({ ingressUntil: new Date(0) })
      .where(eq(schema.hitlMediaUploads.id, uploadId));
    const staged = await put(image, uploadId);

    expect([200, 202], await staged.clone().text()).toContain(staged.status);
    const readDraft = async () =>
      (
        await restore(new Request(draftUrl), { params: Promise.resolve(path) })
      ).json();

    await expect
      .poll(readDraft, { timeout: 10_000 })
      .toMatchObject({ uploadId, state: "sealed" });
    const { attachmentId } = await readDraft();
    const mediaAnswer = {
      runId,
      questionId: nextId,
      userId: USER_ID,
      response: { answers: { approve: true, correction: { attachmentId } } },
    };

    for (const notes of [{ attachmentId }, { attachmentId: randomUUID() }]) {
      await expect(
        answerScratchQuestion(db, {
          ...mediaAnswer,
          response: { answers: { ...mediaAnswer.response.answers, notes } },
        }),
      ).rejects.toMatchObject({
        code: "NEEDS_INPUT",
        details: { reason: "upload_unavailable" },
      });
    }
    const injectedFailure = new Error("abort answer audit transaction");

    await expect(
      answerScratchQuestion(db, {
        ...mediaAnswer,
        audit: async () => {
          throw injectedFailure;
        },
      }),
    ).rejects.toBe(injectedFailure);
    expect(await readDraft()).toMatchObject({ state: "sealed", attachmentId });
    expect(
      await db
        .select()
        .from(schema.hitlMediaUses)
        .where(eq(schema.hitlMediaUses.requestId, nextId)),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(schema.runMessages)
        .where(eq(schema.runMessages.viaOperationId, "scratch-ask:" + nextId)),
    ).toEqual([]);
    expect(
      await Promise.all([
        answerScratchQuestion(db, mediaAnswer),
        answerScratchQuestion(db, mediaAnswer),
      ]),
    ).toEqual([
      expect.objectContaining({ state: "accepted" }),
      expect.objectContaining({ state: "accepted" }),
    ]);
    const [claimed] = await db
      .select()
      .from(schema.hitlMediaUploads)
      .where(eq(schema.hitlMediaUploads.id, uploadId));

    expect(claimed).toMatchObject({
      state: "claimed",
      publicationId: attachmentId,
    });
    expect(
      await (
        await remove(
          new Request(`${draftUrl}/${uploadId}?expectedDraftVersion=2`, {
            method: "DELETE",
            headers: { origin },
          }),
          { params: Promise.resolve({ ...path, uploadId }) },
        )
      ).status,
    ).toBe(409);
    const { readScratchQuestionMediaForPrompt } =
      await import("@/lib/scratch-runs/question-media-delivery");
    const recipient = {
      runId,
      assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
      operationId: "scratch-ask:" + nextId,
    };

    await expect(
      db.transaction((tx) =>
        readScratchQuestionMediaForPrompt(tx, {
          ...recipient,
          assignmentEpoch: assignment.epoch + 1,
        }),
      ),
    ).rejects.toMatchObject({
      details: { reason: "answer_media_delivery_unavailable" },
    });
    await db
      .update(schema.projectMembers)
      .set({ role: "viewer" })
      .where(
        and(
          eq(schema.projectMembers.projectId, projectId),
          eq(schema.projectMembers.userId, USER_ID),
        ),
      );
    await expect(
      db.transaction((tx) => readScratchQuestionMediaForPrompt(tx, recipient)),
    ).rejects.toMatchObject({
      details: { reason: "answer_media_delivery_unavailable" },
    });
    await expect(
      service.dispatchQueuedScratchMessages(db, runId),
    ).rejects.toMatchObject({
      details: { reason: "answer_media_delivery_unavailable" },
    });
    const [retained] = await db
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, nextId));

    expect(retained.response).toEqual(mediaAnswer.response);
    const [withheld] = await db
      .select()
      .from(schema.runMessages)
      .where(eq(schema.runMessages.viaOperationId, "scratch-ask:" + nextId));

    expect(withheld.delivery).toBe("queued");
    expect(await adapterCalls(runId, "session/prompt")).toHaveLength(2);
    await db
      .update(schema.projectMembers)
      .set({ role: "member" })
      .where(
        and(
          eq(schema.projectMembers.projectId, projectId),
          eq(schema.projectMembers.userId, USER_ID),
        ),
      );
    service.wakeQueuedScratchDispatch(db, runId);
    await expect
      .poll(
        async () =>
          (await adapterCalls(runId, "session/prompt")).at(-1)
            ?.stagedImageSha256,
        { timeout: 5_000 },
      )
      .toBe(sha256);
    await releasePrompt(runId, 3);
    await awaitDialog(runId, "WaitingForUser");
    expect(await answerScratchQuestion(db, mediaAnswer)).toMatchObject({
      state: "delivered",
      status: 200,
    });

    const sendOptionalRound = send(runId, "Start the optional upload round.");

    await expect
      .poll(
        async () => {
          const commands = await prompts(runId);

          return commands.length >= 4 && commands.at(-1)?.state === "accepted";
        },
        { timeout: 30_000 },
      )
      .toBe(true);
    const checkpointMessage = (await userRows(runId)).find(
      (m) => m.content === "Start the optional upload round.",
    )!;
    const earlier = await readScratchCheckpointHistory(db, {
      runId,
      sourceMessageId: checkpointMessage.id,
    });

    expect(earlier.find((m) => m.id === pinned!.id)?.content).toContain(
      "Proceed with first?",
    );
    expect(earlier.find((m) => m.id === answerMessage.id)?.content).toBe(
      "Approve? — false\nApply the second round.",
    );
    expect(earlier.find((m) => m.id === withheld.id)?.content).toBe(
      "Approve? — true",
    );
    expect(earlier.map((m) => m.content).join("\n")).not.toContain(
      attachmentId,
    );
    const omitted = await askRound("omitted", issuer.secret, true);

    expect(omitted.status, await omitted.clone().text()).toBe(202);
    const omittedQuestion = (await omitted.json()).questionId;

    await releasePrompt(runId, 4);
    await sendOptionalRound;
    await awaitDialog(runId, "NeedsInput");
    expect(
      await answerScratchQuestion(db, {
        runId,
        questionId: omittedQuestion,
        userId: USER_ID,
        response: { answers: { approve: false } },
      }),
    ).toMatchObject({ state: "accepted" });
    expect(
      await db
        .select()
        .from(schema.hitlMediaUses)
        .where(eq(schema.hitlMediaUses.requestId, omittedQuestion)),
    ).toEqual([]);
    service.wakeQueuedScratchDispatch(db, runId);
    await releasePrompt(runId, 5);
    await awaitDialog(runId, "WaitingForUser");
  }, 180_000);
});
