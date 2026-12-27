import type { Db } from "@/lib/execution-host/db";
import type { RealSupervisor } from "@/test-support/real-supervisor";
import type { FlowYamlV1 } from "@/lib/config.schema";
import type { ExecutionCommand } from "@/lib/db/schema";
import type { ProcessIdentity } from "@/test-support/process-invocation";
import type { SupervisorSessionRecord } from "@/lib/supervisor-client";
import type { TestRunnerAgent } from "@/lib/__tests__/runner-fixtures";

import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";

import { and, eq, isNotNull } from "drizzle-orm";
import { Client } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  executionCommands,
  executionEvents,
  domainEvents,
  executionAssignments,
  flowNodeRestartCheckpoints,
  gateResults,
  hitlRequests,
  nodeAttempts,
  platformAcpRunners,
  projectMembers,
  runSessionIncarnations,
  runSessions,
  runs,
  users,
} from "@/lib/db/schema";
import {
  testPlatformRunnerRow,
  testRunnerSnapshot,
} from "@/lib/__tests__/runner-fixtures";
import { loadProjectRun as loadRun } from "@/lib/flows/graph/runner-core";
import { compileManifest } from "@/lib/flows/graph/compile";
import { buildContext } from "@/lib/flows/context";
import { runNodeGates } from "@/lib/flows/graph/gates-exec";
import { flowPromptOwners } from "@/lib/flows/graph/prompt-owner";
import * as nodePromptOwner from "@/lib/flows/graph/node-prompt-owner";
import { handleFlowPermission } from "@/lib/flows/graph/prompt-permission";
import { childCrashPrecededTerminal } from "@/lib/flows/graph/permission-park-crash";
import { assertFlowPermissionDelivery } from "@/lib/flows/graph/prompt-permission";
import { startFlowContinuationWorker } from "@/lib/flows/graph/continuation-worker";
import { startPromptOwnerWorker } from "@/lib/execution-host/prompt-owner-recovery";
import { runFlow } from "@/lib/flows/runner";
import { runReconcileSweep } from "@/lib/reconcile";
import {
  restartFailedFlowNode,
  restartFailedFlowNodeFromCheckpoint,
  resumeCrashedRun,
} from "@/lib/runs/recover";
import { loadNodeRestartCheckpointPreview } from "@/lib/runs/node-restart-checkpoint";
import { recoverHttpResponse } from "@/lib/runs/recover-http";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { runResumedSession } from "@/lib/runs/resume-driver";
import { respondToHitl } from "@/lib/services/hitl";
import { buildOrchestratorResumeConsumer } from "@/lib/domain-events/orchestrator-resume";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { promoteNextPending } from "@/lib/scheduler";
import { issueFlowQuestionNodeToken } from "@/lib/agents/tokens";
import { parseScopedHumanAsk } from "@/lib/services/agent-question-contract";
import { answerFlowNodeQuestion } from "@/lib/services/flow-node-answer";
import {
  activateFlowNodeQuestionOnHostEvents,
  requestFlowNodeQuestion,
} from "@/lib/services/flow-node-question";
import {
  readCreateIntent,
  type FlowCreateOwner,
} from "@/lib/execution-host/create-intent";
import { applyCreateAck } from "@/lib/execution-host/create-ack";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";
import { defaultTransport } from "@/lib/execution-host/default-transport";
import { COMMAND_POLICY } from "@/lib/execution-host/deliverer-policy";
import { UNKNOWN_OUTCOME_DETAIL } from "@/lib/execution-host/contracts";
import { MaisterError } from "@/lib/errors";
import { mintAssignment } from "@/lib/execution-host/assignments";
import {
  forkPromptDriver,
  type PromptDriver,
  type PromptDriverScript,
} from "@/test-support/prompt-owner-driver";
import { startPromptOwnerProjection } from "@/test-support/prompt-owner-projection";
import {
  startRuntimeEventConsumer,
  stopRuntimeEventConsumers,
} from "@/lib/execution-host/events/consumer";
import { resetRegistrarStateForTests } from "@/lib/execution-host/registrar";
import {
  localHost,
  resetResolverForTests,
} from "@/lib/execution-host/resolver";
import {
  readStructuredAskUpload,
  reserveStructuredAskUpload,
  uploadStructuredAskMedia,
} from "@/lib/services/structured-ask-uploads";
import { seedGraphRun } from "@/test-support/graph-run-seed";
import { captureOwnedAdapterProcess } from "@/test-support/capture-supervisor-process-groups";
import { addWorktree, git, initRepo } from "@/test-support/git-fixture";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import {
  startRealSupervisor,
  useRealSupervisorUrl,
} from "@/test-support/real-supervisor";
import { startSupervisorFaultProxy } from "@/test-support/supervisor-fault-proxy";
import {
  FIXTURE_WATCHDOG,
  fixtureProcessEnvironment,
  invocationFromEnvironment,
  registerSpawnedProcess,
  signalInvocationProcess,
} from "@/test-support/process-invocation";

let database: StartedPostgresTestDb;
let supervisor: RealSupervisor;
const resources = new AsyncDisposableStack();
let mediaFixtureDb: Db | undefined;

vi.mock("@/lib/db/client", async (original) => {
  const actual = await original<typeof import("@/lib/db/client")>();

  return {
    ...actual,
    getDb: () => mediaFixtureDb ?? actual.getDb(),
    createDbNotificationClient: () =>
      mediaFixtureDb
        ? new Client({
            connectionString: database.databaseUrl,
            application_name: "r3-flow-answers-fixture",
          })
        : actual.createDbNotificationClient(),
  };
});

const logLines = vi.hoisted(
  () => [] as Array<{ fields: unknown; message?: string }>,
);

vi.mock("pino", async (original) => {
  const actual = await original<typeof import("pino")>();
  const record = (fields: unknown, message?: string): void => {
    logLines.push({ fields, message });
  };
  const logger = {
    info: record,
    warn: record,
    error: record,
    debug: record,
    trace: record,
    fatal: record,
    child: () => logger,
    flush: (callback: (error?: Error) => void): void => callback(),
  };

  return {
    ...actual,
    default: (options?: { name?: string }) => {
      if (options?.name !== "test-database") return logger;

      // Preserve database observations and include them in the privacy check.
      return actual.default(options, {
        write(line: string): void {
          record(JSON.parse(line) as unknown);
          process.stdout.write(line);
        },
      });
    },
  };
});

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "flow_prompt_owners",
  });
  resources.defer(() => database.stop());
  supervisor = await startRealSupervisor({
    fixtureArgs: ["--hang", "--lines", "0", "--supports-resume"],
    fixtureAdapters: ["claude", "codex"],
    env: {
      MAISTER_STRUCTURED_ASK_FILE_RUNNERS:
        "claude:claude-sonnet-4-6,codex:gpt-5-codex",
    },
  });
  resources.defer(() => supervisor.kill());

  // The crash-recover arm re-enters through production `runFlow`, which takes
  // no runtimeRoot from its caller — it resolves the configured one. Point that
  // at the supervisor's root so the recovered dispatch adopts the same
  // workspace the driver did.
  const priorRuntimeRoot = process.env.MAISTER_RUNTIME_ROOT;

  resources.defer(() => {
    if (priorRuntimeRoot === undefined) delete process.env.MAISTER_RUNTIME_ROOT;
    else process.env.MAISTER_RUNTIME_ROOT = priorRuntimeRoot;
  });
  process.env.MAISTER_RUNTIME_ROOT = supervisor.runtimeRoot;
  startPromptOwnerProjection(
    resources,
    database.db as unknown as Db,
    supervisor.url,
  );
}, 180_000);

afterEach(() => {
  logLines.length = 0;
});

afterAll(() => resources.disposeAsync());

async function seedOwnerFlow(
  nodes: FlowYamlV1["nodes"],
  options: {
    adapter?: TestRunnerAgent;
    engineMin?: string;
    installedPath?: string;
    scheduledRequest?: string;
  } = {},
) {
  const name = randomUUID();
  const repoPath = await initRepo(`${supervisor.runtimeRoot}/repo-${name}`);
  const worktreePath = await addWorktree(
    repoPath,
    `${supervisor.runtimeRoot}/wt-${name}`,
    `maister/${name}`,
  );

  return seedGraphRun(
    database.db,
    {
      schemaVersion: 1,
      name: "owned-flow",
      compat: { engine_min: options.engineMin ?? "1.1.0" },
      nodes,
    },
    {
      agent: options.adapter,
      repoPath,
      run: options.scheduledRequest
        ? {
            scheduledRequestSnapshot: {
              version: 1,
              scheduleId: randomUUID(),
              triggerAttemptId: randomUUID(),
              requestAtLaunch: options.scheduledRequest,
            },
          }
        : undefined,
      installedPath: options.installedPath,
      flowRevision: true,
      workspace: {
        worktreePath,
        parentRepoPath: repoPath,
        branch: `maister/${name}`,
      },
    },
  );
}

async function seedGate(kind: "ai_judgment" | "skill_check", prefixBytes = 0) {
  const prompt = `fixture-output:${JSON.stringify({
    bytes: prefixBytes,
    chunkSize: 400_000,
    text: '{"verdict":"pass","confidence":0.95,"reasons":["original verdict"]}',
  })}`;

  return seedOwnerFlow([
    {
      id: "work",
      type: "cli",
      action: { command: "printf 'work\\n' >> gate-parent-count.txt" },
      pre_finish: {
        gates: [
          {
            id: "review",
            kind,
            mode: "blocking",
            ...(kind === "skill_check" ? { command: prompt } : { prompt }),
          },
        ],
      },
      transitions: { success: "done" },
    },
  ]);
}

it.each([
  { primary: "gemini", consumer: "claude", downgrade: false },
  { primary: "claude", consumer: "gemini", downgrade: false },
  { primary: "codex", consumer: "claude", downgrade: true },
] as const)(
  "IT-MQ-07 checks the file recipient ($consumer), independently of the primary runner ($primary), downgrade=$downgrade",
  async ({ primary, consumer, downgrade }) => {
    const db = database.db;
    const installedPath = await mkdtemp(
      path.join(supervisor.runtimeRoot, "form-answer-"),
    );
    const declaration = {
      kind: "structured_ask",
      version: 2,
      sections: [
        {
          title: "Layout",
          questions: [
            {
              id: "correction",
              type: "file",
              label: "Correction",
              required: true,
            },
          ],
        },
      ],
    };

    await writeFile(
      path.join(installedPath, "intake.json"),
      JSON.stringify(declaration),
    );
    const bytes = Buffer.from(JSON.stringify({ layout: randomUUID() }));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const seeded = await seedOwnerFlow(
      [
        {
          id: "intake",
          type: "form",
          settings: { form_schema: "./intake.json" },
          transitions: { success: "consumer" },
        },
        {
          id: "consumer",
          type: "ai_coding",
          session: "reviewer",
          input: {
            form_answers: [
              { form: "intake", field: "correction", as: "LAYOUT" },
            ],
          },
          action: {
            prompt: `fixture-output:${JSON.stringify({
              expectedAnswerFile: { alias: "LAYOUT", sha256 },
              terminalDelayMs: 3_000,
              text: "Exact file read",
            })}`,
          },
          transitions: { success: "done" },
        },
      ],
      { installedPath, engineMin: "3.17.0", adapter: primary },
    );
    const recipientId = randomUUID();

    await db
      .insert(platformAcpRunners)
      .values(testPlatformRunnerRow(recipientId, consumer));
    await db.insert(runSessions).values({
      id: randomUUID(),
      runId: seeded.runId,
      sessionName: "reviewer",
      runnerId: recipientId,
      capabilityAgent: consumer,
      runnerSnapshot: testRunnerSnapshot(recipientId, consumer),
    });
    const [reviewer] = await db
      .insert(users)
      .values({
        email: `${randomUUID()}@example.test`,
        accountStatus: "active",
      })
      .returning();

    await db.insert(projectMembers).values({
      projectId: seeded.projectId,
      userId: reviewer.id,
      role: "member",
    });
    const hosts = createExecutionHosts({ db });
    const host = await localHost({ db, transport: hosts.transport });
    const options = {
      db,
      runtimeRoot: supervisor.runtimeRoot,
      executionHosts: hosts,
    };

    mediaFixtureDb = db;
    let continuation:
      ReturnType<typeof startFlowContinuationWorker> | undefined;
    const runner = await import("@/lib/flows/runner");

    try {
      await runFlow(seeded.runId, options);
      const [question] = await db
        .select()
        .from(hitlRequests)
        .where(eq(hitlRequests.runId, seeded.runId));

      if (consumer === "gemini") {
        expect(question).toBeUndefined();
        const [attempt] = await db
          .select()
          .from(nodeAttempts)
          .where(eq(nodeAttempts.runId, seeded.runId));

        expect(attempt).toMatchObject({
          nodeId: "intake",
          status: "Failed",
          errorCode: "PRECONDITION",
        });

        return;
      }
      expect(question?.kind, JSON.stringify(logLines.slice(-18))).toBe("form");
      const owner = {
        runId: seeded.runId,
        requestId: question.id,
        fieldId: "correction",
        userId: reviewer.id,
      };
      const staged = await reserveStructuredAskUpload(db, owner, {
        intentKey: "layout",
        expectedDraftVersion: 0,
        name: "correction.json",
        byteSize: bytes.byteLength,
        sha256,
        declaredMediaType: "application/json",
      });

      await uploadStructuredAskMedia(
        db,
        owner,
        staged.receipt.uploadId,
        new Request("http://localhost/upload", {
          method: "PUT",
          headers: {
            "content-type": "application/octet-stream",
            "content-digest": `sha-256=:${Buffer.from(sha256, "hex").toString("base64")}:`,
          },
          body: new Uint8Array(bytes),
        }),
        hosts,
      );
      await expect
        .poll(() => readStructuredAskUpload(db, owner), { timeout: 10_000 })
        .toMatchObject({ state: "sealed", attachmentId: expect.any(String) });
      const sealed = await readStructuredAskUpload(db, owner);

      if (!("attachmentId" in sealed) || !sealed.attachmentId)
        throw new Error("Form reply was not sealed");
      const response = {
        answers: { correction: { attachmentId: sealed.attachmentId } },
      };
      const additionalNote = "Keep the original layout for mobile.";

      if (downgrade) {
        const changed = await localHost({
          db,
          force: true,
          transport: {
            ...hosts.transport,
            capabilities: async (opts) => {
              const current = await hosts.transport.capabilities(opts);

              if (!current)
                throw new Error("Expected the registered media host");

              return {
                ...current,
                structuredAskFileRunners: ["codex:gpt-5-codex"],
              };
            },
          },
        });

        expect(changed.capabilities.structuredAskFileRunners).toEqual([
          "codex:gpt-5-codex",
        ]);
      }
      // Simulate process loss between committed delivery and the in-process wake.
      const missedWake = downgrade
        ? null
        : vi.spyOn(runner, "runFlow").mockResolvedValueOnce();
      const receipt = await respondToHitl(
        {
          runId: seeded.runId,
          hitlRequestId: question.id,
          body: { response, additionalNote },
        },
        {
          kind: "user",
          userId: reviewer.id,
          label: "Test reviewer",
          preauthorizedProjectId: seeded.projectId,
        },
        options,
      );

      expect(receipt.status, await receipt.clone().text()).toBe(200);
      if (downgrade) {
        await expect
          .poll(
            async () => {
              const [attempt] = await db
                .select()
                .from(nodeAttempts)
                .where(
                  and(
                    eq(nodeAttempts.runId, seeded.runId),
                    eq(nodeAttempts.nodeId, "consumer"),
                  ),
                );

              return attempt?.status;
            },
            { timeout: 15_000 },
          )
          .toBe("Failed");
        const [failedAttempt] = await db
          .select()
          .from(nodeAttempts)
          .where(
            and(
              eq(nodeAttempts.runId, seeded.runId),
              eq(nodeAttempts.nodeId, "consumer"),
            ),
          );

        expect(failedAttempt).toMatchObject({
          nodeId: "consumer",
          status: "Failed",
          errorCode: "PRECONDITION",
        });
        await expect
          .poll(
            async () => {
              const [event] = await db
                .select({ payload: domainEvents.payload })
                .from(domainEvents)
                .where(
                  and(
                    eq(domainEvents.runId, seeded.runId),
                    eq(domainEvents.kind, "run.failed"),
                  ),
                );

              return event?.payload;
            },
            { timeout: 15_000 },
          )
          .toMatchObject({
            cause: {
              code: "PRECONDITION",
              reason: "structured_ask_version_unavailable",
              source: "graph",
            },
            reason: "PRECONDITION",
          });
        expect(
          await db
            .select({ id: executionCommands.id })
            .from(executionCommands)
            .where(
              and(
                eq(executionCommands.runId, seeded.runId),
                eq(executionCommands.kind, "session.prompt"),
              ),
            ),
        ).toEqual([]);

        return;
      }
      expect(missedWake).toHaveBeenCalledOnce();
      missedWake?.mockRestore();
      const { issueUserAccessToken } = await import("@/lib/tokens/issue");
      const { verifyToken } = await import("@/lib/tokens/verify");
      const { readHitlAnswer } =
        await import("@/lib/services/read-hitl-answer");
      const token = await issueUserAccessToken(
        {
          ownerUserId: reviewer.id,
          name: "IT-EXTH-03 delivery",
          scopes: ["hitl:read"],
        },
        db,
      );
      const actor = await verifyToken(token.secret, db);

      if (actor.ownerUserId !== reviewer.id)
        throw new Error("Wrong delivery receipt viewer");
      const status = () =>
        readHitlAnswer(
          db,
          { ...actor, ownerUserId: reviewer.id },
          seeded.projectId,
          seeded.runId,
          question.id,
        );

      expect(await status()).toMatchObject({
        delivery: "delivered",
        fileDelivery: "pending",
      });
      const { readProjectRunHumanDecisions } =
        await import("@/lib/runs/human-decisions");
      const readDecision = async () =>
        (
          await readProjectRunHumanDecisions(db, reviewer.id, {
            runId: seeded.runId,
            projectId: seeded.projectId,
          })
        ).items.find(({ id }) => id === question.id);

      expect(await readDecision()).toMatchObject({
        pendingDelivery: true,
        packageAnswerDelivery: "pending",
      });
      continuation = startFlowContinuationWorker(options);
      await expect
        .poll(
          async () => {
            const attempts = await db
              .select()
              .from(nodeAttempts)
              .where(eq(nodeAttempts.runId, seeded.runId));

            return attempts.find(({ nodeId }) => nodeId === "consumer")?.status;
          },
          { timeout: 25_000 },
        )
        .toBe("Succeeded");
      const [formAttempt] = await db
        .select()
        .from(nodeAttempts)
        .where(
          and(
            eq(nodeAttempts.runId, seeded.runId),
            eq(nodeAttempts.nodeId, "intake"),
          ),
        );

      expect(formAttempt.vars).toEqual({ ...response, additionalNote });
      const closed = await status();

      expect(closed).toMatchObject({
        delivery: "delivered",
        fileDelivery: "delivered",
        retryAllowed: false,
      });
      expect(JSON.stringify(closed)).not.toContain(sealed.attachmentId);
      expect(await readDecision()).toMatchObject({
        pendingDelivery: false,
        packageAnswerDelivery: "delivered",
      });
      await expect
        .poll(
          async () =>
            (await db.select().from(runs).where(eq(runs.id, seeded.runId)))[0]
              ?.status,
        )
        .toBe("Review");
      await db
        .update(runs)
        .set({ status: "Done" })
        .where(eq(runs.id, seeded.runId));
      const replacement = await db.transaction((tx) =>
        mintAssignment(tx, {
          runId: seeded.runId,
          hostId: host.id,
          reason: "recover",
        }),
      );

      await db
        .update(nodeAttempts)
        .set({ executionAssignmentId: replacement.id })
        .where(
          and(
            eq(nodeAttempts.runId, seeded.runId),
            eq(nodeAttempts.nodeId, "consumer"),
          ),
        );
      expect(await readDecision()).toMatchObject({
        pendingDelivery: false,
        packageAnswerDelivery: "delivered",
      });
      const { retireEligibleCommands } =
        await import("@/lib/execution-host/retirement");
      const future = new Date(Date.now() + 8 * 24 * 60 * 60_000);

      await expect
        .poll(
          async () => {
            await retireEligibleCommands({ db, hosts, now: future });
            const [prompt] = await db
              .select({
                retiredAt: executionCommands.retiredAt,
                request: executionCommands.requestCanonicalJson,
              })
              .from(executionCommands)
              .where(
                and(
                  eq(executionCommands.runId, seeded.runId),
                  eq(executionCommands.kind, "session.prompt"),
                ),
              );

            return prompt;
          },
          { timeout: 10_000 },
        )
        .toMatchObject({ retiredAt: expect.any(Date), request: null });
      expect(await readDecision()).toMatchObject({
        pendingDelivery: false,
        packageAnswerDelivery: "delivered",
      });
    } finally {
      await continuation?.stop();
      vi.restoreAllMocks();
      mediaFixtureDb = undefined;
      if (downgrade)
        await localHost({ db, transport: hosts.transport, force: true });
    }
  },
  90_000,
);

it("IT-MQ-06 resumes the exact direct Flow question with its accepted file", async () => {
  const db = database.db;
  const bytes = Buffer.from(JSON.stringify({ correction: randomUUID() }));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const seeded = await seedOwnerFlow([
    {
      id: "design",
      type: "ai_coding",
      action: {
        prompt: `fixture-output:${JSON.stringify({
          expectedAnswerFile: {
            alias: "correction.json",
            sha256,
            onResume: true,
          },
          terminalDelayMs: 3000,
          text: "Design checked",
        })}`,
      },
      transitions: { success: "done" },
    },
  ]);
  const [reviewer] = await db
    .insert(users)
    .values({
      email: `${randomUUID()}@example.test`,
      accountStatus: "active",
    })
    .returning();

  await db.insert(projectMembers).values({
    projectId: seeded.projectId,
    userId: reviewer.id,
    role: "member",
  });
  const hosts = createExecutionHosts({ db });
  const host = await localHost({ db, transport: hosts.transport });
  const options = {
    db,
    runtimeRoot: supervisor.runtimeRoot,
    executionHosts: hosts,
  };
  const driver = runFlow(seeded.runId, options);
  let driverFailure: unknown;

  void driver.catch((error: unknown) => {
    driverFailure = error;
  });
  const commands = () =>
    db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, seeded.runId),
          eq(executionCommands.kind, "session.prompt"),
        ),
      );

  await expect
    .poll(
      async () => {
        if (driverFailure) throw driverFailure;
        const [run] = await db
          .select()
          .from(runs)
          .where(eq(runs.id, seeded.runId));

        if (["Failed", "Crashed", "Abandoned"].includes(run.status))
          throw new Error(JSON.stringify(logLines.slice(-16)));

        return (await commands())[0]?.state;
      },
      { timeout: 15_000 },
    )
    .toBe("accepted");
  const [originating] = await commands();
  const [attempt] = await db
    .select()
    .from(nodeAttempts)
    .where(eq(nodeAttempts.runId, seeded.runId));
  const token = await issueFlowQuestionNodeToken({
    runId: seeded.runId,
    projectId: seeded.projectId,
    nodeAttemptId: attempt.id,
    agentId: "designer",
    promptOrdinal: 0,
    assignmentId: originating.executionAssignmentId!,
    db,
  });
  const declaration = {
    requestKey: "correction",
    question: "Can we ship the visual change?",
    schema: {
      kind: "structured_ask",
      version: 2,
      sections: [
        {
          title: "Layout",
          questions: [
            {
              id: "correction",
              type: "file",
              label: "Correction",
              required: true,
            },
          ],
        },
      ],
    },
  };

  mediaFixtureDb = db;
  const receipt = await requestFlowNodeQuestion(
    db,
    token.tokenId,
    parseScopedHumanAsk(declaration, "Invalid fixture"),
    AbortSignal.timeout(5_000),
  ).finally(() => {
    mediaFixtureDb = undefined;
  });

  await activateFlowNodeQuestionOnHostEvents(db, hosts, receipt.questionId);
  await driver;
  await expect
    .poll(
      async () =>
        (await db.select().from(runs).where(eq(runs.id, seeded.runId)))[0]
          ?.status,
    )
    .toBe("NeedsInputIdle");
  const owner = {
    runId: seeded.runId,
    requestId: receipt.questionId,
    fieldId: "correction",
    userId: reviewer.id,
  };
  const draft = await reserveStructuredAskUpload(db, owner, {
    intentKey: "layout",
    expectedDraftVersion: 0,
    name: "correction.json",
    byteSize: bytes.byteLength,
    sha256,
    declaredMediaType: "application/json",
  });

  await uploadStructuredAskMedia(
    db,
    owner,
    draft.receipt.uploadId,
    new Request("http://localhost/upload", {
      method: "PUT",
      headers: {
        "content-type": "application/octet-stream",
        "content-digest": `sha-256=:${Buffer.from(sha256, "hex").toString("base64")}:`,
      },
      body: new Uint8Array(bytes),
    }),
    hosts,
  );
  await expect
    .poll(() => readStructuredAskUpload(db, owner), { timeout: 10_000 })
    .toMatchObject({ state: "sealed", attachmentId: expect.any(String) });
  const sealed = await readStructuredAskUpload(db, owner);

  if (!("attachmentId" in sealed) || !sealed.attachmentId)
    throw new Error("Flow file was not sealed");
  const answer = {
    answers: { correction: { attachmentId: sealed.attachmentId } },
  };

  await expect(
    answerFlowNodeQuestion(
      db,
      seeded.runId,
      receipt.questionId,
      reviewer.id,
      answer,
    ),
  ).resolves.toMatchObject({ status: 202, receipt: { state: "accepted" } });
  await stopRuntimeEventConsumers();
  const previousHost = supervisor;

  supervisor = await previousHost.restart({ port: previousHost.port });
  resetRegistrarStateForTests();
  resetResolverForTests();
  await localHost({ db, transport: hosts.transport, force: true });
  const continuation = startFlowContinuationWorker(options);

  try {
    await expect(
      promoteNextPending({
        db,
        runFlow: (runId) => runFlow(runId, options),
        resumeRun: (runId) => runFlow(runId, options),
      }),
    ).resolves.toMatchObject({ promotedRunId: seeded.runId });
    await expect
      .poll(
        async () =>
          (
            await db
              .select()
              .from(nodeAttempts)
              .where(eq(nodeAttempts.id, attempt.id))
          )[0]?.status,
        { timeout: 35_000 },
      )
      .toBe("Succeeded");
    const delivered = await commands();

    expect(delivered).toHaveLength(2);
    const resumed = delivered.find(({ id }) => id !== originating.id);

    expect(resumed).toMatchObject({
      ownerRef: { nodeAttemptId: attempt.id, promptOrdinal: 1 },
      assignmentEpoch: originating.assignmentEpoch + 1,
      state: "succeeded",
    });
    expect(
      await answerFlowNodeQuestion(
        db,
        seeded.runId,
        receipt.questionId,
        reviewer.id,
        answer,
      ),
    ).toMatchObject({ status: 200, receipt: { state: "delivered" } });
  } finally {
    await continuation.stop();
  }
}, 90_000);

function startDriver(runId: string) {
  return startFixtureProcess("flow-prompt-owner-process.ts", runId);
}

async function resumeOwnedPrompt(command: ExecutionCommand): Promise<void> {
  if (!command.targetSessionId || !command.ownerRef)
    throw new Error("owned prompt has no session reference");
  const [incarnation] = await database.db
    .select()
    .from(runSessionIncarnations)
    .where(eq(runSessionIncarnations.id, command.ownerRef.incarnationId));

  if (!incarnation.acpSessionId)
    throw new Error("owned prompt has no ACP session handle");
  await runResumedSession({
    db: database.db,
    executionHosts: createExecutionHosts({ db: database.db as unknown as Db }),
    runId: command.runId,
    assignmentId: command.executionAssignmentId,
    supervisorSessionId: command.targetSessionId,
    acpSessionId: incarnation.acpSessionId,
    stepId: "work",
  });
}

function startFixtureProcess(
  script: PromptDriverScript,
  targetId: string,
  additionalArgs: readonly string[] = [],
): PromptDriver {
  return forkPromptDriver(
    script,
    [targetId, supervisor.runtimeRoot, ...additionalArgs],
    database.databaseUrl,
  );
}

async function killBeforeSecondWorkAttempt(runId: string): Promise<void> {
  await killAtNodeAttemptWrite(
    `NEW.run_id = '${runId}' AND NEW.node_id = 'work' AND NEW.attempt = 2`,
    () => startDriver(runId),
  );
}

async function killAtNodeAttemptWrite(
  predicate: string,
  launch: () => ReturnType<typeof startDriver>,
): Promise<void> {
  await killAtDatabaseWrite({
    table: "node_attempts",
    event: "INSERT OR UPDATE",
    predicate,
    launch,
  });
}

async function killAtDatabaseWrite(input: {
  table: "node_attempts" | "hitl_requests" | "execution_commands";
  event: "INSERT OR UPDATE" | "INSERT" | "UPDATE";
  predicate: string;
  launch: () => ReturnType<typeof startDriver>;
}): Promise<void> {
  const trigger = `attempt_pause_${randomUUID().replaceAll("-", "")}`;
  const lockKey = Math.floor(Math.random() * 2_000_000_000) + 1;
  const lock = await database.pool.connect();
  let driver: ReturnType<typeof startDriver> | undefined;

  try {
    await lock.query("SELECT pg_advisory_lock(260908, $1)", [lockKey]);
    await database.pool.query(
      `CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF ${input.predicate} THEN PERFORM pg_advisory_xact_lock(260908, ${lockKey}); END IF; RETURN NEW; END $$`,
    );
    await database.pool.query(
      `CREATE TRIGGER ${trigger} BEFORE ${input.event} ON ${input.table} FOR EACH ROW EXECUTE FUNCTION ${trigger}()`,
    );
    driver = input.launch();
    await expect
      .poll(
        async () => {
          if (driver?.child.exitCode !== null)
            throw new Error(driver?.output());
          const waiting = await database.pool.query(
            "SELECT count(*)::int AS count FROM pg_locks WHERE locktype = 'advisory' AND classid = 260908 AND objid = $1 AND NOT granted",
            [lockKey],
          );

          return waiting.rows[0].count as number;
        },
        { timeout: 30_000, interval: 25 },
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
    await database.pool.query(
      `DROP TRIGGER IF EXISTS ${trigger} ON ${input.table}`,
    );
    await database.pool.query(`DROP FUNCTION IF EXISTS ${trigger}()`);
  }
}

describe("Flow prompt owners through the production graph driver", () => {
  it("resumes a launch rolled back by 57014 before its first attempt without claiming a fresh launch", async () => {
    const seed = () =>
      seedOwnerFlow([
        {
          id: "work",
          type: "ai_coding",
          action: {
            prompt: 'fixture-output:{"bytes":0,"text":"first attempt"}',
          },
          transitions: { success: "done" },
        },
      ]);
    // The worker scans by ascending ID. A broad selector would take the fresh Run first.
    const [freshId, runId] = [
      (await seed()).runId,
      (await seed()).runId,
    ].sort();
    const db = database.db as unknown as Db;
    const executionHosts = createExecutionHosts({ db });
    const options = { db, executionHosts, runtimeRoot: supervisor.runtimeRoot };
    const fault = `entry_cancel_${randomUUID().replaceAll("-", "")}`;
    const observe = async (id: string) => {
      const result = await database.pool.query<{
        status: string;
        token: string | null;
        available: boolean;
        attempts: number;
        creates: number;
        prompts: number;
      }>(
        `SELECT status, flow_driver_token AS token,
                flow_driver_token IS NULL OR flow_driver_lease_expires_at <= clock_timestamp() AS available,
                (SELECT count(*)::int FROM node_attempts WHERE run_id=$1) AS attempts,
                (SELECT count(*)::int FROM execution_commands WHERE run_id=$1 AND kind='session.create') AS creates,
                (SELECT count(*)::int FROM execution_commands WHERE run_id=$1 AND kind='session.prompt') AS prompts
           FROM runs WHERE id=$1`,
        [id],
      );

      return result.rows[0];
    };

    await executionHosts.forRun(freshId, { reason: "launch" });
    await executionHosts.forRun(runId, { reason: "launch" });
    // Sequence advancement survives rollback, so only the first INSERT is cancelled.
    await database.pool.query(`CREATE SEQUENCE ${fault}_seq;
      CREATE FUNCTION ${fault}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.run_id = '${runId}' AND nextval('${fault}_seq') = 1 THEN
          RAISE EXCEPTION 'cancel first attempt admission' USING ERRCODE='57014';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER ${fault} BEFORE INSERT ON node_attempts FOR EACH ROW EXECUTE FUNCTION ${fault}()`);
    try {
      await runFlow(runId, options);
      const fired = await database.pool.query<{ is_called: boolean }>(
        `SELECT is_called FROM ${fault}_seq`,
      );

      expect(fired.rows[0].is_called).toBe(true);
      const empty = { status: "Running", attempts: 0, creates: 0, prompts: 0 };

      expect(await observe(runId)).toMatchObject({
        ...empty,
        token: expect.any(String),
        available: true,
      });
      expect(await observe(freshId)).toMatchObject({ ...empty, token: null });

      vi.stubEnv("MAISTER_PROJECTION_CONCURRENCY", "1");
      const continuation = startFlowContinuationWorker(options);

      try {
        await expect
          .poll(() => observe(runId), { timeout: 15_000 })
          .toMatchObject({
            status: "Review",
            attempts: 1,
            creates: 1,
            prompts: 1,
          });
      } finally {
        await continuation.stop();
      }
      expect(await observe(freshId)).toMatchObject({ ...empty, token: null });
    } finally {
      vi.unstubAllEnvs();
      await database.pool.query(`DROP TRIGGER ${fault} ON node_attempts;
        DROP FUNCTION ${fault}(); DROP SEQUENCE ${fault}_seq`);
      await database.pool.query(
        "UPDATE runs SET status='Failed' WHERE id IN ($1,$2) AND status='Running'",
        [freshId, runId],
      );
    }
  }, 45_000);

  it.each(["projections", "owned-command"] as const)(
    "keeps request-bearing %s failures out of diagnostics",
    async (failureAt) => {
      const request = "private-flow-prompt-persistence-sentinel";
      const seeded = await seedOwnerFlow(
        [
          {
            id: "work",
            type: "ai_coding",
            action: {
              prompt: 'fixture-output:{"bytes":0,"text":"work completed"}',
            },
            transitions: { success: "done" },
          },
        ],
        { scheduledRequest: request },
      );
      const trigger = `request_privacy_${randomUUID().replaceAll("-", "")}`;
      const targets =
        failureAt === "projections"
          ? [
              { table: "run_messages", event: "INSERT" },
              { table: "node_attempts", event: "UPDATE" },
            ]
          : [{ table: "execution_commands", event: "INSERT" }];

      await database.pool
        .query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF to_jsonb(NEW)->>'run_id' = '${seeded.runId}' AND to_jsonb(NEW)::text LIKE '%${request}%' THEN
          RAISE EXCEPTION 'private-flow-prompt-persistence-sentinel' USING ERRCODE='23514', CONSTRAINT='test_prompt_privacy';
        END IF;
        RETURN NEW;
      END $$`);
      for (const target of targets)
        await database.pool.query(
          `CREATE TRIGGER ${trigger} BEFORE ${target.event} ON ${target.table} FOR EACH ROW EXECUTE FUNCTION ${trigger}()`,
        );
      logLines.length = 0;
      try {
        await runFlow(seeded.runId, {
          db: database.db,
          runtimeRoot: supervisor.runtimeRoot,
          executionHosts: createExecutionHosts({
            db: database.db as unknown as Db,
          }),
        });
        const [run] = await database.db
          .select()
          .from(runs)
          .where(eq(runs.id, seeded.runId));

        expect(run.status).toBe(
          failureAt === "projections" ? "Review" : "Crashed",
        );
        if (failureAt === "projections") {
          expect(logLines.map((line) => line.message)).toEqual(
            expect.arrayContaining([
              "[prompt-record] dispatched prompt was not recorded",
              "[runner-agent] resolved_prompt persist failed",
            ]),
          );
        }
        expect(JSON.stringify(logLines)).not.toContain(request);
        expect(JSON.stringify(logLines)).toContain("23514");
      } finally {
        for (const target of targets)
          await database.pool.query(
            `DROP TRIGGER ${trigger} ON ${target.table}`,
          );
        await database.pool.query(`DROP FUNCTION ${trigger}()`);
      }
    },
    60_000,
  );

  it("delivers the scheduled request to a primary action and its AI gate", async () => {
    const request = "scheduled-gate-sentinel: Проверить {{ literal }} 😀";
    const gatePrompt = `fixture-output:${JSON.stringify({ bytes: 0, text: JSON.stringify({ verdict: "pass", confidence: 0.95, reasons: ["checked"] }) })}`;
    const seeded = await seedOwnerFlow(
      [
        {
          id: "work",
          type: "ai_coding",
          action: {
            prompt: 'fixture-output:{"bytes":0,"text":"work completed"}',
          },
          pre_finish: {
            gates: [
              {
                id: "review",
                kind: "ai_judgment",
                mode: "blocking",
                prompt: gatePrompt,
              },
            ],
          },
          transitions: { success: "done" },
        },
      ],
      { scheduledRequest: request },
    );

    await runFlow(seeded.runId, {
      db: database.db,
      runtimeRoot: supervisor.runtimeRoot,
      executionHosts: createExecutionHosts({
        db: database.db as unknown as Db,
      }),
    });
    const prompts = await database.db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, seeded.runId),
          eq(executionCommands.kind, "session.prompt"),
        ),
      );

    expect(prompts).toHaveLength(2);
    for (const command of prompts) {
      expect(command.requestCanonicalJson).toContain("scheduled-gate-sentinel");
      expect(
        command.requestCanonicalJson?.split(
          "## Current request (scheduled invocation)",
        ),
      ).toHaveLength(2);
    }
    expect(
      (
        await database.db.select().from(runs).where(eq(runs.id, seeded.runId))
      )[0].status,
    ).toBe("Review");
  }, 60_000);

  it("reconcile and resume preserve an acknowledged prompt owned by a live driver", async () => {
    const seeded = await seedOwnerFlow(
      [
        {
          id: "work",
          type: "ai_coding",
          action: {
            prompt:
              'fixture-output:{"bytes":0,"text":"original action","terminalDelayMs":5000}',
          },
          transitions: { success: "done" },
        },
      ],
      { scheduledRequest: "scheduled-recovery-sentinel: Original request 😀" },
    );
    const driver = startDriver(seeded.runId);
    const hosts = createExecutionHosts({ db: database.db as unknown as Db });
    const reattachments: Promise<void>[] = [];

    try {
      await expect
        .poll(
          async () => {
            if (driver.child.exitCode !== null)
              throw new Error(driver.output());
            const [command] = await database.db
              .select()
              .from(executionCommands)
              .where(
                and(
                  eq(executionCommands.runId, seeded.runId),
                  eq(executionCommands.kind, "session.prompt"),
                  eq(executionCommands.state, "accepted"),
                  eq(executionCommands.transportState, "acknowledged"),
                ),
              );

            return command !== undefined;
          },
          { timeout: 30_000, interval: 25 },
        )
        .toBe(true);
      const [original] = await database.db
        .select()
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, seeded.runId),
            eq(executionCommands.kind, "session.prompt"),
          ),
        );
      const [before] = await database.db
        .select()
        .from(runs)
        .where(eq(runs.id, seeded.runId));

      expect(original.requestCanonicalJson).toContain(
        "scheduled-recovery-sentinel",
      );
      expect(before.flowDriverToken).not.toBeNull();
      const summary = await runReconcileSweep({
        db: database.db,
        executionHosts: hosts,
        runFlow: (runId) => {
          const drive = runFlow(runId, {
            db: database.db,
            executionHosts: hosts,
            runtimeRoot: supervisor.runtimeRoot,
          });

          reattachments.push(drive);

          return drive;
        },
      });

      await expect.poll(() => reattachments.length).toBe(1);
      await Promise.all(reattachments);
      expect(summary.reattached).toBe(1);
      await resumeOwnedPrompt(original);
      const commands = await database.db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.runId, seeded.runId));
      const [during] = await database.db
        .select()
        .from(runs)
        .where(eq(runs.id, seeded.runId));

      expect(during).toMatchObject({
        status: "Running",
        flowDriverToken: before.flowDriverToken,
        executionAssignmentId: before.executionAssignmentId,
      });
      const inFlight = commands.filter(
        (command) => command.kind === "session.prompt",
      );

      expect(inFlight).toHaveLength(1);
      expect(inFlight[0]).toMatchObject({
        id: original.id,
        ownerRef: original.ownerRef,
        logicalOperationKey: original.logicalOperationKey,
        requestCanonicalJson: original.requestCanonicalJson,
        state: "accepted",
        lastError: null,
      });
      expect(
        commands.filter((command) => command.kind === "session.delete"),
      ).toHaveLength(0);
      const sessions = await (
        await hosts.executionFor(seeded.runId)
      ).admin.listSessions();

      expect(
        sessions.find(
          (session) => session.sessionId === original.targetSessionId,
        ),
      ).toMatchObject({ status: "live" });
      await expect
        .poll(() => driver.child.exitCode, { timeout: 20_000 })
        .toBe(0);
      const [finished] = await database.db
        .select()
        .from(runs)
        .where(eq(runs.id, seeded.runId));
      const [attempt] = await database.db
        .select()
        .from(nodeAttempts)
        .where(eq(nodeAttempts.runId, seeded.runId));
      const prompts = await database.db
        .select()
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, seeded.runId),
            eq(executionCommands.kind, "session.prompt"),
          ),
        );

      expect(finished.status).toBe("Review");
      expect(attempt).toMatchObject({
        status: "Succeeded",
        stdout: "original action",
      });
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toMatchObject({
        id: original.id,
        ownerRef: original.ownerRef,
        logicalOperationKey: original.logicalOperationKey,
        requestCanonicalJson: original.requestCanonicalJson,
        state: "succeeded",
        applicationState: "applied",
      });
    } finally {
      if (driver.child.exitCode === null && driver.child.signalCode === null)
        driver.child.kill("SIGKILL");
      await driver.exited;
      await Promise.all(reattachments);
    }
  }, 60_000);

  it.each(["node", "ai_judgment", "skill_check"] as const)(
    "owner-flow-admission: %s rolls back an INSERT blocked past the driver lease",
    async (origin) => {
      const seeded =
        origin === "node"
          ? await seedOwnerFlow([
              {
                id: "work",
                type: "ai_coding",
                action: {
                  prompt:
                    'fixture-output:{"bytes":0,"text":"must not dispatch"}',
                },
                transitions: { success: "done" },
              },
            ])
          : await seedGate(origin);
      const trigger = `admission_expiry_${randomUUID().replaceAll("-", "")}`;
      const lockKey = Math.floor(Math.random() * 2_000_000_000) + 1;
      let driver: ReturnType<typeof startDriver> | undefined;
      let continuation:
        ReturnType<typeof startFlowContinuationWorker> | undefined;

      await database.pool.query(
        `CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.run_id = '${seeded.runId}' AND NEW.kind = 'session.prompt' THEN PERFORM pg_advisory_xact_lock(260910, ${lockKey}); PERFORM pg_sleep(greatest(0, extract(epoch from flow_driver_lease_expires_at - clock_timestamp())) + 0.15) FROM runs WHERE id = NEW.run_id; END IF; RETURN NEW; END $$`,
      );
      await database.pool.query(
        `CREATE TRIGGER ${trigger} BEFORE INSERT ON execution_commands FOR EACH ROW EXECUTE FUNCTION ${trigger}()`,
      );
      try {
        driver = startDriver(seeded.runId);
        await expect
          .poll(
            async () => {
              if (driver?.child.exitCode !== null)
                throw new Error(driver?.output());
              const blocked = await database.pool.query(
                "SELECT count(*)::int AS count FROM pg_locks WHERE locktype = 'advisory' AND classid = 260910 AND objid = $1 AND granted",
                [lockKey],
              );

              return blocked.rows[0].count as number;
            },
            { timeout: 30_000, interval: 25 },
          )
          .toBe(1);
        // Suspend renewal without killing the owner. PostgreSQL finishes the
        // blocked INSERT after the real lease expires, before JS can commit.
        driver.child.kill("SIGSTOP");
        await database.pool.query(
          "SELECT pg_sleep(greatest(0, extract(epoch from flow_driver_lease_expires_at - clock_timestamp())) + 0.25) FROM runs WHERE id = $1",
          [seeded.runId],
        );
        driver.child.kill("SIGCONT");
        await expect
          .poll(() => driver?.child.exitCode, { timeout: 20_000 })
          .toBe(0);
        const commands = await database.db
          .select()
          .from(executionCommands)
          .where(
            and(
              eq(executionCommands.runId, seeded.runId),
              eq(executionCommands.kind, "session.prompt"),
            ),
          );

        expect(commands).toHaveLength(0);
        const [run] = await database.db
          .select()
          .from(runs)
          .where(eq(runs.id, seeded.runId));
        const attempts = await database.db
          .select()
          .from(nodeAttempts)
          .where(eq(nodeAttempts.runId, seeded.runId));

        expect(run).toMatchObject({ status: "Running", currentStepId: "work" });
        expect(attempts).toHaveLength(1);
        expect(attempts[0]).toMatchObject({
          status: "Running",
          actionPromptOrdinal: 0,
          finishContinuation: null,
        });
        if (origin === "node") {
          expect(attempts[0].actionCompletion).toBeNull();
        } else {
          const evaluations = await database.db
            .select()
            .from(gateResults)
            .where(eq(gateResults.runId, seeded.runId));

          expect(evaluations).toHaveLength(1);
          expect(evaluations[0].status).toBe("running");
          expect(
            await readFile(
              `${seeded.worktreePath}/gate-parent-count.txt`,
              "utf8",
            ),
          ).toBe("work\n");
        }
        await database.pool.query(
          `DROP TRIGGER ${trigger} ON execution_commands`,
        );
        continuation = startFlowContinuationWorker({
          db: database.db as unknown as Db,
          runtimeRoot: supervisor.runtimeRoot,
        });
        await expect
          .poll(
            async () => {
              const [resumed] = await database.db
                .select({ status: runs.status })
                .from(runs)
                .where(eq(runs.id, seeded.runId));

              return resumed.status;
            },
            { timeout: 45_000 },
          )
          .toBe("Review");
        const accepted = await database.db
          .select()
          .from(executionCommands)
          .where(
            and(
              eq(executionCommands.runId, seeded.runId),
              eq(executionCommands.kind, "session.prompt"),
            ),
          );

        expect(accepted).toHaveLength(1);
        expect(accepted[0]).toMatchObject({
          state: "succeeded",
          applicationState: "applied",
        });
      } finally {
        await continuation?.stop();
        driver?.child.kill("SIGCONT");
        driver?.child.kill("SIGKILL");
        await driver?.exited;
        await database.pool.query(
          `DROP TRIGGER IF EXISTS ${trigger} ON execution_commands`,
        );
        await database.pool.query(`DROP FUNCTION ${trigger}()`);
      }
    },
    130_000,
  );
  it.each(["node", "gate"] as const)(
    "owner-flow-cli: %s loses its assignment and kills its entire process group without closing domain state",
    async (origin) => {
      const command = `trap '' TERM; (trap '' TERM; sleep 300) >/dev/null 2>&1 & printf '%s %s\n' "$$" "$!" > driver-cli-pids.txt; wait`;
      const seeded = await seedOwnerFlow([
        {
          id: "work",
          type: "cli",
          action: { command: origin === "node" ? command : "true" },
          ...(origin === "gate"
            ? {
                pre_finish: {
                  gates: [
                    {
                      id: "check",
                      kind: "command_check" as const,
                      mode: "blocking" as const,
                      command,
                    },
                  ],
                },
              }
            : {}),
          transitions: { success: "after" },
        },
        {
          id: "after",
          type: "ai_coding",
          action: {
            prompt: 'fixture-output:{"bytes":0,"text":"must not run"}',
          },
          transitions: { success: "done" },
        },
      ]);
      const driver = startDriver(seeded.runId);
      let pids: number[] = [];

      try {
        await expect
          .poll(
            async () => {
              try {
                pids = (
                  await readFile(
                    `${seeded.worktreePath}/driver-cli-pids.txt`,
                    "utf8",
                  )
                )
                  .trim()
                  .split(" ")
                  .map(Number);

                return pids.length;
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT")
                  return 0;
                throw error;
              }
            },
            { timeout: 30_000 },
          )
          .toBe(2);
        expect(pids.every((pid) => Number.isInteger(pid) && pid > 0)).toBe(
          true,
        );
        const [before] = await database.db
          .select()
          .from(nodeAttempts)
          .where(eq(nodeAttempts.runId, seeded.runId));
        const [runBefore] = await database.db
          .select()
          .from(runs)
          .where(eq(runs.id, seeded.runId));

        expect(runBefore.flowDriverToken).not.toBeNull();
        const [assignment] = await database.db
          .select()
          .from(executionAssignments)
          .where(eq(executionAssignments.id, runBefore.executionAssignmentId!));
        const successor = await database.db.transaction((tx) =>
          mintAssignment(tx as unknown as Db, {
            runId: seeded.runId,
            hostId: assignment.executionHostId,
            reason: "recover",
          }),
        );

        await expect
          .poll(() => driver.child.exitCode, { timeout: 20_000 })
          .toBe(0);
        await expect
          .poll(
            () =>
              pids.every((pid) => {
                try {
                  process.kill(pid, 0);

                  return false;
                } catch (error) {
                  if ((error as NodeJS.ErrnoException).code === "ESRCH")
                    return true;
                  throw error;
                }
              }),
            { timeout: 3_000 },
          )
          .toBe(true);
        const [after] = await database.db
          .select()
          .from(nodeAttempts)
          .where(eq(nodeAttempts.id, before.id));
        const [runAfter] = await database.db
          .select()
          .from(runs)
          .where(eq(runs.id, seeded.runId));

        expect(after).toMatchObject({
          status: before.status,
          endedAt: before.endedAt,
          finishContinuation: before.finishContinuation,
          executionAssignmentId: before.executionAssignmentId,
        });
        expect(runAfter).toMatchObject({
          status: "Running",
          executionAssignmentId: successor.id,
        });
        if (origin === "gate") {
          const gates = await database.db
            .select()
            .from(gateResults)
            .where(eq(gateResults.runId, seeded.runId));

          expect(gates).toHaveLength(1);
          expect(gates[0].status).toBe("running");
        }
      } finally {
        if (pids[0]) {
          try {
            process.kill(-pids[0], "SIGKILL");
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          }
        }
        if (driver.child.exitCode === null && driver.child.signalCode === null)
          driver.child.kill("SIGKILL");
        await driver.exited;
        await database.db
          .update(runs)
          .set({ status: "Failed" })
          .where(eq(runs.id, seeded.runId));
      }
    },
    65_000,
  );

  it.each(["finish", "next_visit"] as const)(
    "owner-flow-ceiling: recovers visit 500 before %s without admitting visit 501",
    async (outcome) => {
      const seeded = await seedOwnerFlow([
        {
          id: "work",
          type: "ai_coding",
          action: { prompt: 'fixture-output:{"bytes":0,"text":"last visit"}' },
          transitions: { success: outcome === "finish" ? "done" : "after" },
        },
        ...(outcome === "next_visit"
          ? [
              {
                id: "after",
                type: "cli" as const,
                action: { command: "touch forbidden-visit.txt" },
                transitions: { success: "done" },
              },
            ]
          : []),
      ]);

      await killAtDatabaseWrite({
        table: "execution_commands",
        event: "UPDATE",
        predicate: `NEW.run_id = '${seeded.runId}' AND NEW.kind = 'session.create' AND NEW.state = 'succeeded'`,
        launch: () => startDriver(seeded.runId),
      });
      // Reconstruct the preceding 499 visits after death, so the fresh driver
      // still starts with its ordinary empty-ledger admission contract.
      await database.db
        .update(nodeAttempts)
        .set({ attempt: 500 })
        .where(eq(nodeAttempts.runId, seeded.runId));
      const historyStart = Date.now() - 600_000;

      await database.db.insert(nodeAttempts).values(
        Array.from({ length: 499 }, (_, index) => ({
          id: randomUUID(),
          runId: seeded.runId,
          nodeId: "work",
          nodeType: "ai_coding" as const,
          attempt: index + 1,
          status: "Succeeded" as const,
          startedAt: new Date(historyStart + index),
          endedAt: new Date(historyStart + index),
        })),
      );
      const [original] = await database.db
        .select()
        .from(nodeAttempts)
        .where(
          and(
            eq(nodeAttempts.runId, seeded.runId),
            eq(nodeAttempts.attempt, 500),
          ),
        );

      expect(original.status).toBe("Running");
      const continuation = startFlowContinuationWorker({
        db: database.db as unknown as Db,
        runtimeRoot: supervisor.runtimeRoot,
      });

      try {
        await expect
          .poll(
            async () => {
              const [run] = await database.db
                .select()
                .from(runs)
                .where(eq(runs.id, seeded.runId));

              return run.status;
            },
            { timeout: 60_000 },
          )
          .not.toBe("Running");
        const [run] = await database.db
          .select()
          .from(runs)
          .where(eq(runs.id, seeded.runId));
        const attempts = await database.db
          .select()
          .from(nodeAttempts)
          .where(eq(nodeAttempts.runId, seeded.runId));
        const commands = await database.db
          .select()
          .from(executionCommands)
          .where(eq(executionCommands.runId, seeded.runId));

        expect(attempts).toHaveLength(500);
        expect(
          attempts.find((attempt) => attempt.id === original.id),
        ).toMatchObject({
          status: "Succeeded",
          actionPromptOrdinal: 0,
          finishContinuation: {
            targetNodeId: outcome === "finish" ? null : "after",
          },
        });
        expect(run.status).toBe(outcome === "finish" ? "Review" : "Failed");
        expect(
          commands.filter((command) => command.kind === "session.create"),
        ).toHaveLength(1);
        const prompts = commands.filter(
          (command) => command.kind === "session.prompt",
        );

        expect(prompts).toHaveLength(1);
        expect(prompts[0].completionAppliedAt).not.toBeNull();
        await expect(
          readFile(`${seeded.worktreePath}/forbidden-visit.txt`),
        ).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        await continuation.stop();
      }
    },
    100_000,
  );

  it.each(["resume", "workspace"] as const)(
    "owner-flow-create: definitive %s refusal persists one replacement",
    async (refusal) => {
      const seeded = await seedOwnerFlow([
        {
          id: "work",
          type: "ai_coding",
          action: {
            prompt: 'fixture-output:{"bytes":0,"text":"fresh session"}',
          },
          transitions: { success: "done" },
        },
      ]);

      await killAtDatabaseWrite({
        table: "execution_commands",
        event: "UPDATE",
        predicate: `NEW.run_id = '${seeded.runId}' AND NEW.kind = 'session.create' AND NEW.attempts = 1`,
        launch: () => startDriver(seeded.runId),
      });
      const db = database.db as unknown as Db;
      const [attempt] = await db
        .select()
        .from(nodeAttempts)
        .where(eq(nodeAttempts.runId, seeded.runId));
      const client = await createExecutionHosts({ db }).forAssignment({
        id: attempt.executionAssignmentId!,
      });
      const [unissued] = await db
        .select()
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, seeded.runId),
            eq(executionCommands.kind, "session.create"),
          ),
        );
      const request = readCreateIntent(unissued, client.host.hostKey);

      // Keep the original unsent generation as evidence; this fixture admits a
      // separate turn to exercise the real adapter's definitive resume refusal.
      await db
        .update(nodeAttempts)
        .set({ actionPromptOrdinal: 1 })
        .where(eq(nodeAttempts.id, attempt.id));
      const owner = {
        variant: "node",
        nodeAttemptId: attempt.id,
        promptOrdinal: 1,
      } as const;

      if (refusal === "workspace")
        await client.releaseWorkspace(
          request.envelope.payload.executionWorkspaceId,
        );
      let prepared = 0;
      const result = await client.createOwnedSession(owner, async () => {
        prepared += 1;

        return {
          ...request.envelope.payload,
          ...(refusal === "resume"
            ? { resumeSessionId: "fixture-missing-session" }
            : {}),
        };
      });

      try {
        expect(result.sessionFallback).toBe(refusal === "resume");
        expect(prepared).toBe(1);
        const replay = await client.createOwnedSession(owner, async () => {
          throw new Error("replay must not rebuild the create request");
        });

        expect(replay).toEqual(result);
        const creates = await db
          .select()
          .from(executionCommands)
          .where(
            and(
              eq(executionCommands.runId, seeded.runId),
              eq(executionCommands.kind, "session.create"),
            ),
          );

        expect(creates).toHaveLength(3);
        expect(
          creates.find((command) => command.id === unissued.id)?.state,
        ).toBe(unissued.state);
        const failed = creates.find((command) => command.state === "failed")!;
        const succeeded = creates.find(
          (command) => command.state === "succeeded",
        )!;

        expect(failed.lastError?.code).toBe(
          refusal === "resume" ? "CHECKPOINT" : "PRECONDITION",
        );
        expect(succeeded.createIntent).toMatchObject({
          generation: 1,
          supersedesCommandId: failed.id,
          sessionFallback: refusal === "resume",
        });
        expect(
          readCreateIntent(succeeded, client.host.hostKey).envelope.payload
            .resumeSessionId,
        ).toBeUndefined();
      } finally {
        await client.deleteSession(result.sessionId);
        await db
          .update(runs)
          .set({ status: "Failed" })
          .where(eq(runs.id, seeded.runId));
      }
    },
    50_000,
  );

  it.each([
    ["node", "before_admission"],
    ["node", "before_effect"],
    ["node", "before_ack"],
    ["gate", "before_effect"],
    ["gate", "before_ack"],
    ["gate", "before_admission"],
  ] as const)(
    "owner-flow-create: %s %s recovers the original create before prompt admission",
    async (origin, window) => {
      const seeded =
        origin === "gate"
          ? await seedGate("ai_judgment")
          : await seedOwnerFlow([
              {
                id: "work",
                type: "ai_coding",
                action: {
                  prompt: 'fixture-output:{"bytes":0,"text":"original action"}',
                },
                transitions: { success: "done" },
              },
            ]);

      await killAtDatabaseWrite({
        table: "execution_commands",
        event: window === "before_admission" ? "INSERT" : "UPDATE",
        predicate: `NEW.run_id = '${seeded.runId}' AND NEW.kind = 'session.create' AND ${window === "before_admission" ? "TRUE" : window === "before_effect" ? "NEW.attempts = 1" : "NEW.state = 'succeeded'"}`,
        launch: () => startDriver(seeded.runId),
      });
      const [original] = await database.db
        .select()
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, seeded.runId),
            eq(executionCommands.kind, "session.create"),
          ),
        );

      if (window === "before_admission") expect(original).toBeUndefined();
      else expect(original).toBeDefined();
      if (window === "before_effect") {
        expect(original).toMatchObject({
          state: "delivering",
          transportState: "dispatching",
          attempts: 1,
        });
        const recovered = await recoverExecutionCommands({
          db: database.db as unknown as Db,
          graceMs: 0,
        });

        expect(recovered.errors).toEqual([]);
        const [retained] = await database.db
          .select()
          .from(executionCommands)
          .where(eq(executionCommands.id, original.id));

        expect(retained).toMatchObject({
          id: original.id,
          state: original.state,
          transportState: original.transportState,
          deliveringSince: original.deliveringSince,
          attempts: original.attempts,
          createdAt: original.createdAt,
          createIntent: original.createIntent,
        });
        // SIGKILL leaves a live delivery claim. Model expiry of that claim
        // independently of the real Flow driver lease and continuation worker.
        await database.db
          .update(executionCommands)
          .set({
            deliveringSince: new Date(
              Date.now() - COMMAND_POLICY["session.create"].timeoutMs,
            ),
          })
          .where(eq(executionCommands.id, original.id));
      }
      const continuation = startFlowContinuationWorker({
        db: database.db as unknown as Db,
        runtimeRoot: supervisor.runtimeRoot,
      });

      try {
        await expect
          .poll(
            async () => {
              const [run] = await database.db
                .select()
                .from(runs)
                .where(eq(runs.id, seeded.runId));

              return run.status;
            },
            { timeout: 60_000 },
          )
          .toBe("Review");
        const commands = await database.db
          .select()
          .from(executionCommands)
          .where(eq(executionCommands.runId, seeded.runId));
        const creates = commands.filter(
          (command) => command.kind === "session.create",
        );

        expect(creates).toHaveLength(1);
        expect(creates[0].state).toBe("succeeded");
        if (window === "before_effect") expect(creates[0].attempts).toBe(2);
        if (original)
          expect(creates[0]).toMatchObject({
            id: original.id,
            createdAt: original.createdAt,
          });
        const prompts = commands.filter(
          (command) => command.kind === "session.prompt",
        );

        expect(prompts).toHaveLength(1);
        expect(prompts[0].targetSessionId).toBe(creates[0].result?.sessionId);
        expect(prompts[0].completionAppliedAt).not.toBeNull();
        const attempts = await database.db
          .select()
          .from(nodeAttempts)
          .where(eq(nodeAttempts.runId, seeded.runId));

        expect(attempts).toHaveLength(1);
        expect(attempts[0]).toMatchObject({
          status: "Succeeded",
          actionPromptOrdinal: 0,
        });
        if (origin === "gate") {
          const gates = await database.db
            .select()
            .from(gateResults)
            .where(eq(gateResults.runId, seeded.runId));

          expect(gates).toHaveLength(1);
          expect(gates[0].status).toBe("passed");
          expect(
            await readFile(
              `${seeded.worktreePath}/gate-parent-count.txt`,
              "utf8",
            ),
          ).toBe("work\n");
        }
      } finally {
        await continuation.stop();
      }
    },
    100_000,
  );

  it.each(["node", "gate"] as const)(
    "owner-flow-create: %s rejects late create evidence after its owner generation changes",
    async (origin) => {
      const seeded =
        origin === "gate"
          ? await seedGate("ai_judgment")
          : await seedOwnerFlow([
              {
                id: "work",
                type: "ai_coding",
                action: {
                  prompt: 'fixture-output:{"bytes":0,"text":"current action"}',
                },
                transitions: { success: "done" },
              },
            ]);

      await killAtDatabaseWrite({
        table: "execution_commands",
        event: "UPDATE",
        predicate: `NEW.run_id = '${seeded.runId}' AND NEW.kind = 'session.create' AND NEW.attempts = 1`,
        launch: () => startDriver(seeded.runId),
      });
      const db = database.db as unknown as Db;
      const [original] = await db
        .select()
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, seeded.runId),
            eq(executionCommands.kind, "session.create"),
          ),
        );
      const client = await createExecutionHosts({ db }).forAssignment({
        id: original.executionAssignmentId,
      });
      const request = readCreateIntent(original, client.host.hostKey);
      const sessionName = request.envelope.payload.sessionName ?? "default";
      const oldOwner = request.intent.owner;

      if (
        oldOwner.variant !== "node" &&
        oldOwner.variant !== "gate_ai" &&
        oldOwner.variant !== "gate_skill"
      )
        throw new Error("expected a Flow create owner");
      let nextOwner: FlowCreateOwner;

      if (oldOwner.variant === "node") {
        nextOwner = { ...oldOwner, promptOrdinal: oldOwner.promptOrdinal + 1 };
        await db
          .update(nodeAttempts)
          .set({ actionPromptOrdinal: nextOwner.promptOrdinal })
          .where(eq(nodeAttempts.id, oldOwner.nodeAttemptId));
      } else {
        const [oldGate] = await db
          .select()
          .from(gateResults)
          .where(eq(gateResults.id, oldOwner.evaluationId));

        await db
          .update(gateResults)
          .set({ status: "stale" })
          .where(eq(gateResults.id, oldGate.id));
        const id = randomUUID();

        await db
          .insert(gateResults)
          .values({ ...oldGate, id, createdAt: new Date() });
        nextOwner = { ...oldOwner, evaluationId: id };
      }
      const successor = await client.createOwnedSession(
        nextOwner,
        async () => request.envelope.payload,
      );
      const oldResult = await defaultTransport().createSession(
        request.envelope,
      );

      try {
        await expect
          .poll(
            async () => {
              const [incarnation] = await db
                .select()
                .from(runSessionIncarnations)
                .where(
                  eq(runSessionIncarnations.hostSessionId, oldResult.sessionId),
                );

              return incarnation?.state;
            },
            { timeout: 45_000 },
          )
          .toBe("lost");
        const disposition = await db.transaction((tx) =>
          applyCreateAck(tx, {
            commandId: original.id,
            runId: seeded.runId,
            assignmentId: original.executionAssignmentId,
            nodeAttemptId: oldOwner.nodeAttemptId,
            sessionName,
            result: {
              ...oldResult,
              steeringSupported: oldResult.steeringSupported ?? null,
            },
          }),
        );

        expect(disposition).toBe("stale");
        const recovery = await recoverExecutionCommands({ db, graceMs: 0 });

        expect(recovery.errors).toEqual([]);
        const [settled] = await db
          .select()
          .from(executionCommands)
          .where(eq(executionCommands.id, original.id));

        expect(settled).toMatchObject({
          state: "succeeded",
          result: oldResult,
        });
        // A gate substep names its own session (508be005), so the run carries a
        // `default` row beside it; the create under test binds exactly one.
        const [binding] = await db
          .select()
          .from(runSessions)
          .where(
            and(
              eq(runSessions.runId, seeded.runId),
              eq(runSessions.sessionName, sessionName),
            ),
          );

        expect(binding).toMatchObject({
          hostSessionId: successor.sessionId,
          acpSessionId: successor.acpSessionId,
        });
      } finally {
        await client.deleteSession(oldResult.sessionId);
        await client.deleteSession(successor.sessionId);
        await db
          .update(runs)
          .set({ status: "Failed" })
          .where(eq(runs.id, seeded.runId));
      }
    },
    65_000,
  );

  it("owner-flow-create: unknown outcomes beyond the delivery budget keep one create", async () => {
    const seeded = await seedOwnerFlow([
      {
        id: "work",
        type: "ai_coding",
        action: {
          prompt:
            'fixture-output:{"bytes":0,"text":"survived lost create replies"}',
        },
        transitions: { success: "done" },
      },
    ]);
    const real = defaultTransport();
    const sent: string[] = [];
    const hosts = createExecutionHosts({
      db: database.db as unknown as Db,
      transport: {
        ...real,
        createSession: async (envelope, options) => {
          sent.push(JSON.stringify(envelope));
          // No host effect exists yet: real receipt probes return 404 until
          // the fifth delivery. Committed lost ACKs are covered by D2b.
          if (sent.length <= 4)
            throw new MaisterError(
              "EXECUTOR_UNAVAILABLE",
              "injected unknown delivery before host acceptance",
              { details: { transport: UNKNOWN_OUTCOME_DETAIL } },
            );

          return real.createSession(envelope, options);
        },
      },
    });

    await runFlow(seeded.runId, {
      db: database.db,
      runtimeRoot: supervisor.runtimeRoot,
      executionHosts: hosts,
    });
    const [run] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, seeded.runId));

    expect(run.status).toBe("Running");
    const continuation = startFlowContinuationWorker({
      db: database.db as unknown as Db,
      runtimeRoot: supervisor.runtimeRoot,
      executionHosts: hosts,
    });

    try {
      await expect
        .poll(
          async () => {
            const [current] = await database.db
              .select()
              .from(runs)
              .where(eq(runs.id, seeded.runId));

            return current.status;
          },
          { timeout: 60_000 },
        )
        .toBe("Review");
      const commands = await database.db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.runId, seeded.runId));
      const creates = commands.filter(
        (command) => command.kind === "session.create",
      );

      expect(creates).toHaveLength(1);
      expect(creates[0]).toMatchObject({
        state: "succeeded",
        attempts: 5,
        maxAttempts: 3,
      });
      expect(new Set(sent).size).toBe(1);
      expect(
        commands.filter((command) => command.kind === "session.prompt"),
      ).toHaveLength(1);
    } finally {
      await continuation.stop();
    }
  }, 80_000);

  it.each([
    ...(
      [
        "before_hitl",
        "after_hitl",
        "before_delivery",
        "before_delivery_ack",
        "delivery_refused",
        "persistence_failure",
        "lost_response",
        "concurrent_response",
      ] as const
    ).map((window) => ({ ownerKind: "node" as const, window })),
    ...(["ai_judgment", "skill_check"] as const).flatMap((ownerKind) =>
      (
        [
          "before_hitl",
          "after_hitl",
          "before_delivery_ack",
          "lost_response",
        ] as const
      ).map((window) => ({ ownerKind, window })),
    ),
  ])(
    "owner-flow-permission-live: $ownerKind $window retains the original turn and permission",
    async ({ ownerKind, window }) => {
      const gatePermissionPrompt = `fixture-output:${JSON.stringify({
        bytes: 0,
        permission: true,
        text: '{"verdict":"pass","confidence":0.95,"reasons":["permission recovered"]}',
      })}`;
      const seeded =
        ownerKind === "node"
          ? await seedOwnerFlow([
              {
                id: "work",
                type: "ai_coding",
                action: {
                  prompt:
                    'fixture-output:{"bytes":0,"permission":true,"text":"permission recovered"}',
                },
                transitions: { success: "done" },
              },
            ])
          : await seedOwnerFlow([
              {
                id: "work",
                type: "cli",
                action: {
                  command: "printf 'work\\n' >> gate-permission-parent.txt",
                },
                pre_finish: {
                  gates: [
                    {
                      id: "review",
                      kind: ownerKind,
                      mode: "blocking",
                      ...(ownerKind === "skill_check"
                        ? { command: gatePermissionPrompt }
                        : { prompt: gatePermissionPrompt }),
                    },
                  ],
                },
                transitions: { success: "done" },
              },
            ]);
      const userId = randomUUID();

      await database.db
        .insert(users)
        .values({ id: userId, email: `${userId}@example.test`, role: "admin" });
      if (window === "persistence_failure") {
        const trigger = `permission_failure_${randomUUID().replaceAll("-", "")}`;

        await database.pool.query(
          `CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.run_id = '${seeded.runId}' THEN RAISE EXCEPTION 'permission persistence fixture failure'; END IF; RETURN NEW; END $$`,
        );
        await database.pool.query(
          `CREATE TRIGGER ${trigger} BEFORE INSERT ON hitl_requests FOR EACH ROW EXECUTE FUNCTION ${trigger}()`,
        );
        const driver = startDriver(seeded.runId);

        try {
          await expect(driver.exited).resolves.toBe(0);
          const [run] = await database.db
            .select()
            .from(runs)
            .where(eq(runs.id, seeded.runId));

          expect(run.status).toBe("Running");
        } finally {
          driver.child.kill("SIGKILL");
          await driver.exited;
          await database.pool.query(`DROP TRIGGER ${trigger} ON hitl_requests`);
          await database.pool.query(`DROP FUNCTION ${trigger}()`);
        }
      } else if (window === "before_hitl") {
        await killAtDatabaseWrite({
          table: "hitl_requests",
          event: "INSERT",
          predicate: `NEW.run_id = '${seeded.runId}'`,
          launch: () => startDriver(seeded.runId),
        });
      } else {
        const driver = startDriver(seeded.runId);

        try {
          await expect
            .poll(
              async () => {
                const [run] = await database.db
                  .select()
                  .from(runs)
                  .where(eq(runs.id, seeded.runId));

                return run?.status;
              },
              { timeout: 20_000 },
            )
            .toBe("NeedsInput");
        } finally {
          driver.child.kill("SIGKILL");
          await driver.exited;
        }
      }
      const [original] = await database.db
        .select()
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, seeded.runId),
            eq(executionCommands.kind, "session.prompt"),
          ),
        );

      if (window === "before_delivery" || window === "before_delivery_ack") {
        const [hitl] = await database.db
          .select()
          .from(hitlRequests)
          .where(eq(hitlRequests.runId, seeded.runId));

        await killAtDatabaseWrite({
          table: "execution_commands",
          event: "UPDATE",
          predicate: `NEW.run_id = '${seeded.runId}' AND NEW.kind = 'session.input' AND ${window === "before_delivery" ? "NEW.attempts = 1" : "NEW.state = 'succeeded'"}`,
          launch: () =>
            startFixtureProcess(
              "flow-permission-response-process.ts",
              hitl.id,
              [userId],
            ),
        });
      }
      if (window === "before_delivery_ack") {
        // Recover canonical evidence independently of the killed graph driver.
        // Its old event-stream claim must expire before the new reader takes over.
        startRuntimeEventConsumer({
          db: database.db as unknown as Db,
          executionHostId: original.executionHostId,
          transport: defaultTransport(),
        });
        // Apply the action/verdict before input ACK without advancing the graph.
        const application = startPromptOwnerWorker({
          db: database.db as unknown as Db,
          owners: flowPromptOwners,
        });

        try {
          await expect
            .poll(
              async () => {
                const [command] = await database.db
                  .select()
                  .from(executionCommands)
                  .where(eq(executionCommands.id, original.id));

                return command.applicationState;
              },
              { timeout: 45_000 },
            )
            .toBe("applied");
          const [waitingRun] = await database.db
            .select()
            .from(runs)
            .where(eq(runs.id, seeded.runId));
          const [waitingHitl] = await database.db
            .select()
            .from(hitlRequests)
            .where(eq(hitlRequests.runId, seeded.runId));

          expect(waitingRun.status).toBe("NeedsInput");
          expect(waitingHitl.respondedAt).toBeNull();
          if (ownerKind !== "node") {
            const [appliedGate] = await database.db
              .select()
              .from(gateResults)
              .where(eq(gateResults.runId, seeded.runId));

            expect(appliedGate.status).toBe("passed");
          } else {
            const [appliedNode] = await database.db
              .select()
              .from(nodeAttempts)
              .where(eq(nodeAttempts.runId, seeded.runId));

            expect(appliedNode.actionCompletion?.commandId).toBe(original.id);
          }
        } finally {
          await application.stop();
        }
      }
      const continuation = startFlowContinuationWorker({
        db: database.db as unknown as Db,
        runtimeRoot: supervisor.runtimeRoot,
      });

      try {
        await expect
          .poll(
            async () => {
              const [hitl] = await database.db
                .select()
                .from(hitlRequests)
                .where(eq(hitlRequests.runId, seeded.runId));

              return hitl?.schema;
            },
            { timeout: 55_000 },
          )
          .toMatchObject({
            flowPrompt: {
              version: 1,
              commandId: original.id,
              nodeAttemptId: (original.ownerRef as { nodeAttemptId: string })
                .nodeAttemptId,
              ...(ownerKind === "node"
                ? { promptOrdinal: 0 }
                : {
                    variant:
                      ownerKind === "skill_check" ? "gate_skill" : "gate_ai",
                    promptOrdinal: 0,
                    gateId: "review",
                    evaluationId: (
                      original.ownerRef as { evaluationId: string }
                    ).evaluationId,
                  }),
              assignmentId: original.executionAssignmentId,
              incarnationId: (original.ownerRef as { incarnationId: string })
                .incarnationId,
            },
          });
        const [hitl] = await database.db
          .select()
          .from(hitlRequests)
          .where(eq(hitlRequests.runId, seeded.runId));
        const permissionSchema = hitl.schema as {
          flowPrompt: Record<string, unknown>;
        };

        if (ownerKind === "ai_judgment" && window === "before_hitl") {
          const [evaluation] = await database.db
            .select()
            .from(gateResults)
            .where(eq(gateResults.runId, seeded.runId));
          const rollback = new Error("rollback the later-evaluation fixture");

          await expect(
            database.db.transaction(async (tx) => {
              await tx.insert(gateResults).values({
                ...evaluation,
                id: randomUUID(),
                createdAt: new Date(evaluation.createdAt.getTime() + 1),
              });
              await expect(
                assertFlowPermissionDelivery(
                  tx as unknown as Db,
                  permissionSchema,
                ),
              ).rejects.toMatchObject({
                code: "CONFLICT",
                details: {
                  reason: "prompt_owner_invariant",
                  causeCode: "permission_evaluation_generation",
                },
              });
              throw rollback;
            }),
          ).rejects.toBe(rollback);
        }
        for (const changed of [
          ...(ownerKind === "node"
            ? [{ promptOrdinal: 1 }]
            : [
                { evaluationId: randomUUID() },
                { gateId: "another-gate" },
                {
                  variant:
                    ownerKind === "skill_check" ? "gate_ai" : "gate_skill",
                },
              ]),
          { nodeAttemptId: randomUUID() },
          { incarnationId: randomUUID() },
          { assignmentId: randomUUID() },
        ]) {
          await expect(
            database.db.transaction((tx) =>
              assertFlowPermissionDelivery(tx as unknown as Db, {
                ...permissionSchema,
                flowPrompt: { ...permissionSchema.flowPrompt, ...changed },
              }),
            ),
          ).rejects.toMatchObject({ code: "CONFLICT" });
        }
        if (window === "delivery_refused") {
          const transport = defaultTransport();
          const refused = await respondToHitl(
            {
              runId: seeded.runId,
              hitlRequestId: hitl.id,
              body: { optionId: "allow" },
            },
            {
              kind: "user",
              userId,
              label: "Permission qualification",
              preauthorizedProjectId: seeded.projectId,
            },
            {
              db: database.db,
              executionHosts: createExecutionHosts({
                db: database.db as unknown as Db,
                transport: {
                  ...transport,
                  deliverInput: async () => {
                    throw new MaisterError(
                      "EXECUTOR_UNAVAILABLE",
                      "qualification refusal before input dispatch",
                      { details: { httpStatus: 503 } },
                    );
                  },
                },
              }),
            },
          );

          expect(refused.status).toBe(503);
        }
        if (window !== "before_delivery" && window !== "before_delivery_ack") {
          const transport = defaultTransport();
          let responseLost = false;
          const responseHosts = createExecutionHosts({
            db: database.db as unknown as Db,
            ...(window === "lost_response"
              ? {
                  transport: {
                    ...transport,
                    deliverInput: async (
                      ...args: Parameters<typeof transport.deliverInput>
                    ) => {
                      const result = await transport.deliverInput(...args);

                      if (!responseLost) {
                        responseLost = true;
                        throw new MaisterError(
                          "EXECUTOR_UNAVAILABLE",
                          "qualification lost input response",
                          { details: { transport: UNKNOWN_OUTCOME_DETAIL } },
                        );
                      }

                      return result;
                    },
                  },
                }
              : {}),
          });
          const respond = () =>
            respondToHitl(
              {
                runId: seeded.runId,
                hitlRequestId: hitl.id,
                body: { optionId: "allow" },
              },
              {
                kind: "user",
                userId,
                label: "Permission qualification",
                preauthorizedProjectId: seeded.projectId,
              },
              {
                db: database.db,
                executionHosts: responseHosts,
              },
            );

          if (window === "concurrent_response") {
            const replies = await Promise.allSettled([respond(), respond()]);

            expect(
              replies.some(
                (reply) =>
                  reply.status === "fulfilled" && reply.value.status === 200,
              ),
            ).toBe(true);
            for (const reply of replies) {
              if (reply.status === "fulfilled")
                expect([200, 202]).toContain(reply.value.status);
              else expect(reply.reason).toMatchObject({ code: "CONFLICT" });
            }
          }
          const response = await respond();

          expect(response.status).toBe(200);
        }
        await expect
          .poll(
            async () => {
              const [run] = await database.db
                .select()
                .from(runs)
                .where(eq(runs.id, seeded.runId));

              return run?.status;
            },
            { timeout: 55_000 },
          )
          .toBe("Review");
        const prompts = await database.db
          .select()
          .from(executionCommands)
          .where(
            and(
              eq(executionCommands.runId, seeded.runId),
              eq(executionCommands.kind, "session.prompt"),
            ),
          );

        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toMatchObject({
          id: original.id,
          applicationState: "applied",
        });
        const attempts = await database.db
          .select()
          .from(nodeAttempts)
          .where(eq(nodeAttempts.runId, seeded.runId));

        expect(attempts).toHaveLength(1);
        expect(attempts[0]).toMatchObject({
          status: "Succeeded",
          actionPromptOrdinal: 0,
          actionResume: null,
        });
        if (ownerKind !== "node") {
          const evaluations = await database.db
            .select()
            .from(gateResults)
            .where(eq(gateResults.runId, seeded.runId));

          expect(evaluations).toHaveLength(1);
          expect(evaluations[0]).toMatchObject({
            id: (original.ownerRef as { evaluationId: string }).evaluationId,
            status: "passed",
          });
          expect(
            await readFile(
              `${seeded.worktreePath}/gate-permission-parent.txt`,
              "utf8",
            ),
          ).toBe("work\n");
        }
        const hitls = await database.db
          .select()
          .from(hitlRequests)
          .where(eq(hitlRequests.runId, seeded.runId));

        expect(hitls).toHaveLength(1);
        expect(hitls[0].respondedAt).toBeInstanceOf(Date);
        const inputs = await database.db
          .select()
          .from(executionCommands)
          .where(
            and(
              eq(executionCommands.runId, seeded.runId),
              eq(executionCommands.kind, "session.input"),
            ),
          );

        expect(inputs).toHaveLength(window === "delivery_refused" ? 2 : 1);
        const deliveredInput = inputs.find(
          (command) => command.state === "succeeded",
        )!;

        expect(deliveredInput).toBeDefined();
        if (window === "delivery_refused")
          expect(
            inputs.filter((command) => command.state === "failed"),
          ).toHaveLength(1);
        expect(hitls[0].response).toMatchObject({
          optionId: "allow",
          _delivery: {
            commandId: deliveredInput.id,
            hostSessionId: original.targetSessionId,
            payload: {
              kind: "permission",
              action: "select",
              optionId: "allow",
            },
          },
          _audit: {
            deliveryCommandId: deliveredInput.id,
            sourceCommandId: original.id,
            assignmentId: original.executionAssignmentId,
            incarnationId: (original.ownerRef as { incarnationId: string })
              .incarnationId,
          },
        });
      } finally {
        await continuation.stop();
      }
    },
    140_000,
  );

  it("owner-flow-rework: SIGKILL retains the selected target, comments and attempt budget", async () => {
    const seeded = await seedOwnerFlow(
      [
        {
          id: "work",
          type: "ai_coding",
          action: {
            prompt:
              'fixture-output:{"bytes":0,"text":"work result"}\nfeedback={{ verdict }}',
          },
          transitions: { success: "review" },
        },
        {
          id: "review",
          type: "judge",
          action: {
            prompt: `fixture-output:${JSON.stringify({ bytes: 0, text: '\n```json maister:output\n{"verdict":"rework","score":0.95}\n```' })}`,
          },
          output: {
            result: { schema: "./schemas/result.json", required: true },
          },
          decide: { from: "output.verdict" },
          transitions: { rework: "work", exhausted: "done" },
          rework: {
            allowedTargets: ["work"],
            workspacePolicies: ["keep"],
            maxLoops: 1,
            onExhaustion: "exhausted",
            commentsVar: "verdict",
            session_policy: "new_session",
          },
        },
      ],
      {
        engineMin: "2.1.0",
        installedPath: path.resolve(
          "lib/flows/graph/__tests__/_fixtures/m26-output-flow",
        ),
      },
    );
    let continuation:
      ReturnType<typeof startFlowContinuationWorker> | undefined;

    try {
      await killBeforeSecondWorkAttempt(seeded.runId);
      continuation = startFlowContinuationWorker({
        db: database.db as unknown as Db,
        runtimeRoot: supervisor.runtimeRoot,
      });
      await expect
        .poll(
          async () => {
            const [run] = await database.db
              .select()
              .from(runs)
              .where(eq(runs.id, seeded.runId));

            return run.status;
          },
          { timeout: 60_000 },
        )
        .toBe("Review");
      const attempts = await database.db
        .select()
        .from(nodeAttempts)
        .where(eq(nodeAttempts.runId, seeded.runId));
      const work = attempts.filter((attempt) => attempt.nodeId === "work");
      const review = attempts.filter((attempt) => attempt.nodeId === "review");
      const prompts = await database.db
        .select()
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, seeded.runId),
            eq(executionCommands.kind, "session.prompt"),
          ),
        );

      expect(work).toHaveLength(2);
      expect(review).toHaveLength(2);
      expect(prompts).toHaveLength(4);
      const reworkAttempt = work.find((attempt) => attempt.attempt === 2);

      expect(reworkAttempt).toMatchObject({
        status: "Succeeded",
        sessionPolicy: "new_session",
      });
      expect(
        prompts.find(
          (command) =>
            command.ownerRef &&
            "nodeAttemptId" in command.ownerRef &&
            command.ownerRef.nodeAttemptId === reworkAttempt?.id,
        )?.requestCanonicalJson,
      ).toContain("feedback=rework");
    } finally {
      await continuation?.stop();
    }
  }, 110_000);
  it.each(["live", "after_claim", "capacity"] as const)(
    "owner-flow-orchestrator-wait: child wake preserves one authorized turn (%s)",
    async (window) => {
      const parent = await seedOwnerFlow(
        [
          {
            id: "coordinate",
            type: "orchestrator",
            action: {
              prompt: 'fixture-output:{"bytes":0,"text":"coordinator turn"}',
            },
            transitions: { success: "done" },
          },
        ],
        { engineMin: "1.6.0" },
      );
      const child = await seedOwnerFlow([
        {
          id: "child",
          type: "cli",
          action: { command: "true" },
          transitions: { success: "done" },
        },
      ]);

      await database.db
        .update(runs)
        .set({ parentRunId: parent.runId })
        .where(eq(runs.id, child.runId));
      await runFlow(parent.runId, {
        db: database.db as unknown as Db,
        runtimeRoot: supervisor.runtimeRoot,
      });
      const [parked] = await database.db
        .select()
        .from(runs)
        .where(eq(runs.id, parent.runId));

      expect(parked.status).toBe("WaitingOnChildren");
      const [sourceAttempt] = await database.db
        .select()
        .from(nodeAttempts)
        .where(eq(nodeAttempts.runId, parent.runId));

      expect(sourceAttempt.actionCompletion?.commandId).toBeTruthy();
      await runFlow(child.runId, {
        db: database.db as unknown as Db,
        runtimeRoot: supervisor.runtimeRoot,
      });
      const events = await database.db
        .select()
        .from(domainEvents)
        .where(
          and(
            eq(domainEvents.runId, child.runId),
            eq(domainEvents.kind, "run.review"),
          ),
        );

      expect(events).toHaveLength(1);
      const consumer = buildOrchestratorResumeConsumer({
        db: database.db,
        resumeFlow: (runId, options) =>
          runFlow(runId, { ...options, runtimeRoot: supervisor.runtimeRoot }),
      });
      const previousCap = process.env.MAISTER_MAX_CONCURRENT_RUNS;
      let continuation:
        ReturnType<typeof startFlowContinuationWorker> | undefined;

      try {
        if (window === "after_claim") {
          await killAtNodeAttemptWrite(
            `NEW.id = '${sourceAttempt.id}' AND NEW.status = 'Running' AND NEW.action_prompt_ordinal = 1`,
            () =>
              startFixtureProcess(
                "flow-orchestrator-resume-process.ts",
                String(events[0].id),
              ),
          );
        } else if (window === "capacity") {
          const blocker = await seedOwnerFlow([
            {
              id: "blocker",
              type: "cli",
              action: { command: "true" },
              transitions: { success: "done" },
            },
          ]);

          process.env.MAISTER_MAX_CONCURRENT_RUNS = "1";
          await consumer.handle(events);
          const [deferred] = await database.db
            .select()
            .from(runs)
            .where(eq(runs.id, parent.runId));
          const [unchanged] = await database.db
            .select()
            .from(nodeAttempts)
            .where(eq(nodeAttempts.id, sourceAttempt.id));

          expect(deferred.status).toBe("WaitingOnChildren");
          expect(deferred.resumeRequestedAt).toBeInstanceOf(Date);
          expect(unchanged.actionPromptOrdinal).toBe(0);
          await runFlow(blocker.runId, {
            db: database.db as unknown as Db,
            runtimeRoot: supervisor.runtimeRoot,
          });
        } else {
          await consumer.handle(events);
        }
        if (window !== "live") {
          continuation = startFlowContinuationWorker({
            db: database.db as unknown as Db,
            runtimeRoot: supervisor.runtimeRoot,
          });
          await expect
            .poll(
              async () => {
                const [run] = await database.db
                  .select()
                  .from(runs)
                  .where(eq(runs.id, parent.runId));

                return run.status;
              },
              { timeout: 60_000 },
            )
            .toBe("Review");
        }

        const [finished] = await database.db
          .select()
          .from(runs)
          .where(eq(runs.id, parent.runId));

        expect(finished.status).toBe("Review");
        const attempts = await database.db
          .select()
          .from(nodeAttempts)
          .where(eq(nodeAttempts.runId, parent.runId));
        const prompts = await database.db
          .select()
          .from(executionCommands)
          .where(
            and(
              eq(executionCommands.runId, parent.runId),
              eq(executionCommands.kind, "session.prompt"),
            ),
          );

        expect(attempts).toHaveLength(1);
        expect(attempts[0]).toMatchObject({
          id: sourceAttempt.id,
          actionPromptOrdinal: 1,
          status: "Succeeded",
        });
        expect(prompts).toHaveLength(2);
        expect(
          new Set(prompts.map((command) => command.logicalOperationKey)).size,
        ).toBe(2);
        const [sourceAssignment] = await database.db
          .select()
          .from(executionAssignments)
          .where(
            eq(executionAssignments.id, sourceAttempt.executionAssignmentId!),
          );

        expect(sourceAssignment.state).toBe("released");
        await consumer.handle(events);
        expect(
          await database.db
            .select()
            .from(nodeAttempts)
            .where(eq(nodeAttempts.runId, parent.runId)),
        ).toHaveLength(1);
      } finally {
        await continuation?.stop();
        if (previousCap === undefined)
          delete process.env.MAISTER_MAX_CONCURRENT_RUNS;
        else process.env.MAISTER_MAX_CONCURRENT_RUNS = previousCap;
      }
    },
    110_000,
  );
  it.each([
    ["node", "claude-input", undefined, "context_exhausted"],
    ["node", "codex-input", undefined, "context_exhausted"],
    ["node", "claude-output", undefined, "max_output_tokens"],
    ["ai_judgment", undefined, "max_tokens", "max_output_tokens"],
    ["ai_judgment", "codex-input", undefined, "context_exhausted"],
    ["skill_check", "claude-input", undefined, "context_exhausted"],
    ["skill_check", "codex-input", undefined, "context_exhausted"],
  ] as const)(
    "owner-flow-context: %s retains %s / %s as %s",
    async (owner, contextFailure, stopReason, reason) => {
      const prompt = `fixture-output:${JSON.stringify({ bytes: 0, contextFailure, stopReason })}`;
      const seed = await seedOwnerFlow(
        [
          {
            id: "work",
            ...(owner === "node"
              ? {
                  type: "ai_coding",
                  action: { prompt },
                }
              : {
                  type: "cli",
                  action: { command: "printf applied > action-witness.txt" },
                  retry_policy: {
                    attempts: 2,
                    workspace: "keep",
                    on_reasons: [reason],
                  },
                  pre_finish: {
                    gates: [
                      {
                        id: "review",
                        mode: "blocking",
                        kind: owner,
                        ...(owner === "skill_check"
                          ? { command: prompt }
                          : { prompt }),
                      },
                    ],
                  },
                }),
            transitions: { success: "done" },
          },
        ],
        {
          engineMin: "3.13.0",
          adapter: contextFailure === "codex-input" ? "codex" : "claude",
        },
      );
      const { runId } = seed;

      const driver = startDriver(runId);

      await expect
        .poll(
          async () => {
            const [run] = await database.db
              .select()
              .from(runs)
              .where(eq(runs.id, runId));

            return run.status;
          },
          { timeout: 30_000 },
        )
        .toBe("Failed");
      // A terminal Run precedes projector shutdown and physical driver exit.
      await expect(driver.exited).resolves.toBe(0);
      const attempts = await database.db
        .select()
        .from(nodeAttempts)
        .where(eq(nodeAttempts.runId, runId));
      const gates = await database.db
        .select()
        .from(gateResults)
        .where(eq(gateResults.runId, runId));
      const [event] = await database.db
        .select()
        .from(domainEvents)
        .where(
          and(
            eq(domainEvents.runId, runId),
            eq(domainEvents.kind, "run.failed"),
          ),
        );

      expect(attempts).toHaveLength(1);
      expect(attempts[0]).toMatchObject({
        errorCode: "ACP_PROTOCOL",
        errorReason: owner === "node" ? reason : null,
      });
      if (owner !== "node")
        expect(gates).toMatchObject([
          { status: "failed", promptFailureReason: reason },
        ]);
      expect(event.payload).toMatchObject({
        cause: { code: "ACP_PROTOCOL", reason },
      });
    },
    60_000,
  );

  it("owner-flow-retry: SIGKILL preserves the admitted retry without extending its budget", async () => {
    const seeded = await seedOwnerFlow(
      [
        {
          id: "work",
          type: "ai_coding",
          action: {
            prompt: 'fixture-output:{"contextFailure":"claude-input"}',
          },
          retry_policy: {
            attempts: 2,
            on_reasons: ["context_exhausted"],
            workspace: "keep",
          },
          transitions: { success: "done" },
        },
      ],
      { engineMin: "3.13.0" },
    );
    let continuation:
      ReturnType<typeof startFlowContinuationWorker> | undefined;

    try {
      await killBeforeSecondWorkAttempt(seeded.runId);
      continuation = startFlowContinuationWorker({
        db: database.db as unknown as Db,
        runtimeRoot: supervisor.runtimeRoot,
      });
      await expect
        .poll(
          async () => {
            const [run] = await database.db
              .select()
              .from(runs)
              .where(eq(runs.id, seeded.runId));

            return run.status;
          },
          { timeout: 60_000 },
        )
        .toBe("Failed");
      const attempts = await database.db
        .select()
        .from(nodeAttempts)
        .where(eq(nodeAttempts.runId, seeded.runId))
        .orderBy(nodeAttempts.attempt);
      const prompts = await database.db
        .select()
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, seeded.runId),
            eq(executionCommands.kind, "session.prompt"),
          ),
        );

      expect(attempts).toHaveLength(2);
      expect(attempts[0]).toMatchObject({
        status: "Failed",
        autoRetry: false,
        errorReason: "context_exhausted",
        finishContinuation: { targetNodeId: "work", autoRetry: true },
      });
      expect(attempts[1]).toMatchObject({
        status: "Failed",
        autoRetry: true,
        sessionPolicy: "new_session",
        finishContinuation: null,
      });
      expect(prompts).toHaveLength(2);
      expect(attempts[0].acpSessionId).toBeTruthy();
      expect(attempts[1].acpSessionId).toBeTruthy();
      expect(attempts[0].acpSessionId).not.toBe(attempts[1].acpSessionId);
      expect(
        new Set(prompts.map((command) => command.logicalOperationKey)).size,
      ).toBe(2);
    } finally {
      await continuation?.stop();
    }
  }, 110_000);
  it.each([
    "before_terminal",
    "before_apply",
    "after_apply",
    "after_failure",
    "projection_deadline",
  ] as const)(
    "owner-flow-node: %s interruption recovers the complete graph without another accepted prompt",
    async (window) => {
      const seeded = await seedOwnerFlow([
        {
          id: "work",
          type: "ai_coding",
          action: {
            prompt: `fixture-output:${JSON.stringify({ bytes: 1_999_983, chunkSize: 400_000, text: "\noriginal action tail", terminalDelayMs: window === "before_terminal" ? 5_000 : 0, ...(window === "after_failure" ? { failMessage: "original action failure" } : {}) })}`,
          },
          pre_finish: {
            gates: [
              {
                id: "review",
                kind: "ai_judgment",
                mode: "blocking",
                prompt:
                  'fixture-output:{"bytes":0,"text":"{\\"verdict\\":\\"pass\\",\\"confidence\\":0.95,\\"reasons\\":[\\"recovered gate\\"]}"}',
              },
            ],
          },
          transitions: { success: "after" },
        },
        {
          id: "after",
          type: "cli",
          action: {
            command: "printf 'continued\\n' >> continuation-count.txt",
          },
          transitions: { success: "done" },
        },
      ]);
      const trigger = `node_pause_${randomUUID().replaceAll("-", "")}`;
      const targetTable = window === "after_failure" ? "runs" : "node_attempts";
      const lockKey = Math.floor(Math.random() * 2_000_000_000) + 1;
      const lock = await database.pool.connect();
      let driver: ReturnType<typeof startDriver> | undefined;
      let continuation:
        ReturnType<typeof startFlowContinuationWorker> | undefined;
      let ownerWorker: ReturnType<typeof startPromptOwnerWorker> | undefined;

      try {
        await lock.query("SELECT pg_advisory_lock(260907, $1)", [lockKey]);
        const predicate =
          window === "after_failure"
            ? `NEW.id = '${seeded.runId}' AND OLD.status = 'Running' AND NEW.status = 'Failed'`
            : `NEW.run_id = '${seeded.runId}' AND NEW.node_id = 'work' AND (${
                window === "before_apply"
                  ? "OLD.action_completion IS NULL AND NEW.action_completion IS NOT NULL"
                  : "OLD.status <> 'Succeeded' AND NEW.status = 'Succeeded'"
              })`;

        if (window !== "before_terminal") {
          await database.pool.query(
            `CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF ${predicate} THEN PERFORM pg_advisory_xact_lock(260907, ${lockKey}); END IF; RETURN NEW; END $$`,
          );
          await database.pool.query(
            `CREATE TRIGGER ${trigger} BEFORE UPDATE ON ${targetTable} FOR EACH ROW EXECUTE FUNCTION ${trigger}()`,
          );
        }
        driver = startDriver(seeded.runId);
        await expect
          .poll(
            async () => {
              if (driver?.child.exitCode !== null)
                throw new Error(driver?.output());
              if (window === "before_terminal") {
                const rows = await database.pool.query(
                  "SELECT count(*)::int AS count FROM execution_commands WHERE run_id = $1 AND kind = 'session.prompt' AND state = 'accepted' AND transport_state = 'acknowledged'",
                  [seeded.runId],
                );

                return rows.rows[0].count as number;
              }
              const waiting = await database.pool.query(
                "SELECT count(*)::int AS count FROM pg_locks WHERE locktype = 'advisory' AND classid = 260907 AND objid = $1 AND NOT granted",
                [lockKey],
              );

              return waiting.rows[0].count as number;
            },
            { timeout: 30_000, interval: 25 },
          )
          .toBe(1);
        const admitted = await database.db
          .select()
          .from(executionCommands)
          .where(
            and(
              eq(executionCommands.runId, seeded.runId),
              eq(executionCommands.kind, "session.prompt"),
            ),
          );
        const original = admitted.find(
          (command) => command.ownerRef?.variant === "node",
        );

        if (!original) throw new Error("original owned node prompt missing");

        expect(original.applicationState).toBe(
          window === "after_apply" ||
            window === "after_failure" ||
            window === "projection_deadline"
            ? "applied"
            : window === "before_apply"
              ? "applying"
              : "pending",
        );
        if (window !== "projection_deadline") driver.child.kill("SIGKILL");
        await driver.exited;
        if (window === "projection_deadline") {
          const [run] = await database.db
            .select({ status: runs.status })
            .from(runs)
            .where(eq(runs.id, seeded.runId));

          expect(driver.child.exitCode).toBe(0);
          expect(run.status).toBe("Running");
        }
        await lock.query("SELECT pg_advisory_unlock(260907, $1)", [lockKey]);
        if (window !== "before_terminal" && window !== "projection_deadline") {
          // A terminal command still owns its continuation, including the
          // interval after application and before the graph cursor commits.
          const beforeResume = await database.db
            .select()
            .from(executionCommands)
            .where(eq(executionCommands.runId, seeded.runId));

          await resumeOwnedPrompt(original);
          const afterResume = await database.db
            .select()
            .from(executionCommands)
            .where(eq(executionCommands.runId, seeded.runId));
          const resumedPrompts = afterResume.filter(
            (command) => command.kind === "session.prompt",
          );

          expect(resumedPrompts.map((command) => command.id).sort()).toEqual(
            beforeResume
              .filter((command) => command.kind === "session.prompt")
              .map((command) => command.id)
              .sort(),
          );
          expect(
            resumedPrompts.filter(
              (command) =>
                command.logicalOperationKey === original.logicalOperationKey,
            ),
          ).toHaveLength(1);
          expect(
            resumedPrompts.find((command) => command.id === original.id),
          ).toMatchObject({
            id: original.id,
            ownerRef: original.ownerRef,
            logicalOperationKey: original.logicalOperationKey,
            requestCanonicalJson: original.requestCanonicalJson,
            state: original.state,
            lastError: original.lastError,
          });
          expect(
            afterResume
              .filter((command) => command.kind === "session.delete")
              .map((command) => command.id)
              .sort(),
          ).toEqual(
            beforeResume
              .filter((command) => command.kind === "session.delete")
              .map((command) => command.id)
              .sort(),
          );
        }
        ownerWorker = startPromptOwnerWorker({
          db: database.db as unknown as Db,
          owners: flowPromptOwners,
        });
        continuation = startFlowContinuationWorker({
          db: database.db as unknown as Db,
          runtimeRoot: supervisor.runtimeRoot,
        });
        await expect
          .poll(
            async () => {
              const [run] = await database.db
                .select()
                .from(runs)
                .where(eq(runs.id, seeded.runId));

              return run.status;
            },
            { timeout: 60_000 },
          )
          .toBe(window === "after_failure" ? "Failed" : "Review");
        const attempts = await database.db
          .select()
          .from(nodeAttempts)
          .where(eq(nodeAttempts.runId, seeded.runId));
        const prompts = await database.db
          .select()
          .from(executionCommands)
          .where(
            and(
              eq(executionCommands.runId, seeded.runId),
              eq(executionCommands.kind, "session.prompt"),
            ),
          );
        const evaluations = await database.db
          .select()
          .from(gateResults)
          .where(eq(gateResults.runId, seeded.runId));

        if (window === "after_failure") {
          expect(attempts).toHaveLength(1);
          expect(attempts[0]).toMatchObject({
            status: "Failed",
            errorCode: "ACP_PROTOCOL",
          });
          expect(prompts).toHaveLength(1);
          expect(prompts[0]).toMatchObject({
            id: original.id,
            requestSha256: original.requestSha256,
            applicationState: "applied",
            lastError: original.lastError,
          });
          expect(prompts[0].lastError?.message).toContain(
            "original action failure",
          );
          expect(evaluations).toHaveLength(0);
          await expect(
            readFile(
              path.join(seeded.worktreePath, "continuation-count.txt"),
              "utf8",
            ),
          ).rejects.toMatchObject({ code: "ENOENT" });

          return;
        }
        expect(attempts).toHaveLength(2);
        expect(
          attempts.every((attempt) => attempt.status === "Succeeded"),
        ).toBe(true);
        expect(prompts).toHaveLength(2);
        expect(
          prompts.find((command) => command.id === original.id),
        ).toMatchObject({
          requestSha256: original.requestSha256,
          applicationState: "applied",
        });
        expect(evaluations).toHaveLength(1);
        expect(evaluations[0]).toMatchObject({
          status: "passed",
          verdict: { reasons: ["recovered gate"] },
        });
        expect(
          await readFile(
            path.join(seeded.worktreePath, "continuation-count.txt"),
            "utf8",
          ),
        ).toBe("continued\n");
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
        await continuation?.stop();
        await ownerWorker?.stop();
        if (window !== "before_terminal") {
          await database.pool.query(
            `DROP TRIGGER IF EXISTS ${trigger} ON ${targetTable}`,
          );
          await database.pool.query(`DROP FUNCTION IF EXISTS ${trigger}()`);
        }
      }
    },
    110_000,
  );
  it("restarts a failed agent node in a fresh session and keeps previous work", async () => {
    const seeded = await seedOwnerFlow([
      {
        id: "prepare",
        type: "cli",
        action: { command: "printf 'prepared\\n' >> restart-work.txt" },
        transitions: { success: "implement" },
      },
      {
        id: "implement",
        type: "ai_coding",
        action: {
          prompt:
            'fixture-output:{"bytes":0,"failMessage":"intentional restart fixture failure"}',
        },
        transitions: { success: "done" },
      },
    ]);
    const db = database.db as unknown as Db;
    const executionHosts = createExecutionHosts({ db });
    const options = { db, executionHosts, runtimeRoot: supervisor.runtimeRoot };

    await runFlow(seeded.runId, options);
    const [first] = await db
      .select()
      .from(nodeAttempts)
      .where(
        and(
          eq(nodeAttempts.runId, seeded.runId),
          eq(nodeAttempts.nodeId, "implement"),
        ),
      );

    expect(first.status).toBe("Failed");
    await expect(
      restartFailedFlowNode(seeded.runId, first.id, options),
    ).resolves.toEqual({ state: "resumed" });
    const continuation = startFlowContinuationWorker(options);

    try {
      await expect
        .poll(
          async () => {
            const [run] = await db
              .select({ status: runs.status })
              .from(runs)
              .where(eq(runs.id, seeded.runId));

            return run.status;
          },
          { timeout: 30_000 },
        )
        .toBe("Failed");
      const attempts = await db
        .select()
        .from(nodeAttempts)
        .where(eq(nodeAttempts.runId, seeded.runId))
        .orderBy(nodeAttempts.startedAt);

      expect(attempts).toMatchObject([
        { nodeId: "prepare", attempt: 1, status: "Succeeded" },
        { id: first.id, nodeId: "implement", attempt: 1, status: "Failed" },
        {
          nodeId: "implement",
          attempt: 2,
          status: "Failed",
          sessionPolicy: "new_session",
        },
      ]);
      expect(attempts[2].acpSessionId).toBeTruthy();
      expect(attempts[2].acpSessionId).not.toBe(first.acpSessionId);
      await expect(
        readFile(path.join(seeded.worktreePath, "restart-work.txt"), "utf8"),
      ).resolves.toBe("prepared\n");
    } finally {
      await continuation.stop();
    }
  }, 60_000);

  it("restores a failed node from the reviewed checkpoint and preserves a rescue snapshot", async () => {
    const seeded = await seedOwnerFlow([
      {
        id: "prepare",
        type: "cli",
        action: { command: "printf 'prepared\\n' >> prior-work.txt" },
        transitions: { success: "implement" },
      },
      {
        id: "implement",
        type: "ai_coding",
        action: {
          prompt:
            'fixture-output:{"bytes":0,"failMessage":"checkpoint restart fixture failure"}',
        },
        transitions: { success: "done" },
      },
    ]);
    const db = database.db as unknown as Db;
    const executionHosts = createExecutionHosts({ db });
    const options = { db, executionHosts, runtimeRoot: supervisor.runtimeRoot };
    const worktree = seeded.worktreePath;
    const priorWork = path.join(worktree, "prior-work.txt");
    const extraFile = path.join(worktree, "failed-attempt.txt");
    const ignored = path.join(worktree, "keep-cache.tmp");

    await writeFile(path.join(worktree, ".gitignore"), "keep-cache.tmp\n");
    await runFlow(seeded.runId, options);
    const [first] = await db
      .select()
      .from(nodeAttempts)
      .where(
        and(
          eq(nodeAttempts.runId, seeded.runId),
          eq(nodeAttempts.nodeId, "implement"),
        ),
      );

    expect(first).toMatchObject({
      status: "Failed",
      checkpointRef: expect.any(String),
    });
    await writeFile(priorWork, "staged partial result\n");
    await git(worktree, "add", "prior-work.txt");
    await writeFile(priorWork, "unstaged partial result\n");
    await writeFile(extraFile, "work from failed attempt\n");
    await writeFile(ignored, "ignored cache\n");

    const { preview } = await loadNodeRestartCheckpointPreview(
      db,
      seeded.runId,
      first.id,
    );

    expect(preview.files).toEqual([
      { path: "failed-attempt.txt", removed: true },
      { path: "prior-work.txt", removed: false },
    ]);
    await writeFile(extraFile, "edited since preview\n");
    await expect(
      restartFailedFlowNodeFromCheckpoint(
        seeded.runId,
        first.id,
        preview.token,
        options,
      ),
    ).rejects.toMatchObject({
      details: { reason: "restart_checkpoint_workspace_changed" },
    });
    await expect(readFile(extraFile, "utf8")).resolves.toBe(
      "edited since preview\n",
    );

    const waitUntilFailed = () =>
      expect
        .poll(
          async () => {
            const [run] = await db
              .select({ status: runs.status })
              .from(runs)
              .where(eq(runs.id, seeded.runId));

            return run.status;
          },
          { timeout: 30_000 },
        )
        .toBe("Failed");
    const delayed = await loadNodeRestartCheckpointPreview(
      db,
      seeded.runId,
      first.id,
    );

    await expect(
      restartFailedFlowNodeFromCheckpoint(
        seeded.runId,
        first.id,
        delayed.preview.token,
        options,
      ),
    ).resolves.toEqual({ state: "resumed" });
    await writeFile(extraFile, "edited after confirmation\n");
    const firstWorker = startFlowContinuationWorker(options);

    try {
      await waitUntilFailed();
      await expect(readFile(extraFile, "utf8")).resolves.toBe(
        "edited after confirmation\n",
      );
      expect(
        await db
          .select()
          .from(nodeAttempts)
          .where(
            and(
              eq(nodeAttempts.runId, seeded.runId),
              eq(nodeAttempts.nodeId, "implement"),
            ),
          ),
      ).toHaveLength(1);
    } finally {
      await firstWorker.stop();
    }
    const reviewed = await loadNodeRestartCheckpointPreview(
      db,
      seeded.runId,
      first.id,
    );

    await expect(
      restartFailedFlowNodeFromCheckpoint(
        seeded.runId,
        first.id,
        reviewed.preview.token,
        options,
      ),
    ).resolves.toEqual({ state: "resumed" });
    const continuation = startFlowContinuationWorker(options);

    try {
      await waitUntilFailed();
      const [receipt] = await db
        .select()
        .from(flowNodeRestartCheckpoints)
        .where(
          and(
            eq(flowNodeRestartCheckpoints.attemptId, first.id),
            isNotNull(flowNodeRestartCheckpoints.rescueRef),
          ),
        );
      const attempts = await db
        .select()
        .from(nodeAttempts)
        .where(eq(nodeAttempts.runId, seeded.runId))
        .orderBy(nodeAttempts.startedAt);

      expect(attempts).toMatchObject([
        { nodeId: "prepare", attempt: 1, status: "Succeeded" },
        { id: first.id, nodeId: "implement", attempt: 1, status: "Failed" },
        {
          nodeId: "implement",
          attempt: 2,
          status: "Failed",
          sessionPolicy: "new_session",
        },
      ]);
      expect(receipt.rescueRef).toMatch(/^refs\/maister\/rescue\//);
      await expect(readFile(priorWork, "utf8")).resolves.toBe("prepared\n");
      await expect(readFile(ignored, "utf8")).resolves.toBe("ignored cache\n");
      await expect(readFile(extraFile, "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(
        git(worktree, "show", `${receipt.rescueRef}:failed-attempt.txt`),
      ).resolves.toBe("edited after confirmation");
      await expect(
        git(worktree, "show", `${receipt.rescueRef}^2:prior-work.txt`),
      ).resolves.toBe("staged partial result");
      await expect(
        git(worktree, "show", `${receipt.rescueRef}:prior-work.txt`),
      ).resolves.toBe("unstaged partial result");
    } finally {
      await continuation.stop();
    }
  }, 90_000);
  it("owner-flow-node: validates original tail output at its assistant message boundary", async () => {
    const payload = { verdict: "pass", score: 0.95 };
    const prompt = `fixture-output:${JSON.stringify({
      bytes: 0,
      chunkSize: 7,
      previousAssistantMessage: 1_049_000,
      text: `\`\`\`json maister:output\n${JSON.stringify(payload)}\n\`\`\``,
    })}`;
    const seeded = await seedOwnerFlow(
      [
        {
          id: "work",
          type: "ai_coding",
          action: { prompt },
          output: {
            result: { schema: "./schemas/result.json", required: true },
          },
          transitions: { success: "done" },
        },
      ],
      {
        engineMin: "1.7.0",
        installedPath: path.resolve(
          "lib/flows/graph/__tests__/_fixtures/m26-output-flow",
        ),
      },
    );

    await runFlow(seeded.runId, {
      db: database.db,
      runtimeRoot: supervisor.runtimeRoot,
      executionHosts: createExecutionHosts({
        db: database.db as unknown as Db,
      }),
    });
    const [attempt] = await database.db
      .select()
      .from(nodeAttempts)
      .where(eq(nodeAttempts.runId, seeded.runId));
    const [run] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, seeded.runId));

    expect(run.status).toBe("Review");
    expect(attempt).toMatchObject({
      status: "Succeeded",
      vars: payload,
      actionCompletion: {
        originalOutput: { kind: "value", value: payload },
      },
    });
    expect(attempt.stdout).not.toContain("maister:output");
  }, 60_000);
  it("owner-flow-node: the action result belongs to its exact attempt and immutable prompt", async () => {
    const seeded = await seedOwnerFlow([
      {
        id: "work",
        type: "ai_coding",
        action: {
          prompt: 'fixture-output:{"bytes":0,"text":"original node result"}',
        },
        transitions: { success: "done" },
      },
    ]);

    await runFlow(seeded.runId, {
      db: database.db,
      runtimeRoot: supervisor.runtimeRoot,
      executionHosts: createExecutionHosts({
        db: database.db as unknown as Db,
      }),
    });
    const attempts = await database.db
      .select()
      .from(nodeAttempts)
      .where(eq(nodeAttempts.runId, seeded.runId));
    const prompts = await database.db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, seeded.runId),
          eq(executionCommands.kind, "session.prompt"),
        ),
      );

    expect(attempts).toHaveLength(1);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({
      requestSchema: "maister.command.request.v2",
      ownerKind: "flow_node_attempt",
      ownerRef: {
        variant: "node",
        nodeAttemptId: attempts[0].id,
        promptOrdinal: 0,
      },
      applicationState: "applied",
    });
    expect(prompts[0].completionAppliedAt).not.toBeNull();
    expect(attempts[0]).toMatchObject({
      status: "Succeeded",
      stdout: "original node result",
    });
  }, 60_000);
  it.each(["ai_judgment", "skill_check"] as const)(
    "owner-gate-%s: applies the exact evaluation once and retains the original prompt",
    async (kind) => {
      const seeded = await seedGate(kind);

      await runFlow(seeded.runId, {
        db: database.db,
        runtimeRoot: supervisor.runtimeRoot,
        executionHosts: createExecutionHosts({
          db: database.db as unknown as Db,
        }),
      });
      const [run] = await database.db
        .select()
        .from(runs)
        .where(eq(runs.id, seeded.runId));
      const evaluations = await database.db
        .select()
        .from(gateResults)
        .where(eq(gateResults.runId, seeded.runId));
      const attempts = await database.db
        .select()
        .from(nodeAttempts)
        .where(eq(nodeAttempts.runId, seeded.runId));
      const prompts = await database.db
        .select()
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, seeded.runId),
            eq(executionCommands.kind, "session.prompt"),
          ),
        );

      expect(run.status).toBe("Review");
      expect(evaluations).toHaveLength(1);
      expect(evaluations[0]).toMatchObject({
        status: "passed",
        verdict: { verdict: "pass", reasons: ["original verdict"] },
      });
      expect(attempts).toHaveLength(1);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toMatchObject({
        requestSchema: "maister.command.request.v2",
        ownerKind: "flow_node_attempt",
        ownerRef: {
          variant: kind === "skill_check" ? "gate_skill" : "gate_ai",
          nodeAttemptId: attempts[0].id,
          evaluationId: evaluations[0].id,
          gateId: "review",
          promptOrdinal: 0,
        },
        applicationState: "applied",
      });
      expect(prompts[0].requestCanonicalJson).toContain("original verdict");
      expect(prompts[0].completionAppliedAt).not.toBeNull();
    },
    60_000,
  );
  it.each([
    { kind: "ai_judgment", continuation: "resume" },
    { kind: "skill_check", continuation: "resume" },
    { kind: "ai_judgment", continuation: "fenced" },
    { kind: "skill_check", continuation: "fenced" },
  ] as const)(
    "owner-gate-$kind: SIGKILL before application recovers the original verdict ($continuation)",
    async ({ kind, continuation }) => {
      // The verdict itself crosses the 400 kB ACP chunk boundary.
      const seeded = await seedGate(kind, 1_999_983);
      const suffix = randomUUID().replaceAll("-", "");
      const trigger = `owner_pause_${suffix}`;
      const lockKey = Math.floor(Math.random() * 2_000_000_000) + 1;
      const lock = await database.pool.connect();
      let driver: ReturnType<typeof startDriver> | undefined;
      let ownerWorker: ReturnType<typeof startPromptOwnerWorker> | undefined;
      let graphWorker:
        ReturnType<typeof startFlowContinuationWorker> | undefined;

      try {
        await lock.query("SELECT pg_advisory_lock(260906, $1)", [lockKey]);
        await database.pool.query(
          `CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.run_id = '${seeded.runId}' AND NEW.status IN ('passed', 'failed') THEN PERFORM pg_advisory_xact_lock(260906, ${lockKey}); END IF; RETURN NEW; END $$`,
        );
        await database.pool.query(
          `CREATE TRIGGER ${trigger} BEFORE UPDATE ON gate_results FOR EACH ROW EXECUTE FUNCTION ${trigger}()`,
        );
        driver = startDriver(seeded.runId);
        await expect
          .poll(
            async () => {
              const waiting = await database.pool.query(
                "SELECT count(*)::int AS count FROM pg_locks WHERE locktype = 'advisory' AND classid = 260906 AND objid = $1 AND NOT granted",
                [lockKey],
              );

              if (driver?.child.exitCode !== null)
                throw new Error(driver?.output());

              return waiting.rows[0].count as number;
            },
            { timeout: 30_000, interval: 25 },
          )
          .toBe(1);
        const [before] = await database.db
          .select()
          .from(executionCommands)
          .where(
            and(
              eq(executionCommands.runId, seeded.runId),
              eq(executionCommands.kind, "session.prompt"),
            ),
          );

        expect(
          {
            state: before.state,
            applicationState: before.applicationState,
            completionAppliedAt: before.completionAppliedAt,
          },
          `${driver.output()}\n${JSON.stringify(before.lastError)}`,
        ).toMatchObject({
          state: "succeeded",
          applicationState: "applying",
          completionAppliedAt: null,
        });
        driver.child.kill("SIGKILL");
        await driver.exited;
        await lock.query("SELECT pg_advisory_unlock(260906, $1)", [lockKey]);
        const [rolledBack] = await database.db
          .select()
          .from(gateResults)
          .where(eq(gateResults.runId, seeded.runId));

        expect(rolledBack.status).toBe("running");
        ownerWorker = startPromptOwnerWorker({
          db: database.db as unknown as Db,
          owners: flowPromptOwners,
        });
        await expect
          .poll(
            async () => {
              const [command] = await database.db
                .select()
                .from(executionCommands)
                .where(eq(executionCommands.id, before.id));

              return command.applicationState;
            },
            { timeout: 45_000 },
          )
          .toBe("applied");
        const loaded = await loadRun(database.db, seeded.runId);
        const attempts = await database.db
          .select()
          .from(nodeAttempts)
          .where(eq(nodeAttempts.runId, seeded.runId));
        const node = compileManifest(loaded.manifest).nodes.get("work");

        if (!node) throw new Error("seeded graph node missing");
        const context = buildContext({
          task: loaded.task,
          run: loaded.run,
          executor: loaded.executor,
          nodeAttempts: attempts,
          projectSlug: loaded.projectSlug,
        });

        expect(
          await runNodeGates(node, attempts[0].id, loaded, context, {
            db: database.db,
            runtimeRoot: supervisor.runtimeRoot,
            worktreePath: seeded.worktreePath,
          }),
        ).toMatchObject({ ok: true });
        const evaluations = await database.db
          .select()
          .from(gateResults)
          .where(eq(gateResults.runId, seeded.runId));

        expect(evaluations).toHaveLength(1);
        expect(evaluations[0]).toMatchObject({
          id: rolledBack.id,
          status: "passed",
          verdict: { verdict: "pass", reasons: ["original verdict"] },
        });
        const prompts = await database.db
          .select()
          .from(executionCommands)
          .where(
            and(
              eq(executionCommands.runId, seeded.runId),
              eq(executionCommands.kind, "session.prompt"),
            ),
          );

        expect(prompts).toHaveLength(1);
        // The SIGKILLed transaction rolls back without recording anything, so
        // recovery must not cost an attempt. Pinned to the pre-kill count, not
        // to zero: the driver's own application is retried on its own schedule
        // and a transient failure there is in contract, so a bare `0` asserts a
        // phase this test never controls.
        expect(prompts[0]).toMatchObject({
          id: before.id,
          requestSha256: before.requestSha256,
          applicationState: "applied",
          applicationAttempts: before.applicationAttempts,
        });
        if (continuation === "fenced") {
          await database.db.transaction((tx) =>
            mintAssignment(tx as unknown as Db, {
              runId: seeded.runId,
              hostId: before.executionHostId,
              reason: "recover",
            }),
          );
          expect(
            await runNodeGates(node, attempts[0].id, loaded, context, {
              db: database.db,
              runtimeRoot: supervisor.runtimeRoot,
              worktreePath: seeded.worktreePath,
            }),
          ).toEqual({ ok: false, fenced: true });

          return;
        }
        graphWorker = startFlowContinuationWorker({
          db: database.db as unknown as Db,
          runtimeRoot: supervisor.runtimeRoot,
        });
        await expect
          .poll(
            async () => {
              const [run] = await database.db
                .select()
                .from(runs)
                .where(eq(runs.id, seeded.runId));

              return run.status;
            },
            { timeout: 45_000 },
          )
          .toBe("Review");
        expect(
          await readFile(
            path.join(seeded.worktreePath, "gate-parent-count.txt"),
            "utf8",
          ),
        ).toBe("work\n");
        await graphWorker.stop();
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
        await graphWorker?.stop();
        await ownerWorker?.stop();
        await database.pool.query(
          `DROP TRIGGER IF EXISTS ${trigger} ON gate_results`,
        );
        await database.pool.query(`DROP FUNCTION IF EXISTS ${trigger}()`);
      }
    },
    90_000,
  );
  it("application failure preserves the running gate and its live session for repair", async () => {
    const seeded = await seedGate("ai_judgment");
    const trigger = `owner_fail_${randomUUID().replaceAll("-", "")}`;

    try {
      await database.pool.query(
        `CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.run_id = '${seeded.runId}' AND NEW.status IN ('passed', 'failed') THEN RAISE EXCEPTION 'gate application unavailable'; END IF; RETURN NEW; END $$`,
      );
      await database.pool.query(
        `CREATE TRIGGER ${trigger} BEFORE UPDATE ON gate_results FOR EACH ROW EXECUTE FUNCTION ${trigger}()`,
      );
      await runFlow(seeded.runId, {
        db: database.db,
        runtimeRoot: supervisor.runtimeRoot,
        executionHosts: createExecutionHosts({
          db: database.db as unknown as Db,
        }),
      });
      const [run] = await database.db
        .select()
        .from(runs)
        .where(eq(runs.id, seeded.runId));
      const evaluations = await database.db
        .select()
        .from(gateResults)
        .where(eq(gateResults.runId, seeded.runId));
      const commands = await database.db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.runId, seeded.runId));
      const prompts = commands.filter(
        (command) => command.kind === "session.prompt",
      );

      expect(run).toMatchObject({ status: "Running", currentStepId: "work" });
      expect(evaluations).toHaveLength(1);
      expect(evaluations[0]).toMatchObject({
        status: "running",
        verdict: null,
      });
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toMatchObject({
        state: "succeeded",
        applicationState: "poisoned",
        completionAppliedAt: null,
      });
      expect(
        commands.filter((command) => command.kind === "session.delete"),
      ).toHaveLength(0);
    } finally {
      await database.pool.query(
        `DROP TRIGGER IF EXISTS ${trigger} ON gate_results`,
      );
      await database.pool.query(`DROP FUNCTION IF EXISTS ${trigger}()`);
    }
  }, 60_000);

  // --- owner-flow-crash-recover (ADR-175) ---------------------------------
  //
  // Operator Recover of a crashed AGENT node. These cases drive the REAL
  // supervisor because the defect only exists once a paid turn is in flight
  // against a live adapter: they SIGKILL the adapter process the supervisor
  // spawned, let the reconcile sweep write `Crashed`, and then call the
  // production `resumeCrashedRun` — never a stub. A mocked route suite cannot
  // host any of these assertions (its `select` ignores `WHERE` and it stubs
  // `resumeCrashedRun` outright).

  /** A separate live adapter shares the executable, but never this host's
   * process group. Crash injection must leave it able to answer real ACP. */
  async function startSiblingAdapter(): Promise<
    Readonly<{
      assertResponsive: () => Promise<void>;
      stop: () => Promise<void>;
    }>
  > {
    const invocation = invocationFromEnvironment();

    if (!invocation) throw new Error("adapter witness requires an invocation");
    const child = spawn(
      process.execPath,
      ["--import", FIXTURE_WATCHDOG, supervisor.fixturePath],
      {
        env: {
          ...process.env,
          ...(await fixtureProcessEnvironment(invocation)),
        },
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let output = "";
    let diagnostics = "";
    let failure: Error | undefined;
    let requestId = 0;
    const closed = new Promise<void>((resolve) =>
      child.once("close", () => resolve()),
    );

    child.once("error", (error: Error) => {
      failure = error;
    });
    child.stdin.on("error", (error: Error) => {
      failure = error;
    });
    child.stdout.on("data", (chunk: Buffer) => {
      output = `${output}${chunk.toString()}`.slice(-8192);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      diagnostics = `${diagnostics}${chunk.toString()}`.slice(-8192);
    });
    let identity: ProcessIdentity | undefined;
    const stop = async (): Promise<void> => {
      if (child.exitCode === null && child.signalCode === null) {
        if (identity)
          await signalInvocationProcess(invocation, identity, "SIGKILL");
        else child.kill("SIGKILL");
      }
      await closed;
    };
    const assertResponsive = async (): Promise<void> => {
      const id = ++requestId;

      await new Promise<void>((resolve, reject) =>
        child.stdin.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "initialize",
            params: { protocolVersion: 1, clientCapabilities: {} },
          })}\n`,
          (error) => (error ? reject(error) : resolve()),
        ),
      );
      await expect
        .poll(
          () => {
            if (failure) throw failure;
            if (child.exitCode !== null || child.signalCode !== null)
              throw new Error(
                `foreign adapter exited: code=${child.exitCode} signal=${child.signalCode} ${diagnostics}`,
              );

            return output
              .split("\n")
              .slice(0, -1)
              .some((line) => {
                const response: unknown = JSON.parse(line);

                return (
                  typeof response === "object" &&
                  response !== null &&
                  "id" in response &&
                  response.id === id &&
                  "result" in response
                );
              });
          },
          { timeout: 5_000, interval: 25 },
        )
        .toBe(true);
    };

    try {
      identity = (
        await registerSpawnedProcess(
          invocation,
          {
            role: "fixture",
            caseName: "N1 foreign adapter witness",
            rootRole: "test-support",
            root: null,
            bootId: invocation.id,
            logFile: null,
          },
          child,
        )
      ).identity;
      await assertResponsive();

      return { assertResponsive, stop };
    } catch (error) {
      try {
        await stop();
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          "adapter witness startup and cleanup failed",
        );
      }
      throw error;
    }
  }

  // Kill the adapter the way a host-side crash does: the supervisor survives,
  // its session goes terminal, and the ACP resume handle outlives it.
  async function crashAdapterSession(
    runId: string,
    sessionId: string,
  ): Promise<void> {
    const invocation = invocationFromEnvironment();

    if (!invocation)
      throw new Error("adapter crash injection requires an invocation");
    const captured = await captureOwnedAdapterProcess({
      invocation,
      supervisor,
      sessionId,
      expected: { runId },
    });

    await signalInvocationProcess(invocation, captured.adapter, "SIGKILL");
  }

  async function liveRunSessions(
    runId: string,
  ): Promise<SupervisorSessionRecord[]> {
    const hosts = createExecutionHosts({ db: database.db as unknown as Db });
    // Inventory is an attested read of the known host, even after this run's
    // assignment is legitimately released. It must not mint a new placement.
    const sessions = await hosts.local().listSessionsForRun(runId);

    return sessions.filter(
      (session) => session.runId === runId && session.status === "live",
    );
  }

  async function crashRunAdapters(runId: string): Promise<void> {
    const sessions = await liveRunSessions(runId);

    expect(
      sessions.length,
      "crash injection must reach a live adapter",
    ).toBeGreaterThan(0);
    for (const session of sessions)
      await crashAdapterSession(runId, session.sessionId);
  }

  async function stopRemainingRunAdapters(runId: string): Promise<void> {
    for (const session of await liveRunSessions(runId))
      await crashAdapterSession(runId, session.sessionId);
  }

  async function liveSessionCount(runId: string): Promise<number> {
    return (await liveRunSessions(runId)).length;
  }

  type CrashedAgentRun = {
    seeded: Awaited<ReturnType<typeof seedOwnerFlow>>;
    original: (typeof executionCommands)["$inferSelect"];
    crashedAttemptId: string;
    nodeAcpSessionId: string;
    crashedAssignmentId: string;
    /** Drops the `before_terminal` evidence seam. Idempotent; a no-op for
     * `before_apply`, which has no seam to drop. */
    releaseTerminalEvidence: () => Promise<void>;
  };

  // Drives a real `ai_coding`/`judge` turn, kills the web driver in the named
  // window, kills the adapter, and lets the production reconcile sweep write
  // `Crashed`. Returns the durable state Recover will be handed.
  async function crashAgentRunMidTurn(options: {
    window: "before_terminal" | "before_apply";
    nodeType?: "ai_coding" | "judge";
  }): Promise<CrashedAgentRun> {
    const nodeType = options.nodeType ?? "ai_coding";
    const seeded = await seedOwnerFlow([
      {
        id: "work",
        type: nodeType,
        action: {
          prompt: `fixture-output:${JSON.stringify({
            bytes: 0,
            text: "original action",
            // MEASURED, not assumed: after the driver is SIGKILLed the terminal
            // evidence becomes visible ~30 s later regardless of this value,
            // because the dead child's runtime-event stream claim gates ingest
            // for RUNTIME_EVENT_CLAIM_LEASE_MS. Raising this to 90 s moved the
            // measurement not at all (still 30.1 s), so the window these cases
            // depend on is the LEASE, not this delay. Left at 30 s; the guard
            // below is what protects the cases.
            terminalDelayMs: options.window === "before_terminal" ? 30_000 : 0,
          })}`,
          ...(nodeType === "judge" ? { schema: { type: "object" } } : {}),
        },
        transitions: { success: "after" },
      },
      {
        id: "after",
        type: "cli",
        action: { command: "printf 'continued\\n' >> continuation-count.txt" },
        transitions: { success: "done" },
      },
    ]);
    const trigger = `crash_recover_pause_${randomUUID().replaceAll("-", "")}`;
    const lockKey = Math.floor(Math.random() * 2_000_000_000) + 1;
    const lock = await database.pool.connect();
    let driver: ReturnType<typeof startDriver> | undefined;

    try {
      await lock.query("SELECT pg_advisory_lock(260909, $1)", [lockKey]);
      if (options.window === "before_apply") {
        await database.pool.query(
          `CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.run_id = '${seeded.runId}' AND NEW.node_id = 'work' AND OLD.action_completion IS NULL AND NEW.action_completion IS NOT NULL THEN PERFORM pg_advisory_xact_lock(260909, ${lockKey}); END IF; RETURN NEW; END $$`,
        );
        await database.pool.query(
          `CREATE TRIGGER ${trigger} BEFORE UPDATE ON node_attempts FOR EACH ROW EXECUTE FUNCTION ${trigger}()`,
        );
      }
      driver = startDriver(seeded.runId);
      await expect
        .poll(
          async () => {
            if (driver?.child.exitCode !== null)
              throw new Error(driver?.output());
            if (options.window === "before_apply") {
              const waiting = await database.pool.query(
                "SELECT count(*)::int AS count FROM pg_locks WHERE locktype = 'advisory' AND classid = 260909 AND objid = $1 AND NOT granted",
                [lockKey],
              );

              return waiting.rows[0].count as number;
            }
            const rows = await database.pool.query(
              "SELECT count(*)::int AS count FROM execution_commands WHERE run_id = $1 AND kind = 'session.prompt' AND state = 'accepted' AND transport_state = 'acknowledged'",
              [seeded.runId],
            );

            return rows.rows[0].count as number;
          },
          { timeout: 40_000, interval: 25 },
        )
        .toBe(1);
      driver.child.kill("SIGKILL");
      await driver.exited;
      await lock.query("SELECT pg_advisory_unlock(260909, $1)", [lockKey]);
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
      if (options.window === "before_apply") {
        await database.pool.query(
          `DROP TRIGGER IF EXISTS ${trigger} ON node_attempts`,
        );
        await database.pool.query(`DROP FUNCTION IF EXISTS ${trigger}()`);
      }
    }

    const [original] = await database.db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, seeded.runId),
          eq(executionCommands.kind, "session.prompt"),
        ),
      );

    if (!original) throw new Error("no owned node prompt was ever issued");

    // The `before_terminal` seam — DETERMINISTIC, not a wall clock.
    //
    // Which arm Recover takes is decided by `applyCrashedTurnEvidence`, and it
    // reads the INGESTED ledger, never the host: `reconcilePromptCommand` is
    // called without `lookupReceipt`, so it returns before any host read.
    // `reconcileStoredPromptEvidence` settles on exactly two pointers —
    // `terminal_evidence_sha256`, else `terminal_event_id` resolved to its
    // event. Hold those two at their (null) values for THIS command and the
    // crashed turn can never appear finished, however slow the host is.
    //
    // Suppressing rather than PARKING is deliberate. A trigger that blocked on
    // an advisory lock (the `before_apply` technique) would stall the shared
    // ingest worker on an open transaction, and `reconcileStoredPromptEvidence`
    // itself writes under `lockPrompt` once a terminal event exists — so the
    // recover would have queued behind the very transaction the test was
    // holding. Here the UPDATE still commits, one row affected, nothing waits.
    //
    // Scoped to the ONE crashed command id, so the turn Recover dispatches
    // afterwards settles normally and the cases that wait for `Review` are
    // untouched.
    let releaseTerminalEvidence = async (): Promise<void> => {};

    if (options.window === "before_terminal") {
      const seam = `crash_recover_seam_${randomUUID().replaceAll("-", "")}`;

      // Freeze the terminal surface COHERENTLY. Freezing only the event
      // pointers left the receipt to land against a suppressed event, and
      // `reconcileStoredPromptEvidence` correctly read that as
      // `prompt_terminal_conflict` — quarantining the turn and answering
      // `unresumable`. That is a real state, just not the one being simulated:
      // a half-frozen row is a DISAGREEING turn, not a pre-terminal one. All
      // five columns move together or the row stops being a shape production
      // can produce.
      await database.pool.query(
        `CREATE FUNCTION ${seam}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id = '${original.id}' THEN NEW.state := OLD.state; NEW.terminal_evidence_sha256 := OLD.terminal_evidence_sha256; NEW.terminal_event_id := OLD.terminal_event_id; NEW.receipt_evidence := OLD.receipt_evidence; NEW.completed_at := OLD.completed_at; END IF; RETURN NEW; END $$`,
      );
      await database.pool.query(
        `CREATE TRIGGER ${seam} BEFORE UPDATE ON execution_commands FOR EACH ROW EXECUTE FUNCTION ${seam}()`,
      );
      releaseTerminalEvidence = async () => {
        await database.pool.query(
          `DROP TRIGGER IF EXISTS ${seam} ON execution_commands`,
        );
        await database.pool.query(`DROP FUNCTION IF EXISTS ${seam}()`);
      };
    }

    // Fault the exact adapter, then observe its host session becoming terminal.
    // A sibling using the same executable remains outside this run's scope.
    await crashRunAdapters(seeded.runId);
    await expect
      .poll(async () => liveSessionCount(seeded.runId), {
        timeout: 60_000,
        interval: 500,
      })
      .toBe(0);

    // Age the run past MAISTER_RECONCILE_GRACE_SECONDS the way the existing
    // prompt-owner fixture does — the grace anchor is the more recent of
    // resume_started_at and the latest attempt's started_at.
    await database.pool.query(
      "UPDATE node_attempts SET started_at = now() - interval '1 hour' WHERE run_id = $1",
      [seeded.runId],
    );
    await database.pool.query(
      "UPDATE runs SET resume_started_at = NULL WHERE id = $1",
      [seeded.runId],
    );

    await runReconcileSweep({
      db: database.db,
      executionHosts: createExecutionHosts({
        db: database.db as unknown as Db,
      }),
    });

    // ADR-177 removed the sweep's ability to manufacture a Crashed run in
    // EITHER of this fixture's windows, and in both cases that is the contract
    // working rather than a regression:
    //
    //   `before_apply`    the turn FINISHED and only its owner application is
    //                     outstanding. Crashing there is precisely the "a run
    //                     is crashed while its result is still on its way"
    //                     defect ADR-177 exists to remove.
    //   `before_terminal` the fixture kills the ADAPTER, so the host records an
    //                     ORDINARY failure — `completeAsync`'s catch writes
    //                     `rejected` for any errored turn. Only the `turn_lost`
    //                     REASON marks a lost turn, and reading every rejection
    //                     as one is what crashed healthy runs. The command here
    //                     is left un-terminalized by the suppression trigger,
    //                     so nothing settles it either.
    //
    // These cases are about RECOVER, not about how the run reached `Crashed`,
    // so the fixture now produces that state directly — and asserts the sweep's
    // (correct) refusal on the way, which is worth more than the old
    // `crashed >= 1`.
    //
    // Read from the RUN, never from the sweep's `crashed` counter: that counter
    // is sweep-WIDE, and by the time this fixture runs the file has seeded dozens
    // of other runs in the same database, several of which this sweep crashes
    // legitimately. A skip writes nothing at all, so `Running` is its signature.
    const [afterSweep] = await database.db
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, seeded.runId));

    expect(
      afterSweep.status,
      "ADR-177: neither window is a lost turn, so the sweep must not crash THIS run",
    ).toBe("Running");

    const { crashRunningRun } = await import("@/lib/runs/state-transitions");
    const crashResult = await crashRunningRun(seeded.runId, "worktree-gone", {
      db: database.db as unknown as Db,
    });

    expect(crashResult.ok).toBe(true);
    const [crashed] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, seeded.runId));

    expect(crashed).toMatchObject({
      status: "Crashed",
      resumeTargetStepId: "work",
    });
    const [attempt] = await database.db
      .select()
      .from(nodeAttempts)
      .where(eq(nodeAttempts.runId, seeded.runId));
    const [session] = await database.db
      .select()
      .from(runSessions)
      .where(eq(runSessions.runId, seeded.runId));

    // The resume handle outlives the process, which is what makes the run
    // recoverable at all.
    expect(session.acpSessionId).toBeTruthy();
    if (!original.executionAssignmentId)
      throw new Error("the crashed prompt carries no assignment");

    return {
      seeded,
      original,
      crashedAttemptId: attempt.id,
      nodeAcpSessionId: session.acpSessionId as string,
      crashedAssignmentId: original.executionAssignmentId,
      releaseTerminalEvidence,
    };
  }

  // ADR-175 gives Recover TWO arms and `applyCrashedTurnEvidence` picks between
  // them: a turn the host already finished takes the applied-evidence
  // continuation, which re-enters WITHOUT `crashResume` and therefore releases
  // the intent marker (`4277a50c`); only a turn with no terminal evidence takes
  // the crash-resume arm these cases are about. Nothing in the assertions below
  // distinguishes the two, so an outlasted `before_terminal` window turns them
  // into a test of the other arm — which is what "expected null not to be null"
  // and the missing `session.create` actually were. Pin the arm.
  //
  // The window is ~30 s wide and fixed by the runtime-event stream-claim lease
  // the dead driver still holds — NOT by the fixture's `terminalDelayMs`, which
  // was measured to move it not at all. So this cannot be widened away; what it
  // can do is make an outlasted window fail by NAME instead of as a confusing
  // assertion mismatch three lines later.
  async function assertCrashResumeArmIsUnderTest(runId: string): Promise<void> {
    const [withEvidence] = await database.db
      .select({ id: executionCommands.id })
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, runId),
          eq(executionCommands.kind, "session.prompt"),
          isNotNull(executionCommands.terminalEvidenceSha256),
        ),
      );

    expect(
      withEvidence,
      "the crashed turn ALREADY carries terminal evidence, so this recover takes " +
        "the applied-evidence arm, not the crash-resume arm this case is about — " +
        "the `before_terminal` window was outlasted; raise it rather than " +
        "relaxing the assertions below",
    ).toBeUndefined();
  }

  it("owner-flow-crash-recover: a crashed agent node recovers to a terminal state with one new prompt under the new epoch", async () => {
    const crashedRun = await crashAgentRunMidTurn({
      window: "before_terminal",
    });
    let ownerWorker: ReturnType<typeof startPromptOwnerWorker> | undefined;
    let continuation:
      ReturnType<typeof startFlowContinuationWorker> | undefined;

    try {
      await assertCrashResumeArmIsUnderTest(crashedRun.seeded.runId);

      const result = await resumeCrashedRun(crashedRun.seeded.runId, {
        db: database.db,
        executionHosts: createExecutionHosts({
          db: database.db as unknown as Db,
        }),
      });

      expect(result).toEqual({ state: "resumed" });
      ownerWorker = startPromptOwnerWorker({
        db: database.db as unknown as Db,
        owners: flowPromptOwners,
      });
      continuation = startFlowContinuationWorker({
        db: database.db as unknown as Db,
        runtimeRoot: supervisor.runtimeRoot,
      });

      // The discriminating observable, asserted before the terminal state: a
      // prompt admitted under the NEW assignment. Unfixed, the recover arm
      // prompts under the RETIRED epoch, `admitNodePrompt` refuses it
      // (`prompt_owner_invariant` / `node_admission_generation`), the driver
      // treats the refusal as a yield, and this count stays 0 forever.
      await expect
        .poll(
          async () => {
            const rows = await database.pool.query(
              "SELECT count(*)::int AS count FROM execution_commands c JOIN runs r ON r.id = c.run_id WHERE c.run_id = $1 AND c.kind = 'session.prompt' AND c.execution_assignment_id = r.execution_assignment_id",
              [crashedRun.seeded.runId],
            );

            return rows.rows[0].count as number;
          },
          // Generous on purpose: this poll waits on a real adapter spawn plus a
          // paid turn, which is ~60 s idle — a tighter budget makes the BUDGET
          // the thing that fails under lane load, not the behaviour. The
          // assertion itself is unchanged and still exact.
          { timeout: 150_000, interval: 250 },
        )
        .toBe(1);
      await expect
        .poll(
          async () => {
            const [run] = await database.db
              .select()
              .from(runs)
              .where(eq(runs.id, crashedRun.seeded.runId));

            return run.status;
          },
          { timeout: 150_000, interval: 250 },
        )
        .toBe("Review");

      const [run] = await database.db
        .select()
        .from(runs)
        .where(eq(runs.id, crashedRun.seeded.runId));

      expect(run.executionAssignmentId).not.toBe(
        crashedRun.crashedAssignmentId,
      );
      const prompts = await database.db
        .select()
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, crashedRun.seeded.runId),
            eq(executionCommands.kind, "session.prompt"),
          ),
        );

      // Exactly ONE new prompt, under the NEW epoch — the fence is satisfied
      // by construction, not relaxed.
      expect(
        prompts.filter(
          (command) =>
            command.executionAssignmentId === crashedRun.crashedAssignmentId,
        ),
      ).toHaveLength(1);
      expect(
        prompts.filter(
          (command) =>
            command.executionAssignmentId === run.executionAssignmentId,
        ),
      ).toHaveLength(1);

      const attempts = await database.db
        .select()
        .from(nodeAttempts)
        .where(
          and(
            eq(nodeAttempts.runId, crashedRun.seeded.runId),
            eq(nodeAttempts.nodeId, "work"),
          ),
        );
      const closed = attempts.find(
        (attempt) => attempt.id === crashedRun.crashedAttemptId,
      );

      expect(closed).toMatchObject({
        status: "Reworked",
        decision: "crash_recover",
      });
      expect(closed?.endedAt).not.toBeNull();
      expect(attempts).toHaveLength(2);
    } finally {
      // The seam only has to outlive the recover's evidence read; dropping it
      // here keeps the trigger off `execution_commands` for the rest of the file.
      await crashedRun.releaseTerminalEvidence();
      await continuation?.stop();
      await ownerWorker?.stop();
    }
  }, 420_000);

  it("owner-flow-crash-recover: agreeing terminal evidence is applied with no second prompt", async () => {
    const crashedRun = await crashAgentRunMidTurn({ window: "before_apply" });
    let ownerWorker: ReturnType<typeof startPromptOwnerWorker> | undefined;
    let continuation:
      ReturnType<typeof startFlowContinuationWorker> | undefined;

    try {
      // The crashed turn already produced its terminal receipt; only the
      // owner application was lost. Recover must NOT buy that turn twice.
      expect(crashedRun.original.state).toBe("succeeded");
      expect(crashedRun.original.applicationState).not.toBe("applied");

      ownerWorker = startPromptOwnerWorker({
        db: database.db as unknown as Db,
        owners: flowPromptOwners,
      });
      const result = await resumeCrashedRun(crashedRun.seeded.runId, {
        db: database.db,
        executionHosts: createExecutionHosts({
          db: database.db as unknown as Db,
        }),
      });

      expect(result).toEqual({ state: "resumed" });
      // ADR-175: this arm re-enters the graph WITHOUT `crashResume`, so
      // `runGraph`'s CAS-clear of the intent marker never fires and the arm has
      // to release it itself. Left set, `classifyRunReconcile` reads this run's
      // NEXT, unrelated crash as an unclaimed recover intent and re-dispatches a
      // paid turn with no operator decision — the `Crashed` row an operator is
      // supposed to answer never appears.
      const [afterApply] = await database.db
        .select()
        .from(runs)
        .where(eq(runs.id, crashedRun.seeded.runId));

      expect(afterApply.resumeStartedAt).toBeNull();
      continuation = startFlowContinuationWorker({
        db: database.db as unknown as Db,
        runtimeRoot: supervisor.runtimeRoot,
      });
      await expect
        .poll(
          async () => {
            const [run] = await database.db
              .select()
              .from(runs)
              .where(eq(runs.id, crashedRun.seeded.runId));

            return run.status;
          },
          { timeout: 150_000, interval: 250 },
        )
        .toBe("Review");

      const prompts = await database.db
        .select()
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, crashedRun.seeded.runId),
            eq(executionCommands.kind, "session.prompt"),
          ),
        );

      // Per ATTEMPT, not per run: the crashed attempt must never be prompted
      // a second time.
      expect(
        prompts.filter(
          (command) =>
            command.ownerRef?.variant === "node" &&
            command.ownerRef.nodeAttemptId === crashedRun.crashedAttemptId,
        ),
      ).toHaveLength(1);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toMatchObject({
        id: crashedRun.original.id,
        applicationState: "applied",
      });
      expect(prompts[0].completionAppliedAt).not.toBeNull();
      expect(
        await readFile(
          path.join(crashedRun.seeded.worktreePath, "continuation-count.txt"),
          "utf8",
        ),
      ).toBe("continued\n");
    } finally {
      await continuation?.stop();
      await ownerWorker?.stop();
    }
  }, 420_000);

  it("owner-flow-crash-recover: the recovered dispatch resumes the node's own handle, never a substep's", async () => {
    const crashedRun = await crashAgentRunMidTurn({
      window: "before_terminal",
    });
    const substepHandle = `acp-substep-${randomUUID()}`;

    // After a crash every incarnation is terminal, so `loadActiveRunSession`'s
    // liveness key ties false for every row and the remaining two keys decide.
    // Assert that precondition rather than assuming the adapter kill produced
    // it — without it the node's own row would win on liveness and this case
    // would pass for the wrong reason.
    await database.pool.query(
      "UPDATE run_session_incarnations SET state = 'crashed' WHERE run_session_id IN (SELECT id FROM run_sessions WHERE run_id = $1)",
      [crashedRun.seeded.runId],
    );

    // SEEDED, and deliberately so: a gate substep session is written by
    // `gates-exec`, whose own dispatch would have to reach a live adapter to
    // produce one here. What this pins is the CONSTRAINT — a finished substep
    // row that is newer and carries a handle must never be selected as the
    // node's resume source — not the path that creates it.
    await database.pool.query(
      `INSERT INTO run_sessions (id, run_id, session_name, acp_session_id, capability_agent, runner_id, runner_resolution_tier, runner_snapshot, created_at, updated_at)
         SELECT $1, run_id, 'gate-review', $2, capability_agent, runner_id, runner_resolution_tier, runner_snapshot, now(), now() + interval '1 second'
         FROM run_sessions WHERE run_id = $3 LIMIT 1`,
      [randomUUID(), substepHandle, crashedRun.seeded.runId],
    );

    // The hazard is real, not hypothetical: the newest row now outranks the
    // node's own, so any resolution that reads the run's active session
    // resumes a finished gate's context.
    const ranked = await loadActiveRunSession(
      database.db,
      crashedRun.seeded.runId,
    );

    expect(ranked?.acpSessionId).toBe(substepHandle);
    await assertCrashResumeArmIsUnderTest(crashedRun.seeded.runId);

    const result = await resumeCrashedRun(crashedRun.seeded.runId, {
      db: database.db,
      executionHosts: createExecutionHosts({
        db: database.db as unknown as Db,
      }),
    });

    // The recover has read the evidence state; the seam has done its job.
    await crashedRun.releaseTerminalEvidence();
    expect(result).toEqual({ state: "resumed" });
    const [run] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, crashedRun.seeded.runId));
    const creates = await database.db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, crashedRun.seeded.runId),
          eq(executionCommands.kind, "session.create"),
        ),
      );
    // Select by the run's CURRENT assignment rather than by row order: the
    // query is unordered, so `at(-1)` picks an arbitrary one of the two
    // creates this run now has.
    const recovered = creates.find(
      (command) => command.executionAssignmentId === run.executionAssignmentId,
    );

    expect(recovered).toBeDefined();

    expect(recovered?.payload).toMatchObject({
      resumeSessionId: crashedRun.nodeAcpSessionId,
    });
    expect(recovered?.payload?.resumeSessionId).not.toBe(substepHandle);
  }, 420_000);

  it("owner-flow-crash-recover: the committed intent recovers without a second click, and a concurrent recover is refused", async () => {
    const crashedRun = await crashAgentRunMidTurn({
      window: "before_terminal",
    });
    let continuation:
      ReturnType<typeof startFlowContinuationWorker> | undefined;

    try {
      await assertCrashResumeArmIsUnderTest(crashedRun.seeded.runId);

      // Stand in for a web death between the Phase-1 commit and the dispatch:
      // the durable row set is byte-identical, because the injected runFlow
      // is the LAST thing the arm does.
      const result = await resumeCrashedRun(crashedRun.seeded.runId, {
        db: database.db,
        executionHosts: createExecutionHosts({
          db: database.db as unknown as Db,
        }),
        runFlow: () => {
          /* the process died here */
        },
      });

      expect(result).toEqual({ state: "resumed" });
      const [afterClaim] = await database.db
        .select()
        .from(runs)
        .where(eq(runs.id, crashedRun.seeded.runId));

      // The recovery predicate, named exactly.
      expect(afterClaim).toMatchObject({
        status: "Running",
        currentStepId: "work",
      });
      expect(afterClaim.resumeStartedAt).not.toBeNull();

      // A second operator click must be refused while the first claim stands.
      await expect(
        resumeCrashedRun(crashedRun.seeded.runId, {
          db: database.db,
          executionHosts: createExecutionHosts({
            db: database.db as unknown as Db,
          }),
          runFlow: () => {
            throw new Error("a second recover must never dispatch");
          },
        }),
      ).resolves.toEqual({ state: "conflict" });

      // No second click: the reconcile sweep owns the committed intent. Age the
      // claim past MAISTER_RECONCILE_GRACE_SECONDS first — inside grace a freshly
      // claimed recover is deliberately protected from the sweep, so sweeping
      // immediately would (correctly) skip it.
      await database.pool.query(
        "UPDATE runs SET resume_started_at = now() - interval '1 hour' WHERE id = $1",
        [crashedRun.seeded.runId],
      );
      await database.pool.query(
        "UPDATE node_attempts SET started_at = now() - interval '1 hour' WHERE run_id = $1",
        [crashedRun.seeded.runId],
      );
      const sweep = await runReconcileSweep({
        db: database.db,
        executionHosts: createExecutionHosts({
          db: database.db as unknown as Db,
        }),
      });

      // Classified and COUNTED, not silently skipped and not re-crashed.
      expect(sweep.crashRecoverReentered).toBe(1);
      expect(sweep.crashed).toBe(0);

      // The continuation worker starts only AFTER the sweep has been measured.
      // Since ADR-176 it serves this same committed intent on its ~1 s idle
      // wake, so starting it before the sweep let it win by design and the
      // sweep counted zero — `expected +0 to be 1`. This case is about the
      // SWEEP's arm (see the comment above); the worker is here only to carry
      // the re-entered run to `Review`. The assertion is unchanged.
      continuation = startFlowContinuationWorker({
        db: database.db as unknown as Db,
        runtimeRoot: supervisor.runtimeRoot,
      });
      await expect
        .poll(
          async () => {
            const [run] = await database.db
              .select()
              .from(runs)
              .where(eq(runs.id, crashedRun.seeded.runId));

            return run.status;
          },
          { timeout: 150_000, interval: 250 },
        )
        .toBe("Review");
    } finally {
      await crashedRun.releaseTerminalEvidence();
      await continuation?.stop();
    }
  }, 420_000);

  it("owner-flow-crash-recover: a coordinator crashed mid-wait re-enters its wait gate, not a new turn", async () => {
    const parent = await seedOwnerFlow(
      [
        {
          id: "coordinate",
          type: "orchestrator",
          action: {
            prompt: 'fixture-output:{"bytes":0,"text":"coordinator turn"}',
          },
          transitions: { success: "done" },
        },
      ],
      { engineMin: "1.6.0" },
    );
    const child = await seedOwnerFlow([
      {
        id: "child",
        type: "cli",
        action: { command: "true" },
        transitions: { success: "done" },
      },
    ]);

    await database.db
      .update(runs)
      .set({ parentRunId: parent.runId })
      .where(eq(runs.id, child.runId));
    // A real coordinator park: the production graph delegates and parks.
    await runFlow(parent.runId, {
      db: database.db as unknown as Db,
      runtimeRoot: supervisor.runtimeRoot,
    });

    const [parked] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, parent.runId));

    expect(parked.status).toBe("WaitingOnChildren");
    // The child is deliberately left unrun, so it stays unsettled.
    const promptsBefore = await database.db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, parent.runId),
          eq(executionCommands.kind, "session.prompt"),
        ),
      );
    const childrenBefore = await database.db
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.parentRunId, parent.runId));

    // The production crash transition reconcile itself uses. Reaching it
    // through the sweep needs an `orphaned-orchestrator` (a parent whose own
    // coordinator is gone), which would say nothing extra about the recover
    // arm — so the same writer is invoked directly, with a stale
    // `resume_requested_at` to pin trap 3: `crashWaitingOnChildren` leaves
    // that column as-is, so a capacity-deferred coordinator carries it into
    // `Crashed` and the continuation worker would immediately re-wake a run
    // parked back without clearing it.
    await database.db
      .update(runs)
      .set({ resumeRequestedAt: new Date() })
      .where(eq(runs.id, parent.runId));
    const { crashWaitingOnChildren } =
      await import("@/lib/runs/state-transitions");

    await crashWaitingOnChildren(parent.runId, "agent-session-gone", {
      db: database.db as unknown as Db,
    });

    const result = await resumeCrashedRun(parent.runId, {
      db: database.db,
      executionHosts: createExecutionHosts({
        db: database.db as unknown as Db,
      }),
    });

    // The run really was handed back, so the recover succeeded — but it is
    // `WaitingOnChildren`, and the body must say so rather than `Running`.
    expect(result).toEqual({
      state: "resumed",
      runStatus: "WaitingOnChildren",
    });
    expect(recoverHttpResponse(result)).toEqual({
      httpStatus: 200,
      body: { ok: true, state: "resumed", runStatus: "WaitingOnChildren" },
    });

    const [reparked] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, parent.runId));

    expect(reparked.status).toBe("WaitingOnChildren");
    expect(reparked.currentStepId).toBe("coordinate");
    expect(reparked.resumeRequestedAt).toBeNull();
    expect(reparked.resumeStartedAt).toBeNull();

    const promptsAfter = await database.db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, parent.runId),
          eq(executionCommands.kind, "session.prompt"),
        ),
      );
    const childrenAfter = await database.db
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.parentRunId, parent.runId));

    // Zero new coordinator prompts and zero new children: prompting a
    // waiting coordinator would re-delegate work that is still running.
    expect(promptsAfter).toHaveLength(promptsBefore.length);
    expect(childrenAfter).toHaveLength(childrenBefore.length);

    // The parked attempt survives as `NeedsInput` — the crash-recover close
    // is guarded on `status = 'Running'` precisely so the all-settled arm can
    // still reuse the row `resumingThisNode` needs.
    const attempts = await database.db
      .select()
      .from(nodeAttempts)
      .where(eq(nodeAttempts.runId, parent.runId));

    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      status: "NeedsInput",
      decision: null,
    });
  }, 180_000);

  async function assertNodeCrashSettlement(
    interleaving: "unparked" | "park-before-prepare" | "park-after-prepare",
  ): Promise<void> {
    const seeded = await seedOwnerFlow([
      {
        id: "work",
        type: "ai_coding",
        action: {
          prompt: `fixture-output:${JSON.stringify({
            bytes: 0,
            text: "original action",
            terminalDelayMs: 5_000,
          })}`,
        },
        transitions: { success: "done" },
      },
    ]);
    const hosts = createExecutionHosts({ db: database.db as unknown as Db });
    const originalPrepare = nodePromptOwner.prepareNodePrompt;
    let projectedPermissionId: string | undefined;
    const prepare = vi
      .spyOn(nodePromptOwner, "prepareNodePrompt")
      .mockImplementation(async (input) => {
        if (
          input.ref.runId !== seeded.runId ||
          input.command.state !== "failed" ||
          interleaving === "unparked"
        )
          return originalPrepare(input);
        // Inject only the delivery schedule. The event uses the production
        // permission projector and the crash is a real supervisor child death.
        const projectPermission = async (): Promise<void> => {
          const { client } = await hosts.executionFor(seeded.runId, {
            assignmentId: input.ref.assignmentId,
          });

          await handleFlowPermission({
            db: input.db,
            client,
            owner: {
              variant: "node",
              nodeAttemptId: input.ref.nodeAttemptId,
              promptOrdinal: input.ref.promptOrdinal,
            },
            hostSessionId: input.command.targetSessionId!,
            stepId: "work",
            prompt: "Approve read?",
            event: {
              type: "session.permission_request",
              sessionId: input.command.targetSessionId!,
              monotonicId: 1,
              requestId: "delayed-before-crash",
              options: [
                { optionId: "allow", name: "Allow", kind: "allow_once" },
              ],
              toolCall: {
                toolCallId: "delayed-tool",
                title: "Read",
                kind: "read",
              },
            },
          });
          const [permission] = await database.db
            .select()
            .from(hitlRequests)
            .where(eq(hitlRequests.runId, seeded.runId));

          projectedPermissionId = permission.id;
        };

        if (interleaving === "park-before-prepare") await projectPermission();
        const prepared = await originalPrepare(input);

        if (interleaving === "park-after-prepare") await projectPermission();

        return prepared;
      });
    const driver = runFlow(seeded.runId, {
      db: database.db,
      runtimeRoot: supervisor.runtimeRoot,
      executionHosts: hosts,
    }).catch(() => undefined);
    let primaryFailure: unknown;

    try {
      await expect
        .poll(
          async () => {
            const rows = await database.pool.query(
              "SELECT count(*)::int AS count FROM execution_commands WHERE run_id = $1 AND kind = 'session.prompt' AND state = 'accepted' AND transport_state = 'acknowledged'",
              [seeded.runId],
            );

            return rows.rows[0].count as number;
          },
          { timeout: 30_000, interval: 25 },
        )
        .toBe(1);
      const permissions = await database.db
        .select({ id: hitlRequests.id })
        .from(hitlRequests)
        .where(eq(hitlRequests.runId, seeded.runId));

      expect(permissions).toHaveLength(0);
      await crashRunAdapters(seeded.runId);
      await expect
        .poll(
          async () => {
            const [run] = await database.db
              .select({ status: runs.status })
              .from(runs)
              .where(eq(runs.id, seeded.runId));

            return run?.status === "Failed" || run?.status === "Crashed"
              ? run.status
              : null;
          },
          { timeout: 30_000, interval: 25 },
        )
        .toMatch(/^(Failed|Crashed)$/);
      const [terminal] = await database.db
        .select({ status: runs.status })
        .from(runs)
        .where(eq(runs.id, seeded.runId));

      expect(terminal.status).toBe("Crashed");
      if (interleaving !== "unparked") {
        expect(projectedPermissionId).toBeDefined();
        const [permission] = await database.db
          .select()
          .from(hitlRequests)
          .where(eq(hitlRequests.id, projectedPermissionId!));

        expect(permission.respondedAt).not.toBeNull();
        expect(permission.response).toBeNull();
      }
      const [crash] = await database.db
        .select({ payload: domainEvents.payload })
        .from(domainEvents)
        .where(
          and(
            eq(domainEvents.runId, seeded.runId),
            eq(domainEvents.kind, "run.crashed"),
          ),
        );
      const [closed] = await database.db
        .select({
          status: nodeAttempts.status,
          errorCode: nodeAttempts.errorCode,
          actionCompletion: nodeAttempts.actionCompletion,
        })
        .from(nodeAttempts)
        .where(eq(nodeAttempts.runId, seeded.runId));

      expect(crash?.payload.reason).toBe("session-crashed");
      expect(closed).toMatchObject({
        status: "Reworked",
        errorCode: "CRASH",
        actionCompletion: null,
      });
      const [failedPrompt] = await database.db
        .select({
          id: executionCommands.id,
          state: executionCommands.state,
          applicationState: executionCommands.applicationState,
          terminalEventId: executionCommands.terminalEventId,
          hostSessionId: executionCommands.targetSessionId,
        })
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, seeded.runId),
            eq(executionCommands.kind, "session.prompt"),
          ),
        );
      const [promptTerminal] = await database.db
        .select({
          streamId: executionEvents.eventStreamId,
          sequence: executionEvents.hostSequence,
        })
        .from(executionEvents)
        .where(eq(executionEvents.id, failedPrompt.terminalEventId!));
      const [childCrash] = await database.db
        .select({
          id: executionEvents.id,
          streamId: executionEvents.eventStreamId,
          sequence: executionEvents.hostSequence,
        })
        .from(executionEvents)
        .where(
          and(
            eq(executionEvents.runId, seeded.runId),
            eq(executionEvents.hostSessionId, failedPrompt.hostSessionId!),
            eq(executionEvents.eventType, "session.crashed"),
            eq(executionEvents.ingestDisposition, "accepted"),
          ),
        );

      expect(childCrash?.streamId).toBe(promptTerminal.streamId);
      expect(childCrash?.sequence).toBeLessThan(promptTerminal.sequence!);
      expect(failedPrompt).toMatchObject({
        state: "failed",
        applicationState: "applied",
      });
      const recovery = await resumeCrashedRun(seeded.runId, {
        db: database.db,
        executionHosts: hosts,
      });

      expect(recovery).toEqual({ state: "resumed" });
      await expect
        .poll(
          async () => {
            const [run] = await database.db
              .select({ status: runs.status })
              .from(runs)
              .where(eq(runs.id, seeded.runId));

            return run.status;
          },
          { timeout: 30_000, interval: 50 },
        )
        .toBe("Review");
      const prompts = await database.db
        .select({ id: executionCommands.id })
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, seeded.runId),
            eq(executionCommands.kind, "session.prompt"),
          ),
        );

      expect(prompts).toHaveLength(2);
      const attempts = await database.db
        .select({ status: nodeAttempts.status })
        .from(nodeAttempts)
        .where(eq(nodeAttempts.runId, seeded.runId));

      expect(attempts.map((attempt) => attempt.status).sort()).toEqual([
        "Reworked",
        "Succeeded",
      ]);
      const [originalPrompt] = await database.db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.id, failedPrompt.id));
      const incarnations = await database.db
        .select({ id: runSessionIncarnations.id })
        .from(runSessionIncarnations)
        .where(eq(runSessionIncarnations.runId, seeded.runId));
      const originalIncarnationId = originalPrompt.ownerRef?.incarnationId;
      const successor = incarnations.find(
        (incarnation) => incarnation.id !== originalIncarnationId,
      );

      if (!originalIncarnationId || !successor || !originalPrompt.ownerRef)
        throw new Error("N1 recovery did not bind distinct incarnations");
      expect(
        await childCrashPrecededTerminal(
          database.db as unknown as Db,
          originalPrompt,
        ),
      ).not.toBeNull();
      expect(
        await childCrashPrecededTerminal(database.db as unknown as Db, {
          ...originalPrompt,
          ownerRef: {
            ...originalPrompt.ownerRef,
            incarnationId: successor.id,
          },
        }),
      ).toBeNull();
      await database.db.transaction(async (tx) => {
        // Lifecycle projection may lag prompt settlement; immutable host/session
        // identity still proves this crash without a projected event binding.
        await tx
          .update(executionEvents)
          .set({ runSessionIncarnationId: null })
          .where(eq(executionEvents.id, childCrash.id));
        expect(
          await childCrashPrecededTerminal(tx as unknown as Db, originalPrompt),
        ).not.toBeNull();
        // Inject a contradictory canonical binding, then restore it in this
        // transaction. This is an evidence-reader control, not a wire race.
        await tx
          .update(executionEvents)
          .set({ runSessionIncarnationId: successor.id })
          .where(eq(executionEvents.id, childCrash.id));
        expect(
          await childCrashPrecededTerminal(tx as unknown as Db, originalPrompt),
        ).toBeNull();
        await tx
          .update(executionEvents)
          .set({
            runSessionIncarnationId: originalIncarnationId,
          })
          .where(eq(executionEvents.id, childCrash.id));
      });
    } catch (error) {
      primaryFailure = error;
      throw error;
    } finally {
      const failures: unknown[] = [];

      for (const release of [
        () => stopRemainingRunAdapters(seeded.runId),
        () => driver,
      ]) {
        try {
          await release();
        } catch (error) {
          failures.push(error);
        }
      }
      prepare.mockRestore();
      if (failures.length > 0)
        throw new AggregateError(
          primaryFailure === undefined
            ? failures
            : [primaryFailure, ...failures],
          "Node crash fixture and cleanup failed",
        );
    }
  }

  it.each(["unparked", "park-before-prepare", "park-after-prepare"] as const)(
    "N1: child death during a node prompt settles %s without losing the crash",
    assertNodeCrashSettlement,
    90_000,
  );

  it("N1: a task-level prompt failure remains Failed without crash evidence", async () => {
    const seeded = await seedOwnerFlow([
      {
        id: "work",
        type: "ai_coding",
        action: {
          prompt: 'fixture-output:{"failMessage":"fixture task failure"}',
        },
        transitions: { success: "done" },
      },
    ]);

    await runFlow(seeded.runId, {
      db: database.db,
      runtimeRoot: supervisor.runtimeRoot,
      executionHosts: createExecutionHosts({
        db: database.db as unknown as Db,
      }),
    }).catch(() => undefined);
    const [run] = await database.db
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, seeded.runId));
    const prompts = await database.db
      .select({ id: executionCommands.id })
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, seeded.runId),
          eq(executionCommands.kind, "session.prompt"),
        ),
      );
    const [crash] = await database.db
      .select({ id: executionEvents.id })
      .from(executionEvents)
      .where(
        and(
          eq(executionEvents.runId, seeded.runId),
          eq(executionEvents.eventType, "session.crashed"),
          eq(executionEvents.ingestDisposition, "accepted"),
        ),
      );

    expect(run.status).toBe("Failed");
    expect(prompts).toHaveLength(1);
    expect(crash).toBeUndefined();
  }, 90_000);

  it("N1: a held crash frame keeps the later failed terminal behind the stream gap", async () => {
    await stopRuntimeEventConsumers();
    const proxy = await startSupervisorFaultProxy(supervisor.url);
    const restoreProxy = useRealSupervisorUrl(proxy.url);
    const held = proxy.arm(
      {
        caseId: `n1-held-crash-${randomUUID()}`,
        method: "GET",
        path: /^\/runtime-events$/,
        eventType: "session.crashed",
      },
      "hold-events",
    );

    resetRegistrarStateForTests();
    resetResolverForTests();
    const seeded = await seedOwnerFlow([
      {
        id: "work",
        type: "ai_coding",
        action: {
          prompt:
            'fixture-output:{"bytes":0,"text":"late","terminalDelayMs":5000}',
        },
        transitions: { success: "done" },
      },
    ]);
    const driver = runFlow(seeded.runId, {
      db: database.db,
      runtimeRoot: supervisor.runtimeRoot,
      executionHosts: createExecutionHosts({
        db: database.db as unknown as Db,
      }),
    }).catch(() => undefined);
    let released = false;
    let sibling: Awaited<ReturnType<typeof startSiblingAdapter>> | undefined;
    let primaryFailure: unknown;

    try {
      sibling = await startSiblingAdapter();
      await expect
        .poll(
          async () => {
            const [command] = await database.db
              .select({
                state: executionCommands.state,
                transportState: executionCommands.transportState,
              })
              .from(executionCommands)
              .where(
                and(
                  eq(executionCommands.runId, seeded.runId),
                  eq(executionCommands.kind, "session.prompt"),
                ),
              );

            return (
              command?.state === "accepted" &&
              command.transportState === "acknowledged"
            );
          },
          { timeout: 30_000, interval: 25 },
        )
        .toBe(true);
      await crashRunAdapters(seeded.runId);
      await sibling.assertResponsive();
      const crashFrame = await held.awaitReached(15_000);

      await expect
        .poll(
          async () => {
            const [gap] = await database.db
              .select({ id: executionEvents.id })
              .from(executionEvents)
              .where(
                and(
                  eq(executionEvents.runId, seeded.runId),
                  eq(executionEvents.eventType, "session.command"),
                  eq(executionEvents.ingestDisposition, "pending_gap"),
                ),
              );

            return Boolean(gap);
          },
          { timeout: 15_000, interval: 25 },
        )
        .toBe(true);
      const [before] = await database.db
        .select({ status: runs.status })
        .from(runs)
        .where(eq(runs.id, seeded.runId));

      expect(before.status).toBe("Running");
      expect(crashFrame.sequence).not.toBeNull();
      held.release();
      released = true;
      await expect
        .poll(
          async () => {
            const [run] = await database.db
              .select({ status: runs.status })
              .from(runs)
              .where(eq(runs.id, seeded.runId));

            return run.status;
          },
          { timeout: 30_000, interval: 25 },
        )
        .toBe("Crashed");
    } catch (error) {
      primaryFailure = error;
      throw error;
    } finally {
      const failures: unknown[] = [];
      const releases: ReadonlyArray<() => Promise<unknown>> = [
        async () => {
          if (held.observations.length > 0 && !released) held.release();
        },
        () => stopRemainingRunAdapters(seeded.runId),
        async () => sibling?.stop(),
        () => driver,
        () => proxy.close(),
      ];

      for (const release of releases) {
        try {
          await release();
        } catch (error) {
          failures.push(error);
        }
      }
      restoreProxy();
      resetRegistrarStateForTests();
      resetResolverForTests();
      if (failures.length > 0)
        throw new AggregateError(
          primaryFailure === undefined
            ? failures
            : [primaryFailure, ...failures],
          "Held crash fixture and cleanup failed",
        );
    }
  }, 90_000);
});
