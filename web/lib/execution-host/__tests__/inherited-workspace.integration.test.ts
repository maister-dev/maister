import type { Db } from "../db";
import type {
  PostgresTestDbTemplate,
  StartedPostgresTestDb,
} from "@/test-support/pg-container";
import type { RealSupervisor } from "@/test-support/real-supervisor";

import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { and, eq, sql, TransactionRollbackError } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

import {
  WORKSPACE_GIT_CHECKPOINT_PREFIX,
  WORKSPACE_WORKLOAD_FILE,
} from "../../../../runtime/workspace-prepare";
import {
  installLocalPullRequestProvider,
  localPullRequestUrl,
} from "../../../../supervisor/test/fixtures/local-pr-provider";
import { mintPlacement } from "../placement";
import { ensureLocalExecutionHost } from "../registrar";
import { recoveryClaimSchema } from "../../../../runtime/workspace-recovery";
import { workspaceEvidenceDigest } from "../../../../runtime/workspace-prepare";
import { normalizePublicationOrigin } from "../../../../runtime/workspace-publication";
import { reserveMediaPublication } from "../media-publication-evidence";
import {
  requireRetainedCapture,
  reserveRetainedCapture,
} from "../workspace-retained-capture";
import { assertRuntimeObjectHasNoMediaHold } from "../runtime-object-holds";
import { resolveWorkspaceReceiptPeer } from "../workspace-prepare-delivery";
import * as retainedOperations from "../workspace-retained-operation";
import {
  executionHostLedgerRelaySchema,
  readLedgerControl,
} from "../transports/ledger-control";
import { claimDelivering, getCommand, insertCommand } from "../commands";
import { admitsCommandEffect } from "../command-authority";
import { claimAddressedRunStop } from "../workspace-stop";
import {
  getLatestAssignment,
  mintAssignment,
  releaseAssignmentForRun,
} from "../assignments";
import { createExecutionHosts } from "../client";
import { recoverExecutionCommands } from "../recovery";
import { canonicalLifecycleProjector } from "../events/lifecycle-projector";
import {
  startRuntimeEventConsumer,
  stopRuntimeEventConsumers,
} from "../events/consumer";
import { projectExecutionEvents } from "../events/projector";
import { projectCanonicalRuntimeObjects } from "../events/runtime-object-projector";
import {
  startCanonicalProjectionWorker,
  stopCanonicalProjectionWorker,
} from "../events/projection-runtime";
import { createLocalDirectTransport } from "../transports/local-direct";
import {
  attemptCheckpointKey,
  reserveWorkspaceGitOperation,
} from "../workspace-checkpoint";
import {
  advanceAddressedWorkspaceAdmission,
  dispatchQueuedWorkspaceCommand,
} from "../workspace-dispatch";
import * as workspacePreparation from "../workspace-preparation";
import { reserveHostWorkspace } from "../workspace-preparation";
import { readAddressedWorkspacePatch } from "../workspace-review";
import { reserveWorkspaceWorkload } from "../workspace-workloads";

import { startRealSupervisor } from "@/test-support/real-supervisor";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDbTemplate,
  startMainPostgresTestDbUpTo,
} from "@/test-support/pg-container";
import {
  addProjectMember,
  seedActiveUser,
} from "@/test-support/librarian-seed";
import { upgradeMainTestDb } from "@/test-support/migration-upgrade";
import { seedGraphRun } from "@/test-support/graph-run-seed";
import { git, initRepo } from "@/test-support/git-fixture";
import { nodeWorkloadDeclarationId } from "@/lib/flows/addressed-workload-input";
import { listCommandsForRun } from "@/lib/execution-host/commands";
import {
  agentProjectLinks,
  artifactInstances,
  executionAssignments,
  executionHosts,
  executionRuntimeObjects,
  gateChatTurns,
  hitlRequests,
  nodeAttempts,
  platformAcpRunners,
  platformRuntimeSettings,
  projects,
  runs,
  scratchRuns,
  executionCommands,
  runPublications,
  runPublicationObservations,
  runWaits,
  runSyncAttempts,
  runSessions,
  taskExternalSources,
  tasks,
  workspaces,
} from "@/lib/db/schema";
import { closeDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { resolveReturnSeedCustody } from "@/lib/tasks/return-seed";
import * as orchestratorCascade from "@/lib/workbench-lifecycle/orchestrator-cascade";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { insertHistoricalPlatformRunner } from "@/test-support/historical-platform-runners";
import {
  reserveHistoricalHostWorkspace,
  seedHistoricalAssignment,
} from "@/test-support/historical-host-workspace";

let root: string | undefined;
let template: PostgresTestDbTemplate;
let database: StartedPostgresTestDb | undefined;
let supervisor: RealSupervisor | undefined;
const session = vi.hoisted(() => ({ userId: "" }));
const drivers = vi.hoisted(() => [] as Promise<void>[]);

vi.mock("@/auth", () => ({
  auth: async () => ({ user: { id: session.userId } }),
}));

vi.mock("@/lib/flows/runner", async (importOriginal) => {
  const runner = await importOriginal<typeof import("@/lib/flows/runner")>();

  return {
    ...runner,
    runFlow: (...args: Parameters<typeof runner.runFlow>) => {
      const run = runner.runFlow(...args);

      drivers.push(run);

      return run;
    },
  };
});

beforeAll(async () => {
  template = await startMainPostgresTestDbTemplate({
    databaseName: "eh_inherited_workspace",
  });
}, 120_000);

afterAll(async () => {
  await template?.stop();
});

afterEach(async () => {
  const errors: unknown[] = [];
  const runCleanup = async (step: () => Promise<unknown> | void) => {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  };
  const results = await Promise.allSettled(drivers.splice(0));
  const currentSupervisor = supervisor;
  const currentDatabase = database;
  const currentRoot = root;

  supervisor = undefined;
  database = undefined;
  root = undefined;

  await runCleanup(() => stopCanonicalProjectionWorker());
  await runCleanup(() => stopRuntimeEventConsumers());
  await runCleanup(() => currentSupervisor?.kill());
  await runCleanup(() => closeDb());
  await runCleanup(() => {
    vi.unstubAllEnvs();
  });
  await runCleanup(() => currentDatabase?.stop());
  if (currentRoot)
    await runCleanup(() => rm(currentRoot, { recursive: true, force: true }));
  for (const result of results)
    if (result.status === "rejected") errors.push(result.reason);
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1)
    throw new AggregateError(errors, "inherited-workspace teardown failed");
});

async function waitForBlockedPeer(tx: {
  execute: (
    query: ReturnType<typeof sql>,
  ) => Promise<{ rowCount: number | null }>;
}): Promise<void> {
  await vi.waitFor(
    async () => {
      await tx.execute(sql`SELECT pg_stat_clear_snapshot()`);
      const locks = await tx.execute(sql`SELECT 1 FROM pg_stat_activity
        WHERE datname=current_database() AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`);

      expect(locks.rowCount).toBeGreaterThan(0);
    },
    { timeout: 5_000 },
  );
}

async function reserveWorkspaceFixture(options?: {
  usePullRequestProvider?: true;
  correctionOf?: string;
  fixture?: string;
  fixtureArgs?: string[];
  agent?: "codex";
  graph?: { manifest: unknown; runnerId: string };
  upgradeRetainedSync?: true;
}) {
  const validation = `printf 'validation continued%s' "{{ review_comments ?? '' }}"`;

  root = await mkdtemp(join(tmpdir(), "stage-c-inherited-workspace-"));
  const repository = await initRepo(join(root, "approved-source"));

  await writeFile(join(repository, "README.md"), "captured base\n");
  await git(repository, "add", "--", "README.md");
  await git(repository, "commit", "-m", "tracked starting state");
  const base = (await git(repository, "rev-parse", "HEAD")).trim();
  const provider = options?.usePullRequestProvider
    ? await installLocalPullRequestProvider(root, repository)
    : null;
  const databaseOptions = { databaseName: "eh_inherited_workspace" };
  const cutoff = options?.upgradeRetainedSync
    ? "0398_stage-c-addressed-drop"
    : null;
  const testDb = cutoff
    ? await startMainPostgresTestDbUpTo(databaseOptions, cutoff)
    : await template.createDatabase();

  database = testDb;
  if (cutoff) await declareCurrentTestDatabaseWriter(testDb);
  const db = database.db as unknown as Db;

  session.userId = await seedActiveUser(database.db);
  const { parseExecutableStoredFlowManifest } =
    await import("@/lib/flows/manifest-parser");
  const graphManifest = options?.graph
    ? parseExecutableStoredFlowManifest(options.graph.manifest, {
        code: "CONFIG",
        surface: "fixture",
        manifestLabel: "consensus graph",
      })
    : undefined;
  const predecessorRunId = options?.correctionOf;
  const seeded = await seedGraphRun(
    database.db,
    options?.graph?.manifest ?? {
      schemaVersion: 1,
      name: "Addressed takeover",
      compat: { engine_min: "1.2.0" },
      nodes: [
        {
          id: "work",
          type: "cli",
          action: { command: "true" },
          transitions: { success: "review" },
        },
        {
          id: "review",
          type: "human",
          finish: {
            human: {
              role: "maintainer",
              decisions: ["approve", "takeover", "rework"],
              commentsVar: "review_comments",
            },
          },
          transitions: {
            approve: "done",
            takeover: "validate",
            rework: "validate",
          },
          rework: {
            allowedTargets: ["validate"],
            workspacePolicies: ["keep", "fresh-attempt"],
            maxLoops: 2,
            commentsVar: "review_comments",
          },
        },
        {
          id: "validate",
          type: "cli",
          action: { command: validation },
          transitions: { success: "done" },
        },
      ],
    },
    {
      repoPath: join(root, "web-has-no-repo"),
      workspace: false,
      agent: options?.agent,
      executorId: options?.graph?.runnerId,
      flowRevision: true,
      run: { status: "Pending", createdByUserId: session.userId },
      ...(predecessorRunId ? {
        insertRun: async (run: typeof runs.$inferInsert) => {
          await db.insert(runs).values({
            ...run,
            executionRole: "auxiliary",
            executionWitness: {
              version: 1, role: "auxiliary", targetKind: "flow", flowId: run.flowId ?? null,
              attachmentId: null, targetRevision: 0, inputRevision: 1, attachmentDigest: null,
              resultContractSha256: null, predecessorRunId,
              predecessorHandoff: {
                version: 1, kind: "return_for_corrections", predecessorRunId, verifiedSeedSha: base,
                hitlRequestId: null, acceptedAnswerId: null, preservedSnapshotRef: null,
              },
            },
          });
        },
      } : {}),
      ...(options?.graph && graphManifest
        ? {
            insertRun: async (run: typeof runs.$inferInsert) => {
              if (!root || !options.graph)
                throw new Error("Missing graph fixture");
              const { insertConsensusCarrier } =
                await import("@/test-support/consensus-carrier");

              await insertConsensusCarrier(
                testDb,
                root,
                options.graph.runnerId,
                graphManifest,
                run,
              );
            },
          }
        : {}),
      ...(cutoff
        ? {
            insertRunner: (runner) =>
              insertHistoricalPlatformRunner(testDb.db, runner),
            insertTask: async (task) => {
              await testDb.pool.query(
                `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id)
                 VALUES ($1,$2,$3,$4,$5,$6)`,
                [
                  task.id,
                  task.projectId,
                  task.number,
                  task.title,
                  task.prompt,
                  task.flowId,
                ],
              );
            },
            insertRun: async (run) => {
              await testDb.pool.query(
                `INSERT INTO runs
          (id, task_id, project_id, flow_id, flow_revision_id, flow_version, status, created_by_user_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
                [
                  run.id,
                  run.taskId,
                  run.projectId,
                  run.flowId,
                  run.flowRevisionId,
                  run.flowVersion,
                  run.status,
                  run.createdByUserId,
                ],
              );
            },
          }
        : {}),
    },
  );
  const { projectId, runId } = seeded;
  const { captureAddressedFlowPersonas } =
    await import("@/lib/agents/addressed-flow-persona");
  const { compileManifest } = await import("@/lib/flows/graph/compile");
  const personaFiles = graphManifest
    ? await captureAddressedFlowPersonas(
        db,
        projectId,
        compileManifest(graphManifest),
        "consensus-fixture:writer",
        "ordinary",
      )
    : [];

  await rm(seeded.runtimeRoot, { recursive: true, force: true });
  await rm(seeded.worktreePath, { recursive: true, force: true });
  await addProjectMember(database.db, {
    userId: session.userId,
    projectId,
    role: "member",
  });
  vi.stubEnv("DB_URL", database.databaseUrl);
  vi.stubEnv("MAISTER_RUNTIME_ROOT", join(root, "manager-runtime"));
  supervisor = await startRealSupervisor({
    fixture: options?.fixture ?? "mock-acp-adapter-resumable.mjs",
    fixtureArgs: options?.fixtureArgs,
    fixtureAdapters: ["codex"],
    env: {
      MAISTER_WORKSPACE_REPOSITORIES: JSON.stringify({
        [projectId]: provider?.source ?? repository,
      }),
      ...(provider ? { PATH: provider.path } : {}),
    },
  });
  const health = (await (await fetch(supervisor.url + "/health")).json()) as {
    host: { hostKey: string };
  };

  vi.stubEnv("MAISTER_SUPERVISOR_URL", supervisor.url);
  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", health.host.hostKey);
  const transport = createLocalDirectTransport();
  const registration = await ensureLocalExecutionHost({
    db,
    transport,
    // Direct runner refresh reads the entire current row. Defer it until after replay.
    refreshDirectRunners: !cutoff,
  });

  if (registration.status !== "registered")
    throw new Error("fixture supervisor did not register");
  const { host } = registration;
  const initial = await db.transaction(async (tx) => {
    // The historical schema predates the Stage D launch reservation tables.
    const assignment = cutoff
      ? await seedHistoricalAssignment(tx, { hostId: host.id, runId })
      : await mintPlacement(tx, { host, runId, reason: "launch" });
    const reserveWorkspace = cutoff
      ? reserveHistoricalHostWorkspace
      : reserveHostWorkspace;

    await reserveWorkspace(
      tx,
      { host, assignment },
      { projectId, branch: "fixture", baseCommit: base },
      {
        mode: "ownWorktree",
        repositoryId: projectId,
        commit: base,
        inputDigest: "a".repeat(64),
      },
      [
        ...personaFiles,
        {
          path: WORKSPACE_WORKLOAD_FILE,
          bytes: Buffer.from(
            JSON.stringify([
              {
                id: "fixture-edit",
                workload: "cli",
                command: "printf 'after handoff\\n' > README.md",
                timeoutMs: 5_000,
              },
              {
                id: nodeWorkloadDeclarationId("validate"),
                workload: "cli",
                command: validation,
                timeoutMs: 5_000,
              },
            ]),
          ),
        },
      ],
    );

    return assignment;
  });
  const readWorkspace = async () =>
    (await db.select().from(workspaces).where(eq(workspaces.runId, runId)))[0];

  if (cutoff) {
    const readStoredWorkspace = async (): Promise<Record<string, unknown>> => {
      const result = await db.execute<{
        workspace: Record<string, unknown>;
      }>(sql`
        SELECT to_jsonb(w) AS workspace FROM workspaces AS w WHERE run_id = ${runId}
      `);
      const workspace = result.rows[0]?.workspace;

      if (!workspace) throw new Error("Retained upgrade workspace is missing");

      return workspace;
    };
    const previousWorkspace = await readStoredWorkspace();
    const previousAssignment = await getLatestAssignment(db, runId);
    const previousCommands = await listCommandsForRun(db, runId);

    await upgradeMainTestDb(testDb, cutoff);
    const upgradedWorkspace = await readStoredWorkspace();

    expect(
      Object.fromEntries(
        Object.keys(previousWorkspace).map((column) => [
          column,
          upgradedWorkspace[column],
        ]),
      ),
    ).toEqual(previousWorkspace);
    expect(await getLatestAssignment(db, runId)).toEqual(previousAssignment);
    expect(await listCommandsForRun(db, runId)).toEqual(previousCommands);
  }
  const current = cutoff
    ? await ensureLocalExecutionHost({ db, transport })
    : registration;

  if (current.status !== "registered" || current.host.id !== host.id)
    throw new Error("The retained fixture lost its original supervisor");
  startRuntimeEventConsumer({ db, transport, executionHostId: host.id });
  const projectEvidence = async () => {
    await projectCanonicalRuntimeObjects({ db, runId });
    await projectExecutionEvents({
      db,
      projector: canonicalLifecycleProjector,
      runId,
    });
  };
  const settle = async (commandId: string): Promise<void> => {
    await dispatchQueuedWorkspaceCommand(db, { runId, commandId });
    await vi.waitFor(
      async () => {
        await projectEvidence();
        expect(await getCommand(db, commandId)).toMatchObject({
          state: "succeeded",
        });
      },
      { timeout: 10_000 },
    );
  };
  const patchOf = async (
    workspace: typeof workspaces.$inferSelect,
  ): Promise<string> => {
    let patch: string | undefined;
    const reading = readAddressedWorkspacePatch({
      db,
      workspace,
      range: { base },
      signal: AbortSignal.timeout(10_000),
    }).then(({ patch: observed }) => {
      patch = observed;
    });

    try {
      await vi.waitFor(
        async () => {
          await projectEvidence();
          expect(patch).toBeDefined();
        },
        { timeout: 10_000 },
      );
      if (patch === undefined)
        throw new Error("workspace evidence did not settle");

      return patch;
    } finally {
      await reading;
    }
  };

  return {
    db,
    host: current.host,
    initial,
    base,
    projectId,
    repository,
    runId,
    readWorkspace,
    projectEvidence,
    patchOf,
    settle,
    supervisor,
  };
}

async function prepareWorkspaceFixture(
  options?: Parameters<typeof reserveWorkspaceFixture>[0],
) {
  const fixture = await reserveWorkspaceFixture(options);
  const { db, runId, readWorkspace, projectEvidence } = fixture;
  // Checkout creation and input materialization have independent receipts.
  const advance = async () => {
    await advanceAddressedWorkspaceAdmission(db, runId);
    await projectEvidence();

    return readWorkspace();
  };

  await vi.waitFor(
    async () => {
      expect((await advance()).executionWorkspaceId).toEqual(
        expect.any(String),
      );
    },
    { timeout: 10_000 },
  );
  await vi.waitFor(
    async () => {
      expect(await advance()).toMatchObject({
        worktreePath: null,
        workspaceMaterializationGeneration: 1,
      });
    },
    { timeout: 10_000 },
  );

  return fixture;
}

it("IT-RPC-11 IT-EDGE-RPC-07 settles a late stopped checkout without resuming preparation", async () => {
  const {
    db,
    initial,
    runId,
    projectEvidence,
    readWorkspace,
    supervisor: owner,
  } = await reserveWorkspaceFixture();
  const [prepare] = await listCommandsForRun(db, runId);

  expect(prepare.kind).toBe("workspace.prepare");
  await dispatchQueuedWorkspaceCommand(db, { runId, commandId: prepare.id });
  const operation = await getCommand(db, prepare.id);

  expect(operation?.state).toBe("accepted");
  const claim = await claimAddressedRunStop(db, runId, session.userId);

  expect(claim.assignmentId).toBe(initial.id);
  const assignment = await getLatestAssignment(db, runId);

  expect(assignment?.addressedStopRequestedAt).toBeInstanceOf(Date);
  expect(await admitsCommandEffect(db, prepare, assignment ?? undefined)).toBe(
    false,
  );
  // Simulate another replica winning the terminal transition before outbox replay.
  await db.transaction(async (tx) => {
    await tx.update(runs).set({ status: "Review" }).where(eq(runs.id, runId));
    await releaseAssignmentForRun(tx, runId, "stopped");
  });
  await vi.waitFor(
    async () => {
      await projectEvidence();
      expect(await getCommand(db, prepare.id)).toMatchObject({
        state: "succeeded",
      });
    },
    { timeout: 10_000 },
  );
  const recovered = await readWorkspace();
  const handle = recovered.executionWorkspaceId;

  if (!handle) throw new Error("Late checkout must be retained for cleanup");
  expect(privateCheckoutPath(owner, handle)).toContain("managed-workspaces");
  expect(recovered.workspaceMaterializationGeneration).toBeNull();
  expect(await getLatestAssignment(db, runId)).toMatchObject({
    id: initial.id,
    state: "released",
    executionWorkspaceId: handle,
    releasedReason: "stopped",
  });
  await projectEvidence();
  expect((await listCommandsForRun(db, runId)).map(({ kind }) => kind)).toEqual(
    ["workspace.prepare"],
  );
  expect(
    await db
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, runId)),
  ).toEqual([{ status: "Review" }]);
}, 60_000);

it("IT-RPC-11 IT-EDGE-RPC-07 Stop retires a delivery agent while its accepted inputs finish", async () => {
  const { db, runId, projectEvidence, readWorkspace, initial, settle } =
    await reserveWorkspaceFixture();
  const [prepare] = await listCommandsForRun(db, runId);

  await settle(prepare.id);
  await advanceAddressedWorkspaceAdmission(db, runId);
  const materialize = (await listCommandsForRun(db, runId)).find(
    (command) => command.kind === "workspace.materialize",
  );

  if (!materialize) throw new Error("Expected pending materialization");
  expect(materialize.state).toBe("accepted");
  await db
    .update(runs)
    .set({
      runKind: "agent",
      agentKind: "code_delivery",
      agentWorkspace: "worktree",
    })
    .where(eq(runs.id, runId));
  const claim = await claimAddressedRunStop(db, runId, session.userId);

  expect(claim.assignmentId).toBe(initial.id);
  await vi.waitFor(
    async () => {
      await projectEvidence();
      expect(await getCommand(db, materialize.id)).toMatchObject({
        state: "succeeded",
        result: { cleanupOnly: true },
      });
    },
    { timeout: 10_000 },
  );
  expect((await readWorkspace()).workspaceMaterializationGeneration).toBeNull();
  const { stopRunForUser } = await import("@/lib/runs/stop");

  expect(await stopRunForUser(session.userId, runId)).toMatchObject({
    ok: true,
    runStatus: "Abandoned",
  });
  expect(await getLatestAssignment(db, runId)).toMatchObject({
    id: initial.id,
    state: "released",
  });
  expect(
    (await listCommandsForRun(db, runId)).some(
      ({ kind }) => kind === "session.create",
    ),
  ).toBe(false);
}, 60_000);

it("IT-RPC-11 Scratch Stop owns pending settlement across worker restart", async () => {
  const { db, runId, base, projectId, initial } =
    await reserveWorkspaceFixture();
  const {
    settlePendingScratchPreCreateTerminal,
    reconcileExpiredPendingScratchDeadlines,
  } = await import("@/lib/scratch-runs/pending-recovery");
  const { recoverAddressedFlowStop, recoverAddressedScratchStop } =
    await import("@/lib/runs/stop");

  await db
    .update(runs)
    .set({ runKind: "scratch", flowId: null, taskId: null })
    .where(eq(runs.id, runId));
  await db.insert(scratchRuns).values({
    runId,
    projectId,
    name: "Pending Stop",
    initialPrompt: "stop before preparation",
    baseBranch: "main",
    baseCommit: base,
    targetBranch: "main",
    dialogStatus: "Running",
    createdByUserId: session.userId,
    preCreateStage: "pending_workspace",
    preCreateDeadlineAt: new Date(0),
  });

  await claimAddressedRunStop(db, runId, session.userId);
  expect(await reconcileExpiredPendingScratchDeadlines(db, { runId })).toBe(0);
  expect(
    await settlePendingScratchPreCreateTerminal({
      db,
      runId,
      errorCode: "PRECONDITION",
      reason: "workspace_preparation_refused",
    }),
  ).toEqual({ settled: false, reason: "stop_requested" });
  expect(await getLatestAssignment(db, runId)).toMatchObject({
    id: initial.id,
    state: "active",
  });
  await recoverAddressedFlowStop(db);
  expect(await getLatestAssignment(db, runId)).toMatchObject({
    id: initial.id,
    state: "active",
  });
  await recoverAddressedScratchStop(db);
  expect(await getLatestAssignment(db, runId)).toMatchObject({
    id: initial.id,
    state: "released",
    releasedReason: "stopped",
  });
  expect(
    await db.select().from(scratchRuns).where(eq(scratchRuns.runId, runId)),
  ).toMatchObject([
    {
      dialogStatus: "Abandoned",
      preCreateStage: "blocked",
      preCreateLeaseToken: null,
      preCreateLeaseExpiresAt: null,
      preCreateNextAttemptAt: null,
    },
  ]);
  expect(await listCommandsForRun(db, runId)).toMatchObject([
    { kind: "workspace.prepare", state: "failed" },
  ]);
}, 60_000);

it("IT-RPC-11 Stop fences lost delivery before checkout and waits for outbox proof", async () => {
  const { db, runId, host, initial, readWorkspace } =
    await reserveWorkspaceFixture();
  const [prepare] = await listCommandsForRun(db, runId);

  await claimDelivering(db, prepare.id, 0);
  await db
    .update(executionCommands)
    .set({ transportState: "reconciliation_required" })
    .where(eq(executionCommands.id, prepare.id));
  const stop = executionHostLedgerRelaySchema.parse({
    operation: "stopWorkspacePreparation",
    arguments: [prepare.id],
  });
  const unauthorized = {
    details: { reason: "execution_host_command_not_owned" },
  };

  await expect(readLedgerControl(db, host.id, stop)).rejects.toMatchObject(
    unauthorized,
  );
  await claimAddressedRunStop(db, runId, session.userId);
  expect(await readLedgerControl(db, host.id, stop)).toMatchObject({
    arguments: [
      null,
      { command: { id: prepare.id }, owner: { assignmentId: initial.id } },
    ],
  });
  await expect(
    readLedgerControl(db, host.id, {
      ...stop,
      operation: "sendWorkspacePreparation",
    }),
  ).rejects.toMatchObject(unauthorized);
  const { stopRunForUser } = await import("@/lib/runs/stop");

  startCanonicalProjectionWorker();
  const result = await stopRunForUser(session.userId, runId);

  expect(result).toMatchObject({ ok: true, runStatus: "Review" });
  expect(await getCommand(db, prepare.id)).toMatchObject({
    state: "failed",
    transportState: "acknowledged",
    lastError: {
      details: { reason: "addressed_stop_before_workspace_delivery" },
      eventId: expect.any(String),
    },
  });
  expect((await readWorkspace()).executionWorkspaceId).toBeNull();
  expect(await getLatestAssignment(db, runId)).toMatchObject({
    id: initial.id,
    state: "released",
    releasedReason: "stopped",
  });
  await expect(readLedgerControl(db, host.id, stop)).rejects.toMatchObject(
    unauthorized,
  );
}, 60_000);

it("IT-EDGE-RPC-07 refuses supersession until an accepted checkout has a disposal owner", async () => {
  const {
    db,
    runId,
    host,
    initial,
    readWorkspace,
    projectEvidence,
    supervisor: owner,
  } = await reserveWorkspaceFixture();
  const [prepare] = await listCommandsForRun(db, runId);

  await dispatchQueuedWorkspaceCommand(db, { runId, commandId: prepare.id });
  expect(await getCommand(db, prepare.id)).toMatchObject({ state: "accepted" });
  const replace = () =>
    db.transaction((tx) =>
      mintAssignment(tx, { runId, hostId: host.id, reason: "launch" }),
    );

  await expect(replace()).rejects.toMatchObject({
    code: "CONFLICT",
    details: { reason: "workspace_preparation_pending" },
  });
  await claimAddressedRunStop(db, runId, session.userId);
  await vi.waitFor(
    async () => {
      await projectEvidence();
      expect(await getCommand(db, prepare.id)).toMatchObject({
        state: "succeeded",
        result: { cleanupOnly: true },
      });
    },
    { timeout: 10_000 },
  );
  const { id, executionWorkspaceId: handle } = await readWorkspace();

  if (!handle) throw new Error("The original checkout needs a disposal owner");
  const checkout = privateCheckoutPath(owner, handle);
  const common = await git(
    checkout,
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  );
  const now = new Date();

  await db.transaction(async (tx) => {
    await tx
      .update(runs)
      .set({ status: "Done", endedAt: now })
      .where(eq(runs.id, runId));
    await releaseAssignmentForRun(tx, runId, "stopped");
    await tx
      .update(workspaces)
      .set({ scheduledRemovalAt: now })
      .where(eq(workspaces.id, id));
  });
  await expect(replace()).rejects.toMatchObject({ code: "CONFLICT" });
  startCanonicalProjectionWorker();
  const { archiveExpiredAddressedWorkbench } =
    await import("@/lib/workbench-lifecycle/service");

  expect(await archiveExpiredAddressedWorkbench(db, id, now)).toMatchObject({
    workspaceRemoved: true,
  });
  await expect(stat(checkout)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await git(common, "worktree", "list", "--porcelain")).not.toContain(
    checkout,
  );
  expect(
    (await listCommandsForRun(db, runId)).filter(
      ({ kind }) => kind === "workspace.release",
    ),
  ).toMatchObject([{ state: "succeeded", executionAssignmentId: initial.id }]);
  expect(await getLatestAssignment(db, runId)).toMatchObject({
    id: initial.id,
    state: "released",
  });
}, 60_000);

function privateCheckoutPath(
  owningHost: RealSupervisor,
  handle: string,
): string {
  const state = new DatabaseSync(join(owningHost.stateDir, "state.sqlite"), {
    readOnly: true,
  });

  try {
    const path = state
      .prepare("SELECT real_path AS path FROM workspaces WHERE id=?")
      .get(handle)?.path;

    if (typeof path !== "string")
      throw new Error("The supervisor did not retain the checkout");

    return path;
  } finally {
    state.close();
  }
}

it("IT-RPW-09 IT-EDGE-RPW-06 serializes shared writers against the retained parent generation", async () => {
  const { db, projectId, runId, host, readWorkspace } =
    await prepareWorkspaceFixture({ agent: "codex" });

  await db.update(runs).set({ status: "Running" }).where(eq(runs.id, runId));
  const [session] = await db
    .select()
    .from(runSessions)
    .where(eq(runSessions.runId, runId));

  if (!session.runnerId || !root || !database)
    throw new Error("Missing shared writer fixture");
  const { installConsensusWriter } =
    await import("@/test-support/consensus-draft");

  await installConsensusWriter(database, root, {
    projectId,
    runnerId: session.runnerId,
  });
  await db
    .insert(platformRuntimeSettings)
    .values({ id: "singleton", defaultRunnerId: session.runnerId })
    .onConflictDoUpdate({
      target: platformRuntimeSettings.id,
      set: { defaultRunnerId: session.runnerId },
    });
  const { launchAgentRun } = await import("@/lib/agents/launch");
  const parent = await readWorkspace();
  const launch = (rootRunId: string) =>
    launchAgentRun({
      db,
      projectId,
      parentRunId: runId,
      rootRunId,
      agentId: "consensus-fixture:writer",
      launchMode: "manual",
      workspace: "worktree",
      workspaceMode: "shared",
      trigger: { source: "flow" },
    });

  await expect(launch(randomUUID())).rejects.toMatchObject({
    code: "CONFLICT",
    details: { reason: "delegation_root_changed" },
  });
  const children = [await launch(runId), await launch(runId)].map((child) => {
    if ("deduped" in child)
      throw new Error("Unexpected shared launch deduplication");

    return child;
  });
  const { markWaitingOnChildren } =
    await import("@/lib/runs/state-transitions");

  expect(await markWaitingOnChildren(runId, { db })).toMatchObject({
    ok: true,
  });
  for (const child of children) {
    const [prepare] = await listCommandsForRun(db, child.runId);

    expect(prepare).toMatchObject({
      kind: "workspace.prepare",
      executionHostId: host.id,
      payload: {
        mode: "sharedWorktree",
        parentHandle: parent.executionWorkspaceId,
        parentGeneration: parent.workspaceGeneration,
      },
    });
    await vi.waitFor(
      async () => {
        await advanceAddressedWorkspaceAdmission(db, child.runId);
        await projectCanonicalRuntimeObjects({ db, runId: child.runId });
        await projectExecutionEvents({
          db,
          runId: child.runId,
          projector: canonicalLifecycleProjector,
        });
        const [workspace] = await db
          .select()
          .from(workspaces)
          .where(eq(workspaces.runId, child.runId));

        expect(workspace).toMatchObject({
          rootWorkspaceId: parent.id,
          workspaceMaterializationGeneration: 1,
          worktreePath: null,
        });
      },
      { timeout: 20_000 },
    );
  }
  const { tryStartRun } = await import("@/lib/scheduler");
  const decisions = await Promise.all(
    children.map((child) => tryStartRun(child.runId, { db })),
  );

  expect(decisions.filter((result) => result.started)).toHaveLength(1);
  expect(await readWorkspace()).toMatchObject({
    removedAt: null,
    executionWorkspaceId: parent.executionWorkspaceId,
    workspaceGeneration: parent.workspaceGeneration,
  });
}, 90000);

it("IT-RPW-09 IT-EDGE-RPW-06 parks an addressed consensus graph without a Web checkout", async () => {
  const runnerId = randomUUID();
  const manifest = {
    schemaVersion: 1,
    name: "Park on B",
    compat: { engine_min: "1.5.0" },
    nodes: [
      {
        type: "consensus",
        id: "decide",
        prompt: "Review the proposed implementation.",
        participants: [
          { id: "author", runner: runnerId },
          { id: "qa", agent: "consensus-fixture:writer" },
        ],
        material_axes: ["scope", "risk"],
        rounds: { mode: "single_pass", max: 1 },
        workspace: { mode: "repo_read" },
        on_no_consensus: "escalate",
        synthesizer: { agent: "consensus-fixture:writer" },
        output: {
          produces: [
            { id: "consensus_plan", kind: "plan", current: true },
            { id: "debate_log", kind: "human_note", current: true },
          ],
        },
        transitions: { success: "done" },
      },
    ],
  };
  const { db, runId, readWorkspace } = await prepareWorkspaceFixture({
    agent: "codex",
    graph: { manifest, runnerId },
  });

  await db.update(runs).set({ status: "Running" }).where(eq(runs.id, runId));
  const { readAddressedFlowPersona } =
    await import("@/lib/agents/addressed-flow-persona");
  const { consensusRoleStep } =
    await import("@/lib/flows/graph/consensus/role-step");
  const agentId = "consensus-fixture:writer";

  for (const key of [
    consensusRoleStep("decide", { verifier: "qa" }),
    consensusRoleStep("decide", { synthesizer: true }),
  ]) {
    expect(
      await readAddressedFlowPersona(db, runId, key, agentId),
    ).toMatchObject({ stepId: key, agentId });
  }
  await expect(
    readAddressedFlowPersona(
      db,
      runId,
      consensusRoleStep("decide", { verifier: "author" }),
      agentId,
    ),
  ).rejects.toMatchObject({ code: "PRECONDITION" });
  const { runFlow } = await import("@/lib/flows/runner");

  startCanonicalProjectionWorker();
  await runFlow(runId, { db, executionHosts: createExecutionHosts({ db }) });
  const [parked] = await db.select().from(runs).where(eq(runs.id, runId));

  expect(parked.status).toBe("WaitingOnChildren");
  expect((await getLatestAssignment(db, runId))?.state).toBe("released");
  const drafts = await db
    .select()
    .from(runs)
    .where(eq(runs.parentRunId, runId));

  expect(drafts).toHaveLength(2);
  expect((await readWorkspace()).removedAt).toBeNull();
}, 90000);

it("IT-RPW-09 IT-EDGE-RPW-06 prepares consensus drafts on the parent host and rejoins the same round", async () => {
  const { db, runId, projectId, initial, base, host, readWorkspace } =
    await prepareWorkspaceFixture({ agent: "codex" });
  const [parent] = await db
    .update(runs)
    .set({ taskId: null, status: "Running", currentStepId: "decide" })
    .where(eq(runs.id, runId))
    .returning();
  const [runner] = await db
    .select()
    .from(runSessions)
    .where(eq(runSessions.runId, runId));

  if (!runner.runnerId)
    throw new Error("The fixture needs a selectable runner");
  const { installConsensusWriter } =
    await import("@/test-support/consensus-draft");

  if (!database || !root) throw new Error("Missing consensus fixture");
  await installConsensusWriter(database, root, {
    projectId,
    runnerId: runner.runnerId,
  });
  await db
    .insert(platformRuntimeSettings)
    .values({ id: "singleton", defaultRunnerId: runner.runnerId })
    .onConflictDoUpdate({
      target: platformRuntimeSettings.id,
      set: { defaultRunnerId: runner.runnerId },
    });
  const nodeAttemptId = randomUUID();

  await db.insert(nodeAttempts).values({
    id: nodeAttemptId,
    runId,
    nodeId: "decide",
    nodeType: "consensus",
    attempt: 1,
    status: "Running",
    executionAssignmentId: initial.id,
  });
  const { launchConsensusDraftRuns } =
    await import("@/lib/flows/graph/consensus/drafts");
  const input = {
    db,
    rootDb: db,
    projectId,
    taskId: null,
    flowRevisionId: parent.flowRevisionId,
    runDefaultRunnerId: runner.runnerId,
    runnerProfiles: undefined,
    parentRunId: runId,
    rootRunId: runId,
    nodeId: "decide",
    nodeAttemptId,
    round: 1,
    prompts: [{ participantId: "qa", prompt: "Check the proposed change." }],
    participants: [{ id: "qa", runner: runner.runnerId }],
    workspaceMode: "repo_read" as const,
  };
  const participants = [
    ...input.participants,
    { id: "writer", agent: "consensus-fixture:writer" },
  ];
  const round = {
    ...input,
    participants,
    prompts: [
      ...input.prompts,
      { participantId: "writer", prompt: "Review independently." },
    ],
  };
  const { resolveAgentLaunchRuntime } = await import("@/lib/agents/launch");
  const writerId = "consensus-fixture:writer";
  const { resolution: pinned } = await resolveAgentLaunchRuntime({
    projectId,
    agentId: writerId,
    trigger: { source: "flow" },
    db,
  });

  await db.insert(runSessions).values({
    id: randomUUID(),
    runId,
    sessionName: "consensus:decide:writer",
    runnerId: pinned.runnerId,
    runnerSnapshot: pinned.runnerSnapshot,
    runnerResolutionTier: pinned.runnerResolutionTier,
  });
  await expect(launchConsensusDraftRuns(input)).rejects.toMatchObject({
    details: { reason: "launch_input_snapshot_incomplete" },
  });
  const { resolveConsensusRunnerSlot } =
    await import("@/lib/flows/graph/consensus/roles");
  const qa = await resolveConsensusRunnerSlot({
    db,
    projectId,
    flowRevisionId: parent.flowRevisionId,
    runDefaultRunnerId: runner.runnerId,
    runnerProfiles: undefined,
    slotKey: "consensus:decide:qa",
    slot: runner.runnerId,
    roleLabel: "qa",
  });

  await db.insert(runSessions).values({
    id: randomUUID(),
    runId,
    sessionName: "consensus:decide:qa",
    runnerId: qa.runnerId,
    runnerSnapshot: qa.runnerSnapshot,
    runnerResolutionTier: qa.runnerResolutionTier,
  });
  const replacement = randomUUID();

  await db
    .insert(platformAcpRunners)
    .values(testPlatformRunnerRow(replacement, "codex"));
  const setRunner = (runnerOverrideId: string) =>
    db
      .update(agentProjectLinks)
      .set({ runnerOverrideId })
      .where(
        and(
          eq(agentProjectLinks.agentId, writerId),
          eq(agentProjectLinks.projectId, projectId),
        ),
      );

  await setRunner(replacement);
  await expect(
    launchConsensusDraftRuns({
      ...round,
      participants: round.participants.filter(({ id }) => id === "writer"),
      prompts: round.prompts.filter(
        ({ participantId }) => participantId === "writer",
      ),
    }),
  ).rejects.toMatchObject({ details: { reason: "launch_runner_changed" } });
  expect(
    await db
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.parentRunId, runId)),
  ).toEqual([]);
  await setRunner(pinned.runnerId);
  const children = await launchConsensusDraftRuns(round);

  expect(children.map((child) => child.participantKind)).toEqual([
    "runner",
    "agent",
  ]);
  expect(await launchConsensusDraftRuns(round)).toEqual(children);
  const { markWaitingOnChildren } =
    await import("@/lib/runs/state-transitions");

  expect(await markWaitingOnChildren(runId, { db })).toMatchObject({
    ok: true,
  });
  expect((await getLatestAssignment(db, runId))?.state).toBe("released");
  for (const draft of children) {
    const commands = await listCommandsForRun(db, draft.runId);

    expect(commands.map((c) => c.kind)).toEqual(["workspace.prepare"]);
    expect(commands[0]).toMatchObject({
      executionHostId: host.id,
      payload: {
        mode: "readOnlyCheckout",
        repositoryId: projectId,
        commit: base,
      },
    });
    expect(draft.status).toBe("Pending");

    await vi.waitFor(
      async () => {
        await advanceAddressedWorkspaceAdmission(db, draft.runId);
        await projectCanonicalRuntimeObjects({ db, runId: draft.runId });
        await projectExecutionEvents({
          db,
          runId: draft.runId,
          projector: canonicalLifecycleProjector,
        });
        const [owned] = await db
          .select()
          .from(workspaces)
          .where(eq(workspaces.runId, draft.runId));

        expect(owned).toMatchObject({
          ownershipKind: "host_owned",
          worktreePath: null,
          baseCommit: base,
          workspaceMaterializationGeneration: 1,
        });
        expect(owned.executionWorkspaceId).not.toBe(
          (await readWorkspace()).executionWorkspaceId,
        );
      },
      { timeout: 20_000 },
    );
  }
  await expect(
    launchConsensusDraftRuns({
      ...input,
      prompts: [{ participantId: "qa", prompt: "Changed input" }],
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  const { assertWorkspaceRunAuthority } =
    await import("../workspace-input-authority");

  await db.update(runs).set({ status: "Abandoned" }).where(eq(runs.id, runId));
  for (const draft of children) {
    await expect(
      assertWorkspaceRunAuthority(db, draft.runId),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "consensus_child_scope_changed" },
    });
    expect(
      (await listCommandsForRun(db, draft.runId)).filter(
        (command) => command.kind === "workspace.prepare",
      ),
    ).toHaveLength(1);
  }
}, 90_000);

it("IT-RPW-08 IT-EDGE-RPW-05 Gate Chat restores the sealed pause after each host turn", async () => {
  const {
    db,
    initial,
    runId,
    readWorkspace,
    supervisor: owner,
  } = await prepareWorkspaceFixture({
    fixtureArgs: ["--gate-chat-edit"],
    agent: "codex",
  });
  const workspace = await readWorkspace();

  if (!workspace.executionWorkspaceId)
    throw new Error("Missing owned checkout");
  const checkout = privateCheckoutPath(owner, workspace.executionWorkspaceId);

  await db
    .update(runs)
    .set({ status: "Running", currentStepId: "review" })
    .where(eq(runs.id, runId));
  const hosts = createExecutionHosts({ db });
  const client = await hosts.forAssignment({ id: initial.id });
  const issued = await client.createSession({
    stepId: "work",
    executor: { agent: "codex", model: "gpt-5.4" },
  });

  await db
    .update(runSessions)
    .set({
      acpSessionId: issued.acpSessionId,
      hostSessionId: issued.hostSessionId,
    })
    .where(eq(runSessions.runId, runId));
  const hitlRequestId = randomUUID();

  await db.update(runs).set({ status: "NeedsInput" }).where(eq(runs.id, runId));
  const attemptId = randomUUID();

  await db.insert(nodeAttempts).values({
    id: attemptId,
    runId,
    nodeId: "review",
    nodeType: "human",
    attempt: 1,
    status: "NeedsInput",
    executionAssignmentId: initial.id,
  });
  await db.insert(hitlRequests).values({
    id: hitlRequestId,
    runId,
    stepId: "review",
    kind: "human",
    prompt: "Review the change",
    schema: { kind: "human" },
  });
  await writeFile(join(checkout, "README.md"), "approved baseline\n");
  await writeFile(join(checkout, "prior.txt"), "prior untracked\n");
  startCanonicalProjectionWorker();
  const { recoverExpiredGateChatTurns, sendGateChatTurn } =
    await import("@/lib/services/gate-chat");
  const ask = (message: string) =>
    sendGateChatTurn({
      runId,
      hitlRequestId,
      message,
      db,
      executionHosts: hosts,
      actorUserId: session.userId,
    });
  const assertRestored = async () => {
    expect(await readFile(join(checkout, "README.md"), "utf8")).toBe(
      "approved baseline\n",
    );
    expect(await readFile(join(checkout, "prior.txt"), "utf8")).toBe(
      "prior untracked\n",
    );
    await expect(stat(join(checkout, "gate-chat.tmp"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect((await readWorkspace()).gitRecoveryClaim).toBeNull();
  };
  const reply = await ask("Explain this change");

  expect(reply.agentMessage).toMatchObject({
    body: "Reviewer reply",
    mutationReverted: true,
  });
  await assertRestored();
  const baseline = (await listCommandsForRun(db, runId)).find(
    (row) => row.kind === "workspace.checkpoint",
  );
  const [first] = await db
    .select()
    .from(gateChatTurns)
    .where(eq(gateChatTurns.hitlRequestId, hitlRequestId));
  const proof = recoveryClaimSchema.parse(baseline?.payload.recovery);

  if (proof.action !== "gate_chat_baseline")
    throw new Error("Missing pause baseline");
  const { expectedHead, indexDigest, ...identity } = proof;
  const rejectSwappedActions = async () => {
    const fence = (await readWorkspace()).retainedFence + 1;

    for (const kind of ["workspace.checkpoint", "workspace.restore"] as const) {
      const id = randomUUID();
      const recovery = recoveryClaimSchema.parse({
        ...identity,
        fence,
        ...(kind === "workspace.restore"
          ? { action: "gate_chat_baseline", expectedHead, indexDigest }
          : { action: "gate_chat_rollback" }),
      });

      await expect(
        db.transaction(async (tx) => {
          // Keep all ownership fields valid while swapping only the command and action.
          await tx
            .update(gateChatTurns)
            .set({
              state: "pending",
              agentMessageId: null,
              completedAt: null,
              leaseExpiresAt: new Date(Date.now() + 60_000),
            })
            .where(eq(gateChatTurns.id, first.id));
          await tx
            .update(workspaces)
            .set({
              retainedFence: fence,
              gitRecoveryClaim: {
                turnId: first.id,
                attemptId,
                commandId: id,
                recovery,
              },
            })
            .where(eq(workspaces.runId, runId));
          await insertCommand(tx, {
            id,
            kind,
            runId,
            assignmentId: initial.id,
            hostId: initial.executionHostId,
            assignmentEpoch: initial.epoch,
            targetSessionId: workspace.executionWorkspaceId,
            maxAttempts: 3,
            driverless: true,
            payload: {
              generation: workspace.workspaceGeneration,
              recovery,
              ...(kind === "workspace.restore"
                ? { checkpointId: proof.checkpointId }
                : {}),
            },
          });
          tx.rollback();
        }),
      ).rejects.toMatchObject({
        cause: {
          code: "23514",
          constraint: "workspace_git_recovery_owner_required",
        },
      });
    }
  };

  await rejectSwappedActions();
  await db.transaction(async (tx) => {
    await tx
      .update(runs)
      .set({ status: "NeedsInputIdle" })
      .where(eq(runs.id, runId));
    await releaseAssignmentForRun(tx, runId, "checkpointed");
  });
  await rejectSwappedActions();
  // Pause after the host prompt is durable but before Web can reserve rollback.
  await db.execute(sql`CREATE FUNCTION pause_chat_restore() RETURNS trigger AS $$
    BEGIN PERFORM pg_advisory_xact_lock(41041); RETURN NEW; END $$ LANGUAGE plpgsql`);
  await db.execute(sql`CREATE TRIGGER pause_chat_restore BEFORE INSERT ON execution_commands
    FOR EACH ROW WHEN (NEW.kind='workspace.restore') EXECUTE FUNCTION pause_chat_restore()`);
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(41041)`);
    const child = fork(
      resolve("test-support/gate-chat-process.ts"),
      [runId, hitlRequestId, session.userId],
      {
        execArgv: [
          "--import",
          "tsx",
          "--import",
          resolve("scripts/_register-shim.mjs"),
        ],
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      },
    );
    let diagnostic = "";
    const capture = (chunk: Buffer): void => {
      diagnostic = (diagnostic + chunk.toString("utf8")).slice(-4096);
    };

    child.stderr?.on("data", capture);
    child.stdout?.on("data", capture);
    const exit = new Promise<NodeJS.Signals | null>((done, reject) => {
      child.once("error", reject);
      child.once("exit", (_code, signal) => done(signal));
    });

    try {
      await Promise.race([
        vi.waitFor(
          async () => {
            const waiting = await tx.execute(
              sql`SELECT 1 FROM pg_locks WHERE locktype='advisory' AND objid=41041 AND NOT granted`,
            );

            expect(waiting.rowCount).toBe(1);
          },
          { interval: 200, timeout: 60_000 },
        ),
        exit.then(() => {
          throw new Error(
            "Gate Chat process exited before rollback: " + diagnostic,
          );
        }),
      ]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        expect(await exit).toBe("SIGKILL");
      }
    }
  });
  await db.execute(sql`DROP TRIGGER pause_chat_restore ON execution_commands`);
  await db.execute(sql`UPDATE execution_commands SET application_claim_expires_at=now()-interval '1 second'
    WHERE run_id=${runId} AND owner_kind='gate_chat' AND application_state='applying'`);
  // The SIGKILLed helper process also ran a projection worker; expire any
  // consumer lease it held so the parent projector does not wait 30s.
  await db.execute(sql`UPDATE execution_event_consumers SET claim_expires_at=now()-interval '1 second'
    WHERE run_id=${runId} AND claim_expires_at IS NOT NULL`);
  expect(await readFile(join(checkout, "README.md"), "utf8")).toBe(
    "gate chat edit\n",
  );
  await expect(ask("Concurrent question")).rejects.toThrow(
    /turn is still in progress/,
  );
  const expired = await db
    .update(gateChatTurns)
    .set({ leaseExpiresAt: new Date(0) })
    .where(
      and(
        eq(gateChatTurns.hitlRequestId, hitlRequestId),
        eq(gateChatTurns.state, "pending"),
      ),
    )
    .returning();

  expect(expired).toHaveLength(1);
  expect(
    await recoverExpiredGateChatTurns({
      db,
      executionHosts: hosts,
      sessions: [],
    }),
  ).toBe(1);
  expect(
    await recoverExpiredGateChatTurns({
      db,
      executionHosts: hosts,
      sessions: [],
    }),
  ).toBe(0);
  await assertRestored();
  const [turn] = await db
    .select()
    .from(gateChatTurns)
    .where(eq(gateChatTurns.id, expired[0].id));

  expect(turn.state).toBe("completed");
  const [pause] = await db
    .select()
    .from(hitlRequests)
    .where(eq(hitlRequests.id, hitlRequestId));

  expect(pause).toMatchObject({
    prompt: "Review the change",
    response: null,
    respondedAt: null,
  });
  const commands = await listCommandsForRun(db, runId);
  const bases = commands.filter((row) => row.kind === "workspace.checkpoint");
  const restores = commands.filter((row) => row.kind === "workspace.restore");

  expect(bases).toHaveLength(1);
  expect(restores).toHaveLength(2);
  for (const restore of restores)
    expect(restore).toMatchObject({
      state: "succeeded",
      payload: {
        checkpointId: bases[0].id,
        recovery: { action: "gate_chat_rollback", claimId: hitlRequestId },
      },
    });
  // Neither staging an existing edit nor an empty commit changes the captured worktree tree.
  const stale = {
    code: "CONFLICT",
    details: { reason: "restart_checkpoint_workspace_changed" },
  };

  await git(checkout, "add", "--", "README.md");
  const staged = await git(checkout, "write-tree");

  await expect(ask("Review after staging")).rejects.toMatchObject(stale);
  expect(await git(checkout, "write-tree")).toBe(staged);
  await git(checkout, "restore", "--staged", "--", "README.md");
  await git(checkout, "commit", "--allow-empty", "-m", "review checkpoint");
  const committed = await git(checkout, "rev-parse", "HEAD");

  await expect(ask("Review after commit")).rejects.toMatchObject(stale);
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(committed);
  expect(await listCommandsForRun(db, runId)).toHaveLength(commands.length);
  await assertRestored();
}, 150_000);

async function correctionWitness(
  runId: string,
  repository: string,
  branch: string,
  base: string,
  pr: {
    number: number;
    url: string;
    headBranch: string;
    baseBranch: string;
  } | null = null,
) {
  const { buildAndVerifyBranchContinuationWitness } =
    await import("@/lib/workbench-git/branch-continuation");

  return buildAndVerifyBranchContinuationWitness({
    preparationRemote: "origin",
    preparationBranch: branch,
    preparationCommitSha: base,
    localBranch: null,
    localDetached: true,
    logicalRunId: runId,
    publishedRemote: "origin",
    publishedBranch: branch,
    expectedPriorHead: base,
    targetRemote: "origin",
    targetBranch: "main",
    expectedTargetCommit: base,
    protectedBranches: ["main"],
    predecessor: {
      runId: randomUUID(),
      workspaceId: randomUUID(),
      publicationReceiptKind: "workspace_published",
      publicationGeneration: null,
      repositoryIdentity: normalizePublicationOrigin(repository)!,
      publishedAt: new Date().toISOString(),
      pr,
    },
  });
}

async function budgetParkFixture() {
  const {
    db,
    base,
    runId,
    repository,
    readWorkspace,
    supervisor: owner,
  } = await prepareWorkspaceFixture();
  const workspace = await readWorkspace();

  if (!workspace.executionWorkspaceId)
    throw new Error("Missing budget workspace");
  const checkout = privateCheckoutPath(owner, workspace.executionWorkspaceId);
  const file = join(checkout, "README.md");

  await writeFile(file, "work for handoff\n");
  const before = await git(checkout, "rev-parse", "HEAD");
  const hitlRequestId = randomUUID();
  const branchName = "maister/handoff/" + runId;

  await db.transaction(async (tx) => {
    await tx
      .update(runs)
      .set({ status: "NeedsInputIdle", currentStepId: "work" })
      .where(eq(runs.id, runId));
    await releaseAssignmentForRun(tx, runId, "checkpointed");
    await tx.insert(hitlRequests).values({
      id: hitlRequestId,
      runId,
      stepId: "work",
      kind: "budget_breach",
      prompt: "Budget breach",
      schema: {
        kind: "budget_breach",
        scope: "run",
        meter: "tokens",
        current: 1200,
        limit: 1000,
        decisions: ["park"],
      },
    });
  });
  startCanonicalProjectionWorker();
  const { respondToHitl } = await import("@/lib/services/hitl");
  const respond = () =>
    respondToHitl(
      {
        runId,
        hitlRequestId,
        body: { optionId: "park", response: { mode: "export", branchName } },
      },
      { kind: "user", userId: session.userId, label: "Operator" },
      { db },
    );

  return { db, runId, workspace, readWorkspace, repository, base, file, checkout,
    before, branchName, respond, hitlRequestId };
}

it("keeps a deleted continuation branch absent and the budget checkpoint available", async () => {
  const { db, runId, workspace, repository, base, checkout, branchName, respond, hitlRequestId } =
    await budgetParkFixture();
  const witness = await correctionWitness(runId, repository, branchName, base);

  await git(repository, "branch", branchName, base);
  await git(repository, "branch", "-D", branchName);
  await git(checkout, "commit", "-am", "reviewed correction");
  await db.update(runs).set({
    runKind: "agent",
    agentKind: "code_delivery",
    agentWorkspace: "worktree",
    deliveryPolicySnapshot: {
      strategy: "publish_branch",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
    },
  }).where(eq(runs.id, runId));
  await db.update(workspaces).set({
    branchDelivery: { target: null, error: null, continuationWitness: witness },
  }).where(eq(workspaces.id, workspace.id));

  await expect(respond()).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "existing_branch_confirmation_required" },
  });
  expect(await git(repository, "branch", "--list", branchName)).toBe("");
  expect((await listCommandsForRun(db, runId)).map(({ kind }) => kind))
    .not.toContain("workspace.publish");
  const [gate] = await db.select({
    response: hitlRequests.response,
    respondedAt: hitlRequests.respondedAt,
    status: runs.status,
  }).from(hitlRequests).innerJoin(runs, eq(runs.id, hitlRequests.runId))
    .where(eq(hitlRequests.id, hitlRequestId));

  expect(gate).toEqual({ response: null, respondedAt: null, status: "NeedsInputIdle" });
}, 90_000);

it("IT-RPW-08 IT-EDGE-RPW-05 exports a clean budget park from its owner without committing dirty work", async () => {
  const { db, runId, repository, readWorkspace, file, checkout, before, branchName, respond, base } =
    await budgetParkFixture();

  await expect(respond()).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "workspace_dirty" },
  });
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(before);
  expect(await readFile(file, "utf8")).toBe("work for handoff\n");
  await git(checkout, "commit", "-am", "explicit handoff");
  const head = await git(checkout, "rev-parse", "HEAD");
  const witness = await correctionWitness(runId, repository, branchName, base);
  const settle = retainedOperations.settleRetainedWorkspaceCommand;
  const delivery = vi.spyOn(retainedOperations, "settleRetainedWorkspaceCommand")
    .mockImplementationOnce(async (...args) => {
      const [database, command] = args;
      const assignment = await getLatestAssignment(database, runId);

      expect(command.kind).toBe("workspace.publish");
      expect(await admitsCommandEffect(database, command, assignment ?? undefined)).toBe(true);
      // Recheck the exact same retained command under a late continuation fence.
      await expect(database.transaction(async (tx) => {
        await tx.update(workspaces).set({
          branchDelivery: { target: null, error: null, continuationWitness: witness },
        }).where(eq(workspaces.runId, runId));
        expect(await admitsCommandEffect(tx, command, assignment ?? undefined)).toBe(false);
        tx.rollback();
      })).rejects.toBeInstanceOf(TransactionRollbackError);
      return settle(...args);
    });
  const response = await respond().then((result) => {
    expect(delivery).toHaveBeenCalled();
    return result;
  }).finally(() => delivery.mockRestore());

  expect(response.status, await response.clone().text()).toBe(200);
  expect(await response.json()).toMatchObject({
    runStatus: "Abandoned",
    ref: "origin/" + branchName,
  });
  expect(await git(repository, "rev-parse", "refs/heads/" + branchName)).toBe(
    head,
  );
  expect(await readWorkspace()).toMatchObject({
    handoffBranch: branchName,
    handoffRemote: "origin",
    removalKind: "archive",
  });
  expect((await respond()).status).toBe(200);
  expect(
    (await listCommandsForRun(db, runId)).filter(
      (row) => row.kind === "workspace.publish",
    ),
  ).toHaveLength(1);
}, 90_000);

it("IT-RPW-08 IT-EDGE-RPW-05 previews a released failed attempt on its owner and preserves a dirty rescue", async () => {
  const {
    db,
    initial,
    runId,
    readWorkspace,
    settle,
    host,
    supervisor: owner,
  } = await prepareWorkspaceFixture();
  const scratchProfile = await fetch(owner.url + "/capabilities", {
    headers: {
      "x-maister-capability-profile": "2",
      "x-maister-execution-host-key": host.hostKey,
    },
  });

  expect(scratchProfile.status).toBe(200);
  expect(await scratchProfile.json()).not.toHaveProperty(
    "workspaceGitRecovery",
  );
  expect(host.capabilities.workspaceGitRecovery).toBe(1);
  await db
    .update(runs)
    .set({ status: "Running", currentStepId: "validate" })
    .where(eq(runs.id, runId));
  const workspace = await readWorkspace();

  if (!workspace.executionWorkspaceId)
    throw new Error("Missing retained workspace");
  const path = privateCheckoutPath(owner, workspace.executionWorkspaceId);
  const attemptId = randomUUID();
  const checkpoint = await reserveWorkspaceGitOperation(db, {
    runId,
    assignmentId: initial.id,
    kind: "workspace.checkpoint",
    operationKey: attemptCheckpointKey(attemptId),
  });

  await settle(checkpoint.id);
  const {
    claimFlowDriver,
    assertFlowDriverClaim,
    releaseFlowDriverClaim,
    FlowDriverClaimLost,
  } = await import("@/lib/flows/graph/driver-claim");
  const driver = await claimFlowDriver(db, { runId, assignmentId: initial.id });

  if (!driver) throw new Error("Missing Flow driver");
  await db
    .update(runs)
    .set({ flowDriverLeaseExpiresAt: new Date(0) })
    .where(eq(runs.id, runId));
  await expect(
    reserveWorkspaceGitOperation(db, {
      runId,
      assignmentId: initial.id,
      kind: "workspace.restore",
      checkpointId: checkpoint.id,
      operationKey: "expired-driver",
      assertDriver: (tx) => assertFlowDriverClaim(tx, driver),
    }),
  ).rejects.toBeInstanceOf(FlowDriverClaimLost);
  expect(
    (await listCommandsForRun(db, runId)).filter(
      (row) => row.kind === "workspace.restore",
    ),
  ).toHaveLength(0);
  await releaseFlowDriverClaim(db, driver);
  await db.insert(nodeAttempts).values({
    id: attemptId,
    runId,
    nodeId: "validate",
    nodeType: "cli",
    attempt: 1,
    status: "Failed",
    endedAt: new Date(),
    executionAssignmentId: initial.id,
    checkpointRef: WORKSPACE_GIT_CHECKPOINT_PREFIX + checkpoint.id,
  });
  await db.transaction(async (tx) => {
    await tx
      .update(runs)
      .set({ status: "Failed", endedAt: new Date() })
      .where(eq(runs.id, runId));
    await releaseAssignmentForRun(tx, runId, "run_terminal");
  });
  await writeFile(join(path, "README.md"), "failed attempt\n");
  const { loadNodeRestartCheckpointPreview } =
    await import("@/lib/runs/node-restart-checkpoint");
  const inspect = () => loadNodeRestartCheckpointPreview(db, runId, attemptId);
  const { preview } = await inspect();

  expect(preview).toMatchObject({
    files: [{ path: "README.md", removed: false }],
    fileCount: 1,
    rewindsCommits: false,
  });
  await git(path, "add", "README.md");
  expect((await inspect()).preview.token).not.toBe(preview.token);
  await git(path, "commit", "-m", "interrupted work");
  expect((await inspect()).preview.rewindsCommits).toBe(true);
  const unclaimed = () =>
    insertCommand(db, {
      kind: "workspace.restore",
      runId,
      assignmentId: initial.id,
      hostId: initial.executionHostId,
      assignmentEpoch: initial.epoch,
      targetSessionId: workspace.executionWorkspaceId,
      maxAttempts: 3,
      driverless: true,
      payload: {
        generation: workspace.workspaceGeneration,
        checkpointId: checkpoint.id,
        recovery: { action: "restart", claimId: randomUUID() },
      },
    });

  await expect(unclaimed()).rejects.toMatchObject({
    cause: {
      code: "23514",
      constraint: "workspace_git_recovery_owner_required",
    },
  });
  const { preview: confirmed } = await inspect();
  const { consumeRestartSettlement, prepareRestartRecovery } =
    await import("@/lib/execution-host/workspace-recovery");
  const restore = async () =>
    db.transaction(
      await prepareRestartRecovery(db, {
        runId,
        attemptId,
        actorId: session.userId,
        previewToken: confirmed.token,
      }),
    );

  await expect(
    prepareRestartRecovery(db, {
      runId,
      attemptId,
      actorId: session.userId,
      previewToken: preview.token,
    }),
  ).rejects.toMatchObject({
    details: { reason: "restart_checkpoint_workspace_changed" },
  });
  await db
    .update(executionHosts)
    .set({ lastBootId: randomUUID() })
    .where(eq(executionHosts.id, host.id));
  await expect(restore()).rejects.toMatchObject({
    code: "EXECUTOR_UNAVAILABLE",
    details: { reason: "host_not_ready" },
  });
  expect((await readWorkspace()).gitRecoveryClaim).toBeNull();
  await db
    .update(executionHosts)
    .set({ lastBootId: host.lastBootId })
    .where(eq(executionHosts.id, host.id));
  const command = await restore();
  const { restartFailedFlowNode } = await import("@/lib/runs/recover");

  await expect(
    restartFailedFlowNode(runId, attemptId, { db }),
  ).resolves.toEqual({ state: "conflict" });
  expect(
    await db.select().from(nodeAttempts).where(eq(nodeAttempts.runId, runId)),
  ).toHaveLength(1);
  await settle(command.id);
  expect(await getCommand(db, command.id)).toMatchObject({
    state: "succeeded",
    result: { checkpointId: checkpoint.id },
  });
  expect(await git(path, "rev-parse", "HEAD")).toBe(workspace.baseCommit);
  expect(await git(path, "status", "--porcelain")).toBe("");
  expect(
    await git(
      path,
      "show",
      "refs/maister/recovery-rescues/" +
        workspace.executionWorkspaceId +
        "/1/" +
        command.id +
        ":README.md",
    ),
  ).toBe("failed attempt");
  expect((await restore()).id).toBe(command.id);
  await expect(
    db.transaction(async (tx) => {
      await tx
        .update(nodeAttempts)
        .set({ status: "Reworked" })
        .where(eq(nodeAttempts.id, attemptId));
      expect(await consumeRestartSettlement(tx, runId, command.id)).toBe(false);
      tx.rollback();
    }),
  ).rejects.toBeInstanceOf(TransactionRollbackError);
  await expect(
    restartFailedFlowNode(runId, attemptId, { db }),
  ).resolves.toEqual({ state: "conflict" });
  expect((await readWorkspace()).worktreePath).toBeNull();
  const { POST: restart } =
    await import("@/app/api/runs/[runId]/recover/route");
  const launch = () =>
    restart(
      new NextRequest(
        `http://localhost/api/runs/${runId}/recover?restartAttempt=${attemptId}&restartCheckpoint=${confirmed.token}`,
        {
          method: "POST",
          headers: { origin: "http://localhost", host: "localhost" },
        },
      ),
      { params: Promise.resolve({ runId }) },
    );
  const response = await launch();

  expect(response.status, await response.clone().text()).toBe(200);
  expect(await response.json()).toMatchObject({ ok: true, state: "resumed" });
  const [resumed] = await db.select().from(runs).where(eq(runs.id, runId));

  expect(resumed.executionAssignmentId).not.toBe(initial.id);
  expect(resumed.status).toBe("Running");
  expect((await launch()).status).toBe(409);
}, 60_000);

it.each(["commit", "discard", "proceed"] as const)(
  "IT-RPW-08 IT-EDGE-RPW-05 resolves dirty work only by explicit %s at the selected host",
  async (choice) => {
    const {
      db,
      initial,
      runId,
      readWorkspace,
      supervisor: owner,
    } = await prepareWorkspaceFixture();
    const workspace = await readWorkspace();

    if (!workspace.executionWorkspaceId)
      throw new Error("Missing retained workspace");
    const path = privateCheckoutPath(owner, workspace.executionWorkspaceId);
    const file = join(path, "README.md");

    await writeFile(file, "review changes\n");
    const hitlRequestId = randomUUID();

    await db
      .update(runs)
      .set({ status: "NeedsInput", currentStepId: "review" })
      .where(eq(runs.id, runId));
    await db.insert(nodeAttempts).values({
      id: randomUUID(),
      runId,
      nodeId: "review",
      nodeType: "human",
      attempt: 1,
      status: "NeedsInput",
      executionAssignmentId: initial.id,
    });
    await db.insert(hitlRequests).values({
      id: hitlRequestId,
      runId,
      stepId: "review",
      kind: "human",
      prompt: "Review the change",
      schema: { kind: "human" },
    });
    startCanonicalProjectionWorker();
    const { POST } =
      await import("@/app/api/runs/[runId]/hitl/[hitlRequestId]/dirty-resolution/route");
    const submit = () =>
      POST(
        new NextRequest(
          `http://localhost/api/runs/${runId}/hitl/${hitlRequestId}/dirty-resolution`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ choice }),
          },
        ),
        { params: Promise.resolve({ runId, hitlRequestId }) },
      );
    const response = await submit();

    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({
      choice,
      committed: choice === "commit",
    });
    expect(await readFile(file, "utf8")).toBe(
      choice === "discard" ? "captured base\n" : "review changes\n",
    );
    expect(
      (await git(path, "rev-parse", "HEAD")) === workspace.baseCommit,
    ).toBe(choice !== "commit");
    expect((await git(path, "status", "--porcelain")) === "").toBe(
      choice !== "proceed",
    );
    const [pause] = await db
      .select()
      .from(hitlRequests)
      .where(eq(hitlRequests.id, hitlRequestId));

    expect(pause).toMatchObject({ dirtyResolution: choice, respondedAt: null });
    expect((await readWorkspace()).gitRecoveryClaim).toBeNull();
    await writeFile(file, "later changes");
    expect((await submit()).status).toBe(409);
    expect(await readFile(file, "utf8")).toBe("later changes");
  },
  60_000,
);

it.each(["fresh-attempt", "rewind-to-node-checkpoint"] as const)(
  "IT-RPW-08 IT-EDGE-RPW-05 applies %s on the assigned host before appending an interrupt restart",
  async (workspacePolicy) => {
    const {
      db,
      initial,
      runId,
      readWorkspace,
      settle,
      supervisor: owner,
    } = await prepareWorkspaceFixture();

    await db
      .update(runs)
      .set({ status: "Running", currentStepId: "validate" })
      .where(eq(runs.id, runId));
    const workspace = await readWorkspace();

    if (!workspace.executionWorkspaceId)
      throw new Error("Missing retained workspace");
    const path = privateCheckoutPath(owner, workspace.executionWorkspaceId);
    const file = join(path, "README.md");

    await writeFile(file, "prior work\n");
    const attemptId = randomUUID();
    const checkpoint = await reserveWorkspaceGitOperation(db, {
      runId,
      assignmentId: initial.id,
      kind: "workspace.checkpoint",
      operationKey: attemptCheckpointKey(attemptId),
    });

    await settle(checkpoint.id);
    await writeFile(file, "interrupted work\n");
    const hitlRequestId = randomUUID();

    await db.insert(nodeAttempts).values([
      {
        id: attemptId,
        runId,
        nodeId: "validate",
        nodeType: "cli",
        attempt: 1,
        status: "Succeeded",
        startedAt: new Date(Date.now() - 10_000),
        endedAt: new Date(Date.now() - 5_000),
        executionAssignmentId: initial.id,
        checkpointRef: WORKSPACE_GIT_CHECKPOINT_PREFIX + checkpoint.id,
      },
      {
        id: randomUUID(),
        runId,
        nodeId: "work",
        nodeType: "ai_coding",
        attempt: 1,
        status: "NeedsInput",
        executionAssignmentId: initial.id,
      },
    ]);
    await db
      .update(runs)
      .set({ status: "NeedsInput", currentStepId: "work" })
      .where(eq(runs.id, runId));
    await db.insert(hitlRequests).values({
      id: hitlRequestId,
      runId,
      stepId: "work",
      kind: "node_interrupt",
      prompt: "Continue?",
      schema: {
        kind: "node_interrupt",
        nodeId: "work",
        decisions: ["restart_from", "resume", "stop"],
      },
    });
    startCanonicalProjectionWorker();
    const { respondToHitl } = await import("@/lib/services/hitl");
    const respond = () =>
      respondToHitl(
        {
          runId,
          hitlRequestId,
          body: {
            optionId: "restart_from",
            targetNodeId: "validate",
            workspacePolicy,
          },
        },
        { kind: "user", userId: session.userId, label: "Operator" },
        { db },
      );
    const response = await respond();

    expect(response.status, await response.clone().text()).toBe(202);
    await vi.waitFor(
      async () => {
        const [restore] = (await listCommandsForRun(db, runId)).filter(
          (row) => row.kind === "workspace.restore",
        );

        expect(restore).toMatchObject({
          state: "succeeded",
          payload: { checkpointId: checkpoint.id },
        });
      },
      { timeout: 20_000 },
    );
    expect(await readFile(file, "utf8")).toBe(
      workspacePolicy === "fresh-attempt" ? "captured base\n" : "prior work\n",
    );
    await Promise.all(drivers);
    const attempts = await db
      .select()
      .from(nodeAttempts)
      .where(eq(nodeAttempts.runId, runId));

    expect(attempts.filter((row) => row.nodeId === "validate")).toHaveLength(2);
    await writeFile(file, "later work");
    expect((await respond()).status).toBe(200);
    expect(
      (await listCommandsForRun(db, runId)).filter(
        (row) => row.kind === "workspace.restore",
      ),
    ).toHaveLength(1);
    expect(await readFile(file, "utf8")).toBe("later work");
  },
  60_000,
);

it("C-09 rejects stale rework feedback after an addressed checkout changes and accepts its refreshed preview", async () => {
  const {
    db,
    initial,
    runId,
    readWorkspace,
    settle,
    supervisor: owningHost,
  } = await prepareWorkspaceFixture();

  await db
    .update(runs)
    .set({ status: "NeedsInput", currentStepId: "review" })
    .where(eq(runs.id, runId));
  const workspace = await readWorkspace();

  if (!workspace.executionWorkspaceId)
    throw new Error("The preview fixture has no retained handle");
  const path = privateCheckoutPath(owningHost, workspace.executionWorkspaceId);

  await writeFile(join(path, "README.md"), "pre-attempt worktree state\n");
  const attemptId = randomUUID();
  const checkpoint = await reserveWorkspaceGitOperation(db, {
    runId,
    assignmentId: initial.id,
    kind: "workspace.checkpoint",
    operationKey: attemptCheckpointKey(attemptId),
  });

  await settle(checkpoint.id);
  await db.insert(nodeAttempts).values({
    id: attemptId,
    runId,
    nodeId: "validate",
    nodeType: "cli",
    attempt: 1,
    status: "Succeeded",
    executionAssignmentId: initial.id,
    checkpointRef: WORKSPACE_GIT_CHECKPOINT_PREFIX + checkpoint.id,
  });
  startCanonicalProjectionWorker();
  const hitlRequestId = randomUUID();

  await db.insert(nodeAttempts).values({
    id: randomUUID(),
    runId,
    nodeId: "review",
    nodeType: "human",
    attempt: 1,
    status: "NeedsInput",
    executionAssignmentId: initial.id,
  });
  await db.insert(hitlRequests).values({
    id: hitlRequestId,
    runId,
    stepId: "review",
    kind: "human",
    prompt: "Review the change",
    schema: {
      review: true,
      allowedDecisions: ["approve", "rework"],
      transitions: { approve: "done", rework: "validate" },
      reworkTargets: ["validate"],
      workspacePolicies: ["keep", "fresh-attempt"],
      commentsVar: "review_comments",
    },
  });
  const { POST: preview } =
    await import("@/app/api/runs/[runId]/hitl/[hitlRequestId]/review-feedback-preview/route");
  const { POST: respond } =
    await import("@/app/api/runs/[runId]/hitl/[hitlRequestId]/respond/route");
  const params = { params: Promise.resolve({ runId, hitlRequestId }) };
  const response = {
    decision: "rework",
    comments: "Exercise empty input.",
    workspacePolicy: "fresh-attempt",
  };
  const request = (action: string, body: unknown) =>
    new NextRequest(
      `http://localhost/api/runs/${runId}/hitl/${hitlRequestId}/${action}`,
      {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost" },
        body: JSON.stringify(body),
      },
    );
  const fingerprints = async () => {
    const reply = await preview(
      request("review-feedback-preview", { response }),
      params,
    );
    const data = await reply.json();

    expect(reply.status, JSON.stringify(data)).toBe(200);
    expect(data.confirmationFingerprint).toMatch(/^[a-f0-9]{64}$/);

    return {
      reviewSourceFingerprint: data.reviewSource.fingerprint,
      reviewFeedbackFingerprint: data.feedback.fingerprint,
      confirmationFingerprint: data.confirmationFingerprint as string,
    };
  };
  const respondBody = (
    previewFingerprints: Awaited<ReturnType<typeof fingerprints>>,
  ) => ({
    response: {
      ...response,
      confirmationFingerprint: previewFingerprints.confirmationFingerprint,
    },
    reviewSourceFingerprint: previewFingerprints.reviewSourceFingerprint,
    reviewFeedbackFingerprint: previewFingerprints.reviewFeedbackFingerprint,
  });
  const original = await fingerprints();
  const privateState = new DatabaseSync(
    join(owningHost.stateDir, "state.sqlite"),
    { readOnly: true },
  );

  try {
    expect(
      privateState
        .prepare(
          "SELECT count(*) AS total FROM runtime_objects WHERE logical_name='workspace-review.json'",
        )
        .get()?.total,
    ).toBe(0);
  } finally {
    privateState.close();
  }
  await writeFile(
    join(path, "README.md"),
    "a new revision of the review target\n",
  );
  const rejected = await respond(
    request("respond", respondBody(original)),
    params,
  );

  expect(rejected.status, JSON.stringify(await rejected.json())).toBe(409);
  const [pending] = await db
    .select()
    .from(hitlRequests)
    .where(eq(hitlRequests.id, hitlRequestId));

  expect(pending.response).toBeNull();
  const fresh = await fingerprints();

  expect(fresh.reviewSourceFingerprint).not.toBe(
    original.reviewSourceFingerprint,
  );
  expect(fresh.reviewFeedbackFingerprint).toBe(
    original.reviewFeedbackFingerprint,
  );
  expect(fresh.confirmationFingerprint).not.toBe(
    original.confirmationFingerprint,
  );
  const accepted = await respond(
    request("respond", respondBody(fresh)),
    params,
  );

  expect(accepted.status, JSON.stringify(await accepted.json())).toBe(200);
  const [stored] = await db
    .select()
    .from(hitlRequests)
    .where(eq(hitlRequests.id, hitlRequestId));

  expect(stored).toMatchObject({ response, respondedAt: expect.any(Date) });
  await vi.waitFor(
    async () => {
      const [run] = await db.select().from(runs).where(eq(runs.id, runId));

      expect(run.status).toBe("Review");
      const attempts = await db
        .select()
        .from(nodeAttempts)
        .where(eq(nodeAttempts.runId, runId));

      expect(attempts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            nodeId: "validate",
            status: "Succeeded",
            stdout: expect.stringContaining("Exercise empty input."),
          }),
        ]),
      );
    },
    { timeout: 15_000, interval: 100 },
  );
  expect(await readFile(join(path, "README.md"), "utf8")).toBe(
    "captured base\n",
  );
}, 60_000);

it.each(["target", "archive"] as const)(
  "IT-RPC-12 IT-EDGE-RPC-08 refuses a competing %s change during retained sync preflight",
  async (race) => {
    const { db, runId, readWorkspace } = await prepareWorkspaceFixture();
    const { claimLifecycleOperation } =
      await import("@/lib/workbench-lifecycle/service");

    await db.transaction(async (tx) => {
      await tx
        .update(runs)
        .set({ status: "Review", reviewEnteredAt: new Date() })
        .where(eq(runs.id, runId));
      await tx
        .update(workspaces)
        .set({ targetBranch: "main" })
        .where(eq(workspaces.runId, runId));
      await releaseAssignmentForRun(tx, runId, "run_terminal");
    });
    const { syncRunTarget } = await import("@/lib/runs/sync-target");
    const read = workspacePreparation.readAddressedWorkspacePublicationTarget;
    const observation = vi
      .spyOn(workspacePreparation, "readAddressedWorkspacePublicationTarget")
      .mockImplementationOnce(async (...args) => {
        const observed = await read(...args);

        if (race === "archive") {
          await claimLifecycleOperation({
            database: db,
            runId,
            workspaceId: (await readWorkspace()).id,
            operation: "archive",
            expectedRunStatus: "Review",
            actorUserId: session.userId,
          });

          return observed;
        }
        await db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL lock_timeout = '500ms'`);
          await tx
            .select({ id: runs.id })
            .from(runs)
            .where(eq(runs.id, runId))
            .for("update");
          await tx
            .update(workspaces)
            .set({ targetBranch: "changed-after-preflight" })
            .where(eq(workspaces.runId, runId));
        });

        return observed;
      });

    try {
      await expect(
        syncRunTarget({
          db,
          runId,
          actor: { type: "user", id: session.userId },
          push: false,
          strategy: "merge",
          agent: false,
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        ...(race === "target"
          ? { details: { reason: "review_source_changed" } }
          : {}),
      });
      if (race === "archive")
        expect((await readWorkspace()).lifecycleOperationName).toBe("archive");
      expect(observation).toHaveBeenCalledOnce();
      expect(
        await db
          .select()
          .from(runSyncAttempts)
          .where(eq(runSyncAttempts.runId, runId)),
      ).toHaveLength(0);
      expect(
        (await listCommandsForRun(db, runId)).some(
          ({ kind }) => kind === "workspace.sync",
        ),
      ).toBe(false);
    } finally {
      observation.mockRestore();
    }
  },
  60_000,
);

it("C-10 updates a retained worktree through the normal sync route and settles its original claim", async () => {
  const {
    db,
    supervisor: owningHost,
    base,
    runId,
    repository,
    readWorkspace,
  } = await prepareWorkspaceFixture();
  const { executionWorkspaceId: handle } = await readWorkspace();

  if (!handle) throw new Error("The sync fixture has no checkout");
  const checkout = privateCheckoutPath(owningHost, handle);

  await writeFile(join(checkout, "retained.txt"), "local commit\n");
  await git(checkout, "add", "--", "retained.txt");
  await git(checkout, "commit", "-m", "retained work");
  const local = await git(checkout, "rev-parse", "HEAD");
  const publicBranch = "test-shared-sync-branch";

  await git(checkout, "push", "origin", `HEAD:refs/heads/${publicBranch}`);
  const upstream = join(dirname(repository), "upstream");

  await git(repository, "config", "receive.denyCurrentBranch", "updateInstead");
  await git(dirname(repository), "clone", repository, upstream);
  await writeFile(join(upstream, "upstream.txt"), "approved upstream commit\n");
  await git(upstream, "add", "--", "upstream.txt");
  await git(upstream, "commit", "-m", "advance the approved target");
  await git(upstream, "push", "origin", "HEAD:refs/heads/main");
  const target = await git(upstream, "rev-parse", "HEAD");

  expect(target).not.toBe(base);
  await db.transaction(async (tx) => {
    await tx
      .update(workspaces)
      .set({
        publishedBranch: publicBranch,
        publishedRemote: "origin",
        publishedAt: new Date(),
      })
      .where(eq(workspaces.runId, runId));
    await tx
      .update(runs)
      .set({ status: "Review", reviewEnteredAt: new Date() })
      .where(eq(runs.id, runId));
    await releaseAssignmentForRun(tx, runId, "run_terminal");
  });
  startCanonicalProjectionWorker();
  const { GET: readGitState } =
    await import("@/app/api/runs/[runId]/git-state/route");
  const actionState = await readGitState(
    new Request(`http://localhost/api/runs/${runId}/git-state`),
    { params: Promise.resolve({ runId }) },
  );

  expect(actionState.status).toBe(200);
  expect(await actionState.json()).toMatchObject({
    actions: expect.arrayContaining([
      { id: "update", enabled: true, disabledReason: null },
    ]),
  });
  const { POST } = await import("@/app/api/runs/[runId]/sync/route");
  const send = (strategy: "merge" | "rebase", push?: boolean, agent = false) =>
    POST(
      new NextRequest(`http://localhost/api/runs/${runId}/sync`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ strategy, agent, push }),
      }),
      { params: Promise.resolve({ runId }) },
    );
  const response = await send("merge", undefined, true);
  const result = await response.json();

  expect(response.status, JSON.stringify(result)).toBe(200);
  expect(result).toMatchObject({ outcome: "synced", behind: 1, pushed: true });
  const observed = await git(checkout, "rev-parse", "HEAD");

  expect(await git(checkout, "rev-list", "--parents", "-n", "1", "HEAD")).toBe(
    `${observed} ${local} ${target}`,
  );
  expect(await git(repository, "rev-parse", "main")).toBe(target);
  expect(await git(repository, "rev-parse", `refs/heads/${publicBranch}`)).toBe(
    observed,
  );
  expect(await readWorkspace()).toMatchObject({
    worktreePath: null,
    lifecycleOperationState: "none",
    lifecycleOperationAttemptId: null,
  });
  const [attempt] = await db
    .select()
    .from(runSyncAttempts)
    .where(eq(runSyncAttempts.id, result.attemptId));

  expect(attempt).toMatchObject({
    phase: "succeeded",
    mode: "mechanical",
    strategy: "merge",
    pushed: true,
    headShaBefore: local,
    headShaAfter: observed,
    targetSha: target,
  });

  await writeFile(
    join(upstream, "retained.txt"),
    "incompatible upstream commit\n",
  );
  await git(upstream, "add", "--", "retained.txt");
  await git(upstream, "commit", "-m", "add conflicting upstream file");
  await git(upstream, "push", "origin", "HEAD:refs/heads/main");
  const refusal = await send("rebase", false);
  const refusedBody = await refusal.json();
  const conflictCommand = (await listCommandsForRun(db, runId)).find(
    ({ kind, payload }) =>
      kind === "workspace.sync" && payload.strategy === "rebase",
  );

  expect(conflictCommand?.payload).toMatchObject({ onConflict: "report" });
  expect(
    refusal.status,
    JSON.stringify({
      result: refusedBody,
      lastError: conflictCommand?.lastError,
    }),
  ).toBe(200);
  expect(refusedBody).toMatchObject({
    outcome: "conflict",
    behind: 1,
    pushed: false,
    conflictedFiles: ["retained.txt"],
  });
  const [aborted] = await db
    .select()
    .from(runSyncAttempts)
    .where(eq(runSyncAttempts.id, refusedBody.attemptId));

  expect(aborted).toMatchObject({
    phase: "aborted",
    conflictedFiles: ["retained.txt"],
  });
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(observed);
  expect(await git(checkout, "status", "--porcelain")).toBe("");
  expect(await git(checkout, "show", "HEAD:retained.txt")).toBe("local commit");
  expect(await git(repository, "rev-parse", `refs/heads/${publicBranch}`)).toBe(
    observed,
  );
  expect(await readWorkspace()).toMatchObject({
    lifecycleOperationState: "none",
    lifecycleOperationAttemptId: null,
  });
}, 60_000);

it.each([
  "route",
  "recover before prompt",
  "invalid resolution",
  "auto-finalize",
] as const)(
  "C-10 %s resolves a retained merge through one owned ACP turn and publishes the verified result",
  async (entrypoint) => {
    const {
      db,
      host,
      runId,
      repository,
      readWorkspace,
      supervisor: owningHost,
    } = await prepareWorkspaceFixture({
      fixture: "mock-acp-resolve-retained-merge.mjs",
      upgradeRetainedSync:
        entrypoint === "recover before prompt" ? true : undefined,
      fixtureArgs:
        entrypoint === "invalid resolution"
          ? ["--leave-staged"]
          : entrypoint === "auto-finalize"
            ? ["--rebase"]
            : undefined,
    });
    const initial = await readWorkspace();

    if (!initial.executionWorkspaceId || !initial.projectId)
      throw new Error("The resolver fixture has no project checkout");
    const projectId = initial.projectId;
    const checkout = privateCheckoutPath(
      owningHost,
      initial.executionWorkspaceId,
    );

    await writeFile(join(checkout, "README.md"), "local change\n");
    await git(checkout, "add", "--", "README.md");
    await git(checkout, "commit", "-m", "retained work");
    const local = await git(checkout, "rev-parse", "HEAD");
    const publicBranch = "resolver-review";

    await git(
      repository,
      "config",
      "receive.denyCurrentBranch",
      "updateInstead",
    );
    await git(checkout, "push", "origin", `HEAD:refs/heads/${publicBranch}`);
    await writeFile(join(repository, "README.md"), "upstream change\n");
    await git(repository, "add", "--", "README.md");
    await git(repository, "commit", "-m", "advance canonical target");
    const target = await git(repository, "rev-parse", "HEAD");

    const runnerId = "retained-merge-fixture";

    await db
      .insert(platformAcpRunners)
      .values(testPlatformRunnerRow(runnerId, "codex"));
    await db.transaction(async (tx) => {
      await tx
        .update(workspaces)
        .set({
          publishedBranch: publicBranch,
          publishedRemote: "origin",
          publishedAt: new Date(),
        })
        .where(eq(workspaces.runId, runId));
      await tx
        .update(projects)
        .set({ syncRunnerId: runnerId })
        .where(eq(projects.id, projectId));
      await tx
        .update(runs)
        .set({ status: "Review", reviewEnteredAt: new Date() })
        .where(eq(runs.id, runId));
      await releaseAssignmentForRun(tx, runId, "run_terminal");
    });
    startCanonicalProjectionWorker();

    let attemptId: string;

    if (entrypoint === "auto-finalize") {
      const { POST } = await import("@/app/api/runs/[runId]/promote/route");
      const { readAddressedReviewSource } =
        await import("@/lib/runs/review-source");
      const { fingerprint } = await readAddressedReviewSource({
        db,
        workspace: await readWorkspace(),
        signal: AbortSignal.timeout(15_000),
      });
      const response = await POST(
        new NextRequest(`http://localhost/api/runs/${runId}/promote`, {
          method: "POST",
          headers: { origin: new URL(process.env.AUTH_URL || "http://localhost").origin, "content-type": "application/json" },
          body: JSON.stringify({
            deliveryPolicyOverride: {
              strategy: "ai_rebase_merge",
              push: "on_success",
            },
            autoFinalize: true,
            reviewedTargetCommit: target,
            reviewedSource: { head: local, fingerprint },
          }),
        }),
        { params: Promise.resolve({ runId }) },
      );
      const body = await response.json();

      expect(response.status, JSON.stringify(body)).toBe(200);
      expect(body).toMatchObject({
        mode: "ai_rebase_merge",
        resolverLaunched: true,
      });
      const [attempt] = await db
        .select()
        .from(runSyncAttempts)
        .where(eq(runSyncAttempts.runId, runId));

      attemptId = attempt.id;
    } else if (entrypoint !== "recover before prompt") {
      const { POST } = await import("@/app/api/runs/[runId]/sync/route");
      const response = await POST(
        new NextRequest(`http://localhost/api/runs/${runId}/sync`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ strategy: "merge", agent: true, runnerId }),
        }),
        { params: Promise.resolve({ runId }) },
      );
      const body = await response.json();

      expect(response.status, JSON.stringify(body)).toBe(202);
      expect(body).toMatchObject({
        outcome: "agent_launched",
        conflictedFiles: ["README.md"],
      });
      attemptId = body.attemptId as string;
    } else {
      const { syncRunTarget } = await import("@/lib/runs/sync-target");
      const { recoverAddressedSyncResolvers } =
        await import("@/lib/runs/sync-addressed-resolver");
      const hosts = createExecutionHosts({ db });
      const before = await syncRunTarget({
        db,
        runId,
        runnerId,
        strategy: "merge",
        actor: { type: "user", id: session.userId },
        executionHosts: hosts,
        schedule: () => {
          /* Inject driver loss after admission. */
        },
      });

      attemptId = before.attemptId;
      expect(before.outcome).toBe("agent_launched");
      expect(
        (await listCommandsForRun(db, runId)).filter(
          ({ kind }) => kind === "session.prompt",
        ),
      ).toHaveLength(0);
      await expect(
        db
          .update(workspaces)
          .set({
            lifecycleOperationState: "none",
            lifecycleOperationName: null,
            lifecycleOperationAttemptId: null,
            lifecycleOperationExpectedRunStatus: null,
            lifecycleOperationClaimedAt: null,
            lifecycleOperationLeaseExpiresAt: null,
          })
          .where(eq(workspaces.runId, runId)),
      ).rejects.toMatchObject({
        cause: expect.objectContaining({
          constraint: "unsettled_workspace_sync",
        }),
      });
      expect(await recoverAddressedSyncResolvers(db, hosts, runId)).toBe(1);
    }

    await expect
      .poll(
        async () => {
          const [attempt] = await db
            .select()
            .from(runSyncAttempts)
            .where(eq(runSyncAttempts.id, attemptId));

          return attempt;
        },
        { timeout: 25_000 },
      )
      .toMatchObject(
        entrypoint === "invalid resolution"
          ? {
              phase: "aborted",
              mode: "agent",
              pushed: false,
              errorCode: "CONFLICT",
            }
          : {
              phase: "succeeded",
              mode: "agent",
              pushed: entrypoint !== "auto-finalize",
            },
      );

    const head = await git(checkout, "rev-parse", "HEAD");

    if (entrypoint === "invalid resolution") {
      expect(head).toBe(local);
      expect(await git(checkout, "show", "HEAD:README.md")).toBe(
        "local change",
      );
    } else if (entrypoint === "auto-finalize") {
      expect(await git(checkout, "rev-parse", "HEAD^")).toBe(target);
      expect(await git(checkout, "show", "HEAD:README.md")).toBe(
        "both changes retained",
      );
      await expect
        .poll(
          async () => {
            const [run] = await db
              .select()
              .from(runs)
              .where(eq(runs.id, runId));

            return run.status;
          },
          { timeout: 20_000 },
        )
        .toBe("Done");
      expect(await git(repository, "show", "main:README.md")).toBe(
        "both changes retained",
      );
    } else {
      expect(
        await git(checkout, "rev-list", "--parents", "-n", "1", "HEAD"),
      ).toBe(`${head} ${local} ${target}`);
      expect(await git(checkout, "show", "HEAD:README.md")).toBe(
        "both changes retained",
      );
    }
    expect(
      await git(repository, "rev-parse", `refs/heads/${publicBranch}`),
    ).toBe(entrypoint === "auto-finalize" ? local : head);
    expect(await git(checkout, "status", "--porcelain")).toBe("");
    expect(await readWorkspace()).toMatchObject({
      lifecycleOperationState: "none",
      executionHostId: host.id,
      executionWorkspaceId: initial.executionWorkspaceId,
    });
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));

    expect(run.status).toBe(entrypoint === "auto-finalize" ? "Done" : "Review");
    const commands = await listCommandsForRun(db, runId);

    expect(commands.filter(({ kind }) => kind === "session.prompt")).toEqual([
      expect.objectContaining({ executionHostId: host.id, state: "succeeded" }),
    ]);
  },
  60_000,
);

it.each(["current", "diverged publication"] as const)(
  "C-10 resumes the original Flow wait only for current authority (%s)",
  async (publication) => {
    const {
      db,
      host,
      initial,
      runId,
      repository,
      readWorkspace,
      supervisor: owner,
    } = await prepareWorkspaceFixture({
      fixture: "mock-acp-resolve-retained-merge.mjs",
    });
    const workspace = await readWorkspace();
    const { projectId, executionWorkspaceId: handle } = workspace;

    if (!projectId || !handle)
      throw new Error("The Flow conflict fixture has no checkout");
    const checkout = privateCheckoutPath(owner, handle);

    await writeFile(join(checkout, "README.md"), "Flow change\n");
    await git(checkout, "add", "--", "README.md");
    await git(checkout, "commit", "-m", "Flow result");
    const source = await git(checkout, "rev-parse", "HEAD");
    const branch = "flow-conflict";

    await git(checkout, "push", "origin", `HEAD:refs/heads/${branch}`);
    await writeFile(join(repository, "README.md"), "upstream change\n");
    await git(repository, "add", "--", "README.md");
    await git(repository, "commit", "-m", "advance protected base");
    const target = await git(repository, "rev-parse", "HEAD");

    const id = randomUUID();
    const waitId = randomUUID();
    const attemptId = randomUUID();
    const factId = randomUUID();
    const prUrl = localPullRequestUrl;
    const now = new Date();
    const deadline = new Date(now.getTime() + 120_000);
    const bounds = {
      enabled: true as const,
      riskMax: "low" as const,
      confidenceMin: 0.9,
      changedFilesMax: 10,
      changedLinesMax: 300,
      approvedCiSources: ["github-actions"],
    };
    const runnerId = "addressed-flow-resolver";

    await db
      .insert(platformAcpRunners)
      .values(testPlatformRunnerRow(runnerId, "codex"));
    await db.transaction(async (tx) => {
      const [run] = await tx.select().from(runs).where(eq(runs.id, runId));

      if (!run.flowRevisionId)
        throw new Error("The conflict fixture requires a frozen Flow");
      await tx
        .update(projects)
        .set({
          syncRunnerId: runnerId,
          autonomousCompletion: bounds,
          autonomousCompletionRevision: 1,
        })
        .where(eq(projects.id, projectId));
      await tx
        .insert(platformRuntimeSettings)
        .values({
          id: "singleton",
          defaultRunnerId: runnerId,
          autonomousCompletionEnabled: true,
          autonomousCompletionRevision: 1,
        })
        .onConflictDoUpdate({
          target: platformRuntimeSettings.id,
          set: {
            autonomousCompletionEnabled: true,
            autonomousCompletionRevision: 1,
          },
        });
      await tx
        .update(runs)
        .set({
          status: "Review",
          currentStepId: "validate",
          deliveryPolicySnapshot: {
            strategy: "pull_request",
            push: "never",
            trigger: "manual",
            targetBranch: "main",
          },
          executionPolicy: {
            preset: "supervised",
            overrides: { autonomousCompletion: "evidence_gated" },
          },
          autonomousCompletionGrant: {
            flowRevisionId: run.flowRevisionId,
            projectRevision: 1,
            platformRevision: 1,
            bounds,
            declaration: {
              ci: "ci",
              gates: [{ node: "validate", gate: "tests" }],
              review: { node: "validate", gate: "review" },
            },
          },
        })
        .where(eq(runs.id, runId));
      await tx
        .update(workspaces)
        .set({
          publishedBranch: branch,
          publishedRemote: "origin",
          publishedAt: now,
          targetBranch: "main",
          prState: "open",
          prNumber: 1,
          prUrl,
        })
        .where(eq(workspaces.id, workspace.id));
      await tx.insert(nodeAttempts).values({
        id: attemptId,
        runId,
        nodeId: "review",
        nodeType: "wait",
        status: "Succeeded",
        finishContinuation: {
          version: 1,
          targetNodeId: "validate",
          injectedVars: {},
          sessionPolicy: null,
          autoRetry: true,
          prConflict: {
            waitId,
            publicationId: id,
            assignmentId: initial.id,
            expiresAt: deadline.toISOString(),
          },
        },
      });
      await tx.insert(runPublications).values({
        id,
        projectId,
        runId,
        nodeAttemptId: attemptId,
        workspaceId: workspace.id,
        operationKey: "publish",
        flowRevision: run.flowRevision,
        assignmentId: initial.id,
        phase: "observed",
        prMode: "ready",
        prNumber: 1,
        prUrl,
        remoteName: "origin",
        repoIdentity: "fixture/repository",
        headRef: `refs/heads/${branch}`,
        baseRef: "refs/heads/main",
        sourceHead: source,
        observedHead: source,
        observedAt: now,
      });
      await tx.insert(runWaits).values({
        id: waitId,
        projectId,
        runId,
        flowRevision: run.flowRevision,
        ownerKind: "flow",
        occurrenceKey: "fixture:conflict",
        nodeAttemptId: attemptId,
        conditionKind: "pr",
        condition: {
          schemaVersion: 1,
          kind: "pr",
          outcomes: ["conflict"],
          parameters: {},
        },
        publicationId: id,
        bindingHeadSha: source,
        state: "resolved",
        version: 1,
        openedAt: now,
        nextDueAt: deadline,
        deadlineAt: deadline,
        absoluteCapAt: deadline,
        result: {
          schemaVersion: 1,
          outcome: "conflict",
          source: "provider",
          sourceId: factId,
          resolvedAt: now.toISOString(),
        },
        resultDigest: "a".repeat(64),
        resolvedAt: now,
        queuedAt: now,
        resumeState: "applied",
        resumeAssignmentId: initial.id,
      });
      await tx.insert(runPublicationObservations).values({
        id: factId,
        publicationId: id,
        projectId,
        runId,
        kind: "pr",
        sourceRevision: "provider:conflict",
        headSha: source,
        observedAt: now,
        fact: { schemaVersion: 1, waitId, baseRef: "refs/heads/main" },
      });
      await releaseAssignmentForRun(tx, runId, "waiting_condition");
    });

    startCanonicalProjectionWorker();
    const { authorizeFlowConflictHandoff, runFlowPrConflictSweep } =
      await import("@/lib/runs/flow-pr-conflict");

    expect(
      await authorizeFlowConflictHandoff(db, runId, waitId, now),
    ).toBeTruthy();
    const sweep = () => runFlowPrConflictSweep({ db });

    if (publication === "diverged publication") {
      await git(
        repository,
        "update-ref",
        `refs/heads/${branch}`,
        target,
        source,
      );
      await sweep();
      expect(await git(checkout, "rev-parse", "HEAD")).toBe(source);
      expect(await git(repository, "rev-parse", `refs/heads/${branch}`)).toBe(
        target,
      );
      expect(
        await db
          .select()
          .from(runSyncAttempts)
          .where(eq(runSyncAttempts.runId, runId)),
      ).toHaveLength(0);
      const [held] = await db.select().from(runs).where(eq(runs.id, runId));

      expect(held).toMatchObject({ status: "Review", currentStepId: null });

      return;
    }
    await Promise.all([sweep(), sweep()]);
    const readSync = () =>
      db.select().from(runSyncAttempts).where(eq(runSyncAttempts.runId, runId));

    expect(await readSync()).toHaveLength(1);
    await expect.poll(readSync, { timeout: 20_000 }).toMatchObject([
      {
        phase: "succeeded",
        actorType: "system",
        mode: "agent",
        pushed: false,
      },
    ]);
    await sweep();
    await sweep();

    const head = await git(checkout, "rev-parse", "HEAD");

    expect(
      await git(checkout, "rev-list", "--parents", "-n", "1", "HEAD"),
    ).toBe(`${head} ${source} ${target}`);
    expect(await git(repository, "rev-parse", `refs/heads/${branch}`)).toBe(
      source,
    );
    expect(
      (await listCommandsForRun(db, runId)).filter(
        ({ kind }) => kind === "session.prompt",
      ),
    ).toEqual([
      expect.objectContaining({ executionHostId: host.id, state: "succeeded" }),
    ]);
    const { promoteNextPending } = await import("@/lib/scheduler");

    // The resolver's own scheduler call can win this claim before the fixture does.
    await promoteNextPending({ db });
    await expect
      .poll(
        async () => {
          const [wait] = await db
            .select()
            .from(runWaits)
            .where(eq(runWaits.id, waitId));
          const assignment = await getLatestAssignment(db, runId);

          return {
            wait,
            assignment,
            sameAssignment: assignment?.id === wait?.resumeAssignmentId,
          };
        },
        { timeout: 10_000 },
      )
      .toMatchObject({
        wait: { resumeState: "applied", result: { sourceId: factId } },
        assignment: {
          epoch: initial.epoch + 2,
          placementReason: "wait_resume",
          executionHostId: host.id,
          executionWorkspaceId: handle,
        },
        sameAssignment: true,
      });
  },
  60_000,
);

async function changePromotionTarget(
  db: Parameters<typeof workspacePreparation.readAddressedWorkspaceStatus>[0],
  runId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '500ms'`);
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");
    await tx
      .update(workspaces)
      .set({ targetBranch: "updated-during-preflight" })
      .where(eq(workspaces.runId, runId));
  });
}

it("IT-RPW-07 IT-EDGE-RPW-04 C-10 publishes and finalizes a host-owned Run through the normal promotion route", async () => {
  const {
    db,
    host,
    runId,
    repository,
    readWorkspace,
    supervisor: owningHost,
  } = await prepareWorkspaceFixture();
  const { executionWorkspaceId: handle, id } = await readWorkspace();

  if (!handle)
    throw new Error("The promotion fixture has no retained worktree");
  const checkout = privateCheckoutPath(owningHost, handle);

  await writeFile(join(checkout, "README.md"), "reviewed publication\n");
  await git(checkout, "add", "--", "README.md");
  await git(checkout, "commit", "-m", "reviewed publication");
  const target = { remote: "origin", remoteBranch: "published-fixture" };

  await db.transaction(async (tx) => {
    await tx
      .update(runs)
      .set({
        status: "Review",
        reviewEnteredAt: new Date(),
        deliveryPolicySnapshot: {
          strategy: "publish_branch",
          push: "on_success",
          trigger: "manual",
          targetBranch: "main",
        },
      })
      .where(eq(runs.id, runId));
    await releaseAssignmentForRun(tx, runId, "run_terminal");
    await tx
      .update(workspaces)
      .set({ branchDelivery: { target, error: null } })
      .where(eq(workspaces.id, id));
  });
  startCanonicalProjectionWorker();
  const { POST: promote } =
    await import("@/app/api/runs/[runId]/promote/route");
  const send = (
    body: { reviewedSource?: { head: string; fingerprint: string } } = {},
  ) =>
    promote(
      new NextRequest(`http://localhost/api/runs/${runId}/promote`, {
        method: "POST",
        headers: { origin: new URL(process.env.AUTH_URL || "http://localhost").origin, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ runId }) },
    );
  const missingReview = await send();

  expect(missingReview.status).toBe(409);
  expect(await missingReview.json()).toMatchObject({
    code: "PRECONDITION",
    details: { reason: "review_source_required" },
  });
  const { readAddressedReviewSource } =
    await import("@/lib/runs/review-source");
  const readReview = async () =>
    readAddressedReviewSource({
      db,
      workspace: await readWorkspace(),
      signal: AbortSignal.timeout(15_000),
    });
  const firstReview = await readReview();
  const firstHead = await git(checkout, "rev-parse", "HEAD");

  await writeFile(
    join(checkout, "README.md"),
    "changed after operator review\n",
  );
  await git(checkout, "add", "--", "README.md");
  await git(checkout, "commit", "-m", "change after review");
  const reviewedHead = await git(checkout, "rev-parse", "HEAD");
  const stale = await send({
    reviewedSource: { head: firstHead, fingerprint: firstReview.fingerprint },
  });

  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({
    code: "CONFLICT",
    details: { reason: "review_source_changed" },
  });
  expect(await readWorkspace()).toMatchObject({ promotionState: "none" });
  expect(await git(repository, "branch", "--list", target.remoteBranch)).toBe(
    "",
  );
  const currentReview = await readReview();
  const reviewBody = {
    reviewedSource: {
      head: reviewedHead,
      fingerprint: currentReview.fingerprint,
    },
  };
  const read = workspacePreparation.readAddressedWorkspacePublicationTarget;
  const observation = vi
    .spyOn(workspacePreparation, "readAddressedWorkspacePublicationTarget")
    .mockImplementationOnce(async (...args) => {
      const result = await read(...args);

      await changePromotionTarget(db, runId);

      return result;
    });

  try {
    const changed = await send(reviewBody);

    expect(changed.status, JSON.stringify(await changed.json())).toBe(409);
    expect(observation).toHaveBeenCalledOnce();
    expect(await readWorkspace()).toMatchObject({
      targetBranch: "updated-during-preflight",
      promotionState: "none",
    });
    expect(
      (await listCommandsForRun(db, runId)).some(
        ({ kind }) => kind === "workspace.publish",
      ),
    ).toBe(false);
  } finally {
    observation.mockRestore();
  }
  await db
    .update(workspaces)
    .set({ targetBranch: "main" })
    .where(eq(workspaces.runId, runId));
  const reply = await send(reviewBody);
  const result = await reply.json();

  expect(reply.status, JSON.stringify(result)).toBe(200);
  expect(result).toMatchObject({
    commit: reviewedHead,
    mode: "publish_branch",
    publication: target,
  });
  expect(
    await git(repository, "rev-parse", `refs/heads/${target.remoteBranch}`),
  ).toBe(reviewedHead);
  const [run] = await db.select().from(runs).where(eq(runs.id, runId));

  expect(run).toMatchObject({ status: "Done", promotedHeadSha: reviewedHead });
  expect(await readWorkspace()).toMatchObject({
    executionHostId: host.id,
    promotionState: "done",
    publishedRemote: target.remote,
    publishedBranch: target.remoteBranch,
  });
  const replay = await send(reviewBody);
  const replayBody = await replay.json();

  expect(replay.status, JSON.stringify(replayBody)).toBe(200);
  expect(replayBody).toEqual(result);
  expect(
    await git(
      repository,
      "reflog",
      "show",
      "--format=%H",
      `refs/heads/${target.remoteBranch}`,
    ),
  ).toBe(reviewedHead);
  await writeFile(
    join(checkout, "untracked-archive.txt"),
    "retain the operator's change\n",
  );
  const { GET: gitState } =
    await import("@/app/api/runs/[runId]/git-state/route");
  const actions = await gitState(
    new Request(`http://localhost/api/runs/${runId}/git-state`),
    {
      params: Promise.resolve({ runId }),
    },
  );

  expect(actions.status).toBe(200);
  expect(await actions.json()).toMatchObject({
    actions: expect.arrayContaining([
      { id: "archive", enabled: true, disabledReason: null },
    ]),
  });
  const { POST: archive } =
    await import("@/app/api/runs/[runId]/archive/route");
  const archiveRequest = () =>
    archive(
      new Request(`http://localhost/api/runs/${runId}/archive`, {
        method: "POST",
      }),
      { params: Promise.resolve({ runId }) },
    );
  const archived = await archiveRequest();
  const archiveResult = await archived.json();

  expect(archived.status, JSON.stringify(archiveResult)).toBe(200);
  expect(archiveResult).toMatchObject({
    runStatus: "Done",
    workspaceRemoved: true,
    preservationOutcome: "snapshot_created",
  });
  await expect(stat(checkout)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readWorkspace()).toMatchObject({
    archivedCommit: expect.stringMatching(/^[0-9a-f]{40}$/),
    removedAt: expect.any(Date),
    removalKind: "archive",
  });
  expect(await (await archiveRequest()).json()).toMatchObject({
    workspaceRemoved: true,
    idempotent: true,
  });
}, 60_000);

it.each(["publish_branch", "pull_request"] as const)("reviews a fresh correction branch after a competing supervisor creation (%s)", async (strategy) => {
  const { db, base, runId, readWorkspace, repository, supervisor: owner } = await prepareWorkspaceFixture({
    correctionOf: randomUUID(), ...(strategy === "pull_request" ? { usePullRequestProvider: true } : {}),
  });
  const { executionWorkspaceId: handle } = await readWorkspace();

  if (!handle || !root) throw new Error("The correction fixture has no checkout");
  const checkout = privateCheckoutPath(owner, handle);

  await writeFile(join(checkout, "README.md"), "new correction\n");
  await git(checkout, "commit", "-am", "reviewed correction");
  const head = await git(checkout, "rev-parse", "HEAD");
  const deliveryPolicy = { strategy, push: "on_success", trigger: "manual", targetBranch: "main" } as const;

  await db.transaction(async (tx) => {
    await tx.update(runs).set({
      status: "Review", reviewEnteredAt: new Date(),
      deliveryPolicySnapshot: deliveryPolicy,
    }).where(eq(runs.id, runId));
    await releaseAssignmentForRun(tx, runId, "run_terminal");
  });
  startCanonicalProjectionWorker();
  const { readAddressedReviewSource } = await import("@/lib/runs/review-source");
  const { fingerprint } = await readAddressedReviewSource({
    db, workspace: await readWorkspace(), signal: AbortSignal.timeout(15_000),
  });
  const { buildPromotionRequestBody } = await import("@/lib/runs/promotion-operation");
  const { POST } = await import("@/app/api/runs/[runId]/promote/route");
  const send = (freshBranchName?: string) => POST(
    new NextRequest(`http://localhost/api/runs/${runId}/promote`, {
      method: "POST",
      headers: { origin: new URL(process.env.AUTH_URL || "http://localhost").origin, "content-type": "application/json" },
      body: JSON.stringify(buildPromotionRequestBody({
        reviewedSource: { head, fingerprint }, reviewedTargetCommit: strategy === "pull_request" ? base : null,
        freshBranchName, deliveryPolicy, mode: strategy, targetBranch: "main",
        reviewReady: true, canPromote: true, diffTruncated: false, legacyNeedsRelaunch: false,
      })),
    }),
    { params: Promise.resolve({ runId }) },
  );
  const settle = retainedOperations.settleRetainedWorkspaceCommand;
  let occupied = "";
  const competing = vi.spyOn(retainedOperations, "settleRetainedWorkspaceCommand")
    .mockImplementationOnce(async (...args) => {
      const { targetRef } = args[1].payload.expected as { targetRef: string };

      occupied = targetRef;
      await git(repository, "update-ref", occupied, base);
      return settle(...args);
    });

  try {
    const refused = await send();

    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ details: { reason: "fresh_branch_required" } });
  } finally {
    competing.mockRestore();
  }
  expect(await readWorkspace()).toMatchObject({ promotionState: "failed", publishedBranch: null });
  expect(await git(repository, "rev-parse", occupied)).toBe(base);
  expect((await send("review/../invalid")).status).toBe(400);
  expect(await (await send("main")).json()).toMatchObject({ details: { reason: "protected_publication_target" } });
  const secondName = "review/new-correction";
  const release = Promise.withResolvers<void>();
  const claimed = Promise.withResolvers<void>();
  const blocked = vi.spyOn(retainedOperations, "settleRetainedWorkspaceCommand")
    .mockImplementationOnce(async (...args) => {
      claimed.resolve();
      await release.promise;
      return settle(...args);
    });
  const next = send(secondName);

  try {
    await Promise.race([claimed.promise, next.then((response) => {
      throw new Error("Missing publication claim, HTTP " + response.status);
    })]);
    expect((await send("review/changed-during-claim")).status).toBe(409);
    expect(blocked).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
    blocked.mockRestore();
  }
  const result = await next;

  expect(result.status, JSON.stringify(await result.json())).toBe(200);
  expect(await git(repository, "rev-parse", occupied)).toBe(base);
  expect(await git(repository, "rev-parse", "refs/heads/" + secondName)).toBe(head);
  expect(await git(repository, "branch", "--list", "review/changed-during-claim")).toBe("");
  expect(await readWorkspace()).toMatchObject({ promotionState: "done", publishedBranch: secondName });
  expect((await send("review/changed-after-success")).status).toBe(409);
  expect((await send(secondName)).status).toBe(200);
  expect((await listCommandsForRun(db, runId)).filter(({ kind }) => kind === "workspace.publish")).toHaveLength(2);
  if (strategy === "pull_request")
    expect(await readFile(join(root, "pr-created"), "utf8")).toBe("created\n");
}, 60_000);

it.each(["publish_branch", "pull_request", "pull_request_missing_target"] as const)("confirms and replays an existing branch update on the owning supervisor (%s)", async (scenario) => {
  const missingTarget = scenario === "pull_request_missing_target";
  const strategy = missingTarget ? "pull_request" : scenario;
  const {
    db,
    base,
    runId,
    repository,
    readWorkspace,
    supervisor: owner,
  } = await prepareWorkspaceFixture(strategy === "pull_request" ? { usePullRequestProvider: true } : undefined);
  const { executionWorkspaceId: handle, id } = await readWorkspace();

  if (!handle) throw new Error("The continuation fixture has no checkout");
  const checkout = privateCheckoutPath(owner, handle);
  const branch = "feature/correction";
  const pr = strategy === "pull_request"
    ? { number: 7, url: localPullRequestUrl, headBranch: branch, baseBranch: "main" }
    : null;
  const witness = await correctionWitness(
    runId, pr ? "ssh://git@github.com/stage-c-fixture/repo.git" : repository, branch, base, pr,
  );
  const deliveryPolicy = {
    strategy,
    push: "never",
    trigger: "manual",
    targetBranch: "main",
  } as const;

  await git(repository, "branch", branch, base);
  await writeFile(join(checkout, "README.md"), "reviewed correction\n");
  await git(checkout, "commit", "-am", "reviewed correction");
  const head = await git(checkout, "rev-parse", "HEAD");

  if (pr && root) {
    const state = (headRefOid: string) => JSON.stringify({
      url: pr.url, number: 7, state: "OPEN", headRefOid,
      baseRefName: "main", headRefName: branch, isCrossRepository: false,
    });

    await writeFile(join(root, "pr-state.json"), state(base));
    await writeFile(join(repository, ".git/hooks/post-receive"),
      `#!/bin/sh
printf '%s' '${state(head)}' > ../../pr-state.json
`, { mode: 0o755 });
  }

  await db.transaction(async (tx) => {
    await tx
      .update(runs)
      .set({
        status: "Review",
        reviewEnteredAt: new Date(),
        deliveryPolicySnapshot: deliveryPolicy,
      })
      .where(eq(runs.id, runId));
    await releaseAssignmentForRun(tx, runId, "run_terminal");
    await tx
      .update(workspaces)
      .set({
        branchDelivery: {
          target: null,
          error: null,
          continuationWitness: witness,
        },
      })
      .where(eq(workspaces.id, id));
  });
  startCanonicalProjectionWorker();
  const { readAddressedReviewSource } =
    await import("@/lib/runs/review-source");
  const review = await readAddressedReviewSource({
    db,
    workspace: await readWorkspace(),
    signal: AbortSignal.timeout(15_000),
  });
  const { buildPromotionRequestBody } =
    await import("@/lib/runs/promotion-operation");
  const body = buildPromotionRequestBody({
    targetBranch: "main",
    reviewedTargetCommit: pr ? base : null,
    deliveryPolicy,
    mode: strategy,
    canPromote: true,
    reviewReady: true,
    diffTruncated: false,
    legacyNeedsRelaunch: false,
    reviewedSource: { head, fingerprint: review.fingerprint },
    continuation: {
      predecessorRunId: witness.predecessor.runId,
      remote: "origin",
      remoteBranch: branch,
      expectedPriorHead: base,
      expectedPrNumber: pr?.number ?? null,
    },
  });
  const { POST } = await import("@/app/api/runs/[runId]/promote/route");
  const send = (reviewedTargetCommit?: string) =>
    POST(
      new NextRequest(`http://localhost/api/runs/${runId}/promote`, {
        method: "POST",
        headers: { origin: new URL(process.env.AUTH_URL || "http://localhost").origin, "content-type": "application/json" },
        body: JSON.stringify({ ...body, reviewedTargetCommit }),
      }),
      { params: Promise.resolve({ runId }) },
    );

  if (missingTarget) {
    expect(await (await send()).json()).toMatchObject({ details: { reason: "reviewed_target_required" } });
    expect((await listCommandsForRun(db, runId)).filter(({ kind }) => kind === "workspace.publish")).toHaveLength(0);
  }

  // Advance the integration branch after Web has read it, before the host runs Git.
  const readTarget = workspacePreparation.readAddressedWorkspacePublicationTarget;
  const observation = vi.spyOn(workspacePreparation, "readAddressedWorkspacePublicationTarget")
    .mockImplementation(async (...args) => {
      const observed = await readTarget(...args);

      if (args[2].targetRef === witness.target.ref)
        await git(repository, "commit", "--allow-empty", "-m", "advance integration after review");

      return observed;
    });

  try {
    const stale = await send(pr ? base : undefined);

    expect(stale.status, JSON.stringify(await stale.json())).toBe(409);
  } finally {
    observation.mockRestore();
  }
  expect(await git(repository, "rev-parse", witness.published.ref)).toBe(base);
  const advanced = await git(repository, "rev-parse", witness.target.ref);

  expect(advanced).not.toBe(base);
  const { GET: gitState } = await import("@/app/api/runs/[runId]/git-state/route");
  const refresh = () => gitState(new Request(`http://localhost/api/runs/${runId}/git-state`), {
    params: Promise.resolve({ runId }),
  });

  await git(repository, "update-ref", witness.published.ref, advanced, base);
  expect(await (await refresh()).json()).toMatchObject({
    branchContinuation: { liveRemoteHead: advanced, hasConflict: true },
  });
  await git(repository, "update-ref", witness.published.ref, base, advanced);
  expect(await (await refresh()).json()).toMatchObject({
    targetHead: advanced,
    branchContinuation: { liveRemoteHead: base, hasConflict: false, reviewedSource: { head } },
  });
  // A failed finalization must roll back both the verified receipt and its
  // source, leaving the same retained command recoverable from Git state.
  const publication = await import("@/lib/workbench-git/publication");
  const interrupted = vi.spyOn(publication, "recordPublished")
    .mockRejectedValueOnce(new MaisterError("CONFLICT", "Interrupted finalization"));

  try {
    const aborted = await send(advanced);

    expect(interrupted).toHaveBeenCalledOnce();
    expect(aborted.status).toBe(409);
  } finally {
    interrupted.mockRestore();
  }
  const pending = await readWorkspace();
  const commandId = pending.branchDelivery?.continuationReceipt?.commandId;

  expect(commandId).toEqual(expect.any(String));
  expect(pending.promotionState).toBe("claiming");
  expect(pending.branchDelivery?.continuationReceipt?.state).toBe("claiming");
  expect(pending.branchDelivery?.publishedSource).toBeUndefined();
  expect(await (await refresh()).json()).toMatchObject({
    branchContinuation: { liveRemoteHead: head, hasConflict: false },
  });
  if (missingTarget) {
    await git(repository, "checkout", "--detach", advanced);
    await git(repository, "update-ref", "-d", witness.target.ref, advanced);
    expect(await (await refresh()).json()).toMatchObject({
      targetHead: null,
      branchContinuation: { liveRemoteHead: head, hasConflict: false, reviewedSource: { head } },
    });
  }
  const beforeReplay = await git(repository, "reflog", "show", "--format=%H", witness.published.ref);
  const response = await send(missingTarget ? undefined : advanced);
  const result = await response.json();

  expect(response.status, JSON.stringify(result)).toBe(200);
  expect(result).toMatchObject(pr
    ? { pullRequestUrl: pr.url, prNumber: pr.number }
    : { commit: head, publication: { remoteBranch: branch } });
  expect(await git(repository, "rev-parse", "refs/heads/" + branch)).toBe(head);
  expect(await git(repository, "reflog", "show", "--format=%H", witness.published.ref)).toBe(beforeReplay);
  if (missingTarget && root) {
    expect(await git(repository, "branch", "--list", "main")).toBe("");
    await expect(stat(join(root, "pr-created"))).rejects.toMatchObject({ code: "ENOENT" });
  } else {
    expect(await git(repository, "rev-parse", "refs/heads/main")).toBe(advanced);
  }
  const settled = await readWorkspace();

  expect(settled.branchDelivery).toMatchObject({
    publishedSource: { branch, head, remote: "origin", repositoryDigest: expect.any(String) },
    continuationReceipt: { commandId, state: "verified", confirmedPrNumber: pr?.number ?? null },
  });
  expect(await (await send(advanced)).json()).toEqual(result);
  expect(await readWorkspace()).toEqual(settled);
  // Hold the first replay after inspection until a concurrent caller has
  // consumed the same command, exercising a late duplicate finalization.
  const settle = retainedOperations.settleRetainedWorkspaceCommand;
  const release = Promise.withResolvers<void>();
  const replaying = vi.spyOn(retainedOperations, "settleRetainedWorkspaceCommand")
    .mockImplementationOnce(async (...args) => {
      await release.promise;
      return settle(...args);
    });
  const delayed = send(advanced);

  try {
    await vi.waitFor(() => expect(replaying).toHaveBeenCalledOnce());
    expect(await (await send(advanced)).json()).toEqual(result);
    expect(await readWorkspace()).toEqual(settled);
  } finally {
    release.resolve();
    replaying.mockRestore();
  }
  expect(await (await delayed).json()).toEqual(result);
  expect(await readWorkspace()).toEqual(settled);
  const commands = (await listCommandsForRun(db, runId)).filter(
    ({ kind }) => kind === "workspace.publish",
  );

  expect(commands).toHaveLength(2);
  expect(commands.filter(({ state }) => state === "failed")).toHaveLength(1);
  expect(
    (await readWorkspace()).branchDelivery?.continuationReceipt,
  ).toMatchObject({
    state: "verified",
    observedHead: head,
    commandId: commands.find(({ state }) => state === "succeeded")?.id,
  });
}, 60_000);

it.each(["merge", "rebase_merge"] as const)("C-10 integrates the reviewed source to the exact canonical target and replays that result (%s)", async (strategy) => {
  const {
    db,
    projectId,
    repository,
    runId,
    readWorkspace,
    supervisor: owningHost,
  } = await prepareWorkspaceFixture();
  const { executionWorkspaceId: handle } = await readWorkspace();

  if (!handle) throw new Error("The integration fixture has no checkout");
  const checkout = privateCheckoutPath(owningHost, handle);

  // The target advances independently after the supervisor prepared its checkout.
  if (strategy === "rebase_merge") {
    await writeFile(join(repository, "upstream.txt"), "upstream change\n");
    await git(repository, "add", "upstream.txt");
    await git(repository, "commit", "-m", "advance the canonical target");
  }
  const target = await git(repository, "rev-parse", "refs/heads/main");
  const before = await git(
    repository,
    "reflog",
    "show",
    "--format=%H",
    "refs/heads/main",
  );

  await git(repository, "checkout", "--detach", target);
  await writeFile(join(checkout, "README.md"), "reviewed source\n");
  await git(checkout, "add", "--", "README.md");
  await git(checkout, "commit", "-m", "reviewed source");
  const source = await git(checkout, "rev-parse", "HEAD");

  await db.transaction(async (tx) => {
    await tx
      .update(runs)
      .set({
        status: "Review",
        reviewEnteredAt: new Date(),
        ...(strategy === "rebase_merge" ? {
          runKind: "agent" as const, agentKind: "code_delivery" as const, agentWorkspace: "worktree" as const,
        } : {}),
        deliveryPolicySnapshot: {
          strategy,
          push: "on_success",
          trigger: "manual",
          targetBranch: "main",
        },
      })
      .where(eq(runs.id, runId));
    await releaseAssignmentForRun(tx, runId, "run_terminal");
  });
  startCanonicalProjectionWorker();
  const { readAddressedReviewSource } =
    await import("@/lib/runs/review-source");
  const review = await readAddressedReviewSource({
    db,
    workspace: await readWorkspace(),
    signal: AbortSignal.timeout(15_000),
  });
  const { POST } = await import("@/app/api/runs/[runId]/promote/route");
  const submit = (reviewedTargetCommit: string) =>
    POST(
      new NextRequest(`http://localhost/api/runs/${runId}/promote`, {
        method: "POST",
        headers: { origin: new URL(process.env.AUTH_URL || "http://localhost").origin, "content-type": "application/json" },
        body: JSON.stringify({
          reviewedSource: { head: source, fingerprint: review.fingerprint },
          reviewedTargetCommit,
        }),
      }),
      { params: Promise.resolve({ runId }) },
    );
  const stale = await submit(source);

  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({
    details: { reason: "target_drift" },
  });
  expect(await git(repository, "rev-parse", "refs/heads/main")).toBe(target);
  const promoted = await submit(target);
  const receipt = await promoted.json();

  if (promoted.status !== 200)
    throw new Error(
      `Canonical integration failed with ${JSON.stringify(receipt)}\n${await owningHost.logTail()}`,
    );
  const observed = await git(repository, "rev-parse", "refs/heads/main");

  expect(receipt).toMatchObject({ mode: strategy, commit: observed });
  expect(await git(repository, "show", "-s", "--format=%P", observed)).toBe(
    strategy === "merge" ? `${target} ${source}` : target,
  );
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(source);
  if (strategy === "rebase_merge") {
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    const [project] = await db
      .select()
      .from(projects)
      .where(eq(projects.id, projectId));

    expect(observed).not.toBe(source);
    expect(run).toMatchObject({
      status: "Done",
      mergeCommitSha: null,
      promotedHeadSha: observed,
    });
    expect(
      await resolveReturnSeedCustody({
        db,
        run,
        project,
        workspace: await readWorkspace(),
        obligation: "code_delivery",
        hasValidResult: true,
      }),
    ).toMatchObject({
      seedKind: "delivered_base",
      verifiedSeedSha: observed,
      seedReady: true,
    });
  }
  expect(await (await submit(target)).json()).toEqual(receipt);
  expect(
    await git(repository, "reflog", "show", "--format=%H", "refs/heads/main"),
  ).toBe(`${observed}\n${before}`);
}, 60_000);

it("C-10 opens an addressed PR through Review and replays the persisted delivery", async () => {
  const {
    db,
    projectId,
    repository,
    runId,
    readWorkspace,
    supervisor: owningHost,
  } = await prepareWorkspaceFixture({ usePullRequestProvider: true });
  const { executionWorkspaceId: handle } = await readWorkspace();

  if (!handle || !root) throw new Error("The PR fixture has no checkout");
  const checkout = privateCheckoutPath(owningHost, handle);
  const base = await git(repository, "rev-parse", "refs/heads/main");

  await writeFile(join(checkout, "README.md"), "reviewed PR source\n");
  await git(checkout, "commit", "-am", "reviewed PR source");
  const head = await git(checkout, "rev-parse", "HEAD");

  await db.transaction(async (tx) => {
    await tx
      .update(runs)
      .set({
        status: "Review",
        reviewEnteredAt: new Date(),
        deliveryPolicySnapshot: {
          strategy: "pull_request",
          push: "on_success",
          trigger: "manual",
          targetBranch: "main",
        },
      })
      .where(eq(runs.id, runId));
    await releaseAssignmentForRun(tx, runId, "run_terminal");
  });
  startCanonicalProjectionWorker();
  const { readAddressedReviewSource } =
    await import("@/lib/runs/review-source");
  const review = await readAddressedReviewSource({
    db,
    workspace: await readWorkspace(),
    signal: AbortSignal.timeout(15_000),
  });
  const { POST } = await import("@/app/api/runs/[runId]/promote/route");
  const submit = (reviewedTargetCommit: string) =>
    POST(
      new NextRequest(`http://localhost/api/runs/${runId}/promote`, {
        method: "POST",
        headers: { origin: new URL(process.env.AUTH_URL || "http://localhost").origin, "content-type": "application/json" },
        body: JSON.stringify({
          reviewedSource: { head, fingerprint: review.fingerprint },
          reviewedTargetCommit,
        }),
      }),
      { params: Promise.resolve({ runId }) },
    );
  const stale = await submit(head);

  expect(await stale.json()).toMatchObject({
    details: { reason: "target_drift" },
  });
  await expect(stat(join(root, "pr-created"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  // The command is committed before the host is contacted. A policy change in
  // that interval must stop a new push and release only its unsent claim.
  const restrictPublication = () => db.update(projects)
    .set({ deliveryPolicyRestrictions: { allowedStrategies: ["merge"] } })
    .where(eq(projects.id, projectId));
  const settle = retainedOperations.settleRetainedWorkspaceCommand;
  const delayed = vi.spyOn(retainedOperations, "settleRetainedWorkspaceCommand")
    .mockImplementationOnce(async (...args) => {
      await restrictPublication();
      return settle(...args);
    });
  try {
    const refused = await submit(base);
    expect(delayed).toHaveBeenCalledOnce();
    expect(await refused.json()).toMatchObject({
      details: { reason: "delivery_policy_restricted" },
    });
    expect(await readWorkspace()).toMatchObject({ promotionState: "failed" });
    await expect(stat(join(root, "pr-created"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    delayed.mockRestore();
    await db.update(projects).set({ deliveryPolicyRestrictions: null }).where(eq(projects.id, projectId));
  }
  const [run] = await db
    .select({ taskId: runs.taskId })
    .from(runs)
    .where(eq(runs.id, runId));
  const taskId = run.taskId;

  if (!taskId) throw new Error("The PR fixture has no task");
  await db
    .update(projects)
    .set({
      provider: "github",
      repoUrl: "ssh://git@github.com/stage-c-fixture/repo.git",
    })
    .where(eq(projects.id, projectId));
  await db.insert(taskExternalSources).values({
    id: randomUUID(),
    projectId,
    taskId,
    sourceKind: "github",
    sourceInstance: "github.com",
    scopeKey: "stage-c-fixture/repo",
    externalId: "42",
    externalKey: "#42",
    externalUrl: "https://github.com/stage-c-fixture/repo/issues/42",
    origin: "manual",
    createdByActorType: "user",
  });
  const reassigned = vi
    .spyOn(retainedOperations, "settleRetainedWorkspaceCommand")
    .mockImplementationOnce(async (...args) => {
      expect(args[1].payload.pullRequest).toMatchObject({
        body: expect.stringContaining("Closes stage-c-fixture/repo#42"),
      });
      await db
        .update(tasks)
        .set({ targetRevision: 1, targetSource: "explicit" })
        .where(eq(tasks.id, taskId));
      return settle(...args);
    });

  try {
    const refused = await submit(base);

    expect(await refused.json()).toMatchObject({
      details: { reason: "closing_reference_changed" },
    });
    expect(await readWorkspace()).toMatchObject({ promotionState: "failed" });
    await expect(stat(join(root, "pr-created"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    reassigned.mockRestore();
  }
  const response = await submit(base);
  const receipt = await response.json();

  if (response.status !== 200)
    throw new Error(
      `Addressed PR failed with ${JSON.stringify(receipt)}\n${await owningHost.logTail()}`,
    );
  expect(receipt).toMatchObject({
    mode: "pull_request",
    pullRequestUrl: localPullRequestUrl,
    prNumber: 7,
  });
  const published = await readWorkspace();

  expect(published).toMatchObject({
    promotionState: "done",
    prUrl: localPullRequestUrl,
    prNumber: 7,
  });
  expect(published.publishedBranch).toEqual(expect.any(String));
  expect(
    await git(
      repository,
      "rev-parse",
      `refs/heads/${published.publishedBranch}`,
    ),
  ).toBe(head);
  expect(await git(repository, "rev-parse", "refs/heads/main")).toBe(base);
  await restrictPublication();
  expect(await (await submit(base)).json()).toEqual(receipt);
  expect(await readFile(join(root, "pr-created"), "utf8")).toBe("created\n");
}, 60_000);

it("IT-RPW-07 IT-EDGE-RPW-04 C-10 finalizes a parked addressed Run only at the provider's current PR head", async () => {
  const {
    db,
    base,
    runId,
    readWorkspace,
    supervisor: owningHost,
  } = await prepareWorkspaceFixture({ usePullRequestProvider: true });
  const { executionWorkspaceId: handle } = await readWorkspace();

  if (!handle || !root)
    throw new Error("The PR finalization fixture has no checkout");
  const checkout = privateCheckoutPath(owningHost, handle);

  await writeFile(join(checkout, "README.md"), "ready for PR finalization\n");
  await git(checkout, "commit", "-am", "finish addressed PR work");
  const head = await git(checkout, "rev-parse", "HEAD");

  await db.transaction(async (tx) => {
    await tx.update(runs).set({ status: "Crashed" }).where(eq(runs.id, runId));
    await tx
      .update(workspaces)
      .set({
        targetBranch: "main",
        prUrl: localPullRequestUrl,
        prNumber: 7,
        prState: "open",
      })
      .where(eq(workspaces.runId, runId));
    await releaseAssignmentForRun(tx, runId, "run_terminal");
  });
  const statusFile = join(root, "pr-state.json");
  const { GET: gitState } =
    await import("@/app/api/runs/[runId]/git-state/route");
  const available = await gitState(
    new Request(`http://localhost/api/runs/${runId}/git-state`),
    {
      params: Promise.resolve({ runId }),
    },
  );

  expect(available.status).toBe(200);
  expect(await available.json()).toMatchObject({
    actions: expect.arrayContaining([
      { id: "finalizePr", enabled: true, disabledReason: null },
    ]),
  });
  const { POST } = await import("@/app/api/runs/[runId]/pr/finalize/route");
  const finalize = () =>
    POST(
      new NextRequest(`http://localhost/api/runs/${runId}/pr/finalize`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
      { params: Promise.resolve({ runId }) },
    );

  await writeFile(
    statusFile,
    JSON.stringify({ url: localPullRequestUrl, number: 7, state: "OPEN", headRefOid: base, baseRefName: "main", headRefName: "feature/pr", isCrossRepository: false }),
  );
  const stale = await finalize();
  const staleBody = await stale.json();

  expect(stale.status, JSON.stringify(staleBody)).toBe(409);
  expect(staleBody).toMatchObject({ details: { reason: "publish_stale" } });
  expect(await readWorkspace()).toMatchObject({ promotionState: "none" });
  await writeFile(
    statusFile,
    JSON.stringify({ url: localPullRequestUrl, number: 7, state: "CLOSED", headRefOid: head, baseRefName: "main", headRefName: "feature/pr", isCrossRepository: false }),
  );
  expect(await (await finalize()).json()).toMatchObject({
    details: { reason: "pr_closed" },
  });
  await writeFile(
    statusFile,
    JSON.stringify({ url: localPullRequestUrl, number: 7, state: "OPEN", headRefOid: head, baseRefName: "main", headRefName: "feature/pr", isCrossRepository: false }),
  );
  const read = workspacePreparation.readAddressedWorkspacePullRequest;
  const observation = vi
    .spyOn(workspacePreparation, "readAddressedWorkspacePullRequest")
    .mockImplementationOnce(async (...args) => {
      const result = await read(...args);

      await changePromotionTarget(db, runId);

      return result;
    });

  try {
    const changed = await finalize();

    expect(changed.status, JSON.stringify(await changed.json())).toBe(409);
    expect(observation).toHaveBeenCalledOnce();
    expect(await readWorkspace()).toMatchObject({
      targetBranch: "updated-during-preflight",
      promotionState: "none",
    });
  } finally {
    observation.mockRestore();
  }
  await db
    .update(workspaces)
    .set({ targetBranch: "main" })
    .where(eq(workspaces.runId, runId));
  const finalized = await finalize();
  const result = await finalized.json();

  expect(finalized.status, JSON.stringify(result)).toBe(200);
  expect(result).toMatchObject({
    mode: "pull_request",
    pullRequestUrl: localPullRequestUrl,
    prNumber: 7,
  });
  const [observed] = await db.select().from(runs).where(eq(runs.id, runId));

  expect(observed).toMatchObject({
    status: "Done",
    promotedHeadSha: head,
    mergeCommitSha: null,
  });
  expect(await readWorkspace()).toMatchObject({
    promotionState: "done",
    prState: "open",
    worktreePath: null,
  });
}, 60_000);

it("C-10 retention GC preserves an overdue addressed worktree on its owning host", async () => {
  const {
    db,
    runId,
    readWorkspace,
    supervisor: owningHost,
  } = await prepareWorkspaceFixture();
  const { id, executionWorkspaceId: handle } = await readWorkspace();

  if (!handle) throw new Error("The GC fixture has no retained checkout");
  const checkout = privateCheckoutPath(owningHost, handle);
  const repository = await git(
    checkout,
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  );

  await writeFile(
    join(checkout, "overdue-untracked.txt"),
    "retain before GC\n",
  );
  const now = new Date();

  await db.transaction(async (tx) => {
    await tx
      .update(runs)
      .set({ status: "Done", endedAt: now })
      .where(eq(runs.id, runId));
    await releaseAssignmentForRun(tx, runId, "run_terminal");
    await tx
      .update(workspaces)
      .set({ scheduledRemovalAt: new Date(now.getTime() + 60_000) })
      .where(eq(workspaces.id, id));
  });
  startCanonicalProjectionWorker();
  const { runWorkspaceGcSweep } = await import("@/lib/gc/workspace-gc");
  const { runWorkspaceReconciliationSweep } =
    await import("@/lib/gc/workspace-reconciler");
  const webRoot = join(dirname(repository), "web-reconciliation");

  await mkdir(webRoot);
  expect(
    await runWorkspaceReconciliationSweep({ database: db, root: webRoot }),
  ).toMatchObject({
    scanned: 0,
    removed: 0,
  });
  const sweep = () =>
    runWorkspaceGcSweep({
      db,
      now: () => now,
      worktreeExists: async () => {
        throw new Error("GC probed an addressed path from Web");
      },
    });

  expect(await sweep()).toMatchObject({ scanned: 0, pruned: 0 });
  await db
    .update(workspaces)
    .set({ scheduledRemovalAt: new Date(now.getTime() - 60_000) })
    .where(eq(workspaces.id, id));
  await expect(
    db
      .update(workspaces)
      .set({
        removedAt: now,
        removalKind: "retention_gc",
        preservationOutcome: "not_needed",
      })
      .where(eq(workspaces.id, id)),
  ).rejects.toMatchObject({
    cause: {
      code: "23514",
      constraint: "addressed_workspace_disposal_receipt",
    },
  });
  expect(await sweep()).toMatchObject({
    scanned: 1,
    preserved: 1,
    pruned: 1,
    failed: 0,
  });
  const archived = await readWorkspace();

  expect(archived).toMatchObject({
    removalKind: "retention_gc",
    removedAt: expect.any(Date),
    preservationOutcome: "snapshot_created",
    archivedCommit: expect.stringMatching(/^[a-f0-9]{40}$/),
  });
  expect(
    await git(
      repository,
      "show",
      `${archived.archivedCommit}:overdue-untracked.txt`,
    ),
  ).toBe("retain before GC");
  await expect(stat(checkout)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await sweep()).toMatchObject({ scanned: 0, pruned: 0 });
}, 60_000);

it("C-10 Drop preserves dirty retained work before abandoning the Run", async () => {
  const {
    db,
    runId,
    projectId,
    readWorkspace,
    supervisor: owningHost,
  } = await prepareWorkspaceFixture();
  const { id, executionWorkspaceId: handle } = await readWorkspace();

  if (!handle) throw new Error("The Drop fixture has no retained checkout");
  const checkout = privateCheckoutPath(owningHost, handle);
  const repository = await git(
    checkout,
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  );

  await writeFile(join(checkout, "draft.txt"), "preserve this draft\n");
  await db.transaction(async (tx) => {
    await tx
      .update(runs)
      .set({ status: "Review", reviewEnteredAt: new Date() })
      .where(eq(runs.id, runId));
    await releaseAssignmentForRun(tx, runId, "run_terminal");
  });
  startCanonicalProjectionWorker();
  const { GET: readGitState } =
    await import("@/app/api/runs/[runId]/git-state/route");
  const params = { params: Promise.resolve({ runId }) };
  const actions = await readGitState(
    new Request(`http://localhost/api/runs/${runId}/git-state`),
    params,
  );

  expect(await actions.json()).toMatchObject({
    actions: expect.arrayContaining([
      { id: "drop", enabled: true, disabledReason: null },
    ]),
  });
  await expect(
    db.transaction(async (tx) => {
      await tx
        .update(workspaces)
        .set({
          removedAt: new Date(),
          removalKind: "drop",
          preservationOutcome: "not_needed",
        })
        .where(eq(workspaces.id, id));
      tx.rollback();
    }),
  ).rejects.toMatchObject({
    cause: {
      code: "23514",
      constraint: "addressed_workspace_disposal_receipt",
    },
  });
  const { POST: drop } = await import("@/app/api/runs/[runId]/drop/route");
  const send = () =>
    drop(
      new NextRequest(`http://localhost/api/runs/${runId}/drop`, {
        method: "POST",
      }),
      params,
    );
  // Recovery sees committed commands from a different connection while teardown waits.
  const sweepDuringCascade = async () => {
    const workspace = await readWorkspace();

    return {
      operation: workspace.lifecycleOperationName,
      state: workspace.lifecycleOperationState,
      sweep: await recoverExecutionCommands({ db }),
    };
  };
  let observed: Awaited<ReturnType<typeof sweepDuringCascade>> | undefined;
  const cascade = vi
    .spyOn(orchestratorCascade, "cascadeOrchestratorIfNeeded")
    .mockImplementationOnce(async () => {
      observed = await sweepDuringCascade();
      throw new MaisterError(
        "CONFLICT",
        "Child teardown still has an active owner",
        { details: { reason: "cascade_child_unsettled" } },
      );
    })
    .mockImplementationOnce(async () => {
      await db.execute(sql`UPDATE project_members SET role='viewer'
        WHERE project_id=${projectId} AND user_id=${session.userId}`);
    });

  try {
    const refused = await send();

    expect(await refused.json()).toMatchObject({
      code: "CONFLICT",
      details: { reason: "cascade_child_unsettled" },
    });
    expect(refused.status).toBe(409);
    expect(observed).toMatchObject({
      operation: "drop",
      state: "claiming",
      sweep: { redelivered: 0, errors: [] },
    });
    expect((await readWorkspace()).lifecycleOperationState).toBe("failed");
    const revoked = await send();

    expect(revoked.status).toBe(403);
    expect(await revoked.json()).toMatchObject({ code: "UNAUTHORIZED" });
  } finally {
    cascade.mockRestore();
    await db.execute(sql`UPDATE project_members SET role='member'
      WHERE project_id=${projectId} AND user_id=${session.userId}`);
  }
  expect(await recoverExecutionCommands({ db })).toMatchObject({
    redelivered: 0,
    errors: [],
  });
  expect(await listCommandsForRun(db, runId)).not.toContainEqual(
    expect.objectContaining({ kind: "workspace.preserve" }),
  );
  expect(await readWorkspace()).toMatchObject({
    lifecycleOperationState: "failed",
    removedAt: null,
  });
  const response = await send();
  const outcome = await response.json();

  expect(response.status, JSON.stringify(outcome)).toBe(200);
  expect(outcome).toMatchObject({
    operation: "drop",
    runStatus: "Abandoned",
    preservationOutcome: "snapshot_created",
    idempotent: false,
  });
  const archived = await readWorkspace();

  expect(archived).toMatchObject({
    removalKind: "drop",
    removedAt: expect.any(Date),
  });
  expect(
    await git(repository, "show", `${archived.archivedCommit}:draft.txt`),
  ).toBe("preserve this draft");
  await expect(stat(checkout)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await (await send()).json()).toMatchObject({
    idempotent: true,
    runStatus: "Abandoned",
  });
  const commands = await listCommandsForRun(db, runId);

  expect(
    commands.filter(({ kind }) => kind === "workspace.release"),
  ).toHaveLength(1);
}, 60_000);

it.each([
  { operation: "stop-drop", disposition: "drop", runStatus: "Abandoned" },
  { operation: "stop-archive", disposition: "archive", runStatus: "Review" },
] as const)(
  "C-10 $operation retires the addressed assignment before preserving its checkout",
  async ({ operation, disposition, runStatus }) => {
    const {
      db,
      runId,
      readWorkspace,
      supervisor: owningHost,
    } = await prepareWorkspaceFixture();
    const { executionWorkspaceId: handle } = await readWorkspace();

    if (!handle) throw new Error("The Stop and Drop fixture has no checkout");
    const checkout = privateCheckoutPath(owningHost, handle);

    await writeFile(join(checkout, "stop-draft.txt"), "retained during stop\n");
    await db.update(runs).set({ status: "Running" }).where(eq(runs.id, runId));
    startCanonicalProjectionWorker();
    const { POST } =
      operation === "stop-drop"
        ? await import("@/app/api/runs/[runId]/stop-drop/route")
        : await import("@/app/api/runs/[runId]/stop-archive/route");
    const send = () =>
      POST(
        new NextRequest(`http://localhost/api/runs/${runId}/${operation}`, {
          method: "POST",
        }),
        { params: Promise.resolve({ runId }) },
      );
    const response = await send();
    const result = await response.json();

    expect(response.status, JSON.stringify(result)).toBe(200);
    expect(result).toMatchObject({
      operation: disposition,
      runStatus,
      workspaceRemoved: true,
    });
    const commands = await listCommandsForRun(db, runId);
    const preserved = commands.find(
      ({ kind }) => kind === "workspace.preserve",
    );
    const released = commands.find(({ kind }) => kind === "workspace.release");
    const assignment = await getLatestAssignment(db, runId);

    expect(assignment).toMatchObject({
      state: "released",
      addressedStopRequestedBy: session.userId,
    });
    expect(preserved).toMatchObject({
      state: "succeeded",
      executionAssignmentId: assignment?.id,
    });
    expect(released).toMatchObject({
      state: "succeeded",
      executionAssignmentId: assignment?.id,
      payload: { dispositionId: preserved?.id },
    });
    const replay = await send();
    const replayed = await replay.json();

    expect(replay.status, JSON.stringify(replayed)).toBe(200);
    expect(replayed).toMatchObject({ idempotent: true, runStatus });
  },
  60_000,
);

it("IT-RPC-11 IT-EDGE-RPC-07 a retained preserve owns the physical fence across publication and release", async () => {
  const { db, initial, host, runId, base, projectId, readWorkspace } =
    await prepareWorkspaceFixture();
  const {
    id,
    workspaceGeneration: generation,
    executionWorkspaceId: handle,
  } = await readWorkspace();

  if (!handle || !generation) throw new Error("Expected a prepared workspace");
  const claimId = randomUUID();

  await db.transaction(async (tx) => {
    await tx.update(runs).set({ status: "Review" }).where(eq(runs.id, runId));
    await releaseAssignmentForRun(tx, runId, "run_terminal");
    await tx
      .update(workspaces)
      .set({
        lifecycleOperationState: "claiming",
        lifecycleOperationName: "archive",
        lifecycleOperationAttemptId: claimId,
        lifecycleOperationClaimedAt: new Date(),
        lifecycleOperationExpectedRunStatus: "Review",
        lifecycleOperationLeaseExpiresAt: new Date(Date.now() + 60_000),
      })
      .where(eq(workspaces.id, id));
  });
  const owner = {
    runId,
    assignmentId: initial.id,
    hostId: host.id,
    assignmentEpoch: initial.epoch,
    targetSessionId: handle,
    maxAttempts: 3,
    driverless: true,
  };
  const evidence = {
    claimId,
    generation,
    fence: 1,
    quiescenceId: randomUUID(),
  };
  const preserve = await insertCommand(db, {
    ...owner,
    kind: "workspace.preserve",
    payload: { ...evidence, disposition: "archive" },
  });

  await claimDelivering(db, preserve.id, 0);
  const publish = (fence: number) =>
    db.execute(sql`
    INSERT INTO execution_commands(id, run_id, execution_assignment_id, execution_host_id,
      assignment_epoch, kind, target_session_id, payload, max_attempts)
    VALUES (${randomUUID()}, ${runId}, ${initial.id}, ${host.id}, ${initial.epoch}, 'workspace.publish',
      ${handle}, ${JSON.stringify({
        generation,
        claimId,
        fence,
        publication: "promote",
        expected: {
          head: base,
          remoteId: projectId,
          targetRef: "refs/heads/main",
          priorTarget: base,
        },
      })}::jsonb, 3)`);
  const witness = {
    ...evidence,
    handle,
    disposition: "archive",
    dispositionId: preserve.id,
    retainedCommit: base,
    retainedRef: `refs/maister/retained-archives/${handle}/${generation}/${preserve.id}`,
  };
  const proof = workspaceEvidenceDigest(witness);

  await db.execute(sql`UPDATE execution_commands SET state='succeeded', completed_at=now(),
    result=${JSON.stringify({ ...witness, proof })}::jsonb WHERE id=${preserve.id}`);
  await expect(publish(evidence.fence)).rejects.toMatchObject({
    cause: { constraint: "retained_workspace_publication_owner" },
  });
  await expect(publish(evidence.fence + 1)).rejects.toMatchObject({
    cause: { constraint: "retained_workspace_publication_owner" },
  });
  const payload = {
    ...evidence,
    dispositionId: preserve.id,
    disposition: "archive",
    proof,
  };
  const refusedRelease = (body: object) =>
    db.execute(sql`
    INSERT INTO execution_commands(id, run_id, execution_assignment_id, execution_host_id,
      assignment_epoch, kind, target_session_id, payload, max_attempts)
    VALUES (${randomUUID()}, ${runId}, ${initial.id}, ${host.id}, ${initial.epoch}, 'workspace.release',
      ${handle}, ${JSON.stringify(body)}::jsonb, 3)`);

  for (const wrong of [
    { ...payload, proof: "0".repeat(64) },
    { ...payload, disposition: "clean_verified" },
    { ...evidence, dispositionId: preserve.id },
    { ...payload, dispositionId: randomUUID() },
  ]) {
    await expect(refusedRelease(wrong)).rejects.toMatchObject({
      cause: { constraint: "retained_workspace_preservation_required" },
    });
  }
  const release = await insertCommand(db, {
    ...owner,
    kind: "workspace.release",
    payload,
  });

  await claimDelivering(db, release.id, 0);
  const relay = executionHostLedgerRelaySchema.parse({
    operation: "sendRetainedWorkspaceCommand",
    arguments: [release.id],
  });
  const expected = {
    operation: relay.operation,
    arguments: [
      {
        command: { id: release.id, kind: "workspace.release" },
        owner: {
          kind: "workspaceOperation",
          workspaceHandle: handle,
          workspaceGeneration: generation,
          claimId,
          fence: 1,
        },
        payload: {
          dispositionId: preserve.id,
          quiescenceId: evidence.quiescenceId,
          generation,
        },
      },
    ],
  };

  expect(await readLedgerControl(db, host.id, relay)).toMatchObject(expected);
  expect(await readLedgerControl(db, host.id, relay)).toMatchObject(expected);
  await db
    .update(workspaces)
    .set({ retainedFence: 2 })
    .where(eq(workspaces.id, id));
  await expect(readLedgerControl(db, host.id, relay)).rejects.toMatchObject({
    details: { reason: "execution_host_command_not_owned" },
  });
  const peer = await resolveWorkspaceReceiptPeer(
    db,
    release,
    createLocalDirectTransport(),
  );

  expect(peer.assignment).toMatchObject({ id: initial.id, state: "released" });
  expect(peer.host.id).toBe(host.id);
  expect((await getLatestAssignment(db, runId))?.state).toBe("released");
}, 60_000);

it("IT-RPC-08 IT-EDGE-RPC-07 retained capture has an expiring exclusive fence even after receipt GC", async () => {
  const { db, initial, host, runId, base, readWorkspace } =
    await prepareWorkspaceFixture();
  const {
    id,
    workspaceGeneration: generation,
    executionWorkspaceId: handle,
  } = await readWorkspace();

  if (!handle || !generation) throw new Error("Expected a prepared workspace");
  await db.transaction(async (tx) => {
    await tx.update(runs).set({ status: "Review" }).where(eq(runs.id, runId));
    await releaseAssignmentForRun(tx, runId, "run_terminal");
  });
  const source = {
    kind: "workspace_capture" as const,
    displayName: "Readme",
    workspaceId: id,
    workspaceGeneration: generation,
    executionHostId: host.id,
    assignmentId: initial.id,
    assignmentEpoch: initial.epoch,
    base,
    path: "README.md",
    side: "worktree" as const,
    witness: "d".repeat(64),
  };
  const reserve = () =>
    reserveMediaPublication(db, {
      runId,
      producerScope: "user:" + session.userId,
      intentKey: randomUUID(),
      source,
      requestDigest: workspaceEvidenceDigest(source),
    });
  const publication = await reserve();
  const other = await reserve();
  const capture = (publicationId: string, fence: number, seconds: number) =>
    db.transaction(async (tx) => {
      await tx.execute(sql`
      INSERT INTO execution_runtime_objects(id, run_id, execution_host_id, execution_assignment_id,
        assignment_epoch, kind, logical_name, mime_type, generation, retention_class, state)
      SELECT reserved_object_id, run_id, ${host.id}, ${initial.id}, ${initial.epoch}, 'diagnostic',
        'workspace-attachment', 'application/octet-stream', 1, 'run', 'pending'
      FROM media_publications WHERE id=${publicationId}`);
      await tx.execute(sql`
      INSERT INTO retained_workspace_captures(command_id, claim_id, assignment_id, assignment_epoch,
        actor_user_id, host_store_id, object_id, request_digest, workspace_id, run_id, execution_host_id,
        workspace_handle, generation, fence, publication_id, claimed_at, expires_at)
      SELECT p.reserved_object_id::uuid, ${randomUUID()}, ${initial.id}, ${initial.epoch}, ${session.userId},
        h.capabilities->'capabilityEvidence'->>'storeId', p.reserved_object_id, p.request_digest,
        ${id}, ${runId}, ${host.id}, ${handle}, ${generation}, ${fence}, p.id,
        now() - interval '30 seconds', now() + make_interval(secs => ${seconds})
      FROM media_publications p JOIN execution_hosts h ON h.id=${host.id} WHERE p.id=${publicationId}`);
    });
  const denied = { cause: { constraint: "retained_workspace_capture_owner" } };

  await expect(capture(publication.id, 1, -1)).rejects.toMatchObject(denied);
  const readClaim = () =>
    db.transaction((tx) =>
      requireRetainedCapture(tx, publication, session.userId),
    );
  const stale = { details: { reason: "stale_witness" } };

  await expect(readClaim()).rejects.toMatchObject(stale);
  const blocked = {
    cause: { constraint: "retained_workspace_capture_pending" },
  };
  const archive = () =>
    db
      .update(workspaces)
      .set({
        lifecycleOperationState: "claiming",
        lifecycleOperationName: "archive",
        lifecycleOperationAttemptId: randomUUID(),
        lifecycleOperationClaimedAt: new Date(),
        lifecycleOperationExpectedRunStatus: "Review",
        lifecycleOperationLeaseExpiresAt: new Date(Date.now() + 60_000),
      })
      .where(eq(workspaces.id, id));
  let competing: Promise<unknown> | undefined;
  let claim: Awaited<ReturnType<typeof reserveRetainedCapture>>;

  try {
    claim = await db.transaction(async (tx) => {
      const reserved = await reserveRetainedCapture(
        tx,
        publication,
        session.userId,
      );

      competing = expect(archive()).rejects.toMatchObject(blocked);
      await waitForBlockedPeer(tx);

      return reserved;
    });
  } catch (error) {
    await competing?.catch(() => undefined);
    throw error;
  }
  await competing;
  expect(await readClaim()).toEqual(claim);
  await expect(capture(other.id, 2, 60)).rejects.toMatchObject(denied);
  await db.execute(
    sql`UPDATE retained_workspace_captures SET state='uncertain' WHERE workspace_id=${id}`,
  );
  await expect(readClaim()).rejects.toMatchObject(stale);
  const { POST: drop } = await import("@/app/api/runs/[runId]/drop/route");
  const response = await drop(
    new NextRequest(`http://localhost/api/runs/${runId}/drop`, {
      method: "POST",
    }),
    { params: Promise.resolve({ runId }) },
  );

  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    code: "CONFLICT",
    details: { reason: "retained_workspace_capture_pending" },
  });
  expect((await readWorkspace()).lifecycleOperationState).toBe("none");
  await expect(
    db.transaction((tx) =>
      mintAssignment(tx, { runId, hostId: host.id, reason: "launch" }),
    ),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    details: { reason: "retained_workspace_capture_pending" },
  });
  const [object] = await db
    .select()
    .from(executionRuntimeObjects)
    .where(eq(executionRuntimeObjects.id, publication.reservedObjectId));

  await expect(
    assertRuntimeObjectHasNoMediaHold(db, object),
  ).rejects.toMatchObject({
    details: { hold: "referenced_attachment" },
  });
  await expect(
    db.execute(
      sql`DELETE FROM retained_workspace_captures WHERE workspace_id=${id}`,
    ),
  ).rejects.toMatchObject(blocked);
  await db.execute(
    sql`UPDATE retained_workspace_captures SET state='failed', settled_at=now() WHERE workspace_id=${id}`,
  );
  await assertRuntimeObjectHasNoMediaHold(db, object);
  await db.execute(
    sql`DELETE FROM retained_workspace_captures WHERE workspace_id=${id}`,
  );
  await expect(capture(other.id, 1, 60)).rejects.toMatchObject(denied);
  expect(
    await db.transaction((tx) =>
      retainedOperations.nextRetainedWorkspaceFence(tx, host.id, handle),
    ),
  ).toBe(2);
  await capture(other.id, 2, 1);
  await vi.waitFor(
    async () => {
      await expect(
        db.transaction((tx) =>
          requireRetainedCapture(tx, other, session.userId),
        ),
      ).rejects.toMatchObject(stale);
    },
    { timeout: 3_000 },
  );
  await expect(archive()).rejects.toMatchObject(blocked);
  expect((await getLatestAssignment(db, runId))?.state).toBe("released");
}, 60_000);

it("C-10 projects a publication from the historical owner and holds removal until the outcome is verified", async () => {
  const {
    db,
    host,
    initial,
    projectId,
    repository,
    base,
    runId,
    readWorkspace,
    settle,
    supervisor: owningHost,
  } = await prepareWorkspaceFixture();
  const {
    executionWorkspaceId: handle,
    workspaceGeneration: generation,
    id,
  } = await readWorkspace();

  if (!handle || !generation)
    throw new Error("The publication fixture has no retained worktree");
  const privateCheckout = privateCheckoutPath(owningHost, handle);

  await git(repository, "config", "receive.denyCurrentBranch", "updateInstead");
  const targetRef = await git(repository, "symbolic-ref", "HEAD");

  await git(
    privateCheckout,
    "commit",
    "--allow-empty",
    "-m",
    "reviewed publication",
  );
  const head = await git(privateCheckout, "rev-parse", "HEAD");
  const claimId = randomUUID();

  await db.transaction(async (tx) => {
    await tx.update(runs).set({ status: "Review" }).where(eq(runs.id, runId));
    await releaseAssignmentForRun(tx, runId, "run_terminal");
    await tx
      .update(workspaces)
      .set({
        promotionState: "claiming",
        promotionAttemptId: claimId,
        promotionClaimedAt: new Date(),
        promotionOwnerUserId: session.userId,
      })
      .where(eq(workspaces.id, id));
  });
  const pending = {
    kind: "workspace.publish" as const,
    runId,
    assignmentId: initial.id,
    hostId: host.id,
    assignmentEpoch: initial.epoch,
    targetSessionId: handle,
    maxAttempts: 3,
    driverless: true,
    payload: {
      generation,
      claimId,
      fence: 1,
      publication: "promote",
      expected: { head, remoteId: projectId, targetRef, priorTarget: base },
    },
  };

  await expect(
    insertCommand(db, {
      ...pending,
      payload: { ...pending.payload, claimId: randomUUID() },
    }),
  ).rejects.toMatchObject({
    cause: { constraint: "retained_workspace_publication_owner" },
  });
  const { claimLifecycleOperation } =
    await import("@/lib/workbench-lifecycle/service");
  let competing: Promise<unknown> | undefined;
  let command: Awaited<ReturnType<typeof insertCommand>>;

  try {
    command = await db.transaction(async (tx) => {
      const reserved = await insertCommand(tx, pending);

      competing = expect(
        claimLifecycleOperation({
          database: db,
          workspaceId: id,
          runId,
          operation: "archive",
          expectedRunStatus: "Review",
          actorUserId: session.userId,
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "busy" },
      });
      await waitForBlockedPeer(tx);

      return reserved;
    });
  } catch (error) {
    await competing?.catch(() => undefined);
    throw error;
  }
  await competing;
  expect(await git(privateCheckout, "cat-file", "-t", head)).toBe("commit");
  expect((await readWorkspace()).removedAt).toBeNull();
  await expect(
    db
      .update(workspaces)
      .set({ removedAt: new Date() })
      .where(eq(workspaces.id, id)),
  ).rejects.toMatchObject({
    cause: { constraint: "unsettled_workspace_publication" },
  });
  expect(await git(repository, "rev-parse", targetRef)).toBe(base);
  await settle(command.id);
  expect(await git(repository, "rev-parse", targetRef)).toBe(head);
  expect(await getCommand(db, command.id)).toMatchObject({
    executionAssignmentId: initial.id,
    result: {
      publication: "promote",
      git: { generation, priorTarget: base, head, observedTarget: head },
    },
  });
  await db
    .update(workspaces)
    .set({ promotionState: "done" })
    .where(eq(workspaces.id, id));
}, 60_000);

it("C-09 keeps the same prepared checkout and reuses its checkpoint after a new epoch", async () => {
  const {
    db,
    host,
    initial,
    runId,
    readWorkspace,
    patchOf,
    settle,
    supervisor: owner,
  } = await prepareWorkspaceFixture();

  await db.update(runs).set({ status: "Running" }).where(eq(runs.id, runId));
  const checkpoint = await reserveWorkspaceGitOperation(db, {
    runId,
    assignmentId: initial.id,
    kind: "workspace.checkpoint",
    operationKey: "prior",
  });

  await settle(checkpoint.id);
  const workspace = await readWorkspace();
  const handle = workspace.executionWorkspaceId;

  if (!handle) throw new Error("The checkpoint fixture has no checkout");
  const checkout = privateCheckoutPath(owner, handle);
  const readme = join(checkout, "README.md");

  await git(checkout, "config", "core.trustctime", "false");
  await git(checkout, "config", "core.checkStat", "minimal");
  const before = await stat(readme);

  await expect(
    db.transaction((tx) =>
      mintPlacement(tx, {
        runId,
        reason: "rework_return",
        host: { ...host, id: "substituted" },
      }),
    ),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  const next = await db.transaction((tx) =>
    mintPlacement(tx, { runId, reason: "rework_return" }),
  );

  expect(next).toMatchObject({
    epoch: 2,
    executionHostId: host.id,
    executionWorkspaceId: workspace.executionWorkspaceId,
  });
  const workload = {
    runId,
    operationKey: "review-reentry",
    declarationId: "fixture-edit",
    workload: "cli" as const,
  };

  await expect(
    reserveWorkspaceWorkload(db, { ...workload, assignmentId: initial.id }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  const edit = await reserveWorkspaceWorkload(db, {
    ...workload,
    assignmentId: next.id,
  });

  await settle(edit.id);
  expect(await getCommand(db, edit.id)).toMatchObject({
    result: { processOutcome: "exited", exitCode: 0, quiescence: "proved" },
  });
  // An editor may preserve the mtime. This edit also keeps the exact byte count.
  await utimes(readme, before.atime, before.mtime);
  expect(await readFile(readme, "utf8")).toBe("after handoff\n");
  expect(await patchOf(workspace)).toContain("+after handoff");
  const restore = await reserveWorkspaceGitOperation(db, {
    runId,
    assignmentId: next.id,
    kind: "workspace.restore",
    operationKey: "undo",
    checkpointId: checkpoint.id,
  });

  await settle(restore.id);
  expect((await readWorkspace()).preparationAssignmentId).toBe(initial.id);
  expect(await patchOf(workspace)).toBe("");

  await db
    .update(runSessions)
    .set({ capabilityAgent: "codex" })
    .where(
      and(eq(runSessions.runId, runId), eq(runSessions.sessionName, "default")),
    );
  const execution = createExecutionHosts({ db });
  const acp = await execution.forAssignment({ id: next.id });
  const start = {
    stepId: "validate",
    executor: { agent: "codex" as const, model: "gpt-5.4" },
  };
  const issued = await acp.createSession(start);

  await acp.checkpoint(issued.hostSessionId);
  const resumed = await acp.createSession({
    ...start,
    resumeSessionId: issued.acpSessionId,
  });

  try {
    expect(resumed.acpSessionId).toBe(issued.acpSessionId);
    expect(resumed.hostSessionId).not.toBe(issued.hostSessionId);
    expect((await getCommand(db, restore.id))?.result).toMatchObject({
      checkpointId: checkpoint.id,
      tree: expect.any(String),
    });
    expect(acp.assignment.executionWorkspaceId).toBe(
      workspace.executionWorkspaceId,
    );
  } finally {
    await acp.checkpoint(resumed.hostSessionId);
  }
}, 60_000);

it("IT-RPW-10 IT-EDGE-RPW-07 reworks a failed CLI on its retained owner with explicit empty confirmation", async () => {
  const { db, runId, host, initial, readWorkspace } =
    await prepareWorkspaceFixture();
  const { loadRepositoryRun } = await import("@/lib/flows/graph/runner-core");
  const {
    assertReworkRouteRunAndWorkspace,
    claimRunForRework,
    returnRunFromReworkClaim,
  } = await import("@/lib/runs/rework-claim-service");
  const workspace = await readWorkspace();

  await db.insert(nodeAttempts).values({
    id: randomUUID(),
    runId,
    nodeId: "validate",
    nodeType: "cli",
    attempt: 1,
    status: "Failed",
    endedAt: new Date(),
    executionAssignmentId: initial.id,
  });
  await db.transaction(async (tx) => {
    await tx
      .update(runs)
      .set({ status: "Failed", currentStepId: "validate", endedAt: new Date() })
      .where(eq(runs.id, runId));
    await releaseAssignmentForRun(tx, runId, "run_terminal");
  });
  startCanonicalProjectionWorker();
  const user = { id: session.userId };

  await assertReworkRouteRunAndWorkspace(db, runId, "claim");
  const claim = await claimRunForRework({
    db,
    runId,
    user,
    cap: 32,
    loaded: await loadRepositoryRun(db, runId),
  });

  expect(claim).toMatchObject({
    worktreePath: null,
    executionHostId: host.id,
    workspaceHandle: workspace.executionWorkspaceId,
    workspaceGeneration: workspace.workspaceGeneration,
    anchorNodeId: "validate",
  });
  const loaded = await loadRepositoryRun(db, runId);
  const submit = (allowEmptyCommits: boolean) =>
    returnRunFromReworkClaim({
      db,
      runId,
      user,
      loaded,
      input: { mode: "restart_node", allowEmptyCommits },
    });

  await expect(submit(false)).rejects.toMatchObject({
    details: { reason: "empty_commits_confirmation_required" },
  });
  const { captureAddressedReworkOutputs } =
    await import("@/lib/runs/rework-claim-produces");
  const seal = (path: string) =>
    captureAddressedReworkOutputs(db, workspace, workspace.baseCommit!, {
      runId,
      nodeId: "validate",
      produces: [{ id: "notes", kind: "file", path }],
      summary: null,
    });

  await expect(seal("missing.txt")).rejects.toMatchObject({
    name: "MaisterError",
    code: expect.stringMatching(/^(NOT_FOUND|PRECONDITION|CONFLICT)$/u),
  });
  const output = await seal("README.md");

  expect(output.files).toMatchObject([
    {
      objectId: expect.any(String),
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      origin: "supervisor",
    },
  ]);
  const handoff = await import("@/lib/runs/takeover-context");
  const loadEvidence = handoff.readAddressedTakeoverReturn;
  const revoke = vi
    .spyOn(handoff, "readAddressedTakeoverReturn")
    .mockImplementationOnce(async (input) => {
      const proof = await loadEvidence(input);

      await db.execute(sql`UPDATE project_members SET role='viewer'
      WHERE user_id=${user.id} AND project_id=${workspace.projectId}`);

      return proof;
    });

  try {
    await expect(submit(true)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      details: { reason: "handoff_authority_revoked" },
    });
    expect(revoke).toHaveBeenCalledOnce();
  } finally {
    revoke.mockRestore();
    await db.execute(sql`UPDATE project_members SET role='member'
      WHERE user_id=${user.id} AND project_id=${workspace.projectId}`);
  }
  expect(await submit(true)).toMatchObject({
    ok: true,
    returnedCommitCount: 0,
    runStatus: "Running",
    reentryNodeId: "validate",
  });
  await expect(submit(true)).rejects.toMatchObject({ code: "PRECONDITION" });
  expect(await getLatestAssignment(db, runId)).toMatchObject({
    executionHostId: host.id,
    executionWorkspaceId: workspace.executionWorkspaceId,
  });
}, 90000);

it("C-09 claims and returns operator commits from the selected supervisor through the normal Run routes", async () => {
  const {
    db,
    host,
    initial,
    base,
    runId,
    readWorkspace,
    supervisor: owningHost,
  } = await prepareWorkspaceFixture();

  await db
    .update(runs)
    .set({ status: "NeedsInput", currentStepId: "review" })
    .where(eq(runs.id, runId));
  await db.insert(nodeAttempts).values({
    id: randomUUID(),
    runId,
    nodeId: "review",
    nodeType: "human",
    attempt: 1,
    status: "NeedsInput",
    executionAssignmentId: initial.id,
  });
  const workspace = await readWorkspace();
  const handle = workspace.executionWorkspaceId;

  if (!handle) throw new Error("the takeover fixture has no prepared handle");
  const privateCheckout = privateCheckoutPath(owningHost, handle);
  const { POST: claim } =
    await import("@/app/api/runs/[runId]/takeover/claim/route");
  const { POST: returnClaim } =
    await import("@/app/api/runs/[runId]/takeover/return/route");
  const params = { params: Promise.resolve({ runId }) };
  const request = (action: string) =>
    new NextRequest(`http://localhost/api/runs/${runId}/takeover/${action}`, {
      method: "POST",
    });

  startCanonicalProjectionWorker();
  const claimed = await claim(request("claim"), params);
  const claimedBody = await claimed.json();

  expect(claimed.status, JSON.stringify(claimedBody)).toBe(200);
  expect(claimedBody).toMatchObject({
    worktreePath: null,
    executionHostId: host.id,
    workspaceHandle: handle,
  });
  expect(JSON.stringify(claimedBody)).not.toContain(privateCheckout);

  expect((await returnClaim(request("return"), params)).status).toBe(409);
  await writeFile(join(privateCheckout, "README.md"), "operator edit\n");
  expect((await returnClaim(request("return"), params)).status).toBe(409);
  await git(privateCheckout, "add", "--", "README.md");
  await git(
    privateCheckout,
    "-c",
    "user.name=Operator",
    "-c",
    "user.email=operator@example.test",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "-m",
    "operator changed the selected checkout",
  );
  const returned = await returnClaim(request("return"), params);

  expect(returned.status, await returned.clone().text()).toBe(200);
  await vi.waitFor(
    async () => {
      const [run] = await db.select().from(runs).where(eq(runs.id, runId));

      expect(run.status).toBe("Review");
    },
    { timeout: 15_000 },
  );
  const history = await db
    .select()
    .from(executionAssignments)
    .where(eq(executionAssignments.runId, runId));

  expect(history).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        epoch: 2,
        executionHostId: host.id,
        executionWorkspaceId: handle,
      }),
    ]),
  );
  const attempts = await db
    .select()
    .from(nodeAttempts)
    .where(eq(nodeAttempts.runId, runId));

  expect(attempts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        ownerUserId: session.userId,
        claimHeadSha: base,
      }),
      expect.objectContaining({
        nodeId: "validate",
        status: "Succeeded",
        stdout: "validation continued",
      }),
    ]),
  );
  const artifacts = await db
    .select()
    .from(artifactInstances)
    .where(eq(artifactInstances.runId, runId));

  expect(artifacts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        producer: "takeover",
        kind: "diff",
        locator: { kind: "execution-object", objectId: expect.any(String) },
      }),
      expect.objectContaining({
        producer: "takeover",
        kind: "commit_set",
        locator: { kind: "execution-object", objectId: expect.any(String) },
      }),
    ]),
  );
}, 90_000);

it("preserves addressed continuation recovery on effect_unconfirmed, transient failures, and rejects head mismatch", async () => {
  const {
    db,
    base,
    runId,
    repository,
    readWorkspace,
    supervisor: owner,
  } = await prepareWorkspaceFixture({ usePullRequestProvider: true });
  const { executionWorkspaceId: handle, id } = await readWorkspace();

  if (!handle || !root) throw new Error("The continuation fixture has no checkout");
  const checkout = privateCheckoutPath(owner, handle);
  const branch = "feature/addressed-recovery";
  const witness = await correctionWitness(
    runId,
    "ssh://git@github.com/stage-c-fixture/repo.git",
    branch,
    base,
    {
      number: 7,
      url: localPullRequestUrl,
      headBranch: branch,
      baseBranch: "main",
    },
  );
  await writeFile(
    join(root, "pr-state.json"),
    JSON.stringify({
      url: localPullRequestUrl,
      number: 7,
      state: "OPEN",
      headRefOid: base,
      baseRefName: "main",
      headRefName: branch,
      isCrossRepository: false,
    }),
  );
  const deliveryPolicy = {
    strategy: "pull_request",
    push: "never",
    trigger: "manual",
    targetBranch: "main",
  } as const;

  await git(repository, "branch", branch, base);
  await writeFile(join(checkout, "README.md"), "addressed recovery\n");
  await git(checkout, "commit", "-am", "addressed recovery");
  const head = await git(checkout, "rev-parse", "HEAD");

  await db.transaction(async (tx) => {
    await tx
      .update(runs)
      .set({
        status: "Review",
        reviewEnteredAt: new Date(),
        deliveryPolicySnapshot: deliveryPolicy,
      })
      .where(eq(runs.id, runId));
    await releaseAssignmentForRun(tx, runId, "run_terminal");
    await tx
      .update(workspaces)
      .set({
        branchDelivery: {
          target: null,
          error: null,
          continuationWitness: witness,
        },
      })
      .where(eq(workspaces.id, id));
  });
  startCanonicalProjectionWorker();

  const { readAddressedReviewSource } =
    await import("@/lib/runs/review-source");
  const review = await readAddressedReviewSource({
    db,
    workspace: await readWorkspace(),
    signal: AbortSignal.timeout(15_000),
  });
  const { buildPromotionRequestBody } =
    await import("@/lib/runs/promotion-operation");
  const body = buildPromotionRequestBody({
    targetBranch: "main",
    reviewedTargetCommit: base,
    deliveryPolicy,
    mode: "pull_request",
    canPromote: true,
    reviewReady: true,
    diffTruncated: false,
    legacyNeedsRelaunch: false,
    reviewedSource: { head, fingerprint: review.fingerprint },
    continuation: {
      predecessorRunId: witness.predecessor.runId,
      remote: "origin",
      remoteBranch: branch,
      expectedPriorHead: base,
      expectedPrNumber: 7,
    },
  });
  const { POST } = await import("@/app/api/runs/[runId]/promote/route");
  const { GET: gitState } =
    await import("@/app/api/runs/[runId]/git-state/route");
  const send = () =>
    POST(
      new NextRequest(`http://localhost/api/runs/${runId}/promote`, {
        method: "POST",
        headers: {
          origin: new URL(process.env.AUTH_URL || "http://localhost").origin,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ runId }) },
    );

  // 1. Simulate effect_unconfirmed after the remote push already landed to `head`
  // while PR verification has not confirmed yet. Promotion stays `claiming`,
  // receipt stamps `pushed_unverified_pr`, and git-state reports hasConflict=false.
  const settleSpy = vi
    .spyOn(retainedOperations, "settleRetainedWorkspaceCommand")
    .mockImplementationOnce(async (_db, cmd) => {
      await git(checkout, "push", repository, `HEAD:refs/heads/${branch}`);
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "The original supervisor has not confirmed the workspace operation",
        { details: { reason: "effect_unconfirmed", commandId: cmd.id } },
      );
    });

  try {
    const res = await send();

    expect(res.status).toBe(503);
    const wsAfterUnconfirmed = await readWorkspace();

    expect(wsAfterUnconfirmed.promotionState).toBe("claiming");
    expect(
      wsAfterUnconfirmed.branchDelivery?.continuationReceipt,
    ).toMatchObject({
      state: "pushed_unverified_pr",
      observedHead: head,
    });
    const stateRes = await gitState(
      new Request(`http://localhost/api/runs/${runId}/git-state`),
      { params: Promise.resolve({ runId }) },
    );

    expect(await stateRes.json()).toMatchObject({
      branchContinuation: {
        liveRemoteHead: head,
        hasConflict: false,
        receipt: { state: "pushed_unverified_pr", observedHead: head },
      },
    });
  } finally {
    settleSpy.mockRestore();
  }

  // 2. Simulate a transient provider failure on the same claiming command:
  // receipt stamps `indeterminate` (not `conflict`) and returns 503.
  await git(repository, "update-ref", `refs/heads/${branch}`, base, head);
  const transientSpy = vi
    .spyOn(retainedOperations, "settleRetainedWorkspaceCommand")
    .mockImplementationOnce(async (_db, cmd) => {
      const lastError = {
        code: "PRECONDITION",
        message: "PR provider temporarily unavailable",
        details: { reason: "publication_provider_unavailable" },
      };

      await db
        .update(executionCommands)
        .set({ state: "failed", lastError, completedAt: new Date() })
        .where(eq(executionCommands.id, cmd.id));

      return {
        ...cmd,
        state: "failed",
        lastError,
      };
    });

  try {
    const res = await send();

    expect(res.status).toBe(503);
    const wsAfterTransient = await readWorkspace();

    expect(wsAfterTransient.promotionState).toBe("failed");
    expect(
      wsAfterTransient.branchDelivery?.continuationReceipt,
    ).toMatchObject({
      state: "indeterminate",
    });
    const stateRes = await gitState(
      new Request(`http://localhost/api/runs/${runId}/git-state`),
      { params: Promise.resolve({ runId }) },
    );

    expect(await stateRes.json()).toMatchObject({
      branchContinuation: {
        liveRemoteHead: base,
        hasConflict: false,
        receipt: { state: "indeterminate" },
      },
    });
  } finally {
    transientSpy.mockRestore();
  }

  // 3. Branch-only publication whose supervisor receipt disagrees with reviewed head
  // is refused with ACP_PROTOCOL (502).
  const branchOnlyWitness = await correctionWitness(
    runId,
    "ssh://git@github.com/stage-c-fixture/repo.git",
    branch,
    base,
  );

  await db
    .update(runs)
    .set({
      deliveryPolicySnapshot: {
        strategy: "publish_branch",
        push: "never",
        trigger: "manual",
        targetBranch: "main",
      },
    })
    .where(eq(runs.id, runId));
  await db
    .update(workspaces)
    .set({
      promotionState: "none",
      promotionAttemptId: null,
      branchDelivery: {
        target: null,
        error: null,
        continuationWitness: branchOnlyWitness,
      },
    })
    .where(eq(workspaces.id, id));
  const badObservedSpy = vi
    .spyOn(retainedOperations, "settleRetainedWorkspaceCommand")
    .mockImplementationOnce(async (_db, cmd) => {
      const result = {
        git: { observedTarget: base },
      };

      await db
        .update(executionCommands)
        .set({ state: "succeeded", result, completedAt: new Date() })
        .where(eq(executionCommands.id, cmd.id));

      return {
        ...cmd,
        state: "succeeded",
        result,
      };
    });

  try {
    const branchBody = buildPromotionRequestBody({
      targetBranch: "main",
      reviewedTargetCommit: base,
      deliveryPolicy: {
        strategy: "publish_branch",
        push: "never",
        trigger: "manual",
        targetBranch: "main",
      },
      mode: "publish_branch",
      canPromote: true,
      reviewReady: true,
      diffTruncated: false,
      legacyNeedsRelaunch: false,
      reviewedSource: { head, fingerprint: review.fingerprint },
      continuation: {
        predecessorRunId: branchOnlyWitness.predecessor.runId,
        remote: "origin",
        remoteBranch: branch,
        expectedPriorHead: base,
        expectedPrNumber: null,
      },
    });
    const res = await POST(
      new NextRequest(`http://localhost/api/runs/${runId}/promote`, {
        method: "POST",
        headers: {
          origin: new URL(process.env.AUTH_URL || "http://localhost").origin,
          "content-type": "application/json",
        },
        body: JSON.stringify(branchBody),
      }),
      { params: Promise.resolve({ runId }) },
    );

    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({
      code: "ACP_PROTOCOL",
      message:
        "The retained publication receipt target disagrees with the reviewed head",
    });
  } finally {
    badObservedSpy.mockRestore();
  }
}, 60_000);
