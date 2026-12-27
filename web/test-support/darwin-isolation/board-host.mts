import type { NativeHost, NativeHostObservation, NativeProjectMcp } from "#darwin-host";
import type { Db } from "@/lib/execution-host/db";
import type { RegistrationResult } from "@/lib/execution-host/registrar";
import type { ProjectionWorker } from "@/lib/execution-host/events/projection-worker";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";
import type { TaskLaunchFixture } from "@/test-support/task-launch-admission";
import type { MockInstance } from "vitest";

import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { eq } from "drizzle-orm";
import { expect, vi } from "vitest";

import { bootNativeHost } from "#darwin-host";
import { registerNativeDatabaseTemplate } from "./native-database.mts";
import { NATIVE_PREPARATION_MS, NATIVE_TRANSITION_MS } from "./native-timing.mts";
import { poll } from "@/test-support/durable-workers-ledger";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { closeDb } from "@/lib/db/client";
import {
  executionHosts,
  platformAcpRunners,
  platformRuntimeSettings,
  projects,
  runs,
  taskLaunchIntents,
  taskLaunchRequests,
} from "@/lib/db/schema";
import { declareExecutionHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { ensurePrimaryExecutionDataPlane } from "@/lib/execution-host/event-plane";
import { stopRuntimeEventConsumers } from "@/lib/execution-host/events/consumer";
import { canonicalProjectors } from "@/lib/execution-host/events/projection-runtime";
import { startProjectionWorker } from "@/lib/execution-host/events/projection-worker";
import { resetRegistrarStateForTests } from "@/lib/execution-host/registrar";
import { hostForSelection, resetResolverForTests } from "@/lib/execution-host/resolver";
import * as flowRunner from "@/lib/flows/runner";
import { dispatchTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { reconcilePendingTaskLaunchSources } from "@/lib/tasks/launch-v2-source";
import { git } from "@/test-support/git-fixture";
import { startMainPostgresTestDbTemplate } from "@/test-support/pg-container";

export const startBoardDatabase = registerNativeDatabaseTemplate(() =>
  startMainPostgresTestDbTemplate({ databaseName: "darwin_board_template" }),
);

type NativeProject = Pick<
  TaskLaunchFixture,
  "projectId" | "runnerId" | "repo" | "userId"
>;
type BoardContext<T extends NativeProject> = Readonly<{
  db: Db;
  root: string;
  project: T;
  host: NativeHost;
  executionHostId: string;
  runUntilReview: (requestId: string) => Promise<string>;
}>;

type RegisterBoardHost = (
  db: Db,
  project: NativeProject,
  host: NativeHost,
) => Promise<RegistrationResult>;

const registerPrimaryBoardHost: RegisterBoardHost = (db) =>
  ensurePrimaryExecutionDataPlane({ db, refreshDirectRunners: false });

/** Slow native runs can outlive a 60 s runner observation. Recheck the real
 * host and the fixture's pinned runner without probing a developer's CLI. */
async function startNativeRunnerObservation(
  db: Db,
  host: NativeHost,
  executionHostId: string,
  runnerId: string,
  signal: AbortSignal,
): Promise<() => Promise<void>> {
  const [runner] = await db.select().from(platformAcpRunners)
    .where(eq(platformAcpRunners.id, runnerId));
  const revision = projectRunnerRevision(runner);
  const revisions = { [runnerId]: revision };
  type Evidence = Readonly<{ checkedAt: string; revisions: typeof revisions }>;

  const publish = async (previous?: Evidence): Promise<Evidence> =>
    db.transaction(async (tx) => {
      const [live] = await tx.select().from(platformAcpRunners)
        .where(eq(platformAcpRunners.id, runnerId)).for("share");

      expect(projectRunnerRevision(live)).toBe(revision);
      await declareExecutionHostRegistryWriter(tx);
      const [current] = await tx.select().from(executionHosts)
        .where(eq(executionHosts.id, executionHostId)).for("no key update");

      expect(current.capabilities.isolation).toEqual(host.capability);
      if (previous) expect(current.capabilities.directProjectRunners).toEqual(previous);
      const next = { checkedAt: new Date().toISOString(), revisions };

      await tx.update(executionHosts).set({
        capabilities: { ...current.capabilities, directProjectRunners: next },
      }).where(eq(executionHosts.id, executionHostId));
      return next;
    });
  let evidence = await publish();

  const observe = async (): Promise<void> => {
    while (!signal.aborted) {
      try {
        await delay(20_000, undefined, { signal });
      } catch (error) {
        if (signal.aborted && error instanceof Error && error.name === "AbortError") break;
        throw error;
      }
      const registered = await hostForSelection(db, executionHostId, {
        refreshDirectRunners: false,
      });

      expect(registered.lastBootId).toBe(host.capability.bootId);
      evidence = await publish(evidence);
    }
  };
  // Collect background errors immediately and surface them when the case joins.
  const result = Promise.allSettled([observe()]);

  return async () => {
    const [observation] = await result;
    if (observation.status === "rejected") throw observation.reason;
    const [observed] = await db.select().from(executionHosts)
      .where(eq(executionHosts.id, executionHostId));

    expect(observed.capabilities.directProjectRunners).toEqual(evidence);
  };
}

/** Drain one dispatch at a time. A timeout must never leave a recovery
 * callback writing into a database that fixture teardown has already closed. */
export async function bindAndStartNativeRun(
  db: Db,
  requestId: string,
): Promise<string> {
  const prepared = await dispatchTaskLaunchIntent(db, requestId);

  expect(prepared).toMatchObject({
    state: "run_bound",
    runId: expect.any(String),
  });
  const [intent] = await db
    .select({ runId: taskLaunchIntents.runId })
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, requestId));

  if (!intent?.runId)
    throw new Error(`Missing bound Run for request ${requestId}`);
  const runId = intent.runId;

  expect(prepared.runId).toBe(runId);
  await poll(
    async () => {
      const [run] = await db
        .select({ status: runs.status })
        .from(runs)
        .where(eq(runs.id, runId));

      if (!run)
        throw new Error(`Missing native Run ${runId} for request ${requestId}`);
      if (run.status !== "Pending") {
        expect(["Running", "NeedsInput", "Review"]).toContain(run.status);

        return run.status;
      }
      // Admission already drives queued workspace commands. A startup sweep
      // with zero grace would race the live projection of the same probe.
      await dispatchTaskLaunchIntent(db, requestId);

      return null;
    },
    NATIVE_PREPARATION_MS,
    `dispatch of native Run ${runId}`,
    200,
  );

  return runId;
}

export async function startVerifiedNativeRun(
  db: Db,
  requestId: string,
  project: Pick<NativeProject, "repo" | "userId">,
  executionHostId: string,
): Promise<string> {
  const { repo, userId } = project;
  const baseCommit = await git(repo, "rev-parse", "HEAD");

  await reconcilePendingTaskLaunchSources(db);
  const [request] = await db
    .select()
    .from(taskLaunchRequests)
    .where(eq(taskLaunchRequests.id, requestId));

  expect(request).toMatchObject({
    state: "accepted",
    principalId: userId,
    isolationCaptureVersion: 1,
    sourceWitness: { commit: baseCommit, hostId: executionHostId },
  });

  return bindAndStartNativeRun(db, requestId);
}

async function runUntilReview(
  db: Db,
  requestId: string,
  project: NativeProject,
  executionHostId: string,
): Promise<string> {
  const runId = await startVerifiedNativeRun(
    db,
    requestId,
    project,
    executionHostId,
  );

  await poll(
    async () => {
      const [run] = await db
        .select({ status: runs.status })
        .from(runs)
        .where(eq(runs.id, runId));

      if (run.status === "Running") return null;
      expect(run.status).toBe("Review");

      return run.status;
    },
    // Verification can outlive the original driver and require a successor.
    NATIVE_PREPARATION_MS + NATIVE_TRANSITION_MS,
    `Review of native Run ${runId}`,
    200,
  );

  return runId;
}

async function drainFlowDrivers(
  drivers: MockInstance<typeof flowRunner.runFlow>,
): Promise<void> {
  const failures: unknown[] = [];

  // A driver can promote another launch before returning, appending its call
  // to this live array. Review status alone does not account for either call.
  for (const result of drivers.mock.results) {
    try {
      if (result.type === "throw") throw result.value;
      if (result.type === "incomplete")
        throw new Error("Native board Flow driver returned no completion promise");
      await result.value;
    } catch (error) {
      failures.push(error);
    }
  }

  if (failures.length)
    throw new AggregateError(failures, "Native board Flow driver failed");
}

export async function withNativeBoardHost<T extends NativeProject>(
  scenario: string,
  seed: (database: StartedPostgresTestDb, root: string) => Promise<T>,
  verify: (input: BoardContext<T>) => Promise<void>,
  options: Readonly<{
    register?: RegisterBoardHost;
    /** These cases explicitly test unchanged or tampered registry evidence. */
    runnerEvidence?: "fixed";
    observe?: NativeHostObservation;
    projectMcp?: Omit<NativeProjectMcp, "projectId">;
    repoRead?: true;
    producerPauseMaxMs?: number;
  }> = {},
): Promise<void> {
  if (process.platform !== "darwin") throw new Error("Darwin only");
  const { database, resources } = await startBoardDatabase(scenario);
  const db: Db = database.db;
  const root = await realpath(await mkdtemp("/tmp/ms-board."));
  let host: NativeHost | undefined;
  let projection: ProjectionWorker | undefined;
  let flowDrivers: MockInstance<typeof flowRunner.runFlow> | undefined;
  // On test timeout Vitest can start onTestFinished while verify still owns
  // the database. The clone disposer must join the native consumers first.
  const drained = Promise.withResolvers<void>();

  resources.defer(async () => {
    if (!(await readdir(root)).some((name) => name.startsWith("owned.")))
      await rm(root, { recursive: true });
  });
  resources.defer(() => { vi.unstubAllEnvs(); });
  resources.defer(() => closeDb());
  resources.defer(() => resetResolverForTests());
  resources.defer(() => resetRegistrarStateForTests());
  resources.defer(async () => { await host?.stop(); });
  resources.defer(async () => { await projection?.stop(); });
  resources.defer(() => stopRuntimeEventConsumers());
  resources.defer(() => { flowDrivers?.mockRestore(); });
  resources.defer(async () => {
    if (flowDrivers) await drainFlowDrivers(flowDrivers);
  });
  resources.defer(() => drained.promise);
  try {
    vi.stubEnv("DB_URL", database.databaseUrl);
    const project = await seed(database, root);
    const { projectId, runnerId, repo } = project;

    vi.stubEnv(
      "MAISTER_WORKSPACE_REPOSITORIES",
      JSON.stringify({ [projectId]: options.projectMcp?.gitLocator ?? repo }),
    );
    vi.stubEnv("MAISTER_WORKTREES_ROOT", join(root, "worktrees"));
    vi.stubEnv("MAISTER_RUNTIME_ROOT", join(root, "runtime"));
    if (options.projectMcp)
      vi.stubEnv("MAISTER_API_BASE_URL", options.projectMcp.webOrigin);
    const supervisor = await bootNativeHost(
      root, runnerId, options.observe,
      options.projectMcp && { ...options.projectMcp, projectId }, options.repoRead,
      options.producerPauseMaxMs,
    );

    host = supervisor;
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", host.capability.hostKey);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "1");
    vi.stubEnv("MAISTER_SUPERVISOR_URL", host.url);

    const register = options.register ?? registerPrimaryBoardHost;
    const registered = await register(db, project, supervisor);

    if (registered.status !== "registered")
      throw new Error("Host registration failed");
    const { id: executionHostId, capabilities } = registered.host;

    expect(capabilities?.isolation).toEqual(host.capability);
    const observer = new AbortController();

    if (options.runnerEvidence === "fixed") observer.abort();
    const joinObservation = await startNativeRunnerObservation(
      db, supervisor, executionHostId, runnerId, observer.signal,
    );

    resources.defer(async () => {
      observer.abort();
      await joinObservation();
    });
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
      .where(eq(projects.id, projectId));
    projection = startProjectionWorker({ db, projectors: canonicalProjectors });
    flowDrivers = vi.spyOn(flowRunner, "runFlow");

    await verify({
      db,
      root,
      project,
      host,
      executionHostId,
      runUntilReview: (requestId) =>
        runUntilReview(db, requestId, project, executionHostId),
    });
  } finally {
    drained.resolve();
    await resources.disposeAsync();
  }
}
