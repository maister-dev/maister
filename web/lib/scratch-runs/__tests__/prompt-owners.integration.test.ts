// S2.9: a scratch dialog turn is owned by its durable identity — the launch
// generation for the initial prompt, the accepted transcript row for a user
// message — and the WaitingForUser transition is applied from that turn's own
// verified command output, against a real Postgres and a real supervisor.

import type { Db } from "@/lib/execution-host/db";
import type { ProjectionWorker } from "@/lib/execution-host/events/projection-worker";
import type { RealSupervisor } from "@/test-support/real-supervisor";
import type { ScratchLaunchInput } from "@/lib/scratch-runs/types";
import type { SendPromptInput } from "@/lib/execution-host";

import { randomUUID } from "node:crypto";
import { execFile, fork, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path, { join } from "node:path";
import { promisify } from "node:util";

import { and, eq, sql } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as schema from "@/lib/db/schema";
import * as deliverer from "@/lib/execution-host/deliverer";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { canonicalProjectors } from "@/lib/execution-host/events/projection-runtime";
import { startProjectionWorker } from "@/lib/execution-host/events/projection-worker";
import { stopRuntimeEventConsumers } from "@/lib/execution-host/events/consumer";
import { resetRegistrarStateForTests } from "@/lib/execution-host/registrar";
import { resetResolverForTests } from "@/lib/execution-host/resolver";
import { startPromptOwnerWorker } from "@/lib/execution-host/prompt-owner-recovery";
import { isYieldedScratchTurn } from "@/lib/scratch-runs/prompt-owner";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { readCreateIntent } from "@/lib/execution-host/create-intent";
import { completeOwnedScratchCreate } from "@/lib/scratch-runs/create-continuation";
import {
  freezeScratchPromptIntent,
  admitFrozenScratchPrompt,
  readScratchPromptIntent,
  scratchOwnerFromIntent,
} from "@/lib/scratch-runs/prompt-intent";
import { appendScratchMessage } from "@/lib/scratch-runs/messages";
import { redriveRunningScratchPrompt } from "@/lib/scratch-runs/dispatch-recovery";
import {
  scratchPromptOwners,
  sendScratchPromptAndProjectEvents,
} from "@/lib/scratch-runs/events";
import {
  failScratchMessageTurn,
  launchScratchRun,
} from "@/lib/scratch-runs/service";
import { retireEligibleCommands } from "@/lib/execution-host/retirement";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import {
  startRealSupervisor,
  useRealSupervisorUrl,
} from "@/test-support/real-supervisor";

const execFileAsync = promisify(execFile);
const USER_ID = "scratch-owner-user";
const codexRunnerId = randomUUID();

vi.mock("@/lib/db/client", () => ({
  getDb: () => db,
  closeDb: async () => {},
}));
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  requireActiveSession: vi.fn(async () => ({
    id: USER_ID,
    email: "scratch@test",
    role: "admin",
  })),
  requireProjectAction: vi.fn(async () => undefined),
  requireProjectActionForUser: vi.fn(async () => undefined),
}));

let launchScratchRunStaged: typeof import("@/lib/scratch-runs/service").launchScratchRunStaged;
let sendScratchUserMessage: typeof import("@/lib/scratch-runs/service").sendScratchUserMessage;

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase<typeof schema>;
let supervisor: RealSupervisor;
let worker: ProjectionWorker;
let restoreUrl: () => void = () => {};
let projectId: string;
const savedEnv: Record<string, string | undefined> = {};

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args]);

  return stdout;
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "scratch_prompt_owners",
  });
  db = testDatabase.db;
  supervisor = await startRealSupervisor({
    fixtureArgs: ["--hang", "--lines", "0", "--supports-resume"],
    fixtureAdapters: ["claude", "codex"],
  });
  restoreUrl = useRealSupervisorUrl(supervisor.url);
  resetRegistrarStateForTests();
  resetResolverForTests();
  worker = startProjectionWorker({
    db: db as unknown as Db,
    projectors: canonicalProjectors,
  });
  ({ launchScratchRunStaged, sendScratchUserMessage } =
    await import("@/lib/scratch-runs/service"));
  for (const key of [
    "DB_URL",
    "MAISTER_RUNTIME_ROOT",
    "MAISTER_WORKTREES_ROOT",
  ])
    savedEnv[key] = process.env[key];
  process.env.DB_URL = testDatabase.container.getConnectionUri();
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
    .values([
      testPlatformRunnerRow(runnerId, "claude"),
      testPlatformRunnerRow(codexRunnerId, "codex"),
    ]);
  await db.insert(schema.platformRuntimeSettings).values({
    id: "singleton",
    defaultRunnerId: runnerId,
  });
  await db.insert(schema.projects).values({
    id: projectId,
    slug: `scratch-${projectId.slice(0, 8)}`,
    name: "Scratch owner",
    repoPath: repo,
    taskKey: "SCR",
  });
  await db.insert(schema.projectMembers).values({
    projectId,
    userId: USER_ID,
    role: "owner",
  });
}, 240_000);

afterAll(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await stopRuntimeEventConsumers();
  restoreUrl();
  await worker?.stop();
  await supervisor?.kill();
  await testDatabase?.stop();
  await rm(join(supervisor?.runtimeRoot ?? "/nonexistent", "worktrees"), {
    recursive: true,
    force: true,
  }).catch(() => undefined);
});

function launchBody(prompt: string): ScratchLaunchInput {
  return {
    projectId,
    baseBranch: "main",
    prompt,
    reasoningEffort: "high",
    attachments: [],
  };
}

async function launch(prompt: string, runnerId?: string): Promise<string> {
  const staged = launchScratchRunStaged({
    body: { ...launchBody(prompt), runnerId },
    userId: USER_ID,
  });

  for (;;) {
    const step = await staged.next();

    if (step.done) return step.value.runId;
  }
}

async function promptCommands(runId: string) {
  return db
    .select()
    .from(schema.executionCommands)
    .where(
      and(
        eq(schema.executionCommands.runId, runId),
        eq(schema.executionCommands.kind, "session.prompt"),
      ),
    )
    .orderBy(schema.executionCommands.createdAt);
}

function startTurnProcess(args: readonly string[]): {
  child: ChildProcess;
  exited: Promise<number | null>;
  output: () => string;
} {
  const child = fork(
    path.resolve("test-support", "scratch-prompt-owner-process.ts"),
    [...args],
    {
      execArgv: [
        "--import",
        "tsx",
        "--import",
        path.resolve("scripts/_register-shim.mjs"),
      ],
      env: { ...process.env, DB_URL: testDatabase.databaseUrl },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
  let output = "";
  const record = (chunk: Buffer): void => {
    output = (output + chunk.toString("utf8")).slice(-16_384);
  };

  child.stdout?.on("data", record);
  child.stderr?.on("data", record);

  return {
    child,
    exited: new Promise<number | null>((resolve, reject) => {
      child.once("exit", resolve);
      child.once("error", reject);
    }),
    output: () => output,
  };
}

/** Hold the driver inside the dialog transition, then kill it there. */
async function killAtDialogTransition(
  runId: string,
  args: readonly string[],
): Promise<void> {
  const trigger = `scratch_pause_${randomUUID().replaceAll("-", "")}`;
  const lockKey = Math.floor(Math.random() * 2_000_000_000) + 1;
  const lock = await testDatabase.pool.connect();
  let driver: ReturnType<typeof startTurnProcess> | undefined;

  try {
    await lock.query("SELECT pg_advisory_lock(280907, $1)", [lockKey]);
    await testDatabase.pool.query(
      `CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.run_id = '${runId}' AND NEW.dialog_status = 'WaitingForUser' THEN PERFORM pg_advisory_xact_lock(280907, ${lockKey}); END IF; RETURN NEW; END $$`,
    );
    await testDatabase.pool.query(
      `CREATE TRIGGER ${trigger} BEFORE UPDATE ON scratch_runs FOR EACH ROW EXECUTE FUNCTION ${trigger}()`,
    );
    driver = startTurnProcess(args);
    await expect
      .poll(
        async () => {
          if (driver?.child.exitCode !== null)
            throw new Error(driver?.output());
          const waiting = await testDatabase.pool.query(
            "SELECT count(*)::int AS count FROM pg_locks WHERE locktype = 'advisory' AND classid = 280907 AND objid = $1 AND NOT granted",
            [lockKey],
          );

          return waiting.rows[0].count as number;
        },
        { timeout: 60_000, interval: 25 },
      )
      .toBe(1);
    driver.child.kill("SIGKILL");
    await driver.exited;
  } finally {
    if (
      driver &&
      driver.child.exitCode === null &&
      driver.child.signalCode === null
    )
      driver.child.kill("SIGKILL");
    await driver?.exited;
    await lock.query("SELECT pg_advisory_unlock_all()");
    lock.release();
    await testDatabase.pool.query(
      `DROP TRIGGER IF EXISTS ${trigger} ON scratch_runs`,
    );
    await testDatabase.pool.query(`DROP FUNCTION IF EXISTS ${trigger}()`);
  }
}

describe("Scratch prompt owners through the production service", () => {
  it.each([
    [{ contextFailure: "claude-input" }, "context_exhausted"],
    [{ contextFailure: "codex-input" }, "context_exhausted"],
    [{ contextFailure: "claude-output" }, "max_output_tokens"],
    [{ stopReason: "max_tokens" }, "max_output_tokens"],
  ] as const)(
    "scratch context limit %j is retained as %s without a second prompt",
    async (fixture, reason) => {
      const runId = await launch(
        `fixture-output:${JSON.stringify({ bytes: 0, ...fixture })}`,
        "contextFailure" in fixture && fixture.contextFailure === "codex-input"
          ? codexRunnerId
          : undefined,
      );
      const { stopScratchWorkbench } =
        await import("@/lib/scratch-runs/service");

      try {
        const [scratch] = await db
          .select()
          .from(schema.scratchRuns)
          .where(eq(schema.scratchRuns.runId, runId));

        expect(scratch).toMatchObject({
          dialogStatus: "WaitingForUser",
          activePromptIntent: null,
          errorCode: "ACP_PROTOCOL",
          errorMetadata: { reason },
        });
        const commands = await promptCommands(runId);

        expect(commands).toHaveLength(1);
        const [command] = commands;

        expect(command?.applicationState).toBe("applied");
        if ("contextFailure" in fixture)
          expect(command?.lastError).toMatchObject({
            code: "ACP_PROTOCOL",
            details: { reason },
          });
        if (reason === "context_exhausted") {
          await expect(
            sendScratchUserMessage({
              runId,
              body: { content: "do not send", attachments: [] },
            }),
          ).rejects.toMatchObject({
            code: "ACP_PROTOCOL",
            details: { reason },
          });
          expect(await promptCommands(runId)).toHaveLength(1);
        }
      } finally {
        await stopScratchWorkbench(runId, { db: db as unknown as Db });
      }
    },
    90_000,
  );

  it("a delayed empty create handoff preserves a legacy Running turn and its unknown-delivery notice", async () => {
    const runId = await launch("");
    const hosts = createExecutionHosts({ db: db as unknown as Db });
    const execution = await hosts.executionFor(runId);
    const [command] = await db
      .select()
      .from(schema.executionCommands)
      .where(
        and(
          eq(schema.executionCommands.runId, runId),
          eq(schema.executionCommands.kind, "session.create"),
        ),
      );
    const { intent } = readCreateIntent(command, execution.client.host.hostKey);
    const [session] = await db
      .select()
      .from(schema.runSessions)
      .where(eq(schema.runSessions.runId, runId));

    if (
      intent.owner.variant !== "scratch" ||
      !session.hostSessionId ||
      !session.acpSessionId
    )
      throw new Error("Expected an owned scratch session");
    const legacy = {
      dialogStatus: "Running" as const,
      activePromptIntent: null,
      errorMetadata: { reason: "scratch_dispatch_unknown" },
    };

    await db
      .update(schema.scratchRuns)
      .set(legacy)
      .where(eq(schema.scratchRuns.runId, runId));
    expect(
      await completeOwnedScratchCreate(
        db as unknown as Db,
        execution,
        intent.owner,
        {
          sessionId: session.hostSessionId,
          acpSessionId: session.acpSessionId,
        },
      ),
    ).toBeNull();
    const [after] = await db
      .select()
      .from(schema.scratchRuns)
      .where(eq(schema.scratchRuns.runId, runId));

    expect(after).toMatchObject(legacy);
    expect(await promptCommands(runId)).toHaveLength(0);
  }, 120_000);

  it("replays the same prompt after its permission request without admitting another turn", async () => {
    const runId = await launch("");
    const hosts = createExecutionHosts({ db: db as unknown as Db });
    const sending = sendScratchUserMessage({
      runId,
      body: {
        content:
          'fixture-output:{"bytes":0,"text":"permission replay","permission":true}',
        attachments: [],
      },
    }).catch((error: unknown) => error);

    try {
      await expect
        .poll(
          async () => {
            const [run] = await db
              .select()
              .from(schema.runs)
              .where(eq(schema.runs.id, runId));

            return run.status;
          },
          { timeout: 30_000, interval: 25 },
        )
        .toBe("NeedsInput");
      const [scratch] = await db
        .select()
        .from(schema.scratchRuns)
        .where(eq(schema.scratchRuns.runId, runId));
      const intent = readScratchPromptIntent(scratch.activePromptIntent);
      const execution = await hosts.executionFor(runId);
      const before = await promptCommands(runId);
      const replay = (payload: SendPromptInput) =>
        execution.client.prompt(intent.hostSessionId, payload, {
          admitOwner: (tx) =>
            admitFrozenScratchPrompt(
              tx,
              execution.client,
              intent.hostSessionId,
              scratchOwnerFromIntent(intent),
              payload,
            ),
        });
      const handle = await replay(intent.payload);

      expect(handle.commandId).toBe(before[0].id);
      expect(await promptCommands(runId)).toHaveLength(1);
      await expect(
        replay({ ...intent.payload, prompt: "changed" }),
      ).rejects.toMatchObject({
        details: { causeCode: "scratch_intent_changed" },
      });
      const open = await db
        .select()
        .from(schema.hitlRequests)
        .where(eq(schema.hitlRequests.runId, runId));

      expect(open).toHaveLength(1);
      expect(open[0].respondedAt).toBeNull();
    } finally {
      const { stopScratchWorkbench } =
        await import("@/lib/scratch-runs/service");

      await stopScratchWorkbench(runId, {
        db: db as unknown as Db,
        executionHosts: hosts,
      });
      await sending;
    }
  }, 120_000);

  it("S1 retired command: a tombstone blocks an old frozen turn without another host prompt", async () => {
    const runId = await launch('fixture-output:{"bytes":0,"text":"retained"}');
    const hosts = createExecutionHosts({ db: db as unknown as Db });
    const execution = await hosts.executionFor(runId);
    const [command] = await promptCommands(runId);
    const [binding] = await db
      .select()
      .from(schema.runSessions)
      .where(eq(schema.runSessions.runId, runId));

    if (!binding.hostSessionId || !command.requestCanonicalJson)
      throw new Error(
        "settled scratch command lacks its original binding/request",
      );
    const request = JSON.parse(command.requestCanonicalJson) as {
      payload: SendPromptInput;
    };

    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM runs WHERE id = ${runId} FOR UPDATE`);
      await tx
        .update(schema.scratchRuns)
        .set({ dialogStatus: "Running" })
        .where(eq(schema.scratchRuns.runId, runId));
      await freezeScratchPromptIntent(tx as unknown as Db, {
        client: execution.client,
        hostSessionId: binding.hostSessionId!,
        owner: { variant: "initial" },
        sourceMessageId: null,
        payload: request.payload,
      });
      await tx
        .update(schema.runs)
        .set({ status: "Done" })
        .where(eq(schema.runs.id, runId));
      await tx
        .update(schema.scratchRuns)
        .set({ dialogStatus: "Done" })
        .where(eq(schema.scratchRuns.runId, runId));
    });
    await retireEligibleCommands({
      db: db as unknown as Db,
      hosts,
      now: new Date(Date.now() + 8 * 86_400_000),
    });
    expect((await promptCommands(runId))[0].retiredAt).toBeInstanceOf(Date);
    // Inject a stale revival after real retirement. Even this obsolete intent
    // cannot recover absence from the compacted request body.
    await db
      .update(schema.runs)
      .set({ status: "Running" })
      .where(eq(schema.runs.id, runId));
    await db
      .update(schema.scratchRuns)
      .set({ dialogStatus: "Running" })
      .where(eq(schema.scratchRuns.runId, runId));
    await redriveRunningScratchPrompt(db as unknown as Db, runId, hosts);
    expect(await promptCommands(runId)).toHaveLength(1);
    const { stopScratchWorkbench } = await import("@/lib/scratch-runs/service");

    await stopScratchWorkbench(runId, {
      db: db as unknown as Db,
      executionHosts: hosts,
    });
  }, 240_000);

  it("S1 stale driver: a superseded turn yields without admitting into its successor's Running dialog", async () => {
    const runId = await launch('fixture-output:{"bytes":0,"text":"first"}');
    const hosts = createExecutionHosts({ db: db as unknown as Db });
    const execution = await hosts.executionFor(runId);
    const [binding] = await db
      .select()
      .from(schema.runSessions)
      .where(eq(schema.runSessions.runId, runId));

    if (!binding?.hostSessionId)
      throw new Error("scratch launch has no bound host session");
    const hostSessionId = binding.hostSessionId;
    const payload = {
      stepId: "scratch",
      prompt: 'fixture-output:{"bytes":0,"text":"successor"}',
    };
    const intent = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM runs WHERE id = ${runId} FOR UPDATE`);
      const message = await appendScratchMessage(tx as unknown as Db, {
        runId,
        role: "user",
        content: payload.prompt,
        delivery: "prompted",
      });

      await tx
        .update(schema.scratchRuns)
        .set({ dialogStatus: "Running" })
        .where(eq(schema.scratchRuns.runId, runId));

      return freezeScratchPromptIntent(tx as unknown as Db, {
        client: execution.client,
        hostSessionId,
        owner: {
          variant: "message",
          messageId: message.id,
          sequence: message.sequence,
        },
        sourceMessageId: message.id,
        payload,
      });
    });
    let refusal: unknown;

    try {
      await execution.client.prompt(
        hostSessionId,
        { stepId: "scratch", prompt: "old turn" },
        {
          admitOwner: (tx) =>
            admitFrozenScratchPrompt(
              tx,
              execution.client,
              hostSessionId,
              { variant: "initial" },
              { stepId: "scratch", prompt: "old turn" },
            ),
        },
      );
    } catch (error) {
      refusal = error;
    }
    expect(isYieldedScratchTurn(refusal)).toBe(true);
    expect(await promptCommands(runId)).toHaveLength(1);
    const [scratch] = await db
      .select()
      .from(schema.scratchRuns)
      .where(eq(schema.scratchRuns.runId, runId));

    expect(scratch.dialogStatus).toBe("Running");
    expect(scratch.activePromptIntent).toEqual(intent);
    const currentOwner = {
      variant: "message" as const,
      messageId: intent.sourceMessageId!,
      sequence: intent.owner.ref.promptOrdinal,
    };
    const current = await execution.client.prompt(
      hostSessionId,
      intent.payload,
      {
        admitOwner: (tx) =>
          admitFrozenScratchPrompt(
            tx,
            execution.client,
            hostSessionId,
            currentOwner,
            intent.payload,
          ),
      },
    );

    await execution.client.waitForPrompt(current, {
      owners: scratchPromptOwners,
    });
    expect(await promptCommands(runId)).toHaveLength(2);
  }, 240_000);
  it("returns the admitted Scratch Run when its initial prompt waiter loses contact", async () => {
    const waiter = vi
      .spyOn(deliverer, "waitForPromptCompletion")
      .mockRejectedValueOnce(new Error("lost foreground prompt waiter"));
    let runId: string;

    try {
      const launched = await launchScratchRun({
        body: launchBody('fixture-output:{"bytes":0,"text":"retained"}'),
        userId: USER_ID,
      });

      runId = launched.runId;
      expect(launched.status).toMatchObject({
        runId,
        runStatus: "Running",
        dialogStatus: "Running",
      });
      expect(waiter).toHaveBeenCalledTimes(1);
    } finally {
      waiter.mockRestore();
    }
    const [command] = await promptCommands(runId);

    expect(command.ownerRef).toMatchObject({
      variant: "initial",
      scratchRunId: runId,
    });
    expect(command.completionAppliedAt).toBeNull();
    const execution = await createExecutionHosts({
      db: db as unknown as Db,
    }).executionFor(runId);

    await execution.client.waitForPrompt(
      { commandId: command.id },
      { owners: scratchPromptOwners },
    );
    expect(await promptCommands(runId)).toMatchObject([
      { id: command.id, applicationState: "applied" },
    ]);
    const [scratch] = await db
      .select()
      .from(schema.scratchRuns)
      .where(eq(schema.scratchRuns.runId, runId));

    expect(scratch.dialogStatus).toBe("WaitingForUser");
  }, 240_000);

  it("owner-scratch-initial: the launch turn owns its WaitingForUser transition", async () => {
    const runId = await launch('fixture-output:{"bytes":0,"text":"hello"}');
    const [command] = await promptCommands(runId);
    const [scratch] = await db
      .select()
      .from(schema.scratchRuns)
      .where(eq(schema.scratchRuns.runId, runId));
    const [assignment] = await db
      .select()
      .from(schema.executionAssignments)
      .where(
        and(
          eq(schema.executionAssignments.runId, runId),
          eq(schema.executionAssignments.state, "active"),
        ),
      );

    expect(command?.ownerKind).toBe("scratch_message");
    expect(command?.ownerRef).toMatchObject({
      variant: "initial",
      scratchRunId: runId,
      turnId: assignment.id,
      promptOrdinal: 0,
    });
    expect(command?.logicalOperationKey).toBe(
      `scratch_message:initial:${assignment.id}:0`,
    );
    expect(command?.applicationState).toBe("applied");
    expect(scratch.dialogStatus).toBe("WaitingForUser");

    // A create recovery worker can finish its handoff while Running, then
    // reach admission only after another sender applies and clears the turn.
    const hosts = createExecutionHosts({ db: db as unknown as Db });
    const execution = await hosts.executionFor(runId);
    const delayed = await sendScratchPromptAndProjectEvents({
      db: db as unknown as Db,
      runId,
      sessionId: command.targetSessionId!,
      stepId: "scratch",
      prompt: 'fixture-output:{"bytes":0,"text":"hello"}',
      execution,
      owner: { variant: "initial" },
    }).catch((error: unknown) => error);

    expect(isYieldedScratchTurn(delayed)).toBe(true);
    await failScratchMessageTurn({
      db: db as unknown as Db,
      runId,
      messageId: null,
      hostSessionId: command.targetSessionId!,
      isLocalPackageAssistant: false,
      err: delayed,
    });
    expect(await promptCommands(runId)).toHaveLength(1);
    const [after] = await db
      .select()
      .from(schema.runs)
      .where(eq(schema.runs.id, runId));

    expect(after.status).toBe("Running");
    expect(after.executionAssignmentId).toBe(assignment.id);
  }, 240_000);

  it("owner-scratch-message: the accepted transcript row owns its own turn", async () => {
    const runId = await launch('fixture-output:{"bytes":0,"text":"hello"}');
    const sent = await sendScratchUserMessage({
      runId,
      body: {
        content: 'fixture-output:{"bytes":0,"text":"second"}',
        attachments: [],
      },
    });

    expect(sent.dialogStatus).toBe("WaitingForUser");
    const commands = await promptCommands(runId);

    expect(commands).toHaveLength(2);
    const [, messageCommand] = commands;

    expect(messageCommand.ownerKind).toBe("scratch_message");
    expect(messageCommand.ownerRef).toMatchObject({
      variant: "message",
      scratchRunId: runId,
      turnId: sent.messageId,
      messageId: sent.messageId,
      promptOrdinal: sent.sequence,
    });
    expect(messageCommand.logicalOperationKey).toBe(
      `scratch_message:message:${sent.messageId}:${sent.sequence}`,
    );
    expect(messageCommand.applicationState).toBe("applied");
    // Two distinct turns, never one command attached to both.
    expect(
      new Set(commands.map((command) => command.logicalOperationKey)).size,
    ).toBe(2);
  }, 240_000);
  it("owner-scratch-message: process death before the transition keeps the turn", async () => {
    const runId = await launch('fixture-output:{"bytes":0,"text":"hello"}');
    const messageId = randomUUID();
    const prompt = 'fixture-output:{"bytes":0,"text":"stranded"}';

    // What the service persists before it dispatches a user message: the
    // accepted transcript row plus the dialog back in its Running turn.
    await db.insert(schema.runMessages).values({
      id: messageId,
      runId,
      sequence: 100,
      role: "user",
      content: prompt,
    });
    const execution = await createExecutionHosts({
      db: db as unknown as Db,
    }).executionFor(runId);
    const [binding] = await db
      .select()
      .from(schema.runSessions)
      .where(eq(schema.runSessions.runId, runId));

    if (!binding?.hostSessionId) throw new Error("missing scratch binding");
    const intent = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM runs WHERE id = ${runId} FOR UPDATE`);
      await tx
        .update(schema.scratchRuns)
        .set({ dialogStatus: "Running" })
        .where(eq(schema.scratchRuns.runId, runId));

      return freezeScratchPromptIntent(tx as unknown as Db, {
        client: execution.client,
        hostSessionId: binding.hostSessionId!,
        sourceMessageId: messageId,
        owner: { variant: "message", messageId, sequence: 100 },
        payload: { stepId: "scratch", prompt },
      });
    });

    await killAtDialogTransition(runId, [
      runId,
      messageId,
      "100",
      intent.payload.prompt,
    ]);
    const key = `scratch_message:message:${messageId}:100`;
    const [stranded] = await db
      .select()
      .from(schema.executionCommands)
      .where(eq(schema.executionCommands.logicalOperationKey, key));
    const [beforeRecovery] = await db
      .select({ dialogStatus: schema.scratchRuns.dialogStatus })
      .from(schema.scratchRuns)
      .where(eq(schema.scratchRuns.runId, runId));

    expect(stranded?.state).toBe("succeeded");
    expect(stranded.applicationState).not.toBe("applied");
    expect(beforeRecovery.dialogStatus).toBe("Running");
    await redriveRunningScratchPrompt(
      db as unknown as Db,
      runId,
      createExecutionHosts({ db: db as unknown as Db }),
    );
    expect((await promptCommands(runId)).map((row) => row.id)).toEqual([
      expect.any(String),
      stranded.id,
    ]);
    const worker = startPromptOwnerWorker({
      db: db as unknown as Db,
      owners: scratchPromptOwners,
    });

    try {
      await expect
        .poll(
          async () => {
            const [current] = await db
              .select({ dialogStatus: schema.scratchRuns.dialogStatus })
              .from(schema.scratchRuns)
              .where(eq(schema.scratchRuns.runId, runId));

            return current.dialogStatus;
          },
          { timeout: 60_000, interval: 100 },
        )
        .toBe("WaitingForUser");
    } finally {
      await worker.stop();
    }
    const [applied] = await db
      .select({ applicationState: schema.executionCommands.applicationState })
      .from(schema.executionCommands)
      .where(eq(schema.executionCommands.logicalOperationKey, key));

    expect(applied.applicationState).toBe("applied");
  }, 240_000);
});
