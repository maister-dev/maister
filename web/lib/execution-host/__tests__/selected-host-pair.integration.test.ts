import type { WorkspaceChangeSummaryQuery } from "../../../../runtime/workspace-prepare";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";
import type { Db } from "@/lib/execution-host/db";
import type { ExecutionHost } from "@/lib/db/schema";
import type { ExecutionHostMode } from "../../../../runtime/execution-host-hello";
import type { EnrolledHost } from "@/test-support/enrolled-supervisor";

import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { eq, sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";

import {
  CAPABILITY_PROFILE_HEADER,
  CAPABILITY_PROFILE_V2,
} from "../../../../runtime/execution-host-address";
import {
  connectorCapabilities,
  EXECUTION_ISOLATION,
  workloadTokens,
} from "../../../../runtime/execution-host-profile";
import { parseIsolationCapability, parseIsolationApplied, parseIsolationRetirement } from "../../../../runtime/execution-isolation";

import { issueCommand } from "@/lib/execution-host/ledger";
import {claimDelivering,markSucceeded} from "@/lib/execution-host/commands";
import { readLedgerControl } from "@/lib/execution-host/transports/ledger-control";
import { requirePreparedDistributions } from "@/lib/execution-host/mcp-distribution-authority";
import {packageInstalls} from "@/lib/db/schema";
import { redeemProjectWindow } from "@/lib/execution-host/project-transfers";
import { projectTransferAuthorization,projectTransferPath } from "../../../../runtime/project-transfer";
import { projectLookup, readProjectSetupRequest, setupOperationDigest } from "../../../../runtime/execution-host-project-operation";
import { recoverProjectOperations } from "@/lib/execution-host/project-operation-recovery";
import { reserveProtectedDependencySetup } from "@/lib/execution-host/project-setup-authority";
import { executionIsolationBindings, projectDependencyAttempts, projectHostOperations, users } from "@/lib/db/schema";
import { confirmCapabilityTrust } from "@/lib/capabilities/import";
import { serviceDependency } from "@/lib/project-dependencies/worker";
import { resubmitDependency } from "@/lib/project-dependencies/commands";
import { claimProjectOperation, projectWorkloadControl, recordProjectReply, applyStoredResult } from "@/lib/execution-host/project-operations";
import { attachPackage, detachPackage, installPackageRevision } from "@/lib/packages/attach";
import { projectRunnerSmokeDigest } from "@/lib/execution-host/project-readiness-predicate";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { executionProfileDigest } from "@/lib/execution-host/project-run-readiness";
import { readQualifiedIsolationCapability } from "@/lib/execution-host/capability-evidence";
import { applyOutboundCapabilityRefresh } from "@/lib/execution-host/capability-refresh";
import { PROJECT_RUNNER_CHECK_CAPABILITY } from "../../../../runtime/execution-host-runner-check";
import { executionHostWssOperations, PROTECTED_WORKSPACE_INPUTS } from "../../../../runtime/execution-host-control";
import { MAX_OBJECT_RESPONSE_BYTES } from "../../../../runtime/object-integrity";
import { workspaceEvidenceDigest, WORKSPACE_WORKLOAD_FILE } from "../../../../runtime/workspace-prepare";
import { closeDb } from "@/lib/db/client";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { issueProductPublicationNodeToken } from "@/lib/agents/tokens";
import { verifyToken } from "@/lib/tokens/verify";
import { reserveMediaPublication } from "@/lib/execution-host/media-publication-evidence";
import { workspaceCaptureControl } from "@/lib/execution-host/workspace-capture-control";
import {
  agents,
  capabilityImports,
  projectDependencySetupReceipts,
  platformAcpRunners,
  platformRuntimeSettings,
  executionHostProjectReadiness,
  nodeAttempts,
  projectTokens,
  flowRevisions,
  runSessions,
  projects,
  executionAssignments,
  executionCommands,
  executionRuntimeObjects,
  executionHosts,
  executionEventStreams,
  runs,
  tasks,
  taskLaunchHostReservations,
  taskLaunchIntents,
  workspaces,
} from "@/lib/db/schema";
import { getActiveAssignment, mintAssignment, releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { assertExecutionHostReadOwner, validateExecutionHostReadResult } from "@/lib/execution-host/transports/read-authority";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { testPlatformRunnerRow, testRunnerSnapshot } from "@/lib/__tests__/runner-fixtures";
import { evaluateOperationDemand, retainedOperationDemand } from "@/lib/execution-host/operation-demand";
import { selectInteractiveProjectHost } from "@/lib/execution-host/project-placement";
import { isolationPolicyDigest, parseEffectiveIsolationPolicy } from "../../../../runtime/isolation-access-policy";
import { reserveWorkspaceGitOperation } from "@/lib/execution-host/workspace-checkpoint";
import { projectCanonicalRuntimeObjects } from "@/lib/execution-host/events/runtime-object-projector";
import { getCommand, listCommandsForRun } from "@/lib/execution-host/commands";
import { defaultTransport, pinnedExecutionHostTransport, transportForExecutionHost } from "@/lib/execution-host/default-transport";
import { ensureAdditionalExecutionDataPlane, ensureLocalExecutionDataPlane } from "@/lib/execution-host/event-plane";
import { consumeRuntimeEventStreamOnce, stopRuntimeEventConsumers } from "@/lib/execution-host/events/consumer";
import { canonicalLifecycleProjector } from "@/lib/execution-host/events/lifecycle-projector";
import { projectExecutionEvents } from "@/lib/execution-host/events/projector";
import { recordHostPressureRefusal, recordHostPressureSample } from "@/lib/execution-host/host-pressure";
import { resolveTaskLaunchPlacement } from "@/lib/execution-host/project-preference";
import { declareExecutionHostLoss } from "@/lib/execution-host/host-loss";
import { declareExecutionHostRegistryWriter } from "@/lib/execution-host/hosts";
import { hostForAssignment } from "@/lib/execution-host/resolver";
import { changeProjectBinding, getProjectBindingSettings, projectSource } from "@/lib/execution-host/project-bindings";
import { acknowledgeBinding, bindingControl } from "@/lib/execution-host/project-binding-delivery";
import { recordOutboundPreflightRefusal, wasProvenUnsent } from "@/lib/execution-host/outbound-command-continuity";
import { assertAddressedWorkspaceSessionAuthority } from "@/lib/execution-host/workspace-input-authority";
import { applicationLifecycle, registerApplicationLifecycle } from "@/lib/server-lifecycle";
import { recoverExecutionCommands, releaseStaleAssignments } from "@/lib/execution-host/recovery";
import { retireEligibleCommands } from "@/lib/execution-host/retirement";
import { configuredAdditionalExecutionEndpoints } from "@/lib/execution-host/selected-endpoint";
import { advanceAddressedWorkspaceAdmission, dispatchQueuedWorkspaceCommand } from "@/lib/execution-host/workspace-dispatch";
import { WorkspaceMediaEvidenceSchema } from "@/lib/execution-host/workspace-prepare-schema";
import { readAddressedWorkspaceChangePreview, readAddressedWorkspaceFileMedia, readAddressedWorkspaceRepositoryFiles, readAddressedWorkspaceChangeSummary, readAddressedWorkspaceReviewFingerprint, readAddressedWorkspaceStatus, reserveHostWorkspace } from "@/lib/execution-host/workspace-preparation";
import { reserveWorkspaceWorkload } from "@/lib/execution-host/workspace-workloads";
import { probeHostCapacityWaitReason, reserveRunHostCapacity } from "@/lib/execution-host/host-capacity";
import { promoteNextPending, takeSchedulerLock, tryStartRun } from "@/lib/scheduler";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { acceptInteractiveTaskLaunch, taskLaunchSettingsToken } from "@/lib/tasks/launch-intent";
import { claimTaskLaunchIntent } from "@/lib/tasks/launch-dispatch-claim";
import { prepareTaskLaunchIntent,dispatchBoundTaskLaunchIntent, holdQueuedTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { holdChangedTaskLaunches, lockTaskLaunchesForEdit } from "@/lib/tasks/launch-edit";
import { acceptVersionedInteractiveTaskLaunch, taskLaunchV2Preview } from "@/lib/tasks/launch-v2";
import { reconcilePendingTaskLaunchSources } from "@/lib/tasks/launch-v2-source";
import { taskLaunchPolicyNeutralPreview } from "@/lib/tasks/launch-resolution";
import { MaisterError } from "@/lib/errors";
import { seedRun } from "@/test-support/execution-host-seed";
import { git } from "@/test-support/git-fixture";
import { withSelectedHostCase } from "@/test-support/selected-host-case";
import { declareCurrentTestDatabaseWriter } from "@/test-support/pg-container";
import { withEnrolledSupervisor, withEnrolledSupervisors } from "@/test-support/enrolled-supervisor";
import { closeWssAttachment, readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { startRealSupervisor } from "@/test-support/real-supervisor";
import { requireInvitationRedemption, seedReadyProjectSupervisor } from "@/test-support/retained-outbound-host";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";
import { installOfflineFlow } from "@/test-support/offline-flow";
import { seedTaskAgentFlowFacadeFixture } from "@/test-support/task-agent-flow-facade";

const session = vi.hoisted(() => ({ userId: "" }));

vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: session.userId } }) }));

function retainApplicationLifecycle(resources: AsyncDisposableStack): void {
  const previous = applicationLifecycle();

  resources.defer(() => {
    if (previous) registerApplicationLifecycle(previous);
    else if (
      !Reflect.deleteProperty(
        globalThis,
        Symbol.for("maister.application-lifecycle.v1"),
      )
    )
      throw new Error("Cannot release the selected host test lifecycle");
  });
}

async function identityOf(url: string): Promise<{ hostKey: string; bootId: string }> {
  const health = await fetch(url + "/health");
  if (!health.ok) throw new Error("The fixture supervisor did not become healthy");
  return (await health.json()).host;
}

async function killAdmissionWorker(checkpoint: "provisional" | "bound", intentId: string): Promise<void> {
  const child = fork(resolve("test-support/stage-d-admission-process.ts"), [intentId, checkpoint], {
    execArgv: ["--import", "tsx", "--import", resolve("scripts/_register-shim.mjs")],
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let diagnostics = "";
  const append = (data: Buffer): void => {
    diagnostics = (diagnostics + data.toString("utf8")).slice(-8_192);
  };
  child.stdout?.on("data", append);
  child.stderr?.on("data", append);
  const exited = new Promise<NodeJS.Signals | null>((onExit, onError) => {
    child.once("exit", (_code, signal) => onExit(signal));
    child.once("error", onError);
  });
  const ready = Promise.withResolvers<unknown>();
  child.once("message", ready.resolve);
  const timeout = setTimeout(() => ready.reject(new Error(`Admission worker did not reach ${checkpoint}: ${diagnostics}`)), 25_000);
  try {
    const notice = await Promise.race([ready.promise, exited.then(() => {
      throw new Error(`Admission worker exited before ${checkpoint}: ${diagnostics}`);
    })]);
    expect(notice).toEqual({ checkpoint });
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      expect(await exited).toBe("SIGKILL");
    }
  }
}

async function expireAdmissionLease(
  database: StartedPostgresTestDb,
  intentId: string,
): Promise<void> {
  await database.db.transaction(async (tx) => {
    await declareStageDPlacementWriter(tx);
    await tx.update(taskLaunchIntents).set({ leaseExpiresAt: sql`clock_timestamp()+interval '100 milliseconds'` })
      .where(eq(taskLaunchIntents.id, intentId));
  });
  await vi.waitFor(async () => {
    const { rows: [row] } = await database.pool.query<{ expired: boolean }>(
      "SELECT lease_expires_at <= clock_timestamp() AS expired FROM task_launch_intents WHERE id=$1", [intentId],
    );
    expect(row.expired).toBe(true);
  });
}

it("IT-EDGE-HPL-04 retains one debit when workers die before and after assignment binding", async () => {
  await withSelectedHostCase(
    "stage_d_admission_workers",
    async ({ database, root, resources }) => {
      resources.defer(() => {
        session.userId = "";
      });
      const db: Db = database.db;
      const { projectId, userId, repo, flowId, runnerId } =
        await seedTaskLaunchFixture(database, root);
      const supervisor = await startRealSupervisor({
        env: {
          MAISTER_WORKSPACE_REPOSITORIES: JSON.stringify({ [projectId]: repo }),
        },
        fixtureAdapters: ["codex"],
      });

      resources.defer(() => supervisor.kill());
      resources.defer(closeDb);
      resources.defer(stopRuntimeEventConsumers);
    session.userId = userId;
    const { hostKey } = await identityOf(supervisor.url);
    vi.stubEnv("DB_URL", database.databaseUrl);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", supervisor.url);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", hostKey);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "1");
    const registered = await ensureLocalExecutionDataPlane({ db });
    if (registered.status !== "registered")
      throw new Error(
        registered.status === "unavailable"
          ? registered.message
          : "The fixture supervisor refused registration",
      );
    const { id: hostId } = registered.host;
    const [task] = await db.insert(tasks).values({
      id: randomUUID(), projectId, number: 1, title: "Recover the worker-owned slot",
      prompt: "Check the approved repository", flowId, runnerId,
    }).returning();
    const placement = { kind: "pinned", executionHostId: hostId } as const;
    const preview = await taskLaunchV2Preview(db, task.id, { flowId, placement });
    const accepted = await acceptVersionedInteractiveTaskLaunch(db, await interactiveTaskLaunchPrincipal(), {
      taskId: task.id, flowId, placement, expectedTaskRevision: preview.taskRevision, expectedSettingsToken: preview.settingsToken,
    }, randomUUID());
    const intentId = accepted.requestId;
    await reconcilePendingTaskLaunchSources(db);

    await killAdmissionWorker("provisional", intentId);
    const readIntent = async () => (await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, intentId)))[0];
    const readDebit = async () => (await database.pool.query<{
      host_id: string; run_id: string; state: string; assignment_id: string | null;
    }>("SELECT host_id,run_id,state,assignment_id FROM task_launch_host_reservations WHERE intent_id=$1", [intentId])).rows;
    const pending = await readIntent();
    expect(pending).toMatchObject({ state: "preparing", runId: null, preparationIdentity: { executionHostId: hostId } });
    const provisional = await readDebit();
    expect(provisional).toEqual([{ host_id: hostId, state: "provisional", run_id: expect.any(String), assignment_id: null }]);
    const runId = provisional[0].run_id;
    expect(await listCommandsForRun(db, runId)).toEqual([]);
    expect(await probeHostCapacityWaitReason(db, hostId)).toBe("launch_execution_host_capacity");
    await expireAdmissionLease(database, intentId);
    expect(await probeHostCapacityWaitReason(db, hostId)).toBeNull();

    await db.update(executionHosts).set({ readiness: "unknown" }).where(eq(executionHosts.id, hostId));
    await promoteNextPending({ db, pool: "flow" });
    expect(await readIntent()).toMatchObject({
      state: "queued", reason: "launch_execution_host_unavailable",
      runId: null, preparationIdentity: pending.preparationIdentity,
    });
    expect(await readDebit()).toEqual([{ ...provisional[0], state: "released" }]);
    expect(await listCommandsForRun(db, runId)).toEqual([]);
    await db.update(executionHosts).set({ readiness: "ready" }).where(eq(executionHosts.id, hostId));
    const [peer] = await db.insert(tasks).values({
      id: randomUUID(), projectId, number: 2, title: "Claim the released slot",
      prompt: "Check the approved repository", flowId, runnerId,
    }).returning();
    const peerPreview = await taskLaunchV2Preview(db, peer.id, { flowId, placement });
    const peerRequest = await acceptVersionedInteractiveTaskLaunch(db, await interactiveTaskLaunchPrincipal(), {
      taskId: peer.id, flowId, placement, expectedTaskRevision: peerPreview.taskRevision, expectedSettingsToken: peerPreview.settingsToken,
    }, randomUUID());
    await reconcilePendingTaskLaunchSources(db);
    const peerClaim = await claimTaskLaunchIntent(db, peerRequest.requestId);
    expect(peerClaim?.identity).toMatchObject({ executionHostId: hostId });
    expect(await probeHostCapacityWaitReason(db, hostId)).toBe("launch_execution_host_capacity");
    await expireAdmissionLease(database, peerRequest.requestId);
    await holdQueuedTaskLaunchIntent(db, peerRequest.requestId, new MaisterError("PRECONDITION", "Review required"));
    await vi.waitFor(async () => {
      const { rows: [row] } = await database.pool.query<{ due: boolean }>(
        "SELECT due_at<=clock_timestamp() AS due FROM task_launch_intents WHERE id=$1", [intentId],
      );
      expect(row.due).toBe(true);
    }, { timeout: 5_000 });

    await killAdmissionWorker("provisional", intentId);
    expect(await readDebit()).toEqual(provisional);
    await expireAdmissionLease(database, intentId);
    await killAdmissionWorker("bound", intentId);
    expect(await readIntent()).toMatchObject({ state: "run_bound", runId, preparationIdentity: pending.preparationIdentity });
    const assignment = await getActiveAssignment(db, runId);
    expect(assignment).toMatchObject({ executionHostId: hostId, epoch: 1 });
    expect(await readDebit()).toEqual([{ host_id: hostId, state: "transferred", run_id: runId, assignment_id: assignment?.id }]);
    const [queued] = await listCommandsForRun(db, runId);
    expect(queued).toMatchObject({ kind: "workspace.prepare", state: "queued", attempts: 0 });
    const transport = transportForExecutionHost(registered.host);
    expect(await transport.getWorkspaceCommandReceipt?.(queued.id)).toBeNull();

    await dispatchBoundTaskLaunchIntent(db, intentId);
    await vi.waitFor(async () => {
      expect(await transport.getWorkspaceCommandReceipt?.(queued.id))
        .toMatchObject({ commandId: queued.id, phase: "completed" });
    }, { timeout: 15_000 });
    expect(await listCommandsForRun(db, runId)).toEqual([
      expect.objectContaining({ id: queued.id, executionAssignmentId: assignment?.id, attempts: 1 }),
    ]);
    },
  );
}, 180_000);

it("IT-HPL-03 advances an eligible request past 100 earlier busy pins", async () => {
  await withSelectedHostCase(
    "stage_d_queue_prefix",
    async ({ database, root, resources }) => {
      resources.defer(() => {
        session.userId = "";
      });
      const db: Db = database.db;
      const { projectId, userId, repo, flowId, runnerId } =
        await seedTaskLaunchFixture(database, root);
      const env = {
        MAISTER_WORKSPACE_REPOSITORIES: JSON.stringify({ [projectId]: repo }),
      };
      const primary = await startRealSupervisor({
        env,
        fixtureAdapters: ["codex"],
      });

      resources.defer(() => primary.kill());
      const secondary = await startRealSupervisor({
        env,
        fixtureAdapters: ["codex"],
      });

      resources.defer(() => secondary.kill());
      resources.defer(closeDb);
      resources.defer(stopRuntimeEventConsumers);
    session.userId = userId;
    const [busy, available] = await Promise.all([identityOf(primary.url), identityOf(secondary.url)]);
    vi.stubEnv("DB_URL", database.databaseUrl);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", primary.url);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", busy.hostKey);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "1");
    vi.stubEnv("MAISTER_ADDITIONAL_EXECUTION_HOSTS", JSON.stringify([
      { url: secondary.url, hostKey: available.hostKey, displayName: "Available host", maxConcurrentRuns: 1, projectIds: [projectId] },
    ]));
    const registration = await ensureLocalExecutionDataPlane({ db });
    if (registration.status !== "registered") throw new Error("The primary supervisor failed registration");
    await ensureAdditionalExecutionDataPlane(configuredAdditionalExecutionEndpoints()[0], { db });
    const [peer] = await db.select().from(executionHosts).where(eq(executionHosts.hostKey, available.hostKey));
    const occupied = await seedRun(db, { projectId, runKind: "flow", status: "Running" });
    await db.transaction(async (tx) => {
      await takeSchedulerLock(tx);
      await mintAssignment(tx, { runId: occupied, hostId: registration.host.id, reason: "launch" });
      expect(await reserveRunHostCapacity(tx, occupied)).toBeNull();
    });
    const inputs = await db.insert(tasks).values(Array.from({ length: 101 }, (_, index) => ({
      id: randomUUID(), projectId, number: index + 1, title: `Queued task ${index + 1}`,
      prompt: "Run the project checks", flowId, runnerId, priority: index < 100 ? "urgent" as const : "normal" as const,
    }))).returning();
    const actor = await interactiveTaskLaunchPrincipal();
    const ids: string[] = [];
    for (const [index, task] of inputs.entries()) {
      const selection = { executionHostId: index < 100 ? registration.host.id : peer.id };
      const receipt = await acceptInteractiveTaskLaunch(db, actor, {
        ...selection, taskId: task.id, expectedTaskRevision: task.revision,
        expectedSettingsToken: await taskLaunchSettingsToken(db, task.id, selection),
      }, randomUUID());
      ids.push(receipt.intentId);
    }
    const eligible = ids[100];
    await promoteNextPending({ db });
    const [later] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, eligible));
    expect(later.preparationIdentity).toMatchObject({ executionHostId: peer.id });
    if (!later.runId) throw new Error("The eligible intent did not bind a Run");
    const [prepare] = await listCommandsForRun(db, later.runId);
    const peerTransport = transportForExecutionHost(peer);
    await vi.waitFor(async () => {
      expect(await peerTransport.getWorkspaceCommandReceipt?.(prepare.id))
        .toMatchObject({ phase: "completed" });
    }, { timeout: 10_000 });
    const { rows: [blocked] } = await database.pool.query<{ total: number }>(
      "SELECT count(*)::int AS total FROM task_launch_intents WHERE id=ANY($1) AND state='queued' AND run_id IS NULL AND preparation_identity IS NULL",
      [ids.slice(0, 100)],
    );
    expect(blocked.total).toBe(100);
    },
  );
}, 180_000);

it("reclaims the same transferred host slot after agent pool admission is deferred", async () => {
  await withSelectedHostCase("stage_d_reclaim_bound", async ({ database, root, resources }) => {
    const db = database.db;
    const { projectId, userId, repo, flowId, runnerId } = await seedTaskLaunchFixture(database, root);
    const supervisor = await startRealSupervisor({
      env: { MAISTER_WORKSPACE_REPOSITORIES: JSON.stringify({ [projectId]: repo }) },
      fixtureAdapters: ["codex"],
    });

    resources.defer(() => supervisor.kill());
    resources.defer(closeDb);
    resources.defer(stopRuntimeEventConsumers);
    resources.defer(() => { session.userId = ""; });
    session.userId = userId;
    const { hostKey } = await identityOf(supervisor.url);

    vi.stubEnv("DB_URL", database.databaseUrl);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", supervisor.url);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", hostKey);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "1");
    vi.stubEnv("MAISTER_MAX_CONCURRENT_AGENTS", "3");
    const registered = await ensureLocalExecutionDataPlane({ db });
    if (registered.status !== "registered") throw new Error("The fixture supervisor refused registration");
    const hostId = registered.host.id;
    const actor = await interactiveTaskLaunchPrincipal();
    const { agentId, installedPath } = await seedTaskAgentFlowFacadeFixture(database, {
      projectId, flowId, root, triggers: ["manual"],
    });
    const source = join(installedPath, "maister-agents", "facade.md");
    await writeFile(source, (await readFile(source, "utf8"))
      .replace(/^flow:.*\n/mu, "").replace("workspace: worktree", "workspace: none"));
    await db.update(agents).set({ workspace: "none" }).where(eq(agents.id, agentId));
    const selection = { agentId, placement: { kind: "pinned", executionHostId: hostId } } as const;
    const submit = async (number: number) => {
      const [task] = await db.insert(tasks).values({
        id: randomUUID(), projectId, number, title: "Agent pool wait", prompt: "Report", runnerId,
      }).returning();
      const preview = await taskLaunchV2Preview(db, task.id, selection);
      const receipt = await acceptVersionedInteractiveTaskLaunch(db, actor, {
        taskId: task.id, ...selection, expectedTaskRevision: preview.taskRevision,
        expectedSettingsToken: preview.settingsToken,
      }, randomUUID());

      return receipt.requestId;
    };
    await seedRun(db, { projectId, runKind: "agent", agentWorkspace: "none", status: "Running" });
    const owner = await submit(1);
    const other = await submit(2);
    await reconcilePendingTaskLaunchSources(db);
    const bound = await prepareTaskLaunchIntent(db, owner);

    expect(bound).toMatchObject({ state: "run_bound", snapshot: { workspace: "none" } });
    if (!bound.runId) throw new Error("Expected a bound pending Run");
    const runId = bound.runId;
    const assignment = await getActiveAssignment(db, runId);
    const reservations = () => db.select().from(taskLaunchHostReservations)
      .where(eq(taskLaunchHostReservations.hostId, hostId));
    const initial = await reservations();

    expect(initial).toEqual([expect.objectContaining({
      intentId: owner, state: "transferred", assignmentId: assignment?.id, runId,
    })]);
    await vi.waitFor(async () => {
      await advanceAddressedWorkspaceAdmission(db, runId);
      await projectExecutionEvents({ db, projector: canonicalLifecycleProjector, runId });
      const [workspace] = await db.select().from(workspaces).where(eq(workspaces.runId, runId));
      expect(workspace?.workspaceMaterializationGeneration).toBe(1);
    }, { timeout: 15_000 });
    vi.stubEnv("MAISTER_MAX_CONCURRENT_AGENTS", "1");
    expect((await tryStartRun(runId, { db })).started).toBe(false);
    const [deferred] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, owner));

    expect(deferred).toMatchObject({ state: "queued", reason: "launch_capacity_wait", runId });
    vi.stubEnv("MAISTER_MAX_CONCURRENT_AGENTS", "3");
    expect(await prepareTaskLaunchIntent(db, other)).toMatchObject({
      state: "queued", reason: "launch_execution_host_capacity", runId: null,
    });
    await vi.waitFor(async () => {
      const [row] = await db.select({ due: sql<boolean>`${taskLaunchIntents.dueAt} <= clock_timestamp()` })
        .from(taskLaunchIntents).where(eq(taskLaunchIntents.id, owner));
      expect(row.due).toBe(true);
    }, { timeout: 5_000 });
    expect(await prepareTaskLaunchIntent(db, owner)).toMatchObject({ state: "run_bound", runId });
    expect((await tryStartRun(runId, { db })).started).toBe(true);
    expect(await getActiveAssignment(db, runId)).toMatchObject({ id: assignment?.id, executionHostId: hostId });
    expect(await reservations()).toEqual(initial);
  });
}, 180_000);

it("IT-HPL-03 yields the last slot to an equally ranked backlogged pool after a flow debit", async () => {
  await withSelectedHostCase(
    "stage_d_pool_contention",
    async ({ database, root, resources }) => {
      resources.defer(() => {
        session.userId = "";
      });
      const db: Db = database.db;
      const { projectId, userId, repo, flowId, runnerId } =
        await seedTaskLaunchFixture(database, root);
      const supervisor = await startRealSupervisor({
        env: {
          MAISTER_WORKSPACE_REPOSITORIES: JSON.stringify({ [projectId]: repo }),
        },
        fixtureAdapters: ["codex"],
      });

      resources.defer(() => supervisor.kill());
      resources.defer(closeDb);
      resources.defer(stopRuntimeEventConsumers);
    session.userId = userId;
    const identity = await identityOf(supervisor.url);
    vi.stubEnv("DB_URL", database.databaseUrl);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", supervisor.url);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", identity.hostKey);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "1");
    const registered = await ensureLocalExecutionDataPlane({ db });
    if (registered.status !== "registered")
      throw new Error(
        registered.status === "unavailable"
          ? registered.message
          : "The fixture supervisor refused registration",
      );
    const actor = await interactiveTaskLaunchPrincipal();
    const { agentId, installedPath } = await seedTaskAgentFlowFacadeFixture(database, { projectId, flowId, root, triggers: ["manual"] });
    const source = join(installedPath, "maister-agents", "facade.md");
    await writeFile(source, (await readFile(source, "utf8")).replace(/^flow:.*\n/mu, ""));
    const { id: hostId } = registered.host;
    const placement = { kind: "pinned", executionHostId: hostId } as const;
    const submit = async (number: number, selection: { agentId: string } | { flowId: string }) => {
      const [task] = await db.insert(tasks).values({ id: randomUUID(), projectId, number, title: `Pool probe ${number}`,
        prompt: "Run the pool probe", flowId, runnerId, priority: "normal" }).returning();
      const preview = await taskLaunchV2Preview(db, task.id, { ...selection, placement });
      const receipt = await acceptVersionedInteractiveTaskLaunch(db, actor, {
        taskId: task.id, ...selection, placement, expectedTaskRevision: preview.taskRevision, expectedSettingsToken: preview.settingsToken,
      }, randomUUID());
      expect(["accepted", "pendingSource"]).toContain(receipt.kind);
      return receipt.requestId;
    };
    const firstFlow = await submit(1, { flowId });
    const waitingFlow = await submit(2, { flowId });
    const waitingAgent = await submit(3, { agentId });
    await reconcilePendingTaskLaunchSources(db);
    for (const id of [firstFlow, waitingFlow, waitingAgent]) {
      const [accepted] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, id));
      expect(accepted?.state).toBe("queued");
    }
    const first = await db.transaction(async (tx) => {
      await takeSchedulerLock(tx);
      return claimTaskLaunchIntent(tx, firstFlow);
    });
    expect(first?.identity).toMatchObject({ executionHostId: hostId });
    const rollback = new Error("Restore the active claim for the expiry path");
    await expect(db.transaction(async (tx) => {
      const [row] = await tx.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, firstFlow));
      const locked = await lockTaskLaunchesForEdit(tx, projectId, row.taskId);
      await tx.update(tasks).set({ queuePaused: true }).where(eq(tasks.id, row.taskId));
      await holdChangedTaskLaunches(tx, projectId, row.taskId, locked);
      const state = await tx.execute(sql`
        select i.cleanup_state, i.state, h.state as reservation
        from task_launch_intents i join task_launch_host_reservations h on h.intent_id = i.id
        where i.id = ${firstFlow}`);
      expect(state.rows).toEqual([{ cleanup_state: "pending", state: "held", reservation: "released" }]);
      throw rollback;
    })).rejects.toBe(rollback);
    await expireAdmissionLease(database, firstFlow);
    await holdQueuedTaskLaunchIntent(db, firstFlow, new MaisterError("PRECONDITION", "The fixture refused the untouched source"));

    const parked = await seedRun(db, { projectId, runKind: "flow", status: "NeedsInputIdle" });
    const previous = await db.transaction(async (tx) => {
      await takeSchedulerLock(tx);
      const assignment = await mintAssignment(tx, { runId: parked, hostId, reason: "launch" });
      await releaseAssignmentForRun(tx, parked, "checkpointed");
      await tx.update(runs).set({ resumeRequestedAt: new Date() }).where(eq(runs.id, parked));
      return assignment;
    });
    expect(await promoteNextPending({ db, pool: "agent" })).toMatchObject({ promotedRunId: null });
    const resumeRun = vi.fn(async (_runId: string) => {});
    expect(await promoteNextPending({ db, pool: "flow", resumeRun })).toMatchObject({ promotedRunId: parked });
    expect(resumeRun).toHaveBeenCalledWith(parked);
    expect(await getActiveAssignment(db, parked)).toMatchObject({ executionHostId: hostId, epoch: previous.epoch + 1 });
    await db.transaction(async (tx) => {
      await takeSchedulerLock(tx);
      await releaseAssignmentForRun(tx, parked, "fixture_complete");
      await tx.update(runs).set({ status: "Done", endedAt: new Date() }).where(eq(runs.id, parked));
    });

    expect(await promoteNextPending({ db, pool: "flow" })).toMatchObject({ promotedRunId: null });
    const [untouched] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, waitingFlow));
    expect(untouched).toMatchObject({ state: "queued", runId: null, preparationIdentity: null });
    await promoteNextPending({ db, pool: "agent" });
    const [winner] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, waitingAgent));
    expect(winner).toMatchObject({ runId: expect.any(String), preparationIdentity: { executionHostId: hostId } });
    if (!winner.runId) throw new Error("The winning agent did not bind its Run");
    const [prepare] = await listCommandsForRun(db, winner.runId);
    expect(prepare.kind).toBe("workspace.prepare");
    const transport = transportForExecutionHost(registered.host);
    await vi.waitFor(async () => {
      expect(await transport.getWorkspaceCommandReceipt?.(prepare.id)).toMatchObject({
        phase: "completed", commandId: prepare.id, owner: { runId: winner.runId },
      });
    }, { timeout: 15_000 });
    },
  );
}, 180_000);

it("IT-EDGE-RPC-01 RPS-04 only B resolves the approved source and both replicas enforce the enrolled profile", async () => {
  await withSelectedHostCase("rpe_access", async ({ database, root }) => {
    vi.stubEnv("AUTH_URL", "https://maister.example.test");
    const fixture = await seedTaskLaunchFixture(database, root);
    const { projectId, userId, runnerId } = fixture;
    const seeded = await seedReadyProjectSupervisor(database.db, {
      projectId, adminId: userId, runnerId, slots: 1,
    });
    await expect(requireInvitationRedemption(database.pool, seeded.hostId))
      .rejects.toThrow("Missing invitation redemption");

    await withEnrolledSupervisors(database, fixture, async ({ primary, target, peer, second }) => {
      const ledger = "delivery.https-poll.ledger.v1";
      const upload = "delivery.https-poll.object-upload.v1";
      const multi = "delivery.object-upload.multi-window.v2";
      const runner = "project.runner.smoke-check.v1";
      const unsupported = await peer.offer(second, "wss", ["health"], [65_534]);
      expect(unsupported.status).toBe(426);
      expect(await readActiveDeliveryLease(database.db, peer.scope.hostId)).toBeUndefined();
      const offers = [
        { host: primary, mode: "wss", capabilities: ["health", multi, runner] },
        { host: target, mode: "httpsPoll", capabilities: ["health", ledger, upload, multi, runner] },
        { host: peer, mode: "httpsPoll", capabilities: ["health", ledger, "uploadRuntimeObject", multi] },
      ] as const;
      for (const { host, mode, capabilities } of offers) {
        const offer = await host.offer(database.db, mode, [...capabilities]);
        if (!("offerId" in offer.body)) throw new Error("Expected compatible offer");
        const delivery = await host.activate(second, mode, offer.body.offerId);
        const { active } = delivery;
        const lease = await readActiveDeliveryLease(database.db, host.scope.hostId);
        expect(lease?.sessionId).toBe(active.sessionId);
        expect(offer.body.effectiveOperations).toEqual(["health"]);
        expect(active.effectiveOperations).toEqual(["health"]);
        expect(lease?.effectiveOperations).toEqual(["health"]);

        // EDGE-RPC-01: degraded lease fails required demand with PRECONDITION before allocation.
        const [hostRow] = await database.db
          .select()
          .from(executionHosts)
          .where(eq(executionHosts.id, host.scope.hostId));
        if (!hostRow) throw new Error("Expected enrolled host row");
        const demandResult = await evaluateOperationDemand(
          database.db,
          hostRow,
          lease ?? null,
          { projectId, runnerIds: [runnerId], readOnlyCheckout: false },
        );
        expect(demandResult.reason).toBe(
          "host_transport_operations_unavailable",
        );
        const { assertChildPlacement } = await import("../project-placement");
        await expect(
          assertChildPlacement(database.db, hostRow, {
            projectId,
            runnerIds: [runnerId],
            readOnlyCheckout: true,
          }),
        ).rejects.toMatchObject({
          code: "EXECUTOR_UNAVAILABLE",
          details: { reason: "runner_check_unsupported" },
        });
        expect(
          await database.db
            .select({ id: executionAssignments.id })
            .from(executionAssignments)
            .where(eq(executionAssignments.executionHostId, hostRow.id)),
        ).toEqual([]);

        // Cross-replica cutover is the barrier. A late close must never tear
        // down the successor, even when both generations use the same store.
        const nextMode = mode === "wss" ? "httpsPoll" : "wss";
        const next = await host.offer(second, nextMode, ["health", ledger, upload, multi, "uploadRuntimeObject"]);
        if (!("offerId" in next.body)) throw new Error("Expected compatible successor");
        const successor = await host.activate(database.db, nextMode, next.body.offerId, delivery);
        if (delivery.attachment) await closeWssAttachment(second, delivery.attachment);
        const current = await readActiveDeliveryLease(second, host.scope.hostId);
        expect(current?.sessionId).toBe(successor.active.sessionId);
        expect(current?.sessionId).not.toBe(active.sessionId);
        expect(current?.effectiveOperations).toEqual(["health", "uploadRuntimeObject", multi]);
      }
    });
  });
}, 90_000);

async function acknowledgeFixtureBinding(
  db: Db,
  second: Db,
  lease: NonNullable<Awaited<ReturnType<typeof readActiveDeliveryLease>>>,
  project: typeof projects.$inferSelect,
  hostId: string,
  userId: string,
) {
  const projectId = project.id;
  const source = projectSource(project);
  const authority = { projectId, actorId: userId };
  const { etag } = await getProjectBindingSettings(db, authority);
  const revision = await changeProjectBinding(db, authority, etag, {
    kind: "approveBinding",
    binding: { hostId, repositoryId: source.repositoryId, sourceRevision: source.sourceRevision },
  });
  const relay = {
    operation: "applyProjectBinding" as const,
    arguments: [projectId, revision] as [string, string],
  };
  const {
    arguments: [update],
  } = await bindingControl(second, hostId, relay);

  expect(update.kind).toBe("install");
  // The fixture verified B's preconfigured source before invoking us. Exercise the Web ACK fence here.
  await acknowledgeBinding(second, lease, relay, {
    status: 200,
    body: {
      projectId,
      repositoryId: source.repositoryId,
      revision,
      action: update.kind,
      digest: update.digest,
      outcome: "applied",
    },
  });

  return revision;
}

async function retainFixtureIsolationEvidence(
  db: Db,
  target: EnrolledHost,
  mode: ExecutionHostMode,
  setup = false,
) {
  const hostId = target.scope.hostId;

  // The hello is signed by the fixture enrollment key. The refreshed
  // isolation capability is fixture data, not a measured native capability.
  const capability = parseIsolationCapability({
    version: 1,
    hostKey: target.hostKey,
    bootId: target.bootId,
    storeId: target.storeId,
    build: "fixture-isolation-v1",
    os: "darwin",
    osVersion: "26.6.2",
    arch: "arm64",
    driver: "darwin_seatbelt",
    driverVersion: "1",
    profiles: [
      {
        workloadClass: "acp_session",
        workspace: "worktree",
        network: "none",
        hardLimits: [],
      },
      ...(setup ? [{
        workloadClass: "project_setup",
        workspace: "none",
        network: "none",
        hardLimits: [],
      }] : []),
    ],
  });
  const offer = await target.offer(
    db,
    mode,
    [
      ...new Set([
        ...executionHostWssOperations,
        ...workloadTokens,
        connectorCapabilities.slots,
        PROJECT_RUNNER_CHECK_CAPABILITY,
        CAPABILITY_PROFILE_V2,
        EXECUTION_ISOLATION,
        ...(mode === "httpsPoll"
          ? [
              connectorCapabilities.ledger,
              connectorCapabilities.events,
              connectorCapabilities.read,
              connectorCapabilities.upload,
            ]
          : []),
      ]),
    ],
    [1],
    {
      supervisor: {
        release: "fixture",
        buildId: capability.build,
        revision: "fixture",
      },
      executionEnvironment: {
        os: capability.os,
        version: capability.osVersion,
        arch: capability.arch,
      },
    },
  );

  if (!("offerId" in offer.body)) throw new Error("Missing signed offer");
  await target.activate(db, mode, offer.body.offerId);
  const lease = await readActiveDeliveryLease(db, hostId);

  if (!lease?.observationId)
    throw new Error("Missing active observed delivery lease");
  const wireResponse = await fetch(new URL("/capabilities", target.host.url), {
    headers: { [CAPABILITY_PROFILE_HEADER]: "2" },
    signal: AbortSignal.timeout(5_000),
  });

  expect(wireResponse.ok).toBe(true);
  expect(
    await applyOutboundCapabilityRefresh(db, lease, {
      ...(await wireResponse.json()),
      isolation: capability,
    }),
  ).toMatchObject({ applied: true });

  const [host] = await db
    .select()
    .from(executionHosts)
    .where(eq(executionHosts.id, hostId));

  if (!host) throw new Error("Expected enrolled host row");
  expect(host.kind).toBe("outbound");
  expect(lease.mode).toBe(mode);
  expect(readQualifiedIsolationCapability(host, lease)?.capability).toEqual(
    capability,
  );

  return { host, lease, observationId: lease.observationId };
}

it.each(["wss", "httpsPoll"] as const)(
  "IT-ISO-04 refuses protected admission on a signed enrolled lease with fixture evidence and admits the ordinary direct-HTTP control (%s)",
  async (mode) => {
    await withSelectedHostCase("enrolled_isolation_admission", async ({ database, root, resources }) => {
      const setupDb: Db = database.db;

      retainApplicationLifecycle(resources);
      resources.defer(() => { session.userId = ""; });
      vi.stubEnv("AUTH_URL", "https://maister.example.test");
      vi.stubEnv("DB_URL", database.databaseUrl);
      resources.defer(closeDb);
      await declareCurrentTestDatabaseWriter(database);
      const fixture = await seedTaskLaunchFixture(
        database,
        root,
        "true",
        "https://example.test/remote/git.git",
      );
      const { projectId, userId, runnerId, flowId } = fixture;

      session.userId = userId;
      const flowRevisionId = await installOfflineFlow(
        setupDb,
        root,
        flowId,
      );

      await withEnrolledSupervisor(
        database,
        fixture,
        async ({ target, second }) => {
          const db = second;
          const hostId = target.scope.hostId;
          const { host, lease, observationId } =
            await retainFixtureIsolationEvidence(db, target, mode);

          const [project] = await db
            .select()
            .from(projects)
            .where(eq(projects.id, projectId));
          const grant = await acknowledgeFixtureBinding(
            setupDb,
            second,
            lease,
            project,
            hostId,
            userId,
          );
          const [runner] = await db
            .select()
            .from(platformAcpRunners)
            .where(eq(platformAcpRunners.id, runnerId));

          await db.insert(executionHostProjectReadiness).values({
            hostId,
            projectId,
            runnerId,
            grantRevision: BigInt(grant),
            runnerRevision: projectRunnerRevision(runner),
            runnerSmokeProfileDigest: projectRunnerSmokeDigest(runner),
            observationId,
            effectiveProfileDigest: executionProfileDigest(lease),
            reason: null,
            checkedAt: new Date(),
            expiresAt: new Date(Date.now() + 180_000),
          });

          // The ordinary source resolver reaches only this loopback backend.
          const backend = pinnedExecutionHostTransport({
            hostKey: target.hostKey,
            url: target.host.url,
          });
          const selectTransport = vi.fn((id: string) => {
            expect(id).toBe(hostId);

            return backend;
          });

          registerApplicationLifecycle({
            quiesce() {},
            async drain() {},
            outboundExecutionHostTransport: selectTransport,
          });
          const [task] = await db
            .insert(tasks)
            .values({
              id: randomUUID(),
              projectId,
              runnerId,
              flowId,
              number: 1,
              title: "Pinned enrolled launch",
              prompt: "Edit only the assigned checkout",
            })
            .returning();
          const actor = await interactiveTaskLaunchPrincipal();
          const placement = {
            kind: "pinned",
            executionHostId: hostId,
          } as const;
          const preview = () =>
            taskLaunchV2Preview(db, task.id, { flowId, placement });
          const submit = (input: Awaited<ReturnType<typeof preview>>) =>
            acceptVersionedInteractiveTaskLaunch(
              db,
              actor,
              {
                taskId: task.id,
                flowId,
                placement,
                expectedTaskRevision: input.taskRevision,
                expectedSettingsToken: input.settingsToken,
              },
              randomUUID(),
            );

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
          const { isolationCapture } = await taskLaunchPolicyNeutralPreview(
            db,
            task.id,
            { flowId },
          );

          expect(isolationCapture?.slots).toMatchObject([
            { slot: "default", required: true },
          ]);
          expect(
            await evaluateOperationDemand(db, host, lease, {
              projectId,
              flowRevisionId,
              runnerIds: [runnerId],
              sessionRunners: { default: runnerId },
              requiresRepositorySource: true,
              isolation: isolationCapture,
            }),
          ).toMatchObject({ reason: null });
          const readEffects = async () =>
            (
              await db.execute(sql`SELECT
        (SELECT count(*) FROM task_launch_requests) AS requests,
        (SELECT count(*) FROM task_launch_intents) AS intents,
        (SELECT count(*) FROM execution_host_slot_reservations) AS slots,
        (SELECT count(*) FROM runs) AS runs,
        (SELECT count(*) FROM execution_assignments) AS assignments,
        (SELECT count(*) FROM workspaces) AS workspaces,
        (SELECT count(*) FROM execution_commands) AS commands`)
            ).rows;
          const before = await readEffects();
          const protectedPreview = await preview();

          expect(protectedPreview.isolation.slots).toMatchObject([
            {
              slotKey: "default",
              class: "isolated",
              eligible: false,
              reason: "launch_isolation_unavailable",
              limitingLayer: "host",
            },
          ]);
          await expect(submit(protectedPreview)).rejects.toMatchObject({
            code: "PRECONDITION",
            details: { reason: "launch_isolation_unavailable" },
          });
          expect(selectTransport).not.toHaveBeenCalled();
          expect(await readEffects()).toEqual(before);

          await db
            .update(projects)
            .set({ isolationRevision: 2n, isolationPolicy: null })
            .where(eq(projects.id, projectId));
          const ordinary = await preview();

          expect(ordinary.isolation.slots).toMatchObject([
            { slotKey: "default", class: "legacy", eligible: true },
          ]);
          const { requestId } = await submit(ordinary);

          await reconcilePendingTaskLaunchSources(db);
          const [intent] = await db
            .select()
            .from(taskLaunchIntents)
            .where(eq(taskLaunchIntents.id, requestId));

          expect(intent).toMatchObject({
            settingsSnapshot: {
              baseCommit: await git(fixture.repo, "rev-parse", "HEAD"),
              sessions: [{ isolationDecision: { required: false } }],
            },
          });
          const result = await prepareTaskLaunchIntent(db, requestId);
          const admitted = await db
            .select()
            .from(runs)
            .where(eq(runs.taskId, task.id));

          expect(admitted, JSON.stringify(result)).toHaveLength(1);
          const [run] = admitted;

          expect(await getActiveAssignment(db, run.id)).toMatchObject({
            executionHostId: hostId,
          });
          expect(
            await db
              .select()
              .from(workspaces)
              .where(eq(workspaces.runId, run.id)),
          ).toMatchObject([
            {
              ownershipKind: "host_owned",
              executionHostId: hostId,
              worktreePath: null,
            },
          ]);
          expect(selectTransport).toHaveBeenCalled();
        },
      );
    });
  },
  90_000,
);

it.each(["detached", "attached"])("IT-RPS-10 IT-RPW-04 IT-EDGE-RPW-03 IT-RPW-02 IT-EDGE-RPW-01 IT-EDGE-RPS-08 retains the accepted remote commit across replica races and a branch advance (%s)", async (attachment) => {
    await withSelectedHostCase(
      "remote_admission",
      async ({ database, root, resources }) => {
        resources.defer(() => {
          session.userId = "";
        });
        const db: Db = database.db;

        retainApplicationLifecycle(resources);
        vi.stubEnv("AUTH_URL", "https://maister.example.test");
        vi.stubEnv("DB_URL", database.databaseUrl);
        resources.defer(closeDb);
    const fixture = await seedTaskLaunchFixture(
      database,
      root,
      "true",
      "https://example.test/remote/git.git",
    );
    const { projectId, userId, runnerId, flowId, repo } = fixture;
    session.userId = userId;
    await withEnrolledSupervisors(database, fixture, async ({ target, second }) => {
      const { hostId } = target.scope;
      const offer = await target.offer(db, "wss", [
        ...new Set([
          ...executionHostWssOperations,
          ...workloadTokens,
          connectorCapabilities.slots,
          PROJECT_RUNNER_CHECK_CAPABILITY,
        ]),
      ]);
      if (!("offerId" in offer.body)) throw new Error("Missing offer");
      const { privateKey } = await target.activate(second, "wss", offer.body.offerId);
      const lease = await readActiveDeliveryLease(db, hostId);
      const [host] = await db.select().from(executionHosts).where(eq(executionHosts.id, hostId));
      const [project] = await db.select().from(projects).where(eq(projects.id, projectId));
      if (!lease || !host || !project) throw new Error("Missing enrolled B or project");
      const revision = await acknowledgeFixtureBinding(
        db,
        second,
        lease,
        project,
        hostId,
        userId,
      );

      vi.stubEnv("HOME", root);
      const distribution = {
        registryName: "fixture/registry",
        packageName: "fixture",
        version: "1.0.0",
        integrity:
          "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
        executable: "fixture",
        artifactDigest: "f8e452eb94ed8f3afd656ff1e70cdf2632ff75d481cdcec26bc4bb7e0f0b9cc7",
        runtime: "node",
      } as const;
      const packageMcp = {
        id: "test-mcp",
        transport: "stdio",
        command: distribution.executable,
        distribution,
      } as const;
      const source = join(root, "setup-bundle");
      await mkdir(join(source, "bundle"), { recursive: true });
      await writeFile(
        join(source, "maister-package.yaml"),
        "schemaVersion: 1\nname: test-setup\ncapabilities:\n  - {id: test-member, path: bundle}\nmcps: "+JSON.stringify([packageMcp])+"\n",
      );
      await writeFile(join(source, "bundle", "instructions.md"), "Bundle for the remote task");
      await writeFile(join(source, "bundle", "setup.sh"), "echo prepared > prepared.txt\n");
      const pkg = await installPackageRevision({
        source,
        version: "local",
        trustStatus: "trusted_by_policy",
        db,
      });
      const attached = await attachPackage({ db, projectId, projectSlug: project.slug, packageInstallId: pkg.id });
      if (!attached) throw new Error("Setup package must attach to the project");
      if (attachment === "attached") {
        const [revision] = await db.select().from(flowRevisions).where(eq(flowRevisions.flowRefId, flowId));
        const demand = { projectId, flowRevisionId: revision.id, runnerIds: [runnerId] };
        const blocked = "host_transport_operations_unavailable";
        const assess = async (input: Parameters<typeof evaluateOperationDemand>[3]) =>
          (await evaluateOperationDemand(db, host, lease, input)).reason;
        expect(await assess(demand)).toBeNull();
        const withoutOperation = (method: string) => ({
          ...lease, effectiveOperations: lease.effectiveOperations.filter((op) => op !== method),
        });
        const agentDemand = { projectId, runnerIds: [runnerId], agentId: randomUUID() };
        expect(await assess(agentDemand)).toBeNull();
        expect(await evaluateOperationDemand(db, host, withoutOperation("startPrompt"), agentDemand))
          .toMatchObject({ reason: blocked, missing: "startPrompt" });
        const consensusId = randomUUID();
        await db.insert(flowRevisions).values({
          id: consensusId, flowRefId: flowId, source: "local", versionLabel: "v2",
          resolvedRevision: "d".repeat(40), manifestDigest: "d".repeat(64),
          manifest: {
            schemaVersion: 1, name: "Consensus launch",
            runner_profiles: {
              planner: { capability_agent: "claude", effort: "high" },
              independent: { capability_agent: "codex", effort: "high" },
            },
            nodes: [{
              id: "plan_consensus", type: "consensus", prompt: "Plan the task.",
              participants: [{ id: "first", runner: "planner" }, { id: "second", runner: "independent" }],
              synthesizer: { runner: "planner" }, workspace: { mode: "repo_read" },
              material_axes: ["correctness"], rounds: { mode: "iterate", max: 2 },
              on_no_consensus: "escalate",
              output: { produces: [{ id: "plan", kind: "plan", current: true }, { id: "debate_log", kind: "human_note", current: true }] },
              transitions: { success: "done" },
            }],
          },
          schemaVersion: 1, installedPath: join(root, "consensus"), setupStatus: "not_required",
          packageStatus: "Installed", execTrust: "trusted",
        });
        const independentId = randomUUID();
        await db.insert(platformAcpRunners).values(testPlatformRunnerRow(independentId, "codex"));
        const consensusDemand = { projectId, flowRevisionId: consensusId, runnerIds: [runnerId, independentId] };
        expect(await assess(consensusDemand)).toBe("host_transport_operations_unavailable");
        const boundConsensus = {
          ...consensusDemand,
          sessionRunners: {
            "consensus:plan_consensus:first": runnerId,
            "consensus:plan_consensus:second": independentId,
            "consensus:plan_consensus:synthesizer": runnerId,
          },
        };
        expect(await assess(boundConsensus)).toBeNull();
        expect(await evaluateOperationDemand(db, host, withoutOperation(PROTECTED_WORKSPACE_INPUTS), boundConsensus))
          .toMatchObject({ reason: blocked, missing: PROTECTED_WORKSPACE_INPUTS });
        for (const method of ["runProjectSetup", "transferProjectWindow", "getProjectOperationReceipt"]) {
          expect.soft(await evaluateOperationDemand(db, host, withoutOperation(method), demand), method)
            .toMatchObject({ reason: blocked, missing: method });
        }
        expect.soft((await evaluateOperationDemand(db, { ...host, kind: "local_direct" }, null, demand)).reason).toBe(blocked);
      }
      if (!lease.observationId) throw new Error("Missing B observation");
      const [runner] = await db
        .select()
        .from(platformAcpRunners)
        .where(eq(platformAcpRunners.id, runnerId));
      const now = new Date();
      await db.insert(executionHostProjectReadiness).values({
        hostId,
        projectId,
        grantRevision: BigInt(revision),
        runnerId,
        runnerRevision: projectRunnerRevision(runner),
        runnerSmokeProfileDigest: projectRunnerSmokeDigest(runner),
        observationId: lease.observationId,
        effectiveProfileDigest: executionProfileDigest(lease),
        reason: null,
        checkedAt: now,
        expiresAt: new Date(now.getTime() + 180000),
      });
      const backend = pinnedExecutionHostTransport({
        hostKey: target.hostKey,
        url: target.host.url,
      });
      registerApplicationLifecycle({
        quiesce() {},
        async drain() {},
        outboundExecutionHostTransport(id) {
          expect(id).toBe(hostId);
          return backend;
        },
      });
      const [task] = await db
        .insert(tasks)
        .values({
          id: randomUUID(),
          number: 1,
          projectId,
          runnerId,
          flowId,
          title: "Review remote delivery",
          prompt: "Deliver only this revision",
        })
        .returning();
      const actor = await interactiveTaskLaunchPrincipal();
      const placement = { kind: "pinned", executionHostId: hostId } as const;
      const preview = await taskLaunchV2Preview(db, task.id, { flowId, placement });
      const input = {
        taskId: task.id,
        flowId,
        placement,
        expectedTaskRevision: preview.taskRevision,
        expectedSettingsToken: preview.settingsToken,
      };
      const key = randomUUID();
      const commit = await git(repo, "rev-parse", "HEAD");
      const receipt = await acceptVersionedInteractiveTaskLaunch(db, actor, input, key);
      await Promise.all([db, second].map((pool) => reconcilePendingTaskLaunchSources(pool)));
      const [accepted] = await db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, receipt.requestId));
      expect(accepted?.settingsSnapshot).toMatchObject({ baseCommit: commit });
      await git(repo, "commit", "--allow-empty", "-m", "Advance after acceptance");
      const retry = await acceptVersionedInteractiveTaskLaunch(second, actor, input, key);
      expect(retry.requestId).toBe(receipt.requestId);
      const results = await Promise.all(
        [db, second].map((pool) => prepareTaskLaunchIntent(pool, receipt.requestId)),
      );
      const [owner] = await db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, receipt.requestId));
      expect(owner.preparationIdentity, JSON.stringify(results)).toMatchObject({
        executionHostId: hostId,
        parentRepoPath: null,
        worktreePath: null,
        baseCommit: commit,
      });
      const bound = await db.select().from(runs).where(eq(runs.taskId, task.id));
      expect(bound, JSON.stringify(results)).toHaveLength(1);
      const runId = bound[0].id;
      const readOwner = () => db.select().from(workspaces).where(eq(workspaces.runId, runId));
      expect(await readOwner()).toMatchObject([
        {
          ownershipKind: "host_owned",
          executionHostId: hostId,
          baseCommit: commit,
          worktreePath: null,
        },
      ]);
      const [reservation] = await readOwner();
      const assigned = await getActiveAssignment(db, runId);
      if (!assigned) throw new Error("Expected B assignment");
      const request = { refId: packageMcp.id, ...distribution };
      const issuePreparation = () =>
        issueCommand(db, {
          assignment: assigned,
          host,
          kind: "mcp.prepare",
          payload: request,
          maxAttempts: 2,
        });
      await expect(issuePreparation()).rejects.toMatchObject({
        cause: { constraint: "host_setup_unverified" },
      });
      await dispatchQueuedWorkspaceCommand(db, { runId, kinds: ["workspace.prepare"] });
      expect(
        (await listCommandsForRun(second, runId)).find(
          (item) => item.kind === "workspace.prepare",
        )?.attempts,
      ).toBe(0);
      const pending = async () =>
        (
          await db.execute(
            sql`select workspace_dependency_setup_pending(${reservation.id}) as pending`,
          )
        ).rows[0].pending;
      expect(await pending()).toBe(true);
      const [setup] = await second
        .select()
        .from(projectDependencySetupReceipts)
        .where(eq(projectDependencySetupReceipts.executionHostId, hostId));
      expect(setup).toMatchObject({
        hostStoreId: lease.storeId,
        status: "running",
        ownerPid: null,
        ownerHost: null,
      });
      const operationId = setup.hostOperationId!;
      const claims = await Promise.all(
        [db, second].map((pool) => claimProjectOperation(pool, operationId)),
      );
      const winner = claims.find((row) => row !== null);
      if (!winner || claims.filter(Boolean).length !== 1)
        throw new Error("Expected one host setup claim");
      const control = await projectWorkloadControl(second, lease, winner);
      if (control.operation !== "runProjectSetup") throw new Error("Expected setup");
      const [command] = control.arguments;
      expect(command.materialKey).toBe(setup.materialKey);
      expect(command.packageId).toBe(pkg.id);
      const transfer = await projectWorkloadControl(second, lease, {
        ...winner,
        operation: "transferProjectWindow",
      });
      if (transfer.operation !== "transferProjectWindow")
        throw new Error("Expected setup projection");
      const [ticket] = transfer.arguments;
      const url = "https://maister.example.test" + projectTransferPath(ticket.ticketId);
      const authorization = projectTransferAuthorization(ticket, privateKey);
      const redeem = () =>
        redeemProjectWindow(
          db,
          new Request(url, { headers: { authorization } }),
          ticket.ticketId,
        );
      const bytes = await (await redeem()).arrayBuffer();
      expect(createHash("sha256").update(new Uint8Array(bytes)).digest("hex")).toBe(
        command.projection.sha256,
      );
      await expect(redeem()).rejects.toThrow();
      await db.transaction(async (tx) => {
        await tx
          .update(capabilityImports)
          .set({ trustStatus: "untrusted" })
          .where(eq(capabilityImports.id, command.memberId));
        await expect(projectWorkloadControl(tx, lease, winner)).rejects.toThrow();
        await tx
          .update(capabilityImports)
          .set({ trustStatus: "trusted_by_policy" })
          .where(eq(capabilityImports.id, command.memberId));
      });
      await recordProjectReply(db, winner, {
        status: 202,
        body: {
          ...projectLookup(command),
          phase: "completed",
          result: {
            objectId: operationId,
            byteLength: 0,
            sha256: createHash("sha256").digest("hex"),
          },
        },
      });
      const settlement = await claimProjectOperation(second, operationId);
      if (!settlement) throw new Error("Expected settlement");
      // A completed host receipt can still be in transit when the project detaches the package.
      if (attachment === "detached") {
        expect(await detachPackage({ db, projectId, attachmentId: attached.attachmentId }))
          .toEqual({ detached: true });
        expect(await applyStoredResult(second, settlement)).toBe(true);
        expect(await pending()).toBe(true);
        await dispatchQueuedWorkspaceCommand(second, { runId, kinds: ["workspace.prepare"] });
        const failed = (await listCommandsForRun(db, runId)).find((row) => row.kind === "workspace.prepare");
        expect(failed).toMatchObject({ state: "failed", attempts: 0, lastError: { reason: "host_setup_unverified" } });
        await expect(advanceAddressedWorkspaceAdmission(db, runId)).rejects.toMatchObject({
          details: { reason: "workspace_preparation_refused" },
        });
        return;
      }
      expect(await applyStoredResult(second, settlement)).toBe(true);
      expect(await pending()).toBe(false);
      await db.transaction(async (tx) => {
        await tx
          .update(capabilityImports)
          .set({ trustStatus: "untrusted" })
          .where(eq(capabilityImports.id, command.memberId));
        const result = await tx.execute(
          sql`select workspace_dependency_setup_pending(${reservation.id}) as pending`,
        );
        expect(result.rows[0].pending).toBe(true);
        await tx
          .update(capabilityImports)
          .set({ trustStatus: "trusted_by_policy" })
          .where(eq(capabilityImports.id, command.memberId));
      });
      expect(await pending()).toBe(false);
      await dispatchQueuedWorkspaceCommand(db, { runId, kinds: ["workspace.prepare"] });
      const consumed = await consumeRuntimeEventStreamOnce({
        db,
        executionHostId: hostId,
        delivery: lease,
        transport: backend,
        owner: "remote-admission",
        maxEvents: 1,
        signal: AbortSignal.timeout(10000),
      });
      expect(consumed.received).toBe(1);
      await projectExecutionEvents({ db, projector: canonicalLifecycleProjector, runId });
      const [workspace] = await readOwner();
      expect(workspace.executionWorkspaceId).toBeTruthy();
      expect(workspace.baseCommit).toBe(commit);
      const prepared = await issuePreparation();
      expect(prepared.row.targetSessionId).toBeNull();
      expect(prepared.row.payload).not.toHaveProperty("executable");
      await claimDelivering(db, prepared.row.id, 0);
      const replay = () =>
        readLedgerControl(second, hostId, {
          operation: "prepareMcp",
          arguments: [prepared.row.id],
        });
      expect(await replay()).toMatchObject({
        operation: "prepareMcp",
        arguments: [{ payload: request }],
      });
      const server = {
        name: packageMcp.id,
        command: distribution.executable,
        distribution,
        transport: "stdio" as const,
        args: [],
        env: {},
      };
      const authorize = () =>
        requirePreparedDistributions(second, projectId, prepared.row, host.hostKey, [server]);
      await expect(authorize()).rejects.toThrow();
      await markSucceeded(db, prepared.row.id, 1, {
        artifactDigest: distribution.artifactDigest,
        hostId: host.hostKey,
        cacheHit: false,
      });
      await authorize();
      await second.transaction(async (tx) => {
        await tx
          .update(packageInstalls)
          .set({ trustStatus: "untrusted" })
          .where(eq(packageInstalls.id, pkg.id));
        await expect(
          requirePreparedDistributions(tx, projectId, prepared.row, host.hostKey, [server]),
        ).rejects.toThrow();
        await tx
          .update(packageInstalls)
          .set({ trustStatus: "trusted_by_policy" })
          .where(eq(packageInstalls.id, pkg.id));
      });
      expect(
        (await listCommandsForRun(second, runId)).filter(
          (row) => row.kind === "workspace.prepare",
        ),
      ).toMatchObject([{ state: "succeeded", executionHostId: hostId }]);
    });
      },
    );
}, 120000);

it("IT-RPC-03 IT-RPC-07 IT-RPC-08 IT-EDGE-RPC-05 recovers B's inputs and preflight with no selected endpoint and a narrow default", async () => {
  await withSelectedHostCase(
    "rpe_owner_recovery",
    async ({ database, root, resources }) => {
      vi.stubEnv("AUTH_URL", "https://maister.example.test");
      vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", undefined);
      retainApplicationLifecycle(resources);
    const fixture = await seedTaskLaunchFixture(database, root);
    const { projectId, userId, repo } = fixture;
    const db: Db = database.db;
    const windowBytes = Buffer.alloc(MAX_OBJECT_RESPONSE_BYTES + 1, 37);
    await writeFile(join(repo, "window.bin"), windowBytes);
    await git(repo, "add", "--", "window.bin");
    await git(repo, "commit", "-m", "Pin a two-window workspace file");

    await withEnrolledSupervisors(database, fixture, async ({ target, second }) => {
      const { hostId } = target.scope;
      const offer = await target.offer(db, "wss", [...executionHostWssOperations]);
      if (!("offerId" in offer.body)) throw new Error("Expected a workload offer");
      await target.activate(second, "wss", offer.body.offerId);
      const lease = await readActiveDeliveryLease(db, hostId);
      const [host] = await db.select().from(executionHosts).where(eq(executionHosts.id, hostId));
      const [project] = await db.update(projects).set({ repoUrl: "https://example.test/recovery/fixture.git" })
        .where(eq(projects.id, projectId)).returning();
      if (!lease || !host || !project) throw new Error("Missing enrolled B or project");
      await acknowledgeFixtureBinding(db,second,lease,project,hostId,userId);
      // Isolate owner resolution from relay qualification. B executes every operation on its own store.
      const backend = pinnedExecutionHostTransport({ hostKey: target.hostKey, url: target.host.url });
      const materialize = backend.sendWorkspaceMaterialization;
      if (!materialize) throw new Error("B cannot materialize");
      let sends = 0;
      const refused = new MaisterError("EXECUTOR_UNAVAILABLE", "Paused before dispatch", {
        details: { transport: "not_sent", reason: "workload_admission_refused" },
      });
      const owner: typeof backend = {
        ...backend,
        async sendWorkspaceMaterialization(...args) {
          const attempt = await getCommand(db, args[1].command.id);
          if (!attempt) throw new Error("Missing owner");
          if (attempt.attempts === 1) {
            await recordOutboundPreflightRefusal(db, attempt, refused);
            throw refused;
          }
          expect(wasProvenUnsent(attempt)).toBe(false);
          sends++;
          await materialize(...args);
          throw new MaisterError("EXECUTOR_UNAVAILABLE", "Dropped B's committed reply", {
            details: { reason: "effect_unconfirmed" },
          });
        },
      };
      registerApplicationLifecycle({
        quiesce() {}, async drain() {},
        outboundExecutionHostTransport(id) {
          expect(id).toBe(hostId);
          return owner;
        },
      });
      const runId = await seedRun(db, { projectId, runKind: "flow", status: "Pending" });
      const commit = await git(repo, "rev-parse", "HEAD");
      await db.transaction(async (tx) => {
        const assignment = await mintAssignment(tx, { runId, hostId, reason: "launch" });
        await reserveHostWorkspace(tx, { host, assignment }, {
          projectId, branch: "recovered", baseBranch: "main", baseCommit: commit,
        }, { mode: "ownWorktree", repositoryId: projectId, commit, inputDigest: "a".repeat(64) }, [{
          path: WORKSPACE_WORKLOAD_FILE,
          bytes: Buffer.from(JSON.stringify([{
            id: "probe:0", workload: "requirementProbe", command: "node --version", timeoutMs: 10_000,
          }])),
        }], { requirementProbeCount: 1 });
      });
      const projectEvents = async (maxEvents: number) => {
        const consumed = await consumeRuntimeEventStreamOnce({
          db, executionHostId: hostId, delivery: lease, transport: owner, owner: "recovery", maxEvents,
          signal: AbortSignal.timeout(10_000),
        });
        expect(consumed.received).toBe(maxEvents);
        await projectExecutionEvents({ db, projector: canonicalLifecycleProjector, runId });
      };

      await dispatchQueuedWorkspaceCommand(db, { runId, kinds: ["workspace.prepare"] });
      await projectEvents(1);
      await assertAddressedWorkspaceSessionAuthority(second, runId);
      const transport = { ...defaultTransport(), sendWorkspaceMaterialization: undefined, sendWorkspaceWorkload: undefined };
      const recover = async () => {
        const summary = await recoverExecutionCommands({ db: second, transport, graceMs: 0 });
        expect(summary.errors).toEqual([]);
        return (await listCommandsForRun(db, runId)).map(({ kind }) => kind);
      };
      const paused = await recoverExecutionCommands({ db: second, transport, graceMs: 0 });
      expect(paused.errors).toHaveLength(1);
      const unsent = (await listCommandsForRun(db, runId)).find(({ kind }) => kind === "workspace.materialize");
      if (!unsent) throw new Error("Missing refused materialization");
      expect(wasProvenUnsent(unsent)).toBe(true);
      expect(sends).toBe(0);
      expect(await recover()).toContain("workspace.materialize");
      const pending = (await listCommandsForRun(db, runId)).find(({ kind }) => kind === "workspace.materialize");
      if (!pending?.nextAttemptAt) throw new Error("Missing receipt hold");
      expect(pending).toMatchObject({ attempts: 2, state: "delivering", transportState: "reconciliation_required" });
      await vi.waitFor(async () => {
        expect(await backend.getWorkspaceCommandReceipt?.(pending.id)).toMatchObject({ phase: "completed" });
      });
      await recordOutboundPreflightRefusal(second, unsent, refused);
      expect(await getCommand(db, pending.id)).toMatchObject({ transportState: "reconciliation_required" });
      const lookupAt = pending.nextAttemptAt;
      const retry = await recoverExecutionCommands({ db, transport, graceMs: 0, now: () => lookupAt });
      expect(retry.errors).toEqual([]);
      expect(sends).toBe(1);
      await projectEvents(5);
      expect(await getCommand(second, pending.id)).toMatchObject({ state: "succeeded", attempts: 2 });
      expect(await recover()).toContain("workspace.run");
      await projectEvents(3);
      expect((await recover()).filter((kind) => kind === "workspace.run")).toHaveLength(1);
      expect(await listCommandsForRun(db, runId)).toContainEqual(expect.objectContaining({
        kind: "workspace.run", state: "succeeded", executionHostId: hostId, attempts: 1,
      }));
      // IT-EDGE-RPC-04. Verify omitted assertDriver, missing workspace.git.v1, and missing live driver lease.
      const current = await getActiveAssignment(second, runId);
      if (!current) throw new Error("Expected B to retain the assignment");
      await db.update(runs).set({ status: "Running" }).where(eq(runs.id, runId));
      await expect(reserveWorkspaceGitOperation(second, {
        runId, assignmentId: current.id, operationKey: "no-driver", kind: "workspace.checkpoint",
      })).rejects.toMatchObject({ code: "PRECONDITION" });
      await expect(reserveWorkspaceGitOperation(second, {
        runId,
        assignmentId: current.id,
        operationKey: "missing-git-variant",
        kind: "workspace.checkpoint",
        assertDriver: async () => {},
      })).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "host_transport_operations_unavailable" },
      });
      const leaseBeforeGit = await readActiveDeliveryLease(second, hostId);
      if (!leaseBeforeGit) throw new Error("Expected active delivery lease");
      await second.execute(
        sql`UPDATE execution_host_delivery SET effective_operations = ${JSON.stringify([
          ...new Set([
            ...leaseBeforeGit.effectiveOperations,
            "sendWorkspaceGitCommand",
            "workspace.git.v1",
          ]),
        ])}::jsonb WHERE host_id = ${hostId} AND closed_at IS NULL`,
      );
      try {
        await expect(reserveWorkspaceGitOperation(second, {
          runId,
          assignmentId: current.id,
          operationKey: "no-live-driver-lease",
          kind: "workspace.checkpoint",
          assertDriver: async () => {},
        })).rejects.toMatchObject({
          code: "CHECKPOINT",
          details: { reason: "workspace_checkpoint_unknown" },
        });
      } finally {
        await second.execute(
          sql`UPDATE execution_host_delivery SET effective_operations = ${JSON.stringify(
            leaseBeforeGit.effectiveOperations,
          )}::jsonb WHERE host_id = ${hostId} AND closed_at IS NULL`,
        );
      }
      expect((await listCommandsForRun(db, runId)).some((item) => item.kind === "workspace.checkpoint")).toBe(false);
      // IT-RPC-07 and IT-EDGE-RPC-05. The preparation assignment survives release.
      const [workspace] = await db.select().from(workspaces).where(eq(workspaces.runId, runId));
      const { executionWorkspaceId: handle, workspaceGeneration: generation } = workspace;
      if (!handle || !generation || !backend.getWorkspaceChangeSummary)
        throw new Error("The prepared workspace must remain inspectable");
      const review = () => readAddressedWorkspaceChangeSummary(
        db, workspace, { base: commit, fingerprint: "review" }, AbortSignal.timeout(10_000),
      );
      // IT-RPC-08: the other replica dequeues a reserved capture later. The
      // assignment still exists when the original producer loses authority.
      const assignment = await getActiveAssignment(db, runId);
      if (!assignment) throw new Error("Expected an active capture owner");
      const attemptId = randomUUID();
      const driverToken = randomUUID();
      const nodeId = "capture-output";
      await db.insert(nodeAttempts).values({
        id: attemptId, runId, nodeId, nodeType: "ai_coding", attempt: 1,
        status: "Running", executionAssignmentId: assignment.id,
      });
      await db.update(runs).set({
        status: "Running", currentStepId: nodeId,
        flowDriverToken: driverToken, flowDriverLeaseExpiresAt: new Date(Date.now() + 60_000),
      }).where(eq(runs.id, runId));
      const credential = await issueProductPublicationNodeToken({
        runId, projectId, nodeAttemptId: attemptId, publicationAssignmentId: assignment.id, db,
      });
      const actor = await verifyToken(credential.secret, db);
      const pendingDispatch = async (producerScope: string, producerAuthority: Record<string, unknown>) => {
        const source = {
          kind: "named_output" as const, outputName: "report", attemptId, displayName: "Report",
          workspaceId: workspace.id, workspaceGeneration: generation, base: commit,
          executionHostId: hostId, assignmentId: assignment.id, assignmentEpoch: assignment.epoch,
          path: "report.txt", witness: "d".repeat(64), side: "worktree" as const,
          declaredOutput: true, producerAuthority,
        };
        const publication = await reserveMediaPublication(db, {
          runId, producerScope, intentKey: randomUUID(), source, requestDigest: workspaceEvidenceDigest(source),
        });
        return () => workspaceCaptureControl(second, hostId, {
          operation: "captureWorkspaceAttachment", arguments: [publication.reservedObjectId],
        });
      };
      const byTurn = await pendingDispatch(`turn:${attemptId}`, {
        kind: "token", tokenId: actor.tokenId, projectId, ownerId: null,
      });
      const byDriver = await pendingDispatch(`flow-visual-output:${attemptId}`, {
        kind: "driver", tokenDigest: workspaceEvidenceDigest(driverToken),
      });
      for (const dispatch of [byTurn, byDriver]) {
        const wire = await dispatch();
        expect(wire.arguments[1].assignmentId).toBe(assignment.id);
        expect(JSON.stringify(wire)).not.toContain("producerAuthority");
      }
      await db.update(runs).set({ flowDriverToken: randomUUID() }).where(eq(runs.id, runId));
      await expect(byDriver()).rejects.toMatchObject({ details: { reason: "stale_witness" } });
      await db.update(projectTokens).set({ revoked_at: new Date() }).where(eq(projectTokens.id, actor.tokenId));
      await expect(byTurn()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      expect((await getActiveAssignment(db, runId))?.id).toBe(assignment.id);
      await db.update(runs).set({ flowDriverToken: null, flowDriverLeaseExpiresAt: null }).where(eq(runs.id, runId));
      const activeReview = await review();
      const observe = (fingerprint: "current" | "writable") => readAddressedWorkspaceChangeSummary(
        db, workspace, { fingerprint }, AbortSignal.timeout(10_000),
      );
      const parentState = await observe("current");
      expect(parentState.writableFingerprintVersion).toBe(1);
      expect(parentState.restart?.writableDigest).toBeUndefined();
      const writableState = await observe("writable");
      expect(writableState.restart).toMatchObject({
        ...parentState.restart,
        writableDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
      });
      await expect(validateExecutionHostReadResult(second, hostId, {
        operation: "getWorkspaceChangeSummary", arguments: [handle, { generation, fingerprint: "current" }],
      }, { status: 200, body: writableState })).rejects.toMatchObject({ code: "ACP_PROTOCOL" });
      await db.transaction((tx) => releaseAssignmentForRun(tx, runId, "run_terminal"));
      const summary = await review();
      expect(summary).toEqual(activeReview);
      await expect(readAddressedWorkspaceReviewFingerprint(second, { ...workspace, projectId: randomUUID() }, commit))
        .rejects.toMatchObject({ details: { reason: "source_access_revoked" } });
      await expect(readAddressedWorkspaceChangeSummary(second, workspace, { checkpointId: randomUUID() }, AbortSignal.timeout(10_000)))
        .rejects.toMatchObject({ details: { reason: "execution_host_workspace_not_owned" } });
      expect(summary).toMatchObject({ runId, generation, handle, baseCommit: commit });
      const fingerprint = await readAddressedWorkspaceReviewFingerprint(db, workspace, commit);
      expect(fingerprint.sha256).toBe(summary.sha256);
      const request = { operation: "getWorkspaceChangeSummary" as const,
        arguments: [handle, { generation, base: commit, fingerprint: "review" as const }] as [string, WorkspaceChangeSummaryQuery] };
      await assertExecutionHostReadOwner(db, hostId, request);
      await expect(validateExecutionHostReadResult(second, hostId, request, {
        status: 200, body: { ...summary, runId: randomUUID() },
      })).rejects.toMatchObject({ code: "ACP_PROTOCOL" });
      const changedSource = new Error("Roll back the isolated source replacement");
      await expect(second.transaction(async (tx) => {
        await tx.update(projects).set({ mainBranch: "changed-source" }).where(eq(projects.id, projectId));
        await expect(validateExecutionHostReadResult(tx, hostId, request, { status: 200, body: summary }))
          .rejects.toMatchObject({ details: { reason: "source_access_revoked" } });
        throw changedSource;
      })).rejects.toBe(changedSource);
      // IT-RPC-08. A reader may outlive the assignment, but each verified window needs live authority.
      const preview = await readAddressedWorkspaceChangePreview(db, workspace, { mode: "changes", base: commit });
      const paths = await readAddressedWorkspaceRepositoryFiles(db, workspace, commit);
      expect(paths).toContain("window.bin");
      const ranges: Array<{ start: number; end?: number } | undefined> = [];
      registerApplicationLifecycle({
        quiesce() {}, async drain() {},
        outboundExecutionHostTransport(id) {
          expect(id).toBe(hostId);
          return {
            ...owner,
            async getWorkspaceFileMedia(handle, query, signal) {
              const selector = new URLSearchParams({ ...query, generation: String(query.generation) });
              const url = new URL(`/v1/workspaces/${encodeURIComponent(handle)}/media-object?${selector}`, target.host.url);
              const response = await fetch(url, {
                signal, headers: { "X-Maister-Execution-Host-Key": target.hostKey },
              });
              expect(response.status, await response.clone().text()).toBe(200);
              const reference = WorkspaceMediaEvidenceSchema.parse(await response.json());
              await projectEvents(1);
              await projectCanonicalRuntimeObjects({ db: second, runId });
              const [record] = await second.select().from(executionRuntimeObjects)
                .where(eq(executionRuntimeObjects.id, reference.object.objectId));
              expect(record).toMatchObject({ retentionClass: "ephemeral", state: "available" });
              expect(record.expiresAt?.getTime()).toBeGreaterThan(Date.now());
              expect(record.expiresAt?.getTime()).toBeLessThanOrEqual(Date.now() + 300_000);
              return reference;
            },
          };
        },
        async openExecutionHostObject(id, objectId, options) {
          expect(id).toBe(hostId);
          const content = await backend.openRuntimeObjectContent(objectId, options);
          ranges.push(options.range);
          if (ranges.length === 4) {
            await second.update(executionRuntimeObjects)
              .set({ expiresAt: new Date(Date.now() + 30_000) })
              .where(eq(executionRuntimeObjects.id, objectId));
          }
          return content;
        },
      });
      const readMedia = (authorize: () => Promise<void>) => readAddressedWorkspaceFileMedia(db, workspace, {
        base: commit, sourceWitness: preview.sourceWitness, path: "window.bin", side: "worktree",
      }, AbortSignal.timeout(30_000), authorize);
      const first = { start: 0, end: MAX_OBJECT_RESPONSE_BYTES - 1 };
      const secondRange = { start: MAX_OBJECT_RESPONSE_BYTES, end: MAX_OBJECT_RESPONSE_BYTES };
      expect(Buffer.from(await readMedia(async () => {})).equals(windowBytes)).toBe(true);
      expect(ranges).toEqual([first, secondRange]);
      // The first verified range is still private. Withdrawing access must prevent a second request.
      await expect(readMedia(async () => {
        if (ranges.length > 2) throw new MaisterError("UNAUTHORIZED", "Access withdrawn between windows", {
          details: { reason: "source_access_revoked" },
        });
      })).rejects.toMatchObject({ details: { reason: "source_access_revoked" } });
      expect(ranges).toEqual([first, secondRange, first]);
      // Replacing just the expiry must also invalidate an in-flight private preview.
      await expect(readMedia(async () => {}))
        .rejects.toMatchObject({ details: { reason: "source_access_revoked" } });
      expect(ranges).toEqual([first, secondRange, first, first]);
      const readSummary = backend.getWorkspaceChangeSummary;
      registerApplicationLifecycle({
        quiesce() {}, async drain() {},
        outboundExecutionHostTransport(id) {
          expect(id).toBe(hostId);
          return {
            ...owner,
            async getWorkspaceChangeSummary(...args) {
              const result = await readSummary(...args);
              await second.update(workspaces).set({ workspaceGeneration: generation + 1 }).where(eq(workspaces.id, workspace.id));
              return result;
            },
          };
        },
      });
      await expect(readAddressedWorkspaceChangeSummary(db, workspace, { base: commit }, AbortSignal.timeout(10_000)))
        .rejects.toMatchObject({ details: { reason: "source_access_revoked" } });
      await expect(validateExecutionHostReadResult(db, hostId, request, { status: 200, body: summary }))
        .rejects.toMatchObject({ details: { reason: "source_access_revoked" } });
    });
    },
  );
}, 90_000);

async function assertRetainedAdmissionRefused(operation: "sendWorkspaceGitCommand" | "getWorkspaceDiff"): Promise<void> {
  await withSelectedHostCase(
    "rpe_pinned_reentry",
    async ({ database, root }) => {
      vi.stubEnv("AUTH_URL", "https://maister.example.test");
    const fixture = await seedTaskLaunchFixture(database, root);
    const db: Db = database.db;
    const { projectId, flowId } = fixture;
    const flowRevisionId = randomUUID();
    await db.insert(flowRevisions).values({
      id: flowRevisionId, flowRefId: flowId, source: "local", versionLabel: "v2",
      resolvedRevision: "d".repeat(40), manifestDigest: "d".repeat(64),
      manifest: {
          schemaVersion: 1, name: "Pinned workspace policy", compat: { engine_min: "3.17.0" },
          entry: "implement",
          nodes: [{
            id: "implement", type: "ai_coding", action: { prompt: "implement" },
            ...(operation === "sendWorkspaceGitCommand"
              ? { retry_policy: { attempts: 2, on_errors: ["SPAWN"], workspace: "rewind-to-node-checkpoint" } }
              : { pre_finish: { gates: [{ id: "guard", kind: "artifact_required", mode: "blocking", must_touch: ["src/**"] }] } }),
            transitions: { success: "done" },
          }],
        },
      schemaVersion: 1, installedPath: join(root, "rewind"), setupStatus: "not_required",
      packageStatus: "Installed", execTrust: "trusted",
    });
    await withEnrolledSupervisors(database, fixture, async ({ target, second }) => {
      const { hostId } = target.scope;
      const capabilities: string[] = [...executionHostWssOperations, "workspace.git.v1"];
      const offer = await target.offer(db, "wss", capabilities);
      if (!("offerId" in offer.body)) throw new Error("Missing initial offer");
      const current = await target.activate(db, "wss", offer.body.offerId);
      const runId = await seedRun(database.db, { projectId, runKind: "flow", status: "Pending" });
      await db.update(runs).set({ flowId, flowRevisionId }).where(eq(runs.id, runId));
      await db.insert(runSessions).values({
        id: randomUUID(), runId, sessionName: "default", runnerId: fixture.runnerId,
        runnerSnapshot: testRunnerSnapshot(fixture.runnerId, "codex"), capabilityAgent: "codex",
      });
      const demand = await retainedOperationDemand(db, runId);
      const [host] = await db.select().from(executionHosts).where(eq(executionHosts.id, hostId));
      const active = await readActiveDeliveryLease(db, hostId);
      if (!demand || !active) throw new Error("Missing retained demand or active lease");
      expect(await evaluateOperationDemand(db, host, active, demand)).toMatchObject({ reason: null });
      expect(active.effectiveOperations).toContain(operation);
      const initial = await db.transaction((tx) => mintAssignment(tx, { runId, hostId, reason: "launch" }));
      await db.transaction((tx) => releaseAssignmentForRun(tx, runId, "run_terminal"));
      const next = await target.offer(second, "wss", capabilities.filter((method) => method !== operation));
      if (!("offerId" in next.body)) throw new Error("Missing downgrade offer");
      const { offerId } = next.body;
      const { claims } = await db.transaction(async (barrier) => {
        await takeSchedulerLock(barrier);
        const claim = (pool: Db) => {
          const observed = Promise.withResolvers<string | undefined>();
          const result = pool.transaction(async (tx) => {
            observed.resolve((await readActiveDeliveryLease(tx, hostId))?.sessionId);
            await takeSchedulerLock(tx);
            return mintAssignment(tx, { runId, hostId, reason: "resume" });
          });
          void result.catch(observed.reject);
          return { observed: observed.promise, result };
        };
        const racing = [claim(db), claim(second)];
        const claims = Promise.allSettled(racing.map((entry) => entry.result));
        const before = await Promise.all(racing.map((entry) => entry.observed));
        expect(before).toEqual([current.active.sessionId, current.active.sessionId]);
        await target.activate(second, "wss", offerId, current);
        return { claims };
      });
      const outcomes = await claims;
      expect(outcomes).toEqual([0, 1].map(() => expect.objectContaining({
        status: "rejected", reason: expect.objectContaining({
          code: "PRECONDITION", details: expect.objectContaining({ reason: "host_channel_unavailable", operation }),
        }),
      })));
      expect(await getActiveAssignment(db, runId)).toBeNull();
      expect(await listCommandsForRun(second, runId)).toEqual([]);
      const { rows } = await second.execute(sql`
        SELECT a.epoch, s.assignment_id FROM execution_assignments a
        LEFT JOIN execution_host_slot_reservations s ON s.assignment_id = a.id WHERE a.run_id = ${runId}`);
      expect(rows).toEqual([{ epoch: initial.epoch, assignment_id: null }]);
    });
    },
  );
}

it("IT-EDGE-RPC-03 refuses both retained claims when B loses Git during admission",
  () => assertRetainedAdmissionRefused("sendWorkspaceGitCommand"), 90_000);

it("IT-RPC-06 refuses both retained claims when B loses diff during admission",
  () => assertRetainedAdmissionRefused("getWorkspaceDiff"), 90_000);

it("C-13/C-14 isolate transport and retain a slot through partition, restart and drain", async () => {
  await withSelectedHostCase(
    "stage_c_host_pair",
    async ({ database, root, resources }) => {
      resources.defer(() => {
        session.userId = "";
      });
      const db = database.db as unknown as Db;
      const {
        projectId,
        userId: operatorId,
        repo: repository,
        flowId,
        runnerId,
      } = await seedTaskLaunchFixture(database, root);

      session.userId = operatorId;
      const env = {
        MAISTER_WORKSPACE_REPOSITORIES: JSON.stringify({
          [projectId]: repository,
        }),
      };
      const a = await startRealSupervisor({ env, fixtureAdapters: ["codex"] });

      resources.defer(() => a.kill());
      let b = await startRealSupervisor({ env, fixtureAdapters: ["codex"] });

      resources.defer(() => b.kill());
      let partitioned = false;
      const connections = new Set<Socket>();
      const relay = createServer((client) => {
        if (partitioned) {
          client.destroy();

          return;
        }
        const endpoint = new URL(b.url);
        const upstream = createConnection({
          host: endpoint.hostname,
          port: Number(endpoint.port),
        });

        connections.add(client);
        client.on("error", () => upstream.destroy());
        upstream.on("error", () => client.destroy());
        client.on("close", () => {
          upstream.destroy();
          connections.delete(client);
        });
        upstream.on("close", () => client.destroy());
        client.pipe(upstream).pipe(client);
      });

      resources.defer(async () => {
        for (const connection of connections) connection.destroy();
        if (relay.listening)
          await new Promise<void>((resolve, reject) =>
            relay.close((error) => (error ? reject(error) : resolve())),
          );
      });
      resources.defer(closeDb);
      resources.defer(stopRuntimeEventConsumers);
    await new Promise<void>((resolve, reject) => {
      relay.once("error", reject);
      relay.listen(0, "127.0.0.1", resolve);
    });
    const listener = relay.address();
    if (!listener || typeof listener === "string") throw new Error("No test relay port assigned");
    const peerUrl = `http://127.0.0.1:${listener.port}`;
    const [aIdentity, bIdentity] = await Promise.all([identityOf(a.url), identityOf(b.url)]);
    expect(aIdentity.hostKey).not.toBe(bIdentity.hostKey);
    vi.stubEnv("DB_URL", database.databaseUrl);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", a.url);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", aIdentity.hostKey);
    const configurePeer = (draining = false): void => {
      vi.stubEnv("MAISTER_ADDITIONAL_EXECUTION_HOSTS", JSON.stringify([
        { url: peerUrl, hostKey: bIdentity.hostKey, displayName: "Independent B", projectIds: [projectId], maxConcurrentRuns: 1, draining },
      ]));
    };
    configurePeer();
    const probePeer = () => ensureAdditionalExecutionDataPlane(configuredAdditionalExecutionEndpoints()[0], { db, healthTimeoutMs: 1_000 });
    const registered = await ensureLocalExecutionDataPlane({ db });
    if (registered.status !== "registered")
      throw new Error(
        registered.status === "unavailable"
          ? registered.message
          : "A refused registration",
      );
    const [peer] = await db
      .select()
      .from(executionHosts)
      .where(eq(executionHosts.hostKey, bIdentity.hostKey));
    expect(peer).toMatchObject({
      hostKey: bIdentity.hostKey, lastBootId: bIdentity.bootId, readiness: "ready", displayName: "Independent B",
    });
    expect(peer.id).not.toBe(registered.host.id);
    await expect(db.update(executionHosts).set({ readiness: "unknown" })
      .where(eq(executionHosts.id, registered.host.id))).rejects.toMatchObject({
      cause: { code: "P0001", message: expect.stringContaining("registry writer") },
    });

    const placement = await resolveTaskLaunchPlacement(db, {
      id: projectId, defaultExecutionHostId: null, executionHostPreferenceRevision: 0,
    }, peer.id);
    expect(placement?.hostOptions.defaultExecutionHostId).toBe(registered.host.id);
    expect(placement?.selection.effectiveExecutionHostId).toBe(peer.id);
    const policy = parseEffectiveIsolationPolicy({
      version: 1, workspace: "worktree", network: "none",
      destinationIds: [], serviceIds: [], toolIds: [], mcpIds: [], readOnlyRootIds: [], writableRootIds: [],
      limits: { timeoutMs: 3600000, memoryBytes: 1073741824, processes: 128, cpuMillicores: 1000 },
      hardLimits: [],
    });
    const protectedWorkspace = {
      readOnlyCheckout: false as const,
      isolation: { workspace: null, slots: [{
        version: 1 as const, slot: "default", runnerId, required: true,
        policy, policyDigest: isolationPolicyDigest(policy),
        sourceRevisions: { platform: 1, project: null, runner: null, authorityDigest: "a".repeat(64) },
      }] },
    };
    for (const hostPolicy of [{ kind: "pinned", executionHostId: peer.id }, { kind: "anyEligible" }] as const) {
      await expect(selectInteractiveProjectHost(db, projectId, runnerId, hostPolicy, protectedWorkspace))
        .rejects.toMatchObject({ code: "PRECONDITION", details: { reason: "isolation_unavailable" } });
    }
    expect(await db.select({ id: executionAssignments.id }).from(executionAssignments)
      .where(eq(executionAssignments.executionHostId, peer.id))).toEqual([]);
    const commit = await git(repository, "rev-parse", "HEAD");
    const prepare = async (host: ExecutionHost, branch: string) => {
      const runId = await seedRun(database.db, { projectId, runKind: "flow", status: "Pending" });
      const assignment = await db.transaction(async (tx) => {
        const owner = await mintAssignment(tx, { runId, hostId: host.id, reason: "launch" });
        await reserveHostWorkspace(tx, { host, assignment: owner }, {
          projectId, branch, baseBranch: "main", baseCommit: commit,
        }, { mode: "ownWorktree", repositoryId: projectId, commit, inputDigest: "a".repeat(64) }, [{
          path: WORKSPACE_WORKLOAD_FILE,
          bytes: Buffer.from(JSON.stringify([{
            id: "hold-slot",
            workload: "check",
            command: 'printf "%s" "$$" > slot-started; while [ ! -f slot-finish ]; do sleep 0.1; done',
            timeoutMs: 30_000,
          }])),
        }]);
        return owner;
      });
      const [command] = await listCommandsForRun(db, runId);
      await dispatchQueuedWorkspaceCommand(db, { runId, commandId: command.id });
      return { runId, assignment, commandId: command.id };
    };
    const aRun = await prepare(registered.host, "host-a");
    const { runId, assignment, commandId } = await prepare(peer, "host-b");
    // Dispatch only confirms acceptance. Both independent Git preparations
    // must finish before we can expect their first event to be acknowledged.
    await Promise.all([
      { host: registered.host, commandId: aRun.commandId, runId: aRun.runId },
      { host: peer, commandId, runId },
    ].map(async (target) => {
      const transport = transportForExecutionHost(target.host);
      await vi.waitFor(async () => {
        expect(await transport.getWorkspaceCommandReceipt?.(target.commandId)).toMatchObject({
          phase: "completed", commandId: target.commandId, owner: { runId: target.runId },
        });
      }, { timeout: 15_000 });
    }));
    const readStream = async (hostId: string) => (await db.select().from(executionEventStreams)
      .where(eq(executionEventStreams.executionHostId, hostId)))[0];
    await vi.waitFor(async () => {
      expect((await readStream(registered.host.id))?.lastAckConfirmedSequence).toBe(0n);
      expect((await readStream(peer.id))?.lastAckConfirmedSequence).toBe(0n);
    });
    const aStream = await readStream(registered.host.id);
    const bStream = await readStream(peer.id);
    expect(aStream.streamId).not.toBe(bStream.streamId);
    const bTransport = transportForExecutionHost(peer);
    await expect(bTransport.getWorkspaceCommandReceipt?.(aRun.commandId)).resolves.toBeNull();
    await expect(bTransport.acknowledgeRuntimeEvents({
      streamId: aStream.streamId, throughSequence: "0",
    })).rejects.toMatchObject({ code: expect.any(String) });
    await projectExecutionEvents({ db, projector: canonicalLifecycleProjector, runId });
    expect(await getCommand(db, commandId)).toMatchObject({ state: "succeeded" });
    expect(await getCommand(db, aRun.commandId)).toMatchObject({ state: "accepted" });
    await projectExecutionEvents({ db, projector: canonicalLifecycleProjector, runId: aRun.runId });
    expect(await getCommand(db, aRun.commandId)).toMatchObject({ state: "succeeded" });
    const checkoutFor = async (id: string) => (await db.select().from(workspaces).where(eq(workspaces.runId, id)))[0];
    const aCheckout = await checkoutFor(aRun.runId);
    const bCheckout = await checkoutFor(runId);
    expect(aCheckout.executionWorkspaceId).not.toBe(bCheckout.executionWorkspaceId);
    expect(bCheckout).toMatchObject({ executionHostId: peer.id, worktreePath: null });
    const [task] = await db.insert(tasks).values({
      id: randomUUID(), projectId, number: 1, title: "Pinned launch", prompt: "Run the check", flowId, runnerId,
    }).returning();
    const selection = { executionHostId: registered.host.id };
    const accepted = await acceptInteractiveTaskLaunch(db, await interactiveTaskLaunchPrincipal(), {
      ...selection, taskId: task.id, expectedTaskRevision: task.revision,
      expectedSettingsToken: await taskLaunchSettingsToken(db, task.id, selection),
    }, randomUUID());
    expect(await claimTaskLaunchIntent(db, accepted.intentId)).toMatchObject({
      intentId: accepted.intentId, leaseToken: expect.any(String),
    });
    await a.kill();
    expect((await ensureLocalExecutionDataPlane({ db })).status).toBe("unavailable");
    await expect(hostForAssignment(db, assignment)).resolves.toMatchObject({
      id: peer.id, hostKey: bIdentity.hostKey, readiness: "ready",
    });
    const binding = await createExecutionHosts({ db }).executionFor(runId, { assignmentId: assignment.id });
    await expect(binding.client.sessionsForRun()).resolves.toEqual([]);
    await expect(binding.admin.health()).resolves.toMatchObject({ kind: "ready", identity: bIdentity });
    await expect(readAddressedWorkspaceStatus(db, bCheckout)).resolves.toMatchObject({
      workspace: { handle: bCheckout.executionWorkspaceId, observedCommit: commit },
    });
    b = await b.restart();
    for (const connection of connections) connection.destroy();
    const restarted = await identityOf(b.url);
    expect(restarted.hostKey).toBe(bIdentity.hostKey);
    expect(restarted.bootId).not.toBe(bIdentity.bootId);
    await vi.waitFor(async () => {
      expect(await probePeer()).toMatchObject({ status: "registered" });
      await expect(hostForAssignment(db, assignment)).resolves.toMatchObject({
        id: peer.id, lastBootId: restarted.bootId,
      });
    }, { timeout: 10_000 });
    await expect(bTransport.getWorkspaceCommandReceipt?.(commandId)).resolves.toMatchObject({
      phase: "completed", result: { workspace: { handle: bCheckout.executionWorkspaceId } },
    });
    const releaseRun = (id: string) => db.transaction(async (tx) => {
      await tx.update(runs).set({ status: "Done" }).where(eq(runs.id, id));
      await releaseAssignmentForRun(tx, id, "run_terminal");
    });

    const candidates = await Promise.all(["first", "second"].map(async () => {
      const candidate = await seedRun(database.db, { projectId, runKind: "flow", status: "Pending" });
      await db.transaction((tx) => mintAssignment(tx, { runId: candidate, hostId: peer.id, reason: "launch" }));
      return candidate;
    }));
    await vi.waitFor(async () => {
      await advanceAddressedWorkspaceAdmission(db, runId);
      await projectExecutionEvents({ db, projector: canonicalLifecycleProjector, runId });
      expect(await checkoutFor(runId)).toMatchObject({ workspaceMaterializationGeneration: 1 });
    }, { timeout: 10_000 });
    await expect(tryStartRun(runId, { db })).resolves.toMatchObject({ started: true });
    const workload = await reserveWorkspaceWorkload(db, {
      runId, assignmentId: assignment.id, declarationId: "hold-slot",
      operationKey: "capacity-test", workload: "check",
    });
    await dispatchQueuedWorkspaceCommand(db, { runId, commandId: workload.id });
    const state = new DatabaseSync(join(b.stateDir, "state.sqlite"), { readOnly: true });
    const repo = state.prepare("SELECT real_path FROM workspaces WHERE id = ?")
      .get(bCheckout.executionWorkspaceId!) as { real_path: string };
    state.close();
    await vi.waitFor(async () => {
      expect(await readFile(join(repo.real_path, "slot-started"), "utf8")).toMatch(/^\d+$/u);
      expect(await bTransport.getWorkspaceCommandReceipt?.(workload.id)).toMatchObject({ phase: "accepted" });
    });
    await releaseRun(runId);
    await expect(tryStartRun(candidates[0], { db })).resolves.toMatchObject({
      started: false, queueReason: "launch_execution_host_capacity",
    });
    await expect(db.transaction((tx) => mintAssignment(tx, { runId, hostId: peer.id, reason: "launch" })))
      .rejects.toMatchObject({ details: { reason: "execution_host_quiescence_pending" } });
    partitioned = true;
    for (const connection of connections) connection.destroy();
    await expect(probePeer()).resolves.toMatchObject({ status: "unavailable" });
    await expect(tryStartRun(candidates[0], { db })).resolves.toMatchObject({
      started: false, queueReason: "launch_execution_host_unavailable",
    });
    configurePeer(true);
    await writeFile(join(repo.real_path, "slot-finish"), "");
    await vi.waitFor(async () => {
      const state = new DatabaseSync(join(b.stateDir, "state.sqlite"), { readOnly: true });
      try {
        expect(state.prepare("SELECT phase FROM command_receipts WHERE command_id=?").get(workload.id))
          .toMatchObject({ phase: "completed" });
      } finally {
        state.close();
      }
    }, { timeout: 10_000 });
    b = await b.restart();
    expect((await identityOf(b.url)).bootId).not.toBe(restarted.bootId);
    expect(await getCommand(db, workload.id)).toMatchObject({ state: "accepted" });
    await expect(db.transaction((tx) => mintAssignment(tx, { runId, hostId: peer.id, reason: "launch" })))
      .rejects.toMatchObject({ details: { reason: "execution_host_quiescence_pending" } });
    vi.stubEnv("MAISTER_ADDITIONAL_EXECUTION_HOSTS", undefined);
    await expect(db.transaction(async (tx) => {
      await mintAssignment(tx, { runId, hostId: peer.id, reason: "launch" });
      tx.rollback();
    })).rejects.toMatchObject({ details: { reason: "execution_host_quiescence_pending" } });
    configurePeer(true);
    partitioned = false;
    await expect(probePeer()).resolves.toMatchObject({ status: "registered" });
    await vi.waitFor(async () => {
      await projectExecutionEvents({ db, projector: canonicalLifecycleProjector, runId });
      expect(await getCommand(db, workload.id)).toMatchObject({ state: "succeeded", result: { quiescence: "proved" } });
    }, { timeout: 10_000 });
    await expect(tryStartRun(candidates[0], { db })).resolves.toMatchObject({
      started: false, queueReason: "launch_execution_host_draining",
    });
    configurePeer();
    await recordHostPressureRefusal(db, peer.id);
    await expect(tryStartRun(candidates[0], { db })).resolves.toMatchObject({
      started: false, queueReason: "host_pressured",
    });
    const health = await bTransport.platformStatus();
    if (health.kind !== "ready" || !health.health.stream) throw new Error("No B pressure sample");
    await expect(recordHostPressureSample({ db, hostKey: bIdentity.hostKey, stream: health.health.stream }))
      .resolves.toMatchObject({ transition: "cleared", hostId: peer.id });
    const decisions = await Promise.all(candidates.map((candidate) => tryStartRun(candidate, { db })));
    expect(decisions.filter(({ started }) => started)).toHaveLength(1);
    expect(decisions.find(({ started }) => !started)).toMatchObject({
      queueReason: "launch_execution_host_capacity",
    });
    const occupied = candidates[decisions.findIndex(({ started }) => started)];
    const queued = candidates[decisions.findIndex(({ started }) => !started)];
    await releaseRun(occupied);
    await db.update(runs).set({ status: "Running" }).where(eq(runs.id, aRun.runId));
    const next = await seedRun(database.db, { projectId, runKind: "flow", status: "Pending" });
    await db.transaction((tx) => mintAssignment(tx, { runId: next, hostId: peer.id, reason: "launch" }));
    await db.update(runs).set({ startedAt: new Date(0) }).where(eq(runs.id, queued));
    const dispatch = vi.fn(async () => {});
    await expect(promoteNextPending({ db, runFlow: dispatch })).resolves.toMatchObject({ promotedRunId: queued });
    expect(dispatch).toHaveBeenCalledWith(queued);

    const { runId: doomed, assignment: lostOwner } = aRun;
    const loss = {
      hostKey: aIdentity.hostKey, observedBootId: aIdentity.bootId, operatorId,
      isolationEvidenceRef: "fixture/supervisor-a-stopped",
    };
    await expect(declareExecutionHostLoss(db, { ...loss, operatorId: randomUUID() })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(declareExecutionHostLoss(db, { ...loss, observedBootId: randomUUID() })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(declareExecutionHostLoss(db, loss)).resolves.toMatchObject({
      executionHostId: registered.host.id, abandonedRuns: [doomed], heldIntents: [accepted.intentId], replayed: false,
    });
    const [held] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, accepted.intentId));
    expect(held).toMatchObject({
      state: "held", reason: "execution_host_permanently_lost", dueAt: null, leaseToken: null, leaseExpiresAt: null,
      effectiveExecutionHostId: registered.host.id, runId: null,
    });
    await expect(declareExecutionHostLoss(db, loss)).resolves.toMatchObject({ replayed: true });
    expect((await db.select({ status: runs.status }).from(runs).where(eq(runs.id, doomed)))[0].status).toBe("Abandoned");
    expect((await db.select({ status: runs.status }).from(runs).where(eq(runs.id, queued)))[0].status).toBe("Running");
    expect(await getActiveAssignment(db, doomed)).toMatchObject({ id: lostOwner.id, state: "active" });
    expect(await checkoutFor(doomed)).toEqual(aCheckout);
    await releaseStaleAssignments({ db, graceMs: 0 });
    expect(await getActiveAssignment(db, doomed)).toMatchObject({ id: lostOwner.id, state: "active" });
    await expect(hostForAssignment(db, lostOwner)).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });
    await expect(db.transaction(async (tx) => {
      await declareExecutionHostRegistryWriter(tx);
      await tx.update(executionHosts).set({ retiredAt: null }).where(eq(executionHosts.id, registered.host.id));
    })).rejects.toMatchObject({ cause: { code: "23514" } });

    await releaseRun(queued);
    const retirement = await prepare(peer, "peer-retirement");
    await vi.waitFor(async () => {
      await projectExecutionEvents({ db, projector: canonicalLifecycleProjector, runId: retirement.runId });
      await advanceAddressedWorkspaceAdmission(db, retirement.runId);
      expect(await checkoutFor(retirement.runId)).toMatchObject({ workspaceMaterializationGeneration: 1 });
    }, { timeout: 10_000 });
    await expect(tryStartRun(retirement.runId, { db })).resolves.toMatchObject({ started: true });
    const client = await createExecutionHosts({ db }).forAssignment({ id: retirement.assignment.id });
    const opened = await client.createSession({ stepId: "peer-retirement", executor: { agent: "codex", model: "mock" } });
    await client.deleteSession(opened.hostSessionId);
    const teardown = (await listCommandsForRun(db, retirement.runId)).find(({ kind }) => kind === "session.delete");
    if (!teardown) throw new Error("Missing peer session teardown command");
    await releaseRun(retirement.runId);
    await db.update(executionCommands)
      .set({ completedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1_000) })
      .where(eq(executionCommands.id, teardown.id));
    await retireEligibleCommands({ db });
    expect(await getCommand(db, teardown.id)).toMatchObject({ retiredAt: expect.any(Date) });

    await stopRuntimeEventConsumers();
    vi.stubEnv("MAISTER_ADDITIONAL_EXECUTION_HOSTS", undefined);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", peerUrl);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", bIdentity.hostKey);
    await expect(ensureLocalExecutionDataPlane({ db })).resolves.toMatchObject({
      status: "registered", host: { id: peer.id, transport: { kind: "local_direct" } },
    });
    await expect(readAddressedWorkspaceStatus(db, bCheckout)).resolves.toMatchObject({
      workspace: { handle: bCheckout.executionWorkspaceId },
    });
    },
  );
}, 120_000);

it("IT-ISO-10 protects a project setup receipt before any Run and reopens a lost response", async () => {
  await withSelectedHostCase("protected_project_setup", async ({ database, root, resources }) => {
    const db: Db = database.db;

    retainApplicationLifecycle(resources);
    vi.stubEnv("AUTH_URL", "https://maister.example.test");
    vi.stubEnv("DB_URL", database.databaseUrl);
    resources.defer(closeDb);
    await declareCurrentTestDatabaseWriter(database);
    const fixture = await seedTaskLaunchFixture(database, root, "true", "https://example.test/remote/git.git");
    await withEnrolledSupervisors(database, fixture, async ({ target, second }) => {
      const { hostId } = target.scope;
      const { projectId, userId } = fixture;
      await retainFixtureIsolationEvidence(db, target, "wss", true);
      const lease = await readActiveDeliveryLease(db, hostId);
      const [project] = await db.select().from(projects).where(eq(projects.id, projectId));
      if (!lease || !project) throw new Error("Missing selected project owner");
      const grantRevision = await acknowledgeFixtureBinding(db, second, lease, project, hostId, userId);
      await db.update(projects).set({ defaultExecutionHostId: hostId }).where(eq(projects.id, projectId));

      vi.stubEnv("HOME", root);
      const source = join(root, "guarded-bundle");
      await mkdir(join(source, "bundle"), { recursive: true });
      await writeFile(join(source, "maister-package.yaml"),
        "schemaVersion: 1\nname: guarded-setup\ncapabilities:\n  - {id: guarded-member, path: bundle}\n");
      await writeFile(join(source, "bundle", "instructions.md"), "Prepared independently of a Run");
      await writeFile(join(source, "bundle", "setup.sh"), "printf installed > installed.txt\n");
      const pkg = await installPackageRevision({ source, version: "local", trustStatus: "trusted_by_policy", db });
      const attachment = await attachPackage({ db, projectId, projectSlug: project.slug, packageInstallId: pkg.id });
      if (!attachment) throw new Error("Expected effective guarded setup package");
      const [member] = await db.select().from(capabilityImports).where(eq(capabilityImports.projectId, projectId));
      const reserve = () => reserveProtectedDependencySetup(db, projectId, hostId, member.id, userId);
      await expect(reserve()).rejects.toMatchObject({ details: { reason: "isolation_unavailable" } });
      expect(await db.select().from(projectHostOperations)).toEqual([]);
      await db.update(platformRuntimeSettings).set({ isolationAdmissionState: "active" })
        .where(eq(platformRuntimeSettings.id, "singleton"));
      await db.update(projects).set({ isolationPolicy: { required: true, network: "none" }, isolationRevision: 1n })
        .where(eq(projects.id, projectId));

      // Capture a valid reservation, then seed its original enqueue timestamps in the past.
      // The savepoint keeps the normal trust/setup lifecycle below independent of this expiry.
      const rollbackExpiry = new Error("Discard the expiry scenario");
      const captureQueue = new Error("Capture the initial queue");
      await expect(db.transaction(async (tx) => {
        let reserved: typeof projectHostOperations.$inferSelect | undefined;
        let proof: typeof executionIsolationBindings.$inferSelect | undefined;
        let material: typeof projectDependencySetupReceipts.$inferSelect | undefined;
        await expect(tx.transaction(async (capture) => {
          const id = await reserveProtectedDependencySetup(capture, projectId, hostId, member.id, userId);
          [reserved] = await capture.select().from(projectHostOperations).where(eq(projectHostOperations.id, id));
          [proof] = await capture.select().from(executionIsolationBindings).where(eq(executionIsolationBindings.operationId, id));
          [material] = await capture.select().from(projectDependencySetupReceipts).where(eq(projectDependencySetupReceipts.hostOperationId, id));
          throw captureQueue;
        })).rejects.toBe(captureQueue);
        if (!reserved || !proof || !material || !proof.isolationIntent)
          throw new Error("Missing dormant setup fixture");
        const deadline = new Date(Date.now() - 1000);
        const isolationIntent = { ...proof.isolationIntent, expiresAt: deadline.toISOString() };
        const payload = {
          ...readProjectSetupRequest(reserved.requestPayload),
          deadline: deadline.toISOString(),
          isolationIntent,
        };
        const requestDigest = setupOperationDigest(payload);
        await tx.insert(projectHostOperations).values({
          ...reserved, requestDigest, requestPayload: { ...payload, requestDigest },
          deadlineAt: deadline, createdAt: new Date(deadline.getTime() - 120_000),
          nextAttemptAt: new Date(deadline.getTime() - 120_000),
        });
        await tx.insert(executionIsolationBindings).values({
          ...proof, isolationIntent, requestDigest, retryDeadlineAt: deadline,
        });
        await tx.insert(projectDependencySetupReceipts).values(material);

        await recoverProjectOperations(tx);
        const [expired] = await tx.select().from(executionIsolationBindings)
          .where(eq(executionIsolationBindings.operationId, reserved.id));
        expect(expired).toMatchObject({ state: "retired", retirementKind: "no_start", executionId: null });
        const replacement = await reserveProtectedDependencySetup(tx, projectId, hostId, member.id, userId);
        expect(replacement).not.toBe(reserved.id);
        for (let attempt = 0; attempt < 3; attempt++) {
          expect(await claimProjectOperation(tx, replacement)).toMatchObject({ operation: "runProjectSetup" });
          // The worker only returns to queued from a failed pre-dispatch check.
          await tx.update(projectHostOperations).set({
            state: "queued", claimToken: null, leaseExpiresAt: null, nextAttemptAt: new Date(0),
          }).where(eq(projectHostOperations.id, replacement));
        }
        expect(await claimProjectOperation(tx, replacement)).toBeNull();
        const [exhausted] = await tx.select().from(executionIsolationBindings)
          .where(eq(executionIsolationBindings.operationId, replacement));
        expect(exhausted).toMatchObject({ state: "retired", retirementKind: "no_start", executionId: null });
        throw rollbackExpiry;
      })).rejects.toBe(rollbackExpiry);

      await expect(reserveProtectedDependencySetup(db, projectId, hostId, member.id, randomUUID()))
        .rejects.toMatchObject({ details: { reason: "authority_revoked" } });
      expect(await db.select().from(projectHostOperations)).toEqual([]);

      const confirm = (connection: Db = db) => confirmCapabilityTrust({
        db: connection, projectId, actorUserId: userId, capabilityRefId: member.capabilityRefId,
      });
      await expect(confirm()).rejects.toMatchObject({ details: { reason: "setup_host_pending", trustAccepted: true } });
      const [queued] = await db.select().from(projectHostOperations);
      expect(queued).toMatchObject({
        purpose: "dependency_setup", projectId, actorUserId: userId, state: "queued",
      });
      const operationId = queued.id;
      expect(await reserve()).toBe(operationId);
      const [dependencyAttempt] = await db.select().from(projectDependencyAttempts).where(
        sql`${projectDependencyAttempts.checkpoint}->>'hostSetupOperationId' = ${operationId}`,
      );
      expect(dependencyAttempt).toMatchObject({ status: "pending" });
      const updatedAt = async (connection = db) => (await connection.select({ stamp: capabilityImports.updatedAt })
        .from(capabilityImports).where(eq(capabilityImports.id, member.id)))[0].stamp;
      const trustRevision = await updatedAt();
      await expect(confirm()).rejects.toMatchObject({ details: { reason: "setup_host_pending" } });
      expect(await updatedAt()).toEqual(trustRevision);
      expect(await reserve()).toBe(operationId);
      const owner = async () => (await db.select().from(projectHostOperations).where(eq(projectHostOperations.id, operationId)))[0];
      const scope = async () => (await db.select().from(executionIsolationBindings).where(eq(executionIsolationBindings.operationId, operationId)))[0];
      const rollbackNegative = new Error("Discard the negative settlement scenario");
      await expect(db.transaction(async (tx) => {
        const initial = await claimProjectOperation(tx, operationId);
        if (!initial || initial.operation !== "runProjectSetup") throw new Error("Expected setup writer");
        const initialControl = await projectWorkloadControl(tx, lease, initial);
        if (initialControl.operation !== "runProjectSetup") throw new Error("Expected setup claim");
        const [frozen] = initialControl.arguments;
        if (!frozen.isolationIntent) throw new Error("Expected setup intent");

        // Let a possibly sent request lose its Web claim. It must switch to readback.
        await tx.update(projectHostOperations).set({ leaseExpiresAt: new Date(0), nextAttemptAt: new Date(0) })
          .where(eq(projectHostOperations.id, operationId));
        const lookup = await claimProjectOperation(tx, operationId);
        if (!lookup || lookup.operation !== "getProjectOperationReceipt") throw new Error("Expected original-store lookup");
        const settle = { ...lookup, operation: "settleProjectOperation" } as const;
        const settlement = await projectWorkloadControl(tx, lease, settle);
        expect(settlement).toMatchObject({ operation: "settleProjectOperation", arguments: [{ setupRequest: frozen }] });
        const bare = {
          ...projectLookup(frozen),
          phase: "rejected",
          error: { status: 503, code: "EXECUTOR_UNAVAILABLE", reason: "source_unavailable" },
        };
        await expect(recordProjectReply(tx, settle, { status: 200, body: bare }))
          .rejects.toMatchObject({ details: { reason: "isolation_unavailable" } });
        const { owner, target: setupTarget, policyDigest } = frozen.isolationIntent;
        const rollbackAttempted = new Error("Discard the attempted-setup failure");
        await expect(tx.transaction(async (attempted) => {
          await recordProjectReply(attempted, settle, {
            status: 200,
            body: {
              ...bare,
              isolationRetirement: {
                version: 1, owner, target: setupTarget, policyDigest,
                reason: "scope_empty", executionId: randomUUID(),
                observedAt: new Date().toISOString(), evidenceDigest: "6".repeat(64),
              },
            },
          });
          // A changed authority creates a different material key, but the same
          // install generation must never run again after a possible effect.
          await attempted.update(capabilityImports).set({ updatedAt: new Date() })
            .where(eq(capabilityImports.id, member.id));
          await expect(reserveProtectedDependencySetup(attempted, projectId, hostId, member.id, userId))
            .rejects.toMatchObject({ details: { reason: "isolation_unavailable" } });
          throw rollbackAttempted;
        })).rejects.toBe(rollbackAttempted);

        await recordProjectReply(tx, settle, {
          status: 200,
          body: {
            ...bare,
            isolationRetirement: {
              version: 1, owner, target: setupTarget, policyDigest, reason: "no_start",
              observedAt: new Date().toISOString(), evidenceDigest: "5".repeat(64),
            },
          },
        });
        const [closed] = await tx.select().from(executionIsolationBindings)
          .where(eq(executionIsolationBindings.operationId, operationId));
        expect(closed).toMatchObject({ state: "retired", retirementKind: "no_start", executionId: null });

        await tx.update(projectDependencyAttempts).set({ dueAt: new Date(0) })
          .where(eq(projectDependencyAttempts.id, dependencyAttempt.id));
        await serviceDependency(tx, AbortSignal.timeout(5_000), dependencyAttempt.id);
        const [failed] = await tx.select().from(projectDependencyAttempts)
          .where(eq(projectDependencyAttempts.id, dependencyAttempt.id));
        expect(failed).toMatchObject({ status: "failed" });
        await tx.update(projects).set({
          isolationRevision: sql`${projects.isolationRevision} + 1`,
        }).where(eq(projects.id, projectId));
        const retry = await resubmitDependency(tx, {
          projectId, declarationId: failed.declarationId, actorUserId: userId,
        }, {
          expectedGeneration: failed.generation, expectedAttempt: failed.attemptNo,
        });
        expect(retry).toMatchObject({ attempt: failed.attemptNo + 1 });
        const [next] = await tx.select().from(projectDependencyAttempts)
          .where(eq(projectDependencyAttempts.retryOfAttemptId, failed.id));
        await serviceDependency(tx, AbortSignal.timeout(5_000), next.id);
        const [pending] = await tx.select().from(projectDependencyAttempts)
          .where(eq(projectDependencyAttempts.id, next.id));
        expect(pending).toMatchObject({
          status: "pending", checkpoint: {
            hostSetupOperationId: expect.any(String), hostSetupAttemptId: next.id,
          },
        });
        expect(pending.checkpoint.hostSetupOperationId).not.toBe(operationId);
        const [replacement] = await tx.select().from(projectHostOperations).where(
          eq(projectHostOperations.id, pending.checkpoint.hostSetupOperationId!),
        );
        expect(replacement.isolationDecision?.sourceRevisions.project?.revision).toBe(2);
        throw rollbackNegative;
      })).rejects.toBe(rollbackNegative);

      const write = await claimProjectOperation(db, operationId);
      if (!write || write.operation !== "runProjectSetup") throw new Error("Expected setup delivery");
      const rollback = new Error("Restore the fixture authority after checking refusal");
      await expect(db.transaction(async (tx) => {
        await tx.update(users).set({ accountStatus: "disabled" }).where(eq(users.id, userId));
        await expect(projectWorkloadControl(tx, lease, write))
          .rejects.toMatchObject({ details: { reason: "authority_revoked" } });
        throw rollback;
      })).rejects.toBe(rollback);
      await expect(db.transaction(async (tx) => {
        const authority = { projectId, actorId: userId };
        const { etag } = await getProjectBindingSettings(tx, authority);
        await changeProjectBinding(tx, authority, etag, {
          kind: "removeBinding", hostId, grantRevision,
        });
        await expect(projectWorkloadControl(tx, lease, write))
          .rejects.toMatchObject({ details: { reason: "project_binding_required" } });
        throw rollback;
      })).rejects.toBe(rollback);
      await expect(db.transaction(async (tx) => {
        await tx.update(capabilityImports).set({ trustStatus: "untrusted", updatedAt: new Date() })
          .where(eq(capabilityImports.id, member.id));
        await expect(confirm(tx)).rejects.toMatchObject({ details: { reason: "setup_host_pending" } });
        expect(await updatedAt(tx)).not.toEqual(trustRevision);
        await expect(projectWorkloadControl(tx, lease, write))
          .rejects.toMatchObject({ details: { reason: "isolation_unavailable" } });
        throw rollback;
      })).rejects.toBe(rollback);
      const control = await projectWorkloadControl(db, lease, write);
      if (control.operation !== "runProjectSetup") throw new Error("Expected setup payload");
      const [command] = control.arguments;
      const intent = command.isolationIntent;
      if (!intent) throw new Error("Expected protected project setup");
      expect(intent.owner).toEqual({ kind: "project_setup", operationId, scope: { kind: "project", projectId } });
      expect(await scope()).toMatchObject({ ownerKind: "project_setup", state: "pending", requestDigest: command.requestDigest });
      expect(await db.select().from(runs)).toEqual([]);

      const lookup = async () => {
        await db.update(projectHostOperations).set({
          leaseExpiresAt: sql`CASE WHEN ${projectHostOperations.claimToken} IS NULL THEN NULL ELSE to_timestamp(0) END`,
          nextAttemptAt: new Date(0),
        }).where(eq(projectHostOperations.id, operationId));
        const claim = await claimProjectOperation(second, operationId);
        if (!claim || claim.operation !== "getProjectOperationReceipt") throw new Error("Expected receipt lookup");
        return claim;
      };
      const missing = await lookup();
      await recordProjectReply(second, missing, {
        status: 200, body: { ...projectLookup(command), phase: "indeterminate" },
      });
      expect(await scope()).toMatchObject({ state: "held", holdReason: "scope_unverified" });
      expect(await owner()).toMatchObject({ attempts: 1, state: "reconciliation_required" });
      expect(await reserve()).toBe(operationId);

      const executionId = randomUUID();
      const applied = parseIsolationApplied({
        version: 1, owner: intent.owner, target: intent.target, policyDigest: intent.policyDigest,
        authorityDigest: intent.authorityDigest, executionId, class: "isolated",
        driver: "darwin_seatbelt", appliedAt: new Date().toISOString(),
      });
      const retirement = parseIsolationRetirement({
        version: 1, owner: intent.owner, target: intent.target, policyDigest: intent.policyDigest,
        reason: "scope_empty", executionId, evidenceDigest: "d".repeat(64), observedAt: new Date().toISOString(),
      });
      const result = { objectId: operationId, byteLength: 0, sha256: createHash("sha256").digest("hex") };
      const proofRead = await lookup();
      await expect(recordProjectReply(second, proofRead, {
        status: 200, body: { ...projectLookup(command), phase: "completed", result },
      })).rejects.toMatchObject({ details: { reason: "isolation_unavailable" } });
      expect(await owner()).toMatchObject({ appliedAt: null, attempts: 1 });
      await recordProjectReply(second, proofRead, {
        status: 200,
        body: { ...projectLookup(command), phase: "completed", result, isolationApplied: applied, isolationRetirement: retirement },
      });
      const finalize = await claimProjectOperation(db, operationId);
      if (!finalize) throw new Error("Expected protected setup application");
      expect(await applyStoredResult(db, finalize)).toBe(true);
      expect(await owner()).toMatchObject({ state: "succeeded", attempts: 1 });
      expect(await reserve()).toBe(operationId);
      const retire = await claimProjectOperation(db, operationId);
      if (!retire || retire.operation !== "retireProjectOperation") throw new Error("Expected scoped retirement");
      await recordProjectReply(second, retire, {
        status: 200, body: { ...projectLookup(command), phase: "retired", isolationRetirement: retirement },
      });
      expect(await scope()).toMatchObject({
        state: "retired", isolationIntent: null, compactedAt: expect.any(Date), executionId,
        physicalRetiredAt: new Date(retirement.observedAt),
      });
      // R2-03: same-material reservation replay stays idempotent after compaction.
      expect(await reserve()).toBe(operationId);
      await db.update(projectDependencyAttempts).set({ dueAt: new Date(0) })
        .where(eq(projectDependencyAttempts.id, dependencyAttempt.id));
      await serviceDependency(db, AbortSignal.timeout(5_000), dependencyAttempt.id);
      const [settled] = await db.select().from(projectDependencyAttempts)
        .where(eq(projectDependencyAttempts.id, dependencyAttempt.id));
      expect(settled).toMatchObject({ status: "succeeded" });
      await expect(confirm()).resolves.toMatchObject({ trustStatus: "trusted" });
      expect(await db.select({ id: projectHostOperations.id }).from(projectHostOperations))
        .toEqual([{ id: operationId }]);
      expect(await db.select().from(runs)).toEqual([]);
    });
  });
}, 90_000);
