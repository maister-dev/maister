import type { Db } from "@/lib/execution-host/db";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";
import type { IsolationCapability } from "../../runtime/execution-isolation";
import type { WorkspaceAssignmentOwner } from "../../runtime/workspace-prepare";

import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";

import { runnerCatalogEntry } from "@/lib/acp-runners/catalog";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { snapshotRunner } from "@/lib/acp-runners/resolve";
import {
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import {
  agentTurns,
  executionAssignments,
  executionCommands,
  executionHosts,
  platformAcpRunners,
  platformRuntimeSettings,
  projects,
  runs,
  runSessions,
  taskLaunchHostReservations,
  taskLaunchIntents,
  workspaceInputCaptures,
  workspaces,
} from "@/lib/db/schema";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { mintAssignment } from "@/lib/execution-host/assignments";
import { transferTaskLaunchHostReservation } from "@/lib/execution-host/project-placement";
import { primeResolverForTests } from "@/lib/execution-host/resolver";
import { asExecutionWorkspaceId } from "@/lib/execution-host/types";
import { rereadTaskAgentIsolationAuthority } from "@/lib/execution-isolation/agent-authority";
import {
  seedOfflineAgentProject,
  seedOfflineAgentRun,
} from "@/test-support/offline-agent-admission";

type OfflineProject = Awaited<ReturnType<typeof seedOfflineAgentProject>>;
type NativeHostFixture = Readonly<{
  capability: IsolationCapability;
  prepareSource: (project: OfflineProject) => Promise<void>;
  materialize: (
    input: Readonly<{
      owner: WorkspaceAssignmentOwner;
      handle: string;
      project: OfflineProject;
      baseCommit: string;
      inputDigest: string;
    }>,
  ) => Promise<void>;
}>;

async function seedActiveAgentProject(
  database: StartedPostgresTestDb,
  root: string,
  native?: NativeHostFixture,
) {
  const fixture = await seedOfflineAgentProject(database, root);

  await native?.prepareSource(fixture);
  await database.db
    .update(platformRuntimeSettings)
    .set({ isolationAdmissionState: "active" })
    .where(eq(platformRuntimeSettings.id, "singleton"));

  return fixture;
}

export async function seedOwnedCreate(
  database: StartedPostgresTestDb,
  root: string,
  native?: NativeHostFixture,
) {
  const fixture = await seedActiveAgentProject(database, root, native);

  await database.db
    .update(projects)
    .set({
      isolationRevision: 1n,
      isolationPolicy: { required: true, network: "none" },
    })
    .where(eq(projects.id, fixture.projectId));

  return seedPreparedAgentCreate(database, fixture, native);
}

export async function seedOrdinaryOwnedCreate(
  database: StartedPostgresTestDb,
  root: string,
) {
  return seedPreparedAgentCreate(
    database,
    await seedActiveAgentProject(database, root),
  );
}

async function seedPreparedAgentCreate(
  database: StartedPostgresTestDb,
  fixture: OfflineProject,
  native?: NativeHostFixture,
) {
  const db = database.db as unknown as Db;
  const { projectId, runnerId } = fixture;
  const captured = await fixture.preview();
  const { runId, host, intentId, baseCommit } = await seedOfflineAgentRun(
    database,
    fixture,
    captured,
    native?.capability,
  );
  const initial = await db.transaction(async (tx) => {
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
          resourceId: workspaceEvidenceDigest([projectId, host.id, runId]),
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

  if (!authority && captured.isolationCapture?.slots[0]?.required)
    throw new Error("Missing offline agent authority");

  // Retain readiness for this exact runner. No new probe is launched.
  const [runner] = await db
    .select()
    .from(platformAcpRunners)
    .where(eq(platformAcpRunners.id, runnerId));
  const snapshot =
    authority?.runner ?? snapshotRunner(runnerCatalogEntry(runner));
  const [row] = await db
    .select()
    .from(executionHosts)
    .where(eq(executionHosts.id, host.id));
  const bootId = row.lastBootId!;
  const storeId = native?.capability.storeId ?? randomUUID();
  const observedAt = new Date().toISOString();
  const [observedHost] = await db
    .update(executionHosts)
    .set({
      capabilities: {
        ...row.capabilities,
        directProjectRunners: {
          checkedAt: observedAt,
          revisions: { [runnerId]: projectRunnerRevision(runner) },
        },
        capabilityEvidence: {
          evidenceVersion: 1,
          sourceMode: "direct",
          storeId,
          bootId,
          observedAt,
        },
        isolation: native?.capability ?? {
          version: 1,
          hostKey: host.hostKey,
          storeId,
          bootId,
          build: "fixture",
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
          ],
        },
      },
    })
    .where(eq(executionHosts.id, host.id))
    .returning();

  if (!native) primeResolverForTests(observedHost);

  const workspaceId = randomUUID();
  const handle = asExecutionWorkspaceId(
    `ws_${workspaceId.replaceAll("-", "")}`,
  );
  const [assignment] = await db
    .update(executionAssignments)
    .set({ executionWorkspaceId: handle })
    .where(eq(executionAssignments.id, initial.id))
    .returning();
  const inputDigest = workspaceEvidenceDigest([]);

  await db.insert(workspaces).values({
    id: workspaceId,
    runId,
    projectId,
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
  await db
    .update(workspaces)
    .set({
      executionWorkspaceId: handle,
    })
    .where(eq(workspaces.id, workspaceId));
  if (native) {
    await native.materialize({
      owner: {
        kind: "assignment",
        runId,
        assignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
        hostKey: host.hostKey,
      },
      handle,
      project: fixture,
      baseCommit,
      inputDigest,
    });
  } else {
    const manifestDigest = inputDigest;

    await db.insert(executionCommands).values({
      id: randomUUID(),
      runId,
      executionAssignmentId: assignment.id,
      executionHostId: host.id,
      assignmentEpoch: assignment.epoch,
      kind: "workspace.materialize",
      targetSessionId: handle,
      state: "succeeded",
      maxAttempts: 3,
      completedAt: new Date(),
      payload: { generation: 1, manifestDigest, objects: [] },
      result: { generation: 1, inputGeneration: 1, manifestDigest },
    });
    await db
      .update(workspaces)
      .set({ workspaceMaterializationGeneration: 1 })
      .where(eq(workspaces.id, workspaceId));
  }
  const [workspace] = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));

  if (workspace.workspaceMaterializationGeneration !== 1)
    throw new Error("Missing workspace materialization");
  await db.update(runs).set({ status: "Running" }).where(eq(runs.id, runId));
  const runSessionId = randomUUID();
  const turnId = assignment.id;

  await db.insert(runSessions).values({
    id: runSessionId,
    runId,
    sessionName: "default",
    runnerId,
    runnerSnapshot: snapshot,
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

  return {
    fixture,
    workspace,
    baseCommit,
    host,
    bootId,
    storeId,
    assignment,
    owner: { variant: "agent", turnId, promptOrdinal: 0 } as const,
    payload: {
      stepId: "agent",
      sessionName: "default",
      runner: runnerSupervisorInput({ snapshot }),
      executor: runnerExecutorInput(snapshot),
    },
  };
}
