import type { Db } from "@/lib/execution-host/db";

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import {
  flowRevisions,
  nodeAttempts,
  platformAcpRunners,
  platformRuntimeSettings,
  runPublications,
  runWaits,
  runs,
  executionCommands,
  executionHostEnrollments,
  executionHostProjectGrants,
  executionHostDelivery,
  executionHostSlotReservations,
  executionHosts,
  projects,
  users,
  workspaces,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import {
  compileOperationDemand,
  evaluateOperationDemand,
} from "@/lib/execution-host/operation-demand";
import * as transports from "@/lib/execution-host/default-transport";
import { workloadTokens } from "../../../../runtime/execution-host-profile";
import { projectObservation } from "../../../../runtime/project-checks";
import { projectChecksControl } from "@/lib/execution-host/project-checks";
import { requireWorkspaceReadOwner } from "@/lib/execution-host/workspace-read-authority";
import { seedReadyProjectSupervisor } from "@/test-support/retained-outbound-host";
import { mintAssignment } from "@/lib/execution-host/assignments";
import { reserveHostWorkspace } from "@/lib/execution-host/workspace-preparation";
import { getProjectDirectory } from "@/lib/queries/project-directory";
import { getRunDetail } from "@/lib/queries/run";
import { recordAutonomousReversal } from "@/lib/auto-promotion/reversals";
import { operationalWorkspace } from "@/lib/agents/operational-context";
import { loadWorkspaceSpecInput } from "@/lib/execution-host/adoption";
import { runWorkspaceGcSweep } from "@/lib/gc/workspace-gc";
import { resolveContextMounts } from "@/lib/context-mounts/service";
import { defaultCaptureGitSource } from "@/lib/evaluations/evidence/capture";
import { AGENT_MATERIALIZATION_ROOT_RELATIVE } from "@/lib/agents/materialization-manifest";
import { runContextMountGcSweep } from "@/lib/gc/context-mount-gc";
import { runEphemeralAgentGcSweep } from "@/lib/gc/ephemeral-agent-gc";
import {
  discoverAgentMaterializationCandidateRoots,
  runAgentMaterializationCleanupSweep,
} from "@/lib/gc/agent-materialization-gc";
import { runPlainAgentDirectoryGcSweep } from "@/lib/gc/plain-agent-directory-gc";
import { getProjectObservatory } from "@/lib/queries/observatory";
import { recoverOrphanSharedTrees } from "@/lib/reconcile";
import { runPrStateScanJob } from "@/lib/scheduler/handlers/pr-state-scan";
import { runRepoDeliveryScanJob } from "@/lib/scheduler/handlers/repo-delivery-scan";
import {
  seedProjectRow,
  seedRun,
  seedWorkspace,
} from "@/test-support/execution-host-seed";
import {
  closeTestPool,
  createTestPool,
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const execFileAsync = promisify(execFile);
let database: StartedPostgresTestDb;

const session = vi.hoisted(() => ({ id: "" }));
vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: session.id } }) }));
vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "remote_project_source",
  });
  await declareCurrentTestDatabaseWriter(database);
}, 180_000);

afterAll(async () => {
  await database?.stop();
});

const locator = "https://example.org/org/worker.git";
const digest = (url: string) => createHash("sha256").update(url).digest("hex");

function remoteProject() {
  const id = randomUUID();

  return {
    id,
    slug: "repo-" + id,
    name: "Remote",
    taskKey: "P" + id.slice(0, 6).toUpperCase(),
    sourceKind: "remote",
    repoUrl: locator,
    sourceLocatorDigest: digest(locator),
    repoPath: null,
  } satisfies typeof projects.$inferInsert;
}

it("IT-RPW-09 admits both draft kinds on a one-slot remote host while the parent still owns the slot", async () => {
  const { db } = database;
  const project = remoteProject();
  const adminId = randomUUID(),
    runnerId = "draft-" + randomUUID();
  await db.insert(projects).values(project);
  await db
    .insert(users)
    .values({ id: adminId, email: adminId + "@maister.local", role: "admin" });
  await db
    .insert(platformAcpRunners)
    .values(testPlatformRunnerRow(runnerId, "codex"));
  const { hostId } = await seedReadyProjectSupervisor(db, {
    projectId: project.id,
    adminId,
    runnerId,
    slots: 1,
    tokens: workloadTokens,
  });
  const [host] = await db
    .select()
    .from(executionHosts)
    .where(eq(executionHosts.id, hostId));
  const parent = await seedRun(db, {
    projectId: project.id,
    runKind: "flow",
    status: "Running",
  });
  const parentAssignment = await db.transaction((tx) =>
    mintAssignment(tx, { runId: parent, hostId, reason: "launch" }),
  );
  await db.insert(executionHostSlotReservations).values({
    assignmentId: parentAssignment.id,
    reservedAt: new Date(),
  });
  const { reservedHostOccupancy } = await import("../host-capacity-evidence");
  const {
    rows: [{ occupied }],
  } = await db.execute<{ occupied: string }>(
    sql`SELECT ${reservedHostOccupancy(hostId)}::text AS occupied`,
  );
  expect(Number(occupied)).toBe(1);
  const { assertChildPlacement } = await import("../project-placement");
  const placement = {
    projectId: project.id,
    runnerIds: [runnerId],
    readOnlyCheckout: true,
  };
  const lease = await readActiveDeliveryLease(db, hostId);
  if (!lease) throw new Error("Expected a live participant lease");
  await assertChildPlacement(db, host, placement);
  const { PROTECTED_WORKSPACE_INPUTS } =
    await import("../../../../runtime/execution-host-control");
  const degradedOps = lease.effectiveOperations.filter(
    (op) => op !== PROTECTED_WORKSPACE_INPUTS,
  );
  expect(
    await evaluateOperationDemand(
      db,
      host,
      { ...lease, effectiveOperations: degradedOps },
      placement,
    ),
  ).toMatchObject({ missing: PROTECTED_WORKSPACE_INPUTS });
  await db.execute(
    sql`UPDATE execution_host_delivery SET effective_operations = ${JSON.stringify(degradedOps)}::jsonb WHERE host_id = ${hostId} AND closed_at IS NULL`,
  );
  try {
    await expect(assertChildPlacement(db, host, placement)).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "host_transport_operations_unavailable" },
    });
  } finally {
    await db.execute(
      sql`UPDATE execution_host_delivery SET effective_operations = ${JSON.stringify(lease.effectiveOperations)}::jsonb WHERE host_id = ${hostId} AND closed_at IS NULL`,
    );
  }
  await assertChildPlacement(db, host, {
    ...placement,
    agentId: "consensus-fixture:writer",
  });
});

async function seedOccupiedRemoteWorkspace() {
  const { db } = database;
  const project = remoteProject();
  const adminId = randomUUID(),
    runnerId = "draft-" + randomUUID();
  await db.insert(projects).values(project);
  await db
    .insert(users)
    .values({ id: adminId, email: adminId + "@maister.local", role: "admin" });
  await db
    .insert(platformAcpRunners)
    .values(testPlatformRunnerRow(runnerId, "codex"));
  const { hostId } = await seedReadyProjectSupervisor(db, {
    projectId: project.id,
    adminId,
    runnerId,
    slots: 1,
    tokens: workloadTokens,
  });
  const parent = await seedRun(db, {
    projectId: project.id,
    runKind: "flow",
    status: "Running",
  });
  const assignment = await db.transaction((tx) =>
    mintAssignment(tx, { runId: parent, hostId, reason: "launch" }),
  );
  await db.insert(executionHostSlotReservations).values({
    assignmentId: assignment.id,
    reservedAt: new Date(),
  });
  const handle = "ws_" + randomUUID().replaceAll("-", "");
  await db.insert(workspaces).values({
    id: randomUUID(),
    projectId: project.id,
    runId: parent,
    branch: "review",
    baseCommit: "b".repeat(40),
    ownershipKind: "host_owned",
    executionHostId: hostId,
    preparationAssignmentId: assignment.id,
    executionWorkspaceId: handle,
    workspaceGeneration: 1,
    workspaceMaterializationGeneration: 2,
    workspaceInputDigest: digest(parent),
  });
  return { db, hostId, parent, handle, project, runnerId, adminId };
}

it("distinguishes a retained diff awaiting a new lease acknowledgement from revoked access", async ({ onTestFinished }) => {
  const { db, hostId, handle, parent, adminId } = await seedOccupiedRemoteWorkspace();
  const { GET } = await import("@/app/api/runs/[runId]/diff/route");
  await db.update(users).set({ accountStatus: "active", mustChangePassword: false }).where(eq(users.id, adminId));
  session.id = adminId;
  const send = vi.fn(async (): Promise<never> => {
    throw new Error("An unacknowledged or revoked grant must not reach the supervisor");
  });
  const transport = vi.spyOn(transports, "transportForExecutionHost").mockImplementation(host => {
    expect(host.id).toBe(hostId);
    return { ...transports.defaultTransport(), getWorkspaceDiff: send };
  });
  onTestFinished(() => {
    session.id = "";
    transport.mockRestore();
  });
  const diff = () => GET(new Request(`https://example.test/api/runs/${parent}/diff?scope=run&raw=1`), {
    params: Promise.resolve({ runId: parent }),
  });
  const read = () => requireWorkspaceReadOwner(db, hostId, {
    operation: "getWorkspaceDiff", arguments: [handle, { generation: 1 }],
  });
  await expect(read()).resolves.toMatchObject({ grant: "1" });
  await db.update(executionHostDelivery).set({ generation: 2n })
    .where(eq(executionHostDelivery.hostId, hostId));
  await expect(read()).rejects.toMatchObject({
    code: "EXECUTOR_UNAVAILABLE", details: { reason: "project_binding_pending" },
  });
  const waiting = await diff();
  expect(waiting.status).toBe(503);
  expect(await waiting.json()).toEqual({
    code: "EXECUTOR_UNAVAILABLE", message: expect.any(String), details: { reason: "project_binding_pending" },
  });
  expect(waiting.headers.get("Retry-After")).toBe("2");
  expect(waiting.headers.get("cache-control")).toContain("no-store");
  await db.update(executionHostProjectGrants).set({ bindingAckGeneration: 2n })
    .where(eq(executionHostProjectGrants.hostId, hostId));
  await expect(read()).resolves.toMatchObject({ grant: "1" });
  await db.update(executionHostProjectGrants).set({ revokedAt: new Date() })
    .where(eq(executionHostProjectGrants.hostId, hostId));
  await expect(read()).rejects.toMatchObject({
    code: "UNAUTHORIZED", details: { reason: "project_binding_required" },
  });
  const denied = await diff();
  expect(denied.status).toBe(403);
  expect(denied.headers.has("Retry-After")).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

it("IT-RPW-11 IT-EDGE-RPW-07 queues a shared delivery child on the occupied parent supervisor", async () => {
  const { db, hostId, parent, handle, project, runnerId } = await seedOccupiedRemoteWorkspace();
  const root = await mkdtemp(join(tmpdir(), "delivery-child-"));
  const selected = vi
    .spyOn(transports, "transportForExecutionHost")
    .mockImplementation((host) => {
      expect(host.id).toBe(hostId);
      return new Proxy({} as ReturnType<typeof transports.defaultTransport>, {
        get(_target, prop) {
          return () => {
            throw new Error(
              `Unexpected direct transport call in IT-RPW-11: ${String(prop)}`,
            );
          };
        },
      });
    });
  const [previousRuntimeSettings] = await db
    .select()
    .from(platformRuntimeSettings)
    .where(eq(platformRuntimeSettings.id, "singleton"));
  try {
    const { installConsensusWriter } =
      await import("@/test-support/consensus-draft");
    const { launchAgentRun } = await import("@/lib/agents/launch");
    await installConsensusWriter(database, root, {
      projectId: project.id,
      runnerId,
    });
    await db
      .insert(platformRuntimeSettings)
      .values({ id: "singleton", defaultRunnerId: runnerId })
      .onConflictDoUpdate({
        target: platformRuntimeSettings.id,
        set: { defaultRunnerId: runnerId },
      });
    await db.update(platformAcpRunners)
      .set({ readinessStatus: "NotReady" })
      .where(eq(platformAcpRunners.id, runnerId));
    const { resolveAgentLaunchRuntime } = await import("@/lib/agents/launch");
    const runtime = await resolveAgentLaunchRuntime({
      db,
      projectId: project.id,
      agentId: "consensus-fixture:writer",
      workspace: "worktree",
      trigger: { source: "flow" },
    });
    expect(runtime.resolution.runnerId).toBe(runnerId);
    await expect(launchAgentRun({
      db,
      projectId: project.id,
      agentId: "consensus-fixture:writer",
      launchMode: "manual",
      workspace: "worktree",
      trigger: { source: "flow" },
    })).rejects.toMatchObject({ details: { reason: "project_binding_required" } });
    const child = await launchAgentRun({
      db,
      projectId: project.id,
      parentRunId: parent,
      rootRunId: parent,
      agentId: "consensus-fixture:writer",
      launchMode: "manual",
      workspace: "worktree",
      workspaceMode: "shared",
      trigger: { source: "flow" },
    });
    if ("deduped" in child) throw new Error("Unexpected child deduplication");
    const [command] = await db
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.runId, child.runId));
    expect(command).toMatchObject({
      kind: "workspace.prepare",
      executionHostId: hostId,
      payload: {
        mode: "sharedWorktree",
        parentHandle: handle,
        parentGeneration: 1,
      },
    });
  } finally {
    selected.mockRestore();
    if (previousRuntimeSettings) {
      await db
        .insert(platformRuntimeSettings)
        .values(previousRuntimeSettings)
        .onConflictDoUpdate({
          target: platformRuntimeSettings.id,
          set: { defaultRunnerId: previousRuntimeSettings.defaultRunnerId },
        });
    } else {
      await db
        .delete(platformRuntimeSettings)
        .where(eq(platformRuntimeSettings.id, "singleton"));
    }
    await rm(root, { recursive: true, force: true });
  }
}, 60000);

it("IT-RPW-07 IT-EDGE-RPW-04 reconstructs checks from the bound wait and refuses superseded generations", async () => {
  const { db } = database;
  const adminId = randomUUID();
  const runnerId = "checks-" + randomUUID();
  const project = remoteProject();
  const projectId = project.id;
  const repoIdentity = "github.com/org/repo";
  const repoUrl = "https://" + repoIdentity + ".git";
  await db
    .insert(projects)
    .values({ ...project, repoUrl, sourceLocatorDigest: digest(repoUrl) });
  await db
    .insert(users)
    .values({ id: adminId, email: adminId + "@maister.local", role: "admin" });
  await db
    .insert(platformAcpRunners)
    .values(testPlatformRunnerRow(runnerId, "codex"));
  const { hostId } = await seedReadyProjectSupervisor(db, {
    projectId,
    adminId,
    runnerId,
    slots: 1,
  });
  const lease = await readActiveDeliveryLease(db, hostId);
  if (!lease) throw new Error("Expected checks lease");
  const runId = await seedRun(db, {
    projectId,
    runKind: "flow",
    status: "Review",
  });
  const { id: assignmentId } = await db.transaction((tx) =>
    mintAssignment(tx, { runId, hostId, reason: "launch" }),
  );
  const workspaceId = randomUUID();
  const nodeAttemptId = randomUUID();
  const publicationId = digest("publication" + runId);
  const waitId = digest("wait" + runId);
  const sourceHead = "a".repeat(40);
  const now = new Date();
  const deadline = new Date(Date.now() + 120_000);
  const flowRevision = "manual";
  await db
    .insert(workspaces)
    .values({
      id: workspaceId,
      projectId,
      runId,
      branch: "review",
      publishedRemote: "origin",
      publishedBranch: "review",
      publishedAt: now,
      baseCommit: sourceHead,
      ownershipKind: "host_owned",
      executionHostId: hostId,
      preparationAssignmentId: assignmentId,
      executionWorkspaceId: "ws_" + randomUUID().replaceAll("-", ""),
      workspaceGeneration: 1,
      workspaceInputDigest: digest(runId),
    });
  await db
    .insert(nodeAttempts)
    .values({
      id: nodeAttemptId,
      runId,
      nodeId: "checks",
      nodeType: "wait",
      status: "Succeeded",
    });
  const publication = {
    id: publicationId,
    projectId,
    runId,
    workspaceId,
    nodeAttemptId,
    assignmentId,
    flowRevision,
    operationKey: "publish",
    phase: "observed",
    prMode: "none",
    remoteName: "origin",
    repoIdentity,
    headRef: "refs/heads/review",
    baseRef: "refs/heads/main",
    sourceHead,
    observedHead: sourceHead,
    observedAt: now,
  } as const;
  await db.insert(runPublications).values(publication);
  await db.insert(runWaits).values({
    id: waitId,
    projectId,
    runId,
    flowRevision,
    ownerKind: "flow",
    occurrenceKey: "fixture:ci",
    nodeAttemptId,
    conditionKind: "ci",
    condition: {
      schemaVersion: 1,
      kind: "ci",
      outcomes: ["success"],
      parameters: {
        publication: "publish",
        transport: "pull",
        issuer: "github-actions",
        checks: ["build"],
      },
    },
    publicationId,
    bindingHeadSha: sourceHead,
    state: "open",
    version: 1,
    openedAt: now,
    nextDueAt: deadline,
    deadlineAt: deadline,
    absoluteCapAt: deadline,
  });
  const observe = (until: number) =>
    projectChecksControl(db, lease, {
      operation: "observeProjectChecks",
      arguments: [randomUUID(), waitId, new Date(until).toISOString()],
    });
  await expect(observe(Date.now() - 1)).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "publication_observation_stale" },
  });
  await expect(observe(Date.now() + 20_000)).resolves.toMatchObject({
    waitId,
    repoIdentity,
    publicationId,
    publicationGeneration: 1,
    issuer: "github-actions",
    checks: ["build"],
    query: "ci",
    commit: sourceHead,
  });
  const nextAttempt = randomUUID();
  await db
    .insert(nodeAttempts)
    .values({
      id: nextAttempt,
      runId,
      nodeId: "republish",
      nodeType: "publish",
      status: "Succeeded",
    });
  await db
    .insert(runPublications)
    .values({
      ...publication,
      id: digest("next" + runId),
      nodeAttemptId: nextAttempt,
      operationKey: "republish",
      generation: 2,
    });
  await expect(observe(Date.now() + 20_000)).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "publication_observation_stale" },
  });
  const flowRevisionId = randomUUID();
  await db.insert(flowRevisions).values({
    id: flowRevisionId,
    flowRefId: "publication",
    source: "github.com/org/flow",
    versionLabel: "v1.0.0",
    resolvedRevision: randomUUID(),
    manifestDigest: digest(runId),
    schemaVersion: 1,
    installedPath: "/fixture/flow",
    setupStatus: "not_required",
    packageStatus: "Installed",
    execTrust: "trusted",
    manifest: {
      schemaVersion: 1,
      name: "Publish on B",
      compat: { engine_min: "3.14.0" },
      nodes: [
        { type: "publish", id: "publish", transitions: { success: "ci" } },
        {
          type: "wait",
          id: "ci",
          timeout: 120,
          on: {
            kind: "ci",
            publication: "publish",
            transport: "pull",
            checks: ["build"],
            issuer: "github-actions",
          },
          transitions: {
            success: "done",
            failure: "done",
            cancelled: "done",
            timeout: "done",
            stale: "done",
          },
        },
      ],
    },
  });
  const demand = await compileOperationDemand(db, {
    projectId,
    flowRevisionId,
    runnerIds: [runnerId],
  });
  expect(demand?.operations).toEqual(
    expect.arrayContaining([
      "workspacePublication",
      "workspace.publication.v1",
      "observeWaitWorkspaceHead",
      "workspace.wait-head.v1",
      "observeProjectChecks",
    ]),
  );
  const [host] = await db
    .select()
    .from(executionHosts)
    .where(eq(executionHosts.id, hostId));
  const placement = { projectId, flowRevisionId, runnerIds: [runnerId] };
  const advertised = {
    ...lease,
    effectiveOperations: [...lease.effectiveOperations, ...workloadTokens],
  };
  expect(
    await evaluateOperationDemand(db, host, advertised, placement),
  ).toMatchObject({ reason: null });
  expect(
    await evaluateOperationDemand(
      db,
      host,
      {
        ...lease,
        effectiveOperations: advertised.effectiveOperations.filter(
          (operation) => operation !== "workspace.publication.v1",
        ),
      },
      placement,
    ),
  ).toMatchObject({
    reason: "host_transport_operations_unavailable",
    missing: "workspace.publication.v1",
  });
  const prUrl = "https://github.com/org/repo/pull/8";
  await db
    .update(runs)
    .set({ status: "Done", promotedHeadSha: sourceHead })
    .where(eq(runs.id, runId));
  await db
    .update(workspaces)
    .set({
      promotionAttemptId: randomUUID(),
      promotionState: "done",
      promotedAt: new Date(),
      targetBranch: "main",
      prUrl,
      prNumber: 8,
      prState: "open",
    })
    .where(eq(workspaces.id, workspaceId));
  const pr = {
    kind: "state",
    state: "open",
    headSha: sourceHead,
    baseRef: "refs/heads/main",
    mergedAt: null,
    mergeCommitSha: null,
    hasConflicts: true,
  } as const;
  const budget = { workspaceCandidates: 1, waitCandidates: 0 };
  try {
    // T24-1: Remote projects must never bypass host B using Web's GH_TOKEN.
    vi.stubEnv("GH_TOKEN", "web-provider");
    const getPrState = vi.fn(async () => ({ ...pr, headSha: sourceHead }));
    const remoteScan = await runPrStateScanJob({
      projectId,
      budget,
      getPrState,
    });
    expect(getPrState).not.toHaveBeenCalled();
    expect(remoteScan.updated).toBe(0);
    await db
      .update(workspaces)
      .set({ prState: "closed" })
      .where(eq(workspaces.id, workspaceId));
    const archivedRun = await seedRun(db, {
      projectId,
      runKind: "agent",
      status: "Done",
    });
    await db
      .update(runs)
      .set({ promotedHeadSha: sourceHead })
      .where(eq(runs.id, archivedRun));
    const archivedAssignment = await db.transaction((tx) =>
      mintAssignment(tx, { runId: archivedRun, hostId, reason: "launch" }),
    );
    const archivedId = randomUUID();
    await db.insert(workspaces).values({
      id: archivedId,
      projectId,
      runId: archivedRun,
      branch: "removed",
      targetBranch: "main",
      ownershipKind: "host_owned",
      executionHostId: hostId,
      preparationAssignmentId: archivedAssignment.id,
      executionWorkspaceId: "ws_" + randomUUID().replaceAll("-", ""),
      workspaceGeneration: 1,
      workspaceInputDigest: digest(archivedRun),
      baseCommit: sourceHead,
      publishedRemote: "origin",
      publishedBranch: "removed",
      publishedAt: now,
      promotionAttemptId: randomUUID(),
      promotionState: "done",
      promotedAt: now,
      prNumber: 9,
      prUrl: "https://github.com/org/repo/pull/9",
      prState: "open",
      prHasConflicts: true,
      removedAt: new Date(),
      removalKind: "retention_gc",
      preservationOutcome: "not_needed",
    });
    vi.stubEnv("GH_TOKEN", undefined);
    const transport = vi
      .spyOn(transports, "transportForSelectedHostId")
      .mockResolvedValue({
        ...transports.defaultTransport(),
        observeProjectChecks: async (request) => {
          const control = await projectChecksControl(db, lease, request);
          expect(control).toMatchObject({
            query: "pr",
            prNumber: 9,
            commit: sourceHead,
            publicationGeneration: 1,
            repoIdentity,
          });
          return {
            status: 200,
            body: projectObservation(control, {
              outcome: "pending",
              attempts: [],
              nonPassingChecks: [],
              headSha: sourceHead,
              pr: {
                ...pr,
                state: "merged",
                hasConflicts: null,
                mergedAt: new Date().toISOString(),
                mergeCommitSha: "b".repeat(40),
              },
            }),
          };
        },
      });
    try {
      const result = await runPrStateScanJob({ projectId, budget });
      expect(result).toMatchObject({ updated: 1, failed: 0 });
      expect(transport).toHaveBeenCalledOnce();
      const [updated] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, archivedId));
      expect(updated).toMatchObject({
        prState: "merged",
        prHasConflicts: false,
      });
    } finally {
      transport.mockRestore();
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

it("IT-RPS-03 mixed project scans and dashboards never substitute a Web directory", async () => {
  const { db } = database;
  const project = remoteProject();
  await db.insert(projects).values(project);
  const projectId = project.id;
  const runId = await seedRun(db, {
    projectId,
    runKind: "agent",
    agentWorkspace: "none",
    status: "Done",
  });
  const local = await seedProjectRow(db);
  const localRun = await seedRun(db, {
    projectId: local.id,
    runKind: "agent",
    agentWorkspace: "none",
    status: "Done",
  });
  const refusal = {
    code: "PRECONDITION",
    details: { reason: "project_binding_required" },
  };
  await expect(loadWorkspaceSpecInput(db, runId)).rejects.toMatchObject({
    code: "PRECONDITION",
  });
  await expect(runPrStateScanJob({ projectId })).rejects.toMatchObject(refusal);
  await expect(runRepoDeliveryScanJob({ projectId })).rejects.toMatchObject(
    refusal,
  );
  await expect(
    resolveContextMounts({
      consumingProjectSlug: local.slug,
      runId: localRun,
      decls: [{ project: project.slug }],
    }),
  ).rejects.toMatchObject(refusal);
  await expect(
    operationalWorkspace(db, {
      id: runId,
      projectId,
      agentWorkspace: "repo_read",
      resultContract: null,
    }),
  ).rejects.toMatchObject(refusal);
  expect(await getProjectObservatory(projectId)).toMatchObject({ projectId });
  const listWorktrees = vi.fn(async () => []);
  await recoverOrphanSharedTrees({ listWorktrees });
  expect(listWorktrees).not.toHaveBeenCalled();

  const restored: string[] = [];
  const removed: string[] = [];
  await runPlainAgentDirectoryGcSweep({
    restoreMaterialization: async (_dir, id) => {
      restored.push(id);
    },
    removeDirectory: async ({ directoryPath }) => {
      removed.push(directoryPath);
      return true;
    },
  });
  expect(restored).toContain(localRun);
  expect(restored).not.toContain(runId);
  expect(removed.some((path) => path.endsWith(runId))).toBe(false);
});

it("IT-EDGE-RPS-03 an unrelated checkout on a historical workspace is not a source", async () => {
  const { db } = database;
  const project = remoteProject();
  await db.insert(projects).values(project);
  const projectId = project.id;
  const runId = await seedRun(db, {
    projectId,
    runKind: "agent",
    agentWorkspace: "worktree",
    status: "Done",
  });
  const parent = await mkdtemp(join(tmpdir(), "rps-03-"));
  try {
    await execFileAsync("git", ["-C", parent, "init", "-b", "main"]);
    await execFileAsync("git", [
      "-C",
      parent,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.org",
      "commit",
      "--allow-empty",
      "-m",
      "unrelated",
    ]);
    const { stdout } = await execFileAsync("git", [
      "-C",
      parent,
      "rev-parse",
      "HEAD",
    ]);
    const worktreePath = join(parent, "unrelated");
    await seedWorkspace(db, {
      projectId,
      runId,
      worktreePath,
      parentRepoPath: parent,
      branch: "main",
      baseCommit: stdout.trim(),
    });
    const probe = await defaultCaptureGitSource().resolveWatermark({
      participantId: randomUUID(),
      runId,
    });
    expect.soft(probe).toBeNull();
    await db
      .update(workspaces)
      .set({ scheduledRemovalAt: new Date(0) })
      .where(eq(workspaces.runId, runId));
    const worktreeExists = vi.fn(async () => false);
    const deleteRunCheckpointRefs = vi.fn(async () => 0);
    await runWorkspaceGcSweep({ worktreeExists, deleteRunCheckpointRefs });
    expect.soft(worktreeExists).not.toHaveBeenCalled();
    expect.soft(deleteRunCheckpointRefs).not.toHaveBeenCalled();
    expect
      .soft(await discoverAgentMaterializationCandidateRoots(db))
      .not.toContain(worktreePath);
    await expect(
      operationalWorkspace(db, {
        id: runId,
        projectId,
        agentWorkspace: "worktree",
        resultContract: null,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: {
        reason: expect.stringMatching(
          /^(project_binding_required|autonomy_reversal_unverified)$/u,
        ),
      },
    });
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

it("IT-EDGE-RPS-03 remote reversal never consults Web provider credentials", async () => {
  const { db } = database;
  const project = remoteProject();
  const projectId = project.id;
  const repoUrl = "https://github.com/org/reversal.git";
  await db
    .insert(projects)
    .values({ ...project, repoUrl, sourceLocatorDigest: digest(repoUrl) });
  const runId = await seedRun(db, {
    projectId,
    runKind: "flow",
    status: "Done",
  });
  const decisionId = randomUUID();
  const grant = {
    repoIdentity: "github.com/org/reversal",
    targetBranch: "main",
    flowRevisionId: randomUUID(),
    branchTemplate: "feature/{task_key}-{slug}",
  };
  await db.execute(
    sql`UPDATE runs SET flow_publication_grant=${JSON.stringify(grant)}::jsonb WHERE id=${runId}`,
  );
  await db.execute(sql`
    INSERT INTO run_autonomous_decisions
      (id, run_id, project_id, action, phase, reason, project_revision, platform_revision, witness)
    VALUES (${decisionId}, ${runId}, ${projectId}, 'promote', 'observed', 'verified', 1, 1,
      ${JSON.stringify({ deliveredCommit: "a".repeat(40) })}::jsonb)
  `);
  const request = vi.fn(async () => Response.json([]));
  vi.stubEnv("GH_TOKEN", "unrelated-web-credential");
  try {
    await expect(
      recordAutonomousReversal(
        db,
        {
          runId,
          projectId,
          decisionId,
          reporterId: randomUUID(),
          revertSha: "b".repeat(40),
        },
        request,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: {
        reason: expect.stringMatching(
          /^(project_binding_required|autonomy_reversal_unverified)$/u,
        ),
      },
    });
    expect(request).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

it("IT-EDGE-RPS-03 foreign cleanup markers cannot authorize work in a local checkout", async () => {
  const { db } = database;
  const remote = remoteProject();
  await db.insert(projects).values(remote);
  const runId = await seedRun(db, {
    projectId: remote.id,
    runKind: "agent",
    agentWorkspace: "repo_read",
    status: "Done",
  });
  const root = await mkdtemp(join(tmpdir(), "rps-03-gc-"));
  vi.stubEnv("MAISTER_WORKTREES_ROOT", root);
  try {
    const local = await seedProjectRow(db, {
      repoPath: join(root, "unrelated"),
    });
    const localRun = await seedRun(db, {
      projectId: local.id,
      runKind: "agent",
      agentWorkspace: "none",
      status: "Done",
    });
    const context = join(
      root,
      ".maister",
      local.slug,
      "runs",
      localRun,
      "context",
    );
    await mkdir(join(context, remote.slug), { recursive: true });
    const records = join(
      local.repoPath,
      AGENT_MATERIALIZATION_ROOT_RELATIVE,
      "runs",
    );
    await mkdir(records, { recursive: true });
    await writeFile(
      join(records, runId + ".json"),
      JSON.stringify({ version: 1, runId, state: "active", paths: [] }),
    );
    await mkdir(join(root, local.slug, runId + "-ro"), { recursive: true });
    const restore = vi.fn(async () => {});
    const remove = vi.fn(async () => {});
    await runEphemeralAgentGcSweep({
      removeOwnedWorktree: remove,
      restoreMaterialization: restore,
    });
    await runAgentMaterializationCleanupSweep({ restore });
    await runContextMountGcSweep({ root });
    expect.soft(await readdir(context)).toEqual([remote.slug]);
    await db
      .update(projects)
      .set({ archivedAt: new Date() })
      .where(eq(projects.id, remote.id));
    await runContextMountGcSweep({ root });
    expect.soft(await readdir(context)).toEqual([remote.slug]);
    expect.soft(restore).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

it("IT-RPS-01 reads the directory and historical Run without a Web path", async () => {
  const { db } = database;
  const project = remoteProject();

  await db.insert(projects).values([project, remoteProject()]);
  const runId = await seedRun(db, {
    projectId: project.id,
    runKind: "flow",
    status: "Done",
  });

  expect(
    await getProjectDirectory(project.id, { includePurpose: true }),
  ).toMatchObject({
    project: { id: project.id },
    purpose: null,
  });
  expect(await getRunDetail(runId)).toMatchObject({
    projectId: project.id,
    projectRepoPath: null,
    worktreePath: null,
    parentRepoPath: null,
  });
  await expect(
    db
      .update(projects)
      .set({ repoPath: "/tmp/wrong" })
      .where(eq(projects.id, project.id)),
  ).rejects.toMatchObject({
    cause: { constraint: "projects_source_kind_shape_ck" },
  });
  await expect(
    db
      .update(projects)
      .set({ sourceLocatorDigest: "a".repeat(64) })
      .where(eq(projects.id, project.id)),
  ).rejects.toMatchObject({
    cause: { constraint: "remote_project_source_locator" },
  });
  const next = locator + ".other";
  const [replaced] = await db
    .update(projects)
    .set({
      repoUrl: next,
      sourceLocatorDigest: digest(next),
      mainBranch: "next",
    })
    .where(eq(projects.id, project.id))
    .returning();

  expect(replaced.executionHostSourceRevision).toBe(1n);
  await expect(
    db
      .update(projects)
      .set({
        sourceKind: "local",
        repoPath: "/tmp/invalid",
        sourceLocatorDigest: null,
      })
      .where(eq(projects.id, project.id)),
  ).rejects.toMatchObject({
    cause: { constraint: "project_source_kind_immutable" },
  });
});

it("IT-EDGE-RPS-01 refuses an undeclared writer on a separate connection", async () => {
  const sibling = createTestPool({ connectionString: database.databaseUrl });

  try {
    const saved = remoteProject();

    await database.db.insert(projects).values(saved);
    await expect(
      sibling.query("UPDATE projects SET name='rename' WHERE id=$1", [
        saved.id,
      ]),
    ).rejects.toMatchObject({
      constraint: "remote_project_source_writer_required",
    });
    await expect(
      sibling.query("DELETE FROM projects WHERE id=$1", [saved.id]),
    ).rejects.toMatchObject({
      constraint: "remote_project_source_writer_required",
    });
    await expect(
      sibling.query(
        "INSERT INTO project_registration_tombstones(actor_key_digest,actor_intent_digest,canonical_digest,replay_until) VALUES ($1,$2,$3,now())",
        [digest(saved.id), digest(saved.slug), digest(saved.taskKey)],
      ),
    ).rejects.toMatchObject({
      constraint: "remote_project_ops_writer_required",
    });
    const { id, slug, taskKey, sourceLocatorDigest } = remoteProject();

    await expect(
      sibling.query(
        "INSERT INTO projects(id, slug, task_key, name, source_kind, repo_url, source_locator_digest) VALUES ($1,$2,$3,'remote','remote',$4,$5)",
        [id, slug, taskKey, locator, sourceLocatorDigest],
      ),
    ).rejects.toMatchObject({
      constraint: "remote_project_source_writer_required",
    });
  } finally {
    await closeTestPool(sibling);
  }
});

it("IT-RPS-11 refuses retry without a sealed preparation witness", async () => {
  const { db } = database;
  const project = remoteProject();

  await db.insert(projects).values(project);
  const id = await seedRun(db, {
    projectId: project.id,
    runKind: "agent",
    agentWorkspace: "worktree",
    status: "Crashed",
  });
  const result = await db.execute(
    sql`SELECT project_worktree_retry_source(${id}) AS witness`,
  );

  expect(result.rows[0]).toEqual({ witness: null });
});

it.each(["worktree", "repo_read"] as const)(
  "IT-RPS-11 verifies the original %s host preparation across source replacement",
  async (agentWorkspace) => {
    const { db } = database;
    const project = remoteProject();
    const userId = randomUUID();
    const hostId = randomUUID();
    const storeId = randomUUID();

    await db.insert(projects).values(project);
    await db
      .insert(users)
      .values({ id: userId, email: userId + "@maister.local", role: "admin" });
    const host = await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      const [host] = await tx
        .insert(executionHosts)
        .values({
          id: hostId,
          hostKey: "eh_" + hostId.replaceAll("-", ""),
          kind: "outbound",
          displayName: "Source owner",
          transport: { kind: "outbound" },
        })
        .returning();

      await tx
        .insert(executionHostEnrollments)
        .values({ hostId, storeId, instanceId: randomUUID() });
      await tx.insert(executionHostProjectGrants).values({
        hostId,
        projectId: project.id,
        repositoryId: project.id,
        revision: 1n,
        approvedByUserId: userId,
        sourceRevision: "0",
        bindingDigest: digest(hostId),
        appliedAt: new Date(),
        bindingAckGeneration: 1n,
        bindingAckAction: "install",
      });

      return host;
    });
    const runId = await seedRun(db, {
      projectId: project.id,
      runKind: "agent",
      agentWorkspace,
      status: "Pending",
    });
    const commit = "c".repeat(40);
    const mode =
      agentWorkspace === "worktree" ? "ownWorktree" : "readOnlyCheckout";
    const owner: Db = db;
    const id = await owner.transaction(async (tx) => {
      const assignment = await mintAssignment(tx, {
        runId,
        hostId,
        reason: "launch",
      });

      return reserveHostWorkspace(
        tx,
        { host, assignment },
        {
          projectId: project.id,
          branch: "feature/test",
          baseCommit: commit,
          baseBranch: "main",
        },
        {
          mode,
          repositoryId: project.id,
          commit,
          inputDigest: digest("inputs"),
        },
      );
    });
    const read = async () => {
      const result = await db.execute(
        sql`SELECT ${
          agentWorkspace === "worktree"
            ? sql`project_worktree_retry_source(${runId})`
            : sql`project_readonly_retry_source(${runId})`
        } AS witness`,
      );

      return result.rows[0].witness;
    };

    expect(await read()).toBeNull();
    const handle = "ws_" + randomUUID().replaceAll("-", "");

    await db
      .update(workspaces)
      .set({ executionWorkspaceId: handle })
      .where(eq(workspaces.id, id));
    await db
      .update(executionCommands)
      .set({
        state: "succeeded",
        transportState: "acknowledged",
        completedAt: new Date(),
        result: {
          workspace: { handle, generation: 1, observedCommit: commit, mode },
        },
      })
      .where(eq(executionCommands.targetSessionId, id));
    const proof = await read();
    const { deliveryRetryEvidence } = await import("@/lib/agents/retry-guards");
    const predecessor = {
      id: runId,
      projectId: project.id,
      agentKind: "code_delivery" as const,
      agentWorkspace,
    };
    const evidence = await deliveryRetryEvidence(db, predecessor);
    expect(evidence.preparation?.hostId).toBe(hostId);
    expect(proof).toMatchObject(evidence);

    expect(proof).toMatchObject({
      repositorySha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      preparation: {
        version: 1,
        projectId: project.id,
        hostId,
        storeId,
        generation: 1,
        sourceRevision: "0",
        sourceDigest: digest(locator),
        commit,
        grantRevision: "1",
        bindingDigest: digest(hostId),
      },
    });
    await expect(
      db
        .update(workspaces)
        .set({ preparationSource: {} })
        .where(eq(workspaces.id, id)),
    ).rejects.toMatchObject({
      cause: { constraint: "project_preparation_source_owned" },
    });
    await db
      .update(projects)
      .set({ mainBranch: "reviewed" })
      .where(eq(projects.id, project.id));
    expect(await read()).toBeNull();
    expect(await deliveryRetryEvidence(db, predecessor)).toEqual({
      reason: "retry_context_changed",
    });
    const [grant] = await db
      .select()
      .from(executionHostProjectGrants)
      .where(eq(executionHostProjectGrants.projectId, project.id));

    expect(grant.revokedAt).toBeInstanceOf(Date);
  },
);
