import type { Db } from "@/lib/execution-host/db";
import type {
  IsolationCapability,
  IsolationIntent,
} from "../../../../runtime/execution-isolation";
import type { EffectiveIsolationPolicy } from "../../../../runtime/isolation-access-policy";

import { createHash, randomUUID } from "node:crypto";

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";

import {
  executionAssignments,
  executionCommands,
  executionHosts,
  executionIsolationBindings,
  platformRuntimeSettings,
  projects,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { mintAssignment } from "@/lib/execution-host/assignments";
import { storeCreateIntent } from "@/lib/execution-host/create-intent";
import { redactPayload } from "@/lib/execution-host/redact";
import { persistSessionIsolation } from "@/lib/execution-host/session-isolation";
import {
  asAssignmentId,
  asCommandId,
  asExecutionWorkspaceId,
} from "@/lib/execution-host/types";
import { readRunIsolationProjection } from "@/lib/execution-isolation/run-projection";
import {
  seedLocalHost,
  seedProjectRow,
  seedRun,
} from "@/test-support/execution-host-seed";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { isolationCapabilityDigest } from "../../../../runtime/execution-isolation";
import { isolationPolicyDigest } from "../../../../runtime/isolation-access-policy";
import {
  WORKSPACE_RUN_OPERATION,
  workspaceCommandRequestDigest,
} from "../../../../runtime/workspace-prepare";

function slotAlias(runId: string, internalSlotKey: string): string {
  const alias = createHash("sha256")
    .update(JSON.stringify([runId, internalSlotKey]))
    .digest("hex");

  return `slot-${alias}`;
}

let database: StartedPostgresTestDb;

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "run_isolation_projection",
  });
  await declareCurrentTestDatabaseWriter(database);
}, 180_000);

afterAll(async () => {
  await database?.stop();
});

it("retains legacy Run slots as unverified without exposing host session names", async () => {
  const { db } = database;
  const { id: projectId } = await seedProjectRow(db);
  const runId = await seedRun(db, { projectId, runKind: "agent" });

  await db.execute(sql`
    INSERT INTO run_sessions (id, run_id, session_name, host_session_id)
    VALUES ('legacy-session', ${runId}, 'default', '/private/host-session')
  `);

  expect(await readRunIsolationProjection(db, runId)).toEqual({
    version: 1,
    slots: [
      {
        slotKey: expect.stringMatching(/^slot-[a-f0-9]{64}$/u),
        class: "legacy",
        os: null,
        workspace: null,
        status: "unverified",
        retirement: "unknown",
        limitingLayer: null,
        action: null,
      },
    ],
  });
}, 60_000);

it("projects workspace_command bindings onto the workspace_command slot and never lets newer retired bindings mask unretired scopes", async () => {
  const { db } = database;
    const { id: projectId } = await seedProjectRow(db);
    const storeId = randomUUID();
    const bootId = randomUUID();
    const host = await seedLocalHost(db, { bootId });
    const createdAt = new Date("2026-12-23T10:00:00.000Z");

    const wsPolicy: EffectiveIsolationPolicy = {
      version: 1,
      workspace: "worktree",
      network: "none",
      destinationIds: [],
      serviceIds: [],
      toolIds: [],
      mcpIds: [],
      readOnlyRootIds: [],
      writableRootIds: [],
      limits: {
        timeoutMs: 60_000,
        memoryBytes: 1_073_741_824,
        cpuMillicores: 1000,
        processes: 16,
      },
      hardLimits: [],
    };
    const wsPolicyDigest = isolationPolicyDigest(wsPolicy);
    const sessionPolicy: EffectiveIsolationPolicy = {
      ...wsPolicy,
      workspace: "worktree",
    };
    const sessionPolicyDigest = isolationPolicyDigest(sessionPolicy);
    const authorityDigest = "a".repeat(64);

    const capability: IsolationCapability = {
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
        {
          workloadClass: "workspace_command",
          workspace: "worktree",
          network: "none",
          hardLimits: [],
        },
      ],
    };
    const capabilityDigest = isolationCapabilityDigest(capability);

    await db
      .update(executionHosts)
      .set({
        capabilities: {
          isolation: capability,
          capabilityEvidence: {
            evidenceVersion: 1,
            sourceMode: "direct",
            storeId,
            bootId,
            observedAt: createdAt.toISOString(),
          },
        },
      })
      .where(eq(executionHosts.id, host.id));

    await db
      .insert(platformRuntimeSettings)
      .values({ id: "singleton" })
      .onConflictDoNothing();
    await db
      .update(platformRuntimeSettings)
      .set({ isolationAdmissionState: "active" });
    await db
      .update(projects)
      .set({ isolationRevision: 1n, isolationPolicy: { required: true } })
      .where(eq(projects.id, projectId));

    const runId = randomUUID();

    await db.insert(runs).values({
      id: runId,
      projectId,
      runKind: "flow",
      flowVersion: "fixture",
      flowRevision: "fixture",
      status: "Pending",
      isolationCaptureVersion: 1,
      isolationDecisions: {
        slots: [
          {
            version: 1,
            slot: "default",
            runnerId: null,
            required: true,
            policy: sessionPolicy,
            policyDigest: sessionPolicyDigest,
            sourceRevisions: {
              platform: 0,
              project: { id: projectId, revision: 1 },
              runner: null,
              authorityDigest,
            },
          },
        ],
        workspace: {
          version: 1,
          slot: "workspace_command",
          runnerId: null,
          required: true,
          policy: wsPolicy,
          policyDigest: wsPolicyDigest,
          sourceRevisions: {
            platform: 0,
            project: { id: projectId, revision: 1 },
            runner: null,
            authorityDigest,
          },
        },
      },
    });

    const wsHandle = asExecutionWorkspaceId(
      `ws_${randomUUID().replaceAll("-", "")}`,
    );

    const firstAssignment = await db.transaction((tx) =>
      mintAssignment(tx as unknown as Db, {
        runId,
        hostId: host.id,
        reason: "launch",
      }),
    );

    await db
      .update(executionAssignments)
      .set({ executionWorkspaceId: wsHandle })
      .where(eq(executionAssignments.id, firstAssignment.id));
    const wsRowId = randomUUID();

    await db.insert(workspaces).values({
      id: wsRowId,
      runId,
      projectId,
      branch: "fixture",
      ownershipKind: "host_owned",
      executionHostId: host.id,
      executionWorkspaceId: wsHandle,
      preparationAssignmentId: firstAssignment.id,
      workspaceGeneration: 1,
      workspaceInputDigest: authorityDigest,
    });
    await db.insert(executionCommands).values({
      id: randomUUID(),
      runId,
      executionAssignmentId: firstAssignment.id,
      executionHostId: host.id,
      assignmentEpoch: firstAssignment.epoch,
      kind: "workspace.materialize",
      targetSessionId: wsHandle,
      state: "succeeded",
      maxAttempts: 3,
      completedAt: createdAt,
      payload: { generation: 1, manifestDigest: authorityDigest, objects: [] },
      result: {
        generation: 1,
        inputGeneration: 1,
        manifestDigest: authorityDigest,
      },
    });
    await db
      .update(workspaces)
      .set({ workspaceMaterializationGeneration: 1 })
      .where(eq(workspaces.id, wsRowId));
    await db.update(runs).set({ status: "Running" }).where(eq(runs.id, runId));

    const priorWsCmd = asCommandId(randomUUID());
    const priorWsBinding = randomUUID();
    const priorWsIntent: IsolationIntent = {
      version: 1,
      policy: wsPolicy,
      policyDigest: wsPolicyDigest,
      authorityDigest,
      expiresAt: new Date(createdAt.getTime() + 60_000).toISOString(),
      owner: {
        kind: "workspace_command",
        commandId: priorWsCmd,
        runId,
        assignmentId: asAssignmentId(firstAssignment.id),
        assignmentEpoch: firstAssignment.epoch,
      },
      target: {
        hostKey: host.hostKey,
        storeId,
        bootId,
        capabilityDigest,
        workspace: { id: wsHandle, generation: 1 },
      },
    };
    const priorWsRequestDigest = workspaceCommandRequestDigest(
      {
        workspaceProtocol: 1,
        command: {
          id: priorWsCmd,
          kind: "workspace.run",
          issuedAt: createdAt.toISOString(),
        },
        owner: {
          kind: "assignment",
          hostKey: host.hostKey,
          runId,
          assignmentId: firstAssignment.id,
          assignmentEpoch: firstAssignment.epoch,
        },
        payload: {
          generation: 1,
          workload: "cli",
          declarationId: "fixture:cli",
          inputGeneration: 1,
          inputDigest: authorityDigest,
          isolationIntent: priorWsIntent,
        },
      },
      {
        operationId: WORKSPACE_RUN_OPERATION,
        target: { kind: "workspace", handle: wsHandle, generation: 1 },
      },
    );

    await db.transaction(async (tx) => {
      await tx.insert(executionCommands).values({
        id: priorWsCmd,
        runId,
        executionAssignmentId: firstAssignment.id,
        executionHostId: host.id,
        assignmentEpoch: firstAssignment.epoch,
        kind: "workspace.run",
        targetSessionId: wsHandle,
        state: "failed",
        attempts: 1,
        maxAttempts: 3,
        createdAt,
        completedAt: createdAt,
        payload: {
          generation: 1,
          workload: "cli",
          declarationId: "fixture:cli",
          inputGeneration: 1,
          inputDigest: authorityDigest,
          isolationIntent: priorWsIntent,
        },
      });
      await tx.insert(executionIsolationBindings).values({
        id: priorWsBinding,
        ownerKind: "workspace_command",
        commandId: priorWsCmd,
        runId,
        assignmentId: firstAssignment.id,
        assignmentEpoch: firstAssignment.epoch,
        executionHostId: host.id,
        hostKey: host.hostKey,
        hostStoreId: storeId,
        hostBootId: bootId,
        capabilityDigest,
        workspaceHandle: wsHandle,
        workspaceGeneration: 1,
        policyDigest: wsPolicyDigest,
        authorityDigest,
        requestDigest: priorWsRequestDigest,
        isolationIntent: priorWsIntent as never,
        state: "pending",
        retryDeadlineAt: new Date(createdAt.getTime() + 60_000),
      });
      await tx
        .update(executionIsolationBindings)
        .set({
          executionId: randomUUID(),
          driver: "darwin_seatbelt",
          appliedDigest: "e".repeat(64),
          appliedAt: new Date(createdAt.getTime() + 5_000),
          state: "applied",
        })
        .where(eq(executionIsolationBindings.id, priorWsBinding));
      await tx
        .update(executionIsolationBindings)
        .set({
          state: "held",
          holdReason: "receipt_unavailable",
        })
        .where(eq(executionIsolationBindings.id, priorWsBinding));
    });

    const initialProjection = await readRunIsolationProjection(db, runId);

    expect(initialProjection.slots).toContainEqual({
      slotKey: slotAlias(runId, "workspace_command"),
      class: "isolated",
      os: "darwin",
      workspace: "worktree",
      status: "verified",
      retirement: "held",
      limitingLayer: null,
      action: "retry_verification",
    });

    // Add a newer retired workspace_command binding on firstAssignment — it must NOT mask the older held workspace_command binding.
    const sameAssignRetiredWsCmd = asCommandId(randomUUID());
    const sameAssignWsAt = new Date(createdAt.getTime() + 30_000);
    const sameAssignWsIntent: IsolationIntent = {
      ...priorWsIntent,
      expiresAt: new Date(sameAssignWsAt.getTime() + 60_000).toISOString(),
      owner: {
        kind: "workspace_command",
        commandId: sameAssignRetiredWsCmd,
        runId,
        assignmentId: firstAssignment.id,
        assignmentEpoch: firstAssignment.epoch,
      },
    };
    const sameAssignWsDigest = workspaceCommandRequestDigest(
      {
        workspaceProtocol: 1,
        command: {
          id: sameAssignRetiredWsCmd,
          kind: "workspace.run",
          issuedAt: sameAssignWsAt.toISOString(),
        },
        owner: {
          kind: "assignment",
          hostKey: host.hostKey,
          runId,
          assignmentId: firstAssignment.id,
          assignmentEpoch: firstAssignment.epoch,
        },
        payload: {
          generation: 1,
          workload: "cli",
          declarationId: "fixture:cli",
          inputGeneration: 1,
          inputDigest: authorityDigest,
          isolationIntent: sameAssignWsIntent,
        },
      },
      {
        operationId: WORKSPACE_RUN_OPERATION,
        target: { kind: "workspace", handle: wsHandle, generation: 1 },
      },
    );

    await db.transaction(async (tx) => {
      await tx.insert(executionCommands).values({
        id: sameAssignRetiredWsCmd,
        runId,
        executionAssignmentId: firstAssignment.id,
        executionHostId: host.id,
        assignmentEpoch: firstAssignment.epoch,
        kind: "workspace.run",
        targetSessionId: wsHandle,
        state: "failed",
        attempts: 1,
        maxAttempts: 3,
        createdAt: sameAssignWsAt,
        completedAt: sameAssignWsAt,
        payload: {
          generation: 1,
          workload: "cli",
          declarationId: "fixture:cli",
          inputGeneration: 1,
          inputDigest: authorityDigest,
          isolationIntent: sameAssignWsIntent,
        },
      });
      const bindingId = randomUUID();

      await tx.insert(executionIsolationBindings).values({
        id: bindingId,
        ownerKind: "workspace_command",
        commandId: sameAssignRetiredWsCmd,
        runId,
        assignmentId: firstAssignment.id,
        assignmentEpoch: firstAssignment.epoch,
        executionHostId: host.id,
        hostKey: host.hostKey,
        hostStoreId: storeId,
        hostBootId: bootId,
        capabilityDigest,
        workspaceHandle: wsHandle,
        workspaceGeneration: 1,
        policyDigest: wsPolicyDigest,
        authorityDigest,
        requestDigest: sameAssignWsDigest,
        isolationIntent: sameAssignWsIntent as never,
        state: "pending",
        retryDeadlineAt: new Date(sameAssignWsAt.getTime() + 60_000),
      });
      await tx
        .update(executionIsolationBindings)
        .set({
          state: "retired",
          retirementKind: "no_start",
          retirementDigest: "e".repeat(64),
          physicalRetiredAt: sameAssignWsAt,
        })
        .where(eq(executionIsolationBindings.id, bindingId));
    });

    const sameAssignProjection = await readRunIsolationProjection(db, runId);

    expect(sameAssignProjection.slots).toContainEqual({
      slotKey: slotAlias(runId, "workspace_command"),
      class: "isolated",
      os: "darwin",
      workspace: "worktree",
      status: "verified",
      retirement: "held",
      limitingLayer: null,
      action: "retry_verification",
    });

    // Supersede with a newer assignment and verify prior-assignment held workspace_command + same-assignment held default session both surface cleanly.
    const secondAssignment = await db.transaction((tx) =>
      mintAssignment(tx as unknown as Db, {
        runId,
        hostId: host.id,
        reason: "launch",
      }),
    );
    const secondAssignmentId = asAssignmentId(secondAssignment.id);

    await db
      .update(executionAssignments)
      .set({ executionWorkspaceId: wsHandle })
      .where(eq(executionAssignments.id, secondAssignmentId));

    const createSessionBinding = async (
      generation: number,
      cmdCreatedAt: Date,
      targetState: "held" | "retired",
    ) => {
      const cmdId = asCommandId(randomUUID());
      const intent: IsolationIntent = {
        version: 1,
        policy: sessionPolicy,
        policyDigest: sessionPolicyDigest,
        authorityDigest,
        expiresAt: new Date(cmdCreatedAt.getTime() + 60_000).toISOString(),
        owner: {
          kind: "acp_session",
          commandId: cmdId,
          runId,
          assignmentId: secondAssignmentId,
          assignmentEpoch: secondAssignment.epoch,
          slot: "default",
        },
        target: {
          hostKey: host.hostKey,
          storeId,
          bootId,
          capabilityDigest,
          workspace: { id: wsHandle, generation: 1 },
        },
      };
      const envelope = {
        command: {
          id: cmdId,
          kind: "session.create" as const,
          issuedAt: cmdCreatedAt.toISOString(),
        },
        fence: {
          hostKey: host.hostKey,
          runId,
          assignmentId: secondAssignmentId,
          assignmentEpoch: secondAssignment.epoch,
        },
        payload: {
          stepId: "implement",
          sessionName: "default",
          executionWorkspaceId: wsHandle,
          executor: { agent: "codex" as const, model: "fixture" },
          isolationIntent: intent,
        },
      };
      const createIntent = storeCreateIntent({
        envelope,
        generation: 0,
        supersedesCommandId: null,
        sessionFallback: false,
        owner: { variant: "agent", turnId: `turn-${generation}`, promptOrdinal: 0 },
      });

      await db.transaction(async (tx) => {
        const [command] = await tx
          .insert(executionCommands)
          .values({
            id: cmdId,
            runId,
            executionAssignmentId: secondAssignmentId,
            executionHostId: host.id,
            assignmentEpoch: secondAssignment.epoch,
            kind: "session.create",
            targetSessionId: `sess-${generation}`,
            state: "failed",
            attempts: 1,
            maxAttempts: 3,
            createdAt: cmdCreatedAt,
            completedAt: cmdCreatedAt,
            payload: redactPayload("session.create", envelope.payload),
            createIntent,
          })
          .returning();

        const bindingId = await persistSessionIsolation(
          tx as unknown as Db,
          command,
        );

        if (!bindingId) throw new Error("Expected protected create binding");
        if (targetState === "held") {
          await tx
            .update(executionIsolationBindings)
            .set({
              state: "held",
              holdReason: "receipt_unavailable",
            })
            .where(eq(executionIsolationBindings.id, bindingId));
        } else {
          await tx
            .update(executionIsolationBindings)
            .set({
              state: "retired",
              retirementKind: "no_start",
              retirementDigest: "d".repeat(64),
              physicalRetiredAt: cmdCreatedAt,
            })
            .where(eq(executionIsolationBindings.id, bindingId));
        }
      });
    };

    await createSessionBinding(
      0,
      new Date(createdAt.getTime() + 120_000),
      "held",
    );
    await createSessionBinding(
      1,
      new Date(createdAt.getTime() + 180_000),
      "retired",
    );

    const maskedProjection = await readRunIsolationProjection(db, runId);

    // Same-assignment older held `default` binding must not be masked by newer retired `default` binding.
    expect(maskedProjection.slots).toContainEqual({
      slotKey: slotAlias(runId, "default"),
      class: "isolated",
      os: null,
      workspace: "worktree",
      status: "unavailable",
      retirement: "held",
      limitingLayer: "host",
      action: "retry_verification",
    });

    // Prior-assignment held `workspace_command` binding still surfaces cleanly as unavailable across reassignment.
    expect(maskedProjection.slots).toContainEqual({
      slotKey: slotAlias(runId, "workspace_command"),
      class: "isolated",
      os: null,
      workspace: "worktree",
      status: "unavailable",
      retirement: "held",
      limitingLayer: "host",
      action: "retry_verification",
    });
}, 120_000);
