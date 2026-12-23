import type { NativeHost } from "#darwin-host";
import type { Db } from "@/lib/execution-host/db";
import type { ProjectionWorker } from "@/lib/execution-host/events/projection-worker";
import type { taskLaunchV2Preview } from "@/lib/tasks/launch-v2";

import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { and, asc, eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";

import { bootNativeHost, reopenNativeReceiptHost } from "#darwin-host";
import { POST as dropRunRoute } from "@/app/api/runs/[runId]/drop/route";
import { GET as options } from "@/app/api/task-launch-intents/options/route";
import { POST as launch } from "@/app/api/task-launch-intents/route";
import { admitInitialAgentPrompt } from "@/lib/agents/prompt-owner";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import {
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import { flowYamlV1Schema } from "@/lib/config.schema";
import { closeDb } from "@/lib/db/client";
import {
  agentTurns,
  executionAssignments,
  executionCommands,
  executionHosts,
  executionIsolationBindings,
  flowRevisions,
  flowRunnerRemaps,
  flows,
  nodeAttempts,
  platformAcpRunners,
  platformRuntimeSettings,
  projects,
  runs,
  runSessionIncarnations,
  runSessions,
  taskLaunchHostReservations,
  taskLaunchIntents,
  tasks,
  workspaceInputCaptures,
  workspaces,
} from "@/lib/db/schema";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { mintAssignment } from "@/lib/execution-host/assignments";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { defaultTransport } from "@/lib/execution-host/default-transport";
import { ensurePrimaryExecutionDataPlane } from "@/lib/execution-host/event-plane";
import { stopRuntimeEventConsumers } from "@/lib/execution-host/events/consumer";
import { canonicalProjectors } from "@/lib/execution-host/events/projection-runtime";
import { startProjectionWorker } from "@/lib/execution-host/events/projection-worker";
import { transferTaskLaunchHostReservation } from "@/lib/execution-host/project-placement";
import {
  recoverExecutionCommands,
  releaseStaleAssignments,
} from "@/lib/execution-host/recovery";
import { resetRegistrarStateForTests } from "@/lib/execution-host/registrar";
import { resetResolverForTests } from "@/lib/execution-host/resolver";
import { asExecutionWorkspaceId } from "@/lib/execution-host/types";
import { rereadTaskAgentIsolationAuthority } from "@/lib/execution-isolation/agent-authority";
import { manifestDigest } from "@/lib/flows/digest";
import {
  TASK_LAUNCH_V2_MEDIA_TYPE,
  taskLaunchV2ReceiptSchema,
} from "@/lib/tasks/launch-v2-receipt";
import { git } from "@/test-support/git-fixture";
import {
  seedOfflineAgentProject,
  seedOfflineAgentRun,
} from "@/test-support/offline-agent-admission";
import { seedOwnedCreate } from "@/test-support/owned-offline-agent";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
} from "@/test-support/pg-container";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";

import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";

import { withNativeBoardHost } from "./board-host.mts";
import { verifyNativeCompactionAcrossRestart } from "./compaction.mts";
import { verifyNativeRetirement } from "./retirement.mts";

const execute = promisify(execFile);
const webRoot = resolve(import.meta.dirname, "../..");
const repoRoot = resolve(webRoot, "..");
const requireFromWeb = createRequire(join(webRoot, "package.json"));

const session = vi.hoisted(() => ({ userId: "" }));

vi.mock("@/auth", () => ({
  auth: async () => ({ user: { id: session.userId } }),
}));

function assertMacHost(): void {
  if (
    process.platform !== "darwin" ||
    (process.arch !== "arm64" && process.arch !== "x64")
  ) {
    throw new Error(
      "The native Darwin isolation lane requires a supported Mac",
    );
  }
}

async function installOfflineRepairFlow(
  db: Db,
  root: string,
  projectId: string,
  runnerId: string,
  targetPath: string,
): Promise<string> {
  const flowId = randomUUID();
  const revisionId = randomUUID();
  const taskId = randomUUID();
  const installedPath = join(root, "repair");
  const manifest = flowYamlV1Schema.parse({
    schemaVersion: 1,
    name: "Darwin offline repair interruption matrix",
    compat: { engine_min: "3.18.0" },
    ambient_memory_enabled: false,
    sessions: { default: { runner: { capability_agent: "codex" } } },
    nodes: [
      {
        id: "author",
        type: "ai_coding",
        session: "default",
        settings: { workspaceAccess: "write", mcps: [] },
        action: { prompt: "defer-offline-edit. Create offline-edit.txt." },
        output: {
          produces: [
            {
              id: "offline-edit",
              kind: "generic_file",
              path: targetPath,
              allow_empty: false,
            },
          ],
          repair: {
            enabled: true,
            max_turns: 1,
            on_session_unavailable: "fail",
          },
        },
        transitions: { success: "done" },
      },
    ],
  });
  const digest = manifestDigest(manifest);
  const common = {
    flowRefId: flowId,
    source: "local",
    installedPath,
    manifest,
    schemaVersion: 1,
  };

  await mkdir(installedPath, { mode: 0o700 });
  await writeFile(join(installedPath, "flow.yaml"), JSON.stringify(manifest), {
    flag: "wx",
  });
  await db.insert(flowRevisions).values({
    ...common,
    id: revisionId,
    versionLabel: "v1",
    resolvedRevision: digest,
    manifestDigest: digest,
    engineMin: "3.18.0",
    setupStatus: "not_required",
    packageStatus: "Installed",
    execTrust: "trusted",
  });
  await db.insert(flows).values({
    ...common,
    id: flowId,
    projectId,
    version: "v1",
    revision: digest,
    enabledRevisionId: revisionId,
    enablementState: "Enabled",
    trustStatus: "trusted",
  });
  await db.insert(flowRunnerRemaps).values({
    id: randomUUID(),
    projectId,
    flowRevisionId: revisionId,
    slotKey: "session:default",
    mappedRunnerId: runnerId,
    status: "Mapped",
  });
  await db.insert(tasks).values({
    id: taskId,
    projectId,
    number: 1,
    title: "Offline repair interruption",
    prompt: "Create offline-edit.txt.",
    flowId,
    runnerId,
  });

  return taskId;
}

async function launchPinnedRepairTask(
  taskId: string,
  executionHostId: string,
): Promise<string> {
  const base = "http://localhost/api/task-launch-intents";
  const query = new URLSearchParams({
    taskId,
    placement: "pinned",
    executionHostId,
  });
  const response = await options(
    new Request(base + "/options?" + query, {
      headers: { Accept: TASK_LAUNCH_V2_MEDIA_TYPE },
    }),
  );
  const preview: Awaited<ReturnType<typeof taskLaunchV2Preview>> =
    await response.json();

  expect({ status: response.status, preview }).toMatchObject({
    status: 200,
    preview: {
      placement: { kind: "pinned", executionHostId },
      isolation: {
        slots: [{ slotKey: "default", class: "isolated", eligible: true }],
      },
    },
  });
  const accepted = await launch(
    new Request(base, {
      method: "POST",
      headers: {
        Accept: TASK_LAUNCH_V2_MEDIA_TYPE,
        "Content-Type": TASK_LAUNCH_V2_MEDIA_TYPE,
        Origin: "http://localhost",
        "Idempotency-Key": randomUUID(),
      },
      body: JSON.stringify({
        taskId,
        placement: preview.placement,
        expectedTaskRevision: preview.taskRevision,
        expectedSettingsToken: preview.settingsToken,
      }),
    }),
  );
  const receipt = await accepted.json();

  expect({ status: accepted.status, receipt }).toMatchObject({
    status: 202,
    receipt: { requestId: expect.any(String) },
  });

  return taskLaunchV2ReceiptSchema.parse(receipt).requestId;
}

type MatrixWorkerMode = "pre_prompt_dispatch" | "post_prompt_accepted";
type MatrixWorkerMsg =
  | { kind: "ready"; backendPid: number }
  | { kind: "intercepted"; commandId: string; promptOrdinal: number }
  | {
      kind: "prompt_dispatched";
      commandId: string;
      promptOrdinal: number;
      httpStatus: number;
    };

const INTERCEPTING_WORKER_SOURCE = `
import { once } from "node:events";
import { drizzle } from "drizzle-orm/node-postgres";
import { closePostgresPool, createPostgresPool } from "@/lib/db/pool-lifecycle";
import * as schema from "@/lib/db/schema";
import { declareWriterCapability, ISOLATION_WRITER_CAPABILITY, ISOLATION_WRITER_SETTING } from "@/lib/db/writer-capability";
import {
  recoverExecutionCommands,
  releaseStaleAssignments,
} from "@/lib/execution-host/recovery";
import { startFlowContinuationWorker } from "@/lib/flows/graph/continuation-worker";

const { DB_URL: connectionString, MAISTER_SUPERVISOR_URL: supervisorUrl } = process.env;
if (!connectionString || !supervisorUrl || !process.connected) {
  throw new Error("Missing DB_URL, MAISTER_SUPERVISOR_URL, or IPC channel");
}
const origin = new URL(supervisorUrl).origin;
const fetchOriginal = globalThis.fetch;
const disconnected = once(process, "disconnect");
const begin = once(process, "message");
let mode = "normal";
let blockPostPromptResolve = false;
let postPromptCommandId = "accepted_in_db";

const rawPool = createPostgresPool({
  connectionString,
  connectionTimeoutMillis: 5_000,
  onConnect: declareWriterCapability,
});

globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const isPromptPost = url.origin === origin && init?.method === "POST" && typeof init.body === "string" && /\\/sessions\\/[^/]+\\/prompts$/u.test(url.pathname);
  if (isPromptPost) {
    const parsed = JSON.parse(init.body);
    const commandId = parsed?.command?.id;
    let ordinal = parsed?.ownerRef?.promptOrdinal;
    if (ordinal === undefined && typeof commandId === "string") {
      const { rows } = await rawPool.query(
        'SELECT owner_ref AS "ownerRef" FROM execution_commands WHERE id = $1',
        [commandId],
      );
      ordinal = rows[0]?.ownerRef?.promptOrdinal;
    }
    if (ordinal === 1 && mode === "pre_prompt_dispatch") {
      process.send?.({ kind: "intercepted", commandId, promptOrdinal: 1 });
      await disconnected;
      throw new TypeError("Worker interrupted after authorization before prompt dispatch");
    }
    const response = await fetchOriginal(input, init);
    process.send?.({ kind: "prompt_dispatched", commandId, promptOrdinal: ordinal, httpStatus: response.status });
    if (ordinal === 1 && mode === "post_prompt_accepted") {
      postPromptCommandId = commandId;
      blockPostPromptResolve = true;
    }
    return response;
  }
  return fetchOriginal(input, init);
};

const wrappedPool = new Proxy(rawPool, {
  get(target, prop, receiver) {
    if (prop === "query") {
      return async (...args) => {
        const res = await target.query(...args);
        const queryText =
          typeof args[0] === "string"
            ? args[0]
            : args[0] && typeof args[0] === "object" && typeof args[0].text === "string"
              ? args[0].text
              : "";
        if (blockPostPromptResolve && queryText.includes("execution_commands") && queryText.toLowerCase().includes("update")) {
          blockPostPromptResolve = false;
          process.send?.({ kind: "intercepted", commandId: postPromptCommandId, promptOrdinal: 1 });
          await disconnected;
          throw new TypeError("Worker interrupted after prompt acceptance in DB before reply");
        }
        return res;
      };
    }
    return Reflect.get(target, prop, receiver);
  },
});

try {
  const { rows: [connection] } = await rawPool.query(
    'SELECT pg_backend_pid() AS "backendPid", current_setting($1, true) AS "writerCapability"',
    [ISOLATION_WRITER_SETTING],
  );
  if (connection?.writerCapability !== ISOLATION_WRITER_CAPABILITY) {
    throw new Error("Continuation worker lacks isolation writer capability");
  }
  process.send?.({ kind: "ready", backendPid: connection.backendPid });
  const command = await Promise.race([begin.then(([m]) => m), disconnected.then(() => null)]);
  if (command !== null) {
    mode = typeof command === "string" ? command : command.mode;
    const drizzleDb = drizzle(wrappedPool, { schema });
    if (mode === "normal") {
      await recoverExecutionCommands({ db: drizzleDb, graceMs: 0 });
    }
    const worker = startFlowContinuationWorker({ db: drizzleDb });
    await disconnected;
    await worker.stop();
  }
} finally {
  await closePostgresPool(rawPool);
}
`;

async function runWithRepairInterruption(
  interceptMode: MatrixWorkerMode,
  assertAtInterruption: (
    db: Db,
    runId: string,
    interceptedCommandId: string,
  ) => Promise<void>,
  assertAfterRecovery: (
    db: Db,
    host: NativeHost,
    runId: string,
    dispatches: Array<{
      workerPid: number;
      commandId: string;
      promptOrdinal: number;
      httpStatus: number;
    }>,
  ) => Promise<void>,
): Promise<void> {
  assertMacHost();
  await withNativeBoardHost(
    "darwin_interruption_matrix",
    seedTaskLaunchFixture,
    async ({ db, root, project, host, executionHostId, runUntilReview }) => {
      const { userId, projectId, runnerId } = project;

      session.userId = userId;
      const taskId = await installOfflineRepairFlow(
        db,
        root,
        projectId,
        runnerId,
        host.offlineEditPath,
      );
      const requestId = await launchPinnedRepairTask(taskId, executionHostId);
      const webTsx = requireFromWeb.resolve("tsx");
      const dispatches: Array<{
        workerPid: number;
        commandId: string;
        promptOrdinal: number;
        httpStatus: number;
      }> = [];

      // Drop both turn-0 verify replies (count: 2) in the in-process driver so it releases
      // the driver lease with pendingVerification(promptOrdinal=0), handing turn 1 to the worker.
      const fetchOriginal = globalThis.fetch;
      const hostOrigin = new URL(host.url).origin;
      let droppedCount = 0;
      const faultSpy = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (input, init) => {
          const response = await fetchOriginal(input, init);
          const url = new URL(input instanceof Request ? input.url : input);

          if (
            droppedCount < 2 &&
            url.origin === hostOrigin &&
            init?.method === "POST" &&
            typeof init.body === "string" &&
            response.ok &&
            url.pathname.endsWith("/output-verifications")
          ) {
            const reqBody = JSON.parse(init.body) as {
              payload?: { mode?: string; promptOrdinal?: number };
            };

            if (
              reqBody.payload?.mode === "verify" &&
              reqBody.payload?.promptOrdinal === 0
            ) {
              droppedCount += 1;
              throw new TypeError(
                "Fixture dropped initial verification reply",
              );
            }
          }
          return response;
        });

      const recover = async (): Promise<string> => {
        const original = await vi.waitUntil(
          async () => {
            const [row] = await db
              .select({
                run: runs,
                attempt: nodeAttempts,
                incarnation: runSessionIncarnations,
              })
              .from(runs)
              .innerJoin(nodeAttempts, eq(nodeAttempts.runId, runs.id))
              .innerJoin(
                runSessionIncarnations,
                eq(runSessionIncarnations.runId, runs.id),
              )
              .where(eq(runs.taskId, taskId));

            return row?.run.status === "Running" &&
              row.run.flowDriverToken === null &&
              row.attempt.outputRepairSnapshot?.pendingVerification
                ?.promptOrdinal === 0
              ? row
              : false;
          },
          { timeout: 20_000, interval: 50 },
        );
        const runId = original.run.id;
        const workers = [0, 1].map(() => {
          const child = spawn(
            process.execPath,
            [
              "--import",
              webTsx,
              "--conditions",
              "react-server",
              "--input-type=module",
              "-e",
              INTERCEPTING_WORKER_SOURCE,
            ],
            {
              cwd: webRoot,
              env: { ...process.env },
              stdio: ["ignore", "pipe", "pipe", "ipc"],
            },
          );
          let backendPid: number | undefined;
          let interceptedCommandId: string | undefined;
          let killed = false;
          const stderrChunks: string[] = [];
          const exit = once(child, "exit");

          child.stderr?.on("data", (chunk: Buffer | string) => {
            stderrChunks.push(String(chunk));
          });

          child.on("message", (msg: MatrixWorkerMsg) => {
            if (msg.kind === "ready") backendPid = msg.backendPid;
            else if (msg.kind === "intercepted") {
              interceptedCommandId = msg.commandId;
            } else if (
              msg.kind === "prompt_dispatched" &&
              child.pid !== undefined
            ) {
              dispatches.push({
                workerPid: child.pid,
                commandId: msg.commandId,
                promptOrdinal: msg.promptOrdinal,
                httpStatus: msg.httpStatus,
              });
            }
          });

          return {
            child,
            exit,
            backendPid: () => backendPid,
            intercepted: () => interceptedCommandId,
            killed: () => killed,
            stderr: () => stderrChunks.join(""),
            async killAbruptly() {
              if (killed) return;
              killed = true;
              child.kill("SIGKILL");
              await exit;
            },
          };
        });

        try {
          await vi.waitUntil(() => workers.every((w) => w.backendPid()), {
            timeout: 15_000,
          });
          workers[0].child.send({ mode: interceptMode });

          const intercepted = await vi.waitUntil(() => workers[0].intercepted(), {
            timeout: 25_000,
            interval: 50,
          });

          await assertAtInterruption(db, runId, intercepted);
          await workers[0].killAbruptly();
          await db
            .update(runs)
            .set({ flowDriverLeaseExpiresAt: new Date(0) })
            .where(eq(runs.id, runId));

          workers[1].child.send("normal");
          await vi.waitUntil(
            async () => {
              const [row] = await db
                .select({ status: runs.status })
                .from(runs)
                .where(eq(runs.id, runId));

              return row?.status === "Review";
            },
            { timeout: 25_000, interval: 100 },
          );
        } finally {
          await Promise.allSettled(
            workers.map(async ({ child, exit, killed }) => {
              if (child.connected) child.disconnect();
              const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);

              try {
                const [code, signal] = await exit;

                if (!killed() && (code !== 0 || signal)) {
                  const errText = workers.map((w) => w.stderr()).join("\n").trim();

                  throw new Error(
                    `Worker ${child.pid} exited with ${code ?? signal}${errText ? `: ${errText}` : ""}`,
                  );
                }
              } finally {
                clearTimeout(timer);
              }
            }),
          );
        }

        return runId;
      };

      try {
        const [reviewResult, recoverResult] = await Promise.allSettled([
          runUntilReview(requestId),
          recover(),
        ]);

        if (recoverResult.status === "rejected") throw recoverResult.reason;
        if (reviewResult.status === "rejected") throw reviewResult.reason;

        const runId = reviewResult.value;

        await assertAfterRecovery(db, host, runId, dispatches);
        await verifyNativeRetirement(db, host, runId);
      } finally {
        faultSpy.mockRestore();
      }
    },
  );
}

it(
  "T37 recovers the repair after post-authorization interruption before prompt dispatch with zero duplicate turns",
  async () => {
    await runWithRepairInterruption(
      "pre_prompt_dispatch",
      async (db, runId, interceptedCommandId) => {
        const [attempt] = await db
          .select()
          .from(nodeAttempts)
          .where(eq(nodeAttempts.runId, runId));

        expect(attempt.outputRepairSnapshot?.pendingPrompt).toMatchObject({
          round: 1,
          deltaSha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
          deltaText: expect.stringContaining("offline-edit.txt"),
        });
        const [cmd] = await db
          .select()
          .from(executionCommands)
          .where(eq(executionCommands.id, interceptedCommandId));

        expect(cmd).toMatchObject({
          kind: "session.prompt",
          state: "delivering",
          attempts: 1,
          acceptedAt: null,
          ownerRef: expect.objectContaining({ promptOrdinal: 1 }),
        });
      },
      async (db, host, runId, dispatches) => {
        const ordinal1Dispatches = dispatches.filter(
          (d) => d.promptOrdinal === 1,
        );

        expect(ordinal1Dispatches).toHaveLength(1);
        const commands = await db
          .select()
          .from(executionCommands)
          .where(
            and(
              eq(executionCommands.runId, runId),
              eq(executionCommands.kind, "session.prompt"),
            ),
          )
          .orderBy(asc(executionCommands.createdAt));

        expect(commands).toHaveLength(2);
        expect(commands.map((c) => c.ownerRef)).toMatchObject([
          { promptOrdinal: 0 },
          { promptOrdinal: 1 },
        ]);
        expect(host.launches()).toBe(1);
      },
    );
  },
  180_000,
);

it(
  "T37 recovers the repair after post-prompt-acceptance interruption with exact owner reconciliation",
  async () => {
    await runWithRepairInterruption(
      "post_prompt_accepted",
      async (db, runId) => {
        await vi.waitUntil(
          async () => {
            const promptCmds = await db
              .select()
              .from(executionCommands)
              .where(
                and(
                  eq(executionCommands.runId, runId),
                  eq(executionCommands.kind, "session.prompt"),
                ),
              )
              .orderBy(asc(executionCommands.createdAt));

            const second = promptCmds[1];

            return second && second.acceptedAt !== null ? second : false;
          },
          { timeout: 10_000, interval: 50 },
        );
      },
      async (db, host, runId, dispatches) => {
        const ordinal1Dispatches = dispatches.filter(
          (d) => d.promptOrdinal === 1,
        );

        expect(ordinal1Dispatches).toHaveLength(1);
        expect(ordinal1Dispatches[0].httpStatus).toBe(202);
        const commands = await db
          .select()
          .from(executionCommands)
          .where(
            and(
              eq(executionCommands.runId, runId),
              eq(executionCommands.kind, "session.prompt"),
            ),
          )
          .orderBy(asc(executionCommands.createdAt));

        expect(commands).toHaveLength(2);
        expect(commands[1]).toMatchObject({
          id: ordinal1Dispatches[0].commandId,
          state: "succeeded",
          ownerRef: expect.objectContaining({ promptOrdinal: 1 }),
        });
        expect(host.launches()).toBe(1);
      },
    );
  },
  180_000,
);

it(
  "T37 interrupts between host retirement and Web compaction across real Darwin native supervisor restart",
  async () => {
    assertMacHost();
    const database = await startMainPostgresTestDb({
      databaseName: "darwin_interruption_compaction",
    });
    const db = database.db as unknown as Db;
    const root = await realpath(await mkdtemp("/tmp/ms-comp."));
    const checkout = join(root, "checkout");
    let host: Pick<NativeHost, "stop"> | undefined;
    let projection: ProjectionWorker | undefined;

    try {
      await declareCurrentTestDatabaseWriter(database);
      vi.stubEnv(
        "MAISTER_WORKSPACE_DIRECTORIES",
        JSON.stringify({ fixture: checkout }),
      );
      const supervisor = await bootNativeHost(root);

      host = supervisor;
      const { capability, offlineEdit, offlineEditPath } = supervisor;

      vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", capability.hostKey);
      vi.stubEnv("MAISTER_SUPERVISOR_URL", supervisor.url);
      const wire = defaultTransport();
      const observed = await wire.capabilities();

      expect(observed?.isolation).toEqual(capability);
      const { baseCommit, owner, payload, assignment } = await seedOwnedCreate(
        database,
        root,
        {
          capability: observed!.isolation!,
          async prepareSource(project) {
            await writeFile(join(project.repo, offlineEditPath), "original\n", {
              flag: "wx",
            });
            await git(project.repo, "add", "--", offlineEditPath);
            await git(project.repo, "commit", "-qm", "compaction fixture");
          },
          async materialize({
            owner: wsOwner,
            handle,
            project,
            baseCommit: sha,
            inputDigest,
          }) {
            await git(
              project.repo,
              "worktree",
              "add",
              "--detach",
              checkout,
              sha,
            );
            await chmod(checkout, 0o700);
            await supervisor.registerCheckout({
              owner: wsOwner,
              handle,
              project,
              checkout,
              inputDigest,
            });
            const dataPlane = await ensurePrimaryExecutionDataPlane({
              db,
              transport: wire,
              refreshDirectRunners: false,
            });

            expect(dataPlane.status).toBe("registered");
            projection = startProjectionWorker({
              db,
              projectors: canonicalProjectors,
            });
            await recoverExecutionCommands({
              db,
              graceMs: 0,
              transport: wire,
            });
            await expect
              .poll(
                async () => {
                  const [mat] = await db
                    .select()
                    .from(executionCommands)
                    .where(eq(executionCommands.kind, "workspace.materialize"));

                  return mat?.state;
                },
                { timeout: 8_000, interval: 100 },
              )
              .toBe("succeeded");
          },
        },
      );

      const hosts = createExecutionHosts({ db });
      const client = await hosts.forAssignment(assignment);
      const created = await client.createOwnedSession(
        owner,
        async () => payload,
      );
      const admitOwner = (tx: Db) =>
        admitInitialAgentPrompt(tx, client, created.hostSessionId);
      const promptHandle = await client.prompt(
        created.hostSessionId,
        {
          stepId: payload.stepId,
          prompt: "Edit the assigned offline fixture",
        },
        { admitOwner },
      );

      await expect(
        client.waitForPrompt(promptHandle, {
          signal: AbortSignal.timeout(15_000),
        }),
      ).resolves.toMatchObject({ stopReason: "end_turn" });
      expect(await readFile(join(checkout, offlineEditPath), "utf8")).toBe(
        offlineEdit,
      );
      expect(await git(checkout, "rev-parse", "HEAD")).toBe(baseCommit);

      await client.deleteSession(created.hostSessionId);
      await verifyNativeRetirement(db, supervisor, assignment.runId);
      await verifyNativeCompactionAcrossRestart(
        db,
        supervisor,
        assignment.runId,
        async () => {
          await stopRuntimeEventConsumers();
          await projection?.stop();
          projection = undefined;
          host = undefined;
          await supervisor.stop();

          const reopened = await reopenNativeReceiptHost(root);

          host = reopened;
          vi.stubEnv("MAISTER_SUPERVISOR_URL", reopened.url);
          resetRegistrarStateForTests();
          resetResolverForTests();

          return reopened;
        },
      );
    } finally {
      await projection?.stop().catch(() => {});
      await stopRuntimeEventConsumers().catch(() => {});
      await host?.stop().catch(() => {});
      resetRegistrarStateForTests();
      resetResolverForTests();
      await closeDb();
      vi.unstubAllEnvs();
      await database.stop();
      await rm(root, { recursive: true, force: true });
    }
  },
  180_000,
);

const DETACHED_ACP_C_SOURCE = `
#define _DARWIN_C_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

static void spawn_detached_descendant(const char *home) {
  int syncfd[2];
  if (pipe(syncfd) != 0) _exit(11);
  pid_t leader = fork();
  if (leader < 0) _exit(12);
  if (leader == 0) {
    close(syncfd[0]);
    char lpath[1024];
    snprintf(lpath, sizeof(lpath), "%s/leader.pid", home ? home : "/tmp");
    FILE *lfp = fopen(lpath, "w");
    if (lfp) {
      fprintf(lfp, "%d\\n", (int)getpid());
      fclose(lfp);
    }
    if (setsid() < 0) _exit(13);
    pid_t leaf = fork();
    if (leaf < 0) _exit(14);
    if (leaf == 0) {
      if (setpgid(0, 0) < 0) _exit(15);
      int devnull = open("/dev/null", O_RDWR);
      if (devnull >= 0) {
        dup2(devnull, STDIN_FILENO);
        dup2(devnull, STDOUT_FILENO);
        dup2(devnull, STDERR_FILENO);
        if (devnull > 2) close(devnull);
      }
      char path[1024];
      snprintf(path, sizeof(path), "%s/descendant.pid", home ? home : "/tmp");
      FILE *fp = fopen(path, "w");
      if (fp) {
        fprintf(fp, "%d\\n", (int)getpid());
        fclose(fp);
      }
      char ok = '1';
      (void)!write(syncfd[1], &ok, 1);
      close(syncfd[1]);
      for (;;) sleep(600);
    }
    close(syncfd[1]);
    _exit(0);
  }
  close(syncfd[1]);
  char ch = 0;
  (void)!read(syncfd[0], &ch, 1);
  close(syncfd[0]);
  int st = 0;
  (void)waitpid(leader, &st, 0);
}

int main(void) {
  char line[65536];
  const char *home = getenv("HOME");
  while (fgets(line, sizeof(line), stdin) != NULL) {
    const char *id_pos = strstr(line, "\\"id\\":");
    long req_id = 1;
    if (id_pos != NULL) req_id = strtol(id_pos + 5, NULL, 10);
    if (strstr(line, "\\"method\\":\\"initialize\\"") != NULL) {
      printf("{\\"jsonrpc\\":\\"2.0\\",\\"id\\":%ld,\\"result\\":{\\"protocolVersion\\":1,\\"agentCapabilities\\":{\\"loadSession\\":false,\\"promptCapabilities\\":{\\"image\\":false,\\"audio\\":false,\\"embeddedContext\\":true}},\\"agentInfo\\":{\\"name\\":\\"detached-fixture\\",\\"version\\":\\"1.0\\"}}}\\n", req_id);
      fflush(stdout);
    } else if (strstr(line, "\\"method\\":\\"session/new\\"") != NULL) {
      spawn_detached_descendant(home);
      printf("{\\"jsonrpc\\":\\"2.0\\",\\"id\\":%ld,\\"result\\":{\\"sessionId\\":\\"acp-detached\\"}}\\n", req_id);
      fflush(stdout);
    } else if (strstr(line, "\\"method\\":\\"session/prompt\\"") != NULL) {
      printf("{\\"jsonrpc\\":\\"2.0\\",\\"id\\":%ld,\\"result\\":{\\"stopReason\\":\\"end_turn\\"}}\\n", req_id);
      fflush(stdout);
    }
  }
  return 0;
}
`;

const DETACHED_SUPERVISOR_HOST_SCRIPT = `
import { execFile } from "node:child_process";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import { release } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { bootHost, fixtureIsolationCapability, fixtureSupervisorRelease } from "./src/__tests__/_fixtures/boot-host.ts";
import { captureDarwinExecutableIdentity, recoverOwnedDeveloperDarwinRetirement, startOwnedDarwinSessionProbe } from "./scripts/isolation/darwin-launch.ts";
import { qualifyDarwinWorkspaceCommand } from "./scripts/isolation/darwin-workspace-command.ts";
import { openHostState } from "./src/host-state.ts";
import { prepareSeatbeltProfile } from "./src/seatbelt-profile.ts";
import { assertCanonicalDirectoryNoFollow } from "./src/workspace-file-root.ts";

const execute = promisify(execFile);
const root = process.argv[2];
const mode = process.argv[3]; // "start" | "reopen"
const acpCPath = join(root, "detached-acp.c");
const acpBin = join(root, "detached-acp");
const gatePath = join(root, "gate");
const observerPath = join(root, "observer");

if (mode === "start") {
  await Promise.all([
    execute("/usr/bin/clang", ["-std=c11", "-Wall", "-Wextra", "-Werror", join(process.cwd(), "native/maister-seatbelt-exec.c"), "-o", gatePath]),
    execute("/usr/bin/clang", ["-std=c11", "-Wall", "-Wextra", "-Werror", join(process.cwd(), "test/fixtures/darwin-coalition-observe.c"), "-o", observerPath]),
    execute("/usr/bin/clang", ["-std=c11", "-Wall", "-Wextra", "-Werror", acpCPath, "-o", acpBin]),
    mkdir(join(root, "homes"), { mode: 0o700 }),
  ]);
}
const [gateIdentity, executableIdentity, observerIdentity, shellIdentity, homeParent, installedRelease] = await Promise.all([
  captureDarwinExecutableIdentity(gatePath),
  captureDarwinExecutableIdentity(acpBin),
  captureDarwinExecutableIdentity(observerPath),
  captureDarwinExecutableIdentity("/bin/bash"),
  assertCanonicalDirectoryNoFollow(join(root, "homes")),
  fixtureSupervisorRelease(root),
]);
const state = openHostState({ stateDir: join(root, "db") });
const base = fixtureIsolationCapability(state);
const capability = {
  ...base,
  osVersion: release(),
  arch: process.arch,
  profiles: [
    ...base.profiles,
    ...base.profiles.map((p) => ({ ...p, workloadClass: "workspace_command" })),
  ],
};

let lastLaunch = null;
const supervisor = await bootHost({
  runtimeRoot: root,
  hostState: state,
  spawnOverrides: {},
  installedRelease,
  verifiedIsolation: () => capability,
  offlineWorkspaceCommand: {
    createCommand(input) {
      return qualifyDarwinWorkspaceCommand({ root, gate: gateIdentity, shell: shellIdentity, ...input });
    },
  },
  ...(mode === "start" ? {
    offlineIsolation: {
      homeParent,
      assertRunnerReady() {},
      async start({ owner, intent, launch, signal }) {
        const workingDirectory = owner.workspace.realPath;
        const gitPath = join(workingDirectory, ".git");
        const gitMeta = await lstat(gitPath).catch(() => undefined);
        const { HOME, TMPDIR } = launch.childEnv;
        const profile = await prepareSeatbeltProfile({
          executables: [acpBin],
          readFiles: [],
          readOnlyRoots: [],
          writableRoots: [HOME, dirname(TMPDIR), workingDirectory],
          protectedFiles: gitMeta?.isFile() ? [gitPath] : [],
          protectedRoots: gitMeta?.isDirectory() ? [gitPath] : [],
        });
        const profilePath = join(root, owner.reservation.executionId + ".sb");
        await writeFile(profilePath, profile.source, { flag: "wx", mode: 0o600 });
        const transport = await startOwnedDarwinSessionProbe({
          gatePath,
          gateIdentity,
          executable: acpBin,
          executableIdentity,
          fixtureRoot: root,
          workingDirectory,
          profilePath,
          profileSha256: profile.sha256,
          args: [],
          mode: { kind: "developer" },
          timeoutMs: 15_000,
          owner,
          signal,
          protectedEnvironment: { intent, launch },
        });
        lastLaunch = {
          executionId: owner.reservation.executionId,
          workerPid: transport.registration.workerPid,
          descendantPidFile: join(HOME, "descendant.pid"),
          label: "dev.maister.isolation.fixture." + owner.reservation.executionId,
        };
        process.send?.({ kind: "launched", ...lastLaunch });
        return transport;
      },
    },
  } : {}),
});

process.on("message", async (msg) => {
  if (msg.kind === "registerCheckout") {
    const ws = await assertCanonicalDirectoryNoFollow(msg.checkout);
    const repoDir = await assertCanonicalDirectoryNoFollow(msg.repo);
    const runDir = join(root, ".maister", msg.projectId, "runs", msg.owner.runId);
    await mkdir(runDir, { recursive: true, mode: 0o700 });
    state.setFence(msg.owner.runId, msg.owner.assignmentId, msg.owner.assignmentEpoch);
    state.insertWorkspace({
      id: msg.handle,
      runId: msg.owner.runId,
      projectSlug: msg.projectId,
      kind: "git_worktree",
      path: msg.checkout,
      realPath: ws.realPath,
      fileRoots: { workspace: ws },
      repoPath: repoDir.realPath,
      runDir,
      adoptedAt: new Date().toISOString(),
      releasedAt: null,
      contextMounts: null,
    });
    state.recordWorkspaceInput(msg.handle, 1, msg.inputDigest, "ownWorktree");
    process.send?.({ kind: "registered", reqId: msg.reqId });
  } else if (msg.kind === "retire_coalition") {
    try {
      const dispose = await recoverOwnedDeveloperDarwinRetirement({
        state,
        executionId: msg.executionId,
        fixtureRoot: root,
        coalitionObserver: observerIdentity,
      });
      await dispose();
      const retiredScope = state.isolation.get(msg.executionId);
      if (retiredScope?.command_id) {
        state.recoverReleasedSessionProcess(retiredScope.command_id);
      }
      process.send?.({ kind: "retired", ok: true, executionId: msg.executionId });
    } catch (err) {
      process.send?.({ kind: "retired", ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  } else if (msg.kind === "stop") {
    await supervisor.stop();
    state.close();
    process.exit(0);
  }
});

process.send?.({ kind: "ready", url: supervisor.url, capability });
`;

async function spawnDetachedSupervisor(
  root: string,
  mode: "start" | "reopen",
): Promise<{
  url: string;
  capability: NativeHost["capability"];
  sendCommand: (msg: Record<string, unknown>) => Promise<Record<string, unknown>>;
  waitLaunched: () => Promise<{
    executionId: string;
    workerPid: number;
    descendantPidFile: string;
    label: string;
  }>;
  killAbruptly: () => Promise<void>;
  stopCleanly: () => Promise<void>;
}> {
  const supervisorDir = join(repoRoot, "supervisor");
  const requireFromSup = createRequire(join(supervisorDir, "package.json"));
  const supTsx = requireFromSup.resolve("tsx");
  const child = spawn(
    process.execPath,
    [
      "--import",
      supTsx,
      "--input-type=module",
      "-e",
      DETACHED_SUPERVISOR_HOST_SCRIPT,
      "sup-entry",
      root,
      mode,
    ],
    {
      cwd: supervisorDir,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
  let stderr = "";
  let launchedData:
    | {
        executionId: string;
        workerPid: number;
        descendantPidFile: string;
        label: string;
      }
    | undefined;
  let readyResolve!: (val: {
    url: string;
    capability: NativeHost["capability"];
  }) => void;
  let readyReject!: (err: unknown) => void;
  const readyPromise = new Promise<{
    url: string;
    capability: NativeHost["capability"];
  }>((res, rej) => {
    readyResolve = res;
    readyReject = rej;
  });
  const pendingReplies: Array<(msg: Record<string, unknown>) => void> = [];
  const exit = once(child, "exit");

  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  child.on("exit", (code, signal) => {
    readyReject(
      new Error(`Detached supervisor exited (${code ?? signal}): ${stderr}`),
    );
  });
  child.on("message", (msg: Record<string, unknown>) => {
    if (msg.kind === "ready") {
      readyResolve({
        url: String(msg.url),
        capability: msg.capability as NativeHost["capability"],
      });
    } else if (msg.kind === "launched") {
      launchedData = msg as typeof launchedData;
    } else {
      const handler = pendingReplies.shift();

      handler?.(msg);
    }
  });

  const { url, capability } = await readyPromise;

  return {
    url,
    capability,
    sendCommand(msg) {
      return new Promise((resolveReply) => {
        pendingReplies.push(resolveReply);
        child.send(msg);
      });
    },
    async waitLaunched() {
      return vi.waitUntil(() => launchedData ?? false, {
        timeout: 15_000,
        interval: 50,
      });
    },
    async killAbruptly() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGKILL");
      await exit;
    },
    async stopCleanly() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.send({ kind: "stop" });
      await Promise.race([
        exit,
        new Promise<void>((res) =>
          setTimeout(() => {
            child.kill("SIGKILL");
            res();
          }, 5_000),
        ),
      ]);
    },
  };
}

it(
  "IT-EDGE-ISO-13 holds Web binding and workspace until positive scope_empty retirement across detached descendant, worker/supervisor kill, and restart",
  async () => {
    assertMacHost();
    const database = await startMainPostgresTestDb({
      databaseName: "darwin_it_edge_iso_13",
    });
    const db = database.db as unknown as Db;
    const root = await realpath(await mkdtemp("/tmp/ms-iso13."));
    const managedRoot = join(root, ".maister", "managed-workspaces");
    const checkout = join(managedRoot, "runs", "iso13-checkout");
    let sup1: Awaited<ReturnType<typeof spawnDetachedSupervisor>> | undefined;
    let sup2: Awaited<ReturnType<typeof spawnDetachedSupervisor>> | undefined;
    let projection: ProjectionWorker | undefined;
    let trackedLabel: string | undefined;
    let trackedWorkerPid: number | undefined;
    let trackedDescendantPid: number | undefined;
    const uid = process.getuid?.();

    expect(typeof uid).toBe("number");

    try {
      await declareCurrentTestDatabaseWriter(database);
      vi.stubEnv("DB_URL", database.databaseUrl);
      await writeFile(join(root, "detached-acp.c"), DETACHED_ACP_C_SOURCE, {
        flag: "wx",
        mode: 0o600,
      });

      vi.stubEnv(
        "MAISTER_WORKSPACE_DIRECTORIES",
        JSON.stringify({ fixture: checkout }),
      );
      sup1 = await spawnDetachedSupervisor(root, "start");
      vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", sup1.capability.hostKey);
      vi.stubEnv("MAISTER_SUPERVISOR_URL", sup1.url);

      const fixture = await seedOfflineAgentProject(database, root);

      await writeFile(join(fixture.repo, "iso13.txt"), "seed\n", {
        flag: "wx",
      });
      await git(fixture.repo, "add", "iso13.txt");
      await git(fixture.repo, "commit", "-qm", "iso13 fixture");
      await db
        .update(platformRuntimeSettings)
        .set({ isolationAdmissionState: "active" })
        .where(eq(platformRuntimeSettings.id, "singleton"));
      await db
        .update(projects)
        .set({
          isolationRevision: 1n,
          isolationPolicy: { required: true, network: "none" },
        })
        .where(eq(projects.id, fixture.projectId));

      const captured = await fixture.preview();
      const { runId, host, intentId, baseCommit } = await seedOfflineAgentRun(
        database,
        fixture,
        captured,
        sup1.capability,
      );
      const mintedAssignment = await db.transaction(async (tx) => {
        await declareStageDPlacementWriter(tx);
        await tx.insert(taskLaunchHostReservations).values({
          intentId,
          runId,
          hostId: host.id,
          pool: "agent",
          state: "provisional",
          witness: {},
        });
        await tx
          .update(taskLaunchIntents)
          .set({
            preparationIdentity: {
              version: 4,
              kind: "agent",
              workspace: "worktree",
              runId,
              taskAttemptNumber: 1,
              executionHostId: host.id,
              parentRepoPath: null,
              worktreePath: null,
              runtimePath: null,
              branch: "fixture",
              baseCommit,
              resourceId: workspaceEvidenceDigest([
                fixture.projectId,
                host.id,
                runId,
              ]),
              incarnationId: randomUUID(),
              inputDigest: captured.rawMetadata,
              settingsDigest: captured.metadataToken,
            },
            preparationPhase: "reserved",
          })
          .where(eq(taskLaunchIntents.id, intentId));
        for (const preparationPhase of [
          "checkout_ready",
          "materializing",
          "materialized",
        ] as const) {
          await tx
            .update(taskLaunchIntents)
            .set({ preparationPhase })
            .where(eq(taskLaunchIntents.id, intentId));
        }
        const minted = await mintAssignment(tx, {
          runId,
          hostId: host.id,
          reason: "launch",
        });

        await transferTaskLaunchHostReservation(tx, minted);
        await tx
          .update(taskLaunchIntents)
          .set({
            preparationPhase: "run_bound",
            state: "run_bound",
            stateVersion: 3,
            runId,
            originalRunId: runId,
            leaseToken: null,
            leaseExpiresAt: null,
          })
          .where(eq(taskLaunchIntents.id, intentId));

        return minted;
      });
      const authority = await rereadTaskAgentIsolationAuthority(db, {
        kind: "run",
        id: runId,
      });

      if (!authority) throw new Error("Missing offline agent authority");
      const [runnerRow] = await db
        .select()
        .from(platformAcpRunners)
        .where(eq(platformAcpRunners.id, fixture.runnerId));
      const [hostRow] = await db
        .select()
        .from(executionHosts)
        .where(eq(executionHosts.id, host.id));
      const observedAt = new Date().toISOString();

      await db
        .update(executionHosts)
        .set({
          capabilities: {
            ...hostRow.capabilities,
            directProjectRunners: {
              checkedAt: observedAt,
              revisions: {
                [fixture.runnerId]: projectRunnerRevision(runnerRow),
              },
            },
            capabilityEvidence: {
              evidenceVersion: 1,
              sourceMode: "direct",
              storeId: sup1.capability.storeId,
              bootId: sup1.capability.bootId,
              observedAt,
            },
            isolation: sup1.capability,
          },
        })
        .where(eq(executionHosts.id, host.id));

      const workspaceId = randomUUID();
      const handle = asExecutionWorkspaceId(
        `ws_${workspaceId.replaceAll("-", "")}`,
      );
      const [assignment] = await db
        .update(executionAssignments)
        .set({ executionWorkspaceId: handle })
        .where(eq(executionAssignments.id, mintedAssignment.id))
        .returning();
      const inputDigest = workspaceEvidenceDigest([]);

      await db.insert(workspaces).values({
        id: workspaceId,
        runId,
        projectId: fixture.projectId,
        branch: "fixture",
        baseCommit,
        ownershipKind: "host_owned",
        executionHostId: host.id,
        preparationAssignmentId: assignment.id,
        workspaceGeneration: 1,
        workspaceInputDigest: inputDigest,
      });
      await db.insert(workspaceInputCaptures).values({
        workspaceId,
        files: [],
        contentDigest: inputDigest,
        originUserId: fixture.userId,
      });
      await db.insert(executionCommands).values({
        id: randomUUID(),
        runId,
        executionAssignmentId: assignment.id,
        executionHostId: host.id,
        assignmentEpoch: assignment.epoch,
        kind: "workspace.prepare",
        targetSessionId: workspaceId,
        state: "succeeded",
        maxAttempts: 3,
        completedAt: new Date(),
        payload: {
          mode: "ownWorktree",
          inputDigest,
        },
        result: {
          workspace: {
            handle,
            generation: 1,
            mode: "ownWorktree",
            observedCommit: baseCommit,
          },
        },
      });
      await db
        .update(workspaces)
        .set({ executionWorkspaceId: handle })
        .where(eq(workspaces.id, workspaceId));

      await mkdir(join(managedRoot, "runs"), { recursive: true, mode: 0o700 });
      await mkdir(join(managedRoot, "repositories"), {
        recursive: true,
        mode: 0o700,
      });
      const managedRepo = join(managedRoot, "repositories", fixture.projectId);

      await execute("/bin/cp", ["-a", fixture.repo, managedRepo]);
      await git(
        managedRepo,
        "worktree",
        "add",
        "--detach",
        checkout,
        baseCommit,
      );
      await chmod(checkout, 0o700);
      const ack = await sup1.sendCommand({
        kind: "registerCheckout",
        reqId: 1,
        owner: {
          kind: "assignment",
          runId,
          assignmentId: assignment.id,
          assignmentEpoch: assignment.epoch,
          hostKey: sup1.capability.hostKey,
        },
        handle,
        projectId: fixture.projectId,
        repo: managedRepo,
        checkout,
        inputDigest,
      });

      expect(ack).toMatchObject({ kind: "registered", reqId: 1 });
      const wire = defaultTransport();
      const dataPlane = await ensurePrimaryExecutionDataPlane({
        db,
        transport: wire,
        refreshDirectRunners: false,
      });

      expect(dataPlane.status).toBe("registered");
      projection = startProjectionWorker({
        db,
        projectors: canonicalProjectors,
      });
      await recoverExecutionCommands({
        db,
        graceMs: 0,
        transport: wire,
      });
      await expect
        .poll(
          async () => {
            const [mat] = await db
              .select()
              .from(executionCommands)
              .where(eq(executionCommands.kind, "workspace.materialize"));

            return mat?.state;
          },
          { timeout: 8_000, interval: 100 },
        )
        .toBe("succeeded");
      await db
        .update(workspaces)
        .set({ workspaceMaterializationGeneration: 1 })
        .where(eq(workspaces.id, workspaceId));
      await db.update(runs).set({ status: "Running" }).where(eq(runs.id, runId));

      const runSessionId = randomUUID();
      const turnId = assignment.id;

      await db.insert(runSessions).values({
        id: runSessionId,
        runId,
        sessionName: "default",
        runnerId: fixture.runnerId,
        runnerSnapshot: authority.runner,
      });
      await db.insert(agentTurns).values({
        id: turnId,
        runId,
        runSessionId,
        ordinal: 0,
        variant: "initial",
        logicalKey: "initial",
        prompt: "offline",
        state: "claimed",
        executionAssignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
      });

      const owner = { variant: "agent", turnId, promptOrdinal: 0 } as const;
      const payload = {
        stepId: "agent",
        sessionName: "default",
        runner: runnerSupervisorInput({ snapshot: authority.runner }),
        executor: runnerExecutorInput(authority.runner),
      };

      vi.stubEnv(
        "MAISTER_WORKSPACE_REPOSITORIES",
        JSON.stringify({ [fixture.projectId]: managedRepo }),
      );
      vi.stubEnv("MAISTER_WORKTREES_ROOT", join(root, "worktrees"));
      vi.stubEnv("MAISTER_RUNTIME_ROOT", join(root, "runtime"));
      session.userId = fixture.userId;
      expect(baseCommit).toMatch(/^[0-9a-f]{40}$/u);

      const hosts1 = createExecutionHosts({ db });
      const client1 = await hosts1.forAssignment(assignment);
      const created = await client1.createOwnedSession(
        owner,
        async () => payload,
      );
      const admitOwner = (tx: Db) =>
        admitInitialAgentPrompt(tx, client1, created.hostSessionId);
      const promptHandle = await client1.prompt(
        created.hostSessionId,
        {
          stepId: payload.stepId,
          prompt: "Spawn detached descendant",
        },
        { admitOwner },
      );

      await expect(
        client1.waitForPrompt(promptHandle, {
          signal: AbortSignal.timeout(15_000),
        }),
      ).resolves.toMatchObject({ stopReason: "end_turn" });

      const launched = await sup1.waitLaunched();

      trackedLabel = launched.label;
      trackedWorkerPid = launched.workerPid;

      // Wait until the detached setsid() descendant writes its PID
      const descendantPid = await vi.waitUntil(
        async () => {
          const text = await readFile(launched.descendantPidFile, "utf8").catch(
            () => "",
          );
          const pid = Number.parseInt(text.trim(), 10);

          return Number.isInteger(pid) && pid > 1 ? pid : false;
        },
        { timeout: 15_000, interval: 50 },
      );

      trackedDescendantPid = descendantPid;
      expect(descendantPid).not.toBe(launched.workerPid);

      const leaderPid = Number(
        (
          await readFile(
            join(join(launched.descendantPidFile, ".."), "leader.pid"),
            "utf8",
          )
        ).trim(),
      );

      expect(() => process.kill(leaderPid, 0)).toThrow(
        expect.objectContaining({ code: "ESRCH" }),
      );

      // 1. Independently verify detached descendant survived intermediate leader exit (ppid=1, pgid=descendantPid)
      expect(() => process.kill(descendantPid, 0)).not.toThrow();
      const { stdout: psOut } = await execute("/bin/ps", [
        "-p",
        String(descendantPid),
        "-o",
        "ppid=,pgid=",
      ]);
      const [ppidStr, pgidStr] = psOut.trim().split(/\s+/u);

      expect(Number(ppidStr)).toBe(1);
      expect(Number(pgidStr)).toBe(descendantPid);

      // Verify launchd job active in gui/<uid>/<label>
      const { stdout: launchctlOut } = await execute("/bin/launchctl", [
        "print",
        `gui/${uid}/${launched.label}`,
      ]);

      expect(launchctlOut).toContain(launched.label);

      // Wait for applied binding before faulting host
      await vi.waitUntil(
        async () => {
          const [b] = await db
            .select()
            .from(executionIsolationBindings)
            .where(eq(executionIsolationBindings.runId, assignment.runId));

          return b?.state === "applied" ? b : false;
        },
        { timeout: 15_000, interval: 50 },
      );

      // 2. While protected descendant is live, dropRunRoute refuses and keeps checkout on disk
      const blockedDropLive = await dropRunRoute(
        new Request(`http://localhost/api/runs/${assignment.runId}/drop`, {
          method: "POST",
        }),
        { params: Promise.resolve({ runId: assignment.runId }) },
      );

      expect(blockedDropLive.status).toBe(409);
      expect((await lstat(checkout)).isDirectory()).toBe(true);

      // 3. Kill worker process and abruptly SIGKILL supervisor 1, then reopen on same host state dir before Web settles
      await stopRuntimeEventConsumers();
      try {
        process.kill(launched.workerPid, "SIGKILL");
      } catch {
        // already exited
      }
      await sup1.killAbruptly();
      sup1 = undefined;

      // Restart supervisor on the same state directory (`reopen`) before positive scope_empty retirement is recorded
      sup2 = await spawnDetachedSupervisor(root, "reopen");
      vi.stubEnv("MAISTER_SUPERVISOR_URL", sup2.url);
      resetRegistrarStateForTests();
      resetResolverForTests();
      await ensurePrimaryExecutionDataPlane({
        db,
        transport: defaultTransport(),
        refreshDirectRunners: false,
      });

      // Web recovery checks host receipt (no scope_empty proof recorded yet) -> binding marked held, workspace locked
      await db
        .update(runs)
        .set({ status: "Failed", endedAt: new Date() })
        .where(eq(runs.id, assignment.runId));
      await db
        .update(executionIsolationBindings)
        .set({ nextRetryAt: new Date(0) })
        .where(eq(executionIsolationBindings.runId, assignment.runId));

      await recoverExecutionCommands({ db, graceMs: 0 });
      expect(await releaseStaleAssignments({ db, graceMs: 0 })).toBe(1);
      const [heldBinding] = await db
        .select()
        .from(executionIsolationBindings)
        .where(eq(executionIsolationBindings.runId, assignment.runId));

      expect(heldBinding.state).toBe("held");
      expect(heldBinding.physicalRetiredAt).toBeNull();
      const blockedDropHeld = await dropRunRoute(
        new Request(`http://localhost/api/runs/${assignment.runId}/drop`, {
          method: "POST",
        }),
        { params: Promise.resolve({ runId: assignment.runId }) },
      );

      expect(blockedDropHeld.status).toBe(409);
      expect((await lstat(checkout)).isDirectory()).toBe(true);

      // 4. Positively terminate the Darwin coalition and record scope_empty proof
      await execute("/bin/launchctl", [
        "kill",
        "SIGKILL",
        `gui/${uid}/${launched.label}`,
      ]).catch(() => {});
      const retiredAck = await sup2.sendCommand({
        kind: "retire_coalition",
        executionId: launched.executionId,
      });

      expect(retiredAck).toMatchObject({
        kind: "retired",
        ok: true,
        executionId: launched.executionId,
      });

      // Verify detached descendant AND worker AND launchctl job are completely gone
      expect(() => process.kill(descendantPid, 0)).toThrow(
        expect.objectContaining({ code: "ESRCH" }),
      );
      expect(() => process.kill(launched.workerPid, 0)).toThrow(
        expect.objectContaining({ code: "ESRCH" }),
      );
      await expect(
        execute("/bin/launchctl", ["print", `gui/${uid}/${launched.label}`]),
      ).rejects.toThrow();

      // 5. Web recovery observes scope_empty -> binding transitions to retired and dropRunRoute removes checkout cleanly
      await db
        .update(executionIsolationBindings)
        .set({ nextRetryAt: new Date(0) })
        .where(eq(executionIsolationBindings.runId, assignment.runId));

      const finalRecovery = await recoverExecutionCommands({ db, graceMs: 0 });

      expect(finalRecovery.errors).toEqual([]);
      const [retiredBinding] = await db
        .select()
        .from(executionIsolationBindings)
        .where(eq(executionIsolationBindings.runId, assignment.runId));

      expect(retiredBinding).toMatchObject({
        state: "retired",
        retirementKind: "scope_empty",
        retirementDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
        physicalRetiredAt: expect.any(Date),
        holdReason: null,
      });

      const allowedDrop = await dropRunRoute(
        new Request(`http://localhost/api/runs/${assignment.runId}/drop`, {
          method: "POST",
        }),
        { params: Promise.resolve({ runId: assignment.runId }) },
      );

      expect(allowedDrop.status).toBe(200);
      await expect(lstat(checkout)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await projection?.stop().catch(() => {});
      await stopRuntimeEventConsumers().catch(() => {});
      await sup2?.stopCleanly().catch(() => {});
      await sup1?.killAbruptly().catch(() => {});
      if (trackedDescendantPid) {
        try {
          process.kill(trackedDescendantPid, "SIGKILL");
        } catch {
          // already terminated
        }
      }
      if (trackedWorkerPid) {
        try {
          process.kill(trackedWorkerPid, "SIGKILL");
        } catch {
          // already terminated
        }
      }
      if (trackedLabel && typeof uid === "number") {
        await execute("/bin/launchctl", [
          "bootout",
          `gui/${uid}/${trackedLabel}`,
        ]).catch(() => {});
      }
      resetRegistrarStateForTests();
      resetResolverForTests();
      await closeDb();
      vi.unstubAllEnvs();
      await database.stop();
      await rm(root, { recursive: true, force: true });
    }
  },
  180_000,
);
