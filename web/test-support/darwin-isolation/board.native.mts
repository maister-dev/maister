import type { NativeHost } from "#darwin-host";
import type { Db } from "@/lib/execution-host/db";
import type { ProjectionWorker } from "@/lib/execution-host/events/projection-worker";
import type { TaskLaunchOptionsSnapshot } from "@/lib/tasks/launch-options";

import { randomUUID } from "node:crypto";
import {
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";

import { bootNativeHost } from "#darwin-host";
import { GET as options } from "@/app/api/task-launch-intents/options/route";
import { POST as launch } from "@/app/api/task-launch-intents/route";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { closeDb } from "@/lib/db/client";
import {
  executionCommands,
  executionHosts,
  executionIsolationBindings,
  platformAcpRunners,
  platformRuntimeSettings,
  projects,
  runs,
  taskLaunchIntents,
  taskLaunchRequests,
  workspaces,
} from "@/lib/db/schema";
import { ensurePrimaryExecutionDataPlane } from "@/lib/execution-host/event-plane";
import { stopRuntimeEventConsumers } from "@/lib/execution-host/events/consumer";
import { canonicalProjectors } from "@/lib/execution-host/events/projection-runtime";
import { startProjectionWorker } from "@/lib/execution-host/events/projection-worker";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";
import { resetRegistrarStateForTests } from "@/lib/execution-host/registrar";
import { resetResolverForTests } from "@/lib/execution-host/resolver";
import { readAddressedWorkspaceReviewSnapshot } from "@/lib/execution-host/workspace-review";
import { dispatchTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import {
  TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE,
  TASK_LAUNCH_V2_MEDIA_TYPE,
  taskLaunchV2ReceiptSchema,
} from "@/lib/tasks/launch-v2-receipt";
import { reconcilePendingTaskLaunchSources } from "@/lib/tasks/launch-v2-source";
import { git } from "@/test-support/git-fixture";
import { seedOfflineAgentProject } from "@/test-support/offline-agent-admission";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
} from "@/test-support/pg-container";

// The session supplies identity only. The route authorizes the current user against PostgreSQL.
const session = vi.hoisted(() => ({ userId: "" }));

vi.mock("@/auth", () => ({
  auth: async () => ({ user: { id: session.userId } }),
}));

async function requestBoardLaunch(
  project: Awaited<ReturnType<typeof seedOfflineAgentProject>>,
  executionHostId: string,
): Promise<string> {
  const { taskId, selection, runnerId } = project;
  const query = new URLSearchParams({
    taskId,
    ...selection,
    placement: "pinned",
    executionHostId,
  });
  const url = "http://localhost/api/task-launch-intents";
  const response = await options(
    new Request(url + "/options?" + query, {
      headers: {
        Accept: TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE + ", application/json",
      },
    }),
  );
  const preview: TaskLaunchOptionsSnapshot = await response.json();
  const placement = { kind: "pinned", executionHostId };

  expect({ status: response.status, preview }).toMatchObject({
    status: 200,
    preview: {
      taskId,
      placementV2: placement,
      target: {
        kind: "agent",
        agentId: selection.agentId,
        runnerIds: [runnerId],
        workspace: "worktree",
      },
      isolation: { slots: [{ class: "isolated", eligible: true }] },
    },
  });
  const post = await launch(
    new Request(url, {
      method: "POST",
      headers: {
        Accept: TASK_LAUNCH_V2_MEDIA_TYPE,
        "Content-Type": TASK_LAUNCH_V2_MEDIA_TYPE,
        Origin: "http://localhost",
        "Idempotency-Key": randomUUID(),
      },
      body: JSON.stringify({
        taskId,
        ...selection,
        placement,
        expectedTaskRevision: preview.taskRevision,
        expectedSettingsToken: preview.settingsToken,
      }),
    }),
  );

  expect(post.status).toBe(202);
  const receipt = taskLaunchV2ReceiptSchema.parse(await post.json());

  return receipt.requestId;
}

async function runUntilReview(db: Db, requestId: string): Promise<string> {
  const prepared = await dispatchTaskLaunchIntent(db, requestId);

  expect(prepared).toMatchObject({
    state: "run_bound",
    runId: expect.any(String),
  });
  const [intent] = await db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, requestId));

  if (!intent.runId) throw new Error("Missing bound agent");
  const runId = intent.runId;

  await vi.waitUntil(
    async () => {
      const [run] = await db
        .select({ status: runs.status })
        .from(runs)
        .where(eq(runs.id, runId));

      if (run.status === "Pending") {
        const recovery = await recoverExecutionCommands({ db, graceMs: 0 });

        expect(recovery.errors).toEqual([]);
        await dispatchTaskLaunchIntent(db, requestId);

        return false;
      }
      if (run.status === "Running") return false;
      expect(run.status).toBe("Review");

      return true;
    },
    { timeout: 20_000, interval: 200 },
  );
  const commands = await db
    .select({
      kind: executionCommands.kind,
      state: executionCommands.state,
      applicationState: executionCommands.applicationState,
    })
    .from(executionCommands)
    .where(eq(executionCommands.runId, runId));

  for (const kind of [
    "workspace.prepare",
    "workspace.materialize",
    "session.create",
  ] as const)
    expect(
      commands.filter((row) => row.kind === kind),
      kind,
    ).toMatchObject([{ state: "succeeded" }]);
  expect(commands.filter((row) => row.kind === "session.prompt")).toMatchObject(
    [{ state: "succeeded", applicationState: "applied" }],
  );
  // The host can retire the process before the prompt owner observes the terminal event.
  const deletions = commands.filter((row) => row.kind === "session.delete");

  if (deletions.length)
    expect(deletions).toMatchObject([{ state: "succeeded" }]);

  return runId;
}

it("T16 sends a board task to the selected Darwin host and reviews its isolated edit", async () => {
  if (process.platform !== "darwin") throw new Error("Darwin only");
  const database = await startMainPostgresTestDb({
    databaseName: "darwin_board",
  });
  const db: Db = database.db;
  const root = await realpath(await mkdtemp("/tmp/ms-board."));
  let host: NativeHost | undefined;
  let projection: ProjectionWorker | undefined;

  try {
    await declareCurrentTestDatabaseWriter(database);
    vi.stubEnv("DB_URL", database.databaseUrl);
    const project = await seedOfflineAgentProject(database, root);
    const { userId, projectId, runnerId, repo } = project;

    session.userId = userId;
    vi.stubEnv(
      "MAISTER_WORKSPACE_REPOSITORIES",
      JSON.stringify({ [projectId]: repo }),
    );
    vi.stubEnv("MAISTER_WORKTREES_ROOT", join(root, "worktrees"));
    vi.stubEnv("MAISTER_RUNTIME_ROOT", join(root, "runtime"));
    const supervisor = await bootNativeHost(root, runnerId);

    host = supervisor;
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", host.capability.hostKey);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "1");
    vi.stubEnv("MAISTER_SUPERVISOR_URL", host.url);
    await writeFile(join(repo, host.offlineEditPath), "original\n", {
      flag: "wx",
    });
    await git(repo, "add", "--", host.offlineEditPath);
    await git(repo, "commit", "-qm", "offline fixture");
    const baseCommit = await git(repo, "rev-parse", "HEAD");
    const registered = await ensurePrimaryExecutionDataPlane({
      db,
      refreshDirectRunners: false,
    });

    if (registered.status !== "registered")
      throw new Error("Host registration failed");
    const { id: executionHostId, capabilities } = registered.host;

    expect(capabilities?.isolation).toEqual(host.capability);
    const [runner] = await db
      .select()
      .from(platformAcpRunners)
      .where(eq(platformAcpRunners.id, runnerId));

    // This preverified revision is valid only for the native fixture's runner and boot.
    const directProjectRunners = {
      checkedAt: new Date().toISOString(),
      revisions: { [runnerId]: projectRunnerRevision(runner) },
    };

    await db
      .update(executionHosts)
      .set({ capabilities: { ...capabilities, directProjectRunners } })
      .where(eq(executionHosts.id, executionHostId));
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
    const requestId = await requestBoardLaunch(project, executionHostId);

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
    const runId = await runUntilReview(db, requestId);

    expect(supervisor.processPhases(runId)).toEqual(["released"]);
    const [workspace] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.runId, runId));

    if (!workspace.executionWorkspaceId)
      throw new Error("Missing assigned workspace");
    const review = await readAddressedWorkspaceReviewSnapshot({
      db,
      workspace,
      range: { base: baseCommit },
      signal: AbortSignal.timeout(10_000),
    });

    expect(review.files.map((file) => file.path)).toEqual([
      host.offlineEditPath,
    ]);
    expect(review.patch).toMatch(/^\+Darwin offline ACP edit$/mu);
    expect(
      await readFile(
        join(
          host.checkoutPath(workspace.executionWorkspaceId),
          host.offlineEditPath,
        ),
        "utf8",
      ),
    ).toBe(host.offlineEdit);
    expect(await readFile(join(repo, host.offlineEditPath), "utf8")).toBe(
      "original\n",
    );
    expect(await readFile(host.outsideFile, "utf8")).toBe("parent only\n");
    expect(host.launches()).toBe(1);
    const [binding] = await db.select().from(executionIsolationBindings);

    if (!binding.executionId) throw new Error("Missing execution identity");
    expect(supervisor.retirementKind(binding.executionId)).toBe("scope_empty");
    const [observed] = await db
      .select()
      .from(executionHosts)
      .where(eq(executionHosts.id, executionHostId));

    expect(observed.capabilities?.directProjectRunners).toEqual(
      directProjectRunners,
    );
  } finally {
    try {
      try {
        await stopRuntimeEventConsumers();
        await projection?.stop();
      } finally {
        await host?.stop();
      }
    } finally {
      resetRegistrarStateForTests();
      resetResolverForTests();
      await closeDb();
      vi.unstubAllEnvs();
      await database.stop();
      if (!(await readdir(root)).some((name) => name.startsWith("owned.")))
        await rm(root, { recursive: true });
    }
  }
}, 180_000);
