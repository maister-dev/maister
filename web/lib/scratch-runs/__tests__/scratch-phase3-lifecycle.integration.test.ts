import type { ChildProcess } from "node:child_process";
import type { AddressInfo, Socket } from "node:net";
import type { Server } from "node:http";
import type { Db } from "@/lib/execution-host/db";
import type { RealSupervisor } from "@/test-support/real-supervisor";

import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer as httpServer } from "node:http";
import { createServer as httpsServer } from "node:https";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { sourceLocatorDigest } from "@/lib/project-source";
import { installLocalPullRequestProvider } from "../../../../supervisor/test/fixtures/local-pr-provider";
import { workspaceEvidenceDigest } from "../../../../runtime/workspace-prepare";
import { mintAssignment, releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { advanceAddressedWorkspaceAdmission } from "@/lib/execution-host/workspace-dispatch";
import { publishUserWorkspaceMedia, readPublishedRunMedia } from "@/lib/services/workspace-media";
import { readRuntimeObjectContent } from "@/lib/execution-host/runtime-objects";
import * as workspacePreparation from "@/lib/execution-host/workspace-preparation";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";
import * as captureOwnership from "@/lib/execution-host/workspace-retained-capture";
import { claimAddressedRunStop } from "@/lib/execution-host/workspace-stop";
import { recoverAddressedSyncResolvers } from "@/lib/runs/sync-addressed-resolver";
import { syncRunTarget } from "@/lib/runs/sync-target";
import { seedRun } from "@/test-support/execution-host-seed";
import { GET as getLaunchOptions } from "@/app/api/scratch-runs/launch-options/route";
import { POST as postRecover } from "@/app/api/scratch-runs/[runId]/recover/route";
import { POST as challengeRoute } from "@/app/api/execution-host/v1/challenge/route";
import { POST as enrollRoute } from "@/app/api/execution-host/v1/enroll/route";
import { POST as receiveRoute } from "@/app/api/execution-host/v1/receive/route";
import { POST as sendRoute } from "@/app/api/execution-host/v1/send/route";
import { GET as currentSessionRoute } from "@/app/api/execution-host/v1/sessions/current/route";
import { POST as sessionsRoute } from "@/app/api/execution-host/v1/sessions/route";
import { POST as slotReleasesRoute } from "@/app/api/execution-host/v1/slot-releases/route";
import {
  GET as transferGetRoute,
  PUT as transferPutRoute,
} from "@/app/api/execution-host/v1/transfers/[id]/route";
import {
  GET as getProjectHostBindings,
  PATCH as patchProjectHostBinding,
} from "@/app/api/projects/[slug]/settings/execution-host/v2/route";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { lockCurrentNativeKnowledgeToken } from "@/lib/brain/knowledge-token-lock";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { closeDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import {
  createExecutionHosts,
  ensureLocalExecutionDataPlane,
} from "@/lib/execution-host";
import { claimDelivering, listCommandsForRun } from "@/lib/execution-host/commands";
import { declareExecutionHostRegistryWriter } from "@/lib/execution-host/hosts";
import { resetRegistrarStateForTests } from "@/lib/execution-host/registrar";
import { resetResolverForTests } from "@/lib/execution-host/resolver";
import { issueInvitation } from "@/lib/execution-host/enrollment/invitations";
import { evidenceMatchesActiveLease } from "@/lib/execution-host/capability-evidence";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { stopRuntimeEventConsumers } from "@/lib/execution-host/events/consumer";
import {
  startCanonicalProjectionWorker,
  stopCanonicalProjectionWorker,
} from "@/lib/execution-host/events/projection-runtime";
import { projectRunnerSmokeDigest } from "@/lib/execution-host/project-readiness-predicate";
import { executionProfileDigest } from "@/lib/execution-host/project-run-readiness";
import { createOutboundExecutionHostTransport } from "@/lib/execution-host/transports/outbound";
import { createExecutionHostWssGateway } from "@/lib/execution-host/transports/wss-gateway";
import { archiveExpiredAddressedWorkbench } from "@/lib/workbench-lifecycle/service";
import { runReconcileSweep } from "@/lib/reconcile";
import { promoteNextPending } from "@/lib/scheduler";
import {
  dispatchOwnedScratchCreate,
  recoverExpiredScratchPreCreateClaims,
} from "@/lib/scratch-runs/owned-create-dispatch";
import { advancePendingScratchWorkPass } from "@/lib/scratch-runs/pending-recovery";
import {
  launchScratchRunStaged,
  sendScratchUserMessage,
  stopScratchWorkbench,
} from "@/lib/scratch-runs/service";
import { registerApplicationLifecycle } from "@/lib/server-lifecycle";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { git, initRepo } from "@/test-support/git-fixture";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import {
  DEFAULT_FIXTURE,
  startRealSupervisor,
} from "@/test-support/real-supervisor";

const exec = promisify(execFile);

const authState = vi.hoisted(() => ({ userId: "" }));

vi.mock("@/auth", () => ({
  auth: async () =>
    authState.userId ? { user: { id: authState.userId } } : null,
}));

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, "../../..");
const REPO_DIR = path.resolve(WEB_DIR, "..");
const SUPERVISOR_DIR = path.join(REPO_DIR, "supervisor");
const SUPERVISOR_MAIN = path.join(SUPERVISOR_DIR, "src", "main.ts");
const ACTIVATE_WORKLOAD = path.join(
  SUPERVISOR_DIR,
  "test",
  "fixtures",
  "activate-workload.py",
);
const MOCK_ACP_FIXTURE = path.join(
  SUPERVISOR_DIR,
  "test",
  "fixtures",
  DEFAULT_FIXTURE,
);
const TSX_LOADER = createRequire(import.meta.url).resolve("tsx");
const ENROLL_ORIGIN = "https://maister.example.test";

type TransportMode = "L" | "D" | "W" | "H";

type InvocationRecord = {
  pid?: number;
  method: string;
  sessionId?: string;
  requestSha256?: string;
  lastTextBlockSha256?: string;
};

async function readInvocations(logPath: string): Promise<InvocationRecord[]> {
  try {
    const raw = await readFile(logPath, "utf8");
    return raw
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as InvocationRecord);
  } catch {
    return [];
  }
}

async function listenLoopback(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return (server.address() as AddressInfo).port;
}

async function writeClaudeFixtureWrapper(
  runtimeRoot: string,
  fixtureArgs: string[],
): Promise<string> {
  const binDir = join(runtimeRoot, "bin");
  const wrapper = join(binDir, "claude-agent-acp");
  const quoted = fixtureArgs
    .map((arg) => `'${arg.replace(/'/g, "'\\''")}'`)
    .join(" ");
  await mkdir(binDir, { recursive: true });
  await writeFile(
    wrapper,
    `#!/bin/sh\nexec '${process.execPath}' '${MOCK_ACP_FIXTURE}' ${quoted} "$@"\n`,
    { mode: 0o755 },
  );
  return wrapper;
}

function fixturePrompt(text: string, expectedCapabilityAgent?: string): string {
  return `fixture-output:${JSON.stringify({
    bytes: 0,
    text,
    ...(expectedCapabilityAgent ? { expectedCapabilityAgent } : {}),
  })}`;
}

async function consumeLaunchGenerator(
  gen: AsyncGenerator<unknown, { runId: string }, void>,
): Promise<string> {
  while (true) {
    const next = await gen.next();
    if (next.done) {
      return next.value.runId;
    }
  }
}

async function readRunTranscript(db: Db, runId: string) {
  return db
    .select({
      id: schema.runMessages.id,
      role: schema.runMessages.role,
      content: schema.runMessages.content,
      delivery: schema.runMessages.delivery,
    })
    .from(schema.runMessages)
    .where(eq(schema.runMessages.runId, runId))
    .orderBy(asc(schema.runMessages.sequence));
}

async function readScratchState(db: Db, runId: string) {
  const [run] = await db
    .select()
    .from(schema.runs)
    .where(eq(schema.runs.id, runId));
  const [scratch] = await db
    .select()
    .from(schema.scratchRuns)
    .where(eq(schema.scratchRuns.runId, runId));
  const [workspace] = await db
    .select()
    .from(schema.workspaces)
    .where(eq(schema.workspaces.runId, runId));
  return { run, scratch, workspace };
}

interface TransportHarness {
  mode: TransportMode;
  isRemote: boolean;
  db: Db;
  projectId: string;
  projectSlug: string;
  userId: string;
  runnerId: string;
  hostId: string;
  repoDir: string;
  supervisorRuntimeRoot: string;
  privateBranch: string;
  featureBranch: string;
  invocationLog: string;
  driveToReadyAndWait: (
    runId: string,
    opts?: { expectedAssistantText?: string },
  ) => Promise<void>;
  waitForWaitingForUser: (
    runId: string,
    expectedAssistantText?: string,
  ) => Promise<void>;
  restartWeb: () => Promise<void>;
  restartSupervisor: () => Promise<void>;
  stop: () => Promise<void>;
}

async function startHarness(
  database: StartedPostgresTestDb,
  mode: TransportMode,
): Promise<TransportHarness> {
  const db = database.db as unknown as Db;
  const root = await mkdtemp(join(tmpdir(), `sc-p3-${mode.toLowerCase()}-`));
  const repoDir = join(root, "repo");
  const supervisorRuntimeRoot = join(root, "sup-rt");
  const sessionStateDir = join(root, "acp-state");
  const invocationLog = join(root, "acp-invocations.jsonl");
  await mkdir(supervisorRuntimeRoot, { recursive: true });
  await mkdir(sessionStateDir, { recursive: true });

  await initRepo(repoDir);
  await writeFile(join(repoDir, "scratch-idle.txt"), "verified on the owner\n");
  await git(repoDir, "add", "scratch-idle.txt");
  await git(repoDir, "commit", "-m", "Add Scratch idle metadata fixture");
  const featureBranch = `feature/remote-${mode.toLowerCase()}`;
  const privateBranch = `maister/private-scratch/secret-${mode.toLowerCase()}`;
  await git(repoDir, "branch", featureBranch, "main");
  await git(repoDir, "branch", privateBranch, "main");

  const userId = `p3-user-${mode.toLowerCase()}-${randomUUID().slice(0, 8)}`;
  const projectId = randomUUID();
  const projectSlug = `p3-proj-${mode.toLowerCase()}-${randomUUID().slice(0, 6)}`;
  const runnerId = `p3-runner-${mode.toLowerCase()}-${randomUUID().slice(0, 6)}`;
  const isRemote = mode !== "L";
  const pathless = mode === "W" || mode === "H";
  const inaccessibleWebRepoPath = join(
    root,
    "inaccessible-from-web",
    "missing-repo",
  );
  const provider = await installLocalPullRequestProvider(root, repoDir);
  const locator = provider.source;

  await db.insert(schema.users).values({
    id: userId,
    email: `${userId}@maister.local`,
    role: "admin",
    accountStatus: "active",
  });
  await db
    .insert(schema.platformAcpRunners)
    .values(testPlatformRunnerRow(runnerId, "claude"));
  await db
    .insert(schema.platformRuntimeSettings)
    .values({
      id: "singleton",
      defaultRunnerId: runnerId,
    })
    .onConflictDoUpdate({
      target: schema.platformRuntimeSettings.id,
      set: { defaultRunnerId: runnerId },
    });
  await db.insert(schema.projects).values({
    id: projectId,
    name: `P3 ${mode} Project`,
    slug: projectSlug,
    taskKey: `P3${mode}`,
    sourceKind: pathless ? "remote" : "local",
    sourceLocatorDigest: pathless ? sourceLocatorDigest(locator) : null,
    repoPath: pathless ? null : isRemote ? inaccessibleWebRepoPath : repoDir,
    repoUrl: isRemote ? locator : null,
    mainBranch: "main",
    defaultRunnerId: runnerId,
  });
  await db.insert(schema.projectMembers).values({
    projectId,
    userId,
    role: "admin",
  });

  authState.userId = userId;
  vi.stubEnv("DB_URL", database.databaseUrl);
  vi.stubEnv("MAISTER_SCRATCH_WORKTREE_ROOT", join(root, "worktrees"));
  vi.stubEnv("MAISTER_MAX_CONCURRENT_RUNS", "4");

  const fixtureArgs = [
    "--lines",
    "1",
    "--supports-resume",
    "--verify-scratch-mcp",
    "--session-state-dir",
    sessionStateDir,
    "--invocation-log",
    invocationLog,
  ];

  // Shared helpers for driving remote Pending runs + waiting for canonical projection
  const waitForWaitingForUser = async (
    runId: string,
    expectedAssistantText?: string,
  ): Promise<void> => {
    await vi.waitFor(
      async () => {
        const { scratch } = await readScratchState(db, runId);
        expect(scratch?.dialogStatus).toBe("WaitingForUser");
        if (expectedAssistantText) {
          const messages = await readRunTranscript(db, runId);
          const answers = messages.filter((m) =>
            m.role === "assistant" && m.content.includes(expectedAssistantText),
          );
          expect(answers).toHaveLength(1);
          expect(answers[0].content.split(expectedAssistantText)).toHaveLength(2);
        }
      },
      { timeout: 25_000, interval: 100 },
    );
  };

  const drivePendingToCreateAndWait = async (
    runId: string,
    opts?: { expectedAssistantText?: string },
  ): Promise<void> => {
    if (!isRemote) {
      await waitForWaitingForUser(runId, opts?.expectedAssistantText);
      return;
    }
    // Step 1: advance pending_workspace through real supervisor workspace.prepare -> canonical event -> ready_for_create
    try {
      await vi.waitFor(
        async () => {
          await advancePendingScratchWorkPass(db);
          const { scratch } = await readScratchState(db, runId);
          expect(scratch?.preCreateStage).toBe("ready_for_create");
        },
        { timeout: 25_000, interval: 150 },
      );
    } catch (err) {
      const state = await readScratchState(db, runId);
      const cmds = await db
        .select({
          kind: schema.executionCommands.kind,
          state: schema.executionCommands.state,
          attempts: schema.executionCommands.attempts,
          transportState: schema.executionCommands.transportState,
          nextAttemptAt: schema.executionCommands.nextAttemptAt,
          lastError: schema.executionCommands.lastError,
        })
        .from(schema.executionCommands)
        .where(eq(schema.executionCommands.runId, runId));
      throw new Error(
        `drivePendingToCreateAndWait(${mode}, ${runId}) timed out: run=${state.run?.status} stage=${state.scratch?.preCreateStage} scratchErr=${state.scratch?.errorCode}:${state.scratch?.errorMessage} cmds=${JSON.stringify(cmds)}`,
        { cause: err },
      );
    }
    // Step 2: scheduler promotes ready_for_create -> claimed_for_create + dispatches session.create -> prompt -> WaitingForUser
    await promoteNextPending({ db, pool: "flow" });
    await waitForWaitingForUser(runId, opts?.expectedAssistantText);
  };

  if (mode === "L" || mode === "D") {
    const worktreeRoot = process.env.MAISTER_WORKTREES_ROOT;
    let supervisor: RealSupervisor = await startRealSupervisor({
      runtimeRoot: supervisorRuntimeRoot,
      workspaceRoots: [
        root,
        supervisorRuntimeRoot,
        ...(worktreeRoot ? [worktreeRoot] : []),
      ],
      fixtureArgs,
      env:
        mode === "D"
          ? {
              MAISTER_API_BASE_URL: "http://127.0.0.1:3000",
              MAISTER_WORKSPACE_REPOSITORIES: JSON.stringify({
                [projectId]: repoDir,
              }),
            }
          : {},
    });

    const health = (await (
      await fetch(`${supervisor.url}/health`, { cache: "no-store" })
    ).json()) as { host: { hostKey: string; bootId: string } };
    const hostKey = health.host.hostKey;

    vi.stubEnv("MAISTER_SUPERVISOR_URL", supervisor.url);
    if (mode === "D") {
      vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", hostKey);
      vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "4");
      vi.stubEnv("MAISTER_API_BASE_URL", "http://127.0.0.1:3000");
    } else {
      delete process.env.MAISTER_SELECTED_EXECUTION_HOST_KEY;
    }
    resetRegistrarStateForTests();
    resetResolverForTests();

    const reg = await ensureLocalExecutionDataPlane({ db });
    if (reg.status !== "registered") {
      throw new Error(`Supervisor registration failed for ${mode}`);
    }
    const hostId = reg.host.id;
    startCanonicalProjectionWorker();

    return {
      mode,
      isRemote,
      db,
      projectId,
      projectSlug,
      userId,
      runnerId,
      hostId,
      repoDir,
      supervisorRuntimeRoot,
      privateBranch,
      featureBranch,
      invocationLog,
      driveToReadyAndWait: drivePendingToCreateAndWait,
      waitForWaitingForUser,
      async restartWeb() {
        await stopCanonicalProjectionWorker();
        await stopRuntimeEventConsumers();
        resetRegistrarStateForTests();
        resetResolverForTests();
        const reReg = await ensureLocalExecutionDataPlane({ db });
        if (reReg.status !== "registered") {
          throw new Error(`Web restart re-registration failed for ${mode}`);
        }
        startCanonicalProjectionWorker();
      },
      async restartSupervisor() {
        // Send real SIGTERM so supervisor drains & terminates its host-owned
        // ACP children and durably writes session.exited before exiting, then
        // restart on the exact same runtimeRoot/stateDir/port.
        process.kill(supervisor.pid, "SIGTERM");
        await supervisor.exited;
        supervisor = await startRealSupervisor({
          ...supervisor.options,
          logFile: supervisor.logFile,
        });
        resetRegistrarStateForTests();
        resetResolverForTests();
        await ensureLocalExecutionDataPlane({ db });
      },
      async stop() {
        await stopCanonicalProjectionWorker();
        await stopRuntimeEventConsumers();
        resetRegistrarStateForTests();
        resetResolverForTests();
        process.kill(supervisor.pid, "SIGTERM");
        await Promise.race([
          supervisor.exited,
          new Promise((r) => setTimeout(r, 5_000)),
        ]);
        await supervisor.kill().catch(() => undefined);
        await db.transaction(async (tx) => {
          await declareExecutionHostRegistryWriter(tx);
          await tx
            .update(schema.executionHosts)
            .set({ retiredAt: new Date(), updatedAt: new Date() })
            .where(eq(schema.executionHosts.id, hostId));
        });
        vi.unstubAllEnvs();
        // Prune any worktrees created under MAISTER_WORKTREES_ROOT before removing repoDir
        // so vitest-worktree-root.setup.ts teardown sees no dangling worktree entries.
        if (mode === "L" && worktreeRoot) {
          await rm(join(worktreeRoot, projectSlug), {
            recursive: true,
            force: true,
          }).catch(() => undefined);
          await git(repoDir, "worktree", "prune").catch(() => undefined);
        }
        await rm(root, { recursive: true, force: true });
      },
    };
  }

  // W (enrolled outbound WSS) or H (enrolled outbound HTTPS-only)
  const blockUpgrade = mode === "H";
  const socketDir = await mkdtemp(join(tmpdir(), `sc-wl-${mode.toLowerCase()}-`));
  const workloadSocket = join(socketDir, "w.sock");
  const supervisorHome = join(root, "sup-home");
  const connectorStateDir = join(root, "connector-state");
  const supervisorStateDir = join(
    supervisorRuntimeRoot,
    ".maister",
    "execution-host",
  );
  await mkdir(supervisorHome, { recursive: true });
  await mkdir(connectorStateDir, { recursive: true, mode: 0o700 });
  await writeFile(
    join(supervisorHome, ".gitconfig"),
    "[user]\n    name = Fixture\n    email = fixture@example.test\n",
    "utf8",
  );
  const claudeWrapper = await writeClaudeFixtureWrapper(
    supervisorRuntimeRoot,
    fixtureArgs,
  );

  // Self-signed TLS cert for https://maister.example.test
  const keyFile = join(root, "tls.key");
  const certFile = join(root, "tls.pem");
  await exec("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=maister.example.test",
    "-addext",
    "subjectAltName=DNS:maister.example.test",
    "-keyout",
    keyFile,
    "-out",
    certFile,
  ]);

  vi.stubEnv("AUTH_URL", ENROLL_ORIGIN);
  delete process.env.MAISTER_SELECTED_EXECUTION_HOST_KEY;
  vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:1");

  let gateway = createExecutionHostWssGateway(db);
  const bindLifecycle = (gw: ReturnType<typeof createExecutionHostWssGateway>) => {
    registerApplicationLifecycle({
      outboundExecutionHostTransport: (hId) =>
        createOutboundExecutionHostTransport(hId, gw),
      quiesce: () => {},
      drain: gw.shutdown,
      checkProjectRunner: gw.checkProjectRunner,
      readExecutionHost: gw.read,
      openExecutionHostObject: gw.openObject,
      subscribeExecutionHostReceive: gw.subscribeReceive,
      ensureHttpsEventConsumer: gw.ensureHttpsEventConsumer,
      reconcileHttpsBindings: gw.reconcileHttpsBindings,
    });
  };
  bindLifecycle(gateway);

  const servers: Server[] = [];
  const openSockets = new Set<Socket>();

  const tls = httpsServer(
    { cert: await readFile(certFile), key: await readFile(keyFile) },
    (request, response) => {
      void (async () => {
        const url = request.url ?? "/";
        if (
          request.method === "GET" &&
          url === "/api/execution-host/v1/sessions/current"
        ) {
          const reply = await currentSessionRoute(
            new Request(ENROLL_ORIGIN + url, {
              headers: {
                authorization: request.headers.authorization ?? "",
              },
            }),
          );
          response.writeHead(reply.status, Object.fromEntries(reply.headers));
          response.end(await reply.text());
          return;
        }
        const transferMatch =
          /^\/api\/execution-host\/v1\/transfers\/([a-f0-9-]{36})$/u.exec(url);
        if (request.method === "GET" && transferMatch) {
          const reply = await transferGetRoute(
            new Request(ENROLL_ORIGIN + url, {
              headers: {
                authorization: request.headers.authorization ?? "",
                "if-match": request.headers["if-match"] ?? "",
                ...(request.headers.range
                  ? { range: request.headers.range }
                  : {}),
              },
            }),
            { params: Promise.resolve({ id: transferMatch[1] }) },
          );
          response.writeHead(reply.status, Object.fromEntries(reply.headers));
          response.end(Buffer.from(await reply.arrayBuffer()));
          return;
        }
        if (request.method === "PUT" && transferMatch) {
          const disconnected = new AbortController();
          response.once("close", () => disconnected.abort());
          const headers = new Headers();
          for (let i = 0; i < request.rawHeaders.length; i += 2) {
            headers.append(request.rawHeaders[i], request.rawHeaders[i + 1]);
          }
          const iterator: AsyncIterator<Buffer> =
            request[Symbol.asyncIterator]();
          const reqInit: RequestInit & { duplex: "half" } = {
            method: "PUT",
            headers,
            duplex: "half",
            body: new ReadableStream<Uint8Array>({
              async pull(controller) {
                const next = await iterator.next();
                if (next.done) controller.close();
                else controller.enqueue(next.value);
              },
            }),
            signal: disconnected.signal,
          };
          const reply = await transferPutRoute(
            new Request(ENROLL_ORIGIN + url, reqInit),
            { params: Promise.resolve({ id: transferMatch[1] }) },
          );
          response.writeHead(reply.status, Object.fromEntries(reply.headers));
          response.end(await reply.text());
          return;
        }

        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks).toString("utf8");
        const disconnected = new AbortController();
        response.once("close", () => disconnected.abort());
        const handler =
          url === "/api/execution-host/v1/enroll"
            ? enrollRoute
            : url === "/api/execution-host/v1/sessions"
              ? sessionsRoute
              : url === "/api/execution-host/v1/receive"
                ? receiveRoute
                : url === "/api/execution-host/v1/send"
                  ? sendRoute
                  : url === "/api/execution-host/v1/slot-releases"
                    ? slotReleasesRoute
                    : url === "/api/execution-host/v1/challenge"
                      ? challengeRoute
                      : null;
        if (!handler) {
          response.writeHead(404, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: `Unhandled test route: ${url}` }));
          return;
        }
        const reply = await handler(
          new Request(ENROLL_ORIGIN + url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(request.headers.authorization
                ? { authorization: request.headers.authorization }
                : {}),
            },
            body,
            signal: disconnected.signal,
          }),
        );
        response.writeHead(reply.status, Object.fromEntries(reply.headers));
        response.end(await reply.text());
      })().catch((err: unknown) => {
        response.destroy(err instanceof Error ? err : new Error(String(err)));
      });
    },
  );
  tls.on("upgrade", (request, socket, head) => {
    if (blockUpgrade) {
      socket.end(
        "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 16\r\n\r\nUpgrade blocked\n",
      );
      return;
    }
    void gateway.upgrade(request, socket, head);
  });
  servers.push(tls);
  const tlsPort = await listenLoopback(tls);

  const proxy = httpServer();
  proxy.on("connect", (request, client, head) => {
    if (request.url !== "maister.example.test:443") {
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const upstream = connect(tlsPort, "127.0.0.1");
    upstream.once("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client).pipe(upstream);
    });
    upstream.once("error", () => client.destroy());
    client.once("error", () => upstream.destroy());
    client.once("close", () => upstream.destroy());
  });
  proxy.on("connection", (socket) => {
    openSockets.add(socket);
    socket.once("close", () => openSockets.delete(socket));
  });
  servers.push(proxy);
  const proxyPort = await listenLoopback(proxy);

  // Spawn real workload supervisor on Unix domain socket via activate-workload.py
  const spawnWorkload = async (): Promise<{
    child: ChildProcess;
    stop: () => Promise<void>;
  }> => {
    await rm(workloadSocket, { force: true });
    const env: NodeJS.ProcessEnv = {
      PATH: provider.path,
      HOME: supervisorHome,
      NODE_ENV: "production",
      LOG_LEVEL: "info",
      MAISTER_RUNTIME_ROOT: supervisorRuntimeRoot,
      MAISTER_EXECUTION_HOST_STATE_DIR: supervisorStateDir,
      MAISTER_WORKSPACE_ROOTS: supervisorRuntimeRoot,
      MAISTER_ADAPTER_BINARY_CLAUDE: claudeWrapper,
      MAISTER_HEARTBEAT_INTERVAL_MS: "1000",
      MAISTER_SHUTDOWN_GRACE_MS: "1500",
      MAISTER_KILL_GRACE_MS: "500",
    };
    const child = spawn(
      "python3",
      [
        ACTIVATE_WORKLOAD,
        workloadSocket,
        process.execPath,
        "--import",
        TSX_LOADER,
        SUPERVISOR_MAIN,
        "--workload-socket",
      ],
      {
        cwd: SUPERVISOR_DIR,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdoutBuf = "";
    let stderrBuf = "";
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => {
        child.kill("SIGKILL");
        reject(
          new Error(
            `Workload supervisor (${mode}) did not start in time\nstdout=${stdoutBuf.slice(-2000)}\nstderr=${stderrBuf.slice(-2000)}`,
          ),
        );
      }, 15_000);
      child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
        stdoutBuf += chunk;
        if (stdoutBuf.includes('"msg":"supervisor-workload-listening"')) {
          clearTimeout(deadline);
          resolve();
        }
      });
      child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
        stderrBuf += chunk;
      });
      child.once("exit", (code, signal) => {
        clearTimeout(deadline);
        reject(
          new Error(
            `Workload supervisor (${mode}) exited early (code=${code}, signal=${signal})\nstdout=${stdoutBuf.slice(-2000)}\nstderr=${stderrBuf.slice(-2000)}`,
          ),
        );
      });
    });

    const stop = async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const closed = once(child, "exit");
      child.kill("SIGTERM");
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }, 4_000);
      await closed;
      clearTimeout(killTimer);
    };
    return { child, stop };
  };

  let workload = await spawnWorkload();

  // Issue invitation & enroll connector via real CLI
  const { body: invite } = await issueInvitation(db, userId, {
    label: `P3 ${mode} supervisor`,
    owner: { kind: "instance" },
    ttlSeconds: 300,
  });

  const connectorEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: supervisorHome,
    NODE_ENV: "production",
    LOG_LEVEL: "warn",
    MAISTER_CONNECTOR_STATE_DIRECTORY: connectorStateDir,
    MAISTER_WORKLOAD_SOCKET: workloadSocket,
    HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
    NODE_USE_ENV_PROXY: "1",
    NODE_EXTRA_CA_CERTS: certFile,
  };

  const enrollProc = exec(
    process.execPath,
    [
      "--import",
      TSX_LOADER,
      SUPERVISOR_MAIN,
      "--connector-cli",
      "enroll",
      "--instance",
      ENROLL_ORIGIN,
      "--invitation-stdin",
      "--slots",
      "4",
    ],
    {
      cwd: SUPERVISOR_DIR,
      env: connectorEnv,
      timeout: 30_000,
    },
  );
  enrollProc.child.stdin?.end(`${invite.invitation}\n`);
  const enrollResult = await enrollProc;
  const enrollReceipt = JSON.parse(enrollResult.stdout) as { hostId: string };
  const hostId = enrollReceipt.hostId;

  // Start real connector daemon (spawnable/restartable for supervisor-host restarts)
  let connectorOut = "";
  let connectorErr = "";
  const spawnConnector = () => {
    const proc = spawn(
      process.execPath,
      ["--import", TSX_LOADER, SUPERVISOR_MAIN, "--connector"],
      {
        cwd: SUPERVISOR_DIR,
        env: connectorEnv,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    proc.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      connectorOut = (connectorOut + chunk).slice(-4000);
    });
    proc.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      connectorErr = (connectorErr + chunk).slice(-4000);
    });
    const stop = async () => {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      const closed = once(proc, "exit");
      proc.kill("SIGTERM");
      const killTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          proc.kill("SIGKILL");
        }
      }, 4_000);
      await closed;
      clearTimeout(killTimer);
    };
    return { proc, stop };
  };
  let connector = spawnConnector();

  const expectedDeliveryMode = mode === "W" ? "wss" : "httpsPoll";

  const waitForLease = async (minGeneration: bigint) => {
    await vi.waitFor(
      async () => {
        const lease = await readActiveDeliveryLease(db, hostId);
        expect(lease, `connector stderr: ${connectorErr}`).toBeDefined();
        expect(lease!.mode).toBe(expectedDeliveryMode);
        expect(lease!.generation >= minGeneration).toBe(true);
      },
      { timeout: 20_000, interval: 150 },
    );
    const lease = await readActiveDeliveryLease(db, hostId);
    if (!lease) throw new Error("Expected active delivery lease");
    return lease;
  };

  const initialLease = await waitForLease(1n);

  // Approve project binding via real project settings API + wait for real supervisor binding ACK
  const bindingUrl = `${ENROLL_ORIGIN}/api/projects/${projectSlug}/settings/execution-host/v2`;
  const bindingParams = { params: Promise.resolve({ slug: projectSlug }) };
  const bindingVersionRes = await getProjectHostBindings(
    new Request(bindingUrl),
    bindingParams,
  );
  const etag = bindingVersionRes.headers.get("etag");
  if (!etag) {
    throw new Error(
      `Missing project settings ETag (status=${bindingVersionRes.status}, body=${await bindingVersionRes.text()})`,
    );
  }
  const bindingSettings = (await bindingVersionRes.json()) as {
    source?: { sourceRevision?: string };
    sourceRevision?: string;
  };
  const sourceRevision =
    bindingSettings.source?.sourceRevision ??
    bindingSettings.sourceRevision ??
    "0";
  const approveRes = await patchProjectHostBinding(
    new Request(bindingUrl, {
      method: "PATCH",
      headers: {
        origin: ENROLL_ORIGIN,
        "if-match": etag,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        kind: "approveBinding",
        binding: { hostId, repositoryId: projectId, sourceRevision },
      }),
    }),
    bindingParams,
  );
  if (approveRes.status !== 200) {
    throw new Error(
      `approveBinding failed (${approveRes.status}): ${await approveRes.text()}`,
    );
  }

  const waitForBindingAckForGeneration = async (generation: bigint) => {
    await vi.waitFor(
      async () => {
        const [grant] = await db
          .select()
          .from(schema.executionHostProjectGrants)
          .where(
            and(
              eq(schema.executionHostProjectGrants.hostId, hostId),
              eq(schema.executionHostProjectGrants.projectId, projectId),
            ),
          )
          .orderBy(desc(schema.executionHostProjectGrants.revision))
          .limit(1);
        expect(grant?.bindingAckAction).toBe("install");
        expect(grant?.bindingAckGeneration).toBe(generation);
      },
      { timeout: 15_000, interval: 150 },
    );
  };

  await waitForBindingAckForGeneration(initialLease.generation);

  // Set default execution host on project to this enrolled host
  await db
    .update(schema.projects)
    .set({ defaultExecutionHostId: hostId })
    .where(eq(schema.projects.id, projectId));

  const setFixtureReadinessForCurrentLease = async () => {
    // Binding ACK precedes the asynchronous gateway probe. Wait for the
    // observation of this boot before installing the fixture runner result.
    const readiness = schema.executionHostProjectReadiness;
    const lease = await vi.waitFor(
      async () => {
        const active = await readActiveDeliveryLease(db, hostId);
        if (!active?.observationId)
          throw new Error("Missing current delivery observation");
        const [host] = await db
          .select()
          .from(schema.executionHosts)
          .where(eq(schema.executionHosts.id, hostId));
        expect(
          evidenceMatchesActiveLease(
            host.capabilities.capabilityEvidence,
            active,
          ),
        ).toBe(true);
        const [probe] = await db
          .select()
          .from(readiness)
          .where(
            and(
              eq(readiness.hostId, hostId),
              eq(readiness.projectId, projectId),
              eq(readiness.runnerId, runnerId),
              eq(readiness.observationId, active.observationId),
              eq(
                readiness.effectiveProfileDigest,
                executionProfileDigest(active),
              ),
            ),
          );
        expect(probe).toBeDefined();
        return active;
      },
      { timeout: 25_000, interval: 150 },
    );
    const [runner] = await db
      .select()
      .from(schema.platformAcpRunners)
      .where(eq(schema.platformAcpRunners.id, runnerId))
      .limit(1);
    const [grant] = await db
      .select()
      .from(schema.executionHostProjectGrants)
      .where(
        and(
          eq(schema.executionHostProjectGrants.hostId, hostId),
          eq(schema.executionHostProjectGrants.projectId, projectId),
        ),
      )
      .orderBy(desc(schema.executionHostProjectGrants.revision))
      .limit(1);
    if (!lease.observationId || !runner || !grant) {
      throw new Error("Missing observation, runner or grant for readiness");
    }
    const now = new Date();
    const rows = await db
      .update(readiness)
      .set({
        runnerRevision: projectRunnerRevision(runner),
        runnerSmokeProfileDigest: projectRunnerSmokeDigest(runner),
        reason: null,
        checkedAt: now,
        expiresAt: new Date(now.getTime() + 300_000),
      })
      .where(
        and(
          eq(readiness.hostId, hostId),
          eq(readiness.projectId, projectId),
          eq(readiness.grantRevision, grant.revision),
          eq(readiness.runnerId, runner.id),
          eq(readiness.observationId, lease.observationId),
          eq(readiness.effectiveProfileDigest, executionProfileDigest(lease)),
        ),
      )
      .returning({ id: readiness.runnerId });
    expect(rows).toHaveLength(1);
  };

  await setFixtureReadinessForCurrentLease();
  expect(initialLease.mode).toBe(expectedDeliveryMode);

  startCanonicalProjectionWorker();

  return {
    mode,
    isRemote: true,
    db,
    projectId,
    projectSlug,
    userId,
    runnerId,
    hostId,
    repoDir,
    supervisorRuntimeRoot,
    privateBranch,
    featureBranch,
    invocationLog,
    driveToReadyAndWait: async (runId, opts) => {
      try {
        await drivePendingToCreateAndWait(runId, opts);
      } catch (err) {
        throw new Error(
          `${err instanceof Error ? err.message : String(err)}\nconnectorStdout=${connectorOut.slice(-1500)}\nconnectorStderr=${connectorErr.slice(-1500)}`,
          { cause: err },
        );
      }
    },
    waitForWaitingForUser,
    async restartWeb() {
      const prevLease = await readActiveDeliveryLease(db, hostId);
      // WSS reconnects to the new Web gateway with generation + 1; HTTPS-poll
      // leases live in Postgres and survive Web restarts on the same generation.
      const nextMinGen =
        mode === "W"
          ? (prevLease?.generation ?? 1n) + 1n
          : (prevLease?.generation ?? 1n);
      await stopCanonicalProjectionWorker();
      await stopRuntimeEventConsumers();
      await gateway.shutdown();
      resetRegistrarStateForTests();
      resetResolverForTests();
      gateway = createExecutionHostWssGateway(db);
      bindLifecycle(gateway);
      // Force connector to reconnect / re-poll against the new Web gateway instance
      for (const s of openSockets) s.destroy();
      const resumedLease = await waitForLease(nextMinGen);
      if (mode === "H") {
        await gateway.ensureHttpsEventConsumer(hostId, resumedLease.sessionId);
        await gateway.reconcileHttpsBindings(hostId, resumedLease.sessionId);
      }
      await waitForBindingAckForGeneration(resumedLease.generation);
      await setFixtureReadinessForCurrentLease();
      startCanonicalProjectionWorker();
    },
    async restartSupervisor() {
      const prevLease = await readActiveDeliveryLease(db, hostId);
      const prevBootId = prevLease?.bootId;
      // Supervisor-host restart: stop both connector and workload daemon, keep
      // durable state dirs, restart workload + connector so the host reconnects
      // with its new bootId and replays durable runtime events.
      await connector.stop();
      await workload.stop();
      workload = await spawnWorkload();
      connector = spawnConnector();
      await vi.waitFor(
        async () => {
          const lease = await readActiveDeliveryLease(db, hostId);
          expect(
            lease,
            `connector stdout=${connectorOut.slice(-1500)} stderr=${connectorErr.slice(-1500)}`,
          ).toBeDefined();
          expect(lease!.mode).toBe(expectedDeliveryMode);
          expect(lease!.bootId).not.toBe(prevBootId);
        },
        { timeout: 40_000, interval: 200 },
      );
      const restartedLease = await readActiveDeliveryLease(db, hostId);
      if (!restartedLease) throw new Error("Expected active lease after supervisor restart");
      if (mode === "H") {
        await gateway.ensureHttpsEventConsumer(hostId, restartedLease.sessionId);
        await gateway.reconcileHttpsBindings(hostId, restartedLease.sessionId);
      }
      await waitForBindingAckForGeneration(restartedLease.generation);
      await setFixtureReadinessForCurrentLease();
    },
    async stop() {
      await stopCanonicalProjectionWorker();
      await stopRuntimeEventConsumers();
      await gateway.shutdown();
      await connector.stop();
      await workload.stop();
      for (const s of openSockets) s.destroy();
      for (const srv of servers) {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
      resetRegistrarStateForTests();
      resetResolverForTests();
      vi.unstubAllEnvs();
      await rm(socketDir, { recursive: true, force: true });
      await rm(root, { recursive: true, force: true });
    },
  };
}

let database: StartedPostgresTestDb;

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "scratch_phase3_lifecycle",
  });
}, 180_000);

afterAll(async () => {
  await stopCanonicalProjectionWorker();
  await stopRuntimeEventConsumers();
  await closeDb();
  await database?.stop();
});

describe.each<TransportMode>(["L", "D", "W", "H"])(
  "Gate 3 Phase 3 lifecycle matrix — transport %s",
  (mode) => {
    let harness: TransportHarness;

    beforeAll(async () => {
      harness = await startHarness(database, mode);
    }, 120_000);

    afterAll(async () => {
      await harness?.stop();
    }, 60_000);

    // Register only applicable transport cases. The A/B reporter rejects skipped cases.
    const outbound = mode === "W" || mode === "H";

    if (mode !== "L") it("IT-RPC-11 IT-EDGE-RPC-07 fences an uncertain initial checkout on the assigned host", async () => {
      const { projectId, runnerId, userId, db } = harness;
      const runId = await consumeLaunchGenerator(launchScratchRunStaged({
        body: { projectId, runnerId, prompt: fixturePrompt("STOP-" + mode), baseBranch: "main",
          visibility: "private", reasoningEffort: "high", attachments: [] },
        userId,
      }));
      const [command] = await listCommandsForRun(db, runId);
      expect(command).toMatchObject({ kind: "workspace.prepare", state: "queued", attempts: 0 });
      expect((await claimDelivering(db, command.id, 0)).changed).toBe(true);
      const stopped = await stopScratchWorkbench(runId, { db, requestedBy: userId });
      expect(stopped).toMatchObject({ runStatus: "Abandoned", stopped: true, workspaceActive: false });
      expect(await listCommandsForRun(db, runId)).toMatchObject([{
        id: command.id, kind: "workspace.prepare", state: "failed",
        lastError: { details: { reason: "addressed_stop_before_workspace_delivery" }, eventId: expect.any(String) },
      }]);
      expect(await readScratchState(db, runId)).toMatchObject({
        scratch: { dialogStatus: "Abandoned" }, workspace: { executionWorkspaceId: null },
      });
    }, 60_000);

    if (outbound) it("IT-RPC-12 IT-EDGE-RPC-08 applies only the original physical disposal receipt", async () => {
      const { db, hostId, projectId, userId, repoDir, supervisorRuntimeRoot } = harness;
      const [host] = await db.select().from(schema.executionHosts).where(eq(schema.executionHosts.id, hostId));
      for (const allocation of ["readOnlyCheckout", "emptyDirectory", "ownWorktree"] as const) {
        const runId = await seedRun(db, { projectId, runKind: "flow", status: "Pending", createdByUserId: userId });
        const commit = await git(repoDir, "rev-parse", "HEAD");
        const inputDigest = "a".repeat(64);
        await db.transaction(async (tx) => {
          const assignment = await mintAssignment(tx, { runId, hostId, reason: "launch" });
          await workspacePreparation.reserveHostWorkspace(tx, { host, assignment }, {
            projectId, branch: "retained-" + allocation, baseBranch: "main",
            baseCommit: allocation === "emptyDirectory" ? null : commit,
          }, allocation === "emptyDirectory" ? { mode: allocation, inputDigest }
            : { mode: allocation, repositoryId: projectId, commit, inputDigest });
        });
        await advanceAddressedWorkspaceAdmission(db, runId);
        const prepare = await vi.waitFor(async () => {
          const [step] = await listCommandsForRun(db, runId);
          expect(step).toMatchObject({ kind: "workspace.prepare", state: "succeeded" });
          return step;
        }, { timeout: 15_000, interval: 250 });
        const checkout = join(supervisorRuntimeRoot, ".maister", "managed-workspaces", "runs",
          workspaceEvidenceDigest([runId, prepare.id]));
        const stopped = allocation === "ownWorktree";
        if (stopped) await claimAddressedRunStop(db, runId, userId);
        const now = new Date();
        const id = await db.transaction(async (tx) => {
          await tx.update(schema.runs).set({ status: "Done", endedAt: now }).where(eq(schema.runs.id, runId));
          await releaseAssignmentForRun(tx, runId, stopped ? "stopped" : "run_terminal");
          const [workspace] = await tx.update(schema.workspaces).set({ scheduledRemovalAt: now })
            .where(eq(schema.workspaces.runId, runId)).returning({ id: schema.workspaces.id });
          return workspace.id;
        });
        const dispose = () => archiveExpiredAddressedWorkbench(db, id, now);
        let retainedId: string | undefined;
        const bytes = Buffer.from("the original retained evidence\n");
        if (allocation === "ownWorktree") {
          // IT-RPC-08. Lose the acknowledgement after a real seal, before publication.
          await writeFile(join(checkout, "evidence.txt"), bytes);
          const [source] = await db.select().from(schema.workspaces).where(eq(schema.workspaces.id, id));
          const page = await workspacePreparation.readAddressedWorkspaceChangePreview(db, source, {
            mode: "changes", base: commit,
          });
          const declaration = {
            name: "evidence.txt", intentKey: randomUUID(),
            source: { kind: "workspace_capture", workspaceId: id, path: "evidence.txt",
              witness: page.sourceWitness, side: "worktree" },
          } as const;
          const reconcile = async () => {
            const now = new Date(Date.now() + 6 * 60_000);
            const result = await recoverExecutionCommands({ db, now: () => now });
            expect(result.errors).toEqual([]);
          };
          const publisher = randomUUID();
          await db.insert(schema.users).values({
            id: publisher, email: publisher + "@maister.local", role: "member", accountStatus: "active",
          });
          const grant = () => db.insert(schema.projectMembers).values({ projectId, userId: publisher, role: "admin" });
          const revoke = () => db.delete(schema.projectMembers).where(eq(schema.projectMembers.userId, publisher));
          await grant();
          const staleIntent = randomUUID();
          const lostRejection = vi.spyOn(captureOwnership, "recordCaptureRejection").mockResolvedValueOnce();
          try {
            await expect(publishUserWorkspaceMedia(db, {
              runId, userId: publisher, declaration: { ...declaration, intentKey: staleIntent,
                source: { ...declaration.source, witness: "b".repeat(64) } },
              signal: AbortSignal.timeout(30_000),
            })).rejects.toMatchObject({ code: "CONFLICT" });
          } finally {
            lostRejection.mockRestore();
          }
          await expect(dispose()).rejects.toMatchObject({ code: "CONFLICT" });
          await revoke();
          await reconcile();
          const pendingClaims = () => db.select().from(schema.retainedWorkspaceCaptures)
            .where(eq(schema.retainedWorkspaceCaptures.runId, runId));
          expect(await pendingClaims()).toMatchObject([{ state: "failed", settledAt: expect.any(Date) }]);
          await grant();
          const unsent = vi.spyOn(workspacePreparation, "captureAddressedWorkspaceAttachment")
            .mockRejectedValueOnce(new Error("interrupted before dispatch"));
          try {
            await expect(publishUserWorkspaceMedia(db, {
              runId, userId: publisher, declaration: { ...declaration, intentKey: randomUUID() },
              signal: AbortSignal.timeout(30_000),
            })).rejects.toThrow("interrupted before dispatch");
          } finally {
            unsent.mockRestore();
          }
          await revoke();
          await reconcile();
          const abandoned = await pendingClaims();
          expect(abandoned).toHaveLength(2);
          expect(abandoned.every((claim) => claim.state === "failed")).toBe(true);
          const rejectedIntent = randomUUID();
          await expect(publishUserWorkspaceMedia(db, {
            runId, userId, declaration: { ...declaration, intentKey: rejectedIntent,
              source: { ...declaration.source, witness: "b".repeat(64) } },
            signal: AbortSignal.timeout(30_000),
          })).rejects.toMatchObject({ code: "CONFLICT" });
          const rejected = (await pendingClaims()).find((entry) =>
            !abandoned.some((other) => other.commandId === entry.commandId));
          expect(rejected).toMatchObject({ state: "failed", settledAt: expect.any(Date) });
          const publish = () => publishUserWorkspaceMedia(db, {
            runId, userId, declaration, signal: AbortSignal.timeout(30_000),
          });
          const seal = workspacePreparation.captureAddressedWorkspaceAttachment;
          const lost = new Error("lost original capture acknowledgement");
          await grant();
          const revokedIntent = { ...declaration, intentKey: randomUUID() };
          const memberPublish = () => publishUserWorkspaceMedia(db, {
            runId, userId: publisher, declaration: revokedIntent, signal: AbortSignal.timeout(30_000),
          });
          const missing = vi.spyOn(workspacePreparation, "captureAddressedWorkspaceAttachment")
            .mockImplementationOnce(async (...args) => {
              await seal(...args);
              throw lost;
            });
          try {
            await expect(memberPublish()).rejects.toBe(lost);
          } finally {
            missing.mockRestore();
          }
          await revoke();
          const unpublished = (await pendingClaims()).find((claim) => !claim.settledAt)!;
          await vi.waitFor(async () => {
            const [object] = await db.select().from(schema.executionRuntimeObjects)
              .where(eq(schema.executionRuntimeObjects.id, unpublished.objectId));
            expect(object.state).toBe("available");
          }, { timeout: 20_000, interval: 250 });
          await reconcile();
          expect((await pendingClaims()).find((claim) => claim.commandId === unpublished.commandId))
            .toMatchObject({ state: "failed", settledAt: expect.any(Date) });
          const [unshared] = await db.select().from(schema.mediaPublications)
            .where(eq(schema.mediaPublications.id, unpublished.publicationId));
          expect(unshared).toMatchObject({ state: "pending", objectId: null });
          await expect(memberPublish()).rejects.toMatchObject({ code: "PRECONDITION" });
          await expect(readPublishedRunMedia(db, { runId, userId, attachmentId: unpublished.publicationId }))
            .rejects.toMatchObject({ code: "PRECONDITION" });
          const intercept = vi.spyOn(workspacePreparation, "captureAddressedWorkspaceAttachment")
            .mockImplementationOnce(async (...args) => {
              await seal(...args);
              throw lost;
            });
          try {
            await expect(publish()).rejects.toBe(lost);
          } finally {
            intercept.mockRestore();
          }
          const claims = async () => (await pendingClaims()).filter((claim) => claim.state !== "failed");
          const [first] = await claims();
          expect(first).toMatchObject({ workspaceId: id, actorUserId: userId, settledAt: null });
          await expect(dispose()).rejects.toMatchObject({ code: "CONFLICT" });
          expect(await readFile(join(checkout, "evidence.txt"))).toEqual(bytes);
          await writeFile(join(checkout, "evidence.txt"), "different after seal\n");
          await vi.waitFor(async () => {
            const [object] = await db.select().from(schema.executionRuntimeObjects)
              .where(eq(schema.executionRuntimeObjects.id, first.objectId));
            expect(object.state).toBe("available");
          }, { timeout: 20_000, interval: 250 });
          await reconcile();
          expect(await claims()).toMatchObject([{ commandId: first.commandId, state: "sealed" }]);
          const recovered = await publish();
          retainedId = recovered.publication.id;
          expect(recovered).toMatchObject({ replayed: true, publication: {
            id: first.publicationId, objectId: first.objectId, state: "available",
          } });
          expect((await publish()).publication.id).toBe(retainedId);
          expect(await claims()).toMatchObject([{ commandId: first.commandId, state: "sealed" }]);
        }
        const outcome = allocation === "ownWorktree" ? "snapshot_created" : "not_needed";
        expect(await dispose()).toMatchObject({ workspaceRemoved: true, preservationOutcome: outcome, idempotent: false });
        await expect(stat(checkout)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await dispose()).toMatchObject({ idempotent: true, preservationOutcome: outcome });
        if (retainedId) {
          const attachment = await readPublishedRunMedia(db, { runId, userId, attachmentId: retainedId });
          const result = await readRuntimeObjectContent({
            db, runId, objectId: attachment.objectId,
            authorizeWindow: () => db.transaction(attachment.authorize),
          });
          expect(Buffer.from(result.content.bytes)).toEqual(bytes);
        }
        const [workspace] = await db.select().from(schema.workspaces).where(eq(schema.workspaces.id, id));
        const disposition = allocation === "ownWorktree" ? "archive" :
          allocation === "readOnlyCheckout" ? "clean_verified" : "empty_verified";
        const commands = await listCommandsForRun(db, runId);
        const preserved = commands.filter((item) => item.kind === "workspace.preserve");
        expect(preserved).toHaveLength(1);
        expect(workspace.archivedCommit).toEqual(disposition === "archive" ? expect.stringMatching(/^[a-f0-9]{40}$/) : null);
        expect(commands.filter((item) => item.kind === "workspace.release")).toMatchObject([{
          executionHostId: hostId, state: "succeeded", result: {
            disposition, dispositionId: preserved[0].id, proof: preserved[0].result?.proof, removed: true,
            gitRegistration: allocation === "emptyDirectory" ? "never_registered" : "removed",
          },
        }]);
      }
    }, 150_000);

    if (outbound) it("IT-RPC-12 IT-EDGE-RPC-08 syncs a retained Flow on its original host after reconnect", async () => {
      const { db, hostId, projectId, userId, repoDir, supervisorRuntimeRoot } = harness;
      const [host] = await db.select().from(schema.executionHosts).where(eq(schema.executionHosts.id, hostId));
      const runId = await seedRun(db, { projectId, runKind: "flow", status: "Pending", createdByUserId: userId });
      const commit = await git(repoDir, "rev-parse", "HEAD");
      const owner = await db.transaction(async (tx) => {
        const assignment = await mintAssignment(tx, { runId, hostId, reason: "launch" });
        await workspacePreparation.reserveHostWorkspace(tx, { host, assignment }, {
          projectId, branch: "retained-sync", baseBranch: "main", targetBranch: "main", baseCommit: commit,
        }, { mode: "ownWorktree", repositoryId: projectId, commit, inputDigest: "a".repeat(64) });
        return assignment;
      });
      for (const kind of ["workspace.prepare", "workspace.materialize"] as const) {
        await advanceAddressedWorkspaceAdmission(db, runId);
        await vi.waitFor(async () => {
          const command = (await listCommandsForRun(db, runId)).find((item) => item.kind === kind);
          expect(command, kind + JSON.stringify(command?.lastError)).toMatchObject({ state: "succeeded" });
        }, { timeout: 15_000, interval: 250 });
      }
      const [prepare] = await listCommandsForRun(db, runId);
      const checkout = join(supervisorRuntimeRoot, ".maister", "managed-workspaces", "runs",
        workspaceEvidenceDigest([runId, prepare.id]));
      expect(await git(checkout, "rev-parse", "HEAD")).toBe(commit);
      await db.transaction(async (tx) => {
        await tx.update(schema.runs).set({ status: "Review", reviewEnteredAt: new Date() }).where(eq(schema.runs.id, runId));
        await releaseAssignmentForRun(tx, runId, "run_terminal");
      });
      await harness.restartWeb();
      await git(repoDir, "commit", "--allow-empty", "-m", "Advance the sync target");
      const request = { db, runId, actor: { type: "user", id: userId }, push: false, strategy: "merge" } as const;
      const observe = workspacePreparation.readAddressedWorkspacePublicationTarget;
      const movement = vi.spyOn(workspacePreparation, "readAddressedWorkspacePublicationTarget")
        .mockImplementationOnce(async (...args) => {
          const pinned = await observe(...args);
          await git(repoDir, "commit", "--allow-empty", "-m", "Advance after preflight");
          return pinned;
        });
      try {
        await expect(syncRunTarget({ ...request, agent: false, strategy: "rebase" })).rejects
          .toMatchObject({ details: { reason: "target_ref_changed" } });
        expect(await git(checkout, "rev-parse", "HEAD")).toBe(commit);
      } finally {
        movement.mockRestore();
      }
      const target = await git(repoDir, "rev-parse", "HEAD");
      expect(await syncRunTarget({ ...request, agent: false })).toMatchObject({ outcome: "synced", pushed: false });
      expect(await git(checkout, "rev-parse", "HEAD^2")).toBe(target);
      expect((await listCommandsForRun(db, runId)).filter((item) => item.kind === "workspace.sync"))
        .toMatchObject(["failed", "succeeded"].map((state) => ({
          executionAssignmentId: owner.id, executionHostId: hostId, state,
        })));
      await db.update(schema.workspaces).set({ publishedBranch: "main", publishedRemote: "origin", publishedAt: new Date() })
        .where(eq(schema.workspaces.runId, runId));
      await expect(syncRunTarget({ ...request, push: true, agent: false })).rejects
        .toMatchObject({ details: { reason: "source_ref_unapproved" } });
      expect(await git(repoDir, "rev-parse", "HEAD")).toBe(target);
      await db.update(schema.workspaces).set({ publishedBranch: null, publishedRemote: null, publishedAt: null })
        .where(eq(schema.workspaces.runId, runId));
      for (const [path, content] of [[checkout, "local"], [repoDir, "upstream"]] as const) {
        await writeFile(join(path, "README.md"), content + "\n");
        await git(path, "add", "--", "README.md");
        await git(path, "commit", "-m", content);
      }
      const local = await git(checkout, "rev-parse", "HEAD");
      const resolver = { ...request, runnerId: harness.runnerId, agent: true,
        schedule: () => { /* Simulate loss of the worker before the ACP turn. */ } };
      await db.transaction(async (tx) => {
        // Keep the automatic lease refresher from repairing the old direct-only advertisement during the Git probe.
        await tx.execute(sql`CREATE FUNCTION fixture_stale_resolver() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            NEW.capabilities := (NEW.capabilities - 'capabilityEvidence') || '{"workspaceSyncResolver":1}'::jsonb;
            RETURN NEW;
          END $$`);
        await tx.execute(sql`CREATE TRIGGER fixture_stale_resolver BEFORE UPDATE OF capabilities ON execution_hosts
          FOR EACH ROW EXECUTE FUNCTION fixture_stale_resolver()`);
        await declareStageDHostRegistryWriter(tx);
        await tx.update(schema.executionHosts).set({
          capabilities: sql`${schema.executionHosts.capabilities}`,
        }).where(eq(schema.executionHosts.id, hostId));
      });
      try {
        await expect(syncRunTarget(resolver)).rejects.toMatchObject({ details: { reason: "workspace_protocol_unsupported" } });
      } finally {
        await db.execute(sql`DROP TRIGGER fixture_stale_resolver ON execution_hosts`);
        await db.execute(sql`DROP FUNCTION fixture_stale_resolver()`);
      }
      expect(await git(checkout, "rev-parse", "HEAD")).toBe(local);
      expect(await git(checkout, "status", "--porcelain")).toBe("");
      expect((await listCommandsForRun(db, runId)).some((step) => step.payload.resolverProbeId)).toBe(false);
      await harness.restartSupervisor();
      await vi.waitFor(async () => {
        const [current] = await db.select().from(schema.executionHosts).where(eq(schema.executionHosts.id, hostId));
        expect(current.capabilities.workspaceSyncResolver).toBe(1);
        expect(current.capabilities.capabilityEvidence).toBeDefined();
      }, { timeout: 15_000, interval: 250 });
      const wrapper = join(supervisorRuntimeRoot, "bin", "claude-agent-acp");
      const original = await readFile(wrapper, "utf8");
      try {
        const fixture = join(SUPERVISOR_DIR, "test", "fixtures", "mock-acp-resolve-retained-merge.mjs");
        await writeFile(wrapper, `#!/bin/sh\nexec '${process.execPath}' '${fixture}' --leave-staged "$@"\n`);
        const refused = await syncRunTarget({ ...resolver, schedule: undefined });
        await vi.waitFor(async () => {
          const [attempt] = await db.select().from(schema.runSyncAttempts)
            .where(eq(schema.runSyncAttempts.id, refused.attemptId));
          expect(attempt).toMatchObject({ phase: "aborted", mode: "agent", pushed: false, errorCode: "CONFLICT" });
        }, { timeout: 35_000, interval: 500 });
        expect(await git(checkout, "rev-parse", "HEAD")).toBe(local);
        expect(await git(checkout, "status", "--porcelain")).toBe("");
        expect((await listCommandsForRun(db, runId)).filter((item) => item.result?.resolverSettlement === "aborted"))
          .toMatchObject([{ executionHostId: hostId, state: "succeeded" }]);
        await writeFile(wrapper, `#!/bin/sh\nexec '${process.execPath}' '${fixture}' "$@"\n`);
        const admitted = await syncRunTarget(resolver);
        expect(admitted.outcome).toBe("agent_launched");
        await harness.restartWeb();
        expect(await recoverAddressedSyncResolvers(db, createExecutionHosts({ db }), runId)).toBe(1);
        await vi.waitFor(async () => {
          const [attempt] = await db.select().from(schema.runSyncAttempts)
            .where(eq(schema.runSyncAttempts.id, admitted.attemptId));
          const steps = await listCommandsForRun(db, runId);
          expect(attempt, JSON.stringify(steps.map((item) => [item.kind, item.state, item.lastError])))
            .toMatchObject({ phase: "succeeded", mode: "agent", pushed: false });
        }, { timeout: 35_000, interval: 500 });
        expect(await readFile(join(checkout, "README.md"), "utf8")).toBe("both changes retained\n");
        expect((await listCommandsForRun(db, runId)).filter((step) => step.kind === "session.prompt"))
          .toMatchObject([
            { executionHostId: hostId, state: "succeeded" }, { executionHostId: hostId, state: "succeeded" },
          ]);
      } finally {
        await writeFile(wrapper, original);
      }
    }, 180_000);

    if (outbound) it(
      "IT-RPW-10 IT-EDGE-RPW-07 IT-RPW-12 steers a busy Scratch turn with a file on its pathless project owner",
      async () => {
        const { db, projectId, runnerId, userId, supervisorRuntimeRoot, hostId } =
          harness;
        const [source] = await db
          .select({ kind: schema.projects.sourceKind, path: schema.projects.repoPath })
          .from(schema.projects)
          .where(eq(schema.projects.id, projectId));
        expect(source).toEqual({ kind: "remote", path: null });
        const wrapper = join(supervisorRuntimeRoot, "bin", "claude-agent-acp");
        const original = await readFile(wrapper, "utf8");
        const fixture = join(
          SUPERVISOR_DIR,
          "test",
          "fixtures",
          "mock-acp-lifecycle.mjs",
        );
        const logPath = join(supervisorRuntimeRoot, "busy-steer.jsonl");
        let runId: string | undefined;
        try {
          await writeFile(
            wrapper,
            `#!/bin/sh\nexec '${process.execPath}' '${fixture}' --steering --controlled-prompt --lines 1 --invocation-log '${logPath}' "$@"\n`,
          );
          const current = await consumeLaunchGenerator(
            launchScratchRunStaged({
              body: {
                projectId,
                runnerId,
                prompt: fixturePrompt("BUSY-" + mode),
                baseBranch: "main",
                visibility: "private",
                reasoningEffort: "high",
                attachments: [],
              },
              userId,
            }),
          );
          runId = current;
          await vi.waitFor(
            async () => {
              await advancePendingScratchWorkPass(db);
              expect(
                (await readScratchState(db, current)).scratch?.preCreateStage,
              ).toBe("ready_for_create");
            },
            { timeout: 25000, interval: 150 },
          );
          await promoteNextPending({ db, pool: "flow" });
          const adapter = await vi.waitFor(
            async () => {
              const call = (await readInvocations(logPath)).find(
                (row) => row.method === "session/prompt",
              );
              if (!call?.pid)
                throw new Error("Waiting for the fixture adapter's prompt");
              expect(
                (await listCommandsForRun(db, current)).find(
                  (c) => c.kind === "session.prompt",
                )?.state,
              ).toBe("accepted");
              return call.pid;
            },
            { timeout: 30000, interval: 200 },
          );
          const text = "Please check the attached file on the same turn.";
          const reply = await sendScratchUserMessage({
            runId: current,
            body: {
              content: text,
              attachments: [{ kind: "file_path", value: "scratch-idle.txt" }],
            },
            operatorUserId: userId,
          });
          expect(reply.delivery).toBe("steered");
          const commands = await listCommandsForRun(db, current);
          const parent = commands.find((c) => c.kind === "session.prompt");
          const steer = commands.find((c) => c.kind === "session.steer");
          if (!parent || !steer) throw new Error("Missing steering turn");
          expect(steer).toMatchObject({
            state: "succeeded",
            executionHostId: hostId,
            executionAssignmentId: parent.executionAssignmentId,
            assignmentEpoch: parent.assignmentEpoch,
            targetSessionId: parent.targetSessionId,
          });
          expect(JSON.stringify(steer.payload)).not.toContain(text);
          const { readPrivateLedgerRequest } =
            await import("@/lib/execution-host/private-command-request");
          const request = await readPrivateLedgerRequest(db, steer);
          expect(request).toMatchObject({
            parentCommandId: parent.id,
            contentBlocks: expect.arrayContaining([
              expect.objectContaining({
                type: "text",
                text: expect.stringContaining(text),
              }),
              expect.objectContaining({
                type: "workspace_file_ref",
                relativePath: "scratch-idle.txt",
                ordinal: 0,
              }),
            ]),
          });
          process.kill(adapter, "SIGUSR1");
          await harness.waitForWaitingForUser(current);
          const calls = await readInvocations(logPath);
          expect(
            calls.filter((row) => row.method === "_session/steering/received"),
          ).toHaveLength(1);
          expect(calls.filter((row) => row.method === "steer/read")).toHaveLength(
            1,
          );
        } finally {
          await writeFile(wrapper, original);
          if (runId) await stopScratchWorkbench(runId, { db, requestedBy: userId });
        }
      },
      120_000,
    );

    it("IT-RPW-12 Scenarios 1–5: launch-options, initial turn, empty launch + 1st & 2nd subsequent text turns, Web restart restore, and supervisor restart restore", async () => {
      const { db, projectId, userId, runnerId, featureBranch, privateBranch } =
        harness;

      // 1a. Real launch-options route (must NOT touch local Web Git on D/W/H)
      const optRes = await getLaunchOptions(
        new NextRequest(
          `http://localhost/api/scratch-runs/launch-options?projectId=${projectId}`,
        ),
      );
      expect(optRes.status).toBe(200);
      const optBody = (await optRes.json()) as {
        branches: string[];
        defaultBaseBranch: string | null;
      };
      expect(optBody.branches).toContain("main");
      expect(optBody.branches).toContain(featureBranch);
      expect(optBody.branches).not.toContain(privateBranch);

      // 1b. Scenario 1: Initial prompt -> assistant response
      const createdRuns: string[] = [];
      try {
        const beforeInit = (await readInvocations(harness.invocationLog)).filter(
          (r) => r.method === "session/prompt",
        ).length;
        const initReply = `REPLY-INIT-${mode}`;
        const run1Id = await consumeLaunchGenerator(
          launchScratchRunStaged({
            body: {
              projectId,
              prompt: fixturePrompt(
                initReply,
                harness.isRemote ? "claude" : undefined,
              ),
              baseBranch: "main",
              visibility: "private",
              runnerId,
              reasoningEffort: "high",
              attachments: [],
            },
            userId,
          }),
        );
        createdRuns.push(run1Id);
        if (harness.isRemote) {
          const pre = await readScratchState(db, run1Id);
          expect(pre.run?.status).toBe("Pending");
          expect(pre.scratch?.preCreateStage).toBe("pending_workspace");
          expect(pre.workspace?.ownershipKind).toBe("host_owned");
          expect(pre.workspace?.worktreePath).toBeNull();
        }
        await harness.driveToReadyAndWait(run1Id, {
          expectedAssistantText: initReply,
        });
        const afterInit = (await readInvocations(harness.invocationLog)).filter(
          (r) => r.method === "session/prompt",
        ).length;
        expect(afterInit).toBe(beforeInit + 1);
        await stopScratchWorkbench(run1Id, { db, requestedBy: harness.userId });

        // 2 & 3. Scenarios 2 & 3: Empty launch -> WaitingForUser -> 1st user message -> response -> 2nd user message -> response
        const mcpId = "scratch-recovery";
        const material = {
          transport: "stdio" as const, command: process.execPath,
          args: [join(SUPERVISOR_DIR, "test", "fixtures", "scratch-recovery-mcp.mjs")],
        };
        await db.insert(schema.platformMcpServers).values({
          id: mcpId, supportedAgents: ["claude"], trustStatus: "trusted", enabled: true, ...material,
        }).onConflictDoNothing();
        await db.insert(schema.capabilityRecords).values({
          id: randomUUID(), projectId, capabilityRefId: mcpId, kind: "mcp", label: mcpId,
          source: "platform", agents: ["claude"], enforceability: "enforced",
          selectedByDefault: false, selectable: true, material,
        });
        const run2Id = await consumeLaunchGenerator(
          launchScratchRunStaged({
            body: {
              projectId,
              prompt: "",
              capabilities: { mcpIds: [mcpId] },
              baseBranch: "main",
              visibility: "private",
              runnerId,
              reasoningEffort: "high",
              attachments: [{ kind: "file_path", value: "scratch-idle.txt" }],
            },
            userId,
          }),
        );
        createdRuns.push(run2Id);
        await harness.driveToReadyAndWait(run2Id);
        expect(
          (await readRunTranscript(db, run2Id)).filter(
            (m) => m.role === "assistant",
          ),
        ).toHaveLength(0);

        const turn1Reply = `REPLY-TURN1-${mode}`;
        await sendScratchUserMessage({
          runId: run2Id,
          body: { content: fixturePrompt(turn1Reply), attachments: [] },
          operatorUserId: userId,
        });
        await harness.waitForWaitingForUser(run2Id, turn1Reply);

        const turn2Reply = `REPLY-TURN2-${mode}`;
        await sendScratchUserMessage({
          runId: run2Id,
          body: { content: fixturePrompt(turn2Reply), attachments: [] },
          operatorUserId: userId,
        });
        await harness.waitForWaitingForUser(run2Id, turn2Reply);
        const afterTurn2 = (await readInvocations(harness.invocationLog)).filter(
          (r) => r.method === "session/prompt",
        ).length;
        expect(afterTurn2).toBe(afterInit + 2);

        // 4. Scenario 4: Restore after Web restart (fresh gateway/consumers/projector)
        await harness.restartWeb();
        const webRestartReply = `REPLY-WEB-RESTART-${mode}`;
        await sendScratchUserMessage({
          runId: run2Id,
          body: { content: fixturePrompt(webRestartReply), attachments: [] },
          operatorUserId: userId,
        });
        await harness.waitForWaitingForUser(run2Id, webRestartReply);

        // 5. Scenario 5: Restore after supervisor restart
        await harness.restartSupervisor();
        await vi.waitFor(
          async () => {
            // Wait for session.exited event from the restarted supervisor outbox
            // to retire the prior incarnation (proving host quiescence) and settle
            // the Run to Crashed.
            const activeIncarnations = await db
              .select({ id: schema.runSessionIncarnations.id })
              .from(schema.runSessionIncarnations)
              .where(
                and(
                  eq(schema.runSessionIncarnations.runId, run2Id),
                  sql`${schema.runSessionIncarnations.state} IN ('created', 'active')`,
                ),
              );
            const current = await readScratchState(db, run2Id);
            if (
              activeIncarnations.length === 0 &&
              current.scratch?.dialogStatus !== "Crashed"
            ) {
              await runReconcileSweep({
                db: db as never,
                executionHosts: createExecutionHosts({ db }),
                now: () => new Date(Date.now() + 10 * 60_000),
              });
            }
            expect(activeIncarnations).toHaveLength(0);
            const updated = await readScratchState(db, run2Id);
            expect(updated.run?.status).toBe("Crashed");
            expect(updated.scratch?.dialogStatus).toBe("Crashed");
          },
          { timeout: 30_000, interval: 250 },
        );

        const supRestartReply = `REPLY-SUP-RESTART-${mode}`;
        const recoverOrigin = process.env.AUTH_URL || "http://localhost";
        const recover = () => postRecover(
          new NextRequest(
            `${recoverOrigin}/api/scratch-runs/${run2Id}/recover`,
            {
              method: "POST",
              headers: {
                origin: recoverOrigin,
                "content-type": "application/json",
              },
              body: JSON.stringify({ prompt: fixturePrompt(supRestartReply) }),
            },
          ),
          { params: Promise.resolve({ runId: run2Id }) },
        );
        if (harness.isRemote) {
          const before = await readScratchState(db, run2Id);
          const retained = before.scratch?.preCreateIntent;
          if (!retained) throw new Error("Expected a retained host setup");
          const legacy = { ...retained };
          for (const field of ["runnerSnapshotDigest", "workspaceInputDigest", "intentDigest"])
            Reflect.deleteProperty(legacy, field);
          const effects = async () => {
            const commands = await db.select({ id: schema.executionCommands.id })
              .from(schema.executionCommands).where(and(
                eq(schema.executionCommands.runId, run2Id),
                eq(schema.executionCommands.kind, "session.create"),
              )).orderBy(schema.executionCommands.id);
            const tokens = await db.select({ id: schema.projectTokens.id, revokedAt: schema.projectTokens.revoked_at })
              .from(schema.projectTokens).where(eq(schema.projectTokens.bound_run_id, run2Id))
              .orderBy(schema.projectTokens.id);
            return { commands, tokens, messages: await readRunTranscript(db, run2Id) };
          };
          const original = await effects();
          expect(original.commands).toHaveLength(1);
          for (const preCreateIntent of [legacy, null, { version: 1 }, { ...retained, runId: run1Id }]) {
            await db.update(schema.scratchRuns).set({ preCreateIntent })
              .where(eq(schema.scratchRuns.runId, run2Id));
            const denied = await recover();
            expect(denied.status).toBe(409);
            expect(await denied.json()).toMatchObject({ details: { reason: "unsafe_to_retry" } });
            expect(await effects()).toEqual(original);
            expect((await readScratchState(db, run2Id)).run?.status).toBe("Crashed");
          }
          await db.update(schema.scratchRuns).set({ preCreateIntent: retained })
            .where(eq(schema.scratchRuns.runId, run2Id));
        }
        const recoverRes = await recover();
        if (recoverRes.status !== 202) {
          throw new Error(
            `recover failed on ${mode} (${recoverRes.status}): ${await recoverRes.text()}`,
          );
        }
        await harness.waitForWaitingForUser(run2Id, supRestartReply);

        // Subsequent text turn after supervisor recovery succeeds too
        const postSupFollowUp = `REPLY-POST-SUP-FOLLOWUP-${mode}`;
        await sendScratchUserMessage({
          runId: run2Id,
          body: { content: fixturePrompt(postSupFollowUp), attachments: [] },
          operatorUserId: userId,
        });
        await harness.waitForWaitingForUser(run2Id, postSupFollowUp);
        const invocations = await readInvocations(harness.invocationLog);
        expect(invocations.filter((r) => r.method === "session/new")).toHaveLength(2);
        expect(invocations.filter((r) => r.method === "session/prompt")).toHaveLength(beforeInit + 6);
        expect(invocations.filter((r) => r.method.startsWith("scratch-mcp/")).map((r) => r.method))
          .toEqual(["scratch-mcp/new", "scratch-mcp/resume"]);
      } finally {
        for (const id of createdRuns) {
          await stopScratchWorkbench(id, { db, requestedBy: harness.userId }).catch(() => undefined);
        }
      }
    // The poll journey includes two launches, six prompts and two reconnects.
    // Keep each operation's deadline independent of the whole journey budget.
    }, mode === "H" ? 180_000 : 120_000);

    it("Scenario 6: Credential usability after takeover / recovery", async () => {
      const { db, projectId, userId, runnerId } = harness;

      if (!harness.isRemote) {
        // Local mode: verify both Question and Knowledge tokens are active on launch and rotate cleanly on recovery
        const runId = await consumeLaunchGenerator(
          launchScratchRunStaged({
            body: {
              projectId,
              prompt: fixturePrompt(`CRED-L-INIT`),
              baseBranch: "main",
              visibility: "private",
              runnerId,
              reasoningEffort: "high",
              attachments: [],
            },
            userId,
          }),
        );
        await harness.waitForWaitingForUser(runId, "CRED-L-INIT");
        const activeTokens = await db
          .select()
          .from(schema.projectTokens)
          .where(
            and(
              eq(schema.projectTokens.bound_run_id, runId),
              isNull(schema.projectTokens.revoked_at),
            ),
          );
        const qTok = activeTokens.find(
          (t) => t.origin_kind === "scratch_question",
        );
        const kTok = activeTokens.find(
          (t) => t.origin_kind === "scratch_knowledge",
        );
        expect(qTok).toBeDefined();
        expect(kTok).toBeDefined();
        await db.transaction(async (tx) => {
          expect(
            (await lockCurrentNativeKnowledgeToken(tx as never, qTok!.id)).id,
          ).toBe(qTok!.id);
          expect(
            (await lockCurrentNativeKnowledgeToken(tx as never, kTok!.id)).id,
          ).toBe(kTok!.id);
        });
        await stopScratchWorkbench(runId, { db, requestedBy: harness.userId });
        return;
      }

      // Remote D/W/H: genuine two-worker pre-create takeover barrier on real supervisor
      const replyText = `CRED-TAKEOVER-${mode}`;
      const runId = await consumeLaunchGenerator(
        launchScratchRunStaged({
          body: {
            projectId,
            prompt: fixturePrompt(replyText),
            baseBranch: "main",
            visibility: "private",
            runnerId,
            reasoningEffort: "high",
            attachments: [],
          },
          userId,
        }),
      );
      const releaseWorkerA = Promise.withResolvers<void>();
      let workerAPromise: ReturnType<typeof dispatchOwnedScratchCreate> | null =
        null;
      try {
        await vi.waitFor(
          async () => {
            await advancePendingScratchWorkPass(db);
            const { scratch } = await readScratchState(db, runId);
            expect(scratch?.preCreateStage).toBe("ready_for_create");
          },
          { timeout: 25_000, interval: 150 },
        );

        // Claim lease as Worker A (mirroring scheduler promotion: runs.status -> Running + claimed_for_create)
        const leaseTokenA = randomUUID();
        await db.transaction(async (tx) => {
          await tx
            .update(schema.runs)
            .set({ status: "Running", resumeStartedAt: new Date() })
            .where(eq(schema.runs.id, runId));
          await tx
            .update(schema.scratchRuns)
            .set({
              preCreateStage: "claimed_for_create",
              preCreateLeaseToken: leaseTokenA,
              preCreateLeaseExpiresAt: new Date(Date.now() + 60_000),
              preCreateAttempts: 1,
            })
            .where(eq(schema.scratchRuns.runId, runId));
        });

        const enteredBarrier = Promise.withResolvers<void>();
        workerAPromise = dispatchOwnedScratchCreate(runId, {
          db,
          leaseToken: leaseTokenA,
          onBeforePreparePayload: async () => {
            enteredBarrier.resolve();
            await releaseWorkerA.promise;
          },
        });

        await enteredBarrier.promise;

        // Expire Worker A's lease and invoke production recovery -> Worker B wins
        await db
          .update(schema.scratchRuns)
          .set({
            preCreateLeaseExpiresAt: sql`clock_timestamp() - interval '5 seconds'`,
          })
          .where(eq(schema.scratchRuns.runId, runId));

        const recovered = await recoverExpiredScratchPreCreateClaims(db);
        expect(recovered).toBeGreaterThanOrEqual(1);
        await harness.waitForWaitingForUser(runId, replyText);

        // Now let stale Worker A resume after takeover!
        releaseWorkerA.resolve();
        const staleOutcome = await workerAPromise;
        workerAPromise = null;
        expect(staleOutcome.outcome).toBe("skipped");

        // Winning session's Question & Knowledge credentials must remain unrevoked and usable
        const winningTokens = await db
          .select()
          .from(schema.projectTokens)
          .where(
            and(
              eq(schema.projectTokens.bound_run_id, runId),
              isNull(schema.projectTokens.revoked_at),
            ),
          );
        const qTok = winningTokens.find(
          (t) => t.origin_kind === "scratch_question",
        );
        const kTok = winningTokens.find(
          (t) => t.origin_kind === "scratch_knowledge",
        );
        expect(qTok).toBeDefined();
        expect(kTok).toBeDefined();
        await db.transaction(async (tx) => {
          expect(
            (await lockCurrentNativeKnowledgeToken(tx as never, qTok!.id)).id,
          ).toBe(qTok!.id);
          expect(
            (await lockCurrentNativeKnowledgeToken(tx as never, kTok!.id)).id,
          ).toBe(kTok!.id);
        });

        // Follow-up message on the recovered session still works
        const followUp = `CRED-FOLLOWUP-${mode}`;
        await sendScratchUserMessage({
          runId,
          body: { content: fixturePrompt(followUp), attachments: [] },
          operatorUserId: userId,
        });
        await harness.waitForWaitingForUser(runId, followUp);
      } finally {
        releaseWorkerA.resolve();
        await workerAPromise?.catch(() => undefined);
        await stopScratchWorkbench(runId, { db, requestedBy: harness.userId }).catch(() => undefined);
      }
    }, 90_000);

    it("Scenario 7 & 8: Revoked authorization before first effect, private source refusal, and terminal assignment & capacity release", async () => {
      const { db, projectId, userId, runnerId, privateBranch } = harness;

      // 7a. Private managed branch submitted directly for project-visible Run is refused
      if (harness.isRemote) {
        await expect(
          consumeLaunchGenerator(
            launchScratchRunStaged({
              body: {
                projectId,
                prompt: "should be refused",
                baseBranch: privateBranch,
                visibility: "project",
                runnerId,
                reasoningEffort: "high",
                attachments: [],
              },
              userId,
            }),
          ),
        ).rejects.toMatchObject({
          code: expect.stringMatching(/^(PRECONDITION|EXECUTOR_UNAVAILABLE)$/u),
        });
      }

      // 7b. Revoking project membership rejects admission before any Run is created
      const countRuns = async () =>
        (
          await db
            .select({ id: schema.runs.id })
            .from(schema.runs)
            .where(eq(schema.runs.projectId, projectId))
        ).length;
      const beforeRuns = await countRuns();

      await db
        .delete(schema.projectMembers)
        .where(
          and(
            eq(schema.projectMembers.projectId, projectId),
            eq(schema.projectMembers.userId, userId),
          ),
        );
      await db
        .update(schema.users)
        .set({ role: "member" })
        .where(eq(schema.users.id, userId));
      try {
        await expect(
          consumeLaunchGenerator(
            launchScratchRunStaged({
              body: {
                projectId,
                prompt: "unauthorized launch",
                baseBranch: "main",
                visibility: "private",
                runnerId,
                reasoningEffort: "high",
                attachments: [],
              },
              userId,
            }),
          ),
        ).rejects.toMatchObject({
          code: expect.stringMatching(/^(FORBIDDEN|UNAUTHORIZED)$/u),
        });
        expect(await countRuns()).toBe(beforeRuns);
      } finally {
        await db
          .update(schema.users)
          .set({ role: "admin" })
          .where(eq(schema.users.id, userId));
        await db
          .insert(schema.projectMembers)
          .values({ projectId, userId, role: "admin" })
          .onConflictDoNothing();
      }

      // 7c. Disabling runner rejects admission before any Run/command effect
      await db
        .update(schema.platformAcpRunners)
        .set({ enabled: false })
        .where(eq(schema.platformAcpRunners.id, runnerId));
      try {
        await expect(
          consumeLaunchGenerator(
            launchScratchRunStaged({
              body: {
                projectId,
                prompt: "disabled runner launch",
                baseBranch: "main",
                visibility: "private",
                runnerId,
                reasoningEffort: "high",
                attachments: [],
              },
              userId,
            }),
          ),
        ).rejects.toMatchObject({
          code: expect.stringMatching(/^(PRECONDITION|EXECUTOR_UNAVAILABLE)$/u),
        });
        expect(await countRuns()).toBe(beforeRuns);
      } finally {
        await db
          .update(schema.platformAcpRunners)
          .set({ enabled: true })
          .where(eq(schema.platformAcpRunners.id, runnerId));
      }

      // 8. Scenario 8: Terminal assignment & capacity release under 1-slot capacity
      vi.stubEnv("MAISTER_MAX_CONCURRENT_RUNS", "1");
      const capRuns: string[] = [];
      try {
        const blockingRunId = await consumeLaunchGenerator(
          launchScratchRunStaged({
            body: {
              projectId,
              prompt: fixturePrompt(`CAP-FIRST-${mode}`),
              baseBranch: "main",
              visibility: "private",
              runnerId,
              reasoningEffort: "high",
              attachments: [],
            },
            userId,
          }),
        );
        capRuns.push(blockingRunId);
        await harness.driveToReadyAndWait(blockingRunId, {
          expectedAssistantText: `CAP-FIRST-${mode}`,
        });

        // Second launch must be refused while slot 1/1 is occupied
        await expect(
          consumeLaunchGenerator(
            launchScratchRunStaged({
              body: {
                projectId,
                prompt: fixturePrompt(`CAP-BLOCKED-${mode}`),
                baseBranch: "main",
                visibility: "private",
                runnerId,
                reasoningEffort: "high",
                attachments: [],
              },
              userId,
            }),
          ),
        ).rejects.toMatchObject({
          code: expect.stringMatching(/^(CONFLICT|EXECUTOR_UNAVAILABLE)$/u),
        });

        // Stop the first Run -> releases assignment & Scratch capacity
        await stopScratchWorkbench(blockingRunId, { db, requestedBy: harness.userId });

        const [releasedAssignment] = await db
          .select()
          .from(schema.executionAssignments)
          .where(eq(schema.executionAssignments.runId, blockingRunId))
          .orderBy(desc(schema.executionAssignments.epoch))
          .limit(1);
        expect(releasedAssignment?.state).toBe("released");
        expect(releasedAssignment?.endedAt).not.toBeNull();

        // Wait for the supervisor's session.exited proof to ingest so host slot quiescence is settled
        await vi.waitFor(
          async () => {
            const exited = await db
              .select({ id: schema.executionEvents.id })
              .from(schema.executionEvents)
              .where(
                and(
                  eq(schema.executionEvents.runId, blockingRunId),
                  eq(schema.executionEvents.source, "host"),
                  sql`${schema.executionEvents.eventType} IN ('session.exited', 'session.crashed')`,
                ),
              );
            expect(exited.length).toBeGreaterThanOrEqual(1);
          },
          { timeout: 15_000, interval: 100 },
        );

        // Now a replacement Run is admitted and completes cleanly
        const replacementReply = `CAP-REPLACEMENT-${mode}`;
        const replacementRunId = await consumeLaunchGenerator(
          launchScratchRunStaged({
            body: {
              projectId,
              prompt: fixturePrompt(replacementReply),
              baseBranch: "main",
              visibility: "private",
              runnerId,
              reasoningEffort: "high",
              attachments: [],
            },
            userId,
          }),
        );
        capRuns.push(replacementRunId);
        await harness.driveToReadyAndWait(replacementRunId, {
          expectedAssistantText: replacementReply,
        });

        await stopScratchWorkbench(replacementRunId, { db, requestedBy: harness.userId });
      } finally {
        for (const id of capRuns) {
          await stopScratchWorkbench(id, { db, requestedBy: harness.userId }).catch(() => undefined);
        }
        vi.stubEnv("MAISTER_MAX_CONCURRENT_RUNS", "4");
      }
    }, 90_000);
  },
);
