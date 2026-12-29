// ADR-166 Stage A (T4.4, Q1–Q3): a project scratch run's placement lifecycle
// against a real Postgres + a real git worktree, on a fake local execution
// host:
//   Q1 the launch mints the `launch` generation, adopts the worktree ONCE and
//      creates the session through the bound client (handle-form payload);
//      `scratch_runs.supervisor_session_id` equals the default run_session's
//      `host_session_id` written by the create ack;
//   Q2 an interrupt is a fenced `session.cancel` command against that session;
//   Q3 the recover route mints `scratch_recover` over the crash-released
//      launch generation, resumes on the stored ACP handle, and re-uses the
//      adopted workspace handle (no second adoption);
//   Q4 a create failure after the recover claim rolls the claim back (run back
//      to Crashed, the minted generation released `scratch_recover_rollback`);
//   Q5 two concurrent recovers serialize on the status CAS: one 202, one 409,
//      exactly one new generation.

import type { ExecutionHosts } from "@/lib/execution-host";
import type { ScratchLaunchInput } from "@/lib/scratch-runs/types";

import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { NextRequest } from "next/server";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import pino from "pino";

import { createDirectKnowledgeRecord } from "@/lib/brain/knowledge-direct";
import * as schema from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { recordScratchTurnCheckpoint } from "@/lib/scratch-runs/turn-checkpoint";
import { SessionInventoryPending } from "@/lib/execution-host/session-inventory";
import { MaisterError } from "@/lib/errors";
import { rememberPersonalMemory } from "@/lib/librarian/memory";
import { redriveOwnedScratchCreate } from "@/lib/scratch-runs/create-recovery";
import { rollbackScratchClaim } from "@/lib/scratch-runs/respawn";
import {
  completeOwnedScratchCreate,
  ScratchCreateHandoffPending,
} from "@/lib/scratch-runs/create-continuation";
import { launchCheckpointBranchUntilReady } from "@/lib/scratch-runs/service";
import { readCreateIntent } from "@/lib/execution-host/create-intent";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import {
  primeResolverForTests,
  resetResolverForTests,
} from "@/lib/execution-host/resolver";
import * as lifecycle from "@/lib/server-lifecycle";
import { seedReadyProjectSupervisor } from "@/test-support/retained-outbound-host";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { listCommandsForRun } from "@/lib/execution-host/commands";
import { readyExecutionHostCapabilities } from "@/test-support/supervisor-health-fixture";
import {
  createFakeExecutionHost,
  definitiveUnavailableError,
  fakeExecutionHosts,
  type FakeExecutionHost,
} from "@/test-support/fake-execution-host";
import { migrateTestDatabase } from "@/test-support/migrate-test-database";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

import { CAPABILITY_EVIDENCE_VERSION } from "../../../../runtime/structured-ask-capability";

const execFileAsync = promisify(execFile);
const USER_ID = "scratch-placement-user";

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

// The real prompt-admission fence, spied so the A4 cases can force its
// timeout window (no durable incarnation yet) without faking what follows.
const admission = vi.hoisted(() => ({
  wait: null as null | ReturnType<typeof vi.fn>,
}));

vi.mock("@/lib/execution-host/prompt-incarnation", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/lib/execution-host/prompt-incarnation")
    >();

  admission.wait = vi.fn(actual.waitForPromptIncarnation);

  return { ...actual, waitForPromptIncarnation: admission.wait };
});
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  requireActiveSession: vi.fn(async () => ({
    id: "scratch-placement-user",
    email: "scratch@test",
    role: "admin",
  })),
  requireProjectAction: vi.fn(async () => undefined),
  requireProjectActionForUser: vi.fn(async () => undefined),
}));

let launchScratchRunStaged: typeof import("@/lib/scratch-runs/service").launchScratchRunStaged;
let interruptScratchRun: typeof import("@/lib/scratch-runs/service").interruptScratchRun;
let markScratchCrashed: typeof import("@/lib/scratch-runs/service").markScratchCrashed;
let sendScratchUserMessage: typeof import("@/lib/scratch-runs/service").sendScratchUserMessage;
let finalizeLifecycleOperation: typeof import("@/lib/workbench-lifecycle/service").finalizeLifecycleOperation;
let recoverRoute: typeof import("@/app/api/scratch-runs/[runId]/recover/route").POST;

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase<typeof schema>;
let fake: FakeExecutionHost;
let hosts: ExecutionHosts;
let tmpRoot: string;
let projectId: string;
let projectSlug: string;
const savedEnv: Record<string, string | undefined> = {};

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args]);

  return stdout;
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "scratch_placement_test",
  });
  db = testDatabase.db;
  fake = createFakeExecutionHost();
  ({ hosts } = await fakeExecutionHosts(db, { fake }));
  ({
    launchScratchRunStaged,
    interruptScratchRun,
    markScratchCrashed,
    sendScratchUserMessage,
  } = await import("@/lib/scratch-runs/service"));
  ({ finalizeLifecycleOperation } =
    await import("@/lib/workbench-lifecycle/service"));
  ({ POST: recoverRoute } =
    await import("@/app/api/scratch-runs/[runId]/recover/route"));

  tmpRoot = await mkdtemp(join(tmpdir(), "scratch-placement-"));
  for (const key of [
    "DB_URL",
    "MAISTER_RUNTIME_ROOT",
    "MAISTER_WORKTREES_ROOT",
  ]) {
    savedEnv[key] = process.env[key];
  }
  process.env.DB_URL = testDatabase.container.getConnectionUri();
  process.env.MAISTER_RUNTIME_ROOT = join(tmpRoot, "runtime");
  process.env.MAISTER_WORKTREES_ROOT = join(tmpRoot, "worktrees");

  const repo = join(tmpRoot, "repo");
  const runnerId = randomUUID();

  await execFileAsync("git", ["init", "-q", "-b", "main", repo]);
  await git(repo, "config", "user.email", "t@t.local");
  await git(repo, "config", "user.name", "T");
  await git(repo, "config", "commit.gpgsign", "false");
  await writeFile(join(repo, "base.txt"), "base\n");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-q", "-m", "base");

  projectId = randomUUID();
  projectSlug = `scratch-${projectId.slice(0, 8)}`;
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
    slug: projectSlug,
    name: "Scratch placement",
    repoPath: repo,
    taskKey: "SCR",
  });
  await db.insert(schema.projectMembers).values({
    projectId,
    userId: USER_ID,
    role: "owner",
  });
}, 180_000);

afterAll(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await testDatabase?.stop();
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
});

function launchBody(): ScratchLaunchInput {
  return {
    projectId,
    baseBranch: "main",
    prompt: "say hello",
    reasoningEffort: "high",
    attachments: [],
  };
}

async function assignmentRows(runId: string) {
  return await db
    .select({
      epoch: schema.executionAssignments.epoch,
      state: schema.executionAssignments.state,
      placementReason: schema.executionAssignments.placementReason,
      releasedReason: schema.executionAssignments.releasedReason,
      executionWorkspaceId: schema.executionAssignments.executionWorkspaceId,
    })
    .from(schema.executionAssignments)
    .where(eq(schema.executionAssignments.runId, runId))
    .orderBy(schema.executionAssignments.epoch);
}

async function scratchAndSession(runId: string) {
  const [scratch] = await db
    .select({
      dialogStatus: schema.scratchRuns.dialogStatus,
    })
    .from(schema.scratchRuns)
    .where(eq(schema.scratchRuns.runId, runId));
  const [session] = await db
    .select({
      hostSessionId: schema.runSessions.hostSessionId,
      acpSessionId: schema.runSessions.acpSessionId,
    })
    .from(schema.runSessions)
    .where(
      and(
        eq(schema.runSessions.runId, runId),
        eq(schema.runSessions.sessionName, "default"),
      ),
    );

  return { scratch, session };
}

function payloadOf(call: { envelope: { payload: unknown } | null }) {
  return call.envelope?.payload as Record<string, unknown>;
}

function userPromptOf(call: { envelope: { payload: unknown } | null }): string {
  const { prompt } = payloadOf(call);

  if (typeof prompt !== "string") throw new Error("Expected a prompt payload");

  // These fixtures send a single paragraph. Separate the optional guide.
  return prompt.startsWith("## MAIster memory-authoring (")
    ? prompt.slice(prompt.lastIndexOf("\n\n") + 2)
    : prompt;
}

it("branches the frozen pre-request workspace and conversation into one independent fresh session", async () => {
  const memberId = randomUUID();

  await db
    .insert(schema.projectMembers)
    .values({ id: memberId, projectId, userId: USER_ID, role: "owner" })
    .onConflictDoNothing();
  const created = new Set<string>();

  onTestFinished(async () => {
    for (const runId of created) {
      await markScratchCrashed({
        db,
        runId,
        err: new Error("Branch fixture complete"),
      });
    }
    await db
      .delete(schema.projectMembers)
      .where(eq(schema.projectMembers.id, memberId));
  });
  const launch = async (args: Parameters<typeof launchScratchRunStaged>[0]) => {
    const generator = launchScratchRunStaged(args, { executionHosts: hosts });
    let step = await generator.next();

    while (!step.done) step = await generator.next();
    created.add(step.value.runId);

    return step.value;
  };
  const { host } = await fakeExecutionHosts(db, { fake });
  const [qualified] = await db
    .update(schema.executionHosts)
    .set({
      capabilities: {
        ...host.capabilities,
        workspaceFileRefV1: true,
        capabilityEvidence: {
          sourceMode: "direct",
          evidenceVersion: CAPABILITY_EVIDENCE_VERSION,
          bootId: fake.identity.bootId,
          storeId: null,
          observedAt: new Date().toISOString(),
        },
      },
    })
    .where(eq(schema.executionHosts.id, host.id))
    .returning();

  primeResolverForTests(qualified);
  onTestFinished(async () => {
    await db
      .update(schema.executionHosts)
      .set({ capabilities: host.capabilities })
      .where(eq(schema.executionHosts.id, host.id));
    primeResolverForTests(host);
  });
  const source = await launch({
    body: {
      ...launchBody(),
      prompt: "first question",
      attachments: [{ kind: "file_path", value: "base.txt" }],
    },
    userId: USER_ID,
  });

  expect(fake.callsOf("sendPrompt").at(-1)).toMatchObject({
    envelope: {
      payload: {
        contentBlocks: expect.arrayContaining([
          expect.objectContaining({
            type: "workspace_file_ref",
            relativePath: "base.txt",
            ordinal: 0,
          }),
        ]),
      },
    },
  });
  const cwd = join(
    process.env.MAISTER_WORKTREES_ROOT!,
    projectSlug,
    source.runId,
  );

  await writeFile(join(cwd, "work.txt"), "before the second request");
  await sendScratchUserMessage({
    runId: source.runId,
    body: {
      content: "original second question",
      attachments: [
        { kind: "text_note", value: "kept note" },
        { kind: "file_path", value: "later-only.txt" },
      ],
    },
    executionHosts: hosts,
  });
  const [point] = await db
    .select({ id: schema.runMessages.id })
    .from(schema.runMessages)
    .where(
      and(
        eq(schema.runMessages.runId, source.runId),
        eq(schema.runMessages.content, "original second question"),
      ),
    );

  await writeFile(join(cwd, "work.txt"), "only in original after the request");
  await sendScratchUserMessage({
    runId: source.runId,
    body: { content: "a later question", attachments: [] },
    executionHosts: hosts,
  });

  const selected = await db
    .select()
    .from(schema.scratchAttachments)
    .where(eq(schema.scratchAttachments.messageId, point.id));
  const note = selected.find((row) => row.kind === "text_note")!;
  const missing = selected.find((row) => row.kind === "file_path")!;
  const branch = {
    userId: USER_ID,
    body: {
      ...launchBody(),
      prompt: "edited second question",
      launchKey: randomUUID(),
      attachments: [{ kind: "text_note" as const, value: "kept note" }],
    },
    checkpointBranch: {
      sourceRunId: source.runId,
      sourceMessageId: point.id,
      attachmentIds: [note.id],
    },
  };
  const repo = join(tmpRoot, "repo");
  const branchesBefore = (
    await git(repo, "branch", "--format=%(refname:short)")
  )
    .trim()
    .split("\n");
  const treesBefore = (await git(repo, "worktree", "list", "--porcelain"))
    .split("\n")
    .filter((line) => line.startsWith("worktree "));

  await expect(
    launch({
      ...branch,
      body: {
        ...branch.body,
        launchKey: randomUUID(),
        attachments: [{ kind: "file_path", value: "later-only.txt" }],
      },
      checkpointBranch: {
        ...branch.checkpointBranch,
        attachmentIds: [missing.id],
      },
    }),
  ).rejects.toMatchObject({
    details: { reason: "scratch_branch_attachment_unavailable" },
  });
  const [child, retry] = await Promise.all([launch(branch), launch(branch)]);
  const branchesAfter = (await git(repo, "branch", "--format=%(refname:short)"))
    .trim()
    .split("\n");
  const treesAfter = (await git(repo, "worktree", "list", "--porcelain"))
    .split("\n")
    .filter((line) => line.startsWith("worktree "));

  expect(
    branchesAfter.filter((branchName) => !branchesBefore.includes(branchName)),
  ).toEqual([child.status.branchName]);
  expect(treesAfter.filter((tree) => !treesBefore.includes(tree))).toEqual([
    expect.stringContaining(child.runId),
  ]);
  expect(child.runId).toBe(retry.runId);
  expect(
    child.status.dialogStatus === "WaitingForUser" ||
      retry.status.dialogStatus === "WaitingForUser",
  ).toBe(true);
  const childCwd = join(
    process.env.MAISTER_WORKTREES_ROOT!,
    projectSlug,
    child.runId,
  );

  expect(await readFile(join(childCwd, "work.txt"), "utf8")).toBe(
    "before the second request",
  );
  expect(await readFile(join(cwd, "work.txt"), "utf8")).toBe(
    "only in original after the request",
  );
  expect(
    await git(childCwd, "status", "--porcelain", "--", "work.txt"),
  ).toContain("?? work.txt");

  const prompts = fake
    .callsOf("sendPrompt")
    .filter((call) => call.envelope?.fence.runId === child.runId);

  expect(prompts).toHaveLength(1);
  expect(payloadOf(prompts[0]).prompt).toContain("first question");
  expect(payloadOf(prompts[0]).prompt).toContain("edited second question");
  expect(payloadOf(prompts[0]).prompt).toContain("kept note");
  expect(payloadOf(prompts[0]).prompt).not.toContain(
    "original second question",
  );
  expect(payloadOf(prompts[0]).prompt).not.toContain("a later question");
  expect(
    (await scratchAndSession(child.runId)).session.acpSessionId,
  ).not.toEqual((await scratchAndSession(source.runId)).session.acpSessionId);
  const childUsers = await db
    .select()
    .from(schema.runMessages)
    .where(
      and(
        eq(schema.runMessages.runId, child.runId),
        eq(schema.runMessages.role, "user"),
      ),
    )
    .orderBy(asc(schema.runMessages.sequence));

  expect(childUsers.map((row) => row.content)).toEqual([
    "first question",
    "edited second question",
  ]);

  const childAttachments = await db
    .select()
    .from(schema.scratchAttachments)
    .where(eq(schema.scratchAttachments.runId, child.runId));

  expect(childAttachments).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        messageId: childUsers[0].id,
        kind: "file_path",
        value: join(childCwd, "base.txt"),
      }),
      expect.objectContaining({
        messageId: childUsers[1].id,
        kind: "text_note",
        value: "kept note",
      }),
    ]),
  );
  const [childNote] = childAttachments.filter(
    (row) => row.kind === "text_note",
  );
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  fake.setPromptBehavior(async () => {
    await held;

    return { stopReason: "end_turn", meta: null };
  });
  const nested = await launchCheckpointBranchUntilReady(
    {
      ...branch,
      body: { ...branch.body, launchKey: randomUUID(), prompt: "" },
      checkpointBranch: {
        sourceRunId: child.runId,
        sourceMessageId: childUsers[1].id,
        attachmentIds: [childNote.id],
      },
    },
    { executionHosts: hosts },
  );

  created.add(nested.runId);
  try {
    await expect
      .poll(
        () =>
          fake
            .callsOf("sendPrompt")
            .filter((call) => call.envelope?.fence.runId === nested.runId)
            .length,
        { timeout: 15_000, interval: 50 },
      )
      .toBe(1);
    expect((await scratchAndSession(nested.runId)).scratch.dialogStatus).toBe(
      "Running",
    );
  } finally {
    release();
    fake.setPromptBehavior(async () => ({
      stopReason: "end_turn",
      meta: null,
    }));
  }
  await expect
    .poll(
      async () => (await scratchAndSession(nested.runId)).scratch.dialogStatus,
      { timeout: 15_000, interval: 50 },
    )
    .toBe("WaitingForUser");
  const [nestedPrompt] = fake
    .callsOf("sendPrompt")
    .filter((call) => call.envelope?.fence.runId === nested.runId);

  expect(payloadOf(nestedPrompt).prompt).toContain("first question");
  expect(payloadOf(nestedPrompt).prompt).toContain("kept note");
  const [replayedNote] = await db
    .select()
    .from(schema.scratchAttachments)
    .innerJoin(
      schema.runMessages,
      eq(schema.runMessages.id, schema.scratchAttachments.messageId),
    )
    .where(
      and(
        eq(schema.scratchAttachments.runId, nested.runId),
        eq(schema.scratchAttachments.kind, "text_note"),
      ),
    );

  expect(replayedNote.run_messages.content).toBe("");
  expect(payloadOf(nestedPrompt).prompt).not.toContain(
    "edited second question",
  );
}, 90_000);

it.each([
  "nonempty",
  "empty",
  "handoff_sql_failure",
  "handoff_read_failure",
] as const)(
  "retains an unposted initial create and its %s prompt for durable scratch rediscovery",
  async (promptKind) => {
    const marker =
      promptKind === "empty"
        ? ""
        : promptKind === "handoff_sql_failure"
          ? "SCRATCH_POST_ACK_PRIVATE_SENTINEL"
          : promptKind === "handoff_read_failure"
            ? "SCRATCH_POST_ACK_READ_PRIVATE_SENTINEL"
            : `retained initial ${randomUUID()}`;
    const postAckFailure =
      promptKind === "handoff_sql_failure" ||
      promptKind === "handoff_read_failure";
    const originalDb = db;
    let createAcknowledged = false;
    let readFaultPending = promptKind === "handoff_read_failure";

    if (promptKind === "handoff_read_failure")
      db = new Proxy(originalDb, {
        get(target, property, receiver) {
          if (property !== "transaction")
            return Reflect.get(target, property, receiver);

          return async <T>(
            fn: (
              tx: Parameters<Parameters<typeof originalDb.transaction>[0]>[0],
            ) => Promise<T>,
            config?: Parameters<typeof originalDb.transaction>[1],
          ): Promise<T> =>
            originalDb.transaction(async (tx) => {
              const result = await fn(tx);

              if (createAcknowledged && readFaultPending) {
                readFaultPending = false;
                await tx.execute(sql`SELECT ${marker}::integer`);
              }

              return result;
            }, config);
        },
      });
    const originalCreate = fake.transport.createSession.bind(fake.transport);
    const originalUrl = process.env.MAISTER_SUPERVISOR_URL;
    const { createLocalDirectTransport } =
      await import("@/lib/execution-host/transports/local-direct");
    const wire = createLocalDirectTransport();
    let ready = postAckFailure;
    let handoffGuardInstalled = false;
    const posts: string[] = [];
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://localhost");

      if (request.method === "GET" && url.pathname === "/sessions") {
        if (ready)
          response.setHeader("X-Maister-Session-Ownership-Version", "1");
        response.writeHead(200, { "content-type": "application/json" });
        response.end("[]");

        return;
      }
      if (request.method === "GET" && url.pathname.startsWith("/commands/")) {
        void fake.transport
          .getCommandReceipt(url.pathname.slice("/commands/".length))
          .then((receipt) => {
            response.writeHead(receipt ? 200 : 404, {
              "content-type": "application/json",
            });
            response.end(
              JSON.stringify(
                receipt ?? { code: "PRECONDITION", message: "unknown command" },
              ),
            );
          });

        return;
      }
      const chunks: Buffer[] = [];

      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        void (async () => {
          const envelope = JSON.parse(
            Buffer.concat(chunks).toString("utf8"),
          ) as Parameters<typeof originalCreate>[0];

          posts.push(envelope.command.id);
          const result = await originalCreate(envelope);

          createAcknowledged = true;

          response.writeHead(201, { "content-type": "application/json" });
          response.end(JSON.stringify(result));
        })().catch(() => {
          response.writeHead(500);
          response.end();
        });
      });
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();

    if (!address || typeof address === "string")
      throw new Error("Scratch readiness peer has no address");
    process.env.MAISTER_SUPERVISOR_URL = `http://127.0.0.1:${address.port}`;
    fake.transport.createSession = (envelope, options) =>
      wire.createSession(envelope, options);
    let worker:
      | ReturnType<
          typeof import("@/lib/agents/continuation-worker").startAgentContinuationWorker
        >
      | undefined;
    let createdRunId: string | undefined;

    try {
      if (promptKind === "handoff_sql_failure") {
        await db.execute(
          sql`CREATE FUNCTION scratch_handoff_failure_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'controlled private handoff failure' USING ERRCODE = '23514', CONSTRAINT = 'scratch_handoff_failure_guard'; END $$`,
        );
        await db.execute(
          sql`CREATE TRIGGER scratch_handoff_failure_guard BEFORE UPDATE OF active_prompt_intent ON scratch_runs FOR EACH ROW WHEN (NEW.active_prompt_intent IS NOT NULL) EXECUTE FUNCTION scratch_handoff_failure_guard()`,
        );
        handoffGuardInstalled = true;
      }
      const generator = launchScratchRunStaged(
        { body: { ...launchBody(), prompt: marker }, userId: USER_ID },
        { executionHosts: hosts },
      );
      let failure: unknown;
      let response:
        | Awaited<
            ReturnType<
              typeof import("@/lib/scratch-runs/service").launchScratchRun
            >
          >
        | undefined;
      const stages: string[] = [];

      try {
        let step = await generator.next();

        while (!step.done) {
          stages.push((step.value as { stage: string }).stage);
          step = await generator.next();
        }
        response = step.value;
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeUndefined();
      expect(response).toBeDefined();
      createdRunId = response!.runId;
      const [pending] = await db
        .select({ run: schema.runs, scratch: schema.scratchRuns })
        .from(schema.scratchRuns)
        .innerJoin(schema.runs, eq(schema.runs.id, schema.scratchRuns.runId))
        .where(eq(schema.scratchRuns.runId, createdRunId));

      if (postAckFailure)
        expect(
          JSON.stringify({
            message: pending.scratch.errorMessage,
            details: pending.scratch.errorMetadata,
          }),
        ).not.toContain(marker);
      expect(pending.run.status).toBe("Running");
      expect(pending.scratch.dialogStatus).toBe("Starting");
      expect(stages).not.toContain("session_ready");
      expect(response).toMatchObject({
        runId: createdRunId,
        status: { dialogStatus: "Starting" },
      });
      const before = await db
        .select()
        .from(schema.executionCommands)
        .where(
          and(
            eq(schema.executionCommands.runId, createdRunId),
            eq(schema.executionCommands.kind, "session.create"),
          ),
        );

      expect(before).toHaveLength(1);
      expect(before[0]).toMatchObject({
        state: postAckFailure ? "succeeded" : "queued",
        createIntent: {
          owner: { variant: "scratch", scratchRunId: createdRunId },
          continuation: {
            kind: "initial",
            payload: marker ? { prompt: marker } : null,
          },
        },
      });
      expect(posts).toEqual(postAckFailure ? [before[0].id] : []);
      if (postAckFailure) {
        expect(
          fake
            .callsOf("sendPrompt")
            .filter((call) => call.envelope?.fence.runId === createdRunId),
        ).toHaveLength(0);
        expect((await assignmentRows(createdRunId)).at(-1)).toMatchObject({
          state: "active",
          epoch: 1,
        });
        const incarnations = await db
          .select()
          .from(schema.runSessionIncarnations)
          .where(eq(schema.runSessionIncarnations.runId, createdRunId));

        expect(incarnations).toHaveLength(1);
        expect(incarnations[0].state).toMatch(/^(created|active)$/);
        const execution = await hosts.executionFor(createdRunId);
        const retained = readCreateIntent(
          before[0],
          execution.client.host.hostKey,
        );
        const binding = (await scratchAndSession(createdRunId)).session;

        if (
          retained.intent.owner.variant !== "scratch" ||
          !binding.hostSessionId ||
          !binding.acpSessionId
        )
          throw new Error(
            "Expected a current created scratch session and its original owner",
          );
        if (promptKind === "handoff_read_failure") readFaultPending = true;
        const handoffFailure: unknown = await completeOwnedScratchCreate(
          db as never,
          execution,
          retained.intent.owner,
          {
            sessionId: binding.hostSessionId,
            acpSessionId: binding.acpSessionId,
          },
        ).then(
          () => null,
          (error: unknown) => error,
        );
        const records: string[] = [];
        const diagnosticLog = pino(
          { level: "debug" },
          {
            write: (chunk: string) => {
              records.push(chunk);
            },
          },
        );

        diagnosticLog.error(
          { err: handoffFailure },
          "scratch-handoff-diagnostic",
        );
        expect(handoffFailure).toBeInstanceOf(ScratchCreateHandoffPending);
        expect(handoffFailure).toMatchObject({
          details: {
            stage: "scratch_create_handoff",
            diagnostics: {
              stage: "scratch_create_handoff",
              sqlState:
                promptKind === "handoff_read_failure" ? "22P02" : "23514",
              ...(promptKind === "handoff_sql_failure"
                ? { constraint: "scratch_handoff_failure_guard" }
                : {}),
            },
          },
        });
        expect(JSON.stringify({ handoffFailure, records })).not.toContain(
          marker,
        );
        if (handoffGuardInstalled)
          await db.execute(
            sql`DROP TRIGGER scratch_handoff_failure_guard ON scratch_runs`,
          );
        if (handoffGuardInstalled)
          await db.execute(sql`DROP FUNCTION scratch_handoff_failure_guard()`);
        handoffGuardInstalled = false;
      }
      ready = true;
      const { startAgentContinuationWorker } =
        await import("@/lib/agents/continuation-worker");

      worker = startAgentContinuationWorker({
        db: db as never,
        executionHosts: hosts,
      });
      await expect
        .poll(
          async () =>
            (await scratchAndSession(createdRunId!)).scratch.dialogStatus,
          { timeout: 30_000, interval: 50 },
        )
        .toBe("WaitingForUser");
      const after = await db
        .select()
        .from(schema.executionCommands)
        .where(
          and(
            eq(schema.executionCommands.runId, createdRunId),
            eq(schema.executionCommands.kind, "session.create"),
          ),
        );

      expect(after.map((command) => command.id)).toEqual([before[0].id]);
      expect(after[0].createIntent).toEqual(before[0].createIntent);
      expect(posts).toEqual([before[0].id]);
      const prompts = fake
        .callsOf("sendPrompt")
        .filter((call) => call.envelope?.fence.runId === createdRunId);

      expect(prompts).toHaveLength(marker ? 1 : 0);
      if (marker) expect(userPromptOf(prompts[0])).toBe(marker);
    } finally {
      await worker?.stop();
      db = originalDb;
      if (handoffGuardInstalled) {
        await db.execute(
          sql`DROP TRIGGER scratch_handoff_failure_guard ON scratch_runs`,
        );
        await db.execute(sql`DROP FUNCTION scratch_handoff_failure_guard()`);
      }
      fake.transport.createSession = originalCreate;
      if (originalUrl === undefined) delete process.env.MAISTER_SUPERVISOR_URL;
      else process.env.MAISTER_SUPERVISOR_URL = originalUrl;
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      if (createdRunId)
        await markScratchCrashed({
          db: db as never,
          runId: createdRunId,
          err: new Error("Fixture complete"),
        });
    }
  },
  90_000,
);

it.each(["succeeded", "refused", "private_sql_failure"] as const)(
  "retains a pending recovery create until it is %s without allocating another epoch",
  async (outcome) => {
    const generator = launchScratchRunStaged(
      { body: launchBody(), userId: USER_ID },
      { executionHosts: hosts },
    );
    let step = await generator.next();

    while (!step.done) step = await generator.next();
    const runId = step.value.runId;
    const { session } = await scratchAndSession(runId);

    fake.sessions.delete(session.hostSessionId!);
    await markScratchCrashed({
      db,
      runId,
      err: new Error("Fixture lost original session"),
    });
    const [source] = await db
      .select()
      .from(schema.runs)
      .where(eq(schema.runs.id, runId));
    const originalCreate = fake.transport.createSession;
    const prompt = `recover exact ${randomUUID()}`;

    fake.transport.createSession = async (envelope) => {
      throw new SessionInventoryPending(
        envelope.fence.runId,
        new MaisterError("EXECUTOR_UNAVAILABLE", "Inventory is unproven", {
          details: { reason: "session_inventory_unproven" },
        }),
      );
    };
    try {
      const response = await recoverRoute(
        new NextRequest(`http://localhost/api/scratch-runs/${runId}/recover`, {
          method: "POST",
          headers: {
            origin: "http://localhost",
            "content-type": "application/json",
          },
          body: JSON.stringify({ prompt }),
        }),
        { params: Promise.resolve({ runId }) },
      );

      expect(response.status).toBe(202);
      await expect(response.json()).resolves.toMatchObject({
        runId,
        dialogStatus: "Starting",
        delivery: "queued",
      });
      const [before] = await db
        .select()
        .from(schema.executionCommands)
        .where(
          and(
            eq(schema.executionCommands.runId, runId),
            eq(schema.executionCommands.kind, "session.create"),
            eq(schema.executionCommands.assignmentEpoch, 2),
          ),
        );

      expect(before).toMatchObject({
        state: "queued",
        createIntent: {
          continuation: {
            kind: "recovery",
            payload: { prompt },
            recoveryState: {
              status: "Crashed",
              currentStepId: source.currentStepId,
              resumeRequestedAt:
                source.resumeRequestedAt?.toISOString() ?? null,
            },
          },
        },
      });
      expect((await assignmentRows(runId)).at(-1)).toMatchObject({
        epoch: 2,
        state: "active",
      });
      fake.transport.createSession = originalCreate;
      if (outcome === "refused")
        fake.failOnce("createSession", definitiveUnavailableError());
      const privateSentinel = "SCRATCH_PRIVATE_CREATE_DIAGNOSTIC_SENTINEL";

      if (outcome === "private_sql_failure") {
        const failure: unknown = await db
          .transaction(async (tx) => {
            await tx.execute(
              sql`CREATE TEMP TABLE scratch_private_failure_probe (payload jsonb CONSTRAINT scratch_private_failure_guard CHECK (false)) ON COMMIT DROP`,
            );
            await tx.execute(
              sql`INSERT INTO scratch_private_failure_probe (payload) VALUES (${JSON.stringify({ env: { PRIVATE_TOKEN: privateSentinel }, continuation: before.createIntent })}::jsonb)`,
            );
          })
          .then(
            () => null,
            (error: unknown) => error,
          );

        expect(failure).toBeInstanceOf(Error);
        if (!(failure instanceof Error))
          throw new Error("Expected a real private SQL admission failure");
        expect(failure.message).toContain(privateSentinel);
        await rollbackScratchClaim(
          db,
          runId,
          before.executionAssignmentId,
          {
            status: "Crashed",
            currentStepId: source.currentStepId,
            resumeRequestedAt: source.resumeRequestedAt,
          },
          "scratch_create_recovery_failed",
          { commandId: before.id, error: failure },
        );
      }
      await expect
        .poll(
          async () => {
            if (outcome !== "private_sql_failure")
              await redriveOwnedScratchCreate(db as never, runId, hosts);

            return (await scratchAndSession(runId)).scratch.dialogStatus;
          },
          { timeout: 15_000, interval: 50 },
        )
        .toBe(outcome === "succeeded" ? "WaitingForUser" : "Crashed");
      const assignments = await assignmentRows(runId);
      const [after] = await db
        .select()
        .from(schema.executionCommands)
        .where(eq(schema.executionCommands.id, before.id));

      expect(assignments).toHaveLength(2);
      expect(assignments.at(-1)).toMatchObject({
        epoch: 2,
        state: outcome === "succeeded" ? "active" : "released",
      });
      expect(after.createIntent).toEqual(before.createIntent);
      const recoveryPrompts = fake
        .callsOf("sendPrompt")
        .filter(
          (call) =>
            call.envelope?.fence.runId === runId &&
            call.envelope.fence.assignmentEpoch === 2,
        );

      expect(recoveryPrompts).toHaveLength(outcome === "succeeded" ? 1 : 0);
      if (outcome === "succeeded")
        expect(userPromptOf(recoveryPrompts[0])).toBe(prompt);
      else {
        const [restored] = await db
          .select()
          .from(schema.runs)
          .where(eq(schema.runs.id, runId));
        const [scratch] = await db
          .select()
          .from(schema.scratchRuns)
          .where(eq(schema.scratchRuns.runId, runId));

        expect(restored).toMatchObject({
          status: source.status,
          currentStepId: source.currentStepId,
          resumeRequestedAt: source.resumeRequestedAt,
        });
        expect(scratch.errorMetadata).toMatchObject({
          stage: "session_create",
          commandId: before.id,
        });
        if (outcome === "private_sql_failure") {
          const storedError = {
            code: scratch.errorCode,
            message: scratch.errorMessage,
            details: scratch.errorMetadata,
          };
          const { GET } = await import("@/app/api/scratch-runs/[runId]/route");
          const detail = await GET(
            new NextRequest(`http://localhost/api/scratch-runs/${runId}`),
            { params: Promise.resolve({ runId }) },
          );
          const dto: unknown = await detail.json();
          const records: string[] = [];
          const diagnosticLog = pino(
            { level: "debug" },
            {
              write: (chunk: string) => {
                records.push(chunk);
              },
            },
          );

          diagnosticLog.error(
            { error: storedError },
            "scratch-recovery-diagnostic",
          );
          expect(detail.status).toBe(200);
          expect(JSON.stringify({ storedError, dto, records })).not.toContain(
            privateSentinel,
          );
          expect(storedError).toMatchObject({
            code: "CRASH",
            details: {
              stage: "session_create",
              commandId: before.id,
              sqlState: "23514",
              constraint: "scratch_private_failure_guard",
              causeChain: [{ name: "Error" }, { name: "error", code: "23514" }],
            },
          });
        }
      }
    } finally {
      fake.transport.createSession = originalCreate;
      await markScratchCrashed({
        db,
        runId,
        err: new Error("Fixture complete"),
      });
    }
  },
  90_000,
);

describe("scratch run placement (ADR-166 Q1–Q3)", () => {
  let runId: string;
  let adoptedWorkspaceId: string;
  let firstHostSessionId: string;
  let acpSessionId: string;

  it("Q1: the launch mints `launch`, adopts once, creates through the bound client", async () => {
    const gen = launchScratchRunStaged(
      { body: launchBody(), userId: USER_ID },
      { executionHosts: hosts },
    );
    const stages: string[] = [];
    let step = await gen.next();

    while (!step.done) {
      stages.push((step.value as { stage: string }).stage);
      step = await gen.next();
    }
    runId = step.value.runId;

    expect(stages).toEqual(
      expect.arrayContaining([
        "precondition",
        "worktree_created",
        "materializing",
        "spawning",
        "session_ready",
      ]),
    );

    const adopts = fake
      .callsOf("adoptWorkspace")
      .filter((call) => call.envelope?.fence.runId === runId);
    const creates = fake
      .callsOf("createSession")
      .filter((call) => call.envelope?.fence.runId === runId);

    expect(adopts).toHaveLength(1);
    expect(payloadOf(adopts[0])).toMatchObject({
      kind: "git_worktree",
      runId,
      projectSlug,
    });
    expect(
      String(payloadOf(adopts[0]).path).startsWith(
        process.env.MAISTER_WORKTREES_ROOT as string,
      ),
    ).toBe(true);
    adoptedWorkspaceId = fake.receipts.get(adopts[0].envelope!.command.id)?.body
      .executionWorkspaceId as string;
    expect(typeof adoptedWorkspaceId).toBe("string");

    expect(creates).toHaveLength(1);
    expect(payloadOf(creates[0])).toMatchObject({
      executionWorkspaceId: adoptedWorkspaceId,
      stepId: "dialog",
    });
    // Handle-form wire: no path-bearing fields on the session create.
    expect(payloadOf(creates[0])).not.toHaveProperty("worktreePath");
    expect(payloadOf(creates[0])).not.toHaveProperty("confineRoot");
    expect(creates[0].envelope?.fence).toMatchObject({
      runId,
      assignmentEpoch: 1,
    });

    const { scratch, session } = await scratchAndSession(runId);

    firstHostSessionId = session.hostSessionId as string;
    acpSessionId = session.acpSessionId as string;
    expect(typeof firstHostSessionId).toBe("string");
    expect(session.hostSessionId).toBe(firstHostSessionId);
    expect(fake.sessions.get(firstHostSessionId)?.acpSessionId).toBe(
      acpSessionId,
    );
    expect(scratch.dialogStatus).toBe("WaitingForUser");

    const prompts = fake
      .callsOf("sendPrompt")
      .filter((call) => call.envelope?.fence.runId === runId);

    expect(prompts).toHaveLength(1);
    expect(prompts[0].args[0]).toBe(firstHostSessionId);
    expect(prompts[0].envelope?.fence).toMatchObject({ assignmentEpoch: 1 });

    expect(await assignmentRows(runId)).toEqual([
      {
        epoch: 1,
        state: "active",
        placementReason: "launch",
        releasedReason: null,
        executionWorkspaceId: adoptedWorkspaceId,
      },
    ]);
  }, 60_000);

  it("Q2: an interrupt is a fenced `session.cancel` against the live session", async () => {
    const result = await interruptScratchRun(
      runId,
      { userId: USER_ID },
      {
        db,
        executionHosts: hosts,
      },
    );

    expect(result.runId).toBe(runId);
    expect(
      fake
        .callsOf("cancelPrompt")
        .filter((call) => call.envelope?.fence.runId === runId)
        .map((call) => call.args[0]),
    ).toEqual([firstHostSessionId]);

    const cancels = await db
      .select({
        kind: schema.executionCommands.kind,
        state: schema.executionCommands.state,
        assignmentEpoch: schema.executionCommands.assignmentEpoch,
        targetSessionId: schema.executionCommands.targetSessionId,
      })
      .from(schema.executionCommands)
      .where(
        and(
          eq(schema.executionCommands.runId, runId),
          eq(schema.executionCommands.kind, "session.cancel"),
        ),
      );

    expect(cancels).toEqual([
      {
        kind: "session.cancel",
        state: "succeeded",
        assignmentEpoch: 1,
        targetSessionId: firstHostSessionId,
      },
    ]);
  }, 60_000);

  it("Q3: the recover route mints `scratch_recover`, resumes on the ACP handle, re-uses the adopted workspace", async () => {
    // The host lost the session (restart); the sweeper crashes the run and
    // releases its launch generation.
    fake.sessions.delete(firstHostSessionId);
    await markScratchCrashed({
      db,
      runId,
      err: new Error("supervisor restart"),
    });

    expect(await assignmentRows(runId)).toEqual([
      expect.objectContaining({
        epoch: 1,
        state: "released",
        releasedReason: "crashed",
      }),
    ]);

    const response = await recoverRoute(
      new NextRequest(`http://localhost/api/scratch-runs/${runId}/recover`, {
        method: "POST",
        headers: {
          origin: "http://localhost",
          "content-type": "application/json",
        },
        body: JSON.stringify({ prompt: "continue" }),
      }),
      { params: Promise.resolve({ runId }) },
    );

    await expect(response.clone().json()).resolves.toMatchObject({
      runId,
      action: "recover",
    });
    expect(response.status).toBe(202);

    const creates = fake
      .callsOf("createSession")
      .filter((call) => call.envelope?.fence.runId === runId);

    expect(creates).toHaveLength(2);
    expect(payloadOf(creates[1])).toMatchObject({
      resumeSessionId: acpSessionId,
      executionWorkspaceId: adoptedWorkspaceId,
    });
    expect(creates[1].envelope?.fence).toMatchObject({
      runId,
      assignmentEpoch: 2,
    });
    // The handle is copied forward across generations: no second adoption.
    expect(
      fake
        .callsOf("adoptWorkspace")
        .filter((call) => call.envelope?.fence.runId === runId),
    ).toHaveLength(1);

    // S2.9: the recovery turn is owned by its own recover generation, so its
    // WaitingForUser transition is applied from that turn's durable command.
    const [recoverCommand] = await db
      .select({
        ownerKind: schema.executionCommands.ownerKind,
        ownerRef: schema.executionCommands.ownerRef,
        applicationState: schema.executionCommands.applicationState,
      })
      .from(schema.executionCommands)
      .where(
        and(
          eq(schema.executionCommands.runId, runId),
          eq(schema.executionCommands.kind, "session.prompt"),
          eq(schema.executionCommands.assignmentEpoch, 2),
        ),
      );

    expect(recoverCommand?.ownerKind).toBe("scratch_message");
    expect(recoverCommand?.ownerRef).toMatchObject({
      variant: "recovery",
      scratchRunId: runId,
      promptOrdinal: 0,
    });
    expect(recoverCommand?.applicationState).toBe("applied");
    const checkpoints = await db
      .select({ content: schema.runMessages.content })
      .from(schema.scratchTurnCheckpoints)
      .innerJoin(
        schema.runMessages,
        eq(
          schema.scratchTurnCheckpoints.sourceMessageId,
          schema.runMessages.id,
        ),
      )
      .where(eq(schema.scratchTurnCheckpoints.runId, runId))
      .orderBy(asc(schema.scratchTurnCheckpoints.ordinal));

    expect(checkpoints.at(-1)?.content).toBe("continue");

    expect(await assignmentRows(runId)).toEqual([
      expect.objectContaining({ epoch: 1, state: "released" }),
      {
        epoch: 2,
        state: "active",
        placementReason: "scratch_recover",
        releasedReason: null,
        executionWorkspaceId: adoptedWorkspaceId,
      },
    ]);

    const { scratch, session } = await scratchAndSession(runId);

    expect(session.hostSessionId).not.toBe(firstHostSessionId);
    expect(session.hostSessionId).toBeTruthy();
    expect(scratch.dialogStatus).toBe("WaitingForUser");
  }, 60_000);

  async function recover(): Promise<Response> {
    return recoverRoute(
      new NextRequest(`http://localhost/api/scratch-runs/${runId}/recover`, {
        method: "POST",
        headers: {
          origin: "http://localhost",
          "content-type": "application/json",
        },
        body: JSON.stringify({ prompt: "continue" }),
      }),
      { params: Promise.resolve({ runId }) },
    );
  }

  it("Q4: a create failure after the claim rolls it back — run Crashed again, generation released", async () => {
    const { session: before } = await scratchAndSession(runId);

    fake.sessions.delete(before.hostSessionId as string);
    await markScratchCrashed({
      db,
      runId,
      err: new Error("supervisor restart"),
    });
    fake.failOnce("createSession", definitiveUnavailableError());

    const response = await recover();

    expect(response.status).toBe(503);

    const [run] = await db
      .select({ status: schema.runs.status })
      .from(schema.runs)
      .where(eq(schema.runs.id, runId));

    expect(run.status).toBe("Crashed");
    expect((await assignmentRows(runId)).at(-1)).toMatchObject({
      epoch: 3,
      state: "released",
      placementReason: "scratch_recover",
      releasedReason: "scratch_recover_rollback",
    });
    // The logical session pointer is exactly what the crash left.
    const { scratch, session } = await scratchAndSession(runId);

    expect(session.hostSessionId).toBe(before.hostSessionId);
    expect(scratch.dialogStatus).toBe("Crashed");
  }, 60_000);

  it("Q5: two concurrent recovers → one 202, one 409, exactly one new generation", async () => {
    const before = (await assignmentRows(runId)).length;
    const [a, b] = await Promise.all([recover(), recover()]);
    const statuses = [a.status, b.status].sort();

    expect(statuses).toEqual([202, 409]);
    const loser = a.status === 409 ? a : b;

    await expect(loser.json()).resolves.toMatchObject({ code: "CONFLICT" });

    const rows = await assignmentRows(runId);

    expect(rows).toHaveLength(before + 1);
    expect(rows.at(-1)).toMatchObject({
      state: "active",
      placementReason: "scratch_recover",
    });
    expect(
      (
        await db
          .select({ status: schema.runs.status })
          .from(schema.runs)
          .where(eq(schema.runs.id, runId))
      )[0].status,
    ).not.toBe("Crashed");
  }, 60_000);

  // ADR-181 C26, the recover direction: a live workbench claim (here a publish
  // under its lease) owns the worktree, so resuming an agent into it is refused
  // before the run moves or a generation is minted.
  it("Q6: a live workbench claim owns the worktree — 409 busy, still Crashed, no new generation", async () => {
    const { session: before } = await scratchAndSession(runId);

    fake.sessions.delete(before.hostSessionId as string);
    await markScratchCrashed({
      db,
      runId,
      err: new Error("supervisor restart"),
    });

    const generations = (await assignmentRows(runId)).length;
    const creates = fake.callsOf("createSession").length;
    const claimedAt = new Date();

    await db
      .update(schema.workspaces)
      .set({
        lifecycleOperationState: "claiming",
        lifecycleOperationName: "exportBranch",
        lifecycleOperationAttemptId: randomUUID(),
        lifecycleOperationExpectedRunStatus: "Crashed",
        lifecycleOperationClaimedAt: claimedAt,
        lifecycleOperationLeaseExpiresAt: new Date(
          claimedAt.getTime() + 60_000,
        ),
      })
      .where(eq(schema.workspaces.runId, runId));

    const response = await recover();

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      code: "CONFLICT",
      details: { reason: "busy" },
    });
    expect(
      (
        await db
          .select({ status: schema.runs.status })
          .from(schema.runs)
          .where(eq(schema.runs.id, runId))
      )[0].status,
    ).toBe("Crashed");
    expect(await assignmentRows(runId)).toHaveLength(generations);
    expect(fake.callsOf("createSession")).toHaveLength(creates);
  }, 60_000);

  // ADR-182: a message queued behind a turn that crashed is still the older
  // message — Recover sends it first and queues its own text behind it.
  it("Q7: messages queued before a crash are sent before the message that recovers it", async () => {
    // Q6 left the run Crashed under a live workbench claim; that operation
    // finishes and the run is recovered into an open dialog first.
    const [claimed] = await db
      .select({
        id: schema.workspaces.id,
        attemptId: schema.workspaces.lifecycleOperationAttemptId,
      })
      .from(schema.workspaces)
      .where(eq(schema.workspaces.runId, runId));

    await finalizeLifecycleOperation({
      database: db,
      workspaceId: claimed.id,
      attemptId: claimed.attemptId as string,
      state: "done",
    });
    expect((await recover()).status).toBe(202);
    await expect
      .poll(async () => (await scratchAndSession(runId)).scratch.dialogStatus, {
        timeout: 15_000,
        interval: 25,
      })
      .toBe("WaitingForUser");
    const { session: live } = await scratchAndSession(runId);
    let turnStarted = false;
    let finishTurn: () => void = () => {};
    const turnHeld = new Promise<void>((resolve) => {
      finishTurn = resolve;
    });

    fake.setPromptBehavior(async () => {
      turnStarted = true;
      await turnHeld;

      return { stopReason: "end_turn", meta: null };
    });
    const longTurn = Promise.allSettled([
      sendScratchUserMessage({
        runId,
        body: { content: "long task", attachments: [] },
        executionHosts: hosts,
      }),
    ]);

    await expect
      .poll(() => turnStarted, {
        timeout: 15_000,
        interval: 25,
      })
      .toBe(true);
    expect((await scratchAndSession(runId)).scratch.dialogStatus).toBe(
      "Running",
    );
    const queued = await sendScratchUserMessage({
      runId,
      body: { content: "queued before the crash", attachments: [] },
      executionHosts: hosts,
    });

    expect(queued.delivery).toBe("queued");
    fake.sessions.delete(live.hostSessionId as string);
    await markScratchCrashed({
      db,
      runId,
      err: new Error("supervisor restart"),
    });
    fake.setPromptBehavior(async () => ({
      stopReason: "end_turn",
      meta: null,
    }));
    finishTurn();
    expect(await longTurn).toMatchObject([
      {
        status: "fulfilled",
        value: { delivery: "prompted", dialogStatus: "Crashed" },
      },
    ]);
    const sentBefore = fake.callsOf("sendPrompt").length;
    const response = await recoverRoute(
      new NextRequest(`http://localhost/api/scratch-runs/${runId}/recover`, {
        method: "POST",
        headers: {
          origin: "http://localhost",
          "content-type": "application/json",
        },
        body: JSON.stringify({ prompt: "continue after the crash" }),
      }),
      { params: Promise.resolve({ runId }) },
    );

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({
      action: "recover",
      dialogStatus: "WaitingForUser",
      delivery: "queued",
    });
    await expect
      .poll(
        () => fake.callsOf("sendPrompt").slice(sentBefore).map(userPromptOf),
        { timeout: 30_000, interval: 25 },
      )
      .toEqual(["queued before the crash", "continue after the crash"]);
    await expect
      .poll(
        async () =>
          (
            await db
              .select({
                content: schema.runMessages.content,
                delivery: schema.runMessages.delivery,
              })
              .from(schema.runMessages)
              .where(
                and(
                  eq(schema.runMessages.runId, runId),
                  eq(schema.runMessages.role, "user"),
                ),
              )
          ).filter((row) =>
            [
              "long task",
              "queued before the crash",
              "continue after the crash",
            ].includes(row.content),
          ),
        { timeout: 30_000, interval: 25 },
      )
      .toEqual([
        { content: "long task", delivery: "prompted" },
        { content: "queued before the crash", delivery: "prompted" },
        { content: "continue after the crash", delivery: "prompted" },
      ]);
    // Both turns of the recover generation settle before the test ends (the
    // crashed generation's turn is never applied — its dialog had crashed).
    const recoverEpoch = (await assignmentRows(runId)).at(-1)?.epoch;

    await expect
      .poll(
        async () =>
          (
            await db
              .select({
                applicationState: schema.executionCommands.applicationState,
              })
              .from(schema.executionCommands)
              .where(
                and(
                  eq(schema.executionCommands.runId, runId),
                  eq(schema.executionCommands.kind, "session.prompt"),
                  eq(
                    schema.executionCommands.assignmentEpoch,
                    recoverEpoch as number,
                  ),
                ),
              )
          ).map((row) => row.applicationState),
        { timeout: 30_000, interval: 25 },
      )
      .toEqual(["applied", "applied"]);
    await expect
      .poll(async () => (await scratchAndSession(runId)).scratch.dialogStatus, {
        timeout: 15_000,
        interval: 25,
      })
      .toBe("WaitingForUser");
  }, 90_000);

  // ADR-175 2026-09-26 (T1.2 RED A2): Recover is a CAS on `Crashed` for the run
  // and the dialog. A run parked by the host cap (`NeedsInputIdle`, dialog
  // `NeedsInput`) resumes from the stored answer, and a budget stop (`Failed`,
  // dialog `Crashed`) is deliberate — both are refused before any claim,
  // generation or create. On master both moved to `Running`.
  it("Q8: a host-parked NeedsInputIdle run is refused with next: respond — nothing moves", async () => {
    const { session: live } = await scratchAndSession(runId);

    fake.sessions.delete(live.hostSessionId as string);
    await db
      .update(schema.runs)
      .set({ status: "NeedsInputIdle", checkpointAt: new Date() })
      .where(eq(schema.runs.id, runId));
    await db
      .update(schema.scratchRuns)
      .set({ dialogStatus: "NeedsInput" })
      .where(eq(schema.scratchRuns.runId, runId));
    const generations = (await assignmentRows(runId)).length;
    const creates = fake.callsOf("createSession").length;

    const response = await recover();

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      code: "CONFLICT",
      details: {
        reason: "scratch_not_recoverable",
        status: "NeedsInputIdle",
        next: "respond",
      },
    });
    expect(
      (
        await db
          .select({ status: schema.runs.status })
          .from(schema.runs)
          .where(eq(schema.runs.id, runId))
      )[0].status,
    ).toBe("NeedsInputIdle");
    expect(await assignmentRows(runId)).toHaveLength(generations);
    expect(fake.callsOf("createSession")).toHaveLength(creates);
  }, 60_000);

  it("Q9: a budget-Failed run (dialog Crashed) is refused — terminal, no generation", async () => {
    await markScratchCrashed({
      db,
      runId,
      err: new Error("budget breach"),
      terminal: "failed",
    });
    const generations = (await assignmentRows(runId)).length;
    const creates = fake.callsOf("createSession").length;

    const response = await recover();

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      code: "CONFLICT",
      details: { reason: "scratch_not_recoverable", status: "Failed" },
    });
    const { scratch } = await scratchAndSession(runId);

    expect(scratch.dialogStatus).toBe("Crashed");
    expect(
      (
        await db
          .select({ status: schema.runs.status })
          .from(schema.runs)
          .where(eq(schema.runs.id, runId))
      )[0].status,
    ).toBe("Failed");
    expect(await assignmentRows(runId)).toHaveLength(generations);
    expect(fake.callsOf("createSession")).toHaveLength(creates);
  }, 60_000);
});

// ADR-182 A4 (T1.4 RED A4): the admission yield returns the failed turn's row
// to the queue, and the agent continuation worker's scratch arm sends it again
// once the settle window passes. On master a direct send's row stayed
// `prompted` (the operator had to resend it) and the launch prompt's row
// stayed NULL.
describe("scratch retryable failure keeps the row in the queue (ADR-182 A4)", () => {
  async function yieldOnce(): Promise<void> {
    const { PromptIncarnationPending } =
      await import("@/lib/execution-host/prompt-incarnation");

    admission.wait!.mockRejectedValueOnce(
      new PromptIncarnationPending({
        runId: "pending",
        assignmentId: "pending",
        hostSessionId: "pending",
      }),
    );
  }

  async function launch(): Promise<string> {
    const gen = launchScratchRunStaged(
      { body: launchBody(), userId: USER_ID },
      { executionHosts: hosts },
    );
    let step = await gen.next();

    while (!step.done) step = await gen.next();

    return step.value.runId;
  }

  async function userRows(runId: string) {
    return db
      .select({
        id: schema.runMessages.id,
        content: schema.runMessages.content,
        delivery: schema.runMessages.delivery,
        sequence: schema.runMessages.sequence,
      })
      .from(schema.runMessages)
      .where(
        and(
          eq(schema.runMessages.runId, runId),
          eq(schema.runMessages.role, "user"),
        ),
      )
      .orderBy(schema.runMessages.sequence);
  }

  async function withWorker<T>(fn: () => Promise<T>): Promise<T> {
    const { startAgentContinuationWorker } =
      await import("@/lib/agents/continuation-worker");
    const worker = startAgentContinuationWorker({
      db: db as never,
      executionHosts: hosts,
    });

    try {
      return await fn();
    } finally {
      await worker.stop();
    }
  }

  it("a direct send whose admission yields answers queued, keeps its row, and the worker re-sends it", async () => {
    const runId = await launch();

    expect((await scratchAndSession(runId)).scratch.dialogStatus).toBe(
      "WaitingForUser",
    );
    const sentBefore = fake.callsOf("sendPrompt").length;

    await yieldOnce();
    const response = await sendScratchUserMessage({
      runId,
      body: { content: "retry me", attachments: [] },
      executionHosts: hosts,
    });

    // The message is durable and queued; a transport error here would have
    // invited the operator to send it twice.
    expect(response).toMatchObject({
      delivery: "queued",
      dialogStatus: "WaitingForUser",
    });
    const [, row] = await userRows(runId);

    expect(row).toMatchObject({ content: "retry me", delivery: "queued" });
    const [scratch] = await db
      .select({ errorCode: schema.scratchRuns.errorCode })
      .from(schema.scratchRuns)
      .where(eq(schema.scratchRuns.runId, runId));

    expect(scratch.errorCode).toBe("EXECUTOR_UNAVAILABLE");
    await withWorker(async () => {
      await expect
        .poll(async () => (await userRows(runId))[1].delivery, {
          timeout: 30_000,
          interval: 100,
        })
        .toBe("prompted");
      await expect
        .poll(
          async () => (await scratchAndSession(runId)).scratch.dialogStatus,
          { timeout: 30_000, interval: 100 },
        )
        .toBe("WaitingForUser");
    });
    const resent = fake
      .callsOf("sendPrompt")
      .slice(sentBefore)
      .map(userPromptOf);

    expect(resent.at(-1)).toBe("retry me");
    // Same row, same place in the queue: no second copy of the message.
    expect((await userRows(runId)).map((message) => message.content)).toEqual([
      "say hello",
      "retry me",
    ]);
  }, 90_000);

  // The launch answers with the run it created and its prompt queued — an
  // error here would invite a second launch of the same work, as a send
  // answers `202 queued` instead.
  it("a launch prompt whose admission yields re-queues the launch row (NULL → queued) for the worker", async () => {
    await yieldOnce();
    const gen = launchScratchRunStaged(
      { body: launchBody(), userId: USER_ID },
      { executionHosts: hosts },
    );
    let step = await gen.next();

    while (!step.done) step = await gen.next();
    const runId: string = step.value.runId;

    expect(step.value.status).toMatchObject({
      runStatus: "Running",
      dialogStatus: "WaitingForUser",
    });
    const [launchRow] = await userRows(runId);

    expect(launchRow).toMatchObject({
      content: "say hello",
      delivery: "queued",
    });
    await withWorker(async () => {
      await expect
        .poll(async () => (await userRows(runId))[0].delivery, {
          timeout: 30_000,
          interval: 100,
        })
        .toBe("prompted");
    });
  }, 90_000);
});

// ADR-184 amendment 2026-09-28: a turn whose prompt is quarantined while still
// `accepted` (no terminal evidence — its terminal could not be stored) has no
// writer left. The turn fails instead of yielding forever: the dialog returns
// to `WaitingForUser` with the quarantine's typed cause, the row is not resent,
// and the send answers the typed conflict. The quarantine is seeded as the
// reducer leaves it (the reducer's own is proven in `commands` and
// `prompt-host-span-fake`).
describe("a quarantined scratch turn fails visibly (ADR-184 amendment)", () => {
  async function acceptedPromptId(runId: string): Promise<string> {
    const deadline = Date.now() + 30_000;

    for (;;) {
      const [command] = await db
        .select({ id: schema.executionCommands.id })
        .from(schema.executionCommands)
        .where(
          and(
            eq(schema.executionCommands.runId, runId),
            eq(schema.executionCommands.kind, "session.prompt"),
            eq(schema.executionCommands.state, "accepted"),
          ),
        );

      if (command) return command.id;
      if (Date.now() > deadline)
        throw new Error("timed out waiting for the prompt to be accepted");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  it("the dialog returns to WaitingForUser with CONFLICT and the cause; the row is not resent", async () => {
    const gen = launchScratchRunStaged(
      { body: launchBody(), userId: USER_ID },
      { executionHosts: hosts },
    );
    let step = await gen.next();

    while (!step.done) step = await gen.next();
    const runId: string = step.value.runId;

    // The turn never ends on its own: only the quarantine can end it.
    fake.setPromptBehavior(() => new Promise(() => {}));
    try {
      const sending = sendScratchUserMessage({
        runId,
        body: { content: "store me", attachments: [] },
        executionHosts: hosts,
      }).then(
        () => null,
        (err: unknown) => err,
      );
      const commandId = await acceptedPromptId(runId);

      await db
        .update(schema.executionCommands)
        .set({
          applicationState: "poisoned",
          applicationError: {
            reason: "prompt_terminal_conflict",
            phase: "prepare",
            causeCode: "terminal_unstorable",
          },
        })
        .where(eq(schema.executionCommands.id, commandId));

      expect(await sending).toMatchObject({
        code: "CONFLICT",
        details: {
          reason: "prompt_terminal_conflict",
          commandId,
          causeCode: "terminal_unstorable",
          settled: false,
        },
      });
      const [scratch] = await db
        .select({
          dialogStatus: schema.scratchRuns.dialogStatus,
          errorCode: schema.scratchRuns.errorCode,
          errorMetadata: schema.scratchRuns.errorMetadata,
        })
        .from(schema.scratchRuns)
        .where(eq(schema.scratchRuns.runId, runId));

      expect(scratch).toEqual({
        dialogStatus: "WaitingForUser",
        errorCode: "CONFLICT",
        errorMetadata: {
          reason: "prompt_terminal_conflict",
          causeCode: "terminal_unstorable",
        },
      });
      const [, sent] = await db
        .select({ delivery: schema.runMessages.delivery })
        .from(schema.runMessages)
        .where(
          and(
            eq(schema.runMessages.runId, runId),
            eq(schema.runMessages.role, "user"),
          ),
        )
        .orderBy(schema.runMessages.sequence);

      expect(sent).toEqual({ delivery: "prompted" });
      const { GET } = await import("@/app/api/scratch-runs/[runId]/route");
      const detail = await GET(
        new NextRequest(`http://localhost/api/scratch-runs/${runId}`),
        { params: Promise.resolve({ runId }) },
      );

      expect(detail.status).toBe(200);
      expect((await detail.json()).scratch.errorMetadata).toEqual({
        reason: "prompt_terminal_conflict",
        causeCode: "terminal_unstorable",
      });
    } finally {
      fake.setPromptBehavior(async () => ({
        stopReason: "end_turn",
        meta: null,
      }));
    }
  }, 90_000);

  it("deletes the sealed upload and the unsealed reservation when the second Scratch upload fails", async () => {
    const gen = launchScratchRunStaged(
      { body: launchBody(), userId: USER_ID },
      { executionHosts: hosts },
    );
    let step = await gen.next();

    while (!step.done) {
      step = await gen.next();
    }
    const runId = step.value.runId;

    const memberId = randomUUID();

    await db
      .insert(schema.projectMembers)
      .values({ id: memberId, projectId, userId: USER_ID, role: "owner" })
      .onConflictDoNothing();
    onTestFinished(async () => {
      await db
        .delete(schema.projectMembers)
        .where(eq(schema.projectMembers.id, memberId));
    });

    const origPut = fake.transport.uploadRuntimeObject;
    let putCalls = 0;
    const putSpy = vi
      .spyOn(fake.transport, "uploadRuntimeObject")
      .mockImplementation(async (...args) => {
        putCalls += 1;
        if (putCalls === 2) {
          throw new MaisterError(
            "EXECUTOR_UNAVAILABLE",
            "simulated upload failure",
          );
        }

        return origPut.apply(fake.transport, args);
      });

    try {
      await expect(
        sendScratchUserMessage({
          runId,
          operatorUserId: USER_ID,
          body: { content: "two files", attachments: [] },
          uploadedFiles: [
            {
              fileName: "first.png",
              mimeType: "image/png",
              byteSize: 8,
              bytes: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
            },
            {
              fileName: "second.png",
              mimeType: "image/png",
              byteSize: 8,
              bytes: new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4]),
            },
          ],
          executionHosts: hosts,
        }),
      ).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });

      expect(putCalls).toBe(2);
      const objects = schema.executionRuntimeObjects;
      const attachments = await db
        .select({
          name: objects.logicalName,
          state: objects.state,
          sealedAt: objects.sealedAt,
        })
        .from(objects)
        .where(and(eq(objects.runId, runId), eq(objects.kind, "attachment")))
        .orderBy(asc(objects.sealedAt));

      expect(attachments).toEqual([
        {
          name: expect.stringMatching(/-first\.png$/),
          state: "deleted",
          sealedAt: expect.any(Date),
        },
        {
          name: expect.stringMatching(/-second\.png$/),
          state: "deleted",
          sealedAt: null,
        },
      ]);
    } finally {
      putSpy.mockRestore();
    }
  });
});

describe("Addressed Scratch preparation", () => {
  it("validates Scratch inputs before Auto placement can create runner demand", async () => {
    const id = randomUUID();

    await db.insert(schema.projects).values({
      id,
      slug: `scratch-inputs-${id}`,
      name: "Scratch validation",
      repoPath: join(tmpRoot, id),
      repoUrl: `https://git.example.test/${id}.git`,
      taskKey: "VLD",
    });
    await db.insert(schema.projectMembers).values({
      projectId: id,
      userId: USER_ID,
      role: "owner",
    });
    const launch = (input: Partial<ScratchLaunchInput>) =>
      launchScratchRunStaged({
        userId: USER_ID,
        body: {
          ...launchBody(),
          projectId: id,
          placement: { kind: "anyEligible" },
          ...input,
        },
      }).next();
    const demand = () =>
      db
        .select()
        .from(schema.executionHostInteractiveRunnerDemand)
        .where(eq(schema.executionHostInteractiveRunnerDemand.projectId, id));

    await expect(
      launch({ capabilities: { mcpIds: ["unavailable"] } }),
    ).rejects.toMatchObject({
      code: "CONFIG",
      message: expect.stringContaining("mcp capability"),
    });
    await expect(launch({ linkedTaskId: randomUUID() })).rejects.toMatchObject({
      code: "PRECONDITION",
      message: expect.stringContaining("linked task"),
    });
    expect(await demand()).toEqual([]);

    // Valid input still records readiness demand even with no eligible supervisor.
    await expect(launch({})).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
    });
    expect(await demand()).toHaveLength(1);
  });

  it("scopes pinned Scratch options, refs and runner evidence to the authorized host", async () => {
    const { GET } = await import("@/app/api/scratch-runs/launch-options/route");
    const [platform] = await db.select().from(schema.platformRuntimeSettings);
    const defaultRunnerId = platform?.defaultRunnerId;

    if (!defaultRunnerId) throw new Error("Missing fixture default runner");
    const secondRunnerId = randomUUID();
    const optionsProject = randomUUID();
    const foreignProject = randomUUID();

    await db
      .insert(schema.platformAcpRunners)
      .values(
        testPlatformRunnerRow(
          secondRunnerId,
          "codex",
        ) as typeof schema.platformAcpRunners.$inferInsert,
      );
    await db.insert(schema.projects).values(
      [optionsProject, foreignProject].map((id) => ({
        id,
        slug: `scratch-options-${id}`,
        name: "Scratch options",
        repoPath: join(tmpRoot, id),
        repoUrl: `https://git.example.test/${id}.git`,
        taskKey: id === optionsProject ? "OPT" : "EXT",
      })),
    );
    await db.insert(schema.projectMembers).values({
      id: randomUUID(),
      projectId: optionsProject,
      userId: USER_ID,
      role: "owner",
    });
    const scope = {
      projectId: optionsProject,
      adminId: USER_ID,
      runnerId: defaultRunnerId,
      slots: 1,
    };
    const a = await seedReadyProjectSupervisor(db, scope);
    const b = await seedReadyProjectSupervisor(db, {
      ...scope,
      runnerId: secondRunnerId,
    });
    const foreign = await seedReadyProjectSupervisor(db, {
      ...scope,
      projectId: foreignProject,
    });
    const probedHosts: string[] = [];
    const transport = vi
      .spyOn(lifecycle, "applicationLifecycle")
      .mockReturnValue({
        quiesce: () => {},
        drain: async () => {},
        outboundExecutionHostTransport: (hostId) => ({
          ...fake.transport,
          async listWorkspaceSourceRefs() {
            probedHosts.push(hostId);

            return {
              refs: ["refs/heads/main", `refs/heads/${hostId}`],
              defaultRef: "main",
              nextCursor: null,
            };
          },
        }),
      });
    const options = (hostId: string) =>
      GET(
        new NextRequest(
          `http://localhost/api/scratch-runs/launch-options?projectId=${optionsProject}&placementKind=pinned&executionHostId=${hostId}`,
        ),
      );

    try {
      for (const { hostId, runnerId } of [
        { hostId: a.hostId, runnerId: defaultRunnerId },
        { hostId: b.hostId, runnerId: secondRunnerId },
      ]) {
        const response = await options(hostId);

        expect(response.status, await response.clone().text()).toBe(200);
        const body = await response.json();

        expect(body.branches).toContain(hostId);
        expect(
          body.placementOptions.candidates
            .map((host: { id: string }) => host.id)
            .sort(),
        ).toEqual([a.hostId, b.hostId].sort());
        expect(
          body.runners.filter((runner: { ready: boolean }) => runner.ready),
        ).toEqual([expect.objectContaining({ id: runnerId })]);
        expect(body.defaultRunnerId).toBe(
          runnerId === defaultRunnerId ? runnerId : null,
        );
      }
      const auto = await GET(
        new NextRequest(
          `http://localhost/api/scratch-runs/launch-options?projectId=${optionsProject}&placementKind=anyEligible`,
        ),
      );

      expect(auto.status).toBe(200);
      const autoBody = await auto.json();

      expect(autoBody.machine.id).toBe("auto");
      expect(
        autoBody.runners.filter((runner: { ready: boolean }) => runner.ready),
      ).toHaveLength(2);
      await db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx
          .update(schema.executionHostDelivery)
          .set({ closedAt: new Date() })
          .where(eq(schema.executionHostDelivery.hostId, b.hostId));
      });
      const offline = await options(b.hostId);

      expect(offline.status).toBe(200);
      const offlineBody = await offline.json();

      expect(offlineBody.placementOptions.candidates).toContainEqual(
        expect.objectContaining({ id: b.hostId, ready: false }),
      );
      expect(
        offlineBody.runners.some((runner: { ready: boolean }) => runner.ready),
      ).toBe(false);
      await db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx
          .update(schema.executionHostProjectGrants)
          .set({ revokedAt: new Date() })
          .where(eq(schema.executionHostProjectGrants.hostId, b.hostId));
      });
      const unknown = await options(randomUUID());

      expect(unknown.status).toBe(409);
      const refusal = await unknown.json();

      for (const { hostId } of [foreign, b]) {
        const response = await options(hostId);

        expect(response.status).toBe(409);
        expect(await response.json()).toEqual(refusal);
      }
      expect(probedHosts).toEqual([
        a.hostId,
        b.hostId,
        [a.hostId, b.hostId].sort()[0],
      ]);
    } finally {
      transport.mockRestore();
    }
  });

  it("IT-EDGE-HPL-09 admits two concurrent Auto Scratch Runs on separate one-slot supervisors", async () => {
    await db
      .update(schema.runs)
      .set({ status: "Done", endedAt: new Date() })
      .where(inArray(schema.runs.status, ["Running", "Pending", "NeedsInput"]));
    const [platform] = await db
      .select()
      .from(schema.platformRuntimeSettings)
      .where(eq(schema.platformRuntimeSettings.id, "singleton"));

    if (!platform?.defaultRunnerId)
      throw new Error("Scratch test requires its configured runner");
    await db
      .insert(schema.projectMembers)
      .values({ projectId, userId: USER_ID, role: "admin" })
      .onConflictDoNothing();
    await db
      .update(schema.projects)
      .set({
        executionHostAutoPlacement: true,
        repoUrl: "https://git.example.test/scratch.git",
      })
      .where(eq(schema.projects.id, projectId));
    const scope = {
      projectId,
      adminId: USER_ID,
      runnerId: platform.defaultRunnerId,
      slots: 1,
    };
    const first = await seedReadyProjectSupervisor(db, scope);
    const second = await seedReadyProjectSupervisor(db, scope);
    const seededHostIds = [first.hostId, second.hostId];
    const heads: string[] = [];
    let onObserve: ((hostId: string) => void) | null = null;
    let pauseObserve: Promise<void> | null = null;
    const transport = vi
      .spyOn(lifecycle, "applicationLifecycle")
      .mockReturnValue({
        quiesce: () => {},
        drain: async () => {},
        outboundExecutionHostTransport: (hostId) => ({
          ...fake.transport,
          async observeWorkspaceRevision(repositoryId, ref) {
            expect(repositoryId).toBe(projectId);
            heads.push(hostId);
            const wait = pauseObserve;

            onObserve?.(hostId);
            if (wait) await wait;

            return (await git(join(tmpRoot, "repo"), "rev-parse", ref)).trim();
          },
        }),
      });

    try {
      const launch = () =>
        launchScratchRunStaged({
          body: { ...launchBody(), launchKey: randomUUID() },
          userId: USER_ID,
        });
      const starts = [launch(), launch()];
      const bothObserved = Promise.withResolvers<void>();
      const releaseBoth = Promise.withResolvers<void>();

      pauseObserve = releaseBoth.promise;
      onObserve = () => {
        if (heads.length === 2) bothObserved.resolve();
      };
      const firstSteps = Promise.all(starts.map((staged) => staged.next()));

      await bothObserved.promise;
      expect(heads).toEqual(
        Array(2).fill([first.hostId, second.hostId].sort()[0]),
      );
      pauseObserve = null;
      onObserve = null;
      releaseBoth.resolve();
      await expect(firstSteps).resolves.toMatchObject([
        { done: false, value: { stage: "precondition" } },
        { done: false, value: { stage: "precondition" } },
      ]);
      const finishStaged = async (
        gen: ReturnType<typeof launchScratchRunStaged>,
      ) => {
        let step = await gen.next();

        while (!step.done) {
          step = await gen.next();
        }

        return step.value;
      };
      const results = await Promise.all(
        starts.map((staged) => finishStaged(staged)),
      );
      const runIds = results.map((result) => result.runId);
      const debits = await db
        .select({ hostId: schema.executionAssignments.executionHostId })
        .from(schema.executionAssignments)
        .innerJoin(
          schema.executionHostSlotReservations,
          eq(
            schema.executionAssignments.id,
            schema.executionHostSlotReservations.assignmentId,
          ),
        )
        .where(inArray(schema.executionAssignments.runId, runIds));

      expect(debits.map(({ hostId }) => hostId).sort()).toEqual(
        [first.hostId, second.hostId].sort(),
      );
      expect(heads).toHaveLength(3);
      for (const runId of runIds)
        expect(await listCommandsForRun(db, runId)).toEqual([
          expect.objectContaining({
            kind: "workspace.prepare",
            state: "queued",
            attempts: 0,
          }),
        ]);
      await expect(launch().next()).rejects.toMatchObject({
        details: { reason: "launch_execution_host_capacity" },
      });

      // An Auto selection can lose runner evidence between its base observation and slot reservation.
      const stale = await seedReadyProjectSupervisor(db, scope);

      seededHostIds.push(stale.hostId);
      const staged = launch();
      const staleObserved = Promise.withResolvers<void>();
      const releaseStale = Promise.withResolvers<void>();

      pauseObserve = releaseStale.promise;
      onObserve = () => staleObserved.resolve();
      const stagedFirst = staged.next();

      await staleObserved.promise;
      expect(heads.at(-1)).toBe(stale.hostId);
      await db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx
          .update(schema.executionHostProjectReadiness)
          .set({ reason: "runner_smoke_required" })
          .where(eq(schema.executionHostProjectReadiness.hostId, stale.hostId));
      });
      const replacement = await seedReadyProjectSupervisor(db, scope);

      seededHostIds.push(replacement.hostId);

      pauseObserve = null;
      onObserve = null;
      releaseStale.resolve();
      expect(await stagedFirst).toMatchObject({
        done: false,
        value: { stage: "precondition" },
      });
      const result = await finishStaged(staged);

      expect(heads.at(-1)).toBe(replacement.hostId);
      expect(
        await db
          .select({ hostId: schema.executionAssignments.executionHostId })
          .from(schema.executionAssignments)
          .where(eq(schema.executionAssignments.runId, result.runId)),
      ).toEqual([{ hostId: replacement.hostId }]);
    } finally {
      transport.mockRestore();
      await db
        .update(schema.runs)
        .set({ status: "Abandoned", endedAt: new Date() })
        .where(eq(schema.runs.status, "Pending"));
      await db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx
          .update(schema.executionHostProjectGrants)
          .set({ revokedAt: new Date() })
          .where(
            inArray(schema.executionHostProjectGrants.hostId, seededHostIds),
          );
        await tx
          .update(schema.executionHosts)
          .set({ retiredAt: new Date(), updatedAt: new Date() })
          .where(inArray(schema.executionHosts.id, seededHostIds));
      });
      await db
        .update(schema.projects)
        .set({
          executionHostAutoPlacement: false,
          repoUrl: null,
        })
        .where(eq(schema.projects.id, projectId));
    }
  });

  it("C-05 scratch: reserves preparation without adoption or a child", async () => {
    await db
      .insert(schema.projectMembers)
      .values({ projectId, userId: USER_ID, role: "admin" })
      .onConflictDoNothing();
    const discovery = vi
      .spyOn(fake.transport, "capabilities")
      .mockResolvedValue({
        ...readyExecutionHostCapabilities(),
        workspaceProtocol: [1],
      });

    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", fake.identity.hostKey);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:1");
    resetResolverForTests();

    try {
      const selectedHosts = createExecutionHosts({
        db,
        transport: {
          ...fake.transport,
          async observeWorkspaceRevision(repositoryId, ref) {
            expect(repositoryId).toBe(projectId);

            return (await git(join(tmpRoot, "repo"), "rev-parse", ref)).trim();
          },
        },
      });
      const gen = launchScratchRunStaged(
        { body: launchBody(), userId: USER_ID },
        { executionHosts: selectedHosts },
      );
      const stages: string[] = [];
      let step = await gen.next();

      while (!step.done) {
        stages.push(step.value.stage);
        step = await gen.next();
      }
      const id = step.value.runId;
      const [workspace] = await db
        .select()
        .from(schema.workspaces)
        .where(eq(schema.workspaces.runId, id));

      expect(step.value.status.runStatus).toBe("Pending");
      expect(stages).toEqual(["precondition", "workspace_preparing"]);
      // A host-owned reservation has no local Git worktree from which to retain a checkpoint.
      const requested = await db
        .select({ id: schema.runMessages.id })
        .from(schema.runMessages)
        .where(
          and(
            eq(schema.runMessages.runId, id),
            eq(schema.runMessages.role, "user"),
          ),
        );

      expect(requested).toHaveLength(1);
      await db.transaction((tx) =>
        recordScratchTurnCheckpoint(tx, {
          runId: id,
          sourceMessageId: requested[0].id,
        }),
      );
      expect(
        await db
          .select()
          .from(schema.scratchTurnCheckpoints)
          .where(eq(schema.scratchTurnCheckpoints.runId, id)),
      ).toEqual([]);
      expect(workspace).toMatchObject({
        ownershipKind: "host_owned",
        worktreePath: null,
        executionWorkspaceId: null,
      });
      expect(await listCommandsForRun(db, id)).toEqual([
        expect.objectContaining({ kind: "workspace.prepare", state: "queued" }),
      ]);
      expect(
        fake
          .callsOf("createSession")
          .filter((call) => call.envelope?.fence.runId === id),
      ).toEqual([]);
    } finally {
      discovery.mockRestore();
      vi.unstubAllEnvs();
      resetResolverForTests();
      ({ hosts } = await fakeExecutionHosts(db, { fake }));
    }
  });

  it("EDGE-CLIP-01 refuses empty prompt with uploadedFiles (CONFIG), accepts supported addressed-supervisor uploadedFiles durably, and refuses genuinely unsupported addressed host (409 PRECONDITION workspace_protocol_unsupported) BEFORE first SSE yield", async () => {
    const sampleUpload = {
      fileName: "pasted-image-1.png",
      mimeType: "image/png",
      byteSize: 8,
      bytes: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    };

    // 1. Empty prompt with uploadedFiles rejects before yielding launchProgress("precondition")
    const emptyPromptGen = launchScratchRunStaged(
      {
        body: { ...launchBody(), prompt: "   " },
        uploadedFiles: [sampleUpload],
        userId: USER_ID,
      },
      { executionHosts: hosts },
    );

    await expect(emptyPromptGen.next()).rejects.toMatchObject({
      code: "CONFIG",
    });

    // 2. Genuine unsupported addressed host (lacks runtimeObjects data plane) rejects BEFORE first SSE yield
    const unsupportedDiscovery = vi
      .spyOn(fake.transport, "capabilities")
      .mockResolvedValue({
        ...readyExecutionHostCapabilities(),
        runtimeObjects: false,
        workspaceProtocol: [1],
      });

    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", fake.identity.hostKey);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:1");
    resetResolverForTests();

    let acceptedRunId: string | null = null;

    try {
      const selectedHosts = createExecutionHosts({
        db,
        transport: {
          ...fake.transport,
          async observeWorkspaceRevision(repositoryId, ref) {
            expect(repositoryId).toBe(projectId);

            return (await git(join(tmpRoot, "repo"), "rev-parse", ref)).trim();
          },
        },
      });
      const unsupportedGen = launchScratchRunStaged(
        {
          body: launchBody(),
          uploadedFiles: [sampleUpload],
          userId: USER_ID,
        },
        { executionHosts: selectedHosts },
      );

      await expect(unsupportedGen.next()).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "workspace_protocol_unsupported" },
      });

      // 3. Supported addressed host (workspaceProtocol: [1] + runtimeObjects: true) accepts upload durably!
      unsupportedDiscovery.mockResolvedValue({
        ...readyExecutionHostCapabilities(),
        workspaceProtocol: [1],
      });
      resetResolverForTests();

      const supportedGen = launchScratchRunStaged(
        {
          body: launchBody(),
          uploadedFiles: [sampleUpload],
          userId: USER_ID,
        },
        { executionHosts: selectedHosts },
      );
      let step = await supportedGen.next();

      while (!step.done) step = await supportedGen.next();
      const accepted = step.value;

      acceptedRunId = accepted.runId;

      expect(accepted.status.runStatus).toBe("Pending");

      const stagedBytes = await db
        .select()
        .from(schema.scratchTurnInputBytes)
        .where(eq(schema.scratchTurnInputBytes.runId, accepted.runId));

      expect(stagedBytes).toHaveLength(1);
      expect(stagedBytes[0]?.bytes.byteLength).toBe(sampleUpload.byteSize);
    } finally {
      if (acceptedRunId) {
        await db
          .update(schema.runs)
          .set({ status: "Abandoned", endedAt: new Date() })
          .where(eq(schema.runs.id, acceptedRunId));
      }
      unsupportedDiscovery.mockRestore();
      vi.unstubAllEnvs();
      resetResolverForTests();
      ({ hosts } = await fakeExecutionHosts(db, { fake }));
    }
  });

  it("B4: addressed Scratch launch rejects managed private/archive and private-Run branches before probing supervisor, while allowing private owner on private Run", async () => {
    await db
      .insert(schema.projectMembers)
      .values({ projectId, userId: USER_ID, role: "admin" })
      .onConflictDoNothing();
    const otherUserId = `other-b4-${randomUUID().slice(0, 8)}`;

    await db.insert(schema.users).values({
      id: otherUserId,
      email: `${otherUserId}@maister.local`,
      role: "member",
      accountStatus: "active",
    });
    await db
      .insert(schema.projectMembers)
      .values({ projectId, userId: otherUserId, role: "member" })
      .onConflictDoNothing();

    const privateBranch = `maister/private-scratch/secret-${randomUUID().slice(0, 8)}`;
    const archiveBranch = `maister/archive/old-${randomUUID().slice(0, 8)}`;
    const ownedPrivateBranch = `feature/owned-priv-${randomUUID().slice(0, 8)}`;
    const privateOwnerRunId = randomUUID();
    const repo = join(tmpRoot, "repo");
    const mainCommit = (await git(repo, "rev-parse", "main")).trim();

    await git(repo, "branch", privateBranch, "main");
    await git(repo, "branch", archiveBranch, "main");
    await git(repo, "branch", ownedPrivateBranch, "main");

    const hostRecord = await db.query.executionHosts.findFirst({
      where: eq(schema.executionHosts.hostKey, fake.identity.hostKey),
    });

    expect(hostRecord).toBeDefined();

    // Seed an existing private Scratch Run owned by USER_ID on `ownedPrivateBranch`.
    await db.transaction(async (tx) => {
      await tx.insert(schema.runs).values({
        id: privateOwnerRunId,
        projectId,
        runKind: "scratch",
        flowVersion: "scratch",
        flowRevision: "manual",
        status: "Done",
        endedAt: new Date(),
        createdByUserId: USER_ID,
      });
      await tx.insert(schema.scratchRuns).values({
        runId: privateOwnerRunId,
        projectId,
        initialPrompt: "private owner seed",
        baseBranch: "main",
        baseCommit: mainCommit,
        dialogStatus: "Done",
        createdByUserId: USER_ID,
        visibility: "private",
      });
      const privateAssignmentId = randomUUID();

      await tx.insert(schema.executionAssignments).values({
        id: privateAssignmentId,
        runId: privateOwnerRunId,
        executionHostId: hostRecord!.id,
        epoch: 1,
        state: "released",
        placementReason: "launch",
        endedAt: new Date(),
        releasedReason: "completed",
      });
      await tx.insert(schema.workspaces).values({
        id: randomUUID(),
        runId: privateOwnerRunId,
        projectId,
        branch: ownedPrivateBranch,
        baseBranch: "main",
        baseCommit: mainCommit,
        ownershipKind: "host_owned",
        executionHostId: hostRecord!.id,
        preparationAssignmentId: privateAssignmentId,
        workspaceGeneration: 1,
        workspaceInputDigest: "a".repeat(64),
      });
    });

    const discovery = vi
      .spyOn(fake.transport, "capabilities")
      .mockResolvedValue({
        ...readyExecutionHostCapabilities(),
        workspaceProtocol: [1],
      });

    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", fake.identity.hostKey);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:1");
    resetResolverForTests();

    let observeCalls = 0;

    try {
      const selectedHosts = createExecutionHosts({
        db,
        transport: {
          ...fake.transport,
          async observeWorkspaceRevision(repositoryId, ref) {
            observeCalls += 1;
            expect(repositoryId).toBe(projectId);

            return (await git(repo, "rev-parse", ref)).trim();
          },
        },
      });

      // 1. Managed private and archive namespaces submitted directly -> rejected BEFORE supervisor probe
      //    for BOTH project-visible and private launches.
      for (const [branch, visibility] of [
        [privateBranch, "project"],
        [privateBranch, "private"],
        [archiveBranch, "project"],
        [archiveBranch, "private"],
      ] as const) {
        const managedGen = launchScratchRunStaged(
          {
            body: {
              ...launchBody(),
              baseBranch: branch,
              visibility,
            },
            userId: USER_ID,
          },
          { executionHosts: selectedHosts },
        );

        await expect(managedGen.next()).rejects.toMatchObject({
          code: "PRECONDITION",
          details: { reason: "project_git_source_unavailable" },
        });
      }
      expect(observeCalls).toBe(0);

      // 2. Private-Run-owned branch submitted directly for a project-visible launch -> rejected BEFORE probe (even by owner!).
      const pubBypassGen = launchScratchRunStaged(
        {
          body: {
            ...launchBody(),
            baseBranch: ownedPrivateBranch,
            visibility: "project",
          },
          userId: USER_ID,
        },
        { executionHosts: selectedHosts },
      );

      await expect(pubBypassGen.next()).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "project_git_source_unavailable" },
      });
      expect(observeCalls).toBe(0);

      // 3. Another user trying to base a private Run on USER_ID's private branch -> rejected BEFORE probe.
      const otherUserGen = launchScratchRunStaged(
        {
          body: {
            ...launchBody(),
            baseBranch: ownedPrivateBranch,
            visibility: "private",
          },
          userId: otherUserId,
        },
        { executionHosts: selectedHosts },
      );

      await expect(otherUserGen.next()).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "project_git_source_unavailable" },
      });
      expect(observeCalls).toBe(0);

      // 4. Private owner basing a private Scratch Run on their own private branch -> authorized and admitted!
      const ownerPrivateGen = launchScratchRunStaged(
        {
          body: {
            ...launchBody(),
            baseBranch: ownedPrivateBranch,
            visibility: "private",
          },
          userId: USER_ID,
        },
        { executionHosts: selectedHosts },
      );
      let step = await ownerPrivateGen.next();

      while (!step.done) step = await ownerPrivateGen.next();
      expect(step.value.status.runStatus).toBe("Pending");
      expect(observeCalls).toBe(1);
      await db
        .update(schema.runs)
        .set({ status: "Abandoned", endedAt: new Date() })
        .where(eq(schema.runs.id, step.value.runId));
    } finally {
      discovery.mockRestore();
      vi.unstubAllEnvs();
      resetResolverForTests();
      ({ hosts } = await fakeExecutionHosts(db, { fake }));
      await db.delete(schema.runs).where(eq(schema.runs.id, privateOwnerRunId));
      await db
        .delete(schema.projectMembers)
        .where(eq(schema.projectMembers.userId, otherUserId));
      await db.delete(schema.users).where(eq(schema.users.id, otherUserId));
    }
  });

  it("B5: direct-default addressed admission rejects when selected runner is disabled before durable commit / precondition yield", async () => {
    await db
      .insert(schema.projectMembers)
      .values({ projectId, userId: USER_ID, role: "admin" })
      .onConflictDoNothing();
    const [defaultRuntime] = await db
      .select()
      .from(schema.platformRuntimeSettings)
      .where(eq(schema.platformRuntimeSettings.id, "singleton"));
    const runnerId = defaultRuntime!.defaultRunnerId!;

    const discovery = vi
      .spyOn(fake.transport, "capabilities")
      .mockResolvedValue({
        ...readyExecutionHostCapabilities(),
        workspaceProtocol: [1],
      });

    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", fake.identity.hostKey);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:1");
    resetResolverForTests();

    try {
      const observed = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const selectedHosts = createExecutionHosts({
        db,
        transport: {
          ...fake.transport,
          async observeWorkspaceRevision(repositoryId, ref) {
            expect(repositoryId).toBe(projectId);
            observed.resolve();
            await release.promise;

            return (await git(join(tmpRoot, "repo"), "rev-parse", ref)).trim();
          },
        },
      });
      const gen = launchScratchRunStaged(
        { body: launchBody(), userId: USER_ID },
        { executionHosts: selectedHosts },
      );

      // Pause after base observation (before durable commit) and disable the runner.
      const firstPromise = gen.next();

      await observed.promise;

      await db
        .update(schema.platformAcpRunners)
        .set({ enabled: false })
        .where(eq(schema.platformAcpRunners.id, runnerId));

      release.resolve();
      await expect(firstPromise).rejects.toMatchObject({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "launch_runner_readiness_required" },
      });
    } finally {
      await db
        .update(schema.platformAcpRunners)
        .set({ enabled: true })
        .where(eq(schema.platformAcpRunners.id, runnerId));
      discovery.mockRestore();
      vi.unstubAllEnvs();
      resetResolverForTests();
      ({ hosts } = await fakeExecutionHosts(db, { fake }));
    }
  });
});

it("IT-KW-06 uses a project Scratch credential without letting personal context become shared", async () => {
  const { GET: projectSearch } =
    await import("@/app/api/v1/ext/knowledge/route");
  const { GET: projectRead } =
    await import("@/app/api/v1/ext/knowledge/[recordId]/route");
  const { GET: personalSearch } =
    await import("@/app/api/v1/ext/librarian/memory/route");
  const { GET: personalRead } =
    await import("@/app/api/v1/ext/librarian/memory/[itemId]/route");
  const { PATCH: changeVisibility } =
    await import("@/app/api/scratch-runs/[runId]/visibility/route");
  const { POST: linkTask } =
    await import("@/app/api/scratch-runs/[runId]/link-task/route");
  const userProject = and(
    eq(schema.projectMembers.projectId, projectId),
    eq(schema.projectMembers.userId, USER_ID),
  );
  const ownerConversation = eq(schema.librarianConversations.userId, USER_ID);
  const taskId = randomUUID();

  await migrateTestDatabase(testDatabase.pool, {
    migrationsFolder: "./lib/db/brain-migrations",
    migrationsTable: "__drizzle_brain_migrations",
  });
  ({ hosts } = await fakeExecutionHosts(db, { fake }));
  await db
    .insert(schema.projectMembers)
    .values({ projectId, userId: USER_ID, role: "owner" })
    .onConflictDoUpdate({
      target: [schema.projectMembers.projectId, schema.projectMembers.userId],
      set: { role: "owner" },
    });
  await db
    .update(schema.projects)
    .set({ brainEnabled: true })
    .where(eq(schema.projects.id, projectId));
  await db.insert(schema.tasks).values({
    id: taskId,
    projectId,
    number: 1,
    title: "Destination",
    prompt: "Review release",
  });
  const { record } = await createDirectKnowledgeRecord(
    db,
    { kind: "user", userId: USER_ID },
    {
      owner: { kind: "project", projectId },
      kind: "lesson",
      title: "Release checklist order",
      content: "The release checklist starts with compatibility verification.",
      idempotencyKey: randomUUID(),
    },
  );
  const itemId = await rememberPersonalMemory(
    USER_ID,
    {
      kind: "preference",
      scope: "general",
      content: "Start personal summaries with my next action.",
    },
    db,
  );
  const launch = launchScratchRunStaged(
    {
      body: { ...launchBody(), visibility: "private", prompt: "" },
      userId: USER_ID,
    },
    { executionHosts: hosts },
  );
  let step = await launch.next();

  while (!step.done) step = await launch.next();
  const { runId } = step.value;
  const { readScratchEvidence } =
    await import("@/lib/knowledge-learning/scratch-evidence");
  const resultEvidence = () =>
    db.transaction((tx) =>
      readScratchEvidence(tx, { runId, userId: USER_ID }, "personal", {
        resultRevision: 1,
      }),
    );

  await db.execute(sql`
    INSERT INTO run_results(id,run_id,revision,validity,schema_ref,schema_version,schema_sha256,value,value_bytes,producer_kind,producer_ref,engine_version)
    VALUES(${randomUUID()},${runId},1,'valid','result',1,${"a".repeat(64)},'{"verified":true}'::jsonb,17,'flow_node','work','3.15.0')
  `);
  expect(await resultEvidence()).toMatchObject([{ identity: "result:1" }]);
  const create = fake
    .callsOf("createSession")
    .find((call) => call.envelope?.fence.runId === runId);
  const servers = (
    create?.envelope?.payload as
      | { mcpServers?: { name: string; env?: Record<string, string> }[] }
      | undefined
  )?.mcpServers;
  const credential = servers?.find(
    ({ name }) => name === "maister-knowledge",
  )?.env;
  const token = credential?.MAISTER_PROJECT_TOKEN;

  expect(credential?.MAISTER_MCP_TOOLSET).toBe("scratch-private-knowledge");
  if (!token)
    throw new Error("Scratch launch did not provision a knowledge credential");
  const bearer = (route: string) =>
    new NextRequest(`http://localhost/api/v1/ext/${route}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
  const browser = (route: string, method: "PATCH" | "POST", body: unknown) =>
    new Request(`http://localhost/api/scratch-runs/${runId}/${route}`, {
      method,
      headers: {
        origin: "http://localhost",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const context = { params: Promise.resolve({ runId }) };
  const setVisibility = (visibility: "private" | "project") =>
    changeVisibility(browser("visibility", "PATCH", { visibility }), context);
  const searchProject = () =>
    projectSearch(bearer("knowledge?q=release%20checklist"));
  const searchPersonal = () =>
    personalSearch(bearer("librarian/memory?q=personal%20summaries"));
  let turnStarted = false;
  const held = Promise.withResolvers<void>();

  fake.setPromptBehavior(async () => {
    turnStarted = true;
    await held.promise;

    return { stopReason: "end_turn", meta: null };
  });
  const activeTurn = Promise.allSettled([
    sendScratchUserMessage({
      runId,
      body: { content: "Check release order", attachments: [] },
      executionHosts: hosts,
    }),
  ]);

  try {
    await expect.poll(() => turnStarted, { timeout: 15_000 }).toBe(true);
    const found = await searchProject();

    expect(found.status, await found.clone().text()).toBe(200);
    expect(await found.json()).toMatchObject({
      items: [{ id: record.id, revision: 1 }],
    });
    const opened = await projectRead(
      bearer(`knowledge/${record.id}?revision=1`),
      {
        params: Promise.resolve({ recordId: record.id }),
      },
    );

    expect(opened.status, await opened.clone().text()).toBe(200);
    const browserOnlyView = await personalSearch(
      bearer("librarian/memory?view=pages"),
    );

    expect(browserOnlyView.status).toBe(422);
    expect(await browserOnlyView.json()).toMatchObject({ code: "CONFIG" });
    await db
      .update(schema.librarianConversations)
      .set({ memoryEnabledNextSegment: false })
      .where(ownerConversation);
    expect((await searchPersonal()).status).toBe(403);
    await db
      .update(schema.librarianConversations)
      .set({ memoryEnabledNextSegment: true })
      .where(ownerConversation);
    expect((await setVisibility("project")).status).toBe(200);
    expect((await searchProject()).status).toBe(200);
    expect((await searchPersonal()).status).toBe(403);
    expect((await setVisibility("private")).status).toBe(200);
    const page = await personalRead(
      bearer(`librarian/memory/${itemId}?revision=1`),
      { params: Promise.resolve({ itemId }) },
    );

    expect(page.status, await page.clone().text()).toBe(200);
    expect(await page.json()).toMatchObject({ itemId, revision: 1 });
    expect(await resultEvidence()).toEqual([]);
    await db
      .update(schema.projectMembers)
      .set({ role: "viewer" })
      .where(userProject);
    expect((await searchProject()).status).toBe(403);
    expect((await searchPersonal()).status).toBe(403);
  } finally {
    await db
      .update(schema.projectMembers)
      .set({ role: "owner" })
      .where(userProject);
    held.resolve();
    fake.setPromptBehavior(async () => ({
      stopReason: "end_turn",
      meta: null,
    }));
    await activeTurn;
  }

  expect(await activeTurn).toMatchObject([{ status: "fulfilled" }]);
  const share = await setVisibility("project");
  const attach = await linkTask(
    browser("link-task", "POST", { taskId, confirmShare: true }),
    context,
  );

  for (const response of [share, attach]) {
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: "CONFLICT",
      details: { reason: "scratch_personal_memory_protected" },
    });
  }
  const [scratch] = await db
    .select({
      visibility: schema.scratchRuns.visibility,
      task: schema.scratchRuns.linkedTaskId,
      protection: schema.scratchRuns.personalMemoryProtectedAt,
    })
    .from(schema.scratchRuns)
    .where(eq(schema.scratchRuns.runId, runId));

  expect(scratch).toEqual({
    visibility: "private",
    task: null,
    protection: expect.any(Date),
  });
});

it("IT-EDGE-SID-07(a): post-commit AbortController.abort() after persistScratchRun commits does NOT crash the accepted Run", async () => {
  await db
    .update(schema.runs)
    .set({ status: "Done", endedAt: new Date() })
    .where(inArray(schema.runs.status, ["Running", "Pending", "NeedsInput"]));
  const controller = new AbortController();
  const gen = launchScratchRunStaged(
    {
      body: { ...launchBody(), prompt: "persist initial prompt after abort" },
      userId: USER_ID,
    },
    { signal: controller.signal, executionHosts: hosts },
  );

  let step = await gen.next();

  while (!step.done) {
    if (step.value.stage === "spawning") {
      // Post-commit: persistScratchRun has already committed durable ownership.
      controller.abort();
    }
    step = await gen.next();
  }

  expect(controller.signal.aborted).toBe(true);
  const { runId } = step.value;
  const [row] = await db
    .select({
      runStatus: schema.runs.status,
      dialogStatus: schema.scratchRuns.dialogStatus,
    })
    .from(schema.runs)
    .innerJoin(schema.scratchRuns, eq(schema.scratchRuns.runId, schema.runs.id))
    .where(eq(schema.runs.id, runId));

  expect(row).toEqual({
    runStatus: "Running",
    dialogStatus: "WaitingForUser",
  });
});
