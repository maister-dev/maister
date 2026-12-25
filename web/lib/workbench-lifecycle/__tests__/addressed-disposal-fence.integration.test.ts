import type { ExecutionCommand } from "@/lib/db/schema";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { workspaceEvidenceDigest } from "../../../../runtime/workspace-prepare";

import * as schema from "@/lib/db/schema";
import {
  executionAssignments,
  executionCommands,
  executionHosts,
  runs,
  workspaces,
} from "@/lib/db/schema";
import {
  mintAssignment,
  releaseAssignmentForRun,
} from "@/lib/execution-host/assignments";
import { reserveHostWorkspace } from "@/lib/execution-host/workspace-preparation";
import * as workspaceRetainedOperation from "@/lib/execution-host/workspace-retained-operation";
import { removeAddressedWorkbench } from "@/lib/workbench-lifecycle/addressed-disposal";
import { claimLifecycleOperation } from "@/lib/workbench-lifecycle/claims";
import * as orchestratorCascade from "@/lib/workbench-lifecycle/orchestrator-cascade";
import {
  seedLocalHost,
  seedProject,
  seedRun,
} from "@/test-support/execution-host-seed";
import { seedActiveUser } from "@/test-support/librarian-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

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
  const { id: hostId } = await seedLocalHost(testDatabase.db);
  const [host] = await db
    .select()
    .from(executionHosts)
    .where(eq(executionHosts.id, hostId));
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

  return { userId, projectId, hostId, runId, workspaceId, handle, workspace };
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

describe("addressed workbench removal pre-cascade lifecycle fence", () => {
  it("acquires a durable lifecycle claim before orchestrator cascade so a concurrent operation gets 409 CONFLICT busy", async () => {
    const db = typedDb;
    const { userId, runId, workspaceId, handle, workspace } =
      await seedAddressedFlowWorkbench();

    stubRetainedCommandSettlement(handle);

    let enteredCascade!: () => void;
    let releaseCascade!: () => void;
    const cascadeEntered = new Promise<void>((resolve) => {
      enteredCascade = resolve;
    });
    const cascadeGate = new Promise<void>((resolve) => {
      releaseCascade = resolve;
    });

    vi.spyOn(
      orchestratorCascade,
      "cascadeOrchestratorIfNeeded",
    ).mockImplementationOnce(async () => {
      enteredCascade();
      await cascadeGate;
    });

    const removalPromise = removeAddressedWorkbench(
      db,
      workspace,
      "drop",
      userId,
    );

    try {
      await cascadeEntered;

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
    } finally {
      releaseCascade();
      await removalPromise.catch(() => {});
    }

    const result = await removalPromise;

    expect(result).toMatchObject({
      ok: true,
      runId,
      operation: "drop",
      runStatus: "Abandoned",
      workspaceRemoved: true,
    });
  });

  it("finalizes the pre-acquired lifecycle claim as failed when orchestrator cascade throws a non-transient error", async () => {
    const db = typedDb;
    const { userId, workspaceId, handle, workspace } =
      await seedAddressedFlowWorkbench();

    stubRetainedCommandSettlement(handle);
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
    vi.spyOn(
      orchestratorCascade,
      "cascadeOrchestratorIfNeeded",
    ).mockResolvedValueOnce();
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

  it("replays the pre-claimed attemptId through workspace.preserve and workspace.release to satisfy the Postgres disposal receipt trigger", async () => {
    const db = typedDb;
    const { userId, runId, workspaceId, handle, workspace } =
      await seedAddressedFlowWorkbench();

    stubRetainedCommandSettlement(handle);

    let preclaimedAttemptId: string | null = null;

    vi.spyOn(
      orchestratorCascade,
      "cascadeOrchestratorIfNeeded",
    ).mockImplementationOnce(async () => {
      const [ws] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId));

      preclaimedAttemptId = ws.lifecycleOperationAttemptId;
    });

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
