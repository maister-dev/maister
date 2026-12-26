import type { ExecutionCommand } from "@/lib/db/schema";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import * as schema from "@/lib/db/schema";
import {
  executionAssignments,
  executionCommands,
  runs,
  workspaces,
} from "@/lib/db/schema";
import {
  mintAssignment,
  releaseAssignmentForRun,
} from "@/lib/execution-host/assignments";
import * as boundSessions from "@/lib/execution-host/client/bound-sessions";
import { reserveHostWorkspace } from "@/lib/execution-host/workspace-preparation";
import * as workspaceRetainedOperation from "@/lib/execution-host/workspace-retained-operation";
import * as runQueries from "@/lib/queries/run";
import { resumeCrashedRun } from "@/lib/runs/recover";
import {
  disposeAddressedWorkbench,
  removeAddressedWorkbench,
} from "@/lib/workbench-lifecycle/addressed-disposal";
import { claimLifecycleOperation } from "@/lib/workbench-lifecycle/claims";
import * as orchestratorCascade from "@/lib/workbench-lifecycle/orchestrator-cascade";
import { seedProject, seedRun } from "@/test-support/execution-host-seed";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { seedActiveUser } from "@/test-support/librarian-seed";
import { operationalContractFixture } from "@/test-support/operational-agent";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

import { workspaceEvidenceDigest } from "../../../../runtime/workspace-prepare";

let testDatabase: StartedPostgresTestDb;
let typedDb: ExecutionDb;

vi.mock("@/lib/db/client", () => ({
  getDb: () => typedDb,
}));

const BASE_COMMIT = "1".repeat(40);
const RETAINED_COMMIT = "2".repeat(40);
const OUTCOME_SHA = "b".repeat(64);

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "addressed_disposal_fence_test",
  });
  typedDb = drizzle(testDatabase.pool, { schema });
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await testDatabase.pool.query(`DELETE FROM "execution_commands"`);
  await testDatabase.pool.query(`DELETE FROM "workspaces"`);
  await testDatabase.pool.query(`DELETE FROM "execution_assignments"`);
  await testDatabase.pool.query(`DELETE FROM "runs"`);
  await testDatabase.pool.query(`DELETE FROM "execution_hosts"`);
  await testDatabase.pool.query(`DELETE FROM "users"`);
  await testDatabase.pool.query(`DELETE FROM "projects"`);
});

async function seedAddressedFlowWorkbench() {
  const db = typedDb;
  const userId = await seedActiveUser(testDatabase.db, { role: "admin" });
  const projectId = await seedProject(testDatabase.db);
  const { hostId, host, hosts, fake } = await fakeExecutionHosts(db);
  const runId = await seedRun(db, {
    projectId,
    runKind: "flow",
    status: "Pending",
    createdByUserId: userId,
  });
  const reserved = await db.transaction(async (tx) => {
    const assignment = await mintAssignment(tx, {
      runId,
      hostId,
      reason: "launch",
    });

    const prepared = await reserveHostWorkspace(
      tx,
      { host, assignment },
      {
        projectId,
        branch: `maister/${runId}`,
        baseBranch: "main",
        baseCommit: BASE_COMMIT,
      },
      {
        mode: "ownWorktree",
        repositoryId: projectId,
        commit: BASE_COMMIT,
        inputDigest: "c".repeat(64),
      },
    );

    return { assignment, workspaceId: prepared };
  });
  const workspaceId = reserved.workspaceId;
  const handle = `ws_${workspaceId.replace(/-/g, "")}`;

  await db.transaction(async (tx) => {
    await tx
      .update(executionCommands)
      .set({
        state: "succeeded",
        completedAt: new Date(),
        result: {
          workspace: { handle, generation: 1, mode: "ownWorktree" },
        },
      })
      .where(eq(executionCommands.runId, runId));
    await tx
      .update(workspaces)
      .set({ executionWorkspaceId: handle })
      .where(eq(workspaces.id, workspaceId));
    await tx
      .update(executionAssignments)
      .set({ executionWorkspaceId: handle })
      .where(eq(executionAssignments.id, reserved.assignment.id));
    await tx
      .update(runs)
      .set({ status: "Crashed", endedAt: new Date() })
      .where(eq(runs.id, runId));
    await releaseAssignmentForRun(tx, runId, "run_terminal");
  });

  const [workspace] = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));

  return {
    userId,
    projectId,
    hosts,
    hostId,
    fake,
    runId,
    workspaceId,
    handle,
    workspace,
  };
}

function stubRetainedCommandSettlement(handle: string) {
  return vi
    .spyOn(workspaceRetainedOperation, "settleRetainedWorkspaceCommand")
    .mockImplementation(async (db, command: ExecutionCommand) => {
      const result = (() => {
        if (command.kind === "workspace.preserve") {
          const core = {
            dispositionId: command.id,
            handle,
            generation: command.payload.generation,
            claimId: command.payload.claimId,
            fence: command.payload.fence,
            disposition: command.payload.disposition,
            quiescenceId: command.payload.quiescenceId,
            retainedCommit: RETAINED_COMMIT,
            retainedRef: `refs/maister/retained-archives/${handle}/${String(command.payload.generation)}/${command.id}`,
          };

          return {
            eventId: randomUUID(),
            outcomeSha256: OUTCOME_SHA,
            ...core,
            proof: workspaceEvidenceDigest(core),
          };
        }

        return {
          eventId: randomUUID(),
          outcomeSha256: OUTCOME_SHA,
          handle,
          generation: command.payload.generation,
          dispositionId: command.payload.dispositionId,
          proof: command.payload.proof,
          disposition: command.payload.disposition,
          fence: command.payload.fence,
          claimId: command.payload.claimId,
          quiescenceId: command.payload.quiescenceId,
          removed: true,
          gitRegistration: "removed",
        };
      })();

      const [updated] = await db
        .update(executionCommands)
        .set({ state: "succeeded", completedAt: new Date(), result })
        .where(eq(executionCommands.id, command.id))
        .returning();

      return updated;
    });
}

async function seedChildDuringDiscovery(
  projectId: string,
  runId: string,
  duringDiscovery: () => Promise<void>,
): Promise<string> {
  const childId = await seedRun(typedDb, {
    projectId,
    runKind: "flow",
    status: "Review",
    rootRunId: runId,
  });

  await typedDb
    .update(runs)
    .set({ parentRunId: runId })
    .where(eq(runs.id, childId));
  const discover = runQueries.getRunSubtreeIds;

  vi.spyOn(runQueries, "getRunSubtreeIds").mockImplementationOnce(
    async (...args) => {
      const children = await discover(...args);

      expect(children).toEqual([childId]);
      await duringDiscovery();

      return children;
    },
  );

  return childId;
}

async function expireClaim(workspaceId: string): Promise<void> {
  await typedDb
    .update(workspaces)
    .set({ lifecycleOperationLeaseExpiresAt: new Date(0) })
    .where(eq(workspaces.id, workspaceId));
}

describe("addressed workbench removal pre-cascade lifecycle fence", () => {
  it("leaves descendants untouched if recovery acquires the Run while the cascade discovers children", async () => {
    const db = typedDb;
    const { userId, runId, workspaceId, workspace, projectId, hosts } =
      await seedAddressedFlowWorkbench();
    const [flow] = await db
      .insert(schema.flows)
      .values({
        id: randomUUID(),
        projectId,
        flowRefId: "verify",
        source: "github.com/x/verify",
        version: "v1.0.0",
        installedPath: "/tmp/flows/verify",
        manifest: {
          schemaVersion: 1,
          name: "verify",
          nodes: [
            {
              id: "verify",
              type: "check",
              action: { command: "true" },
              retry_safe: true,
              transitions: { success: "done" },
            },
          ],
        },
        schemaVersion: 1,
      })
      .returning();

    await db
      .update(runs)
      .set({ flowId: flow.id, currentStepId: "verify" })
      .where(eq(runs.id, runId));
    const recover = () =>
      resumeCrashedRun(runId, {
        db,
        executionHosts: hosts,
        runFlow: async () => {},
      });

    const childId = await seedChildDuringDiscovery(
      projectId,
      runId,
      async () => {
        expect(await recover()).toEqual({ state: "workspace-busy" });
        await expireClaim(workspaceId);
        expect(await recover()).toEqual({ state: "redispatched" });
      },
    );

    await expect(
      removeAddressedWorkbench(db, workspace, "drop", userId),
    ).rejects.toMatchObject({ code: "PRECONDITION" });
    const [parent] = await db.select().from(runs).where(eq(runs.id, runId));
    const [child] = await db.select().from(runs).where(eq(runs.id, childId));

    expect(parent.status).toBe("Running");
    expect(child.status).toBe("Review");
    expect(
      await db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.runId, runId)),
    ).not.toContainEqual(
      expect.objectContaining({ kind: "workspace.preserve" }),
    );
  });

  it("rejects a stale drop without failing the new lifecycle owner or abandoning its children", async () => {
    const db = typedDb;
    const { userId, runId, workspaceId, workspace, projectId } =
      await seedAddressedFlowWorkbench();
    let attemptId: string | undefined;

    const childId = await seedChildDuringDiscovery(
      projectId,
      runId,
      async () => {
        await expireClaim(workspaceId);
        const next = await claimLifecycleOperation({
          database: db,
          runId,
          workspaceId,
          operation: "archive",
          expectedRunStatus: "Crashed",
          actorUserId: userId,
        });

        attemptId = next.attemptId;
      },
    );

    await expect(
      removeAddressedWorkbench(db, workspace, "drop", userId),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const [current] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    const [child] = await db.select().from(runs).where(eq(runs.id, childId));

    expect(current).toMatchObject({
      lifecycleOperationState: "claiming",
      lifecycleOperationName: "archive",
      lifecycleOperationAttemptId: attemptId,
    });
    expect(child.status).toBe("Review");
  });

  it("does not issue session.delete if the lease expires just before the child command transaction", async () => {
    const db = typedDb;
    const { userId, projectId, runId, workspaceId, hostId, fake, workspace } =
      await seedAddressedFlowWorkbench();
    const childId = randomUUID();

    await db.insert(runs).values({
      id: childId,
      projectId,
      parentRunId: runId,
      rootRunId: runId,
      status: "Running",
      runKind: "agent",
      agentKind: "operational",
      agentWorkspace: "none",
      resultContract: operationalContractFixture("none"),
      flowVersion: "agent",
      flowRevision: "manual",
    });
    const assignment = await db.transaction((tx) =>
      mintAssignment(tx, {
        runId: childId,
        hostId,
        reason: "launch",
      }),
    );
    const sessionId = randomUUID();

    fake.sessions.set(sessionId, {
      runId: childId,
      sessionId,
      stepId: "agent",
      acpSessionId: randomUUID(),
      executionWorkspaceId: "ws-child",
      assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
      createdByCommandId: randomUUID(),
      status: "live",
    });
    const bind = boundSessions.createBoundSessionMethods;

    // An ownership check in a separate transaction before deleteSession
    // would have succeeded. Only the command transaction can see this loss.
    vi.spyOn(boundSessions, "createBoundSessionMethods").mockImplementation(
      (context) => {
        const methods = bind(context);

        return {
          ...methods,
          async deleteSession(id, options) {
            expect(id).toBe(sessionId);
            await expireClaim(workspaceId);

            return methods.deleteSession(id, options);
          },
        };
      },
    );

    await expect(
      removeAddressedWorkbench(db, workspace, "drop", userId),
    ).rejects.toThrow("lifecycle operation lease lost");
    expect(fake.callsOf("deleteSession")).toHaveLength(0);
    expect(fake.sessions.get(sessionId)?.status).toBe("live");
    expect(
      await db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.runId, childId)),
    ).toHaveLength(0);
    const [child] = await db.select().from(runs).where(eq(runs.id, childId));

    expect(child.status).toBe("Running");
  });

  it("acquires a durable lifecycle claim before orchestrator cascade so a concurrent operation gets 409 CONFLICT busy", async () => {
    const db = typedDb;
    const { userId, projectId, runId, workspaceId, handle, workspace } =
      await seedAddressedFlowWorkbench();

    stubRetainedCommandSettlement(handle);

    const childId = await seedChildDuringDiscovery(
      projectId,
      runId,
      async () => {
        const [midCascadeWorkspace] = await db
          .select()
          .from(workspaces)
          .where(eq(workspaces.id, workspaceId));

        expect(midCascadeWorkspace.lifecycleOperationState).toBe("claiming");
        expect(midCascadeWorkspace.lifecycleOperationName).toBe("drop");
        expect(midCascadeWorkspace.lifecycleOperationAttemptId).toBeTruthy();

        await expect(
          claimLifecycleOperation({
            database: db,
            runId,
            workspaceId,
            operation: "archive",
            expectedRunStatus: "Crashed",
            actorUserId: userId,
          }),
        ).rejects.toMatchObject({
          code: "CONFLICT",
          details: { reason: "busy" },
        });
      },
    );

    const result = await removeAddressedWorkbench(
      db,
      workspace,
      "drop",
      userId,
    );
    const [child] = await db.select().from(runs).where(eq(runs.id, childId));

    expect(child.status).toBe("Abandoned");
    expect(result).toMatchObject({
      ok: true,
      runId,
      operation: "drop",
      runStatus: "Abandoned",
      workspaceRemoved: true,
    });
  });

  it("releases an unissued claim after a cascade failure even when an older failed preserve exists", async () => {
    const db = typedDb;
    const { userId, workspaceId, handle, workspace } =
      await seedAddressedFlowWorkbench();

    stubRetainedCommandSettlement(handle).mockImplementationOnce(
      async (tx, command) => {
        const [failed] = await tx
          .update(executionCommands)
          .set({ state: "failed", completedAt: new Date() })
          .where(eq(executionCommands.id, command.id))
          .returning();

        return failed;
      },
    );
    await expect(
      removeAddressedWorkbench(db, workspace, "drop", userId),
    ).rejects.toThrow(
      "The supervisor could not preserve the addressed workspace",
    );
    vi.spyOn(
      orchestratorCascade,
      "cascadeOrchestratorIfNeeded",
    ).mockRejectedValueOnce(new Error("cascade failure"));

    await expect(
      removeAddressedWorkbench(db, workspace, "drop", userId),
    ).rejects.toThrow("cascade failure");

    const [afterFailure] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));

    expect(afterFailure.lifecycleOperationState).toBe("failed");
    expect(afterFailure.removedAt).toBeNull();

    // Reclaimable immediately on retry without waiting for lease timeout.
    const retryResult = await removeAddressedWorkbench(
      db,
      afterFailure,
      "drop",
      userId,
    );

    expect(retryResult).toMatchObject({
      ok: true,
      operation: "drop",
      runStatus: "Abandoned",
      workspaceRemoved: true,
    });
  });

  it("checks a replay's lease before settling its retained preserve and retries the same command after expiry", async () => {
    const db = typedDb;
    const { userId, runId, workspaceId, handle, workspace } =
      await seedAddressedFlowWorkbench();

    const settlement = stubRetainedCommandSettlement(
      handle,
    ).mockRejectedValueOnce(new Error("receipt unavailable"));

    let preclaimedAttemptId: string | null = null;

    vi.spyOn(orchestratorCascade, "cascadeOrchestratorIfNeeded")
      .mockImplementationOnce(async () => {
        const [ws] = await db
          .select()
          .from(workspaces)
          .where(eq(workspaces.id, workspaceId));

        preclaimedAttemptId = ws.lifecycleOperationAttemptId;
      })
      .mockImplementationOnce(() => expireClaim(workspaceId));

    await expect(
      removeAddressedWorkbench(db, workspace, "drop", userId),
    ).rejects.toThrow("receipt unavailable");
    await expect(
      removeAddressedWorkbench(db, workspace, "drop", userId),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(settlement).toHaveBeenCalledTimes(1);
    await expect(
      disposeAddressedWorkbench(db, workspace, {
        kind: "archive",
        actorUserId: userId,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT", details: { reason: "busy" } });
    const result = await removeAddressedWorkbench(
      db,
      workspace,
      "drop",
      userId,
    );

    expect(preclaimedAttemptId).toBeTruthy();
    expect(result).toMatchObject({
      ok: true,
      runId,
      operation: "drop",
      runStatus: "Abandoned",
      workspaceRemoved: true,
      preservationOutcome: "snapshot_created",
    });

    const commands = await db
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.runId, runId));
    const preserve = commands.find((c) => c.kind === "workspace.preserve");
    const release = commands.find((c) => c.kind === "workspace.release");

    expect(
      commands.filter((c) => c.kind === "workspace.preserve"),
    ).toHaveLength(1);
    expect(preserve?.payload.claimId).toBe(preclaimedAttemptId);
    expect(release?.payload.claimId).toBe(preclaimedAttemptId);

    const [finalWorkspace] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    const [finalRun] = await db.select().from(runs).where(eq(runs.id, runId));

    expect(finalWorkspace.removedAt).not.toBeNull();
    expect(finalWorkspace.removalKind).toBe("drop");
    expect(finalWorkspace.lifecycleOperationState).toBe("none");
    expect(finalWorkspace.lifecycleOperationAttemptId).toBeNull();
    expect(finalRun.status).toBe("Abandoned");
  });
});
